"""Store the compiled track count for lightweight video catalogs.

Revision ID: 0009_video_catalog_subtitles
Revises: 0008_media_binding_revisions
"""

import sqlalchemy as sa

from alembic import op
from app import timed_text_storage

revision = "0009_video_catalog_subtitles"
down_revision = "0008_media_binding_revisions"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("timed_text_materials", sa.Column("subtitle_tracks", sa.Integer()))
    bind = op.get_bind()
    # Load one immutable bundle at a time, using the normal bounded verifier.
    rows = bind.execute(
        sa.text(
            "SELECT t.material_id, m.product_sha256, t.duration_ms, t.compiled_bundle "
            "FROM timed_text_materials t JOIN materials m ON m.id = t.material_id "
            "WHERE m.material_type = 'video' AND m.contract_version = :contract"
        ).execution_options(yield_per=1),
        {"contract": "timed-text-v1"},
    )
    for material_id, product_sha256, duration_ms, payload in rows:
        if not (
            isinstance(payload, bytes)
            and isinstance(product_sha256, str)
            and isinstance(duration_ms, int)
        ):
            continue
        try:
            bundle = timed_text_storage.decode(
                payload, product_sha256=product_sha256, duration_ms=duration_ms
            )
        except ValueError:
            # Preserve damaged legacy content and keep its projected track count unknown.
            continue
        tracks = 2 if bundle.secondary_cues else 1
        del bundle
        bind.execute(
            sa.text(
                "UPDATE timed_text_materials SET subtitle_tracks = :tracks WHERE material_id = :id"
            ),
            {"tracks": tracks, "id": material_id},
        )


def downgrade() -> None:
    op.drop_column("timed_text_materials", "subtitle_tracks")
