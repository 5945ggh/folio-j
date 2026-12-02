"""Strict material reference validation and atomic Segment creation receipts."""

import asyncio
import hashlib
import json
import unicodedata
from dataclasses import dataclass
from typing import Literal, cast

from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app import timed_text_storage
from app.catalog_schemas import (
    CatalogOriginSummary,
    SegmentProvenanceSummary,
    TimedSegmentSummary,
    UnlocatedSummary,
)
from app.epub_schemas import CompiledBook, CompiledResource
from app.epub_storage import decode as decode_epub
from app.ids import new_ulid
from app.material_models import EpubMaterial, Material, TimedTextMaterial
from app.models import Segment, SegmentMaterialProvenance, Source
from app.provenance_schemas import (
    MAX_PROVENANCE_CONTEXT,
    MAX_PROVENANCE_MATCHES,
    MAX_PROVENANCE_TEXT,
    CuePosition,
    CueRange,
    ExactProvenance,
    MaterialProvenance,
    MaterialProvenanceRange,
    ProvenancePart,
    ResolvedOrigin,
    SegmentProvenanceResponse,
    TimedSegmentOrigin,
    TimedTextLocation,
    TimedTextProvenance,
    UnlocatedSegmentOrigin,
    assembly_rule,
    reference_adapter,
)
from app.schemas import SegmentCreate, SegmentProvenanceMatches, SegmentResponse
from app.services.material_content import (
    EpubContent,
    MaterialContent,
    MaterialIdentity,
    TimedTextContent,
    load_material_content,
)
from app.services.sources import (
    begin_write,
    lock_segment_text,
    require_segment,
    require_source,
    segment_response,
    segment_text_sha256,
    utc_now,
)
from app.timed_text_storage import TimedTextBundle, TimedTextCue
from app.translation_schemas import TimedTranslationResult, TranslationResultView


class ProvenanceError(ValueError):
    def __init__(self, message: str, *, snapshot: bool = False) -> None:
        super().__init__(message)
        self.snapshot = snapshot


def failure(code: str, message: str, status: int = 422) -> HTTPException:
    return HTTPException(status, {"code": code, "message": message})


def identity_payload(reference: ExactProvenance) -> str:
    if isinstance(reference, TimedTextProvenance):
        return json.dumps(
            [
                reference.kind,
                reference.material_id,
                reference.version_id,
                [[item.cue_id, item.start, item.end] for item in reference.ranges],
            ],
            ensure_ascii=True,
            separators=(",", ":"),
        )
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


def identity_sha256(reference: ExactProvenance) -> str:
    return hashlib.sha256(identity_payload(reference).encode()).hexdigest()


# Unicode White_Space, matching JavaScript /\p{White_Space}/u rather than str.isspace().
_TRANSLATION_EDGE_SPACE = (
    "\u0009\u000a\u000b\u000c\u000d\u0020\u0085\u00a0\u1680"
    "\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a"
    "\u2028\u2029\u202f\u205f\u3000"
)


def translation_reference_matches(left: ExactProvenance, right: ExactProvenance) -> bool:
    """Compare exact locations after trimming only the complete ordered target's edges."""
    if (left.kind, left.contract_version, left.material_id, left.version_id) != (
        right.kind,
        right.contract_version,
        right.material_id,
        right.version_id,
    ):
        return False

    def trimmed(reference: ExactProvenance) -> list[tuple[str, int | None, int, int, str, str]]:
        ranges: list[MaterialProvenanceRange | CueRange] = list(reference.ranges)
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
        canonical: list[tuple[str, int | None, int, int, str, str]] = []
        for item in ranges:
            resource, spine = (
                (item.resource_id, item.spine_index)
                if isinstance(item, MaterialProvenanceRange)
                else (item.cue_id, None)
            )
            if canonical and (
                canonical[-1][0] == resource
                and canonical[-1][1] == spine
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
                        resource,
                        spine,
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
class EpubLocation:
    chapter_id: str
    parts: list[ProvenancePart]
    chapter_title: str | None
    chapter_percent: int | None


@dataclass(frozen=True)
class PreparedReference:
    reference: ExactProvenance
    text: str
    location: EpubLocation | TimedTextLocation
    content: MaterialContent


def _timestamp(milliseconds: int) -> str:
    seconds, fraction = divmod(milliseconds, 1000)
    minutes, seconds = divmod(seconds, 60)
    return f"{minutes:02}:{seconds:02}.{fraction:03}"


class PrimaryTimeline:
    def __init__(self, bundle: TimedTextBundle) -> None:
        self.cues = {cue.cue_id: (index, cue) for index, cue in enumerate(bundle.primary_cues)}

    def validate(
        self, reference: TimedTextProvenance
    ) -> tuple[TimedTextProvenance, str, TimedTextLocation]:
        canonical: list[CueRange] = []
        positions: list[CuePosition] = []
        previous: tuple[int, TimedTextCue] | None = None
        for item in reference.ranges:
            found = self.cues.get(item.cue_id)
            if found is None:
                raise ProvenanceError("主字幕中没有此条目")
            index, cue = found
            if (
                item.end > len(cue.text)
                or segment_text_sha256(cue.text) != item.text_sha256
                or cue.text[item.start : item.end] != item.exact
            ):
                raise ProvenanceError("主字幕与所选原文不符，请重新选择", snapshot=True)
            start = item.start
            if previous is not None:
                previous_index, previous_cue = previous
                if index == previous_index and start == canonical[-1].end:
                    start = canonical.pop().start
                    positions.pop()
                elif (
                    index != previous_index + 1
                    or canonical[-1].end != len(previous_cue.text)
                    or start != 0
                ):
                    raise ProvenanceError("请选择主字幕中的一段连续原文")
            canonical.append(
                item.model_copy(
                    update={
                        "start": start,
                        "exact": cue.text[start : item.end],
                        "prefix": cue.text[max(0, start - MAX_PROVENANCE_CONTEXT) : start],
                        "suffix": cue.text[item.end : item.end + MAX_PROVENANCE_CONTEXT],
                    }
                )
            )
            positions.append(
                CuePosition(
                    cue_id=cue.cue_id,
                    start=start,
                    end=item.end,
                    start_ms=cue.start_ms,
                    end_ms=cue.end_ms,
                )
            )
            previous = found
        text = unicodedata.normalize("NFC", "\n".join(item.exact for item in canonical))
        if not text.strip() or len(text) > MAX_PROVENANCE_TEXT:
            raise ProvenanceError(f"请选取非空原文，最多 {MAX_PROVENANCE_TEXT} 个字符")
        start_ms = min(item.start_ms for item in positions)
        end_ms = max(item.end_ms for item in positions)
        location = TimedTextLocation(
            cue_ranges=positions,
            start_ms=start_ms,
            end_ms=end_ms,
            position_label=f"主字幕 {_timestamp(start_ms)}–{_timestamp(end_ms)}",
        )
        return reference.model_copy(update={"ranges": canonical}), text, location


def _validate_bundle(
    material: MaterialContent,
    reference: ExactProvenance,
    *,
    include_location: bool,
) -> PreparedReference:
    try:
        if isinstance(material, TimedTextContent) and isinstance(reference, TimedTextProvenance):
            timed, text, location = PrimaryTimeline(material.bundle()).validate(reference)
            return PreparedReference(timed, text, location, material)
        if not isinstance(material, EpubContent) or not isinstance(reference, MaterialProvenance):
            raise ProvenanceError("出处类型与素材不符")
        book = material.book()
    except ProvenanceError:
        raise
    except ValueError as exc:
        raise ProvenanceError("素材内容无法读取，请重新打开", snapshot=True) from exc
    except HTTPException as exc:
        raise ProvenanceError(str(exc.detail), snapshot=True) from exc
    normalized, target, chapter, parts = validate_reference(book, reference)
    title, percent = chapter_location(book, chapter, parts) if include_location else (None, None)
    return PreparedReference(
        reference=normalized,
        text=target,
        location=EpubLocation(chapter, parts, title, percent),
        content=material,
    )


async def prepare_reference(
    session: AsyncSession,
    source_id: str,
    reference: ExactProvenance,
    *,
    include_location: bool = False,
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
        raise failure("not_found", "素材不存在或不属于当前来源", 404)
    if material.version_id != reference.version_id:
        raise failure("stale_provenance", "素材版本不可用，请重新打开", 409)
    try:
        content = await load_material_content(session, MaterialIdentity.from_material(material))
    except HTTPException as exc:
        if exc.status_code == 404:
            raise failure("not_found", "素材不存在", 404) from exc
        raise failure("invalid_provenance", "素材内容无法读取，请重新打开") from exc
    # Validation runs in a thread on an independent value, never a live ORM object.
    await session.rollback()
    try:
        return await asyncio.to_thread(
            _validate_bundle,
            content,
            reference,
            include_location=include_location,
        )
    except ProvenanceError as exc:
        raise failure("invalid_provenance", str(exc)) from exc


async def recheck_reference(session: AsyncSession, prepared: PreparedReference) -> Material:
    """Recheck visibility and every immutable input under the caller's transaction."""
    original = prepared.content
    await require_source(session, original.identity.source_id)
    material = await session.scalar(
        select(Material)
        .where(
            Material.id == prepared.reference.material_id,
            Material.source_id == original.identity.source_id,
            Material.deleted_at.is_(None),
        )
        .execution_options(populate_existing=True)
    )
    if material is None:
        raise failure("not_found", "素材已删除", 404)
    identity = MaterialIdentity.from_material(material)
    if isinstance(original, TimedTextContent):
        row = (
            await session.execute(
                select(TimedTextMaterial.compiled_bundle, TimedTextMaterial.duration_ms).where(
                    TimedTextMaterial.material_id == material.id
                )
            )
        ).first()
        same_product = row is not None and tuple(row) == (
            original.compiled_bundle,
            original.duration_ms,
        )
    else:
        same_product = (
            await session.scalar(
                select(EpubMaterial.compiled_bundle).where(EpubMaterial.material_id == material.id)
            )
            == original.compiled_bundle
        )
    if identity != original.identity or not same_product:
        raise failure("stale_provenance", "素材内容已变化，请重新打开", 409)
    return material


def request_payload(data: SegmentCreate) -> str:
    return json.dumps(
        data.model_dump(
            mode="json", exclude_unset=True, exclude=receipt_exclusions(data.material_provenance)
        ),
        ensure_ascii=True,
        sort_keys=True,
        separators=(",", ":"),
    )


def receipt_exclusions(reference: ExactProvenance | None) -> dict[str, set[str]]:
    return {"material_provenance": {"kind"}} if isinstance(reference, MaterialProvenance) else {}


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
        raise failure("invalid_provenance", "保存所需的素材出处不完整，请重新选择原文后保存")
    try:
        replay = await replay_creation(session, source_id, data)
        if replay is not None:
            await session.rollback()
            return replay
        await session.rollback()
        prepared = await prepare_reference(session, source_id, reference)
        if data.text is not None and data.text != prepared.text:
            raise failure("invalid_provenance", "原文与素材出处不符，请重新选择")
        translation_reference: PreparedReference | None = None
        translation: TranslationResultView | None = None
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
                or (
                    isinstance(translation, TimedTranslationResult)
                    and translation.location != translation_reference.location
                )
            ):
                raise failure("invalid_provenance", "译文与所选素材不符，请重新选择")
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
            assembly_rule=assembly_rule(prepared.reference),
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
        origin.assembly_rule != assembly_rule(prepared.reference)
        or origin.source_id != segment.source_id
        or origin.material_id != prepared.reference.material_id
        or origin.version_id != prepared.reference.version_id
        or origin.identity_sha256 != identity_sha256(prepared.reference)
        or segment.text != prepared.text
    ):
        return False
    try:
        stored = reference_adapter.validate_json(origin.payload)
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
    reference: ExactProvenance,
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
    reference: ExactProvenance,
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


def _timed_display(title: str | None, location: TimedTextLocation) -> str:
    return " · ".join(item for item in (title, location.position_label) if item)


def _display_title(
    segment: Segment, reference: ExactProvenance, material: Material | None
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


def _snapshot_kind(
    material_type: str | None, payload: str
) -> Literal["timed_text_v1", "epub_ranges_v1", "unknown"]:
    if material_type == "video":
        return "timed_text_v1"
    if material_type == "book":
        return "epub_ranges_v1"
    try:
        snapshot = json.loads(payload)
    except ValueError:
        return "unknown"
    kind = cast(dict[str, object], snapshot).get("kind") if isinstance(snapshot, dict) else None
    if kind == "timed_text_v1":
        return "timed_text_v1"
    if kind == "epub_ranges_v1":
        return "epub_ranges_v1"
    return "unknown"


async def resolve(session: AsyncSession, segment_id: str) -> ResolvedOrigin:
    segment = await require_segment(session, segment_id)
    origin = segment.material_provenance
    if origin is None:
        return UnlocatedSegmentOrigin(segment_id=segment_id, status="none")
    material = await session.get(Material, origin.material_id)
    material_type = material.material_type if material else None
    try:
        reference = reference_adapter.validate_json(origin.payload)
    except ValidationError:
        reference = None
    kind = (
        _snapshot_kind(material_type, origin.payload)
        if material or reference is None
        else reference.kind
    )
    if reference is None or reference.kind != kind:
        if kind == "timed_text_v1":
            return TimedSegmentOrigin(
                segment_id=segment_id, material_provenance=None, status="invalid_reference"
            )
        if kind == "epub_ranges_v1":
            return SegmentProvenanceResponse(
                segment_id=segment_id, material_provenance=None, status="invalid_reference"
            )
        return UnlocatedSegmentOrigin(segment_id=segment_id, status="invalid_reference")
    result: ResolvedOrigin
    if isinstance(reference, TimedTextProvenance):
        result = TimedSegmentOrigin(
            segment_id=segment_id, material_provenance=reference, status="version_unavailable"
        )
    else:
        result = SegmentProvenanceResponse(
            segment_id=segment_id, material_provenance=reference, status="version_unavailable"
        )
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
        or origin.assembly_rule != assembly_rule(reference)
    ):
        return result.model_copy(update={"status": "invalid_reference"})
    source_id = segment.source_id
    try:
        prepared = await prepare_reference(session, source_id, reference, include_location=True)
        # Re-read after off-thread work so ancestor/material deletion cannot expose stale success.
        segment = await require_segment(session, segment_id)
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
    if not _matches_saved_reference(segment, prepared):
        return result.model_copy(update={"status": "snapshot_mismatch"})
    location = prepared.location
    if isinstance(location, TimedTextLocation):
        return result.model_copy(
            update={
                "status": "resolved",
                "location": location,
                "display": _timed_display(title, location),
            }
        )
    return result.model_copy(
        update={
            "status": "resolved",
            "chapter_id": location.chapter_id,
            "chapter_title": location.chapter_title,
            "parts": location.parts,
            "display": _origin_display(title, location.chapter_title, location.chapter_percent),
        }
    )


@dataclass(frozen=True)
class _CatalogOrigin:
    source_id: str
    material_id: str
    version_id: str
    assembly_rule: str
    identity_sha256: str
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
    material_type: str
    duration_ms: int | None

    @classmethod
    def snapshot(
        cls, material: Material, compiled_bundle: bytes | None, duration_ms: int | None
    ) -> "_CatalogMaterial":
        return cls(
            material.source_id,
            material.title,
            material.deleted_at is not None,
            material.version_id,
            material.product_sha256,
            material.contract_version,
            compiled_bundle or b"",
            material.material_type,
            duration_ms,
        )

    def identity(self) -> tuple[str, str, str, bytes, str, int | None]:
        return (
            self.version_id,
            self.product_sha256,
            self.contract_version,
            self.compiled_bundle,
            self.material_type,
            self.duration_ms,
        )


def _invalid_catalog_origin(
    material: _CatalogMaterial | None, payload: str
) -> CatalogOriginSummary:
    kind = _snapshot_kind(material.material_type if material else None, payload)
    if kind == "timed_text_v1":
        return TimedSegmentSummary(kind=kind, status="invalid_reference")
    if kind == "epub_ranges_v1":
        return SegmentProvenanceSummary(status="invalid_reference")
    return UnlocatedSummary(kind=kind, status="invalid_reference")


def _catalog_summary(
    source_id: str,
    origin: _CatalogOrigin,
    material: _CatalogMaterial | None,
    products: dict[str, CompiledBook | PrimaryTimeline | None],
) -> CatalogOriginSummary:
    try:
        reference = reference_adapter.validate_json(origin.payload)
    except ValidationError:
        reference = None
    if (
        reference is None
        or origin.source_id != source_id
        or origin.material_id != reference.material_id
        or origin.version_id != reference.version_id
        or origin.assembly_rule != assembly_rule(reference)
        or (
            material is not None
            and (
                material.source_id != source_id
                or reference.kind != _snapshot_kind(material.material_type, origin.payload)
            )
        )
    ):
        return _invalid_catalog_origin(material, origin.payload)
    title = material.title if material and material.title.strip() else None
    result: CatalogOriginSummary
    if isinstance(reference, TimedTextProvenance):
        result = TimedSegmentSummary(
            kind=reference.kind, status="version_unavailable", display=title, title=title
        )
    else:
        result = SegmentProvenanceSummary(status="version_unavailable", display=title, title=title)
    if material is None:
        return result
    if material.deleted:
        return result.model_copy(update={"status": "material_deleted"})
    if material.version_id != reference.version_id:
        return result
    if origin.material_id not in products:
        product: CompiledBook | PrimaryTimeline | None = None
        try:
            if material.material_type == "book":
                book = decode_epub(material.compiled_bundle)
                if (
                    book.product_sha256 == material.product_sha256
                    and book.contract == material.contract_version
                ):
                    product = book
            elif (
                material.material_type == "video"
                and material.contract_version == timed_text_storage.CONTRACT
                and material.duration_ms is not None
            ):
                product = PrimaryTimeline(
                    timed_text_storage.decode(
                        material.compiled_bundle,
                        product_sha256=material.product_sha256,
                        duration_ms=material.duration_ms,
                    )
                )
        except ValueError:
            pass
        products[origin.material_id] = product
    product = products[origin.material_id]
    if isinstance(product, PrimaryTimeline) and isinstance(reference, TimedTextProvenance):
        try:
            normalized, text, location = product.validate(reference)
        except ProvenanceError:
            return result.model_copy(update={"status": "snapshot_mismatch"})
        if text != origin.text or identity_sha256(normalized) != origin.identity_sha256:
            return result.model_copy(update={"status": "snapshot_mismatch"})
        return result.model_copy(
            update={
                "status": "resolved",
                "location": location,
                "display": _timed_display(title, location),
            }
        )
    if not isinstance(product, CompiledBook) or not isinstance(reference, MaterialProvenance):
        return result.model_copy(update={"status": "snapshot_mismatch"})
    book = product
    try:
        normalized, text, chapter_id, parts = validate_reference(book, reference)
    except ProvenanceError:
        return result.model_copy(update={"status": "snapshot_mismatch"})
    if text != origin.text or identity_sha256(normalized) != origin.identity_sha256:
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
) -> dict[str, CatalogOriginSummary]:
    products: dict[str, CompiledBook | PrimaryTimeline | None] = {}
    return {
        segment_id: _catalog_summary(source_id, origin, materials.get(origin.material_id), products)
        for segment_id, origin in origins.items()
    }


async def _catalog_materials(
    session: AsyncSession, material_ids: set[str]
) -> dict[str, _CatalogMaterial]:
    rows = await session.execute(
        select(
            Material,
            EpubMaterial.compiled_bundle,
            TimedTextMaterial.compiled_bundle,
            TimedTextMaterial.duration_ms,
        )
        .outerjoin(EpubMaterial, EpubMaterial.material_id == Material.id)
        .outerjoin(TimedTextMaterial, TimedTextMaterial.material_id == Material.id)
        .where(Material.id.in_(material_ids))
        .execution_options(populate_existing=True)
    )
    return {
        material.id: _CatalogMaterial.snapshot(
            material, timed if material.material_type == "video" else epub, duration
        )
        for material, epub, timed, duration in rows
    }


async def catalog_provenance_summaries(
    session: AsyncSession, source_id: str, segments: list[Segment]
) -> dict[str, CatalogOriginSummary]:
    """Validate one page off-thread, decoding each material once, then recheck visibility."""
    ids = [segment.id for segment in segments]
    origins = {
        segment.id: _CatalogOrigin(
            origin.source_id,
            origin.material_id,
            origin.version_id,
            origin.assembly_rule,
            origin.identity_sha256,
            origin.payload,
            segment.text,
        )
        for segment in segments
        if (origin := segment.material_provenance) is not None
    }
    material_ids = {origin.material_id for origin in origins.values()}
    materials = await _catalog_materials(session, material_ids)
    # Release the read snapshot before potentially expensive EPUB validation.
    await session.rollback()
    summaries = await asyncio.to_thread(_catalog_summaries, source_id, origins, materials)
    await require_source(session, source_id)
    current_materials = await _catalog_materials(session, material_ids)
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
    result: dict[str, CatalogOriginSummary] = {}
    for segment in current_segments:
        origin = origins.get(segment.id)
        current_origin = segment.material_provenance
        if origin is None:
            result[segment.id] = (
                UnlocatedSummary(kind="unknown", status="none")
                if current_origin is None
                else _invalid_catalog_origin(
                    current_materials.get(current_origin.material_id), current_origin.payload
                )
            )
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
            current_origin.identity_sha256,
            current_origin.payload,
        ) != (
            origin.source_id,
            origin.material_id,
            origin.version_id,
            origin.assembly_rule,
            origin.identity_sha256,
            origin.payload,
        ):
            summary = (
                UnlocatedSummary(kind="unknown", status="invalid_reference")
                if current_origin is None
                else _invalid_catalog_origin(
                    current_materials.get(current_origin.material_id), current_origin.payload
                )
            )
        elif current_summary.status != "snapshot_mismatch":
            summary = current_summary
        elif material is None or before is None or origin.material_id not in unchanged_products:
            # Never attach a chapter derived from an obsolete immutable product.
            summary = current_summary.model_copy(update={"status": "version_unavailable"})
        elif segment.text != origin.text:
            summary = current_summary
        elif material.title != before.title:
            title = current_summary.title
            # Title is mutable metadata; the validated location remains reliable.
            if isinstance(summary, TimedSegmentSummary):
                display = _timed_display(title, summary.location) if summary.location else title
            elif isinstance(summary, SegmentProvenanceSummary):
                display = _origin_display(title, summary.chapter_title, summary.chapter_percent)
            else:
                display = title
            summary = summary.model_copy(update={"title": title, "display": display})
        result[segment.id] = summary
    return result
