"""Read-only vocabulary pages using the bounded statistics computation runtime."""

import asyncio

from fastapi import HTTPException

from app.nlp.vocabulary import (
    VOCABULARY_RULE_VERSION,
    VocabularyOccurrence,
    VocabularyPage,
    VocabularySort,
    compute_occurrences,
    compute_vocabulary,
    normalize_query,
)
from app.services.material_text import EpubNavigationTarget, MaterialText, TextSpan
from app.services.statistics import (
    SessionFactory,
    StatisticsInput,
    decode_analysis,
    load_payload,
    load_text,
    resolve_input,
    verify_input,
)
from app.services.statistics_runtime import StatisticsRuntime
from app.vocabulary_schemas import (
    MaterialVocabularyOccurrence,
    MaterialVocabularyOccurrencesPage,
    MaterialVocabularyOccurrencesResponse,
    MaterialVocabularyResponse,
)


def _vocabulary_result(
    text: MaterialText,
    payload: bytes,
    configuration: str,
    query: str,
    pos: str | None,
    sort: VocabularySort,
    offset: int,
    limit: int,
) -> bytes:
    inputs = text.text_resources()
    decoded = decode_analysis(payload, inputs, configuration)
    return (
        compute_vocabulary(
            inputs, decoded, query=query, pos=pos, sort=sort, offset=offset, limit=limit
        )
        .model_dump_json()
        .encode()
    )


def _location(text: MaterialText, item: VocabularyOccurrence) -> MaterialVocabularyOccurrence:
    span = TextSpan(item.resource_id, item.text_sha256, item.start, item.end)
    target = next(
        (
            target
            for target in text.navigation_targets(span)
            if isinstance(target, EpubNavigationTarget)
        ),
        None,
    )
    return MaterialVocabularyOccurrence(
        chapter_id=target.chapter_id if target else None,
        chapter_title=target.chapter_title if target else None,
        part_index=target.part_index if target else None,
        spine_index=target.spine_index if target else None,
        resource_id=item.resource_id,
        text_sha256=item.text_sha256,
        start=item.start,
        end=item.end,
        before=item.before,
        match=item.surface,
        after=item.after,
        reading=item.reading,
        parts_of_speech=item.parts_of_speech,
        is_oov=item.is_oov,
    )


def _occurrences_result(
    text: MaterialText,
    payload: bytes,
    configuration: str,
    word: str,
    pos: str | None,
    offset: int,
    limit: int,
) -> bytes:
    inputs = text.text_resources()
    decoded = decode_analysis(payload, inputs, configuration)
    page = compute_occurrences(inputs, decoded, word, pos=pos, offset=offset, limit=limit)
    return (
        MaterialVocabularyOccurrencesPage(
            word=word,
            pos=pos,
            total=page.total,
            offset=offset,
            limit=limit,
            items=tuple(_location(text, item) for item in page.items),
        )
        .model_dump_json()
        .encode()
    )


async def _vocabulary(
    factory: SessionFactory,
    identity: StatisticsInput,
    query: str,
    pos: str | None,
    sort: VocabularySort,
    offset: int,
    limit: int,
) -> bytes:
    assert identity.configuration is not None
    try:
        text = await load_text(factory, identity)
        payload = await load_payload(factory, identity)
        return await asyncio.to_thread(
            _vocabulary_result,
            text,
            payload,
            identity.configuration,
            query,
            pos,
            sort,
            offset,
            limit,
        )
    except ValueError as exc:
        raise HTTPException(503, "词汇读取失败，请重试") from exc


async def _occurrences(
    factory: SessionFactory,
    identity: StatisticsInput,
    word: str,
    pos: str | None,
    offset: int,
    limit: int,
) -> bytes:
    assert identity.configuration is not None
    try:
        text = await load_text(factory, identity)
        payload = await load_payload(factory, identity)
        return await asyncio.to_thread(
            _occurrences_result, text, payload, identity.configuration, word, pos, offset, limit
        )
    except ValueError as exc:
        raise HTTPException(503, "词汇在原文中的位置加载失败，请重试") from exc


async def get_vocabulary(
    factory: SessionFactory,
    runtime: StatisticsRuntime,
    material_id: str,
    version_id: str,
    generation_id: str | None = None,
    *,
    query: str = "",
    pos: str | None = None,
    sort: VocabularySort = "frequency_desc",
    offset: int = 0,
    limit: int = 40,
) -> MaterialVocabularyResponse:
    identity = await resolve_input(factory, material_id, version_id, generation_id)
    query = normalize_query(query)
    if identity.generation_id is None:
        page = VocabularyPage(
            query=query,
            pos=pos,
            sort=sort,
            total=0,
            offset=offset,
            limit=limit,
            available_pos=(),
            items=(),
        )
    else:
        key = (
            *identity.lexical_key(),
            "vocabulary",
            VOCABULARY_RULE_VERSION,
            query,
            pos or "",
            sort,
            str(offset),
            str(limit),
        )
        result = await runtime.get(
            key, lambda: _vocabulary(factory, identity, query, pos, sort, offset, limit)
        )
        page = VocabularyPage.model_validate_json(result)
    await verify_input(factory, identity)
    return MaterialVocabularyResponse(
        **page.model_dump(),
        material_id=material_id,
        version_id=version_id,
        generation_id=identity.generation_id,
        analysis_configuration=identity.configuration,
        status="ready" if identity.generation_id is not None else "unavailable",
    )


async def get_occurrences(
    factory: SessionFactory,
    runtime: StatisticsRuntime,
    material_id: str,
    version_id: str,
    generation_id: str,
    word: str,
    *,
    pos: str | None = None,
    offset: int = 0,
    limit: int = 40,
) -> MaterialVocabularyOccurrencesResponse:
    identity = await resolve_input(factory, material_id, version_id, generation_id)
    key = (
        *identity.lexical_key(),
        "vocabulary-occurrences",
        VOCABULARY_RULE_VERSION,
        word,
        pos or "",
        str(offset),
        str(limit),
    )
    result = await runtime.get(
        key, lambda: _occurrences(factory, identity, word, pos, offset, limit)
    )
    page = MaterialVocabularyOccurrencesPage.model_validate_json(result)
    await verify_input(factory, identity)
    assert identity.configuration is not None
    return MaterialVocabularyOccurrencesResponse(
        **page.model_dump(),
        material_id=material_id,
        version_id=version_id,
        generation_id=generation_id,
        analysis_configuration=identity.configuration,
    )
