"""Preserve a media binding's revision while it is unbound.

Revision ID: 0008_media_binding_revisions
Revises: 0007_media_tool_settings
"""

import sqlalchemy as sa

from alembic import op

revision = "0008_media_binding_revisions"
down_revision = "0007_media_tool_settings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.create_table(
        "media_binding_revisions",
        sa.Column("material_id", sa.String(26), sa.ForeignKey("materials.id"), primary_key=True),
        sa.Column("last_revision", sa.Integer(), nullable=False),
    )


def downgrade() -> None:
    op.drop_table("media_binding_revisions")
