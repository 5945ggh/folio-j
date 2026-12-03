"""Video publication, immutable content and independently replaceable local bindings."""

import asyncio
import base64
import hashlib
import json
import sqlite3
import zlib
from pathlib import Path
from threading import Event

import pytest
from fastapi import HTTPException
from support_api import api_client
from support_covers import PNG, cover_input, jpeg_fixture

from app.media_tools_schemas import MediaToolSettings
from app.services import media_tools, readings, video_files
from app.services.covers import COVER_RULE_VERSION
from app.services.media_tools import _CommandResult  # pyright: ignore[reportPrivateUsage]
from app.video_schemas import VideoProbeInfo

LOCAL = {"host": "127.0.0.1"}
SRT = "00:00:00,000 --> 00:00:01,000\n雨だ\n\n00:00:01,000 --> 00:00:02,000\n雨だ"
PREVIEW = "/api/videos/subtitle-preview"


def upload(text: str) -> dict[str, str]:
    return {"filename": "雨.srt", "data_base64": base64.b64encode(text.encode()).decode()}


@pytest.mark.asyncio
async def test_preview_import_reuse_and_atomic_video_lifecycle(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "video.db"
    tools_dir = tmp_path / "tools"
    tools_dir.mkdir()
    monkeypatch.setenv("PATH", str(tools_dir))
    media = tmp_path / "first.mkv"
    media.write_bytes(b"outside the database")
    replacement = tmp_path / "second.mp4"
    replacement.write_bytes(b"replacement")
    secondary = tmp_path / "translation.srt"
    secondary.write_text("00:00:00,000 --> 00:00:01,500\n只在副轨", encoding="utf-8")
    body = {"primary": upload(SRT), "secondary": {"path": str(secondary)}}
    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        assert (await client.post(PREVIEW, json=body)).status_code == 403
        preview = await client.post(PREVIEW, headers=LOCAL, json=body)
        assert preview.status_code == 200, preview.text
        result = preview.json()
        assert (result["primary_count"], result["secondary_count"]) == (2, 1)
        with sqlite3.connect(db) as conn:
            assert conn.execute("SELECT COUNT(*) FROM materials").fetchone() == (0,)

        endpoint = f"/api/sources/{source}/videos"
        data = {**body, "title": "  雨の日  ", "media_path": str(media)}
        concurrent = await asyncio.gather(
            *(client.post(endpoint, headers=LOCAL, json=data) for _ in range(2))
        )
        assert all(item.status_code == 200 for item in concurrent)
        receipts = [item.json() for item in concurrent]
        assert sorted(item["reused"] for item in receipts) == [False, True]
        material = receipts[0]["material_id"]
        assert all(item["material_id"] == material for item in receipts)
        url = f"/api/materials/{material}"
        binding = f"/api/videos/{material}/binding"
        details = (await client.get(url + "/details")).json()
        assert details["title"] == "雨の日"
        assert details["duration_ms"] == 2000
        assert details["binding"]["probe"]["status"] == "unavailable"
        assert details["binding"]["media_fingerprint"] == video_files.fingerprint(media)

        async def catalog_video() -> dict[str, object]:
            response = await client.get(
                "/api/materials", params={"type": "video", "source_id": source}
            )
            assert response.status_code == 200
            assert response.json()["total"] == 1
            result: dict[str, object] = response.json()["items"][0]["video"]
            return result

        assert await catalog_video() == {
            "duration_ms": None,
            "position_ms": None,
            "subtitle_tracks": 2,
        }
        with sqlite3.connect(db) as conn:
            (payload,) = conn.execute(
                "SELECT payload FROM material_readings_generations"
            ).fetchone()
            resources = json.loads(zlib.decompress(payload))["resources"]
            assert [r["resource_id"] for r in resources] == [
                c["cue_id"] for c in result["primary_cues"]
            ]
            assert all("".join(t["surface"] for t in r["tokens"]) == "雨だ" for r in resources)
            assert conn.execute("SELECT COUNT(*) FROM material_readings_current").fetchone() == (1,)

        def fail_compile(*_args: object, **_kwargs: object) -> None:
            pytest.fail("duplicate subtitle bytes were recompiled")

        with monkeypatch.context() as duplicate:
            duplicate.setattr("app.services.subtitles.compile_subtitles", fail_compile)
            again = await client.post(
                endpoint,
                headers=LOCAL,
                json={**data, "title": "另一标题", "media_path": str(replacement)},
            )
            assert again.json() == {**receipts[0], "reused": True}
        assert (await client.get(url + "/details")).json() == details

        response = await client.put(binding, json={"media_path": str(replacement)})
        assert response.status_code == 403
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": str(tmp_path)})
        ).status_code == 422
        assert (await client.get(url + "/details")).json() == details

        def inspect_replacement(*_args: object) -> VideoProbeInfo:
            return VideoProbeInfo(status="available", duration_ms=1440000)

        with monkeypatch.context() as probing:
            probing.setattr(
                media_tools,
                "inspect_video",
                inspect_replacement,
            )
            assert (
                await client.put(binding, headers=LOCAL, json={"media_path": str(replacement)})
            ).status_code == 204
        saved = await client.put(
            f"/api/videos/{material}/playback-position",
            headers=LOCAL,
            json={
                "version_id": details["version_id"],
                "expected_revision": 0,
                "position_ms": 512000,
                "playback_rate": 1.0,
                "display_prefs": {},
            },
        )
        assert saved.status_code == 200, saved.text
        assert await catalog_video() == {
            "duration_ms": 1440000,
            "position_ms": 512000,
            "subtitle_tracks": 2,
        }
        rebound = (await client.get(url + "/details")).json()
        assert rebound["version_id"] == details["version_id"]
        assert rebound["binding"]["media_path"] == str(replacement)
        assert rebound["binding"]["binding_revision"] == 2
        assert rebound["cover_url"] != details["cover_url"]
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": None})
        ).status_code == 204
        unbound = (await client.get(url + "/details")).json()
        assert unbound["binding"] is None and unbound["cover_url"] is None
        assert await catalog_video() == {
            "duration_ms": None,
            "position_ms": 512000,
            "subtitle_tracks": 2,
        }
        player = (await client.get(f"/api/videos/{material}/player")).json()
        assert player["binding"] is None and player["version_id"] == details["version_id"]
        assert [cue["text"] for cue in player["primary_cues"]] == ["雨だ", "雨だ"]
        assert [cue["text"] for cue in player["secondary_cues"]] == ["只在副轨"]
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": str(media)})
        ).status_code == 204
        assert (await client.delete(url)).status_code == 204
        assert (await client.get(url + "/details")).status_code == 404
        restored = (await client.post(endpoint, headers=LOCAL, json=data)).json()
        assert restored["material_id"] != material and not restored["reused"]
        assert (
            await client.request(
                "DELETE", f"/api/sources/{source}", json={"confirmation_title": "来源"}
            )
        ).status_code == 204
        assert media.read_bytes() == b"outside the database"
        assert replacement.read_bytes() == b"replacement"
        with sqlite3.connect(db) as conn:
            for table in (
                "timed_text_materials",
                "material_readings_current",
                "material_readings_generations",
                "media_file_bindings",
            ):
                assert conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)


@pytest.mark.asyncio
async def test_import_discards_partial_writes_and_rejects_bad_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    db = tmp_path / "atomic.db"
    monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    media = tmp_path / "scene.mp4"
    media.write_bytes(b"video")
    non_video = tmp_path / "captions.srt"
    non_video.write_text(SRT, encoding="utf-8")
    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        endpoint = f"/api/sources/{source}/videos"
        body = {"primary": upload(SRT), "title": "回滚"}
        assert (await client.post(endpoint, headers=LOCAL, json=body)).status_code == 422
        for path in (None, "", str(tmp_path), str(tmp_path / "missing.mp4"), str(non_video)):
            rejected = await client.post(endpoint, headers=LOCAL, json={**body, "media_path": path})
            assert rejected.status_code == 422, rejected.text
        bound = {**body, "media_path": str(media)}
        assert (await client.post(endpoint, json=bound)).status_code == 403
        for primary in (
            {"filename": "test.srt", "data_base64": "bad!"},
            {"filename": "secret.txt", "data_base64": "QQ=="},
            {"path": str(tmp_path / "absent.srt")},
            {"path": str(tmp_path)},
        ):
            assert (
                await client.post(PREVIEW, json={"primary": primary}, headers=LOCAL)
            ).status_code == 422

        # Chunked requests also have a transport-level cap before JSON decoding.
        with monkeypatch.context() as budget:
            budget.setattr("app.api.videos.MAX_BASE64_CHARS", 16)
            too_large = await client.post(
                PREVIEW, content=b" " * (1024**2 + 33), headers={"content-type": "application/json"}
            )
            assert too_large.status_code == 413

        async def fail_publish(*_args: object) -> None:
            raise HTTPException(503, "forced after material flush")

        monkeypatch.setattr(readings, "publish", fail_publish)
        failure = await client.post(endpoint, headers=LOCAL, json=bound)
        assert failure.status_code == 503
        with sqlite3.connect(db) as conn:
            for table in (
                "materials",
                "timed_text_materials",
                "media_file_bindings",
                "material_readings_generations",
                "material_readings_current",
            ):
                assert conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone() == (0,)


@pytest.mark.asyncio
async def test_video_metadata_thumbnail_cache_custom_cover_and_rebind(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    import sys

    tool_dir = tmp_path / "tools"
    tool_dir.mkdir()
    monkeypatch.setenv("PATH", str(tool_dir))
    for name in ("ffprobe", "ffmpeg"):
        binary = tool_dir / (name + (".exe" if sys.platform == "win32" else ""))
        binary.touch()
        binary.chmod(0o700)
    movie = tmp_path / "movie.mp4"
    movie.write_bytes(b"video")
    calls: list[tuple[str, ...]] = []

    def run(
        path: str,
        arguments: tuple[str, ...],
        _deadline: float,
        _stop: Event,
        *,
        binary: bool = False,
    ) -> _CommandResult:
        calls.append(arguments)
        if arguments == ("-version",):
            return _CommandResult("available", output=f"{Path(path).stem} version fake")
        assert arguments[arguments.index("-protocol_whitelist") + 1] == "file"
        assert arguments[arguments.index("-i") + 1] == str(movie)
        if binary:
            assert arguments[arguments.index("-frames:v") + 1] == "1"
            return _CommandResult("available", binary_output=jpeg_fixture())
        return _CommandResult(
            "available",
            output=json.dumps(
                {
                    "format": {"duration": "2.348", "format_name": "mov,mp4"},
                    "streams": [
                        {"index": 0, "codec_type": "video", "codec_name": "h264", "width": 500}
                    ],
                }
            ),
        )

    monkeypatch.setattr(media_tools, "_run_command", run)
    async with api_client(tmp_path / "cover.db") as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        imported = await client.post(
            f"/api/sources/{source}/videos",
            headers=LOCAL,
            json={"primary": upload(SRT), "title": "视频", "media_path": str(movie)},
        )
        assert imported.status_code == 200, imported.text
        material_id = imported.json()["material_id"]
        material = f"/api/materials/{material_id}"
        details = (await client.get(material + "/details")).json()
        probe = details["binding"]["probe"]
        assert probe["status"] == "available" and probe["duration_ms"] == 2348
        assert probe["streams"][0]["codec_name"] == "h264"
        assert len(calls) == 2
        for _ in range(2):
            cover = await client.get(material + "/cover")
            assert cover.content == jpeg_fixture() and cover.headers["content-type"] == "image/jpeg"
        assert len(calls) == 4
        custom = await client.patch(
            material + "/metadata",
            json={
                "title": "视频",
                "expected_revision": 0,
                "cover_action": "replace",
                "cover": cover_input(),
            },
        )
        assert custom.status_code == 200, custom.text
        assert (await client.get(material + "/cover")).content == PNG
        assert len(calls) == 4
        binding = f"/api/videos/{material_id}/binding"
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": None})
        ).status_code == 204
        assert (await client.get(material + "/cover")).content == PNG
        assert (
            await client.patch(
                material + "/metadata",
                json={"title": "视频", "expected_revision": 1, "cover_action": "reset"},
            )
        ).status_code == 200
        assert (await client.get(material + "/cover")).status_code == 404

        # Bad probe output still allows binding and leaves a precise diagnostic.
        def invalid_probe(*_args: object, **_kwargs: object) -> _CommandResult:
            if _args[1] == ("-version",):
                return _CommandResult("available", output="ffprobe version fake")
            return _CommandResult("available", output="{broken json")

        monkeypatch.setattr(media_tools, "_run_command", invalid_probe)
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": str(movie)})
        ).status_code == 204
        updated = (await client.get(material + "/details")).json()
        assert updated["binding"]["probe"]["status"] == "failed"
        assert updated["version_id"] == details["version_id"]
        assert (await client.get(material + "/cover")).status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("rebind", [False, True], ids=["import", "rebind"])
async def test_media_replacement_during_probe_rejects_binding(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, rebind: bool
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    db = tmp_path / "video.db"
    original = tmp_path / "original.mp4"
    original.write_bytes(b"original")
    selected = tmp_path / "selected.mp4"
    replacement = tmp_path / "replacement.mp4"
    edge = b"A" * 65536
    selected.write_bytes(edge + b"old" + edge)
    replacement.write_bytes(edge + b"new" + edge)
    assert video_files.fingerprint(selected) == video_files.fingerprint(replacement)

    def replace_during_probe(
        _settings: MediaToolSettings, path: Path, _stop: Event
    ) -> VideoProbeInfo:
        assert path == selected.resolve()
        replacement.replace(path)
        return VideoProbeInfo(status="available", duration_ms=600)

    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        endpoint = f"/api/sources/{source}/videos"
        data = {"primary": upload(SRT), "title": "视频"}
        if rebind:
            imported = await client.post(
                endpoint, headers=LOCAL, json={**data, "media_path": str(original)}
            )
            assert imported.status_code == 200, imported.text
            material_id = imported.json()["material_id"]
            details_url = f"/api/materials/{material_id}/details"
            initial = (await client.get(details_url)).json()
            monkeypatch.setattr(media_tools, "inspect_video", replace_during_probe)
            rejected = await client.put(
                f"/api/videos/{material_id}/binding",
                headers=LOCAL,
                json={"media_path": str(selected)},
            )
            assert rejected.status_code == 409, rejected.text
            assert (await client.get(details_url)).json() == initial
        else:
            monkeypatch.setattr(media_tools, "inspect_video", replace_during_probe)
            rejected = await client.post(
                endpoint, headers=LOCAL, json={**data, "media_path": str(selected)}
            )
            assert rejected.status_code == 409, rejected.text
            assert (await client.get("/api/materials?type=video")).json()["items"] == []
        assert selected.read_bytes() == edge + b"new" + edge


@pytest.mark.asyncio
async def test_video_cover_recovers_from_live_and_legacy_misses(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    db = tmp_path / "video.db"
    movie = tmp_path / "sample.mp4"
    movie.write_bytes(b"original movie")
    calls = 0

    def thumbnail(_settings: MediaToolSettings, _path: Path, _stop: Event) -> bytes | None:
        nonlocal calls
        calls += 1
        return jpeg_fixture() if calls > 1 else None

    monkeypatch.setattr(media_tools, "video_thumbnail", thumbnail)
    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        imported = await client.post(
            f"/api/sources/{source}/videos",
            headers=LOCAL,
            json={"primary": upload(SRT), "title": "视频", "media_path": str(movie)},
        )
        assert imported.status_code == 200, imported.text
        material_id = imported.json()["material_id"]
        material = f"/api/materials/{material_id}"
        url = (await client.get(material + "/details")).json()["cover_url"]
        assert (await client.get(url)).status_code == 404
        with sqlite3.connect(db) as connection:
            assert connection.execute("SELECT COUNT(*) FROM material_covers").fetchone() == (0,)
            connection.execute(
                "INSERT INTO material_covers (material_id, rule_version, diagnostic_reason) "
                "VALUES (?, ?, 'no_video_frame')",
                (material_id, COVER_RULE_VERSION),
            )

        offline = movie.rename(tmp_path / "disconnected.mp4")
        assert (await client.get(material + "/details")).json()["cover_url"] == url
        catalog = (await client.get("/api/materials?type=video")).json()
        assert catalog["items"][0]["cover_url"] == url
        assert (await client.get(url)).status_code == 404
        offline.rename(movie)

        cover = await client.get(url + "&retry=1")
        assert cover.status_code == 200 and cover.content == jpeg_fixture()
        assert (await client.get(url)).content == jpeg_fixture()
        assert calls == 2


@pytest.mark.asyncio
async def test_video_cover_discards_frame_if_file_changes_during_capture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("PATH", str(tmp_path / "empty-path"))
    db = tmp_path / "video.db"
    movie = tmp_path / "sample.mp4"
    movie.write_bytes(b"original movie")
    replacement = tmp_path / "replacement.mp4"
    replacement.write_bytes(b"replacement movie")

    def thumbnail(_settings: MediaToolSettings, path: Path, _stop: Event) -> bytes:
        if replacement.exists():
            replacement.replace(path)
        return jpeg_fixture()

    monkeypatch.setattr(media_tools, "video_thumbnail", thumbnail)
    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        imported = await client.post(
            f"/api/sources/{source}/videos",
            headers=LOCAL,
            json={"primary": upload(SRT), "title": "视频", "media_path": str(movie)},
        )
        assert imported.status_code == 200, imported.text
        material_id = imported.json()["material_id"]
        cover_url = f"/api/materials/{material_id}/cover"
        assert (await client.get(cover_url)).status_code == 404
        assert movie.read_bytes() == b"replacement movie"
        with sqlite3.connect(db) as connection:
            assert connection.execute("SELECT COUNT(*) FROM material_covers").fetchone() == (0,)
        movie.write_bytes(b"original movie")
        assert (await client.get(cover_url)).content == jpeg_fixture()


def test_fingerprint_samples_only_edges_and_includes_file_size(tmp_path: Path) -> None:
    file = tmp_path / "sparse.mkv"
    with file.open("wb") as handle:
        handle.write(b"A" * 65536)
        handle.seek(8 * 1024**2)
        handle.write(b"Z" * 65536)
    size = file.stat().st_size
    expected = hashlib.sha256(
        b"folio-j-media-v1\0" + size.to_bytes(8, "big") + b"A" * 65536 + b"Z" * 65536
    ).hexdigest()
    assert video_files.fingerprint(file) == expected
