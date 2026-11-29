import hashlib
import json
import sqlite3
import zlib
from collections.abc import Sequence
from pathlib import Path
from typing import Any

from app.ids import new_ulid

ASSET_TABLES = (
    "epub_materials",
    "reading_positions",
    "chapter_reading_positions",
    "material_usage",
    "material_covers",
    "material_custom_covers",
    "material_readings_current",
    "material_readings_generations",
)

VIDEO_ASSET_TABLES = (
    "timed_text_materials",
    "media_file_bindings",
    "media_playback_positions",
    "material_usage",
)


def seed_assets(database: Path, material_id: str) -> None:
    """Give each imported book its own complete mutable and immutable assets."""
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        for table, columns, values in (
            ("reading_positions", "revision,payload,updated_at", "7,'{}','2020-01-01'"),
            (
                "chapter_reading_positions",
                "chapter_id,revision,payload,updated_at",
                "'chapter',7,'{}','2020-01-01'",
            ),
            ("material_usage", "status,revision,updated_at", "'completed',3,'2020-01-01'"),
            (
                "material_covers",
                "media_type,data,rule_version,diagnostic_reason",
                "'image/png',X'1234',2,'retained'",
            ),
            ("material_custom_covers", "media_type,data", "'image/png',X'5678'"),
        ):
            connection.execute(
                f"INSERT OR REPLACE INTO {table} (material_id,{columns}) VALUES (?,{values})",
                (material_id,),
            )
        connection.execute(
            "UPDATE epub_materials SET warnings=? WHERE material_id=?",
            ('["historical warning"]', material_id),
        )
        connection.execute(
            "INSERT INTO material_readings_generations "
            "(id,material_id,version_id,asset_sha256,configuration,token_count,payload,created_at) "
            "SELECT ?,material_id,version_id,?,configuration,token_count,payload,created_at "
            "FROM material_readings_generations WHERE material_id=? LIMIT 1",
            (new_ulid(), hashlib.sha256(b"historical generation").hexdigest(), material_id),
        )


def seed_video_material(database: Path, source_id: str, media_path: Path) -> str:
    """Synthetic V0-A storage fixture, independent of the future subtitle importer."""
    material_id = new_ulid()
    original = "00:00:00.100 --> 00:00:00.800\n雨だ\n".encode()
    product = json.dumps(
        {
            "contract": "timed-text-v1",
            "primary_cues": [{"cue_id": "cue-1", "start_ms": 100, "end_ms": 800, "text": "雨だ"}],
            "secondary_cues": [
                {"cue_id": "cue-1", "start_ms": 100, "end_ms": 900, "text": "It's raining"}
            ],
        },
        ensure_ascii=False,
    ).encode()
    with sqlite3.connect(database) as connection:
        connection.execute("PRAGMA foreign_keys=ON")
        connection.execute(
            "INSERT INTO materials (id,source_id,material_type,title,source_sha256,version_id,"
            "product_sha256,contract_version,created_at) "
            "VALUES (?,?,'video','合成字幕',?,?,?,'timed-text-v1','2026-01-01')",
            (
                material_id,
                source_id,
                hashlib.sha256(original).hexdigest(),
                new_ulid(),
                hashlib.sha256(product).hexdigest(),
            ),
        )
        connection.execute(
            "INSERT INTO timed_text_materials "
            "(material_id,raw_bundle,compiled_bundle,warnings,duration_ms) "
            "VALUES (?,?,?,'[]',900)",
            (material_id, original, zlib.compress(product)),
        )
        connection.execute(
            "INSERT INTO media_file_bindings (material_id,media_path,media_fingerprint,probe_json,"
            "preferred_audio_stream,sync_offset_ms,binding_revision,updated_at) "
            "VALUES (?,?,?,'{}',NULL,0,1,'2026-01-01')",
            (material_id, str(media_path), hashlib.sha256(b"external media").hexdigest()),
        )
        connection.execute(
            "INSERT INTO media_playback_positions (material_id,position_ms,playback_rate,"
            "display_prefs_json,revision,updated_at) VALUES (?,100,1.0,'{}',1,'2026-01-01')",
            (material_id,),
        )
        connection.execute(
            "INSERT INTO material_usage (material_id,status,revision,updated_at) "
            "VALUES (?,'in_progress',1,'2026-01-01')",
            (material_id,),
        )
    return material_id


def asset_snapshot(
    database: Path, material_id: str, tables: Sequence[str] = ASSET_TABLES
) -> dict[str, list[tuple[Any, ...]]]:
    with sqlite3.connect(database) as connection:
        return {
            table: connection.execute(
                f"SELECT * FROM {table} WHERE material_id=? ORDER BY rowid", (material_id,)
            ).fetchall()
            for table in tables
        }


def material_snapshot(database: Path, material_id: str) -> tuple[Any, ...]:
    with sqlite3.connect(database) as connection:
        row = connection.execute("SELECT * FROM materials WHERE id=?", (material_id,)).fetchone()
        assert row is not None
        return row
