"""Separate material identity from managed book and timed text content.

Revision ID: 0006_multimodal_materials
Revises: 0005_anki_settings
"""

import sqlalchemy as sa

from alembic import op

revision = "0006_multimodal_materials"
down_revision = "0005_anki_settings"
branch_labels = None
depends_on = None


def upgrade() -> None:
    # Inline the check so SQLite can add the column without replacing the parent table.
    op.add_column(
        "materials",
        sa.Column(
            "material_type",
            sa.String(20),
            sa.CheckConstraint("material_type IN ('book', 'video')", name="ck_material_type"),
            nullable=False,
            server_default="book",
        ),
    )
    op.drop_index("uq_material_source_bytes", table_name="materials")
    op.create_index(
        "uq_material_source_bytes",
        "materials",
        ["source_id", "material_type", "source_sha256"],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
    )
    op.create_table(
        "epub_materials",
        sa.Column("material_id", sa.String(26), sa.ForeignKey("materials.id"), primary_key=True),
        sa.Column("original_bytes", sa.LargeBinary(), nullable=False),
        sa.Column("compiled_bundle", sa.LargeBinary(), nullable=False),
        sa.Column("warnings", sa.JSON(), nullable=False),
    )
    op.execute(
        "INSERT INTO epub_materials (material_id, original_bytes, compiled_bundle, warnings) "
        "SELECT id, original_bytes, compiled_bundle, warnings FROM materials"
    )
    op.drop_column("materials", "original_bytes")
    op.drop_column("materials", "compiled_bundle")
    op.drop_column("materials", "warnings")
    op.create_table(
        "timed_text_materials",
        sa.Column("material_id", sa.String(26), sa.ForeignKey("materials.id"), primary_key=True),
        sa.Column("raw_bundle", sa.LargeBinary(), nullable=False),
        sa.Column("compiled_bundle", sa.LargeBinary(), nullable=False),
        sa.Column("warnings", sa.JSON(), nullable=False),
        sa.Column("duration_ms", sa.Integer(), nullable=False),
    )
    op.create_table(
        "media_file_bindings",
        sa.Column("material_id", sa.String(26), sa.ForeignKey("materials.id"), primary_key=True),
        sa.Column("media_path", sa.Text(), nullable=False),
        sa.Column("media_fingerprint", sa.String(64), nullable=False),
        sa.Column("probe_json", sa.JSON(), nullable=False),
        sa.Column("preferred_audio_stream", sa.Integer()),
        sa.Column("sync_offset_ms", sa.Integer(), nullable=False),
        sa.Column("binding_revision", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )
    op.create_table(
        "media_playback_positions",
        sa.Column("material_id", sa.String(26), sa.ForeignKey("materials.id"), primary_key=True),
        sa.Column("position_ms", sa.Integer(), nullable=False),
        sa.Column("playback_rate", sa.Float(), nullable=False),
        sa.Column("display_prefs_json", sa.JSON(), nullable=False),
        sa.Column("revision", sa.Integer(), nullable=False),
        sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False),
    )


def downgrade() -> None:
    connection = op.get_bind()
    if connection.exec_driver_sql(
        "SELECT EXISTS ("
        "SELECT 1 FROM materials WHERE material_type <> 'book' "
        "UNION ALL SELECT 1 FROM timed_text_materials "
        "UNION ALL SELECT 1 FROM media_file_bindings "
        "UNION ALL SELECT 1 FROM media_playback_positions)"
    ).scalar_one():
        raise RuntimeError("旧版无法保存视频资料或媒体状态，已取消降级")
    if (
        connection.exec_driver_sql(
            "SELECT 1 FROM materials AS m LEFT JOIN epub_materials AS e ON e.material_id = m.id "
            "WHERE m.deleted_at IS NULL AND e.material_id IS NULL LIMIT 1"
        ).first()
        is not None
    ):
        raise RuntimeError("活跃书籍缺少 EPUB 内容，已取消降级")
    if connection.exec_driver_sql("PRAGMA foreign_key_check(epub_materials)").first() is not None:
        raise RuntimeError("EPUB 内容的外键校验失败，已取消降级")

    op.create_table(
        "materials_legacy",
        sa.Column("id", sa.String(26), primary_key=True),
        sa.Column("source_id", sa.String(26), sa.ForeignKey("sources.id"), nullable=False),
        sa.Column("title", sa.Text(), nullable=False),
        sa.Column("source_sha256", sa.String(64), nullable=False),
        sa.Column("version_id", sa.String(26), nullable=False, unique=True),
        sa.Column("product_sha256", sa.String(64), nullable=False),
        sa.Column("contract_version", sa.String(64), nullable=False),
        sa.Column("original_bytes", sa.LargeBinary(), nullable=False),
        sa.Column("warnings", sa.JSON(), nullable=False),
        sa.Column("compiled_bundle", sa.LargeBinary(), nullable=False),
        sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        sa.Column("metadata_revision", sa.Integer(), nullable=False, server_default="0"),
        sa.Column("deleted_at", sa.DateTime(timezone=True)),
    )
    op.execute(
        "INSERT INTO materials_legacy "
        "(id, source_id, title, source_sha256, version_id, product_sha256, contract_version, "
        "original_bytes, warnings, compiled_bundle, created_at, metadata_revision, deleted_at) "
        "SELECT m.id, m.source_id, m.title, m.source_sha256, m.version_id, m.product_sha256, "
        "m.contract_version, COALESCE(e.original_bytes, X''), COALESCE(e.warnings, '[]'), "
        "COALESCE(e.compiled_bundle, X''), m.created_at, m.metadata_revision, m.deleted_at "
        "FROM materials AS m LEFT JOIN epub_materials AS e ON e.material_id = m.id"
    )
    op.drop_table("media_playback_positions")
    op.drop_table("media_file_bindings")
    op.drop_table("timed_text_materials")
    op.drop_table("epub_materials")

    # Existing children use NO ACTION foreign keys and keep their material IDs.
    # Defer their checks while the parent name is temporarily absent.
    op.execute("PRAGMA defer_foreign_keys=ON")
    op.drop_table("materials")
    op.rename_table("materials_legacy", "materials")
    op.create_index("ix_materials_source_id", "materials", ["source_id"], unique=False)
    op.create_index(
        "uq_material_source_bytes",
        "materials",
        ["source_id", "source_sha256"],
        unique=True,
        sqlite_where=sa.text("deleted_at IS NULL"),
    )
    # Verify the rebuilt parent before clearing SQLite's deferred violations.
    if connection.exec_driver_sql("PRAGMA foreign_key_check").first() is not None:
        raise RuntimeError("迁移后的外键校验失败，已回滚迁移")
    op.execute("PRAGMA defer_foreign_keys=OFF")
