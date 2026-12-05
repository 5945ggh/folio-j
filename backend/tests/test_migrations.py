"""Fixed baseline and incremental revisions rebuild and preserve existing data."""

import hashlib
import json
import shutil
import sqlite3
from pathlib import Path

import pytest
from alembic.autogenerate import compare_metadata
from alembic.config import Config
from alembic.migration import MigrationContext
from alembic.script import ScriptDirectory
from alembic.util.exc import CommandError
from sqlalchemy import (
    URL,
    CheckConstraint,
    Column,
    Integer,
    MetaData,
    Table,
    create_engine,
    inspect,
)

from alembic import command
from app import (
    analysis_models,
    anki_settings_models,
    chat_models,
    context_copy_models,
    epub_storage,
    material_models,
    media_tools_models,
    models,
    segment_context_models,
    settings_models,
    translation_models,
)
from app.db import Base
from app.services.epub import compile_epub_bytes

_ = (
    analysis_models,
    anki_settings_models,
    chat_models,
    context_copy_models,
    material_models,
    media_tools_models,
    models,
    settings_models,
    segment_context_models,
    translation_models,
)
BASELINE = "0001_schema_baseline"
COPY_SETTINGS = "0002_context_copy_settings"
BOOKMARKS = "0003_material_bookmarks"
TRANSLATION_REMOVAL = "0004_translation_reader_removal"
ANKI_SETTINGS = "0005_anki_settings"
MULTIMODAL = "0006_multimodal_materials"
MEDIA_TOOLS = "0007_media_tool_settings"
BINDING_REVISIONS = "0008_media_binding_revisions"
VIDEO_CATALOG = "0009_video_catalog_subtitles"
HEAD = "0010_remove_analysis_model"
SCRIPTS = Path(__file__).resolve().parents[1] / "alembic"
EPUB = Path(__file__).with_name("fixtures") / "epub" / "synthetic-reading.epub"


def _config(database: Path, monkeypatch: pytest.MonkeyPatch, scripts: Path = SCRIPTS) -> Config:
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    config = Config()
    config.set_main_option("script_location", str(scripts))
    return config


def _schema(database: Path) -> list[tuple[str, str, str | None]]:
    with sqlite3.connect(database) as connection:
        return connection.execute(
            "SELECT type,name,sql FROM sqlite_master ORDER BY type,name"
        ).fetchall()


def _rows(database: Path) -> dict[str, list[tuple[object, ...]]]:
    with sqlite3.connect(database) as connection:
        return {
            table: connection.execute(f'SELECT * FROM "{table}" ORDER BY rowid').fetchall()
            for (table,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }


def _seed_history(database: Path) -> None:
    """Include parent/child revisions so FK-safe downgrade covers self-reference."""
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('source','資料𠮷','説明','備考','2020-01-01','2020-01-02')"
        )
        connection.execute(
            "INSERT INTO segments (id,source_id,text,translation,context_before,context_after,"
            "transcription,note,source_ref,created_at,updated_at,revision) VALUES "
            "('segment','source','が𠮷','訳','前','後','聴取','メモ','自由出典',"
            "'2020-01-01','2020-01-02',7)"
        )
        connection.execute(
            "INSERT INTO analyses (id,segment_id,operation_key,title,excerpt,current_revision_id,"
            "created_at,updated_at) VALUES ('analysis','segment','operation','講解','抜粋',"
            "'child','2020-01-01','2020-01-02')"
        )
        for revision, parent in (("parent", None), ("child", "parent")):
            connection.execute(
                "INSERT INTO analysis_revisions (id,analysis_id,parent_revision_id,operation_key,"
                "operation_payload,origin,source_md,normalizer_version,warnings,created_at) "
                "VALUES (?,'analysis',?,?,'{}','manual','不変の講解𠮷',1,'[]','2020-01-01')",
                (revision, parent, revision),
            )
        connection.execute(
            "INSERT INTO materials (id,source_id,title,source_sha256,version_id,product_sha256,"
            "contract_version,original_bytes,warnings,compiled_bundle,created_at) "
            "VALUES ('material','source','本','digest','version','product','v1',X'1234',"
            "'[]',X'5678','2020-01-01')"
        )
        connection.execute(
            "INSERT INTO reading_positions (material_id,revision,payload,updated_at) "
            "VALUES ('material',9,'{\"offset\":7}','2020-01-04')"
        )
        connection.execute(
            "INSERT INTO segment_context_settings (id,enabled,before_sentences,after_sentences,"
            "before_characters,after_characters,revision) VALUES (1,0,0,7,100000,0,4)"
        )


def _temporary_revision(tmp_path: Path, body: str) -> Path:
    scripts = tmp_path / "alembic"
    shutil.copytree(SCRIPTS, scripts, ignore=shutil.ignore_patterns("__pycache__"))
    (scripts / "versions" / "future_test.py").write_text(
        "from alembic import op\n"
        "import sqlalchemy as sa\n"
        "revision = 'future_test'\n"
        f"down_revision = {HEAD!r}\n"
        "branch_labels = None\ndepends_on = None\n"
        "def upgrade():\n"
        "    assert op.get_bind().exec_driver_sql('PRAGMA foreign_keys').scalar_one() == 1\n"
        "    op.create_table('transient', sa.Column('id', sa.Integer(), primary_key=True))\n"
        + body
        + "\ndef downgrade():\n    op.drop_table('transient')\n",
        encoding="utf-8",
    )
    return scripts


def test_empty_database_rebuilds_current_schema(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "empty.db"
    config = _config(database, monkeypatch)
    scripts = ScriptDirectory.from_config(config)
    revisions = list(scripts.walk_revisions())
    assert [revision.revision for revision in revisions] == [
        HEAD,
        VIDEO_CATALOG,
        BINDING_REVISIONS,
        MEDIA_TOOLS,
        MULTIMODAL,
        ANKI_SETTINGS,
        TRANSLATION_REMOVAL,
        BOOKMARKS,
        COPY_SETTINGS,
        BASELINE,
    ]
    assert [revision.down_revision for revision in revisions] == [
        VIDEO_CATALOG,
        BINDING_REVISIONS,
        MEDIA_TOOLS,
        MULTIMODAL,
        ANKI_SETTINGS,
        TRANSLATION_REMOVAL,
        BOOKMARKS,
        COPY_SETTINGS,
        BASELINE,
        None,
    ]
    assert scripts.get_bases() == [BASELINE]
    assert scripts.get_heads() == [HEAD]
    command.upgrade(config, "head")
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchall() == [(HEAD,)]
        assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        tables = {
            row[0]
            for row in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert tables == {"alembic_version", *Base.metadata.tables}
    engine = create_engine(URL.create("sqlite", database=str(database)))
    try:
        with engine.connect() as connection:
            context = MigrationContext.configure(connection, opts={"compare_type": True})
            assert compare_metadata(context, Base.metadata) == []
            inspector = inspect(connection)
            defaults = {
                (table.name, column["name"]): column["default"]
                for table in Base.metadata.tables.values()
                for column in inspector.get_columns(table.name)
                if column["default"] is not None
            }
            # Historical SQL defaults deliberately differ from ORM insert defaults.
            assert defaults == {
                ("chat_jobs", "execution_state"): "'{}'",
                ("material_covers", "rule_version"): "'1'",
                ("material_covers", "diagnostic_reason"): "'legacy_cache'",
                ("materials", "material_type"): "'book'",
                ("materials", "metadata_revision"): "'0'",
                ("runs", "purpose"): "'verification'",
                ("segments", "revision"): "'1'",
            }
            for table in Base.metadata.tables.values():
                assert inspector.get_pk_constraint(table.name)["constrained_columns"] == [
                    column.name for column in table.primary_key.columns
                ]
                actual_checks = {
                    (item["name"], "".join(item["sqltext"].split()).lower())
                    for item in inspector.get_check_constraints(table.name)
                }
                expected_checks = {
                    (item.name, "".join(str(item.sqltext).split()).lower())
                    for item in table.constraints
                    if isinstance(item, CheckConstraint)
                }
                assert actual_checks == expected_checks
                indexes = {item["name"]: item for item in inspector.get_indexes(table.name)}
                for index in table.indexes:
                    where = index.dialect_options["sqlite"].get("where")
                    if where is not None:
                        actual = indexes[index.name].get("dialect_options", {}).get("sqlite_where")
                        assert actual is not None
                        assert (
                            "".join(str(actual).split()).lower()
                            == "".join(str(where).split()).lower()
                        )
    finally:
        engine.dispose()


def test_repeated_upgrade_preserves_all_existing_rows_and_schema(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "preserved.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, "head")
    before, schema = _rows(database), _schema(database)
    command.upgrade(config, "head")
    command.upgrade(config, "head")
    assert _rows(database) == before
    assert _schema(database) == schema


def test_full_downgrade_and_rebuild_with_self_referencing_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "roundtrip.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, "head")
    original_schema = _schema(database)
    command.downgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, "head")
    command.downgrade(config, "base")
    assert _rows(database) == {"alembic_version": []}
    command.upgrade(config, "head")
    assert _schema(database) == original_schema
    with sqlite3.connect(database) as connection:
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)


def test_revision_ddl_does_not_follow_runtime_metadata_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = tmp_path / "original.db"
    command.upgrade(_config(original, monkeypatch), "head")
    expected = _schema(original)
    future_metadata = MetaData()
    Table("orm_only_future_table", future_metadata, Column("id", Integer, primary_key=True))
    monkeypatch.setattr(Base, "metadata", future_metadata)
    rebuilt = tmp_path / "static.db"
    command.upgrade(_config(rebuilt, monkeypatch), "head")
    assert _schema(rebuilt) == expected


def test_revision_generation_and_upgrade_in_temporary_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    scripts = tmp_path / "alembic"
    scripts.mkdir()
    (scripts / "versions").mkdir()
    for name in ("env.py", "script.py.mako"):
        shutil.copy2(SCRIPTS / name, scripts / name)
    database = tmp_path / "generated.db"
    config = _config(database, monkeypatch, scripts)
    command.revision(config, message="temporary smoke", rev_id="smoke001")
    assert len(list((scripts / "versions").glob("smoke001_*.py"))) == 1
    command.upgrade(config, "head")
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == (
            "smoke001",
        )


def test_failed_future_ddl_and_data_are_rolled_back_with_foreign_keys_enabled(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "failed.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, "head")
    before, schema = _rows(database), _schema(database)
    scripts = _temporary_revision(
        tmp_path,
        "    op.execute(\"UPDATE sources SET title='must roll back'\")\n"
        "    raise RuntimeError('injected DDL failure')\n",
    )
    with pytest.raises(RuntimeError, match="injected DDL failure"):
        command.upgrade(_config(database, monkeypatch, scripts), "head")
    assert _rows(database) == before
    assert _schema(database) == schema


def test_final_foreign_key_check_rejects_existing_orphans_and_rolls_back_ddl(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "orphan.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.execute(
            "INSERT INTO materials (id,source_id,title,source_sha256,version_id,product_sha256,"
            "contract_version,original_bytes,warnings,compiled_bundle,created_at) "
            "VALUES ('material','missing','本','digest','version','product','v1',X'1234',"
            "'[]',X'5678','2020-01-01')"
        )
        assert connection.execute("PRAGMA foreign_key_check").fetchall()
    before, schema = _rows(database), _schema(database)
    with pytest.raises(RuntimeError, match="外键校验失败"):
        command.upgrade(config, "head")
    assert _rows(database) == before
    assert _schema(database) == schema


@pytest.mark.parametrize("old_revision", ["0001_initial", "0006_translations"])
def test_old_revision_labels_are_not_silently_accepted(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, old_revision: str
) -> None:
    database = tmp_path / "old.db"
    config = _config(database, monkeypatch)
    with sqlite3.connect(database) as connection:
        connection.execute("CREATE TABLE alembic_version (version_num VARCHAR(32) PRIMARY KEY)")
        connection.execute("INSERT INTO alembic_version VALUES (?)", (old_revision,))
        connection.execute("CREATE TABLE preserved (value TEXT)")
        connection.execute("INSERT INTO preserved VALUES ('do not rebuild')")
    before, schema = _rows(database), _schema(database)
    with pytest.raises(CommandError, match="Can't locate revision"):
        command.upgrade(config, "head")
    assert _rows(database) == before
    assert _schema(database) == schema


def test_baseline_upgrade_only_adds_context_copy_settings_and_preserves_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "upgrade-existing.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, BASELINE)
    _seed_history(database)
    before, schema = _rows(database), _schema(database)
    assert "context_copy_settings" not in before

    command.upgrade(config, COPY_SETTINGS)
    after = _rows(database)
    assert after.pop("context_copy_settings") == []
    assert after.pop("alembic_version") == [(COPY_SETTINGS,)]
    assert before.pop("alembic_version") == [(BASELINE,)]
    assert after == before
    assert [entry for entry in _schema(database) if entry[1] != "context_copy_settings"] == schema
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO context_copy_settings "
            "(id,include_source,before_sentences,after_sentences,before_characters,"
            "after_characters,revision) VALUES (1,0,5,2,300,50,8)"
        )
    head_rows, head_schema = _rows(database), _schema(database)
    command.upgrade(config, COPY_SETTINGS)
    assert _rows(database) == head_rows
    assert _schema(database) == head_schema

    command.downgrade(config, BASELINE)
    assert _rows(database) == {**before, "alembic_version": [(BASELINE,)]}
    assert _schema(database) == schema
    command.upgrade(config, COPY_SETTINGS)
    assert _schema(database) == head_schema
    assert _rows(database)["context_copy_settings"] == []


def test_bookmarks_upgrade_preserves_existing_settings_and_learning_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "bookmarks-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, COPY_SETTINGS)
    _seed_history(database)
    with sqlite3.connect(database) as connection:
        connection.execute("INSERT INTO context_copy_settings VALUES (1,0,2,3,45,67,8)")
    before = _rows(database)
    command.upgrade(config, BOOKMARKS)
    after = _rows(database)
    assert after.pop("material_bookmarks") == []
    assert after.pop("alembic_version") == [(BOOKMARKS,)]
    before.pop("alembic_version")
    assert after == before
    schema = _schema(database)
    command.upgrade(config, BOOKMARKS)
    assert _schema(database) == schema
    command.downgrade(config, COPY_SETTINGS)
    restored = _rows(database)
    restored.pop("alembic_version")
    assert restored == before


def test_translation_removal_upgrade_preserves_history_and_adds_nullable_tombstone(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "translation-removal-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, BOOKMARKS)
    _seed_history(database)
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO translation_tasks (id,request_id,request_payload,source_id,material_id,"
            "identity_sha256,payload,status,created_at) VALUES "
            "('task','request','{}','source','material','identity','{}','succeeded','2020-01-01')"
        )
        connection.execute(
            "INSERT INTO translation_results (id,task_id,translation,created_at) "
            "VALUES ('result','task','残す訳','2020-01-01')"
        )
        connection.execute(
            "INSERT INTO translation_adoptions (id,request_id,request_payload,adopted_payload,"
            "result_id,segment_id,created_at) VALUES "
            "('adoption','adoption-request','{}','{}','result','segment','2020-01-01')"
        )
    before = _rows(database)
    original_tasks = before["translation_tasks"]
    command.upgrade(config, TRANSLATION_REMOVAL)
    after = _rows(database)
    assert after.pop("alembic_version") == [(TRANSLATION_REMOVAL,)]
    before.pop("alembic_version")
    assert after.pop("translation_tasks") == [(*before.pop("translation_tasks")[0], None)]
    assert after == before
    with sqlite3.connect(database) as connection:
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    command.downgrade(config, BOOKMARKS)
    restored = _rows(database)
    restored.pop("alembic_version")
    assert restored["translation_results"][0][2] == "残す訳"
    assert restored["translation_tasks"] == original_tasks


def test_anki_settings_upgrade_adds_empty_tables_without_changing_existing_data(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "anki-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, TRANSLATION_REMOVAL)
    _seed_history(database)
    with sqlite3.connect(database) as connection:
        connection.execute("INSERT INTO context_copy_settings VALUES (1,0,2,3,45,67,8)")
    before, schema = _rows(database), _schema(database)

    command.upgrade(config, ANKI_SETTINGS)
    after = _rows(database)
    assert after.pop("anki_connection_settings") == []
    assert after.pop("anki_export_configurations") == []
    assert after == {**before, "alembic_version": [(ANKI_SETTINGS,)]}
    assert [entry for entry in _schema(database) if "anki_" not in entry[1]] == schema

    command.downgrade(config, TRANSLATION_REMOVAL)
    assert _rows(database) == before
    assert _schema(database) == schema


def test_multimodal_migration_preserves_existing_epub_bytes_and_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "multimodal-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    original = EPUB.read_bytes()
    book = compile_epub_bytes(original)
    compiled = epub_storage.encode(book)
    warnings = json.dumps(book.warnings, ensure_ascii=False, indent=2)
    with sqlite3.connect(database) as connection:
        connection.execute(
            "UPDATE materials SET source_sha256=?, product_sha256=?, contract_version=?, "
            "original_bytes=?, compiled_bundle=?, warnings=?, metadata_revision=8",
            (
                hashlib.sha256(original).hexdigest(),
                book.product_sha256,
                book.contract,
                original,
                compiled,
                warnings,
            ),
        )
        connection.execute(
            "INSERT INTO materials (id,source_id,title,source_sha256,version_id,product_sha256,"
            "contract_version,original_bytes,warnings,compiled_bundle,created_at,deleted_at) "
            "SELECT 'deleted',source_id,title,source_sha256,'deleted-version',product_sha256,"
            "contract_version,X'','[]',X'',created_at,'2020-02-01' FROM materials"
        )
        legacy_columns = connection.execute("PRAGMA table_info(materials)").fetchall()
    before = _rows(database)

    command.upgrade(config, MULTIMODAL)
    after = _rows(database)
    assert after.pop("alembic_version") == [(MULTIMODAL,)]
    assert after.pop("timed_text_materials") == []
    assert after.pop("media_file_bindings") == []
    assert after.pop("media_playback_positions") == []
    assert after.pop("epub_materials") == [
        ("material", original, compiled, warnings),
        ("deleted", b"", b"", "[]"),
    ]
    legacy_rows = before["materials"]
    assert after.pop("materials") == [(*row[:7], *row[10:], "book") for row in legacy_rows]
    assert after == {
        table: rows
        for table, rows in before.items()
        if table not in {"materials", "alembic_version"}
    }
    with sqlite3.connect(database) as connection:
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        # Tombstones created after this revision omit the payload row entirely.
        connection.execute("DELETE FROM epub_materials WHERE material_id='deleted'")

    command.downgrade(config, ANKI_SETTINGS)
    assert _rows(database) == before
    with sqlite3.connect(database) as connection:
        assert connection.execute("PRAGMA table_info(materials)").fetchall() == legacy_columns
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


@pytest.mark.parametrize("deleted_at", [None, "2020-02-01"], ids=["active", "tombstone"])
def test_multimodal_downgrade_rejects_video_identities_without_changes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, deleted_at: str | None
) -> None:
    database = tmp_path / "video-downgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, MULTIMODAL)
    with sqlite3.connect(database) as connection:
        insert = (
            "INSERT INTO materials (id,source_id,material_type,title,source_sha256,version_id,"
            "product_sha256,contract_version,created_at,deleted_at) "
            "SELECT ?,source_id,?,title,source_sha256,?,product_sha256,contract_version,"
            "created_at,? FROM materials WHERE id='material'"
        )
        with pytest.raises(sqlite3.IntegrityError, match="ck_material_type"):
            connection.execute(insert, ("audio", "audio", "audio-version", None))
        with pytest.raises(sqlite3.IntegrityError, match="UNIQUE constraint failed"):
            connection.execute(insert, ("same-book", "book", "same-book-version", None))
        connection.execute(insert, ("video", "video", "video-version", deleted_at))
    before, schema = _rows(database), _schema(database)

    with pytest.raises(RuntimeError, match="旧版无法保存视频资料"):
        command.downgrade(config, ANKI_SETTINGS)

    assert _rows(database) == before
    assert _schema(database) == schema


def test_multimodal_downgrade_rolls_back_parent_swap_on_foreign_key_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "orphan-downgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, MULTIMODAL)
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.execute(
            "INSERT INTO reading_positions (material_id,revision,payload,updated_at) "
            "VALUES ('missing',9,'{}','2020-01-04')"
        )
    before, schema = _rows(database), _schema(database)

    with pytest.raises(RuntimeError, match="外键校验失败"):
        command.downgrade(config, ANKI_SETTINGS)

    assert _rows(database) == before
    assert _schema(database) == schema


def test_media_tool_settings_migration_preserves_existing_rows(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "media-settings-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, MULTIMODAL)
    before, schema = _rows(database), _schema(database)

    command.upgrade(config, MEDIA_TOOLS)
    after = _rows(database)
    assert after.pop("media_tool_settings") == []
    assert after == {**before, "alembic_version": [(MEDIA_TOOLS,)]}
    assert [entry for entry in _schema(database) if entry[1] != "media_tool_settings"] == schema
    with sqlite3.connect(database) as connection:
        insert = "INSERT INTO media_tool_settings VALUES (?,NULL,NULL,?,'2026-01-04')"
        with pytest.raises(sqlite3.IntegrityError, match="ck_media_tool_settings_singleton"):
            connection.execute(insert, (2, 1))
        with pytest.raises(sqlite3.IntegrityError, match="ck_media_tool_settings_revision"):
            connection.execute(insert, (1, 0))
        connection.execute(insert, (1, 1))
    after = _rows(database)
    command.upgrade(config, MEDIA_TOOLS)
    assert _rows(database) == after

    command.downgrade(config, MULTIMODAL)
    assert _rows(database) == before
    assert _schema(database) == schema


def test_binding_revision_migration_preserves_an_existing_binding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "binding-revision-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, MEDIA_TOOLS)
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('source','動画','','','2026-01-01','2026-01-01')"
        )
        connection.execute(
            "INSERT INTO materials (id,source_id,material_type,title,source_sha256,version_id,"
            "product_sha256,contract_version,created_at,metadata_revision) "
            "VALUES ('video','source','video','動画','digest','version','product',"
            "'timed-text-v1','2026-01-01',8)"
        )
        connection.execute(
            "INSERT INTO media_file_bindings (material_id,media_path,media_fingerprint,probe_json,"
            "preferred_audio_stream,sync_offset_ms,binding_revision,updated_at) "
            "VALUES ('video','/video.mkv','fingerprint','{}',2,150,1700000000000001,'2026-01-01')"
        )
    before, schema = _rows(database), _schema(database)

    command.upgrade(config, BINDING_REVISIONS)
    after = _rows(database)
    assert after.pop("media_binding_revisions") == []
    assert after == {**before, "alembic_version": [(BINDING_REVISIONS,)]}

    command.downgrade(config, MEDIA_TOOLS)
    assert _rows(database) == before
    assert _schema(database) == schema


def test_video_catalog_subtitle_backfill_preserves_old_bundles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import timed_text_storage as storage

    database = tmp_path / "video-catalog-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, BINDING_REVISIONS)
    cue = storage.TimedTextCue(cue_id="cue", start_ms=0, end_ms=1000, text="雨")
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('source','動画','','','2026-01-01','2026-01-01')"
        )
        for material_id, secondary in (
            ("single", ()),
            ("dual", (cue,)),
            ("damaged", (cue,)),
            ("text_payload", (cue,)),
            ("text_duration", (cue,)),
            ("blob_digest", (cue,)),
        ):
            payload, digest = storage.encode(
                storage.TimedTextBundle(
                    contract="timed-text-v1", primary_cues=(cue,), secondary_cues=secondary
                )
            )
            stored_payload = {
                "damaged": b"broken",
                "text_payload": "not a blob",
            }.get(material_id, payload)
            stored_duration = "not an integer" if material_id == "text_duration" else 1000
            stored_digest = digest.encode() if material_id == "blob_digest" else digest
            connection.execute(
                "INSERT INTO materials (id,source_id,material_type,title,source_sha256,version_id,"
                "product_sha256,contract_version,created_at,metadata_revision) "
                "VALUES (?,'source','video','動画',?,?,?,'timed-text-v1','2026-01-01',0)",
                (material_id, material_id, material_id, stored_digest),
            )
            connection.execute(
                "INSERT INTO timed_text_materials "
                "(material_id,raw_bundle,compiled_bundle,warnings,duration_ms)"
                " VALUES (?, ?, ?, '[]', ?)",
                (material_id, b"raw", stored_payload, stored_duration),
            )
    before = _rows(database)
    command.upgrade(config, VIDEO_CATALOG)
    after = _rows(database)
    assert [row[-1] for row in after["timed_text_materials"]] == [1, 2, None, None, None, None]
    assert [row[:-1] for row in after["timed_text_materials"]] == before["timed_text_materials"]
    command.downgrade(config, BINDING_REVISIONS)
    assert _rows(database) == before


def test_remove_analysis_model_migration_preserves_settings_and_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "analysis-model-upgrade.db"
    config = _config(database, monkeypatch)
    command.upgrade(config, ANKI_SETTINGS)
    _seed_history(database)
    command.upgrade(config, VIDEO_CATALOG)
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute(
            "INSERT INTO providers (id,name,base_url,protocol,enabled,discovered_models,"
            "discovery_status,revision,created_at,updated_at) "
            "VALUES ('provider','Local','https://example.invalid/v1','chat_completions',1,"
            "'[]','idle',1,'2020-01-01','2020-01-01')"
        )
        connection.executemany(
            "INSERT INTO provider_models (id,provider_id,model_id,enabled,revision,"
            "text_status,stream_status) VALUES (?,'provider',?,1,1,'unverified','unverified')",
            [("analysis-model", "legacy"), ("chat-model", "chat"), ("extract-model", "extract")],
        )
        connection.execute(
            "INSERT INTO settings_defaults (id,analysis_model_id,chat_model_id,"
            "extraction_model_id,style_id,permission_mode) "
            "VALUES (1,'analysis-model','chat-model','extract-model','style','full_access')"
        )
        connection.execute(
            "INSERT INTO runs (id,provider_id,provider_name,provider_revision,provider_model_id,"
            "model_revision,model_id,protocol,stream,status,output_text,prompt_version,prompt_text,"
            "base_url,created_at,purpose) VALUES ('run','provider','Local',1,'analysis-model',1,"
            "'legacy','chat_completions',0,'succeeded','不変の講解𠮷','v1','prompt',"
            "'https://example.invalid/v1','2020-01-01','analysis')"
        )
        connection.execute("UPDATE analysis_revisions SET run_id='run' WHERE id='child'")
    before, schema = _rows(database), _schema(database)
    preserved_defaults = [(1, "chat-model", "extract-model", "style", "full_access")]

    command.upgrade(config, HEAD)
    assert _rows(database) == {
        **before,
        "alembic_version": [(HEAD,)],
        "settings_defaults": preserved_defaults,
    }
    assert [row for row in _schema(database) if row[1] != "settings_defaults"] == [
        row for row in schema if row[1] != "settings_defaults"
    ]

    command.downgrade(config, VIDEO_CATALOG)
    assert _rows(database) == {
        **before,
        "settings_defaults": [(*preserved_defaults[0], None)],
    }
    with sqlite3.connect(database) as connection:
        columns = connection.execute("PRAGMA table_info(settings_defaults)").fetchall()
        assert [column[1:5] for column in columns if column[1] == "analysis_model_id"] == [
            ("analysis_model_id", "VARCHAR(26)", 0, None)
        ]
