"""Remove the retired default analysis model setting.

Revision ID: 0010_remove_analysis_model
Revises: 0009_video_catalog_subtitles
"""

import sqlalchemy as sa

from alembic import op

revision = "0010_remove_analysis_model"
down_revision = "0009_video_catalog_subtitles"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.drop_column("settings_defaults", "analysis_model_id")


def downgrade() -> None:
    op.add_column("settings_defaults", sa.Column("analysis_model_id", sa.String(26), nullable=True))
