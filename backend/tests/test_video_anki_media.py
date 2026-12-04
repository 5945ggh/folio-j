"""Offline contracts for local, short-lived video attachments."""

import asyncio
import json
import sqlite3
import subprocess
import sys
import tempfile
from collections.abc import AsyncGenerator, Callable, Generator
from contextlib import asynccontextmanager, contextmanager
from pathlib import Path
from threading import Event
from typing import Any

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient, Response
from starlette.types import Message, Scope
from support_api import chat_client
from test_video_import import LOCAL
from test_video_playback import fake_probe as fake_probe
from test_video_playback import imported, probe

from app.anki_export_schemas import MAX_ANKI_MEDIA_BYTES
from app.api.videos import MAX_ANKI_SLICE_REQUEST_BYTES
from app.main import create_app
from app.media_tools_schemas import MediaToolSettings
from app.platform_io import exclusive_file_lock
from app.process_tree import process_tree
from app.services import media_tools, video_anki_media, video_files
from app.services.media_tools import _CommandResult  # pyright: ignore[reportPrivateUsage]
from app.video_schemas import VideoProbeInfo

RANGE = {"start_ms": -100, "end_ms": 4500, "expected_binding_revision": 1}
FRAME = {"timestamp_ms": 3500, "expected_binding_revision": 1}
ENCODERS = {"libx264", "aac", "mjpeg", "libmp3lame"}
MP3 = b"\xff\xfb\x90\x00" + bytes(413)
JPG = b"\xff\xd8\xffabc\xff\xd9"
MP4 = b"\0\0\0\x10ftypisom\0\0\0\0"


def _tools(
    path: str | None = "fake", encoders: set[str] | None = None
) -> Callable[..., tuple[str | None, frozenset[str]]]:
    def snapshot(*args: object) -> tuple[str | None, frozenset[str]]:
        return path, frozenset(ENCODERS if encoders is None else encoders)

    return snapshot


def _fail(*args: object, **kwargs: object) -> None:
    pytest.fail("Unexpected media work")


def _error(response: Response, status: int, code: str) -> None:
    assert response.status_code == status, response.text
    body = response.json()
    assert set(body) == {"code", "detail"} and body["code"] == code
    assert isinstance(body["detail"], str) and "secret" not in response.text


@asynccontextmanager
async def _bound(tmp_path: Path) -> AsyncGenerator[tuple[AsyncClient, FastAPI, str, Path], None]:
    movie = tmp_path / "secret-original.mkv"
    movie.write_bytes(b"local video")
    async with chat_client(tmp_path / "video.db") as (client, app):
        _, material = await imported(client, movie)
        yield client, app, f"/api/videos/{material}/anki-media", movie


def _set_probe(tmp_path: Path, value: dict[str, Any], preferred: int | None = None) -> None:
    with sqlite3.connect(tmp_path / "video.db") as connection:
        connection.execute(
            "UPDATE media_file_bindings SET probe_json=?, preferred_audio_stream=?, "
            "sync_offset_ms=40000",
            (json.dumps(value), preferred),
        )


def _fake_encode(command: list[str], directory: Path, stopped: Event, deadline: float) -> None:
    output = Path(command[-1])
    suffix = output.suffix
    if suffix == ".jpg":
        output = directory / "500.jpg"
    output.write_bytes({".jpg": JPG, ".mp3": MP3, ".mp4": MP4}[suffix])


def test_openapi_binary_contract() -> None:
    paths = create_app().openapi()["paths"]
    for kind, mime in (("audio", "audio/mpeg"), ("frame", "image/jpeg"), ("clip", "video/mp4")):
        route = paths["/api/videos/{material_id}/anki-media/" + kind]["post"]
        assert route["operationId"] == "extractVideoAnki" + kind.title()
        responses = route["responses"]
        assert responses["200"]["content"] == {
            mime: {"schema": {"type": "string", "format": "binary"}}
        }
        error = {"$ref": "#/components/schemas/VideoAnkiMediaErrorResponse"}
        for status in (400, 403, 404, 409, 413, 499, 502, 503, 504):
            assert responses[str(status)]["content"]["application/json"]["schema"] == error
        assert responses["422"]["content"]["application/json"]["schema"]["anyOf"] == [
            error,
            {"$ref": "#/components/schemas/AnalysisValidationErrorResponse"},
        ]


@pytest.mark.asyncio
async def test_local_gate_and_strict_body(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(video_files, "stable_video_file", _fail)
    monkeypatch.setattr(media_tools, "inspect_video", _fail)
    monkeypatch.setattr(media_tools, "encoding_tools", _fail)
    monkeypatch.setattr(video_anki_media, "process_tree", _fail)
    async with (
        chat_client(tmp_path / "gate.db") as (client, app),
        AsyncClient(
            transport=ASGITransport(app=app, client=("192.0.2.1", 1234)),
            base_url="http://localhost",
        ) as remote,
    ):
        for kind in ("frame", "audio", "clip"):
            endpoint = f"/api/videos/missing/anki-media/{kind}"
            body = FRAME if kind == "frame" else RANGE
            _error(await remote.post(endpoint, json=body), 403, "local_access_denied")
            _error(
                await remote.post(
                    endpoint, content=b"{", headers={"content-type": "application/json"}
                ),
                403,
                "local_access_denied",
            )
            _error(
                await client.post(
                    endpoint, headers={**LOCAL, "origin": "https://evil.example"}, json=body
                ),
                403,
                "local_access_denied",
            )
            bad: list[dict[str, object]] = [
                {**body, "path": "/secret/place"},
                {key: val for key, val in body.items() if key != "expected_binding_revision"},
                {**body, "expected_binding_revision": 0},
            ]
            for key in body:
                bad.extend({**body, key: value} for value in [True, 2.5, "123"])
            bad.append({**body, ("timestamp_ms" if kind == "frame" else "start_ms"): -3_600_001})
            if kind != "frame":
                bad.extend({**body, "audio_stream_index": value} for value in [True, "1", 1.5, -1])
            for invalid in bad:
                response = await client.post(endpoint, headers=LOCAL, json=invalid)
                assert response.status_code == 422 and "secret" not in response.text
                assert isinstance(response.json()["detail"], list)
            _error(await client.post(endpoint, headers=LOCAL, json=body), 404, "not_found")


@pytest.mark.asyncio
async def test_slice_body_limit_and_json_errors(tmp_path: Path) -> None:
    headers = {**LOCAL, "content-type": "application/json"}

    async def oversized(body: bytes) -> AsyncGenerator[bytes, None]:
        yield body
        yield b" "

    async with chat_client(tmp_path / "body.db") as (client, _):
        for kind in ("audio", "clip", "frame"):
            endpoint = f"/api/videos/missing/anki-media/{kind}"
            for invalid in (
                b'{"secret":',
                b'{"secret":"\xff"}',
                b"",
                b'{"start_ms":NaN,"end_ms":1000,"expected_binding_revision":1}',
                b'{"start_ms":Infinity,"end_ms":1000,"expected_binding_revision":1}',
                b'{"timestamp_ms":-Infinity,"expected_binding_revision":1}',
            ):
                response = await client.post(endpoint, headers=headers, content=invalid)
                _error(response, 400, "media_invalid_json")
            payload = (
                json.dumps(FRAME if kind == "frame" else RANGE)
                .encode()
                .ljust(MAX_ANKI_SLICE_REQUEST_BYTES)
            )
            _error(await client.post(endpoint, headers=headers, content=payload), 404, "not_found")

            response = await client.post(endpoint, headers=headers, content=oversized(payload))
            _error(response, 413, "media_request_too_large")
            assert "字幕" not in response.text


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("result", "code"),
    [
        (_CommandResult("failed", "secret"), "media_tool_unavailable"),
        (_CommandResult("timed_out"), "media_tool_unavailable"),
        (_CommandResult("available", output="broken list"), "media_tool_unavailable"),
        (_CommandResult("available", output="Encoders:\n A..... aac"), "media_encoder_unavailable"),
    ],
)
async def test_encoder_list_failure_is_not_a_missing_codec(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    fake_probe: None,
    result: _CommandResult,
    code: str,
) -> None:
    tool = tmp_path / ("ffmpeg.exe" if sys.platform == "win32" else "ffmpeg")
    tool.touch(mode=0o700)
    calls: list[tuple[str, ...]] = []

    def run(path: str, args: tuple[str, ...], deadline: float, stopped: Event) -> _CommandResult:
        assert path == str(tool)
        calls.append(args)
        if args == ("-version",):
            return _CommandResult("available", output="ffmpeg version test")
        assert args == ("-hide_banner", "-encoders")
        return result

    async with _bound(tmp_path) as (client, _, base, _):
        monkeypatch.setenv("PATH", str(tmp_path))
        monkeypatch.setattr(media_tools, "_run_command", run)
        monkeypatch.setattr(video_anki_media, "_run", _fail)
        _error(await client.post(base + "/audio", headers=LOCAL, json=RANGE), 503, code)
        assert calls == [("-version",), ("-hide_banner", "-encoders")]


@pytest.mark.asyncio
async def test_windows_stream_maps_and_encoders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    encoders = set(ENCODERS)
    monkeypatch.setattr(media_tools, "encoding_tools", _tools(encoders=encoders))
    commands: list[list[str]] = []
    budgets: list[tuple[Event, float]] = []

    def encode(command: list[str], directory: Path, stopped: Event, deadline: float) -> None:
        commands.append(command)
        budgets.append((stopped, deadline))
        _fake_encode(command, directory, stopped, deadline)

    def verify(
        settings: MediaToolSettings,
        path: Path,
        duration: int,
        audio: bool,
        stopped: Event,
        deadline: float,
    ) -> bool:
        command = commands[-1]
        assert (stopped, deadline) == budgets[-1] and path == Path(command[-1])
        assert duration == round(float(command[command.index("-t") + 1]) * 1000)
        return audio == ("-an" not in command)

    monkeypatch.setattr(video_anki_media, "_run", encode)
    monkeypatch.setattr(media_tools, "verify_clip", verify)
    async with _bound(tmp_path) as (client, _, base, _):

        async def post(kind: str, **changes: object) -> Response:
            return await client.post(
                base + "/" + kind,
                headers=LOCAL,
                json={**(FRAME if kind == "frame" else RANGE), **changes},
            )

        info = probe().model_dump()
        info["streams"].insert(0, {**info["streams"][0], "index": 4, "attached_pic": True})
        _set_probe(tmp_path, info, 2)
        response = await post("audio")
        assert response.content == MP3 and response.headers["x-media-start-ms"] == "0"
        assert response.headers["x-media-end-ms"] == "1000" and "0:2" in commands[-1]
        assert (await post("clip", audio_stream_index=1)).content == MP4
        assert "0:1" in commands[-1] and "0:0" in commands[-1] and "0:4" not in commands[-1]
        assert (await post("frame")).headers["x-media-timestamp-ms"] == "500"
        assert "0.999" in commands[-1] and "0:0" in commands[-1]
        assert (await post("frame", timestamp_ms=-20)).content == JPG and "0.000" in commands[-1]
        for changes in (
            {"start_ms": 1000},
            {"end_ms": -1},
            {"end_ms": -100},
            {"start_ms": 400, "end_ms": 399},
        ):
            _error(await post("audio", **changes), 422, "media_range_invalid")
        _error(await post("clip", audio_stream_index=4), 422, "invalid_audio_stream")
        _set_probe(tmp_path, {**info, "duration_ms": None}, 70)
        for kind, maximum in (("audio", 60_000), ("clip", 30_000)):
            _error(await post(kind, end_ms=maximum + 1), 422, "media_duration_exceeded")
            response = await post(kind, end_ms=maximum)
            assert response.status_code == 200 and response.headers["x-media-end-ms"] == str(
                maximum
            )
            assert "0:1" in commands[-1]
        assert (await post("frame", timestamp_ms=2345)).content == JPG and "2.345" in commands[-1]
        for kind, encoder in (
            ("audio", "libmp3lame"),
            ("frame", "mjpeg"),
            ("clip", "libx264"),
            ("clip", "aac"),
        ):
            encoders.remove(encoder)
            _error(await post(kind), 503, "media_encoder_unavailable")
            encoders.add(encoder)
        encoders.remove("aac")
        _set_probe(tmp_path, {**info, "streams": info["streams"][:2]})
        assert (await post("clip")).content == MP4 and "-an" in commands[-1]
        _error(await post("audio"), 422, "audio_stream_missing")
        _error(await post("clip", audio_stream_index=2), 422, "invalid_audio_stream")
        _set_probe(tmp_path, {**info, "streams": [info["streams"][0], *info["streams"][2:]]})
        for kind in ("frame", "clip"):
            _error(await post(kind), 422, "video_stream_missing")
        monkeypatch.setattr(media_tools, "encoding_tools", _tools(path=None))
        _error(await post("audio"), 503, "media_tool_unavailable")


@pytest.mark.asyncio
async def test_legacy_probe_and_binding_gates(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    async with _bound(tmp_path) as (client, _, base, movie):
        calls: list[Path] = []
        fresh = probe()

        def inspect(
            settings: MediaToolSettings, path: Path, stopped: Event, *, deadline: float
        ) -> VideoProbeInfo:
            calls.append(path)
            return fresh

        monkeypatch.setattr(media_tools, "inspect_video", inspect)
        monkeypatch.setattr(media_tools, "encoding_tools", _tools())
        monkeypatch.setattr(video_anki_media, "_run", _fake_encode)

        async def post(revision: int = 1) -> Response:
            return await client.post(
                base + "/audio",
                headers=LOCAL,
                json={**RANGE, "expected_binding_revision": revision},
            )

        legacy: list[dict[str, Any]] = [
            {},
            {"status": "available", "streams": []},
            {"status": "available", "streams": [{"index": 0, "codec_type": "video"}]},
            {"streams": "invalid"},
            {**fresh.model_dump(exclude={"start_time_ms"}), "duration_ms": 7000},
        ]
        for stored in legacy:
            _set_probe(tmp_path, stored)
            response = await post()
            assert response.content == MP3 and response.headers["x-media-end-ms"] == "1000"
        assert calls == [movie] * len(legacy)
        for status, code in (
            ("unavailable", "media_tool_unavailable"),
            ("failed", "media_probe_failed"),
        ):
            fresh = VideoProbeInfo.model_validate({"status": status})
            _error(await post(), 503, code)
        monkeypatch.setattr(media_tools, "inspect_video", _fail)
        _set_probe(tmp_path, probe(".mp4").model_dump(exclude={"start_time_ms"}))
        assert (await post()).headers["x-media-end-ms"] == "1000"
        _error(await post(2), 409, "binding_revision_conflict")
        movie.write_bytes(b"changed")
        _error(await post(), 409, "video_file_changed")
        movie.unlink()
        _error(await post(), 409, "video_file_missing")
        with sqlite3.connect(tmp_path / "video.db") as db:
            db.execute("DELETE FROM media_file_bindings")
        _error(await post(), 409, "video_unbound")
        with sqlite3.connect(tmp_path / "video.db") as db:
            db.execute("UPDATE materials SET material_type='book'")
        _error(await post(), 422, "not_video")


@pytest.mark.asyncio
@pytest.mark.parametrize("change", ["file", "binding", "same-file", "unbind", "material", "source"])
async def test_change_during_encoding_is_not_published(
    change: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    async with _bound(tmp_path) as (client, _, base, movie):

        def change_binding(
            command: list[str], directory: Path, stopped: Event, deadline: float
        ) -> None:
            _fake_encode(command, directory, stopped, deadline)
            with sqlite3.connect(tmp_path / "video.db", timeout=0) as db:
                if change == "file":
                    movie.write_bytes(b"another file")
                elif change == "binding":
                    db.execute("UPDATE media_file_bindings SET media_path='different'")
                elif change == "same-file":
                    db.execute("UPDATE media_file_bindings SET binding_revision=binding_revision+1")
                elif change == "unbind":
                    db.execute("DELETE FROM media_file_bindings")
                elif change == "material":
                    db.execute("UPDATE materials SET deleted_at='2026-01-01'")
                else:
                    db.execute("UPDATE sources SET deleted_at='2026-01-01'")

        monkeypatch.setattr(media_tools, "encoding_tools", _tools())
        monkeypatch.setattr(video_anki_media, "_run", change_binding)
        response = await client.post(base + "/audio", json=RANGE, headers=LOCAL)
        status, code = {
            "file": (409, "video_file_changed"),
            "unbind": (409, "video_unbound"),
            "material": (404, "not_found"),
            "source": (404, "not_found"),
        }.get(change, (409, "binding_revision_conflict"))
        _error(response, status, code)


@pytest.mark.asyncio
async def test_invalid_output_is_rejected_and_removed(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    directories: list[Path] = []
    content = b""

    def bad_output(command: list[str], directory: Path, stopped: Event, deadline: float) -> None:
        directories.append(directory)
        (directory / "0.jpg").write_bytes(content)

    monkeypatch.setattr(video_anki_media, "_run", bad_output)
    monkeypatch.setattr(media_tools, "encoding_tools", _tools())
    async with _bound(tmp_path) as (client, _, base, _):
        for content, code in (
            (b"", "media_extract_failed"),
            (b"secret", "media_extract_failed"),
            (b"x" * (MAX_ANKI_MEDIA_BYTES + 1), "media_size_exceeded"),
        ):
            response = await client.post(base + "/frame", json=FRAME, headers=LOCAL)
            _error(response, 422 if code == "media_size_exceeded" else 502, code)
            if not content:
                assert 1 < len(directories) <= 5
            assert not any(path.exists() for path in directories)


@pytest.mark.asyncio
async def test_rebind_back_to_original_during_cut_holds_no_database_snapshot(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    entered, resume = Event(), Event()

    def encode(command: list[str], directory: Path, stopped: Event, deadline: float) -> None:
        entered.set()
        assert resume.wait(10)
        _fake_encode(command, directory, stopped, deadline)

    monkeypatch.setattr(video_anki_media, "_run", encode)
    monkeypatch.setattr(media_tools, "encoding_tools", _tools())
    async with _bound(tmp_path) as (client, _, base, movie):
        cut = asyncio.create_task(client.post(base + "/audio", headers=LOCAL, json=RANGE))
        try:
            assert await asyncio.to_thread(entered.wait, 5)
            other = movie.with_name("replacement.mkv")
            other.write_bytes(b"replacement")
            for path in (other, movie):
                result = await client.put(
                    base.removesuffix("/anki-media") + "/binding",
                    headers=LOCAL,
                    json={"media_path": str(path)},
                )
                assert result.status_code == 204, result.text
            with sqlite3.connect(tmp_path / "video.db", timeout=0) as db:
                assert db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()[0] == 0
        finally:
            resume.set()
        _error(await cut, 409, "binding_revision_conflict")
        response = await client.post(
            base + "/audio", headers=LOCAL, json={**RANGE, "expected_binding_revision": 3}
        )
        assert response.content == MP3 and response.headers["x-video-binding-revision"] == "3"


class _Connection:
    def __init__(self, app: FastAPI, path: str) -> None:
        self.incoming: asyncio.Queue[Message] = asyncio.Queue()
        self.incoming.put_nowait({"type": "http.request", "body": json.dumps(RANGE).encode()})
        self.sent: list[Message] = []
        self.checks = 0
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
            "headers": [(b"host", b"localhost"), (b"content-type", b"application/json")],
            "client": ("127.0.0.1", 1234),
            "server": ("127.0.0.1", 80),
        }

        async def receive() -> Message:
            self.checks += 1
            return await self.incoming.get()

        async def send(message: Message) -> None:
            self.sent.append(message)

        self.task = asyncio.create_task(app(scope, receive, send))

    async def disconnect(self) -> None:
        self.incoming.put_nowait({"type": "http.disconnect"})
        await asyncio.wait_for(self.task, 5)
        assert self.sent[0]["status"] == 499
        assert json.loads(self.sent[-1]["body"])["code"] == "media_cancelled"


def _native_runner(
    monkeypatch: pytest.MonkeyPatch,
    script: str,
    *args: str,
    before_start: Callable[[], None] | None = None,
) -> list[tuple[Path, subprocess.Popen[bytes]]]:
    processes: list[tuple[Path, subprocess.Popen[bytes]]] = []

    @contextmanager
    def start(
        command: list[str], *, stderr: int
    ) -> Generator[tuple[subprocess.Popen[bytes], Callable[[], bool]], None, None]:
        target = Path(command[-1])
        if before_start is not None:
            before_start()
        with process_tree([sys.executable, "-c", script, str(target), *args], stderr=stderr) as (
            process,
            exited,
        ):
            processes.append((target.parent, process))
            yield process, exited

    monkeypatch.setattr(video_anki_media, "process_tree", start)
    monkeypatch.setattr(media_tools, "encoding_tools", _tools())
    return processes


async def _until(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(10):
        while True:
            if condition():
                return
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
async def test_disconnect_cancel_and_queue_reap_before_admitting_more(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    child = """import sys,time
from pathlib import Path
from app.platform_io import exclusive_file_lock
with exclusive_file_lock(Path(sys.argv[1])):
    Path(sys.argv[2]).touch()
    time.sleep(20)
"""
    parent = """import sys,time,subprocess
from pathlib import Path
directory = Path(sys.argv[1]).parent
base = Path(sys.argv[3])/directory.name
subprocess.Popen([sys.executable,'-c',sys.argv[2],str(base)+'.lock',str(base)+'.ready'])
time.sleep(20)
"""
    cleanup_started, allow_removal, cleanup_done = Event(), Event(), Event()

    def assert_process_reaped() -> None:
        directory, process = processes[0]
        assert (
            process.returncode is not None and process.stdout is not None and process.stdout.closed
        )
        with exclusive_file_lock(tmp_path / (directory.name + ".lock")):
            pass

    def check_encoder_entry() -> None:
        if len(processes) == 2:
            assert cleanup_done.is_set() and not processes[0][0].exists()
            assert_process_reaped()

    processes = _native_runner(
        monkeypatch, parent, child, str(tmp_path), before_start=check_encoder_entry
    )

    class PausedDirectory(tempfile.TemporaryDirectory[str]):
        def cleanup(self) -> None:
            if processes and processes[0][0] == Path(self.name):
                cleanup_started.set()
                assert allow_removal.wait(10)
                super().cleanup()
                cleanup_done.set()
            else:
                super().cleanup()

    monkeypatch.setattr(video_anki_media, "TemporaryDirectory", PausedDirectory)
    async with _bound(tmp_path) as (client, app, base, _):
        endpoint = base + "/audio"
        first = _Connection(app, endpoint)
        await _until(lambda: len(list(tmp_path.glob("*.ready"))) == 1)
        second = _Connection(app, endpoint)
        await _until(lambda: len(list(tmp_path.glob("*.ready"))) == 2)
        queued = _Connection(app, endpoint)
        queued_cancel = _Connection(app, endpoint)
        await _until(lambda: min(queued.checks, queued_cancel.checks) >= 3)
        _error(await client.post(endpoint, headers=LOCAL, json=RANGE), 503, "media_extract_busy")
        await queued.disconnect()
        queued_cancel.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await queued_cancel.task
        assert len(processes) == 2
        replacement = _Connection(app, endpoint)
        await _until(lambda: replacement.checks >= 3)
        disconnecting = asyncio.create_task(first.disconnect())
        try:
            assert await asyncio.to_thread(cleanup_started.wait, 5)
            assert_process_reaped()
            assert processes[0][0].is_dir()
            previous_checks = replacement.checks
            await _until(lambda: replacement.checks > previous_checks)
            assert len(processes) == 2 and not disconnecting.done()
        finally:
            allow_removal.set()
        await disconnecting
        await _until(lambda: len(list(tmp_path.glob("*.ready"))) == 3)
        assert not processes[0][0].exists()
        second.task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await second.task
        await replacement.disconnect()
    for directory, process in processes:
        assert not directory.exists() and process.returncode is not None
        assert process.stdout is not None and process.stdout.closed
        with exclusive_file_lock(tmp_path / (directory.name + ".lock")):
            pass


@pytest.mark.asyncio
@pytest.mark.parametrize("failure", ["size", "idle", "deadline", "exit"])
async def test_native_process_limits(
    failure: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    script = "import sys,time\nfrom pathlib import Path\n"
    if failure == "size":
        script += f"with open(sys.argv[1], 'wb') as out: out.truncate({MAX_ANKI_MEDIA_BYTES + 1})"
        script += "\ntime.sleep(20)"
    elif failure == "idle":
        monkeypatch.setattr(video_anki_media, "_IDLE_TIMEOUT", 0.3)
        script += "while True:\n print('out_time_us=0', flush=True)\n time.sleep(0.01)"
    elif failure == "deadline":
        monkeypatch.setattr(video_anki_media, "_TIMEOUT", {"audio": 0.4})
        script += "while True:\n print('out_time_us='+str(time.monotonic_ns()), flush=True)"
        script += "\n time.sleep(0.01)"
    else:
        script += (
            "Path(sys.argv[1]).write_bytes(b'\\xff\\xfb\\x90\\x00'); sys.exit('secret stderr')"
        )
    processes = _native_runner(monkeypatch, script)
    async with _bound(tmp_path) as (client, _, base, _):
        response = await client.post(base + "/audio", headers=LOCAL, json=RANGE)
        status, code = {
            "size": (422, "media_size_exceeded"),
            "exit": (502, "media_extract_failed"),
        }.get(failure, (504, "media_extract_timeout"))
        _error(response, status, code)
        (item,) = processes
        directory, process = item
        assert not directory.exists() and process.returncode is not None
        assert process.stdout is not None and process.stdout.closed
