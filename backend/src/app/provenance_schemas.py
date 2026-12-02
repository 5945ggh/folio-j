"""Exact immutable material references, independent of reader position recovery."""

from typing import Annotated, Generic, Literal, Self, TypeVar, cast

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, TypeAdapter, model_validator

MAX_PROVENANCE_RANGES = 64
MAX_PROVENANCE_TEXT = 100000
MAX_PROVENANCE_CONTEXT = 64
MAX_PROVENANCE_MATCHES = 20
ASSEMBLY_RULE = "concat-nfc-v1"
TIMED_ASSEMBLY_RULE = "cue-newline-nfc-v1"


class SnapshotRange(BaseModel):
    model_config = ConfigDict(extra="forbid")
    start: int = Field(ge=0, strict=True)
    end: int = Field(gt=0, strict=True)
    exact: str = Field(min_length=1, max_length=MAX_PROVENANCE_TEXT)
    text_sha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    prefix: str = Field(default="", max_length=MAX_PROVENANCE_CONTEXT)
    suffix: str = Field(default="", max_length=MAX_PROVENANCE_CONTEXT)

    @model_validator(mode="after")
    def nonempty_range(self) -> Self:
        if self.end <= self.start:
            raise ValueError("范围须非空且按码点递增")
        return self


class MaterialProvenanceRange(SnapshotRange):
    resource_id: str = Field(min_length=1, max_length=100)
    spine_index: int = Field(ge=0, strict=True)


class CueRange(SnapshotRange):
    cue_id: str = Field(min_length=1, max_length=100)


Range = TypeVar("Range", bound=SnapshotRange)


class Reference(BaseModel, Generic[Range]):
    model_config = ConfigDict(extra="forbid")
    contract_version: Literal["1"]
    material_id: str = Field(min_length=1, max_length=26)
    version_id: str = Field(min_length=1, max_length=26)
    ranges: list[Range] = Field(min_length=1, max_length=MAX_PROVENANCE_RANGES)

    @model_validator(mode="after")
    def bounded_snapshot(self) -> Self:
        if sum(len(item.exact) for item in self.ranges) > MAX_PROVENANCE_TEXT:
            raise ValueError("目标原文超过出处快照限额")
        return self


class MaterialProvenance(Reference[MaterialProvenanceRange]):
    kind: Literal["epub_ranges_v1"] = "epub_ranges_v1"


class TimedTextProvenance(Reference[CueRange]):
    kind: Literal["timed_text_v1"]


def legacy_kind(value: object) -> object:
    if isinstance(value, dict):
        mapping = cast(dict[str, object], value)
        return mapping if "kind" in mapping else {**mapping, "kind": "epub_ranges_v1"}
    return value


ExactProvenance = Annotated[
    MaterialProvenance | TimedTextProvenance,
    Field(discriminator="kind"),
    BeforeValidator(legacy_kind),
]
reference_adapter: TypeAdapter[ExactProvenance] = TypeAdapter(ExactProvenance)


def assembly_rule(reference: ExactProvenance) -> str:
    return TIMED_ASSEMBLY_RULE if isinstance(reference, TimedTextProvenance) else ASSEMBLY_RULE


class CuePosition(BaseModel):
    cue_id: str
    start: int
    end: int
    start_ms: int
    end_ms: int


class TimedTextLocation(BaseModel):
    cue_ranges: list[CuePosition]
    start_ms: int
    end_ms: int
    position_label: str


class ProvenancePart(BaseModel):
    range_index: int
    part_index: int
    resource_id: str
    spine_index: int
    start: int
    end: int


def _empty_parts() -> list[ProvenancePart]:
    return []


OriginStatus = Literal[
    "resolved",
    "material_deleted",
    "version_unavailable",
    "snapshot_mismatch",
    "invalid_reference",
    "none",
]
UnlocatedStatus = Literal["none", "invalid_reference"]


class SegmentOrigin(BaseModel):
    segment_id: str
    display: str | None = None
    title: str | None = None


class SegmentProvenanceResponse(SegmentOrigin):
    status: OriginStatus
    kind: Literal["epub_ranges_v1"] = "epub_ranges_v1"
    material_provenance: MaterialProvenance | None
    chapter_title: str | None = None
    chapter_id: str | None = None
    parts: list[ProvenancePart] = Field(default_factory=_empty_parts)
    assembly_rule: str = ASSEMBLY_RULE


class TimedSegmentOrigin(SegmentOrigin):
    status: OriginStatus
    kind: Literal["timed_text_v1"] = "timed_text_v1"
    material_provenance: TimedTextProvenance | None
    location: TimedTextLocation | None = None
    assembly_rule: str = TIMED_ASSEMBLY_RULE


class UnlocatedSegmentOrigin(SegmentOrigin):
    kind: Literal["unknown"] = "unknown"
    material_provenance: None = None
    status: UnlocatedStatus


ResolvedOrigin = Annotated[
    SegmentProvenanceResponse | TimedSegmentOrigin | UnlocatedSegmentOrigin,
    Field(discriminator="kind"),
]
