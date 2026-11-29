"""Saved paths for the app's local media tools."""

from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, Integer, Text
from sqlalchemy.orm import Mapped, mapped_column

from app.db import Base


class MediaToolPreferences(Base):
    __tablename__ = "media_tool_settings"
    __table_args__ = (
        CheckConstraint("id = 1", name="ck_media_tool_settings_singleton"),
        CheckConstraint(
            "typeof(revision) = 'integer' AND revision >= 1",
            name="ck_media_tool_settings_revision",
        ),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True)
    ffmpeg_path: Mapped[str | None] = mapped_column(Text)
    ffprobe_path: Mapped[str | None] = mapped_column(Text)
    revision: Mapped[int] = mapped_column(Integer)
    updated_at: Mapped[datetime] = mapped_column(DateTime(timezone=True))
