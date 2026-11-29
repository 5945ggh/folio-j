"""EPUB text input and exact position projection for local analysis."""

from collections.abc import Iterator

from fastapi import HTTPException

from app.epub_schemas import CompiledBook
from app.nlp.assets import decode
from app.nlp.contracts import MaterialResourceReadings, TextResource
from app.services.material_text import EpubNavigationTarget, TextSpan


class EpubMaterialText:
    def __init__(self, book: CompiledBook) -> None:
        self._book = book
        self._resources = tuple(text_resources(book))
        self._resource_lengths = {
            (resource.resource_id, resource.text_sha256): len(resource.text)
            for resource in self._resources
        }

    def text_resources(self) -> tuple[TextResource, ...]:
        return self._resources

    def navigation_targets(self, span: TextSpan) -> Iterator[EpubNavigationTarget]:
        length = self._resource_lengths.get((span.resource_id, span.text_sha256), 0)
        if not 0 <= span.start < span.end <= length:
            return
        for chapter in self._book.chapters:
            for index, part in enumerate(chapter.parts):
                if part.resource_id != span.resource_id or not part.start <= span.start < part.end:
                    continue
                end = part.end
                for following_index in range(index + 1, len(chapter.parts)):
                    if end >= span.end:
                        break
                    following = chapter.parts[following_index]
                    if (
                        following.resource_id != part.resource_id
                        or following.spine_index != part.spine_index
                        or following.start != end
                    ):
                        break
                    end = following.end
                if end >= span.end:
                    yield EpubNavigationTarget(chapter.id, chapter.title, index, part.spine_index)


def text_resources(book: CompiledBook) -> list[TextResource]:
    """Retain spine order and repeated resource occurrences."""
    return [TextResource(r.id, r.text, r.text_sha256) for r in book.resources]


def chapter_resources(
    payload: bytes,
    book: CompiledBook,
    chapter_id: str,
) -> list[MaterialResourceReadings]:
    chapter = next((c for c in book.chapters if c.id == chapter_id), None)
    if chapter is None:
        raise HTTPException(404, "章节不存在")
    readings = decode(payload, text_resources(book))
    result: list[MaterialResourceReadings] = []
    for resource in readings.resources:
        parts = [p for p in chapter.parts if p.resource_id == resource.resource_id]
        if not parts:
            continue
        result.append(
            resource.model_copy(
                update={
                    "tokens": [
                        token
                        for token in resource.tokens
                        if any(token.start < p.end and token.end > p.start for p in parts)
                    ]
                }
            )
        )
    return result
