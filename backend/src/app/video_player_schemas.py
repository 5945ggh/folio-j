"""Player data and independent revisions for video preferences and progress."""

from datetime import datetime
from typing import Annotated

from pydantic import BaseModel, ConfigDict, Field

from app.catalog_schemas import MaterialUsageResponse
from app.metadata_schemas import VideoBindingDetails
from app.schemas import StrictInput
from app.timed_text_storage import TimedTextCue

PlaybackMilliseconds = Annotated[int, Field(ge=0, le=2**63 - 1)]
PlaybackRate = Annotated[float, Field(ge=0.25, le=4)]


class VideoDisplayPreferences(StrictInput):
    model_config = ConfigDict(strict=True)

    show_primary: bool = True
    show_secondary: bool = True
    show_sidebar: bool = True
    pause_on_lookup: bool = True
    subtitle_scale: float = Field(default=1.0, ge=0.75, le=2)


class VideoBindingPreferencesUpdate(StrictInput):
    model_config = ConfigDict(strict=True)

    expected_binding_revision: int = Field(ge=0)
    sync_offset_ms: int = Field(default=0, ge=-600000, le=600000)
    preferred_audio_stream: int | None = Field(default=None, ge=0)


class VideoPlaybackPositionUpdate(StrictInput):
    model_config = ConfigDict(strict=True)

    version_id: str
    expected_revision: int = Field(ge=0)
    position_ms: PlaybackMilliseconds
    playback_rate: PlaybackRate
    display_prefs: VideoDisplayPreferences


class VideoPlayerBinding(VideoBindingDetails):
    preferred_audio_stream: int | None
    sync_offset_ms: int


class VideoPlaybackPosition(BaseModel):
    position_ms: PlaybackMilliseconds
    playback_rate: PlaybackRate
    display_prefs: VideoDisplayPreferences
    revision: int
    updated_at: datetime | None


class PrimaryPlayerCue(TimedTextCue):
    text_sha256: str


class VideoPlayerResponse(BaseModel):
    material_id: str
    title: str
    source_id: str
    source_title: str
    version_id: str
    duration_ms: int
    warnings: list[str]
    usage: MaterialUsageResponse
    binding: VideoPlayerBinding | None
    playback_position: VideoPlaybackPosition
    readings_generation_id: str | None
    primary_cues: tuple[PrimaryPlayerCue, ...]
    secondary_cues: tuple[TimedTextCue, ...]
