"""Read timed-text-v1 bundles from their bounded zlib-compressed UTF-8 JSON.

The product digest covers the exact JSON bytes before compression. Track arrays
contain ordered cues with IDs unique within each track, millisecond ranges, and
NFC text. Each range must fit the material's stored duration.
"""

import hashlib
import unicodedata
import zlib
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

CONTRACT = "timed-text-v1"
MAX_JSON_BYTES = 64 * 1024 * 1024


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
    for cues in (bundle.primary_cues, bundle.secondary_cues):
        cue_ids: set[str] = set()
        for cue in cues:
            if not cue.start_ms < cue.end_ms <= duration_ms:
                raise ValueError("字幕条目的时间范围无效")
            if cue.cue_id in cue_ids or not unicodedata.is_normalized("NFC", cue.text):
                raise ValueError("字幕条目的身份或文字无效")
            cue_ids.add(cue.cue_id)
    return bundle
