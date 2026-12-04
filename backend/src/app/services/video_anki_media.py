"""Produce transient Anki attachments from a verified local video binding."""

import asyncio
import re
import subprocess
from collections.abc import AsyncGenerator, Awaitable, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from time import monotonic
from typing import Literal

from fastapi import HTTPException, Response
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.anki_export_schemas import MAX_ANKI_MEDIA_BYTES
from app.media_tools_schemas import MediaToolSettings
from app.process_tree import output_descriptor, process_tree, read_available
from app.services import media_tools, video_files
from app.services.anki_export import matches_media_format
from app.services.playback_decision import select_media_streams
from app.services.videos import VideoBindingSnapshot, read_video_binding
from app.video_schemas import VideoAnkiErrorCode, VideoAnkiFrameInput, VideoAnkiRangeInput

Kind = Literal["audio", "frame", "clip"]
MediaInput = VideoAnkiRangeInput | VideoAnkiFrameInput
Disconnected = Callable[[], Awaitable[bool]]
FORMATS = {
    "audio": ("mp3", "audio/mpeg"),
    "frame": ("jpg", "image/jpeg"),
    "clip": ("mp4", "video/mp4"),
}
_TIMEOUT = {"audio": 30, "frame": 15, "clip": 60}
_IDLE_TIMEOUT = 10.0
_ERRORS: dict[VideoAnkiErrorCode, tuple[int, str]] = {
    "media_invalid_json": (400, "切片请求必须是有效的 JSON"),
    "media_request_too_large": (413, "切片请求超过 16 KiB 大小限制"),
    "local_access_denied": (403, "请从 Folio-J 本机页面操作。"),
    "not_found": (404, "素材不存在"),
    "not_video": (422, "请选择视频素材"),
    "video_unbound": (409, "尚未绑定本机视频文件"),
    "binding_revision_conflict": (409, "视频绑定已更新，请重新打开素材"),
    "video_file_missing": (409, "本机视频不可读取，请重新绑定"),
    "video_file_changed": (409, "本机视频已变化，请重新绑定"),
    "media_range_invalid": (422, "所选区间未覆盖有效媒体时间"),
    "media_duration_exceeded": (422, "所选区间超过附件时长上限"),
    "media_size_exceeded": (422, "附件超过 11 MiB，请缩短区间或更换附件"),
    "audio_stream_missing": (422, "此文件没有可用音轨"),
    "video_stream_missing": (422, "此文件没有可用画面"),
    "invalid_audio_stream": (422, "所选音轨不可用"),
    "media_cancelled": (499, "媒体操作已取消"),
    "media_extract_failed": (502, "未能生成有效的媒体附件"),
    "media_tool_unavailable": (503, "媒体工具不可用，请检查设置"),
    "media_encoder_unavailable": (503, "FFmpeg 缺少本次制卡所需的编码器"),
    "media_probe_failed": (503, "无法确认本机文件的媒体信息"),
    "media_extract_busy": (503, "媒体切片队列已满，请稍后重试"),
    "media_extract_timeout": (504, "媒体切片超时，请缩短区间或稍后重试"),
}


class MediaError(Exception):
    def __init__(self, code: VideoAnkiErrorCode) -> None:
        self.code = code
        self.status_code, self.detail = _ERRORS[code]
        super().__init__(self.detail)


async def _check_connection(disconnected: Disconnected) -> None:
    if await disconnected():
        raise MediaError("media_cancelled")


class ExtractionSlots:
    def __init__(self) -> None:
        self._running = asyncio.Semaphore(2)
        self._admitted = 0

    @asynccontextmanager
    async def reserve(self, disconnected: Disconnected) -> AsyncGenerator[None, None]:
        await _check_connection(disconnected)
        if self._admitted >= 4:
            raise MediaError("media_extract_busy")
        self._admitted += 1
        try:
            while True:
                try:
                    async with asyncio.timeout(0.1):
                        await self._running.acquire()
                    break
                except TimeoutError:
                    await _check_connection(disconnected)
            try:
                await _check_connection(disconnected)
                yield
            finally:
                self._running.release()
        finally:
            self._admitted -= 1


@dataclass(frozen=True, slots=True)
class _Window:
    start: int
    end: int | None = None


def _window(kind: Kind, data: MediaInput, duration: int | None) -> _Window:
    if isinstance(data, VideoAnkiFrameInput):
        timestamp = max(0, data.timestamp_ms)
        if duration is not None:
            timestamp = min(timestamp, max(0, duration - 1))
        return _Window(timestamp)
    start = max(0, data.start_ms)
    end = data.end_ms if duration is None else min(data.end_ms, duration)
    if end <= start:
        raise MediaError("media_range_invalid")
    limit = 60_000 if kind == "audio" else 30_000
    if end - start > limit:
        raise MediaError("media_duration_exceeded")
    return _Window(start, end)


def _scale(kind: Kind) -> str:
    display_width = "iw*if(gt(sar,0),sar,1)"
    factor = f"min(1,1280/({display_width}))"
    if kind == "clip":
        factor = f"min({factor},720/ih)"
    width = f"max(2,2*trunc(({display_width})*{factor}/2))"
    height = f"max(2,2*trunc(ih*{factor}/2))"
    scale = f"scale=w='{width}':h='{height}'"
    if kind == "frame":
        scale += ":out_color_matrix=bt601:out_range=full"
    return scale + ",setsar=1"


def _output_options(kind: Kind, video: int | None, audio: int | None, window: _Window) -> list[str]:
    options = ["-sn", "-dn", "-map_metadata", "-1", "-map_metadata:s", "-1", "-map_chapters", "-1"]
    if kind == "audio":
        return [
            *options,
            "-map",
            f"0:{audio}",
            "-vn",
            "-abort_on",
            "empty_output_stream",
            "-c:a",
            "libmp3lame",
            "-ac",
            "1",
            "-b:a",
            "96k",
        ]
    options += ["-map", f"0:{video}", "-threads:v", "2"]
    if kind == "frame":
        return [
            *options,
            "-vf",
            _scale(kind) + ",sidedata=mode=delete:type=ICC_PROFILE",
            "-an",
            "-frames:v",
            "1",
            "-c:v",
            "mjpeg",
            "-q:v",
            "3",
            "-pix_fmt",
            "yuvj420p",
            "-fps_mode",
            "passthrough",
            "-enc_time_base:v",
            "1:1000",
            "-frame_pts",
            "1",
        ]
    assert window.end is not None
    start_us = window.start * 1000
    duration_us = (window.end - window.start) * 1000
    frames = (
        "fps='if(gt(source_fps,0),source_fps,30)',"
        f"select='gt(round((pts+1)*TB*1000000),{start_us})',"
        f"settb=1/1000000,setpts='max(0,PTS-{start_us})',"
        "fps='if(gt(source_fps,0),min(source_fps,30),30)':start_time=0:round=up:eof_action=pass,"
        "settb=1/1000000,setpts='round(PTS*TB*1000000)'"
    )
    if audio is None:
        options.append("-an")
    else:
        options += [
            "-map",
            f"0:{audio}",
            "-af",
            f"atrim=start={start_us}us,asetpts=PTS-{start_us}/1000000/TB,"
            f"aresample=48000:async=1:first_pts=0,apad,atrim=duration={duration_us}us",
            "-c:a",
            "aac",
            "-ar",
            "48000",
            "-ac",
            "1",
            "-b:a",
            "96k",
        ]
    return [
        *options,
        "-vf",
        frames + "," + _scale(kind),
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv420p",
        "-preset",
        "veryfast",
        "-crf",
        "26",
        "-maxrate",
        "1600k",
        "-bufsize",
        "3200k",
        "-bf",
        "0",
        "-fps_mode:v",
        "passthrough",
        "-enc_time_base:v",
        "1:1000000",
        "-video_track_timescale",
        "1000000",
        "-bsf:v",
        f"setts=duration='min(DURATION+1,{duration_us}-PTS)'",
        "-movflags",
        "+faststart",
    ]


def _check_deadline(stopped: Event, deadline: float) -> None:
    media_tools.check_media_cancelled(stopped)
    if monotonic() >= deadline:
        raise MediaError("media_extract_timeout")


def _output_size(output: Path | None) -> int:
    size = output.stat().st_size if output is not None else 0
    if size > MAX_ANKI_MEDIA_BYTES:
        raise MediaError("media_size_exceeded")
    return size


def _run(command: list[str], directory: Path, stopped: Event, deadline: float) -> None:
    idle = monotonic() + _IDLE_TIMEOUT
    last_size = last_time = -1
    remainder = b""
    with process_tree(command, stderr=subprocess.DEVNULL) as (process, has_exited):
        assert process.stdout is not None
        descriptor = output_descriptor(process.stdout)
        while True:
            _check_deadline(stopped, min(deadline, idle))
            size = _output_size(next(directory.iterdir(), None))
            exited = has_exited()
            chunk = read_available(descriptor, 4096)
            *lines, remainder = (remainder + chunk).split(b"\n")
            if len(remainder) > 4096:
                raise MediaError("media_extract_failed")
            progress = last_time
            for line in lines:
                key, _, value = line.strip().partition(b"=")
                if key == b"out_time_us" and len(value) <= 20 and value.isdigit():
                    progress = max(progress, int(value))
            if size > last_size or progress > last_time:
                idle = monotonic() + _IDLE_TIMEOUT
                last_size, last_time = max(size, last_size), progress
            if exited:
                break
            if not chunk:
                stopped.wait(0.025)
    if process.returncode != 0:
        raise MediaError("media_extract_failed")


def _encode(
    kind: Kind,
    data: MediaInput,
    binding: VideoBindingSnapshot,
    settings: MediaToolSettings,
    stopped: Event,
    deadline: float,
) -> tuple[bytes, _Window]:
    probe = binding.probe
    legacy_matroska = (
        media_tools.is_matroska_format(probe.format_name)
        and "start_time_ms" not in probe.model_fields_set
    )
    if (
        binding.needs_probe
        or not probe.format_name
        or "duration_ms" not in probe.model_fields_set
        or legacy_matroska
    ):
        probe = media_tools.inspect_video(settings, binding.path, stopped, deadline=deadline)
        _check_deadline(stopped, deadline)
        if probe.status != "available":
            raise MediaError(
                "media_tool_unavailable" if probe.status == "unavailable" else "media_probe_failed"
            )
    window = _window(kind, data, probe.duration_ms)
    explicit = data.audio_stream_index if isinstance(data, VideoAnkiRangeInput) else None
    preferred = binding.preferred_audio_stream if explicit is None else explicit
    video, _, audio = select_media_streams(probe, preferred)
    if explicit is not None and (audio is None or audio.index != explicit):
        raise MediaError("invalid_audio_stream")
    if kind == "audio" and audio is None:
        raise MediaError("audio_stream_missing")
    if kind != "audio" and video is None:
        raise MediaError("video_stream_missing")
    executable, encoders = media_tools.encoding_tools(settings, stopped, deadline)
    _check_deadline(stopped, deadline)
    if executable is None or encoders is None:
        raise MediaError("media_tool_unavailable")
    required = {"audio": "libmp3lame", "frame": "mjpeg", "clip": "libx264"}[kind]
    if required not in encoders or (kind == "clip" and audio is not None and "aac" not in encoders):
        raise MediaError("media_encoder_unavailable")
    options = _output_options(
        kind, video.index if video else None, audio.index if audio else None, window
    )
    extension, _ = FORMATS[kind]
    with TemporaryDirectory(prefix="folio-j-anki-") as temporary:
        directory = Path(temporary)
        target = directory / ("%d.jpg" if kind == "frame" else f"attachment.{extension}")
        offsets = (0, 20, 50, 500, 3000) if kind == "frame" else (0,)
        for start in dict.fromkeys(max(0, window.start - offset) for offset in offsets):
            _check_deadline(stopped, deadline)
            command = [
                executable,
                *media_tools.LOCAL_INPUT_OPTIONS,
                "-nostdin",
                "-nostats",
                "-progress",
                "pipe:1",
                "-threads",
                "2",
                "-ss",
                f"{start / 1000:.3f}",
            ]
            if kind in ("frame", "clip"):
                command += ["-copyts", "-start_at_zero"]
            if kind == "clip":
                command += ["-noaccurate_seek"]
            command += ["-i", str(binding.path)]
            if window.end is not None:
                command += ["-t", f"{(window.end - start) / 1000:.3f}"]
            try:
                _run([*command, *options, str(target)], directory, stopped, deadline)
            except (FileNotFoundError, PermissionError) as exc:
                raise MediaError("media_tool_unavailable") from exc
            output = next(directory.iterdir(), None)
            if _output_size(output) == 0 or output is None:
                if output is not None:
                    output.unlink()
                continue
            with output.open("rb") as handle:
                content = handle.read(MAX_ANKI_MEDIA_BYTES + 1)
            if len(content) > MAX_ANKI_MEDIA_BYTES:
                raise MediaError("media_size_exceeded")
            if not matches_media_format(extension, content):
                raise MediaError("media_extract_failed")
            if kind == "clip":
                assert window.end is not None
                try:
                    valid = media_tools.verify_clip(
                        settings, output, window.end - start, audio is not None, stopped, deadline
                    )
                except FileNotFoundError as exc:
                    raise MediaError("media_tool_unavailable") from exc
                except TimeoutError as exc:
                    raise MediaError("media_extract_timeout") from exc
                if not valid:
                    raise MediaError("media_extract_failed")
            if kind == "frame":
                if not output.stem.isascii() or not output.stem.isdigit():
                    raise MediaError("media_extract_failed")
                window = _Window(int(output.stem))
            return content, window
    raise MediaError("media_extract_failed")


def _extract(
    kind: Kind,
    data: MediaInput,
    binding: VideoBindingSnapshot,
    settings: MediaToolSettings,
    stopped: Event,
) -> tuple[bytes, _Window]:
    deadline = monotonic() + _TIMEOUT[kind]
    failure = None
    try:
        with video_files.stable_video_file(binding.path) as fingerprint:
            if fingerprint != binding.fingerprint:
                raise MediaError("video_file_changed")
            try:
                result = _encode(kind, data, binding, settings, stopped, deadline)
            except (OSError, ValueError, MediaError) as exc:
                failure = exc
                result = None
    except HTTPException as exc:
        raise MediaError(
            "video_file_changed" if exc.status_code == 409 else "video_file_missing"
        ) from exc
    if isinstance(failure, MediaError):
        raise failure
    if result is None:
        raise MediaError("media_extract_failed") from failure
    _check_deadline(stopped, deadline)
    return result


async def _binding(session: AsyncSession, material_id: str, revision: int) -> VideoBindingSnapshot:
    await session.execute(text("BEGIN"))
    try:
        binding = await read_video_binding(session, material_id)
    except HTTPException as exc:
        raise MediaError("not_found" if exc.status_code == 404 else "not_video") from exc
    if binding is None:
        raise MediaError("video_unbound")
    if binding.revision != revision:
        raise MediaError("binding_revision_conflict")
    return binding


async def extract(
    session: AsyncSession,
    slots: ExtractionSlots,
    disconnected: Disconnected,
    material_id: str,
    kind: Kind,
    data: MediaInput,
) -> Response:
    async with slots.reserve(disconnected):
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", material_id):
            raise MediaError("not_found")
        async with session.begin():
            binding = await _binding(session, material_id, data.expected_binding_revision)
            settings = await media_tools.get_settings(session)
        await _check_connection(disconnected)
        try:
            content, window = await media_tools.media_work(
                lambda stopped: _extract(kind, data, binding, settings, stopped), disconnected
            )
        except HTTPException as exc:
            if exc.status_code != 499:
                raise
            raise MediaError("media_cancelled") from exc
        async with session.begin():
            current = await _binding(session, material_id, data.expected_binding_revision)
            if (current.path, current.fingerprint) != (binding.path, binding.fingerprint):
                raise MediaError("binding_revision_conflict")
        await _check_connection(disconnected)
        extension, mime = FORMATS[kind]
        headers = {
            "Content-Disposition": f'attachment; filename="video-{material_id}-{kind}.{extension}"',
            "Cache-Control": "no-store",
            "X-Video-Binding-Revision": str(binding.revision),
        }
        if window.end is None:
            headers["X-Media-Timestamp-Ms"] = str(window.start)
        else:
            headers.update(
                {"X-Media-Start-Ms": str(window.start), "X-Media-End-Ms": str(window.end)}
            )
        return Response(content, headers=headers, media_type=mime)
