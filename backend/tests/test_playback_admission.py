"""Keep disconnected requests and cache eviction out of playback handoff."""

import asyncio
import json
import sqlite3
import sys
from pathlib import Path
from threading import Event
from typing import Literal

import pytest
from starlette.types import Message, Scope
from support_api import chat_client
from test_playback_runtime import (
    _WRITE_PROXY,  # pyright: ignore[reportPrivateUsage]
    _install_ffmpeg,  # pyright: ignore[reportPrivateUsage]
    _snapshot,  # pyright: ignore[reportPrivateUsage]
)
from test_video_playback import CAPABILITIES, LOCAL, imported, probe
from test_video_playback import fake_probe as fake_probe

from app.media_tools_schemas import MediaToolProbeResult, MediaToolSettings, MediaToolStatus
from app.services import media_tools, playback_runtime
from app.services.playback_decision import decide_playback
from app.services.video_files import fingerprint
from app.video_schemas import BrowserPlaybackCapabilities, VideoProbeInfo


def _tools(*_args: object) -> MediaToolProbeResult:
    status = MediaToolStatus(
        path=sys.executable, source="custom", status="available", version="test", message=None
    )
    return MediaToolProbeResult(
        ffmpeg=status,
        ffprobe=status,
        encoders=["aac", "libx264"],
        encoder_status="available",
        encoder_message=None,
        mkv_remux_ready=True,
        video_transcode_ready=True,
        audio_clip_ready=True,
        frame_capture_ready=True,
    )


@pytest.mark.asyncio
@pytest.mark.usefixtures("fake_probe")
@pytest.mark.parametrize("phase", ["lazy_probe", "tools", "admission"])
async def test_disconnect_before_job_handoff_never_admits_conversion(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    phase: Literal["lazy_probe", "tools", "admission"],
) -> None:
    database = tmp_path / "app.db"
    movie = tmp_path / "movie.mkv"
    movie.write_bytes(b"original")
    processes = _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    entered = asyncio.Event()
    worker_finished = Event()
    loop = asyncio.get_running_loop()
    capabilities: dict[str, dict[str, list[str]]] = {
        **CAPABILITIES,
        "mkv": {"video": [], "audio": []},
    }

    def wait_for_disconnect(stopped: Event) -> None:
        loop.call_soon_threadsafe(entered.set)
        try:
            assert stopped.wait(5), "disconnected native work was not stopped"
        finally:
            worker_finished.set()

    def inspect(_settings: MediaToolSettings, _path: Path, stopped: Event) -> VideoProbeInfo:
        wait_for_disconnect(stopped)
        return probe()

    def tools(_ffmpeg: str | None, _ffprobe: str | None, stopped: Event) -> MediaToolProbeResult:
        if phase == "tools":
            wait_for_disconnect(stopped)
        else:
            loop.call_soon_threadsafe(entered.set)
        return _tools()

    async with chat_client(database) as (client, app):
        _, material = await imported(client, movie)
        runtime = app.state.video_playback
        path = f"/api/videos/{material}/playback-plan"
        if phase == "lazy_probe":
            legacy = probe().model_dump(mode="json")
            legacy["streams"][0].pop("pix_fmt")
            with sqlite3.connect(database) as connection:
                connection.execute(
                    "UPDATE media_file_bindings SET probe_json=?", (json.dumps(legacy),)
                )
        messages: asyncio.Queue[Message] = asyncio.Queue()
        messages.put_nowait(
            {
                "type": "http.request",
                "body": json.dumps({"capabilities": capabilities}).encode(),
                "more_body": False,
            }
        )
        sent: list[Message] = []

        async def send(message: Message) -> None:
            sent.append(message)

        scope: Scope = {
            "type": "http",
            "asgi": {"version": "3.0", "spec_version": "2.3"},
            "http_version": "1.1",
            "method": "POST",
            "scheme": "http",
            "path": path,
            "raw_path": path.encode(),
            "query_string": b"",
            "root_path": "",
            "headers": [(b"host", b"127.0.0.1"), (b"content-type", b"application/json")],
            "client": ("127.0.0.1", 1234),
            "server": ("127.0.0.1", 80),
        }
        lock = runtime.material_lock(material)
        with monkeypatch.context() as during:
            during.setattr(media_tools, "_probe", tools)
            if phase == "lazy_probe":
                during.setattr(media_tools, "inspect_video", inspect)
            if phase == "admission":
                await lock.acquire()
            request = asyncio.create_task(app(scope, messages.get, send))
            try:
                await asyncio.wait_for(entered.wait(), 5)
                messages.put_nowait({"type": "http.disconnect"})
            finally:
                if phase == "admission":
                    lock.release()
            await asyncio.wait_for(request, 5)
        assert (
            next(message for message in sent if message["type"] == "http.response.start")["status"]
            == 499
        )
        if phase != "admission":
            assert worker_finished.is_set()
        assert not processes
        assert not tuple((tmp_path / "app.db.media-cache").iterdir())

        # A later connected request still uses the normal admission path.
        monkeypatch.setattr(media_tools, "_probe", _tools)
        response = await client.post(path, headers=LOCAL, json={"capabilities": capabilities})
        assert response.status_code == 200, response.text
        job = runtime.snapshot(material, response.json()["job_id"])
        assert job is not None
        await _snapshot(runtime, job, lambda current: current.status == "ready")
        assert len(processes) == 1


@pytest.mark.asyncio
@pytest.mark.usefixtures("fake_probe")
@pytest.mark.parametrize("handoff", ["plan", "job"])
async def test_ready_url_survives_another_publication_and_idle_expiry_is_bounded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, handoff: Literal["plan", "job"]
) -> None:
    _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    monkeypatch.setattr(playback_runtime, "_CACHE_RETENTION_SECONDS", 1.0)
    movie = tmp_path / "movie.mkv"
    movie.write_bytes(b"original")
    capabilities: dict[str, dict[str, list[str]]] = {
        **CAPABILITIES,
        "mkv": {"video": [], "audio": []},
    }
    decision = decide_playback(
        probe(),
        ".mkv",
        None,
        BrowserPlaybackCapabilities.model_validate(capabilities),
        encoders={"aac"},
    )
    async with chat_client(tmp_path / "app.db") as (client, app):
        runtime = playback_runtime.VideoPlaybackRuntime(tmp_path / "limited.db", max_cache_bytes=4)
        await runtime.start()
        original_runtime = app.state.video_playback
        app.state.video_playback = runtime
        try:
            _, first = await imported(client, movie)
            _, second = await imported(client, movie)

            async def prepare(material: str) -> playback_runtime.PlaybackJobSnapshot:
                job = await runtime.prepare(
                    material, movie, fingerprint(movie), decision, sys.executable, 1000
                )
                return await _snapshot(runtime, job, lambda current: current.status == "ready")

            job = await prepare(first)
            base = f"/api/videos/{first}"
            if handoff == "plan":
                ready = await client.post(
                    base + "/playback-plan", headers=LOCAL, json={"capabilities": capabilities}
                )
            else:
                ready = await client.get(base + "/playback-jobs/" + job.job_id, headers=LOCAL)
            assert ready.status_code == 200 and ready.json()["status"] == "ready"
            await prepare(second)
            response = await client.get(
                ready.json()["stream_url"], headers={**LOCAL, "Range": "bytes=0-0"}
            )
            assert response.status_code == 206 and response.content == b"1"
            # HEAD and another Range reuse the same URL while renewed retention is active.
            assert (await client.head(ready.json()["stream_url"], headers=LOCAL)).status_code == 200
            response = await client.get(
                ready.json()["stream_url"], headers={**LOCAL, "Range": "bytes=1-"}
            )
            assert response.status_code == 206 and response.content == b"234"
            changed = await client.patch(
                base + "/binding/preferences",
                json={"expected_binding_revision": 1, "preferred_audio_stream": 2},
            )
            assert changed.status_code == 200
            old_job = base + "/playback-jobs/" + job.job_id
            assert (await client.get(old_job, headers=LOCAL)).status_code == 409
            assert (await client.delete(old_job, headers=LOCAL)).status_code == 409
            # Once all URLs are idle, capacity enforcement resumes without more publications.
            cache = tmp_path / "limited.db.media-cache"
            async with asyncio.timeout(5):
                while len(list(cache.glob("*.mp4"))) > 1:  # noqa: ASYNC110
                    await asyncio.sleep(0.02)
        finally:
            app.state.video_playback = original_runtime
            await runtime.close()
