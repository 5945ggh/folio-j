"""Real offline backup CLI preserves learning identities and rejects unsafe inputs."""

import base64
import hashlib
import json
import os
import shutil
import sqlite3
import subprocess
import sys
import zlib
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from alembic.config import Config
from support_api import accept, api_client, chat_client, seed_chat
from support_dictionary_store import archive, chunks, record, seed_legacy
from support_epub import publication
from support_material_assets import seed_video_material
from support_paths import symlink_or_skip

from alembic import command
from app import backup as backup_module
from app import platform_io
from app.backup import (
    BackupError,
    _publish,  # pyright: ignore[reportPrivateUsage]
    _relative,  # pyright: ignore[reportPrivateUsage]
    create_backup,
    restore_backup,
)
from app.epub_storage import encode
from app.media_cache import media_cache_directory
from app.services.dictionary_store import DictionaryStore
from app.services.epub import compile_epub_bytes
from app.services.playback_decision import PlaybackDecision
from app.services.playback_runtime import VideoPlaybackRuntime
from app.services.settings import read_credential

ROOT = Path(__file__).resolve().parents[2]
Cli = Callable[..., subprocess.CompletedProcess[str]]


@pytest.fixture
def backup_cli(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Cli:
    """Carry the suite's network ban into subprocesses, which do not inherit mocks."""
    guard = tmp_path / "offline-python"
    guard.mkdir()
    marker = tmp_path / "network-attempt"
    (guard / "sitecustomize.py").write_text(
        "from pathlib import Path\n"
        "from support_network import install_network_guard\n"
        "def record_network_attempt():\n"
        f"    Path({str(marker)!r}).write_text('forbidden', encoding='utf-8')\n"
        "install_network_guard(on_denied=record_network_attempt)\n"
        "import os\n"
        "if installation := os.environ.get('FOLIO_TEST_INSTALLATION'):\n"
        "    import app.config\n"
        "    import app.resources\n"
        "    app.config.REPO_ROOT = Path(installation)\n"
        "    app.resources.RESOURCE_ROOT = Path(installation)\n",
        encoding="utf-8",
    )
    monkeypatch.setenv(
        "PYTHONPATH",
        os.pathsep.join((str(guard), str(ROOT / "backend/src"), str(ROOT / "backend/tests"))),
    )

    def run(*arguments: str | Path) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, "-m", "app.backup", *(str(item) for item in arguments)],
            cwd=ROOT,
            env={**os.environ, "PYTHONIOENCODING": "utf-8"},
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        assert not marker.exists(), "backup/restore attempted real network access"
        return result

    return run


@pytest.fixture
def database(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    path = tmp_path / "original" / "custom-name.sqlite3"
    path.parent.mkdir()
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(path))
    config = Config()
    config.set_main_option("script_location", str(ROOT / "backend/alembic"))
    command.upgrade(config, "head")
    return path


@pytest.mark.asyncio
@pytest.mark.parametrize("link_shape", ["publication_pair", "outside_library", "third_link"])
async def test_backup_only_normalizes_old_dictionary_publication_links(
    tmp_path: Path, database: Path, link_shape: str
) -> None:
    store = DictionaryStore(database.with_name(database.name + ".dictionary.sqlite3"))
    installed = await store.import_library_stream(chunks(archive([record("雨")])))
    index_name = f"{installed.dictionary_id}.sqlite3"
    index = store.library_path / index_name
    alias_name = ".dictionary-index-abandoned.sqlite3"
    alias = (tmp_path if link_shape == "outside_library" else store.library_path) / alias_name
    alias.hardlink_to(index)
    if link_shape == "third_link":
        (tmp_path / "extra.sqlite3").hardlink_to(index)
    package = tmp_path / "backup"
    if link_shape != "publication_pair":
        with pytest.raises(BackupError, match="硬链接"):
            create_backup(package, database)
        assert not package.exists()
        return

    create_backup(package, database)
    assert alias.exists() and index.stat().st_nlink == 2
    package_library = package / "dictionary.sqlite3.library"
    assert not (package_library / alias_name).exists()
    assert (package_library / index_name).stat().st_nlink == 1
    restored = restore_backup(package, tmp_path / "restored")
    restored_store = DictionaryStore(restored.with_name(restored.name + ".dictionary.sqlite3"))
    assert [entry.term for entry in await restored_store.find_terms(["雨"])] == ["雨"]

    # The normalization applies only while reading the installed library.
    (package_library / alias_name).hardlink_to(package_library / index_name)
    with pytest.raises(BackupError, match="硬链接"):
        restore_backup(package, tmp_path / "untrusted-restore")


@pytest.mark.asyncio
async def test_imported_bilingual_video_survives_offline_restore(
    tmp_path: Path, database: Path, backup_cli: Cli, monkeypatch: pytest.MonkeyPatch
) -> None:
    def subtitle(line: str) -> dict[str, str]:
        raw = f"1\n00:00:00,000 --> 00:00:01,000\n{line}".encode()
        return {"filename": "episode.srt", "data_base64": base64.b64encode(raw).decode()}

    movie = tmp_path / "episode.mp4"
    movie.write_bytes(b"video outside the backup")
    with monkeypatch.context() as tools:
        tools.setenv("PATH", str(tmp_path / "empty-path"))
        async with api_client(database) as client:
            source = (await client.post("/api/sources", json={"title": "字幕备份"})).json()["id"]
            imported = await client.post(
                f"/api/sources/{source}/videos",
                headers={"host": "127.0.0.1"},
                json={
                    "title": "第一話",
                    "primary": subtitle("雨だ"),
                    "secondary": subtitle("下雨了"),
                    "media_path": str(movie),
                },
            )
            assert imported.status_code == 200, imported.text
            material_id = imported.json()["material_id"]
            url = f"/api/materials/{material_id}/details"
            details = (await client.get(url)).json()
            assert (details["primary_cue_count"], details["secondary_cue_count"]) == (1, 1)
    before = _rows(database)
    assert len(before["material_readings_generations"]) == 1
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    movie.unlink()
    restored = tmp_path / "restored"
    _success(backup_cli("restore", backup, restored))
    assert _rows(restored / "app.db") == before
    async with api_client(restored / "app.db") as client:
        assert (await client.get(url)).json() == details
        response = await client.post(
            f"/api/materials/{material_id}/readings/prepare",
            json={"version_id": details["version_id"]},
        )
        assert response.status_code == 200, response.text


def _rows(path: Path) -> dict[str, list[tuple[Any, ...]]]:
    with sqlite3.connect(path) as connection:
        assert connection.execute("PRAGMA integrity_check").fetchone() == ("ok",)
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        return {
            name: connection.execute(f'SELECT * FROM "{name}" ORDER BY rowid').fetchall()
            for (name,) in connection.execute("SELECT name FROM sqlite_master WHERE type='table'")
        }


def _success(result: subprocess.CompletedProcess[str]) -> None:
    assert result.returncode == 0, result.stdout + result.stderr


def _failure(result: subprocess.CompletedProcess[str]) -> None:
    assert result.returncode != 0, result.stdout + result.stderr
    assert result.stderr.strip()
    assert "Traceback" not in result.stderr


@pytest.mark.asyncio
async def test_cli_roundtrip_preserves_epub_bookmark_dictionary_credentials_and_pending_job(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    # Reuse the synthetic dictionary factory and the actual managed EPUB compiler.
    legacy = DictionaryStore(database.with_name(database.name + ".dictionary.sqlite3"))
    seed_legacy(legacy, archive([record("雨")], title="既有合成词典"))
    async with chat_client(database) as (client, _):
        seed = await seed_chat(client)
        uploaded = await client.post(
            f"/api/sources/{seed['source']['id']}/materials",
            content=publication(tmp_path),
            headers={"content-type": "application/epub+zip"},
        )
        assert uploaded.status_code == 200, uploaded.text
        material = uploaded.json()["material"]
        url = f"/api/materials/{material['id']}"
        chapter = (await client.get(url + "/chapters/" + material["chapters"][0]["id"])).json()
        part = chapter["parts"][0]
        bookmark = await client.post(
            url + "/bookmarks",
            json={
                "request_id": str(uuid4()),
                "position": {
                    "version_id": material["version_id"],
                    "chapter_id": chapter["id"],
                    "part_index": 0,
                    "resource_id": part["resource_id"],
                    "kind": "text",
                    "offset": part["start"],
                },
            },
        )
        assert bookmark.status_code == 200, bookmark.text
        installed = await client.post(
            "/api/dictionary/library/import", content=archive([record("猫")], title="新增合成词典")
        )
        assert installed.status_code == 200, installed.text
        selected = await client.put(
            "/api/dictionary/library/selection",
            json={"dictionary_id": installed.json()["dictionary_id"]},
        )
        assert selected.status_code == 200, selected.text
        anki = await client.put(
            "/api/settings/anki/connection",
            json={"url": "http://127.0.0.1:8765", "api_key": "fictional-anki-secret"},
        )
        assert anki.status_code == 200, anki.text
        preset = await client.post(
            "/api/settings/anki/configurations", json={"name": "离线制卡", "fields": []}
        )
        assert preset.status_code == 201, preset.text
        media_tools_url = "/api/settings/media-tools"
        missing_tool = tmp_path / "missing-ffmpeg.exe"
        media_settings = await client.put(
            media_tools_url,
            headers={"host": "127.0.0.1"},
            json={"ffmpeg_path": str(missing_tool), "ffprobe_path": None, "revision": 0},
        )
        assert media_settings.status_code == 200, media_settings.text
        job = await accept(client, seed)
    media = tmp_path / "missing-original.mp4"
    video_id = seed_video_material(database, seed["source"]["id"], media)
    before = _rows(database)
    assert before["runs"] == []
    assert before["material_bookmarks"]
    assert before["timed_text_materials"][0][0] == video_id
    assert not media.exists()
    with sqlite3.connect(database) as connection:
        credential_ref = connection.execute("SELECT credential_ref FROM providers").fetchone()
        anki_ref = connection.execute(
            "SELECT credential_ref FROM anki_connection_settings"
        ).fetchone()
    assert credential_ref is not None
    assert anki_ref is not None and anki_ref != credential_ref
    assert read_credential(database, credential_ref[0]) == "fictional-chat-secret"

    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    manifest = json.loads((backup / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["format_version"] == 1
    assert manifest["components"] == {
        "credentials": True,
        "dictionary_index": True,
        "dictionary_library": True,
    }
    assert "app.db" in manifest["files"]
    assert media.name not in (backup / "manifest.json").read_text(encoding="utf-8")
    assert missing_tool.name not in (backup / "manifest.json").read_text(encoding="utf-8")
    for name, expected in manifest["files"].items():
        raw = (backup / name).read_bytes()
        assert len(raw) == expected["size"]
        assert hashlib.sha256(raw).hexdigest() == expected["sha256"]
    assert "fictional-chat-secret" not in (backup / "manifest.json").read_text(encoding="utf-8")
    assert _rows(database) == before

    restored_directory = tmp_path / "restored"
    result = backup_cli("restore", backup, restored_directory)
    _success(result)
    restored = restored_directory / "app.db"
    assert str(restored) in result.stdout
    assert _rows(restored) == before  # Includes queued job: CLI never starts recovery or models.
    assert read_credential(restored, credential_ref[0]) == "fictional-chat-secret"
    assert read_credential(restored, anki_ref[0]) == "fictional-anki-secret"
    async with chat_client(restored) as (client, _):
        assert (await client.get("/api/settings/anki/configurations")).json() == [preset.json()]
        settings = await client.get(media_tools_url, headers={"host": "127.0.0.1"})
        assert settings.json() == media_settings.json()
        assert (await client.get(url)).json() == material
        assert (await client.get(url + "/chapters/" + chapter["id"])).json() == chapter
        item = await client.get(url + "/bookmarks/" + bookmark.json()["id"])
        assert item.json() == bookmark.json()
        assert (await client.get("/api/dictionary/library")).json() == selected.json()
        lookup = await client.post("/api/dictionary/lookup", json={"text": "猫"})
        assert lookup.json()["matches"]
        assert (await client.get(f"/api/jobs/{job['id']}")).status_code == 200
    assert _rows(restored)["runs"] == []


@pytest.mark.parametrize("revision", ["0005_anki_settings", "0006_multimodal_materials"])
def test_cli_restores_old_package_with_epub_before_migrating(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backup_cli: Cli, revision: str
) -> None:
    database = tmp_path / "legacy.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    config = Config()
    config.set_main_option("script_location", str(ROOT / "backend/alembic"))
    command.upgrade(config, "0005_anki_settings")
    raw = publication(tmp_path)
    book = compile_epub_bytes(raw)
    compiled = encode(book)
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('legacy-source','旧书来源','','','2026-01-01','2026-01-01')"
        )
        connection.execute(
            "INSERT INTO materials (id,source_id,title,source_sha256,version_id,product_sha256,"
            "contract_version,original_bytes,warnings,compiled_bundle,created_at) "
            "VALUES ('legacy-book','legacy-source','旧书',?,'legacy-version',"
            "?,?,?,?,?,'2026-01-01')",
            (
                hashlib.sha256(raw).hexdigest(),
                book.product_sha256,
                book.contract,
                raw,
                json.dumps(book.warnings),
                compiled,
            ),
        )
    command.upgrade(config, revision)
    before = _rows(database)
    backup = tmp_path / "legacy-backup"
    restored = tmp_path / "legacy-restored"
    _success(backup_cli("create", backup))
    _success(backup_cli("restore", backup, restored))
    restored_database = restored / "app.db"
    assert before["alembic_version"] == [(revision,)]
    assert _rows(restored_database) == before

    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(restored_database))
    command.upgrade(config, "head")
    after = _rows(restored_database)
    assert after["epub_materials"] == [("legacy-book", raw, compiled, json.dumps(book.warnings))]
    assert after["alembic_version"] == [("0009_video_catalog_subtitles",)]
    assert after["media_tool_settings"] == []
    assert _rows(database) == before


@pytest.mark.parametrize(
    "damage",
    (
        "missing_bundle",
        "source_digest",
        "truncated_source_envelope",
        "product_digest",
        "manifest_revision",
        "contract",
        "payload_contract",
        "trailing_stream",
        "cue_shape",
        "duplicate_cue",
        "text_nfc",
        "duration",
    ),
)
def test_restore_validates_timed_text_beyond_database_file_digest(
    tmp_path: Path, database: Path, damage: str
) -> None:
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('video-source','合成来源','','','2026-01-01','2026-01-01')"
        )
    seed_video_material(database, "video-source", tmp_path / "unavailable.mp4")
    backup = create_backup(tmp_path / "backup", database)
    manifest_path = backup / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    payload_file = backup / "app.db"
    with closing(sqlite3.connect(payload_file)) as connection, connection:
        if damage == "missing_bundle":
            connection.execute("DELETE FROM timed_text_materials")
        elif damage == "source_digest":
            connection.execute("UPDATE timed_text_materials SET raw_bundle=X'0001'")
        elif damage == "truncated_source_envelope":
            from app.timed_text_storage import RawSubtitle, encode_raw

            damaged = encode_raw(RawSubtitle("srt", b"original"))[:-1]
            connection.execute("UPDATE timed_text_materials SET raw_bundle=?", (damaged,))
            connection.execute(
                "UPDATE materials SET source_sha256=?", (hashlib.sha256(damaged).hexdigest(),)
            )
        elif damage == "product_digest":
            connection.execute("UPDATE materials SET product_sha256=?", ("0" * 64,))
        elif damage == "manifest_revision":
            manifest["database"]["revision"] = "0005_anki_settings"
        elif damage == "contract":
            connection.execute("UPDATE materials SET contract_version='timed-text-v99'")
        elif damage == "duration":
            connection.execute("UPDATE timed_text_materials SET duration_ms=899")
        elif damage == "trailing_stream":
            (compiled,) = connection.execute(
                "SELECT compiled_bundle FROM timed_text_materials"
            ).fetchone()
            connection.execute(
                "UPDATE timed_text_materials SET compiled_bundle=?",
                (compiled + zlib.compress(b"{}"),),
            )
        else:
            (compiled,) = connection.execute(
                "SELECT compiled_bundle FROM timed_text_materials"
            ).fetchone()
            contents = json.loads(zlib.decompress(compiled))
            if damage == "payload_contract":
                contents["contract"] = "timed-text-v99"
            elif damage == "cue_shape":
                del contents["primary_cues"][0]["start_ms"]
            elif damage == "duplicate_cue":
                contents["primary_cues"].append(contents["primary_cues"][0].copy())
            elif damage == "text_nfc":
                contents["primary_cues"][0]["text"] = "か\u3099"
            product = json.dumps(contents, ensure_ascii=False).encode()
            connection.execute(
                "UPDATE timed_text_materials SET compiled_bundle=?", (zlib.compress(product),)
            )
            connection.execute(
                "UPDATE materials SET product_sha256=?", (hashlib.sha256(product).hexdigest(),)
            )
    payload = payload_file.read_bytes()
    manifest["files"]["app.db"] = {
        "size": len(payload),
        "sha256": hashlib.sha256(payload).hexdigest(),
    }
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")

    target = tmp_path / "invalid"
    expected = "版本与备份清单" if damage == "manifest_revision" else "字幕"
    with pytest.raises(BackupError, match=expected):
        restore_backup(backup, target)
    assert not target.exists()


def test_cli_accepts_0004_backup_and_rejects_missing_anki_credential(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    config = Config()
    config.set_main_option("script_location", str(ROOT / "backend/alembic"))
    command.downgrade(config, "0004_translation_reader_removal")
    old_backup = tmp_path / "older-backup"
    _success(backup_cli("create", old_backup))
    restored = tmp_path / "restored-older"
    _success(backup_cli("restore", old_backup, restored))
    assert _rows(database) == _rows(restored / "app.db")

    command.upgrade(config, "head")
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO anki_connection_settings VALUES (1, ?, 'missing-test-reference', 1)",
            ("http://127.0.0.1:8765",),
        )
    failed = tmp_path / "missing-credential"
    result = backup_cli("create", failed)
    _failure(result)
    assert "找不到数据库所需的 API 密钥文件" in result.stderr
    assert not failed.exists()


def test_cli_database_only_backup_has_optional_components_absent(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    manifest = json.loads((backup / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["components"] == dict.fromkeys(
        ("credentials", "dictionary_index", "dictionary_library"), False
    )
    restored = tmp_path / "restored"
    _success(backup_cli("restore", backup, restored))
    assert _rows(restored / "app.db") == _rows(database)


@pytest.mark.parametrize("different_case", [False, True])
def test_cli_rejects_playback_cache_as_backup_destination(
    database: Path, backup_cli: Cli, different_case: bool
) -> None:
    directory = media_cache_directory(database)
    if different_case:
        directory = directory.with_name(directory.name.upper())
    result = backup_cli("create", directory)
    _failure(result)
    assert "重叠" in result.stderr
    assert not directory.exists()

    directory.mkdir()
    nested = directory / "backup"
    result = backup_cli("create", nested)
    _failure(result)
    assert "重叠" in result.stderr
    assert not nested.exists()


def test_cli_accepts_cache_basename_in_another_directory(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    target = tmp_path / media_cache_directory(database).name.upper()
    _success(backup_cli("create", target))
    assert (target / "manifest.json").is_file()


@pytest.mark.asyncio
async def test_existing_backup_at_cache_path_remains_restorable(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    occupied = media_cache_directory(database)
    # Simulate a valid package already present at the cache path before this check existed.
    backup.rename(occupied)
    runtime = VideoPlaybackRuntime(database)
    await runtime.start()
    decision = PlaybackDecision(
        mode="proxy",
        profile="transcode_h264_aac",
        video_stream_index=0,
        selected_audio_stream=None,
        audio_streams=[],
    )
    try:
        result = await runtime.prepare(
            "0" * 26, tmp_path / "video.mkv", "fingerprint", decision, "unused", None
        )
        assert (result.status, result.reason) == ("failed", "cache_failed")
    finally:
        await runtime.close()
    restored = tmp_path / "restored"
    _success(backup_cli("restore", occupied, restored))
    assert _rows(restored / "app.db") == _rows(database)


@pytest.mark.parametrize("damage", ["manifest_missing", "database_missing", "corrupt", "version"])
def test_cli_rejects_incomplete_corrupt_or_unsupported_backup_without_publishing_target(
    tmp_path: Path, database: Path, backup_cli: Cli, damage: str
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    manifest_path = backup / "manifest.json"
    if damage == "manifest_missing":
        manifest_path.unlink()
    elif damage == "database_missing":
        (backup / "app.db").unlink()
    elif damage == "corrupt":
        (backup / "app.db").write_bytes(b"damaged database")
    else:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
        manifest["format_version"] = 999
        manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    target = tmp_path / "restored"
    _failure(backup_cli("restore", backup, target))
    assert not target.exists()
    assert _rows(database)["runs"] == []


@pytest.mark.parametrize("operation", ["create", "restore"])
@pytest.mark.parametrize("populated", [False, True])
def test_cli_refuses_existing_target_including_empty_directory(
    tmp_path: Path, database: Path, backup_cli: Cli, operation: str, populated: bool
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    target = tmp_path / "existing"
    target.mkdir()
    if populated:
        (target / "app.db").write_bytes(b"never overwrite")
    before = {entry.name: entry.read_bytes() for entry in target.iterdir()}
    args = ("create", target) if operation == "create" else ("restore", backup, target)
    _failure(backup_cli(*args))
    assert {entry.name: entry.read_bytes() for entry in target.iterdir()} == before


@pytest.mark.asyncio
async def test_cli_refuses_backup_while_application_holds_worker_lock(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    target = tmp_path / "backup"
    async with chat_client(database):
        result = backup_cli("create", target)
        _failure(result)
        assert not target.exists()
    _success(backup_cli("create", target))


@pytest.mark.parametrize("inherited_encoding", ["utf-8", "cp1252"])
def test_cli_missing_source_does_not_silently_create_database(
    tmp_path: Path, backup_cli: Cli, monkeypatch: pytest.MonkeyPatch, inherited_encoding: str
) -> None:
    missing = tmp_path / "missing.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(missing))
    target = tmp_path / "backup"
    monkeypatch.setenv("PYTHONIOENCODING", inherited_encoding)
    result = backup_cli("create", target)
    _failure(result)
    assert "找不到数据库文件，或该路径指向不受支持的文件" in result.stderr
    assert not missing.exists()
    assert not target.exists()


@pytest.mark.asyncio
async def test_cli_accepts_deleted_material_tombstone(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    async with chat_client(database) as (client, _):
        source = (await client.post("/api/sources", json={"title": "保留出处"})).json()
        uploaded = await client.post(
            f"/api/sources/{source['id']}/materials",
            content=publication(tmp_path),
            headers={"content-type": "application/epub+zip"},
        )
        assert uploaded.status_code == 200, uploaded.text
        material_id = uploaded.json()["material"]["id"]
        assert (await client.delete(f"/api/materials/{material_id}")).status_code == 204
    before = _rows(database)
    backup = tmp_path / "backup"
    restored = tmp_path / "restored"
    _success(backup_cli("create", backup))
    _success(backup_cli("restore", backup, restored))
    assert _rows(restored / "app.db") == before


def test_cli_captures_committed_wal_data_without_changing_original(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    with sqlite3.connect(database) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('wal-source','WAL 中的资料','说明','备注','2026-01-01','2026-01-01')"
        )
        writer.commit()
        assert Path(str(database) + "-wal").stat().st_size > 0
        before = _rows(database)
        backup = tmp_path / "backup"
        restored = tmp_path / "restored"
        _success(backup_cli("create", backup))
        _success(backup_cli("restore", backup, restored))
        assert _rows(database) == before
        assert _rows(restored / "app.db") == before


@pytest.mark.parametrize("damage", ["invalid_sqlite", "schema_revision", "path_escape", "symlink"])
def test_cli_validates_content_beyond_checksums_and_rejects_links(
    tmp_path: Path, database: Path, backup_cli: Cli, damage: str
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    manifest_path = backup / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    payload = backup / "app.db"
    if damage == "invalid_sqlite":
        payload.write_bytes(b"matching digest does not make this a database")
    elif damage == "schema_revision":
        with sqlite3.connect(payload) as connection:
            connection.execute("UPDATE alembic_version SET version_num='future_schema'")
    elif damage == "path_escape":
        manifest["files"]["../outside.db"] = manifest["files"]["app.db"]
    else:
        outside = tmp_path / "outside.db"
        outside.write_bytes(payload.read_bytes())
        payload.unlink()
        symlink_or_skip(payload, outside)
    raw = payload.read_bytes()
    manifest["files"]["app.db"] = {"size": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    target = tmp_path / "restored"
    _failure(backup_cli("restore", backup, target))
    assert not target.exists()
    assert _rows(database)["runs"] == []


@pytest.mark.asyncio
async def test_cli_rejects_missing_referenced_credential_without_publishing_backup(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    async with chat_client(database) as (client, _):
        await seed_chat(client)
    secrets = database.with_name(database.name + ".secrets")
    for credential in secrets.iterdir():
        credential.unlink()
    target = tmp_path / "backup"
    _failure(backup_cli("create", target))
    assert not target.exists()
    assert list(secrets.iterdir()) == []


@pytest.mark.asyncio
async def test_cli_preserves_dictionary_catalog_changes_still_in_wal(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    store = DictionaryStore(database.with_name(database.name + ".dictionary.sqlite3"))
    installed = await store.import_library_stream(chunks(archive([record("猫")])))
    with sqlite3.connect(store.catalog_path) as writer:
        writer.execute("PRAGMA journal_mode=WAL")
        writer.execute("PRAGMA wal_autocheckpoint=0")
        writer.execute("UPDATE dictionaries SET title='WAL 中的词典'")
        writer.commit()
        assert os.stat(str(store.catalog_path) + "-wal").st_size > 0
        before = _rows(store.catalog_path)
        backup, restored = tmp_path / "backup", tmp_path / "restored"
        _success(backup_cli("create", backup))
        _success(backup_cli("restore", backup, restored))
        restored_store = DictionaryStore(restored / "app.db.dictionary.sqlite3")
        assert _rows(restored_store.catalog_path) == before
        library = await restored_store.library()
        assert library.active_dictionary_id == installed.dictionary_id
        assert library.dictionaries[0].title == "WAL 中的词典"


@pytest.mark.parametrize(
    "field",
    ["format_version", "database", "revision", "epub_contract", "epub_storage_version"],
)
def test_cli_requires_explicit_manifest_versions(
    tmp_path: Path, database: Path, backup_cli: Cli, field: str
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    manifest_path = backup / "manifest.json"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if field in ("format_version", "database"):
        del manifest[field]
    else:
        del manifest["database"][field]
    manifest_path.write_text(json.dumps(manifest), encoding="utf-8")
    target = tmp_path / "restored"
    _failure(backup_cli("restore", backup, target))
    assert not target.exists()


def test_cli_rejects_undeclared_files_and_keeps_destination_unpublished(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    backup = tmp_path / "backup"
    _success(backup_cli("create", backup))
    (backup / "undeclared.txt").write_text("do not restore", encoding="utf-8")
    target = tmp_path / "restored"
    _failure(backup_cli("restore", backup, target))
    assert not target.exists()


def test_cli_preserves_declared_empty_credential_subdirectories(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    empty = database.with_name(database.name + ".secrets") / "empty" / "nested"
    empty.mkdir(parents=True)
    backup, restored = tmp_path / "backup", tmp_path / "restored"
    _success(backup_cli("create", backup))
    _success(backup_cli("restore", backup, restored))
    assert (restored / "app.db.secrets/empty/nested").is_dir()
    assert list((restored / "app.db.secrets/empty/nested").iterdir()) == []


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True], ids=["library-index", "legacy-index"])
async def test_cli_preserves_readable_dictionary_after_interrupted_delete_before_catalog_commit(
    tmp_path: Path, database: Path, backup_cli: Cli, legacy: bool
) -> None:
    store = DictionaryStore(database.with_name(database.name + ".dictionary.sqlite3"))
    if legacy:
        status = seed_legacy(store, archive([record("雨")], title="保留的旧词典"))
        # A real second installation bootstraps the catalog while keeping legacy active.
        await store.import_library_stream(chunks(archive([record("猫")], title="另一部词典")))
        identity, source, term = status.dictionary_id, store.path, "雨"
    else:
        installed = await store.import_library_stream(chunks(archive([record("猫")])))
        identity = installed.dictionary_id
        source, term = store.library_path / f"{identity}.sqlite3", "猫"
    expected_library = await store.library()
    assert expected_library.active_dictionary_id == identity
    before_database, before_catalog = _rows(database), _rows(store.catalog_path)
    # A killed deletion leaves the filesystem rename, while SQLite rolls back its catalog txn.
    retained = source.with_name(source.name + ".deleting-" + uuid4().hex)
    source.rename(retained)
    assert identity is not None
    await DictionaryStore(store.path).select(identity)
    assert retained.is_file()
    assert (await store.status()).ready
    async with store.snapshot() as snapshot:
        assert [item.term for item in await snapshot.find_terms([term])] == [term]

    backup, restored = tmp_path / "backup", tmp_path / "restored"
    _success(backup_cli("create", backup))
    assert not list(backup.rglob("*.deleting-*"))
    _success(backup_cli("restore", backup, restored))
    restored_store = DictionaryStore(restored / "app.db.dictionary.sqlite3")
    assert await restored_store.library() == expected_library
    assert (await restored_store.status()).ready
    async with restored_store.snapshot() as snapshot:
        assert [item.term for item in await snapshot.find_terms([term])] == [term]
    assert _rows(restored / "app.db") == before_database
    assert _rows(database) == before_database
    assert _rows(store.catalog_path) == before_catalog
    assert not source.exists() and retained.is_file()


@pytest.mark.asyncio
@pytest.mark.parametrize("legacy", [False, True], ids=["library-index", "legacy-index"])
async def test_cli_does_not_revive_committed_dictionary_deletion_with_retained_cleanup_files(
    tmp_path: Path, database: Path, backup_cli: Cli, monkeypatch: pytest.MonkeyPatch, legacy: bool
) -> None:
    store = DictionaryStore(database.with_name(database.name + ".dictionary.sqlite3"))
    if legacy:
        identity = seed_legacy(store, archive([record("雨")])).dictionary_id
        source = store.path
    else:
        installed = await store.import_library_stream(chunks(archive([record("猫")])))
        identity = installed.dictionary_id
        source = store.library_path / f"{identity}.sqlite3"
    assert identity is not None
    unlink = Path.unlink

    def retain_cleanup_file(path: Path, missing_ok: bool = False) -> None:
        if ".deleting-" in path.name:
            raise OSError("synthetic cleanup failure after catalog commit")
        unlink(path, missing_ok=missing_ok)

    with monkeypatch.context() as patch:
        patch.setattr(Path, "unlink", retain_cleanup_file)
        expected_library = await store.delete(identity)
    assert expected_library.dictionaries == []
    assert expected_library.active_dictionary_id is None
    (retained,) = source.parent.glob(source.name + ".deleting-*")
    backup, restored = tmp_path / "backup", tmp_path / "restored"
    _success(backup_cli("create", backup))
    assert not list(backup.rglob("*.deleting-*"))
    assert retained.is_file()
    _success(backup_cli("restore", backup, restored))
    restored_store = DictionaryStore(restored / "app.db.dictionary.sqlite3")
    assert await restored_store.library() == expected_library
    assert not (await restored_store.status()).ready
    restarted = DictionaryStore(store.path)
    await restarted.import_library_stream(chunks(archive([record("雪")])))
    assert not retained.exists()


def test_cli_backup_protocol_survives_a_normal_forward_schema_migration(
    tmp_path: Path, database: Path, backup_cli: Cli, monkeypatch: pytest.MonkeyPatch
) -> None:
    baseline = "0009_video_catalog_subtitles"
    successor = "0010_test_backup_upgrade"
    installation = tmp_path / "new-installation"
    migrations = installation / "backend/alembic"
    shutil.copytree(
        ROOT / "backend/alembic", migrations, ignore=shutil.ignore_patterns("__pycache__")
    )
    (migrations / "versions" / f"{successor}.py").write_text(
        "from alembic import op\n"
        "import sqlalchemy as sa\n"
        f"revision = {successor!r}\n"
        f"down_revision = {baseline!r}\n"
        "branch_labels = None\ndepends_on = None\n"
        "def upgrade():\n"
        "    op.add_column('sources', sa.Column('upgrade_note', sa.Text(), "
        "nullable=False, server_default='new-default'))\n"
        "def downgrade():\n"
        "    op.drop_column('sources', 'upgrade_note')\n",
        encoding="utf-8",
    )
    (installation / "RELEASE.json").write_text(
        json.dumps({"version": "0.2.0-test", "commit": None}), encoding="utf-8"
    )
    with sqlite3.connect(database) as connection:
        connection.execute(
            "INSERT INTO sources (id,title,description,note,created_at,updated_at) "
            "VALUES ('preserved','前向升级𠮷','说明','备注','2026-01-01','2026-01-01')"
        )
    before = _rows(database)
    old_backup = tmp_path / "old-backup"
    _success(backup_cli("create", old_backup))
    old_manifest = json.loads((old_backup / "manifest.json").read_text(encoding="utf-8"))
    assert old_manifest["format_version"] == 1
    assert old_manifest["database"]["revision"] == baseline

    # The subprocess imports the same backup code with the simulated installation's chain.
    monkeypatch.setenv("FOLIO_TEST_INSTALLATION", str(installation))
    old_restored = tmp_path / "old-restored-by-new"
    _success(backup_cli("restore", old_backup, old_restored))
    restored_database = old_restored / "app.db"
    assert _rows(restored_database) == before  # Restore itself never silently migrates.
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(restored_database))
    config = Config()
    config.set_main_option("script_location", str(migrations))
    command.upgrade(config, "head")  # The normal application's separate upgrade path.
    upgraded = _rows(restored_database)
    assert upgraded.pop("alembic_version") == [(successor,)]
    assert upgraded.pop("sources") == [(*before["sources"][0], "new-default")]
    assert upgraded == {
        table: rows for table, rows in before.items() if table not in ("sources", "alembic_version")
    }

    new_backup = tmp_path / "new-backup"
    _success(backup_cli("create", new_backup))
    manifest = json.loads((new_backup / "manifest.json").read_text(encoding="utf-8"))
    assert manifest["format_version"] == old_manifest["format_version"] == 1
    assert manifest["database"]["revision"] == successor
    assert manifest["application"]["version"] == "0.2.0-test"
    new_restored = tmp_path / "new-restored"
    _success(backup_cli("restore", new_backup, new_restored))
    assert _rows(new_restored / "app.db") == _rows(restored_database)

    # Both revisions are supported by the new chain, but their pairing must still match.
    for package, wrong_revision in ((old_backup, successor), (new_backup, baseline)):
        mismatch = tmp_path / f"mismatch-{wrong_revision}"
        shutil.copytree(package, mismatch)
        path = mismatch / "manifest.json"
        mismatched = json.loads(path.read_text(encoding="utf-8"))
        mismatched["database"]["revision"] = wrong_revision
        path.write_text(json.dumps(mismatched), encoding="utf-8")
        target = tmp_path / f"rejected-{wrong_revision}"
        _failure(backup_cli("restore", mismatch, target))
        assert not target.exists()

    monkeypatch.delenv("FOLIO_TEST_INSTALLATION")
    rejected = tmp_path / "new-backup-rejected-by-old"
    _failure(backup_cli("restore", new_backup, rejected))
    assert not rejected.exists()
    rejected_backup = tmp_path / "new-database-rejected-by-old"
    _failure(backup_cli("create", rejected_backup))
    assert not rejected_backup.exists()
    assert _rows(database) == before


@pytest.mark.parametrize("name", ["C:outside.db", "credentials/key:secret", "CON", "key. "])
def test_package_paths_reject_windows_aliases_and_streams(name: str) -> None:
    with pytest.raises(BackupError, match="无效的文件路径"):
        _relative(name)


@pytest.mark.parametrize("failure", ["copy", "flush_tree", "rename", "flush_parent"])
def test_failed_publication_leaves_no_target_or_staging_tree(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    destination = tmp_path / "backup"

    def fail(_path: Path, _destination: Path | None = None) -> None:
        raise OSError("injected publication failure")

    def skip_flush(_path: Path) -> None:
        pass

    if failure == "flush_tree":
        monkeypatch.setattr(backup_module, "_sync_tree", fail)
    elif failure == "rename":
        monkeypatch.setattr(backup_module, "publish_directory", fail)
    elif failure == "flush_parent":
        monkeypatch.setattr(backup_module, "_sync_tree", skip_flush)
        monkeypatch.setattr(backup_module, "fsync_directory", fail)
    with pytest.raises(OSError, match="injected publication failure"):
        with _publish(destination) as staging:
            (staging / "app.db").write_bytes(b"staged data")
            if failure == "copy":
                fail(staging)
    assert not destination.exists()
    assert list(tmp_path.iterdir()) == []


def test_publication_preserves_destination_created_after_initial_check(tmp_path: Path) -> None:
    destination = tmp_path / "backup"
    with pytest.raises(FileExistsError):
        with _publish(destination) as staging:
            (staging / "app.db").write_bytes(b"staged data")
            destination.mkdir()
            (destination / "keep").write_bytes(b"other writer")
    assert (destination / "keep").read_bytes() == b"other writer"
    assert not (destination / "app.db").exists()


def test_backup_restore_publication_does_not_precreate_windows_destination(
    tmp_path: Path, database: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    def windows_publish(staging: Path, destination: Path) -> None:
        assert not destination.exists()
        with monkeypatch.context() as platform_patch:
            platform_patch.setattr(platform_io, "_WINDOWS", True)
            platform_io.publish_directory(staging, destination)

    monkeypatch.setattr(backup_module, "publish_directory", windows_publish)
    package = create_backup(tmp_path / "package", database)
    restored = restore_backup(package, tmp_path / "restored")
    assert _rows(restored) == _rows(database)


@pytest.mark.parametrize("publish", [False, True])
def test_windows_backup_staging_uses_parent_permissions_and_cleans_up(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, publish: bool
) -> None:
    destination = tmp_path / "backup"
    mkdir = Path.mkdir
    created: list[Path] = []

    def inherited_mkdir(path: Path, *args: Any, **kwargs: Any) -> None:
        assert not args and "mode" not in kwargs
        created.append(path)
        mkdir(path, **kwargs)

    def restricted_temporary_directory(*_args: Any, **_kwargs: Any) -> None:
        pytest.fail("backup staging requested tempfile's restrictive Windows ACL")

    monkeypatch.setattr(platform_io, "_WINDOWS", True)
    monkeypatch.setattr(Path, "mkdir", inherited_mkdir)
    monkeypatch.setattr(platform_io.tempfile, "TemporaryDirectory", restricted_temporary_directory)
    if publish:
        with _publish(destination) as staging:
            (staging / "app.db").write_bytes(b"staged data")
        assert (destination / "app.db").read_bytes() == b"staged data"
        assert list(tmp_path.iterdir()) == [destination]
    else:
        with pytest.raises(RuntimeError, match="interrupted"):
            with _publish(destination) as staging:
                (staging / "app.db").write_bytes(b"staged data")
                raise RuntimeError("interrupted")
        assert not list(tmp_path.iterdir())
    assert len(created) == 1 and created[0].parent == tmp_path


def test_restore_rejects_windows_reparse_directory(
    tmp_path: Path, database: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package = create_backup(tmp_path / "package", database)
    junction = package / "credentials"
    junction.mkdir()
    original = backup_module.is_link_or_reparse

    def is_reparse(path: Path) -> bool:
        return path == junction or original(path)

    monkeypatch.setattr(backup_module, "is_link_or_reparse", is_reparse)
    destination = tmp_path / "restored"
    with pytest.raises(BackupError, match="符号链接或系统重解析点"):
        restore_backup(package, destination)
    assert not destination.exists()


def test_failed_parent_flush_preserves_a_replacement_destination(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    destination = tmp_path / "backup"
    moved = tmp_path / "moved-published-backup"

    def skip_flush(_path: Path) -> None:
        pass

    def replace_then_fail(_path: Path) -> None:
        destination.rename(moved)
        destination.mkdir()
        (destination / "keep").write_bytes(b"other writer")
        raise OSError("injected parent flush failure")

    monkeypatch.setattr(backup_module, "_sync_tree", skip_flush)
    monkeypatch.setattr(backup_module, "fsync_directory", replace_then_fail)
    with pytest.raises(OSError, match="injected parent flush failure"):
        with _publish(destination) as staging:
            (staging / "app.db").write_bytes(b"complete staged data")
    assert (destination / "keep").read_bytes() == b"other writer"
    assert (moved / "app.db").read_bytes() == b"complete staged data"
