"""Saved media tool paths and the result of probing a configuration."""

import sys
from datetime import datetime
from pathlib import Path
from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ToolPath = Annotated[str, Field(min_length=1, max_length=4096)]
ToolSource = Literal["path", "custom", "sibling"]
ToolStatus = Literal["available", "missing", "not_executable", "failed", "timed_out"]
EncoderStatus = Literal["available", "failed", "timed_out", "unavailable"]


class MediaToolPaths(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ffmpeg_path: ToolPath | None
    ffprobe_path: ToolPath | None

    @field_validator("ffmpeg_path", "ffprobe_path")
    @classmethod
    def check_absolute_path(cls, value: str | None) -> str | None:
        if value is not None:
            path = Path(value)
            if "\0" in value or not path.is_absolute():
                raise ValueError("请填写本机可执行文件的绝对路径")
            if sys.platform == "win32" and path.anchor.startswith("\\\\"):
                raise ValueError("请选择本机磁盘上的可执行文件")
            value.encode("utf-8")
        return value


class MediaToolSettingsUpdate(MediaToolPaths):
    revision: int = Field(ge=0, strict=True)


class MediaToolSettings(BaseModel):
    ffmpeg_path: str | None
    ffprobe_path: str | None
    revision: int
    updated_at: datetime | None


class MediaToolStatus(BaseModel):
    path: str | None
    source: ToolSource
    status: ToolStatus
    version: str | None
    message: str | None


class MediaToolProbeResult(BaseModel):
    ffmpeg: MediaToolStatus
    ffprobe: MediaToolStatus
    encoders: list[str] | None
    encoder_status: EncoderStatus
    encoder_message: str | None
    mkv_remux_ready: bool
    video_transcode_ready: bool
    audio_clip_ready: bool
    frame_capture_ready: bool
