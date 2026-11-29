"""Transactional managed EPUB publication and validated reading state."""

import asyncio
import hashlib
from datetime import datetime
from typing import TYPE_CHECKING

from fastapi import FastAPI, HTTPException, Request
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.epub_storage import encode as encode_epub
from app.ids import new_ulid
from app.material_models import (
    ChapterReadingPosition,
    EpubMaterial,
    Material,
    ReadingPosition,
    TimedTextMaterial,
)
from app.material_schemas import (
    ChapterResource,
    ChapterSummary,
    MaterialChapterResponse,
    MaterialDeleteImpact,
    MaterialDeleteResult,
    MaterialImportResponse,
    MaterialResponse,
    MaterialSummary,
    MaterialType,
    PositionAnchor,
    ReadingPositionResponse,
    ReadingPositionUpdate,
)
from app.models import Segment, SegmentMaterialProvenance, Source
from app.readings_schemas import MaterialReadingsPrepare
from app.services import readings
from app.services.epub import EpubError, compile_epub_bytes
from app.services.epub_readings import text_resources
from app.services.material_cleanup import clear_material_assets
from app.services.material_content import (
    MaterialIdentity,
    load_epub_content,
)
from app.services.material_content import (
    require_material as require_material,
)
from app.services.position_progress import chapter_progress
from app.services.sources import (
    analysis_count_for_segments,
    as_utc,
    begin_write,
    discussion_counts,
    notify_content_deleted,
    require_source,
    soft_delete_segments,
    utc_now,
)

if TYPE_CHECKING:
    from app.services.reader_views import ReaderViews

MAX_UPLOAD_BYTES = 32 * 1024 * 1024


def summary(material: Material, warnings: list[str]) -> MaterialSummary:
    return MaterialSummary(
        material_type=material.material_type,
        id=material.id,
        source_id=material.source_id,
        title=material.title,
        source_sha256=material.source_sha256,
        version_id=material.version_id,
        product_sha256=material.product_sha256,
        contract_version=material.contract_version,
        created_at=as_utc(material.created_at),
        warnings=warnings,
    )


async def response(session: AsyncSession, material: Material) -> MaterialResponse:
    content = await load_epub_content(session, MaterialIdentity.from_material(material))
    book = await asyncio.to_thread(content.book)
    position = await session.get(ReadingPosition, material.id)
    chapter_rows = {
        row.chapter_id: row
        for row in (
            await session.scalars(
                select(ChapterReadingPosition).where(
                    ChapterReadingPosition.material_id == material.id
                )
            )
        ).all()
    }

    def position_response(row: ReadingPosition | ChapterReadingPosition) -> ReadingPositionResponse:
        anchor = PositionAnchor.model_validate_json(row.payload)
        return ReadingPositionResponse(
            **anchor.model_dump(),
            revision=row.revision,
            updated_at=as_utc(row.updated_at),
            progress=chapter_progress(book, anchor),
        )

    return MaterialResponse(
        **summary(material, list(content.warnings)).model_dump(),
        chapters=[
            ChapterSummary(id=c.id, title=c.title, level=c.level, part_count=len(c.parts))
            for c in book.chapters
        ],
        reading_position=position_response(position) if position else None,
        chapter_positions=[
            position_response(chapter_rows[c.id]) for c in book.chapters if c.id in chapter_rows
        ],
    )


async def list_materials(session: AsyncSession, source_id: str) -> list[MaterialSummary]:
    await require_source(session, source_id)
    rows = (
        await session.execute(
            select(Material, EpubMaterial.warnings)
            .outerjoin(EpubMaterial, EpubMaterial.material_id == Material.id)
            .where(
                Material.source_id == source_id,
                Material.material_type == "book",
                Material.deleted_at.is_(None),
            )
            .order_by(Material.created_at, Material.id)
        )
    ).all()
    return [summary(material, warnings or []) for material, warnings in rows]


async def reject_deleted_import(
    session: AsyncSession,
    source_id: str,
    digest: str,
    started_at: datetime,
    *,
    material_type: MaterialType = "book",
) -> None:
    """A request predating removal cannot recreate or publish into its replacement."""
    removed = await session.scalar(
        select(Material.id)
        .where(
            Material.source_id == source_id,
            Material.source_sha256 == digest,
            Material.material_type == material_type,
            Material.deleted_at >= started_at,
        )
        .limit(1)
    )
    if removed is not None:
        raise HTTPException(404, "素材已删除，请重新导入")


async def import_material(
    session: AsyncSession, source_id: str, request: Request
) -> MaterialImportResponse:
    if request.headers.get("content-type", "").split(";")[0].strip() != "application/epub+zip":
        raise HTTPException(415, "请上传 EPUB 文件")
    started_at = utc_now()
    await require_source(session, source_id)
    await session.rollback()  # Release the read snapshot before bounded compilation.
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > MAX_UPLOAD_BYTES:
            raise HTTPException(413, "EPUB 文件超过 32 MB，请选择较小的文件")
        data.extend(chunk)
    raw = bytes(data)
    del data
    digest = hashlib.sha256(raw).hexdigest()
    await reject_deleted_import(session, source_id, digest, started_at)
    existing = await session.scalar(
        select(Material)
        .join(Source, Material.source_id == Source.id)
        .where(
            Material.source_id == source_id,
            Material.source_sha256 == digest,
            Material.material_type == "book",
            Material.deleted_at.is_(None),
            Source.deleted_at.is_(None),
        )
    )
    if existing is not None:
        existing_id, existing_version = existing.id, existing.version_id
        await session.rollback()
        await readings.prepare(
            session, existing_id, MaterialReadingsPrepare(version_id=existing_version)
        )
        await session.rollback()
        try:
            await begin_write(session)
            await require_source(session, source_id)
            await reject_deleted_import(session, source_id, digest, started_at)
            existing = await require_material(session, existing_id)
            await session.commit()
            return MaterialImportResponse(material=await response(session, existing), reused=True)
        except BaseException:
            await session.rollback()
            raise
    await session.rollback()
    try:
        book = await asyncio.to_thread(compile_epub_bytes, raw)
    except EpubError as exc:
        raise HTTPException(422, str(exc)) from exc
    generated = await readings.build(text_resources(book))
    compiled = await asyncio.to_thread(encode_epub, book)
    try:
        await begin_write(session)
        await require_source(session, source_id)
        await reject_deleted_import(session, source_id, digest, started_at)
        material = await session.scalar(
            select(Material).where(
                Material.source_id == source_id,
                Material.source_sha256 == digest,
                Material.material_type == "book",
                Material.deleted_at.is_(None),
            )
        )
        reused = material is not None
        if material is None:
            material = Material(
                id=new_ulid(),
                source_id=source_id,
                title=book.title,
                source_sha256=digest,
                version_id=new_ulid(),
                product_sha256=book.product_sha256,
                contract_version=book.contract,
                material_type="book",
                created_at=utc_now(),
            )
            session.add(material)
            await session.flush()
            session.add(
                EpubMaterial(
                    material_id=material.id,
                    original_bytes=raw,
                    warnings=book.warnings,
                    compiled_bundle=compiled,
                )
            )
        await readings.publish(session, material, generated, None)
        await session.commit()
        return MaterialImportResponse(material=await response(session, material), reused=reused)
    except BaseException:
        await session.rollback()
        raise


async def get_material(session: AsyncSession, material_id: str) -> MaterialResponse:
    material = await require_material(session, material_id)
    if material.material_type == "video":
        warnings = await session.scalar(
            select(TimedTextMaterial.warnings).where(TimedTextMaterial.material_id == material_id)
        )
        return MaterialResponse(
            **summary(material, warnings or []).model_dump(), chapters=[], reading_position=None
        )
    return await response(session, material)


async def get_chapter(
    session: AsyncSession, material_id: str, chapter_id: str
) -> MaterialChapterResponse:
    material = await require_material(session, material_id)
    content = await load_epub_content(session, MaterialIdentity.from_material(material))
    book = await asyncio.to_thread(content.book)
    chapter = next((c for c in book.chapters if c.id == chapter_id), None)
    if chapter is None:
        raise HTTPException(404, "章节不存在")
    ids = {p.resource_id for p in chapter.parts}
    return MaterialChapterResponse(
        material_id=material.id,
        version_id=material.version_id,
        **chapter.model_dump(),
        resources=[ChapterResource(**r.model_dump()) for r in book.resources if r.id in ids],
    )


async def save_position(
    session: AsyncSession,
    material_id: str,
    data: ReadingPositionUpdate,
    *,
    reader_views: "ReaderViews",
) -> ReadingPositionResponse:
    try:
        anchor = PositionAnchor.model_validate(data.model_dump(exclude={"expected_revision"}))
        prepared = await reader_views.validate_position(material_id, data)
        await session.rollback()
        await begin_write(session)
        material = await require_material(session, material_id)
        if material.version_id != data.version_id:
            raise HTTPException(422, "阅读位置不适用于当前版本，请重新打开本书")
        if prepared.identity != MaterialIdentity.from_material(material):
            raise HTTPException(409, "原书版本已变化，请重新打开本书")
        position = await session.get(ReadingPosition, material_id)
        revision = position.revision if position else 0
        if data.expected_revision != revision:
            raise HTTPException(409, "阅读位置已更新，请刷新后重试")
        now = utc_now()
        if position is None:
            position = ReadingPosition(
                material_id=material_id,
                revision=revision + 1,
                payload=anchor.model_dump_json(),
                updated_at=now,
            )
            session.add(position)
        else:
            position.revision += 1
            position.payload = anchor.model_dump_json()
            position.updated_at = now
        chapter_position = await session.get(ChapterReadingPosition, (material_id, data.chapter_id))
        if chapter_position is None:
            chapter_position = ChapterReadingPosition(
                material_id=material_id, chapter_id=data.chapter_id
            )
            session.add(chapter_position)
        chapter_position.revision = position.revision
        chapter_position.payload = anchor.model_dump_json()
        chapter_position.updated_at = now
        result = ReadingPositionResponse(
            **anchor.model_dump(),
            revision=position.revision,
            updated_at=now,
            progress=prepared.progress,
        )
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise


async def require_material_delete_target(session: AsyncSession, material_id: str) -> None:
    """An existing tombstone remains an explicit target for cleanup and retries."""
    existing_id = await session.scalar(
        select(Material.id)
        .join(Source, Material.source_id == Source.id)
        .where(Material.id == material_id, Source.deleted_at.is_(None))
    )
    if existing_id is None:
        raise HTTPException(404, "素材不存在")


async def material_segment_ids(
    session: AsyncSession, material_id: str, *, include_deleted: bool = False
) -> list[str]:
    statement = (
        select(Segment.id)
        .join(SegmentMaterialProvenance, SegmentMaterialProvenance.segment_id == Segment.id)
        .join(Material, Material.id == SegmentMaterialProvenance.material_id)
        .where(
            SegmentMaterialProvenance.material_id == material_id,
            Segment.source_id == Material.source_id,
            SegmentMaterialProvenance.source_id == Material.source_id,
        )
        .order_by(Segment.id)
    )
    if not include_deleted:
        statement = statement.where(Segment.deleted_at.is_(None))
    return list((await session.scalars(statement)).all())


async def material_delete_impact(
    session: AsyncSession, material_id: str, *, delete_learning_content: bool = False
) -> MaterialDeleteImpact:
    await require_material_delete_target(session, material_id)
    ids = await material_segment_ids(session, material_id)
    from app.services.translations import delete_impact

    translations = await delete_impact(
        session, material_id, excluded_segment_ids=ids if delete_learning_content else []
    )
    threads, messages, jobs = await discussion_counts(session, ids)
    return MaterialDeleteImpact(
        **translations.model_dump(),
        segment_count=len(ids),
        analysis_count=await analysis_count_for_segments(session, ids),
        thread_count=threads,
        message_count=messages,
        active_job_count=jobs,
    )


async def delete_material(
    session: AsyncSession,
    material_id: str,
    application: FastAPI,
    *,
    delete_learning_content: bool = False,
) -> MaterialDeleteResult:
    """Keep a tombstone and atomically remove assets and the selected learning content."""
    async with application.state.chat_dispatch_lock:
        try:
            await begin_write(session)
            await require_material_delete_target(session, material_id)
            deleted = utc_now()
            ids = (
                await material_segment_ids(session, material_id) if delete_learning_content else []
            )
            cancelled = await soft_delete_segments(session, ids, deleted)
            from app.services.translations import revoke_tasks

            await revoke_tasks(session, material_id=material_id)
            await clear_material_assets(
                session, select(Material.id).where(Material.id == material_id), deleted
            )
            # Include earlier soft deletions so a lost response can be safely replayed.
            deleted_ids = (
                await material_segment_ids(session, material_id, include_deleted=True)
                if delete_learning_content
                else []
            )
            await session.commit()
        except BaseException:
            await session.rollback()
            raise
    await application.state.video_playback.invalidate_material(material_id)
    await notify_content_deleted(application, cancelled, translations_revoked=True)
    return MaterialDeleteResult(material_id=material_id, deleted_segment_ids=deleted_ids)
