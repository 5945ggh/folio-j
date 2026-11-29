"""Video import, bound-file metadata and playback API contracts."""

import unicodedata
from typing import Annotated, Literal

from pydantic import (
    AliasChoices,
    AliasPath,
    BaseModel,
    ConfigDict,
    Field,
    ValidationInfo,
    field_validator,
)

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
    pix_fmt: str | None = Field(default=None, max_length=64)
    profile: str | None = Field(default=None, max_length=128)
    language: str | None = Field(
        default=None,
        max_length=32,
        validation_alias=AliasChoices(
            "language", AliasPath("tags", "language"), AliasPath("tags", "LANGUAGE")
        ),
    )
    title: str | None = Field(
        default=None,
        max_length=256,
        validation_alias=AliasChoices(
            "title", AliasPath("tags", "title"), AliasPath("tags", "TITLE")
        ),
    )
    is_default: bool = Field(
        default=False,
        validation_alias=AliasChoices("is_default", AliasPath("disposition", "default")),
    )
    attached_pic: bool = Field(
        default=False,
        validation_alias=AliasChoices("attached_pic", AliasPath("disposition", "attached_pic")),
    )

    @field_validator("pix_fmt", "profile", "language", "title", mode="before")
    @classmethod
    def clean_metadata(cls, value: object, info: ValidationInfo) -> str | None:
        if not isinstance(value, str):
            return None
        size_limits = {"pix_fmt": 64, "profile": 128, "language": 32, "title": 256}
        cleaned = "".join(char for char in value if char.isprintable()).strip()
        return cleaned[: size_limits[info.field_name or ""]].rstrip() or None


class VideoProbeInfo(BaseModel):
    status: Literal["available", "unavailable", "failed"] = "unavailable"
    format_name: str | None = None
    duration_ms: int | None = Field(default=None, ge=0)
    streams: list[VideoStreamInfo] = Field(default_factory=list[VideoStreamInfo])


VideoCodecTier = Literal["h264_8bit", "h264_10bit", "hevc_8bit", "hevc_10bit", "vp9", "av1"]
AudioCodec = Literal["aac", "flac", "opus", "vorbis", "mp3", "ac3", "eac3"]


class ContainerPlaybackCapabilities(StrictInput):
    model_config = ConfigDict(extra="forbid", strict=True)

    video: list[VideoCodecTier]
    audio: list[AudioCodec]


class BrowserPlaybackCapabilities(StrictInput):
    mp4: ContainerPlaybackCapabilities
    webm: ContainerPlaybackCapabilities
    mkv: ContainerPlaybackCapabilities


class PlaybackPlanRequest(StrictInput):
    capabilities: BrowserPlaybackCapabilities
    force_transcode: bool = Field(default=False, strict=True)


PlaybackProfile = Literal["remux_aac", "transcode_h264_aac"]
PlaybackStage = Literal["queued", "remuxing", "transcoding", "finalizing"]
SubtitleOnlyReason = Literal[
    "unbound",
    "file_missing",
    "fingerprint_mismatch",
    "ffmpeg_unavailable",
    "transcode_unavailable",
    "unsupported_media",
]


class PlaybackAudioStream(BaseModel):
    index: int
    codec_name: str | None
    channels: int | None
    language: str | None
    title: str | None
    is_default: bool


class PlaybackReady(BaseModel):
    status: Literal["ready"] = "ready"
    mode: Literal["direct", "cached_mp4"]
    stream_url: str
    content_type: str
    profile: PlaybackProfile | None
    audio_streams: list[PlaybackAudioStream]
    selected_audio_stream: int | None
    binding_revision: int
    can_fallback_transcode: bool


class PlaybackPreparing(BaseModel):
    status: Literal["preparing"] = "preparing"
    job_id: str
    profile: PlaybackProfile
    stage: PlaybackStage
    progress: float | None = Field(ge=0, le=1)
    audio_streams: list[PlaybackAudioStream]
    selected_audio_stream: int | None
    binding_revision: int


class PlaybackSubtitleOnly(BaseModel):
    status: Literal["subtitle_only"] = "subtitle_only"
    reason: SubtitleOnlyReason
    message: str
    file_exists: bool
    audio_streams: list[PlaybackAudioStream]
    selected_audio_stream: int | None
    binding_revision: int | None


PlaybackPlanResponse = Annotated[
    PlaybackReady | PlaybackPreparing | PlaybackSubtitleOnly, Field(discriminator="status")
]


class PlaybackJobResponse(BaseModel):
    job_id: str
    status: Literal["preparing", "ready", "failed", "cancelled"]
    profile: PlaybackProfile
    stage: PlaybackStage | None
    progress: float | None = Field(ge=0, le=1)
    stream_url: str | None
    error: str | None
