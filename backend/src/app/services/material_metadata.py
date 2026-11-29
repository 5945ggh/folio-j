"""Read-only details and serialized atomic presentation edits."""

import asyncio
import base64
import binascii
from dataclasses import dataclass
from typing import cast

from fastapi import HTTPException
from sqlalchemy.ext.asyncio import AsyncSession

from app.catalog_schemas import ReadingStatus
from app.material_models import (
    Material,
    MaterialCover,
    MaterialCustomCover,
    MaterialUsage,
    MediaFileBinding,
)
from app.metadata_schemas import (
    MaterialDetailsResponse,
    MaterialMetadataUpdate,
    VideoBindingDetails,
)
from app.services.covers import MAX_COVER_BYTES, cover_url, valid_static_raster
from app.services.material_content import (
    EpubContent,
    MaterialContent,
    MaterialIdentity,
    load_material_content,
)
from app.services.materials import require_material, summary
from app.services.sources import as_utc, begin_write, require_source
from app.video_schemas import VideoProbeInfo


@dataclass(frozen=True)
class _ContentFacts:
    warnings: tuple[str, ...]
    original_title: str | None = None
    chapter_count: int = 0
    duration_ms: int | None = None
    primary_cue_count: int | None = None
    secondary_cue_count: int | None = None


def _content_facts(content: MaterialContent) -> _ContentFacts:
    if isinstance(content, EpubContent):
        book = content.book()
        return _ContentFacts(
            content.warnings, original_title=book.title, chapter_count=len(book.chapters)
        )
    bundle = content.bundle()
    return _ContentFacts(
        content.warnings,
        duration_ms=content.duration_ms,
        primary_cue_count=len(bundle.primary_cues),
        secondary_cue_count=len(bundle.secondary_cues),
    )


async def get_details(session: AsyncSession, material_id: str) -> MaterialDetailsResponse:
    material = await require_material(session, material_id)
    content = await load_material_content(session, MaterialIdentity.from_material(material))
    return await _details(session, material, await asyncio.to_thread(_content_facts, content))


async def _details(
    session: AsyncSession, material: Material, facts: _ContentFacts
) -> MaterialDetailsResponse:
    material_id = material.id
    source = await require_source(session, material.source_id)
    usage = await session.get(MaterialUsage, material_id)
    cached = await session.get(MaterialCover, material_id)
    custom = await session.get(MaterialCustomCover, material_id) is not None
    binding = (
        await session.get(MediaFileBinding, material_id)
        if material.material_type == "video"
        else None
    )
    item = summary(material, list(facts.warnings))
    return MaterialDetailsResponse(
        type=item.material_type,
        **item.model_dump(),
        source_title=source.title,
        cover_url=cover_url(
            material,
            custom=custom,
            binding_updated_at=binding.updated_at if binding else None,
            cache_id=cached.material_id if cached else None,
            media_type=cached.media_type if cached else None,
            rule_version=cached.rule_version if cached else None,
        ),
        status=cast(ReadingStatus, usage.status if usage else "not_started"),
        usage_revision=usage.revision if usage else 0,
        last_opened_at=as_utc(usage.last_opened_at) if usage and usage.last_opened_at else None,
        original_title=facts.original_title,
        chapter_count=facts.chapter_count,
        duration_ms=facts.duration_ms,
        primary_cue_count=facts.primary_cue_count,
        secondary_cue_count=facts.secondary_cue_count,
        binding=VideoBindingDetails(
            media_path=binding.media_path,
            media_fingerprint=binding.media_fingerprint,
            probe=VideoProbeInfo.model_validate(binding.probe_json),
            binding_revision=binding.binding_revision,
        )
        if binding
        else None,
        metadata_revision=material.metadata_revision,
        custom_cover=custom,
    )


def decode_cover(data: MaterialMetadataUpdate) -> bytes | None:
    if data.cover is None:
        return None
    try:
        image = base64.b64decode(data.cover.data_base64, validate=True)
    except (ValueError, binascii.Error) as exc:
        raise HTTPException(422, "封面图片无法读取，请重新选择图片") from exc
    if len(image) > MAX_COVER_BYTES:
        raise HTTPException(422, "封面图片超过 4 MB")
    if not valid_static_raster(image, data.cover.media_type):
        raise HTTPException(422, "请使用不超过 1600 万像素的静态 PNG / JPEG 图片")
    return image


async def update_metadata(
    session: AsyncSession, material_id: str, data: MaterialMetadataUpdate
) -> MaterialDetailsResponse:
    image = await asyncio.to_thread(decode_cover, data)
    try:
        material = await require_material(session, material_id)
        identity = MaterialIdentity.from_material(material)
        content = await load_material_content(session, identity)
        await session.rollback()
        facts = await asyncio.to_thread(_content_facts, content)
        del content

        await begin_write(session)
        material = await require_material(session, material_id)
        if MaterialIdentity.from_material(material) != identity:
            raise HTTPException(409, "素材版本已更新，请刷新后重试")
        if material.metadata_revision != data.expected_revision:
            raise HTTPException(409, "素材信息已更新，请刷新后重试")
        material.title = data.title
        material.metadata_revision += 1
        if data.cover_action != "keep":
            custom = await session.get(MaterialCustomCover, material_id)
            if data.cover_action == "reset":
                if custom is not None:
                    await session.delete(custom)
            elif data.cover is not None and image is not None:
                if custom is None:
                    custom = MaterialCustomCover(material_id=material_id)
                    session.add(custom)
                custom.media_type = data.cover.media_type
                custom.data = image
        await session.flush()
        details = await _details(session, material, facts)
        await session.commit()
    except BaseException:
        await session.rollback()
        raise
    return details
