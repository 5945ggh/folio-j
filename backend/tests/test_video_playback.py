"""Playback planning and streaming through the public HTTP entry points."""

import asyncio
import json
import os
import shutil
import sqlite3
from pathlib import Path
from threading import Event
from typing import BinaryIO

import pytest
from httpx import ASGITransport, AsyncClient
from starlette.requests import ClientDisconnect
from starlette.types import Message
from support_api import chat_client
from test_video_import import LOCAL, SRT, upload

from app.media_tools_schemas import MediaToolSettings
from app.services import media_tools, video_streaming
from app.services.playback_decision import decide_playback
from app.services.playback_runtime import VideoPlaybackRuntime
from app.services.video_streaming import stream_file
from app.video_schemas import BrowserPlaybackCapabilities, VideoProbeInfo, VideoStreamInfo

CAPABILITIES = {
    container: {"video": ["h264_8bit"], "audio": ["aac"]} for container in ("mp4", "webm", "mkv")
}


def probe(suffix: str = ".mkv") -> VideoProbeInfo:
    return VideoProbeInfo(
        status="available",
        format_name="matroska,webm" if suffix != ".mp4" else "mov,mp4",
        duration_ms=1000,
        streams=[
            VideoStreamInfo(index=0, codec_type="video", codec_name="h264", pix_fmt="yuv420p"),
            VideoStreamInfo(index=1, codec_type="audio", codec_name="aac", is_default=True),
            VideoStreamInfo(index=2, codec_type="audio", codec_name="aac", language="jpn"),
        ],
    )


async def imported(client: AsyncClient, movie: Path) -> tuple[str, str]:
    source = (await client.post("/api/sources", json={"title": "视频"})).json()["id"]
    response = await client.post(
        f"/api/sources/{source}/videos",
        headers=LOCAL,
        json={"primary": upload(SRT), "title": "動画", "media_path": str(movie)},
    )
    assert response.status_code == 200, response.text
    return source, response.json()["material_id"]


@pytest.fixture
def fake_probe(monkeypatch: pytest.MonkeyPatch) -> None:
    def inspect(_settings: MediaToolSettings, path: Path, _stopped: Event) -> VideoProbeInfo:
        return probe(path.suffix)

    monkeypatch.setattr(media_tools, "inspect_video", inspect)


@pytest.mark.asyncio
async def test_direct_plan_and_complete_range_contract(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_probe: None,
) -> None:
    movie = tmp_path / "movie.mkv"
    movie.write_bytes(b"0123456789")
    async with chat_client(tmp_path / "app.db") as (client, app):
        _, material = await imported(client, movie)
        base = f"/api/videos/{material}"

        def forbidden(*_args: object, **_kwargs: object) -> None:
            pytest.fail("direct plan must not invoke FFmpeg/tool probing")

        monkeypatch.setattr(media_tools, "probe_settings", forbidden)
        response = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert response.status_code == 200, response.text
        plan = response.json()
        assert plan["status"] == "ready" and plan["mode"] == "direct"
        assert plan["content_type"] == "video/x-matroska"
        assert plan["selected_audio_stream"] == 1
        url = plan["stream_url"]
        assert (await client.get(url)).status_code == 403
        async with AsyncClient(
            transport=ASGITransport(app=app, client=("203.0.113.1", 1234)),
            base_url="http://127.0.0.1",
        ) as remote:
            assert (await remote.get(url)).status_code == 403
            assert (
                await remote.post(base + "/playback-plan", json={"capabilities": CAPABILITIES})
            ).status_code == 403
        for header, expected, content, interval in (
            (None, 200, b"0123456789", None),
            ("bytes=0-0", 206, b"0", "bytes 0-0/10"),
            ("bytes=0-", 206, b"0123456789", "bytes 0-9/10"),
            ("bytes=2-5", 206, b"2345", "bytes 2-5/10"),
            ("bytes=6-", 206, b"6789", "bytes 6-9/10"),
            ("bytes=-3", 206, b"789", "bytes 7-9/10"),
            ("bytes=-999", 206, b"0123456789", "bytes 0-9/10"),
            ("bytes=2-100", 206, b"23456789", "bytes 2-9/10"),
            ("bytes=10-", 416, b"", "bytes */10"),
            ("bytes=4-2", 416, b"", "bytes */10"),
            ("bytes=-0", 416, b"", "bytes */10"),
            ("bytes=0-1,3-4", 416, b"", "bytes */10"),
            ("items=0-1", 416, b"", "bytes */10"),
        ):
            headers = {**LOCAL, **({"range": header} if header else {})}
            result = await client.get(url, headers=headers)
            assert result.status_code == expected, result.text
            assert result.content == content
            assert result.headers.get("content-range") == interval
            assert result.headers["accept-ranges"] == "bytes"
            assert result.headers["content-type"] == "video/x-matroska"
            assert result.headers["cache-control"] == "no-store"
            assert result.headers["x-content-type-options"] == "nosniff"
            head = await client.head(url, headers=headers)
            assert head.status_code == expected and not head.content
            assert head.headers["content-length"] == str(len(content))
        token = url.split("stream_token=")[1].split("&")[0]
        wrong_token = ("0" if token[0] != "0" else "1") + token[1:]
        assert (await client.get(url.replace(token, wrong_token), headers=LOCAL)).status_code == 409
        assert (
            await client.get(base + "/stream?mode=direct&stream_token=invalid", headers=LOCAL)
        ).status_code == 422
        assert (
            await client.get(base + f"/stream?mode=cached_mp4&stream_token={token}", headers=LOCAL)
        ).status_code == 422
        for key in ("../secret", "A" * 64, "a" * 63, "a" * 64 + "/"):
            assert (
                await client.get(
                    base + "/stream",
                    headers=LOCAL,
                    params={
                        "mode": "cached_mp4",
                        "stream_token": token,
                        "cache_key": key,
                    },
                )
            ).status_code == 422
        movie.write_bytes(b"tampered")
        assert (await client.get(url, headers=LOCAL)).status_code == 409
        mismatch = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert mismatch.json()["reason"] == "fingerprint_mismatch"
        movie.unlink()
        assert (await client.get(url, headers=LOCAL)).status_code == 404
        missing = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert missing.json()["reason"] == "file_missing"
        assert not missing.json()["file_exists"]

        contract = app.openapi()["paths"][base.replace(material, "{material_id}") + "/stream"]
        for status in ("200", "206"):
            assert set(contract["get"]["responses"][status]["content"]) == {
                "video/mp4",
                "video/x-matroska",
                "video/webm",
            }
            assert "content" not in contract["head"]["responses"][status]
        for method in ("get", "head"):
            assert "Content-Range" in contract[method]["responses"]["416"]["headers"]
            assert any(
                parameter["name"] == "Range" and parameter["in"] == "header"
                for parameter in contract[method]["parameters"]
            )


@pytest.mark.asyncio
async def test_lazy_probe_retains_preferences_and_version(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_probe: None,
) -> None:
    movie = tmp_path / "movie.mp4"
    movie.write_bytes(b"video")
    database = tmp_path / "app.db"
    async with chat_client(database) as (client, _app):
        _, material = await imported(client, movie)
        base = f"/api/videos/{material}"
        before = (await client.get(base + "/player")).json()
        with sqlite3.connect(database) as connection:
            legacy = probe(".mp4").model_dump(mode="json")
            for stream in legacy["streams"]:
                for field in ("pix_fmt", "profile", "attached_pic", "is_default"):
                    stream.pop(field)
            connection.execute(
                "UPDATE media_file_bindings SET probe_json=?,sync_offset_ms=123,"
                "preferred_audio_stream=1",
                (json.dumps(legacy),),
            )
        calls = 0

        def inspect(_settings: MediaToolSettings, _path: Path, _stopped: Event) -> VideoProbeInfo:
            nonlocal calls
            calls += 1
            # Writes must be possible while FFprobe runs: no SQLite write lock is held.
            with sqlite3.connect(database, timeout=0) as connection:
                connection.execute("BEGIN IMMEDIATE")
                connection.rollback()
            return probe(".mp4")

        monkeypatch.setattr(media_tools, "inspect_video", inspect)
        for _ in range(2):
            plan = await client.post(
                base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
            )
            assert plan.status_code == 200, plan.text
            assert plan.json()["mode"] == "direct"
        assert calls == 1
        after = (await client.get(base + "/player")).json()
        assert after["version_id"] == before["version_id"]
        assert after["binding"]["binding_revision"] == 1
        assert after["binding"]["sync_offset_ms"] == 123
        assert after["binding"]["preferred_audio_stream"] == 1


@pytest.mark.asyncio
async def test_direct_open_rechecks_binding_after_worker_returns(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_probe: None,
) -> None:
    movie = tmp_path / "movie.mp4"
    movie.write_bytes(b"video")
    entered, resume = Event(), Event()
    original = video_streaming.open_bound_video

    def open_paused(path: Path, fingerprint: str | None = None) -> BinaryIO:
        handle = original(path, fingerprint)
        entered.set()
        assert resume.wait(5)
        return handle

    async with chat_client(tmp_path / "app.db") as (client, _app):
        _, material = await imported(client, movie)
        base = f"/api/videos/{material}"
        plan = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert plan.status_code == 200, plan.text
        stream_url = plan.json()["stream_url"]
        monkeypatch.setattr(video_streaming, "open_bound_video", open_paused)
        task = asyncio.create_task(client.get(stream_url, headers=LOCAL))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            response = await client.put(base + "/binding", headers=LOCAL, json={"media_path": None})
            assert response.status_code == 204
        finally:
            resume.set()
        assert (await task).status_code == 404


@pytest.mark.asyncio
@pytest.mark.parametrize("fail", [False, True])
async def test_streaming_response_pins_cache_until_body_finishes(
    tmp_path: Path, fail: bool
) -> None:
    from app.ids import new_ulid
    from app.services.playback_runtime import playback_cache_key

    material = new_ulid()
    decision = decide_playback(
        probe(),
        ".mkv",
        2,
        BrowserPlaybackCapabilities.model_validate(CAPABILITIES),
        encoders={"aac"},
    )
    key = playback_cache_key(material, "fingerprint", decision)
    database = tmp_path / "app.db"
    cache = database.with_name(database.name + ".media-cache")
    cache.mkdir()
    file = cache / f"{material}__{key}.mp4"
    file.write_bytes(b"x" * 300000)
    runtime = VideoPlaybackRuntime(database)
    await runtime.start()
    lease = runtime.acquire(material, key)
    assert lease is not None
    response = await stream_file(
        file, content_type="video/mp4", range_header=None, head=False, lease=lease
    )
    messages: list[Message] = []

    async def send(message: Message) -> None:
        messages.append(message)
        await runtime.invalidate_material(material)
        assert file.exists()  # deletion is deferred for the active stream
        if fail:
            raise OSError("disconnected")

    async def receive() -> Message:
        await asyncio.sleep(10)
        return {"type": "http.disconnect"}

    try:
        if fail:
            with pytest.raises(ClientDisconnect):
                await response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send)
        else:
            await response({"type": "http", "asgi": {"spec_version": "2.4"}}, receive, send)
            assert sum(len(m.get("body", b"")) for m in messages) == 300000
        async with asyncio.timeout(3):
            while file.exists():  # noqa: ASYNC110 - observe asynchronous disk removal
                await asyncio.sleep(0.01)
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_proxy_http_end_to_end_with_local_ffmpeg(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.config import MediaSettings, Settings, SettingsResolution
    from app.process_tree import process_tree

    def settings(**_kwargs: object) -> SettingsResolution:
        return SettingsResolution(
            Settings(media=MediaSettings(proxy_cache_max_bytes=0)), "selection"
        )

    monkeypatch.setattr("app.main.resolve_settings", settings)
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg is None or shutil.which("ffprobe") is None:
        pytest.skip("local FFmpeg/FFprobe not installed")
    movie = tmp_path / "silent.mkv"

    def generate() -> None:
        import subprocess

        with process_tree(
            (
                ffmpeg,
                "-v",
                "error",
                "-nostdin",
                "-f",
                "lavfi",
                "-i",
                "color=c=blue:s=32x32:r=5",
                "-t",
                "1",
                "-c:v",
                "ffv1",
                str(movie),
            ),
            stderr=subprocess.DEVNULL,
        ) as (process, exited):
            while not exited():
                Event().wait(0.01)
        assert process.returncode == 0

    await asyncio.to_thread(generate)
    async with chat_client(tmp_path / "app.db") as (client, _app):
        _, material = await imported(client, movie)
        base = f"/api/videos/{material}"
        response = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert response.status_code == 200, response.text
        plan = response.json()
        assert plan["status"] == "preparing", plan
        job_url = base + "/playback-jobs/" + plan["job_id"]
        assert (await client.get(job_url)).status_code == 403
        async with asyncio.timeout(20):
            while True:
                result = await client.get(job_url, headers=LOCAL)
                assert result.status_code == 200, result.text
                job = result.json()
                if job["status"] != "preparing":
                    break
                await asyncio.sleep(0.02)
        assert job["status"] == "ready", job
        assert job["progress"] == 1
        head = await client.head(job["stream_url"], headers=LOCAL)
        assert head.status_code == 200 and int(head.headers["content-length"]) > 0
        for byte_range in ("bytes=0-15", "bytes=16-"):
            partial = await client.get(job["stream_url"], headers={**LOCAL, "range": byte_range})
            assert partial.status_code == 206
        content = await client.get(job["stream_url"], headers=LOCAL)
        assert content.status_code == 200 and b"ftyp" in content.content[:32]
        assert content.headers["content-type"] == "video/mp4"
        nudged = await client.patch(
            base + "/binding/preferences",
            headers=LOCAL,
            json={"expected_binding_revision": plan["binding_revision"], "sync_offset_ms": -200},
        )
        assert nudged.status_code == 200, nudged.text
        after_nudge = await client.get(job["stream_url"], headers={**LOCAL, "range": "bytes=0-15"})
        assert after_nudge.status_code == 206
        assert (await client.delete(job_url, headers=LOCAL)).json()["status"] == "ready"
        again = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert again.json()["mode"] == "cached_mp4"
        assert movie.exists()


@pytest.mark.asyncio
async def test_managed_proxy_cannot_be_bound_as_original(
    tmp_path: Path,
    fake_probe: None,
) -> None:
    movie = tmp_path / "original.mp4"
    movie.write_bytes(b"original")
    database = tmp_path / "app.db"
    async with chat_client(database) as (client, _app):
        _, material = await imported(client, movie)
        cache = database.with_name(database.name + ".media-cache") / "proxy.mp4"
        cache.write_bytes(b"derived proxy")
        paths = [cache]
        if os.name != "nt":
            alias = tmp_path / "alias.mp4"
            alias.symlink_to(cache)
            paths.append(alias)
        for path in paths:
            rejected = await client.put(
                f"/api/videos/{material}/binding",
                headers=LOCAL,
                json={"media_path": str(path)},
            )
            assert rejected.status_code == 422, rejected.text
            source = (await client.post("/api/sources", json={"title": "另一个来源"})).json()["id"]
            rejected = await client.post(
                f"/api/sources/{source}/videos",
                headers=LOCAL,
                json={"title": "不可托管", "primary": upload(SRT), "media_path": str(path)},
            )
            assert rejected.status_code == 422, rejected.text
        assert cache.read_bytes() == b"derived proxy"
        assert movie.read_bytes() == b"original"


@pytest.mark.asyncio
async def test_sync_offset_update_preserves_active_stream_while_audio_and_rebind_invalidate(
    tmp_path: Path,
    fake_probe: None,
) -> None:
    movie = tmp_path / "movie.mkv"
    other = tmp_path / "other.mkv"
    movie.write_bytes(b"0123456789")
    other.write_bytes(b"abcdefghij")
    async with chat_client(tmp_path / "app.db") as (client, _app):
        _, material = await imported(client, movie)
        base = f"/api/videos/{material}"
        plan = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert plan.status_code == 200, plan.text
        stream_url = plan.json()["stream_url"]
        initial_rev = plan.json()["binding_revision"]

        # Nudging sync_offset_ms bumps binding_revision for CAS but must not break active Ranges.
        nudged = await client.patch(
            base + "/binding/preferences",
            headers=LOCAL,
            json={"expected_binding_revision": initial_rev, "sync_offset_ms": 250},
        )
        assert nudged.status_code == 200, nudged.text
        assert nudged.json()["binding_revision"] == initial_rev + 1
        partial = await client.get(stream_url, headers={**LOCAL, "Range": "bytes=2-5"})
        assert partial.status_code == 206 and partial.content == b"2345"

        # Switching audio track must invalidate the old direct stream URL.
        switched = await client.patch(
            base + "/binding/preferences",
            headers=LOCAL,
            json={
                "expected_binding_revision": initial_rev + 1,
                "preferred_audio_stream": 2,
            },
        )
        assert switched.status_code == 200, switched.text
        assert (await client.get(stream_url, headers=LOCAL)).status_code == 409

        # Reset audio back, get a fresh stream URL, then verify rebinding invalidates it.
        reset = await client.patch(
            base + "/binding/preferences",
            headers=LOCAL,
            json={"expected_binding_revision": initial_rev + 2, "preferred_audio_stream": None},
        )
        assert reset.status_code == 200, reset.text
        refreshed = await client.post(
            base + "/playback-plan", headers=LOCAL, json={"capabilities": CAPABILITIES}
        )
        assert refreshed.status_code == 200, refreshed.text
        refreshed_url = refreshed.json()["stream_url"]
        rebound = await client.put(
            base + "/binding", headers=LOCAL, json={"media_path": str(other)}
        )
        assert rebound.status_code == 204
        assert (await client.get(refreshed_url, headers=LOCAL)).status_code == 409


@pytest.mark.asyncio
async def test_explicit_database_startup_ignores_stale_remembered_location(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    # Startup remembers the new path only after application lifespan succeeds.
    monkeypatch.setattr("app.services.data_location.read_selection", lambda: tmp_path / "gone.db")
    async with chat_client(tmp_path / "selected.db") as (client, _app):
        assert (await client.get("/api/health")).status_code == 200
