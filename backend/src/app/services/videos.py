"""Prepare immutable subtitles and readings, then publish them under one short write lock."""

import asyncio
import base64
import binascii
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from threading import Event

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import delete, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.ids import new_ulid
from app.material_models import (
    Material,
    MaterialCover,
    MediaBindingRevision,
    MediaFileBinding,
    TimedTextMaterial,
)
from app.media_tools_schemas import MediaToolSettings
from app.services import media_tools, readings, subtitles, video_files
from app.services.material_content import require_material
from app.services.material_text import TimedTextMaterialText
from app.services.materials import reject_deleted_import
from app.services.playback_runtime import VideoPlaybackRuntime
from app.services.sources import begin_write, require_source, utc_now
from app.video_schemas import (
    LocalSubtitle,
    SubtitlePreviewInput,
    SubtitleUpload,
    VideoImportInput,
    VideoImportReceipt,
    VideoProbeInfo,
)

Disconnected = Callable[[], Awaitable[bool]]


def _subtitle(source: SubtitleUpload | LocalSubtitle) -> subtitles.SubtitleInput:
    if isinstance(source, LocalSubtitle):
        file = video_files.local_file(source.path, video_files.SUBTITLE_EXTENSIONS)
        content = video_files.subtitle_bytes(file, subtitles.MAX_SUBTITLE_BYTES)
        name = file.name
    else:
        name = source.filename
        if Path(name).suffix.lower() not in video_files.SUBTITLE_EXTENSIONS:
            raise HTTPException(422, "请选择 ASS 或 SRT 字幕")
        try:
            content = base64.b64decode(source.data_base64, validate=True)
        except (ValueError, binascii.Error) as exc:
            raise HTTPException(422, "字幕上传数据无效") from exc
    if len(content) > subtitles.MAX_SUBTITLE_BYTES:
        raise HTTPException(422, "字幕文件超过大小限制")
    return subtitles.SubtitleInput(name, content, source.encoding)


def _inputs(
    data: SubtitlePreviewInput,
) -> tuple[subtitles.SubtitleInput, subtitles.SubtitleInput | None]:
    return _subtitle(data.primary), _subtitle(data.secondary) if data.secondary else None


def _preview(data: SubtitlePreviewInput) -> subtitles.SubtitlePreview:
    return subtitles.inspect_subtitles(*_inputs(data), selection=data.selection)


async def preview(data: SubtitlePreviewInput) -> subtitles.SubtitlePreview:
    try:
        return await asyncio.to_thread(_preview, data)
    except subtitles.SubtitleError as exc:
        raise HTTPException(422, str(exc)) from exc


@dataclass(frozen=True)
class _Binding:
    path: str
    fingerprint: str
    probe: VideoProbeInfo


def _inspect_binding(
    value: str, settings: MediaToolSettings, stopped: Event, runtime: VideoPlaybackRuntime
) -> _Binding:
    file = video_files.local_file(value, video_files.VIDEO_EXTENSIONS)
    runtime.validate_source(file)
    with video_files.stable_video_file(file) as fingerprint:
        probe = media_tools.inspect_video(settings, file, stopped)
    return _Binding(str(file), fingerprint, probe)


async def _prepare_binding(
    value: str,
    settings: MediaToolSettings,
    disconnected: Disconnected,
    runtime: VideoPlaybackRuntime,
) -> _Binding:
    return await media_tools.media_work(
        lambda stopped: _inspect_binding(value, settings, stopped, runtime), disconnected
    )


async def _write_binding(session: AsyncSession, material_id: str, data: _Binding | None) -> bool:
    binding = await session.get(MediaFileBinding, material_id)
    changed = data is None or binding is None or binding.media_fingerprint != data.fingerprint
    if data is None:
        if binding is not None:
            session.add(
                MediaBindingRevision(
                    material_id=material_id, last_revision=binding.binding_revision
                )
            )
            await session.delete(binding)
    else:
        if binding is None:
            previous = await session.get(MediaBindingRevision, material_id)
            binding = MediaFileBinding(
                material_id=material_id,
                binding_revision=previous.last_revision if previous is not None else 0,
            )
            if previous is not None:
                await session.delete(previous)
            session.add(binding)
        binding.media_path = data.path
        binding.media_fingerprint = data.fingerprint
        if changed or data.probe.status == "available":
            binding.probe_json = data.probe.model_dump(mode="json")
        current_probe = VideoProbeInfo.model_validate(binding.probe_json)
        valid_audio = {s.index for s in current_probe.streams if s.codec_type == "audio"}
        if changed:
            binding.preferred_audio_stream = None
            binding.sync_offset_ms = 0
        elif binding.preferred_audio_stream not in valid_audio:
            binding.preferred_audio_stream = None
        binding.binding_revision += 1
        binding.updated_at = utc_now()
    await session.execute(delete(MaterialCover).where(MaterialCover.material_id == material_id))
    return changed


async def _find_active(
    session: AsyncSession, source_id: str, digest: str, started_at: datetime
) -> Material | None:
    await require_source(session, source_id)
    await reject_deleted_import(session, source_id, digest, started_at, material_type="video")
    return await session.scalar(
        select(Material).where(
            Material.source_id == source_id,
            Material.material_type == "video",
            Material.source_sha256 == digest,
            Material.deleted_at.is_(None),
        )
    )


def _receipt(material: Material, reused: bool) -> VideoImportReceipt:
    return VideoImportReceipt(
        material_id=material.id, version_id=material.version_id, reused=reused
    )


async def import_video(
    session: AsyncSession,
    source_id: str,
    data: VideoImportInput,
    disconnected: Disconnected,
    *,
    video_playback: VideoPlaybackRuntime,
) -> VideoImportReceipt:
    started_at = utc_now()
    await require_source(session, source_id)
    settings = await media_tools.get_settings(session)
    await session.rollback()
    try:
        inputs = await asyncio.to_thread(_inputs, data)
        digest = await asyncio.to_thread(subtitles.source_digest, *inputs)
        existing = await _find_active(session, source_id, digest, started_at)
        if existing is not None:
            return _receipt(existing, True)
        await session.rollback()
        compiled = await asyncio.to_thread(
            subtitles.compile_subtitles, *inputs, selection=data.selection
        )
    except subtitles.SubtitleError as exc:
        raise HTTPException(422, str(exc)) from exc

    binding = await _prepare_binding(data.media_path, settings, disconnected, video_playback)
    resources = await asyncio.to_thread(
        lambda: TimedTextMaterialText(compiled.bundle).text_resources()
    )
    generated = await readings.build(resources)
    try:
        await begin_write(session)
        existing = await _find_active(session, source_id, digest, started_at)
        if existing is not None:
            result = _receipt(existing, True)
        else:
            material = Material(
                id=new_ulid(),
                source_id=source_id,
                title=data.title,
                material_type="video",
                source_sha256=digest,
                version_id=new_ulid(),
                product_sha256=compiled.product_sha256,
                contract_version=compiled.bundle.contract,
                created_at=utc_now(),
            )
            session.add(material)
            await session.flush()
            session.add(
                TimedTextMaterial(
                    material_id=material.id,
                    raw_bundle=compiled.raw_bundle,
                    compiled_bundle=compiled.compiled_bundle,
                    duration_ms=compiled.duration_ms,
                    subtitle_tracks=2 if compiled.bundle.secondary_cues else 1,
                    warnings=list(compiled.warnings),
                )
            )
            await _write_binding(session, material.id, binding)
            await readings.publish(session, material, generated, None)
            result = _receipt(material, False)
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise


@dataclass(frozen=True)
class VideoBindingSnapshot:
    path: Path
    fingerprint: str
    revision: int
    preferred_audio_stream: int | None
    probe: VideoProbeInfo
    needs_probe: bool


async def read_video_binding(
    session: AsyncSession, material_id: str
) -> VideoBindingSnapshot | None:
    await _require_video(session, material_id)
    row = await session.get(MediaFileBinding, material_id, populate_existing=True)
    if row is None:
        return None
    try:
        probe = VideoProbeInfo.model_validate(row.probe_json)
    except ValidationError:
        probe = VideoProbeInfo()
    needs_probe = (
        probe.status != "available"
        or not probe.streams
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
    return VideoBindingSnapshot(
        Path(row.media_path),
        row.media_fingerprint,
        row.binding_revision,
        row.preferred_audio_stream,
        probe,
        needs_probe,
    )


async def _require_video(session: AsyncSession, material_id: str) -> None:
    material = await require_material(session, material_id)
    if material.material_type != "video":
        raise HTTPException(422, "请选择视频素材")


async def update_binding(
    session: AsyncSession,
    material_id: str,
    path: str | None,
    disconnected: Disconnected,
    *,
    video_playback: VideoPlaybackRuntime,
) -> None:
    await _require_video(session, material_id)
    settings = await media_tools.get_settings(session)
    await session.rollback()
    binding = (
        await _prepare_binding(path, settings, disconnected, video_playback)
        if path is not None
        else None
    )
    async with video_playback.material_lock(material_id):
        try:
            await begin_write(session)
            await _require_video(session, material_id)
            changed = await _write_binding(session, material_id, binding)
            await session.commit()
        except BaseException:
            await session.rollback()
            raise
        if changed:
            await video_playback.invalidate_material_locked(material_id)
