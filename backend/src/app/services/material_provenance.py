"""Strict material reference validation and atomic Segment creation receipts."""

import asyncio
import hashlib
import json
import unicodedata
from dataclasses import dataclass
from typing import cast

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.catalog_schemas import SegmentProvenanceSummary
from app.epub_schemas import CompiledBook, CompiledResource
from app.epub_storage import decode as decode_epub
from app.ids import new_ulid
from app.material_models import EpubMaterial, Material
from app.models import Segment, SegmentMaterialProvenance, Source
from app.provenance_schemas import (
    ASSEMBLY_RULE,
    MAX_PROVENANCE_CONTEXT,
    MAX_PROVENANCE_MATCHES,
    MAX_PROVENANCE_TEXT,
    MaterialProvenance,
    MaterialProvenanceRange,
    ProvenancePart,
    SegmentProvenanceResponse,
)
from app.schemas import SegmentCreate, SegmentProvenanceMatches, SegmentResponse
from app.services.material_content import EpubContent, MaterialIdentity, load_material_content
from app.services.sources import (
    begin_write,
    lock_segment_text,
    require_segment,
    require_source,
    segment_response,
    segment_text_sha256,
    utc_now,
)
from app.translation_schemas import TranslationResultResponse


class ProvenanceError(ValueError):
    def __init__(self, message: str, *, snapshot: bool = False) -> None:
        super().__init__(message)
        self.snapshot = snapshot


def failure(code: str, message: str, status: int = 422) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message})


def identity_payload(reference: MaterialProvenance) -> str:
    return json.dumps(
        [
            reference.material_id,
            reference.version_id,
            [
                [item.resource_id, item.spine_index, item.start, item.end]
                for item in reference.ranges
            ],
        ],
        ensure_ascii=True,
        separators=(",", ":"),
    )


def identity_sha256(reference: MaterialProvenance) -> str:
    return hashlib.sha256(identity_payload(reference).encode()).hexdigest()


# Unicode White_Space, matching JavaScript /\p{White_Space}/u rather than str.isspace().
_TRANSLATION_EDGE_SPACE = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000"
)


def translation_reference_matches(left: MaterialProvenance, right: MaterialProvenance) -> bool:
    """Compare exact locations after trimming only the complete ordered target's edges."""
    if (left.contract_version, left.material_id, left.version_id) != (
        right.contract_version,
        right.material_id,
        right.version_id,
    ):
        return False

    def trimmed(reference: MaterialProvenance) -> list[tuple[str, int, int, int, str, str]]:
        ranges = list(reference.ranges)
        while ranges:
            item = ranges[0]
            exact = item.exact.lstrip(_TRANSLATION_EDGE_SPACE)
            if exact:
                ranges[0] = item.model_copy(
                    update={"start": item.start + len(item.exact) - len(exact), "exact": exact}
                )
                break
            ranges.pop(0)
        while ranges:
            item = ranges[-1]
            exact = item.exact.rstrip(_TRANSLATION_EDGE_SPACE)
            if exact:
                ranges[-1] = item.model_copy(
                    update={"end": item.end - len(item.exact) + len(exact), "exact": exact}
                )
                break
            ranges.pop()
        canonical: list[tuple[str, int, int, int, str, str]] = []
        for item in ranges:
            if canonical and (
                canonical[-1][0] == item.resource_id
                and canonical[-1][1] == item.spine_index
                and canonical[-1][3] == item.start
                and canonical[-1][5] == item.text_sha256
            ):
                previous = canonical.pop()
                canonical.append(
                    (*previous[:3], item.end, previous[4] + item.exact, item.text_sha256)
                )
            else:
                canonical.append(
                    (
                        item.resource_id,
                        item.spine_index,
                        item.start,
                        item.end,
                        item.exact,
                        item.text_sha256,
                    )
                )
        return canonical

    target = trimmed(left)
    return bool(target) and target == trimmed(right)


def _resource(book: CompiledBook, item: MaterialProvenanceRange) -> CompiledResource:
    if item.spine_index >= len(book.resources):
        raise ProvenanceError("无法找到原文位置，请重新选择")
    resource = book.resources[item.spine_index]
    if resource.id != item.resource_id:
        raise ProvenanceError("原文与所选位置不符，请重新选择")
    if any(
        other.text != resource.text or other.text_sha256 != resource.text_sha256
        for other in book.resources
        if other.id == resource.id
    ):
        raise ProvenanceError("书籍原文与所选内容不符，请重新打开本书", snapshot=True)
    try:
        digest = hashlib.sha256(resource.text.encode()).hexdigest()
    except UnicodeError as exc:
        raise ProvenanceError("书籍原文无法读取，请重新打开本书", snapshot=True) from exc
    if (
        unicodedata.normalize("NFC", resource.text) != resource.text
        or digest != resource.text_sha256
        or digest != item.text_sha256
    ):
        raise ProvenanceError("书籍原文与所选内容不符，请重新打开本书", snapshot=True)
    if item.end > len(resource.text):
        raise ProvenanceError("选区超出原文范围，请重新选择")
    if item.exact != resource.text[item.start : item.end]:
        raise ProvenanceError("书籍原文与所选内容不符，请重新选择", snapshot=True)
    return resource


def project_ranges(
    book: CompiledBook,
    reference: MaterialProvenance,
) -> tuple[str, list[ProvenancePart]]:
    """Project all ranges into one continuous chapter interval without sorting input."""
    chosen_chapter: str | None = None
    previous_end: int | None = None
    projections: list[ProvenancePart] = []
    for range_index, item in enumerate(reference.ranges):
        matches: list[tuple[str, int, int, list[ProvenancePart]]] = []
        for chapter in book.chapters:
            offset = 0
            cursor = item.start
            start_position: int | None = None
            end_position = 0
            pieces: list[ProvenancePart] = []
            for part_index, part in enumerate(chapter.parts):
                if part.start < 0 or part.end < part.start:
                    raise ProvenanceError("章节范围无法识别，请重新打开本书")
                if part.resource_id == item.resource_id and part.spine_index == item.spine_index:
                    left, right = max(item.start, part.start), min(item.end, part.end)
                    if left < right:
                        position = offset + left - part.start
                        if left != cursor or (pieces and position != end_position):
                            break
                        if start_position is None:
                            start_position = offset + left - part.start
                        pieces.append(
                            ProvenancePart(
                                range_index=range_index,
                                part_index=part_index,
                                resource_id=item.resource_id,
                                spine_index=item.spine_index,
                                start=left,
                                end=right,
                            )
                        )
                        cursor = right
                        end_position = offset + right - part.start
                offset += part.end - part.start
            if cursor == item.end and start_position is not None:
                matches.append((chapter.id, start_position, end_position, pieces))
        if len(matches) != 1:
            raise ProvenanceError("请在同一章节内重新选择原文")
        chapter_id, start, end, pieces = matches[0]
        if chosen_chapter is None:
            chosen_chapter = chapter_id
        if chosen_chapter != chapter_id or (previous_end is not None and previous_end != start):
            raise ProvenanceError("请在同一章节内选择一段连续原文")
        previous_end = end
        projections.extend(pieces)
    if chosen_chapter is None:
        raise ProvenanceError("请先选择原文")
    return chosen_chapter, projections


def validate_reference(
    book: CompiledBook,
    reference: MaterialProvenance,
) -> tuple[MaterialProvenance, str, str, list[ProvenancePart]]:
    """Validate exact snapshots, then canonicalize adjacent same-occurrence slices."""
    resources = [_resource(book, item) for item in reference.ranges]
    project_ranges(book, reference)
    canonical: list[MaterialProvenanceRange] = []
    for item, resource in zip(reference.ranges, resources, strict=True):
        if canonical and (
            canonical[-1].resource_id == item.resource_id
            and canonical[-1].spine_index == item.spine_index
            and canonical[-1].end == item.start
        ):
            previous = canonical.pop()
            item = item.model_copy(
                update={"start": previous.start, "exact": previous.exact + item.exact}
            )
        canonical.append(
            item.model_copy(
                update={
                    "prefix": resource.text[
                        max(0, item.start - MAX_PROVENANCE_CONTEXT) : item.start
                    ],
                    "suffix": resource.text[item.end : item.end + MAX_PROVENANCE_CONTEXT],
                }
            )
        )
    normalized = reference.model_copy(update={"ranges": canonical})
    assembled = unicodedata.normalize("NFC", "".join(item.exact for item in canonical))
    if not assembled.strip() or len(assembled) > MAX_PROVENANCE_TEXT:
        raise ProvenanceError(f"请选取非空原文，最多 {MAX_PROVENANCE_TEXT} 个字符")
    chapter, parts = project_ranges(book, normalized)
    return normalized, assembled, chapter, parts


@dataclass(frozen=True)
class PreparedReference:
    reference: MaterialProvenance
    text: str
    chapter_id: str
    parts: list[ProvenancePart]
    source_id: str
    product_sha256: str
    contract_version: str
    compiled_bundle: bytes


def _validate_bundle(
    material: EpubContent,
    reference: MaterialProvenance,
) -> tuple[MaterialProvenance, str, str, list[ProvenancePart]]:
    try:
        book = decode_epub(material.compiled_bundle)
    except ValueError as exc:
        raise ProvenanceError("书籍内容无法读取，请重新打开本书", snapshot=True) from exc
    if (
        book.product_sha256 != material.identity.product_sha256
        or book.contract != material.identity.contract_version
    ):
        raise ProvenanceError("书籍内容与当前版本不符，请重新打开本书", snapshot=True)
    return validate_reference(book, reference)


async def prepare_reference(
    session: AsyncSession,
    source_id: str,
    reference: MaterialProvenance,
) -> PreparedReference:
    """Read immutable bytes, release the snapshot, then perform bounded validation."""
    await require_source(session, source_id)
    material = await session.scalar(
        select(Material).where(
            Material.id == reference.material_id,
            Material.source_id == source_id,
            Material.deleted_at.is_(None),
        )
    )
    if material is None:
        raise failure("not_found", "书籍不存在或不属于当前来源", 404)
    if material.version_id != reference.version_id:
        raise failure("stale_provenance", "原书版本不可用，请重新打开本书", 409)
    try:
        content = await load_material_content(session, MaterialIdentity.from_material(material))
    except HTTPException as exc:
        if exc.status_code == 404:
            raise failure("not_found", "书籍不存在", 404) from exc
        raise failure("invalid_provenance", "书籍内容无法读取，请重新打开本书") from exc
    # Capture values before rollback expires ORM state.
    source, product, contract, compiled = (
        material.source_id,
        material.product_sha256,
        material.contract_version,
        content.compiled_bundle,
    )
    # Validation runs in a thread on an independent value, never a live ORM object.
    await session.rollback()
    try:
        normalized, target, chapter, parts = await asyncio.to_thread(
            _validate_bundle,
            content,
            reference,
        )
    except ProvenanceError as exc:
        raise failure("invalid_provenance", str(exc)) from exc
    return PreparedReference(
        normalized, target, chapter, parts, source, product, contract, compiled
    )


async def recheck_reference(session: AsyncSession, prepared: PreparedReference) -> Material:
    """Recheck visibility and every immutable input under the caller's transaction."""
    await require_source(session, prepared.source_id)
    material = await session.scalar(
        select(Material)
        .where(
            Material.id == prepared.reference.material_id,
            Material.source_id == prepared.source_id,
            Material.deleted_at.is_(None),
        )
        .execution_options(populate_existing=True)
    )
    if material is None:
        raise failure("not_found", "书籍已删除", 404)
    if (
        material.version_id != prepared.reference.version_id
        or material.product_sha256 != prepared.product_sha256
        or material.contract_version != prepared.contract_version
        or await session.scalar(
            select(EpubMaterial.compiled_bundle).where(EpubMaterial.material_id == material.id)
        )
        != prepared.compiled_bundle
    ):
        raise failure("stale_provenance", "原书内容已变化，请重新打开本书", 409)
    return material


def request_payload(data: SegmentCreate) -> str:
    return json.dumps(
        data.model_dump(mode="json", exclude_unset=True),
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    )


async def replay_creation(
    session: AsyncSession,
    source_id: str,
    data: SegmentCreate,
) -> SegmentResponse | None:
    await require_source(session, source_id)
    receipt = await session.scalar(
        select(SegmentMaterialProvenance).where(
            SegmentMaterialProvenance.source_id == source_id,
            SegmentMaterialProvenance.request_id == str(data.request_id),
        )
    )
    if receipt is None:
        return None
    segment = await require_segment(session, receipt.segment_id)
    if receipt.request_payload != request_payload(data):
        raise failure("idempotency_conflict", "片段已提交，如需修改请先刷新", 409)
    return segment_response(segment)


async def create_material_segment(
    session: AsyncSession,
    source_id: str,
    data: SegmentCreate,
) -> SegmentResponse:
    from app.services.translations import get_result

    reference = data.material_provenance
    if reference is None or data.request_id is None:
        raise failure("invalid_provenance", "保存所需的书籍出处不完整，请重新选择原文后保存")
    try:
        replay = await replay_creation(session, source_id, data)
        if replay is not None:
            await session.rollback()
            return replay
        await session.rollback()
        prepared = await prepare_reference(session, source_id, reference)
        if data.text is not None and data.text != prepared.text:
            raise failure("invalid_provenance", "原文与书籍出处不符，请重新选择")
        translation_reference: PreparedReference | None = None
        translation: TranslationResultResponse | None = None
        if data.translation_result_id is not None:
            translation = await get_result(session, data.translation_result_id)
            if translation.reader_deleted:
                raise failure("not_found", "阅读器中的翻译记录已删除", 404)
            if translation.source_id != source_id or not translation_reference_matches(
                prepared.reference, translation.material_provenance
            ):
                raise failure("invalid_provenance", "译文与所选原文的出处不符，请重新选择")
            translation_reference = await prepare_reference(
                session, source_id, translation.material_provenance
            )
            if (
                translation_reference.text != translation.text
                or identity_sha256(translation_reference.reference) != translation.identity_sha256
            ):
                raise failure("invalid_provenance", "译文与所选书籍不符，请重新选择")
        await begin_write(session)
        # Another request may have committed while validation ran outside the write lock.
        replay = await replay_creation(session, source_id, data)
        if replay is not None:
            await session.commit()
            return replay
        await recheck_reference(session, prepared)
        if translation_reference is not None:
            assert translation is not None and data.translation_result_id is not None
            await recheck_reference(session, translation_reference)
            current = await get_result(session, data.translation_result_id)
            if current.reader_deleted:
                raise failure("not_found", "阅读器中的翻译记录已删除", 404)
            if current.model_dump(exclude={"adopted_segment_ids"}) != translation.model_dump(
                exclude={"adopted_segment_ids"}
            ):
                raise failure("stale_provenance", "译文已变化，请刷新后重试", 409)
        created = utc_now()
        segment = Segment(
            id=new_ulid(),
            source_id=source_id,
            text=prepared.text,
            created_at=created,
            updated_at=created,
            revision=1,
            **data.model_dump(
                exclude={"text", "request_id", "material_provenance", "translation_result_id"}
            ),
        )
        lock_segment_text(segment, created)
        segment.material_provenance = SegmentMaterialProvenance(
            source_id=source_id,
            material_id=reference.material_id,
            version_id=reference.version_id,
            payload=prepared.reference.model_dump_json(),
            identity_sha256=identity_sha256(prepared.reference),
            request_id=str(data.request_id),
            request_payload=request_payload(data),
            assembly_rule=ASSEMBLY_RULE,
            created_at=created,
        )
        session.add(segment)
        await session.flush()
        if data.translation_result_id is not None:
            from app.translation_models import TranslationAdoption

            session.add(
                TranslationAdoption(
                    id=new_ulid(),
                    request_id=str(data.request_id),
                    request_payload=request_payload(data),
                    result_id=data.translation_result_id,
                    segment_id=segment.id,
                    created_at=created,
                    adopted_payload=json.dumps(
                        {
                            "action": "create",
                            "fields": {
                                "translation": segment.translation,
                                "context_before": segment.context_before,
                                "context_after": segment.context_after,
                            },
                            "text_sha256": segment_text_sha256(segment.text),
                        },
                        ensure_ascii=True,
                        sort_keys=True,
                        separators=(",", ":"),
                    ),
                )
            )
            await session.flush()
        result = segment_response(segment)
        await session.commit()
        return result
    except BaseException:
        await session.rollback()
        raise


def _matches_saved_reference(segment: Segment, prepared: PreparedReference) -> bool:
    origin = segment.material_provenance
    if origin is None or (
        origin.assembly_rule != ASSEMBLY_RULE
        or origin.source_id != segment.source_id
        or origin.material_id != prepared.reference.material_id
        or origin.version_id != prepared.reference.version_id
        or segment.text != prepared.text
    ):
        return False
    try:
        stored = MaterialProvenance.model_validate_json(origin.payload)
    except ValidationError:
        return False
    if identity_payload(stored) != identity_payload(prepared.reference):
        return False
    # Exact/hash validate historical snapshots; recognition context never defines identity.
    return all(
        old.exact == current.exact and old.text_sha256 == current.text_sha256
        for old, current in zip(stored.ranges, prepared.reference.ranges, strict=True)
    )


async def matches(
    session: AsyncSession,
    source_id: str,
    reference: MaterialProvenance,
) -> SegmentProvenanceMatches:
    try:
        prepared = await prepare_reference(session, source_id, reference)
        await recheck_reference(session, prepared)
        rows = (
            await session.scalars(
                select(Segment)
                .join(SegmentMaterialProvenance, Segment.id == SegmentMaterialProvenance.segment_id)
                .join(Source, Segment.source_id == Source.id)
                .where(
                    Segment.source_id == source_id,
                    Segment.deleted_at.is_(None),
                    Source.deleted_at.is_(None),
                    SegmentMaterialProvenance.identity_sha256
                    == identity_sha256(prepared.reference),
                )
                .order_by(Segment.created_at.desc(), Segment.id.desc())
                .limit(MAX_PROVENANCE_MATCHES + 1)
            )
        ).all()
        visible_matches = [row for row in rows if _matches_saved_reference(row, prepared)]
        result = SegmentProvenanceMatches(
            segments=[segment_response(row) for row in visible_matches[:MAX_PROVENANCE_MATCHES]],
            truncated=len(rows) > MAX_PROVENANCE_MATCHES,
        )
        await session.rollback()
        return result
    except BaseException:
        await session.rollback()
        raise


async def select_existing(
    session: AsyncSession,
    segment_id: str,
    reference: MaterialProvenance,
) -> SegmentResponse:
    try:
        segment = await require_segment(session, segment_id)
        source_id = segment.source_id
        await session.rollback()
        prepared = await prepare_reference(session, source_id, reference)
        await recheck_reference(session, prepared)
        segment = await require_segment(session, segment_id)
        if not _matches_saved_reference(segment, prepared):
            raise failure("stale_provenance", "片段出处与所选原文不符或已不可用，请重新选择", 409)
        result = segment_response(segment)
        await session.rollback()
        return result
    except BaseException:
        await session.rollback()
        raise


def chapter_location(
    book: CompiledBook, chapter_id: str, parts: list[ProvenancePart]
) -> tuple[str | None, int | None]:
    """Derive the chapter name and percentage from immutable part order."""
    chapter = next((item for item in book.chapters if item.id == chapter_id), None)
    if chapter is None:
        return None, None
    label = chapter.title if chapter.title.strip() else None
    if not parts:
        return label, None
    target = parts[0]
    pieces: list[str] = []
    start: int | None = None
    offset = 0
    for index, part in enumerate(chapter.parts):
        if not 0 <= part.spine_index < len(book.resources):
            return label, None
        resource = book.resources[part.spine_index]
        if (
            resource.id != part.resource_id
            or not 0 <= part.start <= part.end <= len(resource.text)
            or unicodedata.normalize("NFC", resource.text) != resource.text
        ):
            return label, None
        try:
            digest = hashlib.sha256(resource.text.encode()).hexdigest()
        except UnicodeError:
            return label, None
        if digest != resource.text_sha256:
            return label, None
        if index == target.part_index:
            if (
                target.resource_id != part.resource_id
                or target.spine_index != part.spine_index
                or not part.start <= target.start < target.end <= part.end
            ):
                return label, None
            start = offset + target.start - part.start
        pieces.append(resource.text[part.start : part.end])
        offset += part.end - part.start
    raw = "".join(pieces)
    whole = unicodedata.normalize("NFC", raw)
    if start is None or not whole:
        return label, None
    prefix = unicodedata.normalize("NFC", raw[:start])
    rest = unicodedata.normalize("NFC", raw[start:])
    if prefix + rest != whole or not 0 <= len(prefix) < len(whole):
        return label, None
    return label, 100 * len(prefix) // len(whole)


def _origin_display(title: str | None, chapter: str | None, percent: int | None) -> str | None:
    position = f"章内约 {percent}%" if percent is not None else None
    return " · ".join(item for item in (title, chapter, position) if item) or None


def _prepared_location(prepared: PreparedReference) -> tuple[str | None, int | None]:
    return chapter_location(
        decode_epub(prepared.compiled_bundle), prepared.chapter_id, prepared.parts
    )


def _display_title(
    segment: Segment, reference: MaterialProvenance, material: Material | None
) -> str | None:
    origin = segment.material_provenance
    if (
        material is None
        or origin is None
        or material.source_id != segment.source_id
        or origin.source_id != segment.source_id
        or origin.material_id != reference.material_id
        or material.id != reference.material_id
    ):
        return None
    return material.title if material.title.strip() else None


async def resolve(session: AsyncSession, segment_id: str) -> SegmentProvenanceResponse:
    segment = await require_segment(session, segment_id)
    origin = segment.material_provenance
    if origin is None:
        return SegmentProvenanceResponse(
            segment_id=segment_id, material_provenance=None, status="none"
        )
    try:
        reference = MaterialProvenance.model_validate_json(origin.payload)
    except ValidationError:
        return SegmentProvenanceResponse(
            segment_id=segment_id, material_provenance=None, status="invalid_reference"
        )
    result = SegmentProvenanceResponse(
        segment_id=segment_id, material_provenance=reference, status="version_unavailable"
    )
    material = await session.get(Material, origin.material_id)
    if material is None:
        return result
    title = _display_title(segment, reference, material)
    result = result.model_copy(update={"display": title, "title": title})
    if material.deleted_at is not None:
        return result.model_copy(update={"status": "material_deleted"})
    if material.version_id != reference.version_id:
        return result
    if (
        material.source_id != segment.source_id
        or origin.source_id != segment.source_id
        or origin.material_id != reference.material_id
        or origin.version_id != reference.version_id
        or origin.assembly_rule != ASSEMBLY_RULE
    ):
        return result.model_copy(update={"status": "invalid_reference"})
    original_text = segment.text
    source_id = segment.source_id
    try:
        prepared = await prepare_reference(session, source_id, reference)
        chapter_title, percent = await asyncio.to_thread(_prepared_location, prepared)
        # Re-read after off-thread work so ancestor/material deletion cannot expose stale success.
        await require_segment(session, segment_id)
        material = await recheck_reference(session, prepared)
    except HTTPException as exc:
        # Ancestor deletion is still a visibility gate, never a historical location status.
        await require_segment(session, segment_id)
        current_material = await session.get(
            Material, reference.material_id, populate_existing=True
        )
        title = _display_title(segment, reference, current_material)
        result = result.model_copy(update={"display": title, "title": title})
        if current_material is not None and current_material.deleted_at is not None:
            return result.model_copy(update={"status": "material_deleted"})
        detail = exc.detail
        if (
            isinstance(detail, dict)
            and cast(dict[str, object], detail).get("code") == "stale_provenance"
        ):
            return result
        return result.model_copy(update={"status": "snapshot_mismatch"})
    title = _display_title(segment, reference, material)
    result = result.model_copy(update={"display": title, "title": title})
    if prepared.text != original_text:
        return result.model_copy(update={"status": "snapshot_mismatch"})
    return result.model_copy(
        update={
            "status": "resolved",
            "chapter_id": prepared.chapter_id,
            "chapter_title": chapter_title,
            "parts": prepared.parts,
            "display": _origin_display(title, chapter_title, percent),
        }
    )


@dataclass(frozen=True)
class _CatalogOrigin:
    source_id: str
    material_id: str
    version_id: str
    assembly_rule: str
    payload: str
    text: str


@dataclass(frozen=True)
class _CatalogMaterial:
    source_id: str
    title: str
    deleted: bool
    version_id: str
    product_sha256: str
    contract_version: str
    compiled_bundle: bytes

    @classmethod
    def snapshot(cls, material: Material, compiled_bundle: bytes | None) -> "_CatalogMaterial":
        return cls(
            material.source_id,
            material.title,
            material.deleted_at is not None,
            material.version_id,
            material.product_sha256,
            material.contract_version,
            compiled_bundle or b"",
        )

    def identity(self) -> tuple[str, str, str, bytes]:
        return (
            self.version_id,
            self.product_sha256,
            self.contract_version,
            self.compiled_bundle,
        )


def _catalog_summary(
    source_id: str,
    origin: _CatalogOrigin,
    material: _CatalogMaterial | None,
    books: dict[str, CompiledBook | None],
) -> SegmentProvenanceSummary:
    try:
        reference = MaterialProvenance.model_validate_json(origin.payload)
    except ValidationError:
        return SegmentProvenanceSummary(status="invalid_reference")
    if (
        origin.source_id != source_id
        or origin.material_id != reference.material_id
        or origin.version_id != reference.version_id
        or origin.assembly_rule != ASSEMBLY_RULE
        or (material is not None and material.source_id != source_id)
    ):
        return SegmentProvenanceSummary(status="invalid_reference")
    if material is None:
        return SegmentProvenanceSummary(status="version_unavailable")
    title = material.title if material.title.strip() else None
    result = SegmentProvenanceSummary(status="version_unavailable", display=title, title=title)
    if material.deleted:
        return result.model_copy(update={"status": "material_deleted"})
    if material.version_id != reference.version_id:
        return result
    if origin.material_id not in books:
        try:
            book = decode_epub(material.compiled_bundle)
            books[origin.material_id] = (
                book
                if book.product_sha256 == material.product_sha256
                and book.contract == material.contract_version
                else None
            )
        except ValueError:
            books[origin.material_id] = None
    book = books[origin.material_id]
    if book is None:
        return result.model_copy(update={"status": "snapshot_mismatch"})
    try:
        _, text, chapter_id, parts = validate_reference(book, reference)
    except ProvenanceError:
        return result.model_copy(update={"status": "snapshot_mismatch"})
    if text != origin.text:
        return result.model_copy(update={"status": "snapshot_mismatch"})
    chapter_title, percent = chapter_location(book, chapter_id, parts)
    return result.model_copy(
        update={
            "status": "resolved",
            "chapter_title": chapter_title,
            "chapter_percent": percent,
            "display": _origin_display(title, chapter_title, percent),
        }
    )


def _catalog_summaries(
    source_id: str,
    origins: dict[str, _CatalogOrigin],
    materials: dict[str, _CatalogMaterial],
) -> dict[str, SegmentProvenanceSummary]:
    books: dict[str, CompiledBook | None] = {}
    return {
        segment_id: _catalog_summary(source_id, origin, materials.get(origin.material_id), books)
        for segment_id, origin in origins.items()
    }


async def catalog_provenance_summaries(
    session: AsyncSession, source_id: str, segments: list[Segment]
) -> dict[str, SegmentProvenanceSummary]:
    """Validate one page off-thread, decoding each material once, then recheck visibility."""
    ids = [segment.id for segment in segments]
    origins = {
        segment.id: _CatalogOrigin(
            origin.source_id,
            origin.material_id,
            origin.version_id,
            origin.assembly_rule,
            origin.payload,
            segment.text,
        )
        for segment in segments
        if (origin := segment.material_provenance) is not None
    }
    material_ids = {origin.material_id for origin in origins.values()}
    materials = {
        material.id: _CatalogMaterial.snapshot(material, compiled)
        for material, compiled in (
            await session.execute(
                select(Material, EpubMaterial.compiled_bundle)
                .outerjoin(EpubMaterial, EpubMaterial.material_id == Material.id)
                .where(Material.id.in_(material_ids))
            )
        ).all()
    }
    # Release the read snapshot before potentially expensive EPUB validation.
    await session.rollback()
    summaries = await asyncio.to_thread(_catalog_summaries, source_id, origins, materials)
    await require_source(session, source_id)
    current_materials = {
        material.id: _CatalogMaterial.snapshot(material, compiled)
        for material, compiled in (
            await session.execute(
                select(Material, EpubMaterial.compiled_bundle)
                .outerjoin(EpubMaterial, EpubMaterial.material_id == Material.id)
                .where(Material.id.in_(material_ids))
                .execution_options(populate_existing=True)
            )
        ).all()
    }
    unchanged_products = {
        material_id
        for material_id, material in current_materials.items()
        if (before := materials.get(material_id)) is not None
        and material.identity() == before.identity()
    }
    current_segments = (
        await session.scalars(
            select(Segment)
            .where(
                Segment.id.in_(ids), Segment.source_id == source_id, Segment.deleted_at.is_(None)
            )
            .execution_options(populate_existing=True)
        )
    ).all()
    result: dict[str, SegmentProvenanceSummary] = {}
    for segment in current_segments:
        origin = origins.get(segment.id)
        current_origin = segment.material_provenance
        if origin is None:
            result[segment.id] = SegmentProvenanceSummary(status="none")
            continue
        material = current_materials.get(origin.material_id)
        before = materials.get(origin.material_id)
        summary = summaries[segment.id]
        current_summary = _catalog_summary(source_id, origin, material, {origin.material_id: None})
        if current_origin is None or (
            current_origin.source_id,
            current_origin.material_id,
            current_origin.version_id,
            current_origin.assembly_rule,
            current_origin.payload,
        ) != (
            origin.source_id,
            origin.material_id,
            origin.version_id,
            origin.assembly_rule,
            origin.payload,
        ):
            summary = SegmentProvenanceSummary(status="invalid_reference")
        elif current_summary.status != "snapshot_mismatch":
            summary = current_summary
        elif material is None or before is None or origin.material_id not in unchanged_products:
            # Never attach a chapter derived from an obsolete immutable product.
            summary = current_summary.model_copy(update={"status": "version_unavailable"})
        elif segment.text != origin.text:
            summary = SegmentProvenanceSummary(
                status="snapshot_mismatch", title=summary.title, display=summary.title
            )
        elif material.title != before.title:
            title = current_summary.title
            # Title is mutable metadata; the validated location remains reliable.
            summary = summary.model_copy(
                update={
                    "title": title,
                    "display": _origin_display(
                        title, summary.chapter_title, summary.chapter_percent
                    ),
                }
            )
        result[segment.id] = summary
    return result
