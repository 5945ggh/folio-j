"""Read a video timeline and save independently versioned playback state."""

import asyncio

from fastapi import HTTPException
from sqlalchemy import Select, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.material_models import (
    Material,
    MaterialReadingsCurrent,
    MaterialReadingsGeneration,
    MediaFileBinding,
    MediaPlaybackPosition,
)
from app.nlp.assets import decode as decode_readings
from app.nlp.contracts import MaterialResourceReadings
from app.readings_schemas import MaterialReadingsResponse
from app.services.material_content import (
    MaterialIdentity,
    TimedTextContent,
    load_material_content,
    require_material,
)
from app.services.material_usage import get_usage
from app.services.sources import as_utc, begin_write, require_source, segment_text_sha256, utc_now
from app.timed_text_storage import TimedTextCue
from app.video_player_schemas import (
    PrimaryPlayerCue,
    VideoBindingPreferencesUpdate,
    VideoDisplayPreferences,
    VideoPlaybackPosition,
    VideoPlaybackPositionUpdate,
    VideoPlayerBinding,
    VideoPlayerResponse,
)
from app.video_schemas import VideoProbeInfo


async def _require_video(session: AsyncSession, material_id: str) -> Material:
    material = await require_material(session, material_id)
    if material.material_type != "video":
        raise HTTPException(422, "此操作仅适用于视频素材")
    return material


async def _check_identity(session: AsyncSession, identity: MaterialIdentity) -> None:
    material = await _require_video(session, identity.id)
    if MaterialIdentity.from_material(material) != identity:
        raise HTTPException(409, "字幕版本已变化，请重新打开视频")


async def _load_content(session: AsyncSession, identity: MaterialIdentity) -> TimedTextContent:
    content = await load_material_content(session, identity)
    assert isinstance(content, TimedTextContent)
    return content


def _generation_query(
    identity: MaterialIdentity, generation_id: str | None
) -> Select[MaterialReadingsGeneration]:
    query = select(MaterialReadingsGeneration).where(
        MaterialReadingsGeneration.material_id == identity.id,
        MaterialReadingsGeneration.version_id == identity.version_id,
    )
    if generation_id is not None:
        return query.where(MaterialReadingsGeneration.id == generation_id)
    return query.join(
        MaterialReadingsCurrent,
        MaterialReadingsCurrent.generation_id == MaterialReadingsGeneration.id,
    ).where(MaterialReadingsCurrent.material_id == identity.id)


def _binding_response(binding: MediaFileBinding) -> VideoPlayerBinding:
    return VideoPlayerBinding(
        media_path=binding.media_path,
        media_fingerprint=binding.media_fingerprint,
        probe=VideoProbeInfo.model_validate(binding.probe_json),
        preferred_audio_stream=binding.preferred_audio_stream,
        sync_offset_ms=binding.sync_offset_ms,
        binding_revision=binding.binding_revision,
    )


def _position_response(position: MediaPlaybackPosition | None) -> VideoPlaybackPosition:
    if position is None:
        return VideoPlaybackPosition(
            position_ms=0,
            playback_rate=1.0,
            display_prefs=VideoDisplayPreferences(),
            revision=0,
            updated_at=None,
        )
    return VideoPlaybackPosition(
        position_ms=position.position_ms,
        playback_rate=position.playback_rate,
        display_prefs=VideoDisplayPreferences.model_validate(position.display_prefs_json),
        revision=position.revision,
        updated_at=as_utc(position.updated_at),
    )


async def get_player(session: AsyncSession, material_id: str) -> VideoPlayerResponse:
    material = await _require_video(session, material_id)
    identity = MaterialIdentity.from_material(material)
    title = material.title
    source_title = (await require_source(session, identity.source_id)).title
    usage = await get_usage(session, material_id)
    binding = await session.get(MediaFileBinding, material_id)
    binding_response = _binding_response(binding) if binding else None
    position = _position_response(await session.get(MediaPlaybackPosition, material_id))
    generation_id = await session.scalar(
        _generation_query(identity, None).with_only_columns(MaterialReadingsGeneration.id)
    )
    content = await _load_content(session, identity)
    await session.rollback()
    primary, secondary = await asyncio.to_thread(_player_cues, content)
    await _check_identity(session, identity)
    return VideoPlayerResponse(
        material_id=identity.id,
        title=title,
        source_id=identity.source_id,
        source_title=source_title,
        version_id=identity.version_id,
        duration_ms=content.duration_ms,
        warnings=list(content.warnings),
        usage=usage,
        binding=binding_response,
        playback_position=position,
        readings_generation_id=generation_id,
        primary_cues=primary,
        secondary_cues=secondary,
    )


def _player_cues(
    content: TimedTextContent,
) -> tuple[tuple[PrimaryPlayerCue, ...], tuple[TimedTextCue, ...]]:
    bundle = content.bundle()
    return tuple(
        PrimaryPlayerCue(**cue.model_dump(), text_sha256=segment_text_sha256(cue.text))
        for cue in bundle.primary_cues
    ), bundle.secondary_cues


def _decode_asset(
    content: TimedTextContent, payload: bytes, configuration: str
) -> list[MaterialResourceReadings]:
    try:
        result = decode_readings(payload, content.material_text().text_resources())
        if result.configuration != configuration:
            raise ValueError("分词配置与资产不一致")
    except ValueError as exc:
        raise HTTPException(409, "字幕注音无法读取，请重新打开视频") from exc
    return result.resources


async def get_readings(
    session: AsyncSession,
    material_id: str,
    version_id: str,
    generation_id: str | None = None,
) -> MaterialReadingsResponse:
    material = await _require_video(session, material_id)
    identity = MaterialIdentity.from_material(material)
    if version_id != identity.version_id:
        raise HTTPException(409, "字幕版本已变化，请重新打开视频")
    generation = (
        await session.execute(
            _generation_query(identity, generation_id).with_only_columns(
                MaterialReadingsGeneration.id,
                MaterialReadingsGeneration.payload,
                MaterialReadingsGeneration.configuration,
            )
        )
    ).one_or_none()
    if generation is None:
        raise HTTPException(404, "字幕注音不可用")
    asset_id, payload, configuration = generation
    content = await _load_content(session, identity)
    await session.rollback()
    resources = await asyncio.to_thread(_decode_asset, content, payload, configuration)
    await _check_identity(session, identity)
    return MaterialReadingsResponse(
        material_id=material_id,
        version_id=version_id,
        generation_id=asset_id,
        resources=resources,
    )


async def update_preferences(
    session: AsyncSession, material_id: str, data: VideoBindingPreferencesUpdate
) -> VideoPlayerBinding:
    try:
        await begin_write(session)
        await _require_video(session, material_id)
        binding = await session.get(MediaFileBinding, material_id)
        if binding is None:
            raise HTTPException(404, "视频文件尚未绑定")
        if binding.binding_revision != data.expected_binding_revision:
            raise HTTPException(409, "视频绑定已更新，请刷新后重试")
        if "preferred_audio_stream" in data.model_fields_set:
            audio_index = data.preferred_audio_stream
            if audio_index is not None:
                probe = VideoProbeInfo.model_validate(binding.probe_json)
                if not any(
                    stream.codec_type == "audio" and stream.index == audio_index
                    for stream in probe.streams
                ):
                    raise HTTPException(422, "所选音轨不在已绑定的视频中")
            binding.preferred_audio_stream = audio_index
        if "sync_offset_ms" in data.model_fields_set:
            binding.sync_offset_ms = data.sync_offset_ms
        binding.binding_revision += 1
        # The binding timestamp scopes the automatic cover to the physical file.
        result = _binding_response(binding)
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise


async def save_position(
    session: AsyncSession, material_id: str, data: VideoPlaybackPositionUpdate
) -> VideoPlaybackPosition:
    try:
        await begin_write(session)
        material = await _require_video(session, material_id)
        if material.version_id != data.version_id:
            raise HTTPException(422, "播放位置不适用于当前字幕版本")
        position = await session.get(MediaPlaybackPosition, material_id)
        revision = position.revision if position else 0
        if revision != data.expected_revision:
            raise HTTPException(409, "播放位置已更新，请刷新后重试")
        if position is None:
            position = MediaPlaybackPosition(material_id=material_id)
            session.add(position)
        position.position_ms = data.position_ms
        position.playback_rate = data.playback_rate
        position.display_prefs_json = data.display_prefs.model_dump(mode="json")
        position.revision = revision + 1
        position.updated_at = utc_now()
        result = _position_response(position)
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise
