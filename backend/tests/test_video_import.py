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

from app.services import media_tools, readings, video_files
from app.services.media_tools import _CommandResult  # pyright: ignore[reportPrivateUsage]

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
    secondary.write_text("00:00:00,000 --> 00:00:01,500\n只在副轨")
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
        assert (
            await client.put(binding, headers=LOCAL, json={"media_path": str(replacement)})
        ).status_code == 204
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
    async with api_client(db) as client:
        source = (await client.post("/api/sources", json={"title": "来源"})).json()["id"]
        endpoint = f"/api/sources/{source}/videos"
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
        failure = await client.post(endpoint, json={"primary": upload(SRT), "title": "回滚"})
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
