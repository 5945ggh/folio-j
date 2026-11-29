"""Video import inputs, immutable publication receipt and mutable file facts."""

import unicodedata
from typing import Annotated, Literal

from pydantic import BaseModel, Field, field_validator

from app.schemas import StrictInput
from app.services.subtitles import MAX_SUBTITLE_BYTES, SubtitleEncoding, TrackSelection

LocalPath = Annotated[str, Field(min_length=1, max_length=4096)]
MAX_BASE64_CHARS = 4 * ((MAX_SUBTITLE_BYTES + 2) // 3)


class SubtitleUpload(StrictInput):
    filename: str = Field(min_length=1, max_length=255)
    data_base64: str = Field(max_length=MAX_BASE64_CHARS)
    encoding: SubtitleEncoding = "auto"


class LocalSubtitle(StrictInput):
    path: LocalPath
    encoding: SubtitleEncoding = "auto"


class SubtitlePreviewInput(StrictInput):
    primary: SubtitleUpload | LocalSubtitle
    secondary: SubtitleUpload | LocalSubtitle | None = None
    selection: TrackSelection = Field(default_factory=TrackSelection)


class VideoImportInput(SubtitlePreviewInput):
    title: str = Field(min_length=1, max_length=300)
    media_path: LocalPath | None = None

    @field_validator("title")
    @classmethod
    def normalize_title(cls, value: str) -> str:
        title = unicodedata.normalize("NFC", value.strip())
        if not title:
            raise ValueError("请输入视频标题")
        return title


class VideoImportReceipt(BaseModel):
    material_id: str
    version_id: str
    reused: bool


class VideoBindingInput(StrictInput):
    media_path: LocalPath | None


class VideoStreamInfo(BaseModel):
    index: int = Field(ge=0)
    codec_type: str
    codec_name: str | None = None
    width: int | None = None
    height: int | None = None
    channels: int | None = None


class VideoProbeInfo(BaseModel):
    status: Literal["available", "unavailable", "failed"] = "unavailable"
    format_name: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)
    streams: list[VideoStreamInfo] = Field(default_factory=list[VideoStreamInfo])
