"""Text and exact navigation for an immutable material version."""

from collections.abc import Iterator, Sequence
from dataclasses import dataclass, field
from typing import Literal, Protocol

from app.nlp.contracts import TextResource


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
