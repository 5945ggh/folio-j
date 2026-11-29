"""Resolve registered media, plan playback, and enforce visibility at each publication seam."""

import asyncio
import hashlib
import hmac
import json
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from pathlib import Path
from threading import Event
from typing import Literal
from urllib.parse import urlencode

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.responses import Response

from app.material_models import MediaFileBinding
from app.media_tools_schemas import MediaToolSettings
from app.services import media_tools, video_files
from app.services.material_content import require_material
from app.services.playback_decision import PlaybackDecision, decide_playback
from app.services.playback_runtime import (
    PlaybackJobSnapshot,
    VideoPlaybackRuntime,
    playback_cache_key,
)
from app.services.sources import begin_write
from app.services.video_streaming import stream_file
from app.video_schemas import (
    BrowserPlaybackCapabilities,
    PlaybackJobResponse,
    PlaybackPlanRequest,
    PlaybackPlanResponse,
    PlaybackPreparing,
    PlaybackProfile,
    PlaybackReady,
    PlaybackSubtitleOnly,
    SubtitleOnlyReason,
    VideoProbeInfo,
)

_CONTENT_TYPES = {".mp4": "video/mp4", ".mkv": "video/x-matroska", ".webm": "video/webm"}
_ALL_ENCODERS = frozenset({"libx264", "aac"})


@dataclass(frozen=True)
class _Binding:
    path: Path
    fingerprint: str
    revision: int
    preferred_audio_stream: int | None
    probe: VideoProbeInfo
    needs_probe: bool


async def _binding(session: AsyncSession, material_id: str) -> _Binding | None:
    material = await require_material(session, material_id)
    if material.material_type != "video":
        raise HTTPException(422, "请选择视频素材")
    row = await session.get(MediaFileBinding, material_id, populate_existing=True)
    if row is None:
        return None
    probe = VideoProbeInfo.model_validate(row.probe_json)
    needs_probe = (
        probe.status != "available"
        or any(
            stream.codec_type == "video"
            and not {"pix_fmt", "attached_pic", "profile"}.issubset(stream.model_fields_set)
            for stream in probe.streams
        )
        or any(
            stream.codec_type == "audio" and "is_default" not in stream.model_fields_set
            for stream in probe.streams
        )
    )
    return _Binding(
        Path(row.media_path),
        row.media_fingerprint,
        row.binding_revision,
        row.preferred_audio_stream,
        probe,
        needs_probe,
    )


def _inspect_file(binding: _Binding) -> SubtitleOnlyReason | None:
    try:
        with video_files.open_bound_video(binding.path, binding.fingerprint):
            pass
    except HTTPException as exc:
        return "fingerprint_mismatch" if exc.status_code == 409 else "file_missing"
    except OSError:
        return "file_missing"
    return None


def _reprobe(binding: _Binding, settings: MediaToolSettings, stopped: Event) -> VideoProbeInfo:
    with video_files.stable_video_file(binding.path) as fingerprint:
        if fingerprint != binding.fingerprint:
            raise HTTPException(409, "本机视频指纹已变化，请重新绑定")
        return media_tools.inspect_video(settings, binding.path, stopped)


async def _refresh_probe(
    session: AsyncSession,
    material_id: str,
    binding: _Binding,
    settings: MediaToolSettings,
    disconnected: Callable[[], Awaitable[bool]],
) -> _Binding:
    probe = await media_tools.media_work(
        lambda stopped: _reprobe(binding, settings, stopped), disconnected
    )
    # A missing tool must not destroy usable stored facts. A successful probe is
    # written under CAS without changing sync preferences, revision, or material version.
    if probe.status != "available":
        return binding
    try:
        await begin_write(session)
        current = await _binding(session, material_id)
        if current is None or (current.path, current.fingerprint) != (
            binding.path,
            binding.fingerprint,
        ):
            raise HTTPException(409, "视频绑定已变化，请重新准备播放")
        row = await session.get(MediaFileBinding, material_id)
        assert row is not None
        row.probe_json = probe.model_dump(mode="json")
        if row.preferred_audio_stream not in {
            stream.index for stream in probe.streams if stream.codec_type == "audio"
        }:
            row.preferred_audio_stream = None
        result = _Binding(
            current.path,
            current.fingerprint,
            current.revision,
            row.preferred_audio_stream,
            probe,
            False,
        )
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise


def _decision(binding: _Binding, data: PlaybackPlanRequest) -> PlaybackDecision:
    # Evaluate direct first without running FFmpeg, even to probe its version.
    return decide_playback(
        binding.probe,
        binding.path.suffix,
        binding.preferred_audio_stream,
        data.capabilities,
        force_transcode=data.force_transcode,
        encoders=_ALL_ENCODERS,
    )


def _same_stream_target(first: _Binding, second: _Binding) -> bool:
    return (first.path, first.fingerprint, first.preferred_audio_stream) == (
        second.path,
        second.fingerprint,
        second.preferred_audio_stream,
    )


def _stream_token(material_id: str, binding: _Binding) -> str:
    # Scope the stream URL to the bound file and audio track so sync_offset_ms
    # edits never interrupt active Range buffering or seeking.
    payload = json.dumps(
        [
            "folio-j-stream-v1",
            material_id,
            str(binding.path),
            binding.fingerprint,
            binding.preferred_audio_stream,
        ],
        ensure_ascii=False,
        separators=(",", ":"),
    ).encode()
    return hashlib.sha256(payload).hexdigest()


def _url(material_id: str, binding: _Binding, cache_key: str | None = None) -> str:
    query: dict[str, str] = {
        "mode": "cached_mp4" if cache_key else "direct",
        "stream_token": _stream_token(material_id, binding),
    }
    if cache_key:
        query["cache_key"] = cache_key
    return f"/api/videos/{material_id}/stream?{urlencode(query)}"


def _subtitle(
    binding: _Binding | None,
    reason: SubtitleOnlyReason,
    *,
    decision: PlaybackDecision | None = None,
    message: str | None = None,
) -> PlaybackSubtitleOnly:
    messages = {
        "unbound": "尚未绑定本机视频，可以继续学习字幕；请在素材详情中绑定视频。",
        "file_missing": "找不到可读取的本机视频，请在素材详情中重新绑定。",
        "fingerprint_mismatch": "本机视频已变化，请在素材详情中确认并重新绑定。",
        "unsupported_media": "无法确认视频轨道，请检查视频文件与媒体工具设置。",
        "ffmpeg_unavailable": "请在媒体工具设置中配置可用的 FFmpeg。",
        "transcode_unavailable": "请在媒体工具设置中配置包含所需编码器的 FFmpeg。",
    }
    return PlaybackSubtitleOnly(
        reason=reason,
        message=message or messages[reason],
        file_exists=reason not in {"unbound", "file_missing"},
        audio_streams=decision.audio_streams if decision else [],
        selected_audio_stream=decision.selected_audio_stream if decision else None,
        binding_revision=binding.revision if binding else None,
    )


def _ready(
    material_id: str, binding: _Binding, decision: PlaybackDecision, cache_key: str | None = None
) -> PlaybackReady:
    return PlaybackReady(
        mode="cached_mp4" if cache_key else "direct",
        stream_url=_url(material_id, binding, cache_key),
        content_type="video/mp4" if cache_key else decision.content_type or "video/mp4",
        profile=decision.profile if cache_key else None,
        audio_streams=decision.audio_streams,
        selected_audio_stream=decision.selected_audio_stream,
        binding_revision=binding.revision,
        can_fallback_transcode=decision.profile != "transcode_h264_aac",
    )


async def create_plan(
    session: AsyncSession,
    material_id: str,
    data: PlaybackPlanRequest,
    runtime: VideoPlaybackRuntime,
    disconnected: Callable[[], Awaitable[bool]],
) -> PlaybackPlanResponse:
    await _require_connected(disconnected)
    binding = await _binding(session, material_id)
    settings = await media_tools.get_settings(session)
    await session.rollback()
    if binding is None:
        return _subtitle(None, "unbound")
    decision = _decision(binding, data)
    problem = await asyncio.to_thread(_inspect_file, binding)
    await _require_connected(disconnected)
    if binding.needs_probe and problem is None:
        try:
            binding = await _refresh_probe(session, material_id, binding, settings, disconnected)
            decision = _decision(binding, data)
        except HTTPException as exc:
            if exc.status_code == 499:
                raise
            problem = await asyncio.to_thread(_inspect_file, binding)
            if problem is None:
                raise
    await session.rollback()
    # Serialize only the final visibility recheck and registration with invalidation.
    # Tool probing and disk reads never hold this lock or a SQLite write lock.
    ffmpeg_path: str | None = None
    if (
        problem is None
        and decision.mode == "proxy"
        and runtime.cached(material_id, binding.fingerprint, decision) is None
    ):
        tools = await media_tools.probe_settings(session, None, disconnected)
        decision = decide_playback(
            binding.probe,
            binding.path.suffix,
            binding.preferred_audio_stream,
            data.capabilities,
            force_transcode=data.force_transcode,
            ffmpeg_available=tools.ffmpeg.status == "available" and tools.ffmpeg.path is not None,
            encoders=frozenset(tools.encoders or ()),
        )
        ffmpeg_path = tools.ffmpeg.path
    async with runtime.material_lock(material_id):
        await session.rollback()
        current = await _binding(session, material_id)
        if (
            current is None
            or not _same_stream_target(current, binding)
            or current.probe != binding.probe
        ):
            raise HTTPException(409, "视频绑定已变化，请重新准备播放")
        await session.rollback()
        # A disconnected request must not admit a new full-file job. Existing
        # shared jobs keep their independent lifetime and remain cancellable by ID.
        await _require_connected(disconnected)
        if problem:
            return _subtitle(current, problem, decision=decision)
        if decision.mode == "direct":
            return _ready(material_id, current, decision)
        if decision.mode == "subtitle_only":
            return _subtitle(
                current,
                decision.reason or "unsupported_media",
                decision=decision,
                message=decision.message,
            )
        cached = runtime.cached(material_id, current.fingerprint, decision)
        if cached is not None:
            return _ready(material_id, current, decision, cached.cache_key)
        if ffmpeg_path is None:
            # A previous cache hit can be evicted while awaiting the DB recheck.
            raise HTTPException(409, "播放缓存已回收，请重新准备播放")
        job = await runtime.prepare(
            material_id,
            current.path,
            current.fingerprint,
            decision,
            ffmpeg_path,
            current.probe.duration_ms,
        )
        if job.status == "ready":
            return _ready(material_id, current, decision, job.cache_key)
        if job.status == "failed":
            raise HTTPException(503, "无法创建播放缓存，请检查数据目录权限和可用空间")
        assert decision.profile is not None
        return PlaybackPreparing(
            job_id=job.job_id,
            profile=decision.profile,
            stage=job.stage or "queued",
            progress=job.progress,
            audio_streams=decision.audio_streams,
            selected_audio_stream=decision.selected_audio_stream,
            binding_revision=current.revision,
        )


async def _require_connected(disconnected: Callable[[], Awaitable[bool]]) -> None:
    if await disconnected():
        raise HTTPException(499, "请求已断开")


def _valid_keys(material_id: str, binding: _Binding) -> set[str]:
    capabilities = BrowserPlaybackCapabilities.model_validate(
        {
            container: {
                "video": ["h264_8bit", "h264_10bit", "hevc_8bit", "hevc_10bit", "vp9", "av1"],
                "audio": [],
            }
            for container in ("mp4", "webm", "mkv")
        }
    )
    decision = _decision(
        binding, PlaybackPlanRequest(capabilities=capabilities, force_transcode=True)
    )
    if decision.video_stream_index is None:
        return set()
    from dataclasses import replace

    profiles: list[PlaybackProfile] = ["transcode_h264_aac"]
    if decision.video_tier is not None:
        profiles.append("remux_aac")
    return {
        playback_cache_key(material_id, binding.fingerprint, replace(decision, profile=profile))
        for profile in profiles
    }


def _job_response(
    material_id: str, binding: _Binding, job: PlaybackJobSnapshot
) -> PlaybackJobResponse:
    errors = {
        "source_changed": "原视频已变化，请重新绑定后准备播放。",
        "timed_out": "视频处理超时，请检查媒体文件或重新尝试。",
        "ffmpeg_failed": "FFmpeg 处理失败，请检查文件及媒体工具设置。",
        "cache_failed": "无法写入播放缓存，请检查数据目录的权限和可用空间。",
        "cancelled": "播放准备已取消。",
    }
    return PlaybackJobResponse(
        job_id=job.job_id,
        status=job.status,
        profile=job.profile,
        stage=job.stage,
        progress=job.progress,
        stream_url=_url(material_id, binding, job.cache_key) if job.status == "ready" else None,
        error=errors.get(job.reason or "", job.reason),
    )


async def playback_job(
    session: AsyncSession,
    material_id: str,
    job_id: str,
    runtime: VideoPlaybackRuntime,
    *,
    cancel: bool = False,
) -> PlaybackJobResponse:
    binding = await _binding(session, material_id)
    if binding is None:
        raise HTTPException(404, "视频未绑定")
    job = runtime.snapshot(material_id, job_id)
    if job is None:
        raise HTTPException(404, "播放作业不存在")
    if cancel:
        job = await runtime.cancel(material_id, job_id)
        assert job is not None
    if (not cancel or job.status == "ready") and job.cache_key not in _valid_keys(
        material_id, binding
    ):
        raise HTTPException(409, "视频绑定或音轨已变化，请重新准备播放")
    return _job_response(material_id, binding, job)


async def stream(
    session: AsyncSession,
    material_id: str,
    mode: Literal["direct", "cached_mp4"],
    stream_token: str,
    cache_key: str | None,
    runtime: VideoPlaybackRuntime,
    *,
    range_header: str | None,
    head: bool,
) -> Response:
    binding = await _binding(session, material_id)
    if binding is None:
        raise HTTPException(404, "视频未绑定")
    if not hmac.compare_digest(_stream_token(material_id, binding), stream_token):
        raise HTTPException(409, "视频绑定或音轨已更新，请重新准备播放")
    await session.rollback()

    async def validate() -> None:
        await session.rollback()
        current = await _binding(session, material_id)
        if current is None:
            raise HTTPException(404, "视频未绑定")
        if not _same_stream_target(current, binding):
            raise HTTPException(409, "视频绑定或音轨已更新，请重新准备播放")
        await session.rollback()

    if mode == "direct":
        content_type = _CONTENT_TYPES.get(binding.path.suffix.lower())
        if content_type is None:
            raise HTTPException(422, "不支持此视频容器")
        return await stream_file(
            binding.path,
            content_type=content_type,
            range_header=range_header,
            head=head,
            fingerprint=binding.fingerprint,
            validate=validate,
        )
    if cache_key is None:
        raise HTTPException(422, "缓存播放必须提供 cache_key")
    if cache_key not in _valid_keys(material_id, binding):
        raise HTTPException(404, "播放缓存不属于当前绑定和音轨")
    lease = runtime.acquire(material_id, cache_key)
    if lease is None:
        raise HTTPException(404, "播放缓存已回收，请重新准备播放")
    return await stream_file(
        lease.path,
        content_type="video/mp4",
        range_header=range_header,
        head=head,
        lease=lease,
        validate=validate,
    )
