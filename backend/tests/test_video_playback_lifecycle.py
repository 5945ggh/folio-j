"""Playback proxies follow the registered media without owning the original files."""

import asyncio
import base64
import sqlite3
from datetime import UTC, datetime
from pathlib import Path
from threading import Event
from typing import BinaryIO, Literal

import pytest
from fastapi import HTTPException
from httpx import AsyncClient
from sqlalchemy.exc import IntegrityError
from support_api import api_client
from support_material_assets import seed_video_material
from test_backup import Cli
from test_backup import backup_cli as backup_cli
from test_backup import database as database

from app.config import database_exists
from app.media_tools_schemas import MediaToolSettings
from app.services import media_tools, video_files, videos
from app.services.playback_decision import decide_playback
from app.services.playback_runtime import playback_cache_key
from app.video_player_schemas import VideoPlayerResponse
from app.video_schemas import (
    PlaybackPlanRequest,
    VideoImportReceipt,
    VideoProbeInfo,
    VideoStreamInfo,
)

LOCAL = {"host": "127.0.0.1"}
PROBE = VideoProbeInfo(
    status="available",
    format_name="matroska,webm",
    duration_ms=4000,
    streams=[
        VideoStreamInfo(index=0, codec_type="video", codec_name="h264", pix_fmt="yuv420p"),
        VideoStreamInfo(index=2, codec_type="audio", codec_name="aac", is_default=True),
        VideoStreamInfo(index=3, codec_type="audio", codec_name="flac"),
    ],
)
PLAN = PlaybackPlanRequest.model_validate(
    {
        "capabilities": {
            "mp4": {"video": ["h264_8bit"], "audio": ["aac"]},
            "webm": {"video": [], "audio": []},
            "mkv": {"video": [], "audio": []},
        }
    }
)


@pytest.fixture
def available_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    def inspect(_settings: MediaToolSettings, _file: Path, _stopped: Event) -> VideoProbeInfo:
        return PROBE

    monkeypatch.setattr(media_tools, "inspect_video", inspect)


async def _source(client: AsyncClient) -> str:
    result = await client.post("/api/sources", json={"title": "動画"})
    assert result.status_code == 201, result.text
    return str(result.json()["id"])


async def _import(client: AsyncClient, source: str, media: Path) -> VideoImportReceipt:
    subtitle = "1\n00:00:00,000 --> 00:00:01,000\n雨だ\n"
    response = await client.post(
        f"/api/sources/{source}/videos",
        json={
            "title": "雨の日",
            "media_path": str(media),
            "primary": {
                "filename": "episode.srt",
                "data_base64": base64.b64encode(subtitle.encode()).decode(),
            },
        },
        headers=LOCAL,
    )
    assert response.status_code == 200, response.text
    return VideoImportReceipt.model_validate_json(response.content)


async def _player(client: AsyncClient, base: str) -> VideoPlayerResponse:
    response = await client.get(base + "/player", headers=LOCAL)
    assert response.status_code == 200, response.text
    return VideoPlayerResponse.model_validate_json(response.content)


async def _bind(client: AsyncClient, base: str, media: Path | None) -> None:
    response = await client.put(
        base + "/binding", json={"media_path": str(media) if media else None}, headers=LOCAL
    )
    assert response.status_code == 204, response.text


def _cache_directory(database: Path) -> Path:
    return database.with_name(database.name + ".media-cache")


@pytest.mark.asyncio
@pytest.mark.usefixtures("available_probe")
async def test_rebind_preserves_preferences_for_identical_media_and_rejects_stale_edits(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first = tmp_path / "first.mkv"
    moved = tmp_path / "same.mkv"
    different = tmp_path / "different.mkv"
    first.write_bytes(b"first original video")
    moved.write_bytes(first.read_bytes())
    different.write_bytes(b"another original video")

    async with api_client(tmp_path / "rebind.db") as client:
        video = await _import(client, await _source(client), first)
        base = f"/api/videos/{video.material_id}"
        initial = (await _player(client, base)).binding
        assert initial is not None
        response = await client.patch(
            base + "/binding/preferences",
            json={
                "expected_binding_revision": initial.binding_revision,
                "sync_offset_ms": -150,
                "preferred_audio_stream": 3,
            },
            headers=LOCAL,
        )
        assert response.status_code == 200, response.text
        saved = (await _player(client, base)).binding
        assert saved is not None

        def unavailable(
            _settings: MediaToolSettings, _file: Path, _stopped: Event
        ) -> VideoProbeInfo:
            return VideoProbeInfo(status="unavailable")

        with monkeypatch.context() as offline:
            offline.setattr(media_tools, "inspect_video", unavailable)
            await _bind(client, base, moved)
        same = (await _player(client, base)).binding
        assert same is not None
        assert same.media_path == str(moved)
        assert same.media_fingerprint == saved.media_fingerprint
        assert same.binding_revision != saved.binding_revision
        assert (same.sync_offset_ms, same.preferred_audio_stream) == (-150, 3)
        assert same.probe == saved.probe

        await _bind(client, base, different)
        player = await _player(client, base)
        changed = player.binding
        assert changed is not None
        assert changed.media_fingerprint != same.media_fingerprint
        assert (changed.sync_offset_ms, changed.preferred_audio_stream) == (0, None)
        assert player.version_id == video.version_id

        await _bind(client, base, None)
        assert (await _player(client, base)).binding is None
        await _bind(client, base, different)
        restored = (await _player(client, base)).binding
        assert restored is not None
        assert restored.binding_revision not in {
            initial.binding_revision,
            saved.binding_revision,
            same.binding_revision,
            changed.binding_revision,
        }
        for old in (initial, changed):
            stale = await client.patch(
                base + "/binding/preferences",
                json={"expected_binding_revision": old.binding_revision, "sync_offset_ms": 500},
                headers=LOCAL,
            )
            assert stale.status_code == 409
        assert (await _player(client, base)).binding == restored


@pytest.mark.asyncio
@pytest.mark.usefixtures("available_probe")
async def test_binding_revision_survives_unbind_restart_and_clock_rollback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "binding-revision.db"
    media = tmp_path / "original.mkv"
    media.write_bytes(b"external original video")
    first_bind_time = datetime(2025, 1, 1, tzinfo=UTC)
    now = first_bind_time
    monkeypatch.setattr(videos, "utc_now", lambda: now)

    async with api_client(database) as client:
        video = await _import(client, await _source(client), media)
        base = f"/api/videos/{video.material_id}"
        await _bind(client, base, None)
        await _bind(client, base, media)
        previous = (await _player(client, base)).binding
        assert previous is not None
        saved = await client.patch(
            base + "/binding/preferences",
            json={"expected_binding_revision": previous.binding_revision, "sync_offset_ms": 150},
            headers=LOCAL,
        )
        assert saved.status_code == 200, saved.text
        last_revision = saved.json()["binding_revision"]
        now = datetime(2026, 1, 1, tzinfo=UTC)
        await _bind(client, base, None)
        await _bind(client, base, None)
        assert (await _player(client, base)).binding is None

    now = first_bind_time
    async with api_client(database) as client:
        await _bind(client, base, media)
        player = await _player(client, base)
        assert player.version_id == video.version_id
        binding = player.binding
        assert binding is not None
        assert binding.binding_revision > last_revision
        assert binding.sync_offset_ms == 0
        stale_save = await client.patch(
            base + "/binding/preferences",
            json={"expected_binding_revision": previous.binding_revision, "sync_offset_ms": 500},
            headers=LOCAL,
        )
        assert stale_save.status_code == 409
        stale_stream = await client.get(
            base + "/stream",
            params={"mode": "direct", "stream_token": "0" * 64},
            headers=LOCAL,
        )
        assert stale_stream.status_code == 409
        await _bind(client, base, None)
        response = await client.delete(f"/api/materials/{video.material_id}", headers=LOCAL)
        assert response.status_code == 204, response.text

    with sqlite3.connect(database) as connection:
        assert connection.execute(
            "SELECT metadata_revision FROM materials WHERE id = ?", (video.material_id,)
        ).fetchone() == (0,)
        assert (
            connection.execute(
                "SELECT last_revision FROM media_binding_revisions WHERE material_id = ?",
                (video.material_id,),
            ).fetchone()
            is None
        )


@pytest.mark.asyncio
@pytest.mark.usefixtures("available_probe")
@pytest.mark.parametrize("operation", ["rebind", "unbind", "material", "source"])
async def test_media_cache_cleanup_follows_committed_binding_or_delete(
    tmp_path: Path, operation: Literal["rebind", "unbind", "material", "source"]
) -> None:
    path = tmp_path / "cleanup.db"
    original = tmp_path / "original.mkv"
    original_bytes = b"external original media"
    original.write_bytes(original_bytes)
    replacement = tmp_path / "replacement.mkv"
    replacement.write_bytes(b"external replacement")
    async with api_client(path) as client:
        source = await _source(client)
        video = await _import(client, source, original)
    base = f"/api/videos/{video.material_id}"
    decision = decide_playback(
        PROBE, ".mkv", None, PLAN.capabilities, encoders=frozenset({"aac", "libx264"})
    )
    key = playback_cache_key(video.material_id, video_files.fingerprint(original), decision)
    proxy = _cache_directory(path) / f"{video.material_id}__{key}.mp4"
    proxy.write_bytes(b"complete cached proxy")

    async with api_client(path) as client:
        cached = await client.post(
            base + "/playback-plan", json=PLAN.model_dump(mode="json"), headers=LOCAL
        )
        assert cached.status_code == 200, cached.text
        assert (cached.json()["status"], cached.json()["mode"]) == ("ready", "cached_mp4")
        if operation in ("rebind", "unbind"):
            method, url = "PUT", base + "/binding"
            body = {"media_path": str(replacement) if operation == "rebind" else None}
            action, table = ("UPDATE" if operation == "rebind" else "DELETE"), "media_file_bindings"
        else:
            method = "DELETE"
            url = (
                f"/api/materials/{video.material_id}"
                if operation == "material"
                else f"/api/sources/{source}"
            )
            body = None
            action, table = "DELETE", "media_file_bindings"
        with sqlite3.connect(path) as connection:
            connection.execute(
                f"CREATE TRIGGER reject_cleanup BEFORE {action} ON {table} "
                "BEGIN SELECT RAISE(ABORT, 'injected cleanup failure'); END"
            )
        with pytest.raises(IntegrityError, match="injected cleanup failure"):
            await client.request(method, url, json=body, headers=LOCAL)
        assert proxy.read_bytes() == b"complete cached proxy"
        existing = (await _player(client, base)).binding
        assert existing is not None and existing.media_path == str(original)
        with sqlite3.connect(path) as connection:
            connection.execute("DROP TRIGGER reject_cleanup")
        response = await client.request(method, url, json=body, headers=LOCAL)
        assert response.status_code == 204, response.text
        assert not proxy.exists()
        assert original.read_bytes() == original_bytes
        assert replacement.read_bytes() == b"external replacement"
        if operation in ("material", "source"):
            assert (await client.get(base + "/player", headers=LOCAL)).status_code == 404


@pytest.mark.asyncio
@pytest.mark.usefixtures("available_probe")
async def test_old_missing_file_diagnosis_is_rejected_after_rebinding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = tmp_path / "first.mkv"
    original.write_bytes(b"first video")
    replacement = tmp_path / "replacement.mkv"
    replacement.write_bytes(b"replacement video")
    event_loop = asyncio.get_running_loop()
    waiting, release = asyncio.Event(), Event()
    original_open = video_files.open_bound_video

    def open_bound(path: Path, expected_fingerprint: str | None = None) -> BinaryIO:
        if path == original:
            event_loop.call_soon_threadsafe(waiting.set)
            assert release.wait(timeout=5), "file check did not release"
            raise HTTPException(404, "旧文件已失联")
        return original_open(path, expected_fingerprint)

    async with api_client(tmp_path / "plan-race.db") as client:
        video = await _import(client, await _source(client), original)
        base = f"/api/videos/{video.material_id}"
        monkeypatch.setattr(video_files, "open_bound_video", open_bound)
        request = PLAN.model_dump(mode="json")
        request["capabilities"]["mkv"] = {"video": ["h264_8bit"], "audio": ["aac"]}
        stale = asyncio.create_task(
            client.post(base + "/playback-plan", json=request, headers=LOCAL)
        )
        try:
            await asyncio.wait_for(waiting.wait(), timeout=5)
            await _bind(client, base, replacement)
        finally:
            release.set()
        assert (await stale).status_code == 409
        current = await client.post(base + "/playback-plan", json=request, headers=LOCAL)
        assert current.status_code == 200, current.text
        assert (current.json()["status"], current.json()["mode"]) == ("ready", "direct")


@pytest.mark.asyncio
async def test_proxy_cache_is_not_backed_up_or_treated_as_database_identity(
    tmp_path: Path, database: Path, backup_cli: Cli
) -> None:
    original = tmp_path / "external.mkv"
    original.write_bytes(b"external video bytes")
    async with api_client(database) as client:
        video_id = seed_video_material(database, await _source(client), original)
        player = await _player(client, f"/api/videos/{video_id}")
    proxy = _cache_directory(database) / f"{video_id}__{'0' * 64}.mp4"
    cache_bytes = b"derived media bytes"
    proxy.write_bytes(cache_bytes)
    package = tmp_path / "backup"
    result = backup_cli("create", package)
    assert result.returncode == 0, result.stderr
    assert {file.name for file in package.iterdir()} == {"app.db", "manifest.json"}
    assert proxy.read_bytes() == cache_bytes

    restored = tmp_path / "restored"
    result = backup_cli("restore", package, restored)
    assert result.returncode == 0, result.stderr
    restored_database = restored / "app.db"
    assert database_exists(restored_database)
    assert not _cache_directory(restored_database).exists()
    async with api_client(restored_database) as client:
        assert await _player(client, f"/api/videos/{video_id}") == player

    absent_database = tmp_path / "missing.db"
    orphan = _cache_directory(absent_database)
    orphan.mkdir()
    (orphan / proxy.name).write_bytes(cache_bytes)
    assert not database_exists(absent_database)
