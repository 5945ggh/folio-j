"""Text and exact navigation for an immutable material version."""

import hashlib
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

from app.nlp.contracts import TextResource
from app.timed_text_storage import TimedTextBundle


@dataclass(frozen=True)
class TextSpan:
    """A nonempty half-open codepoint range in an identified text resource."""

    resource_id: str
    text_sha256: str
    start: int
    end: int


class NavigationTarget(Protocol):
    @property
    def kind(self) -> str: ...


@dataclass(frozen=True)
class EpubNavigationTarget:
    chapter_id: str
    chapter_title: str
    part_index: int
    spine_index: int
    kind: Literal["epub_ranges_v1"] = field(default="epub_ranges_v1", init=False)


class MaterialText(Protocol):
    def text_resources(self) -> Sequence[TextResource]:
        """Return analysis inputs in material order, including repeated presentations."""
        ...

    def navigation_targets(self, span: TextSpan) -> Iterator[NavigationTarget]:
        """Yield complete presentations in material order, or none for an unverified span."""
        ...


@dataclass(frozen=True)
class TimedTextNavigationTarget:
    cue_id: str
    start_ms: int
    end_ms: int
    kind: Literal["timed_text_v1"] = field(default="timed_text_v1", init=False)


class TimedTextMaterialText:
    def __init__(self, bundle: TimedTextBundle) -> None:
        self._resources = tuple(
            TextResource(cue.cue_id, cue.text, hashlib.sha256(cue.text.encode()).hexdigest())
            for cue in bundle.primary_cues
        )
        self._cues = {
            (cue.cue_id, resource.text_sha256): cue
            for cue, resource in zip(bundle.primary_cues, self._resources, strict=True)
        }

    def text_resources(self) -> tuple[TextResource, ...]:
        return self._resources

    def navigation_targets(self, span: TextSpan) -> Iterator[TimedTextNavigationTarget]:
        cue = self._cues.get((span.resource_id, span.text_sha256))
        if cue and 0 <= span.start < span.end <= len(cue.text):
            yield TimedTextNavigationTarget(cue.cue_id, cue.start_ms, cue.end_ms)
