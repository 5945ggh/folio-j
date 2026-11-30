"""Video player reads and compare-and-save behavior through the HTTP endpoints."""

import asyncio
import base64
import sqlite3
from pathlib import Path
from threading import Event

import pytest
from httpx import AsyncClient
from support_api import api_client

from app.nlp import assets
from app.nlp.contracts import DecodedReadings, TextResource
from app.services import video_player
from app.video_player_schemas import VideoPlayerResponse
from app.video_schemas import VideoImportReceipt

LOCAL = {"host": "127.0.0.1"}
SRT = "00:00:00,000 --> 00:00:01,000\n雨だ\n\n00:00:01,000 --> 00:00:02,000\n雨だ"


def _subtitle_upload(text: str) -> dict[str, str]:
    return {"filename": "test.srt", "data_base64": base64.b64encode(text.encode()).decode()}


async def _source(client: AsyncClient) -> str:
    result = await client.post("/api/sources", json={"title": "字幕学习"})
    assert result.status_code == 201, result.text
    return str(result.json()["id"])


@pytest.fixture
def movie(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    path = tmp_path / "sample.mp4"
    path.write_bytes(b"video")
    return path


async def _video(
    client: AsyncClient, source: str, movie: Path, *, subtitle: str = SRT
) -> VideoImportReceipt:
    result = await client.post(
        f"/api/sources/{source}/videos",
        headers=LOCAL,
        json={
            "title": "雨の日",
            "primary": _subtitle_upload(subtitle),
            "secondary": _subtitle_upload("00:00:00,000 --> 00:00:02,500\n在下雨"),
            "media_path": str(movie),
        },
    )
    assert result.status_code == 200, result.text
    return VideoImportReceipt.model_validate_json(result.content)


def _binding(database: Path, material_id: str, movie: Path) -> None:
    probe = (
        '{"status":"available","format_name":"matroska","duration_ms":3000,'
        '"streams":[{"index":0,"codec_type":"video","codec_name":"h264"},'
        '{"index":2,"codec_type":"audio","codec_name":"aac"}]}'
    )
    with sqlite3.connect(database) as connection:
        connection.execute("DELETE FROM media_file_bindings WHERE material_id = ?", (material_id,))
        connection.execute(
            "INSERT INTO media_file_bindings VALUES (?, ?, ?, ?, NULL, 0, 1, '2026-01-01')",
            (material_id, str(movie), "0" * 64, probe),
        )


async def _player(client: AsyncClient, url: str) -> VideoPlayerResponse:
    response = await client.get(url + "/player", headers=LOCAL)
    assert response.status_code == 200, response.text
    return VideoPlayerResponse.model_validate_json(response.content)


@pytest.mark.asyncio
async def test_player_does_not_open_media_or_mark_it_watched(
    tmp_path: Path, movie: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "video-player.db"
    async with api_client(database) as client:
        source = await _source(client)
        video = await _video(client, source, movie)
        missing = tmp_path / "missing.mkv"
        _binding(database, video.material_id, missing)
        url = f"/api/videos/{video.material_id}"

        def open_media(*_args: object, **_kwargs: object) -> None:
            pytest.fail("reading the player attempted to open the video file")

        monkeypatch.setattr("app.services.video_files.local_file", open_media)
        player = await _player(client, url)
        assert player.material_id == video.material_id
        assert player.version_id == video.version_id
        assert player.title == "雨の日"
        assert (player.source_id, player.source_title) == (source, "字幕学习")
        assert player.duration_ms == 2500
        assert [cue.text for cue in player.primary_cues] == ["雨だ", "雨だ"]
        assert [cue.text for cue in player.secondary_cues] == ["在下雨"]
        assert player.usage.status == "not_started"
        assert player.usage.revision == 0
        assert player.usage.last_opened_at is None
        assert player.binding is not None
        assert player.binding.media_path == str(missing)
        assert player.binding.probe.streams[1].index == 2
        assert player.playback_position.position_ms == player.playback_position.revision == 0
        assert player.playback_position.updated_at is None
        assert player.playback_position.playback_rate == 1.0
        assert player.playback_position.display_prefs.model_dump() == {
            "show_primary": True,
            "show_secondary": True,
            "show_sidebar": True,
            "pause_on_lookup": True,
            "subtitle_scale": 1.0,
        }
        with sqlite3.connect(database) as connection:
            assert connection.execute("SELECT count(*) FROM material_usage").fetchone() == (0,)
            assert connection.execute(
                "SELECT count(*) FROM media_playback_positions"
            ).fetchone() == (0,)


@pytest.mark.asyncio
async def test_readings_use_cue_ids_and_require_the_requested_asset(
    tmp_path: Path, movie: Path
) -> None:
    database = tmp_path / "video-readings.db"
    async with api_client(database) as client:
        source = await _source(client)
        video = await _video(client, source, movie)
        other = await _video(client, source, movie, subtitle=SRT.replace("雨だ", "晴れだ"))
        url = f"/api/videos/{video.material_id}"
        player = await _player(client, url)
        other_player = await _player(client, f"/api/videos/{other.material_id}")
        assert player.readings_generation_id and other_player.readings_generation_id
        endpoint = url + "/readings"
        version = {"version_id": video.version_id}
        response = await client.get(endpoint, params=version, headers=LOCAL)
        assert response.status_code == 200, response.text
        result = response.json()
        assert result["generation_id"] == player.readings_generation_id
        assert [resource["resource_id"] for resource in result["resources"]] == [
            cue.cue_id for cue in player.primary_cues
        ]
        assert all(
            "".join(token["surface"] for token in resource["tokens"]) == "雨だ"
            for resource in result["resources"]
        )
        wrong_asset = {**version, "generation_id": other_player.readings_generation_id}
        assert (await client.get(endpoint, params=wrong_asset, headers=LOCAL)).status_code == 404
        wrong_version = {"version_id": other.version_id}
        assert (await client.get(endpoint, params=wrong_version, headers=LOCAL)).status_code == 409

        with sqlite3.connect(database) as connection:
            connection.execute(
                "DELETE FROM material_readings_current WHERE material_id = ?", (video.material_id,)
            )
        assert (await _player(client, url)).readings_generation_id is None
        assert (await client.get(endpoint, params=version, headers=LOCAL)).status_code == 404
        fixed_asset = {**version, "generation_id": player.readings_generation_id}
        explicit = await client.get(endpoint, params=fixed_asset, headers=LOCAL)
        assert explicit.status_code == 200 and explicit.json() == result


@pytest.mark.asyncio
async def test_readings_do_not_publish_after_material_deletion(
    tmp_path: Path, movie: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    event_loop = asyncio.get_running_loop()
    waiting, release = asyncio.Event(), Event()

    def decode(payload: bytes, inputs: tuple[TextResource, ...]) -> DecodedReadings:
        event_loop.call_soon_threadsafe(waiting.set)
        assert release.wait(timeout=5), "asset decode did not release"
        return assets.decode(payload, inputs)

    monkeypatch.setattr(video_player, "decode_readings", decode)
    async with api_client(tmp_path / "video-readings-delete.db") as client:
        video = await _video(client, await _source(client), movie)
        endpoint = f"/api/videos/{video.material_id}/readings"
        late = asyncio.create_task(
            client.get(endpoint, params={"version_id": video.version_id}, headers=LOCAL)
        )
        try:
            await asyncio.wait_for(waiting.wait(), timeout=5)
            result = await client.delete(f"/api/materials/{video.material_id}")
            assert result.status_code == 204, result.text
        finally:
            release.set()
        assert (await late).status_code == 404


@pytest.mark.asyncio
async def test_binding_preferences_validate_audio_and_serialize_updates(
    tmp_path: Path, movie: Path
) -> None:
    database = tmp_path / "video-binding-preferences.db"
    async with api_client(database) as client:
        video = await _video(client, await _source(client), movie)
        url = f"/api/videos/{video.material_id}"
        endpoint = url + "/binding/preferences"
        with sqlite3.connect(database) as connection:
            connection.execute(
                "DELETE FROM media_file_bindings WHERE material_id = ?", (video.material_id,)
            )
        assert (
            await client.patch(endpoint, json={"expected_binding_revision": 0}, headers=LOCAL)
        ).status_code == 404
        _binding(database, video.material_id, tmp_path / "bound.mkv")
        first = {"expected_binding_revision": 1}
        invalid_sound = await client.patch(
            endpoint, json={**first, "preferred_audio_stream": 0}, headers=LOCAL
        )
        assert invalid_sound.status_code == 422
        invalid_offset = await client.patch(
            endpoint, json={**first, "sync_offset_ms": 600001}, headers=LOCAL
        )
        assert invalid_offset.status_code == 422
        wrong_type = await client.patch(
            endpoint, json={**first, "sync_offset_ms": "100"}, headers=LOCAL
        )
        assert wrong_type.status_code == 422
        before = await _player(client, url)
        saved_audio = await client.patch(
            endpoint, json={**first, "preferred_audio_stream": 2}, headers=LOCAL
        )
        assert saved_audio.status_code == 200, saved_audio.text
        assert saved_audio.json()["sync_offset_ms"] == 0
        assert saved_audio.json()["binding_revision"] == 2
        competing = await asyncio.gather(
            *(
                client.patch(
                    endpoint,
                    json={"expected_binding_revision": 2, "sync_offset_ms": offset},
                    headers=LOCAL,
                )
                for offset in (125, -125)
            )
        )
        assert sorted(result.status_code for result in competing) == [200, 409]
        winner = next(result.json() for result in competing if result.status_code == 200)
        assert winner["preferred_audio_stream"] == 2
        clear = await client.patch(
            endpoint,
            json={"expected_binding_revision": 3, "preferred_audio_stream": None},
            headers=LOCAL,
        )
        assert clear.status_code == 200, clear.text
        assert clear.json()["binding_revision"] == 4
        assert clear.json()["sync_offset_ms"] == winner["sync_offset_ms"]
        assert clear.json()["preferred_audio_stream"] is None
        after = await _player(client, url)
        assert after.version_id == before.version_id
        assert after.readings_generation_id == before.readings_generation_id
        assert after.playback_position == before.playback_position
        with sqlite3.connect(database) as connection:
            assert connection.execute("SELECT updated_at FROM media_file_bindings").fetchone() == (
                "2026-01-01",
            )


@pytest.mark.asyncio
async def test_playback_position_requires_current_version_and_revision(
    tmp_path: Path, movie: Path
) -> None:
    database = tmp_path / "video-playback-position.db"
    async with api_client(database) as client:
        video = await _video(client, await _source(client), movie)
        url = f"/api/videos/{video.material_id}"
        unbind = await client.put(url + "/binding", headers=LOCAL, json={"media_path": None})
        assert unbind.status_code == 204, unbind.text
        endpoint = url + "/playback-position"
        data = {
            "version_id": video.version_id,
            "expected_revision": 0,
            "position_ms": 500,
            "playback_rate": 1.25,
            "display_prefs": {"show_primary": False, "subtitle_scale": 1.5},
        }
        for invalid in (
            {"version_id": "old"},
            {"position_ms": -1},
            {"playback_rate": 4.5},
            {"display_prefs": {"show_sidebar": "false"}},
            {"display_prefs": {"subtitle_scale": 0.5}},
            {"display_prefs": {"unknown": True}},
        ):
            rejected = await client.put(endpoint, json={**data, **invalid}, headers=LOCAL)
            assert rejected.status_code == 422, rejected.text
        competing = await asyncio.gather(
            *(
                client.put(endpoint, json={**data, "position_ms": position}, headers=LOCAL)
                for position in (500, 750)
            )
        )
        assert sorted(result.status_code for result in competing) == [200, 409]
        winner = next(result.json() for result in competing if result.status_code == 200)
        assert winner["revision"] == 1
        assert winner["playback_rate"] == 1.25
        assert winner["display_prefs"] == {
            "show_primary": False,
            "show_secondary": True,
            "show_sidebar": True,
            "pause_on_lookup": True,
            "subtitle_scale": 1.5,
        }
        player = await _player(client, url)
        assert player.playback_position.model_dump(mode="json") == winner
        assert player.binding is None and player.usage.revision == 0
        saved = await client.put(
            endpoint, json={**data, "expected_revision": 1, "position_ms": 1000}, headers=LOCAL
        )
        assert saved.status_code == 200, saved.text
        assert saved.json()["revision"] == 2
        assert saved.json()["position_ms"] == 1000
