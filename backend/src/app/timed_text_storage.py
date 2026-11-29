"""Encode and validate immutable original inputs and timed-text-v1 timelines.

The product digest covers the exact JSON bytes before compression. Track arrays
contain ordered cues with IDs unique within each track, millisecond ranges, and
NFC text. Each range must fit the material's stored duration.
"""

import hashlib
import struct
import unicodedata
import zlib
from dataclasses import dataclass
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

CONTRACT = "timed-text-v1"
MAX_JSON_BYTES = 64 * 1024 * 1024
MAX_SUBTITLE_BYTES = 16 * 1024 * 1024
SubtitleFormat = Literal["ass", "srt"]

_RAW_PREFIX = b"FJTSUB"
_RAW_MAGIC = _RAW_PREFIX + b"\x01"
_RAW_HEADER = struct.Struct(">cI")
_FORMAT_TAGS: dict[SubtitleFormat, bytes] = {"ass": b"A", "srt": b"S"}
_TAG_FORMATS: dict[bytes, SubtitleFormat] = {tag: format_ for format_, tag in _FORMAT_TAGS.items()}


@dataclass(frozen=True, slots=True)
class RawSubtitle:
    format: SubtitleFormat
    content: bytes


class TimedTextCue(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    cue_id: str = Field(min_length=1)
    start_ms: int = Field(ge=0)
    end_ms: int = Field(gt=0)
    text: str = Field(min_length=1)


class TimedTextBundle(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True, frozen=True)

    contract: Literal["timed-text-v1"]
    primary_cues: tuple[TimedTextCue, ...] = Field(min_length=1)
    secondary_cues: tuple[TimedTextCue, ...] = ()


def encode_raw(primary: RawSubtitle, secondary: RawSubtitle | None = None) -> bytes:
    """Frame original bytes in primary/secondary order, independent of paths and settings."""
    records = (primary,) if secondary is None else (primary, secondary)
    pieces = [_RAW_MAGIC, bytes([len(records)])]
    for record in records:
        if not 0 < len(record.content) <= MAX_SUBTITLE_BYTES:
            raise ValueError("字幕原始文件大小无效")
        pieces.extend(
            (_RAW_HEADER.pack(_FORMAT_TAGS[record.format], len(record.content)), record.content)
        )
    return b"".join(pieces)


def _raw_records(payload: bytes) -> list[tuple[SubtitleFormat, int, int]]:
    offset = len(_RAW_MAGIC)
    if not payload.startswith(_RAW_MAGIC) or payload[offset : offset + 1] not in (b"\x01", b"\x02"):
        raise ValueError("字幕原始文件信封版本或轨数无效")
    count = payload[offset]
    offset += 1
    records: list[tuple[SubtitleFormat, int, int]] = []
    for _ in range(count):
        if len(payload) - offset < _RAW_HEADER.size:
            raise ValueError("字幕原始文件信封不完整")
        tag, size = _RAW_HEADER.unpack_from(payload, offset)
        offset += _RAW_HEADER.size
        end = offset + size
        format_ = _TAG_FORMATS.get(tag)
        if format_ is None or not 0 < size <= MAX_SUBTITLE_BYTES or end > len(payload):
            raise ValueError("字幕原始文件信封内的文件格式或大小无效")
        records.append((format_, offset, end))
        offset = end
    if offset != len(payload):
        raise ValueError("字幕原始文件信封含多余内容")
    return records


def _verify_raw_digest(payload: bytes, source_sha256: str) -> None:
    if not payload or hashlib.sha256(payload).hexdigest() != source_sha256:
        raise ValueError("字幕原始文件摘要不匹配")


def verify_raw(payload: bytes, *, source_sha256: str) -> None:
    """Verify the stored source digest and the framing introduced by the importer."""
    _verify_raw_digest(payload, source_sha256)
    if payload.startswith(_RAW_PREFIX):
        _raw_records(payload)


def decode_raw(payload: bytes, *, source_sha256: str) -> tuple[RawSubtitle, ...]:
    """Recover exact input bytes from a versioned envelope."""
    _verify_raw_digest(payload, source_sha256)
    return tuple(
        RawSubtitle(format_, payload[start:end]) for format_, start, end in _raw_records(payload)
    )


def _validate_cues(bundle: TimedTextBundle, duration_ms: int | None = None) -> None:
    for cues in (bundle.primary_cues, bundle.secondary_cues):
        cue_ids: set[str] = set()
        for cue in cues:
            if cue.start_ms >= cue.end_ms or (duration_ms is not None and cue.end_ms > duration_ms):
                raise ValueError("字幕条目的时间范围无效")
            if cue.cue_id in cue_ids or not unicodedata.is_normalized("NFC", cue.text):
                raise ValueError("字幕条目的身份或文字无效")
            cue_ids.add(cue.cue_id)


def _encode_json(bundle: TimedTextBundle) -> bytes:
    _validate_cues(bundle)
    raw = bundle.model_dump_json().encode()
    if len(raw) > MAX_JSON_BYTES:
        raise ValueError("字幕编译包超过编码预算")
    return raw


def validate_for_encoding(bundle: TimedTextBundle) -> None:
    """Check the exact JSON budget and cue invariants without compressing the bundle."""
    _encode_json(bundle)


def encode(bundle: TimedTextBundle) -> tuple[bytes, str]:
    """Write the existing physical format and return the digest of its uncompressed JSON."""
    raw = _encode_json(bundle)
    return zlib.compress(raw), hashlib.sha256(raw).hexdigest()


def decode(payload: bytes, *, product_sha256: str, duration_ms: int) -> TimedTextBundle:
    """Validate the stored timeline and recover its immutable cues."""
    try:
        stream = zlib.decompressobj()
        raw = stream.decompress(payload, MAX_JSON_BYTES + 1)
    except zlib.error as exc:
        raise ValueError("字幕编译包压缩数据无效") from exc
    if len(raw) > MAX_JSON_BYTES or stream.unconsumed_tail:
        raise ValueError("字幕编译包超过解码预算")
    if not stream.eof or stream.unused_data:
        raise ValueError("字幕编译包压缩数据不完整或含多余内容")
    if hashlib.sha256(raw).hexdigest() != product_sha256:
        raise ValueError("字幕编译包摘要不匹配")

    bundle = TimedTextBundle.model_validate_json(raw)
    _validate_cues(bundle, duration_ms)
    return bundle
