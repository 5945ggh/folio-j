"""Add local media tool path settings.

Revision ID: 0007_media_tool_settings
Revises: 0006_multimodal_materials
"""

import sqlalchemy as sa

from alembic import op

revision = "0007_media_tool_settings"
down_revision = "0006_multimodal_materials"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "media_tool_settings",
        sa.Column("id", sa.Integer(), primary_key=True),
        sa.Column("ffmpeg_path", sa.Text()),
        sa.Column("ffprobe_path", sa.Text()),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
        sa.CheckConstraint("id = 1", name="ck_media_tool_settings_singleton"),
        sa.CheckConstraint(
            "typeof(revision) = 'integer' AND revision >= 1",
            name="ck_media_tool_settings_revision",
        ),
    )


def downgrade() -> None:
    op.drop_table("media_tool_settings")
