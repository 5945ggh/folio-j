"""Local tool configuration, diagnostic results and subprocess cleanup."""

import asyncio
import errno
import json
import os
import sqlite3
import subprocess
import sys
from contextlib import closing, suppress
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Any, cast

import pytest
from fastapi import HTTPException
from httpx import ASGITransport, AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from support_api import api_client, assert_utc_timestamp

from app.main import create_app
from app.media_tools_schemas import MediaToolPaths, MediaToolSettings
from app.platform_io import FileLockError, exclusive_file_lock
from app.services import media_tools
from app.services.media_tools import (
    _CommandResult,  # pyright: ignore[reportPrivateUsage]
    _ProbeCancelled,  # pyright: ignore[reportPrivateUsage]
    _run_command,  # pyright: ignore[reportPrivateUsage]
)

SETTINGS = "/api/settings/media-tools"
PROBE = SETTINGS + "/probe"
LOCAL = {"host": "127.0.0.1"}


def _tool_file(directory: Path, name: str) -> str:
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / (name + (".exe" if sys.platform == "win32" else ""))
    path.touch()
    path.chmod(0o700)
    return str(path)


@pytest.mark.parametrize("uppercase_tags", [False, True])
def test_inspect_video_extracts_bounded_stream_metadata(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, uppercase_tags: bool
) -> None:
    ffprobe = _tool_file(tmp_path, "ffprobe")
    settings = MediaToolSettings(
        ffmpeg_path=None, ffprobe_path=ffprobe, revision=1, updated_at=None
    )

    def run(
        path: str,
        arguments: tuple[str, ...],
        _deadline: float,
        _stopped: Event,
    ) -> _CommandResult:
        assert path == ffprobe
        if arguments == ("-version",):
            return _CommandResult("available", output="ffprobe version fake")
        show_entries = arguments[arguments.index("-show_entries") + 1]
        assert "pix_fmt,profile" in show_entries
        assert "stream_tags=language,title" in show_entries
        assert "stream_disposition=default,attached_pic" in show_entries
        return _CommandResult(
            "available",
            output=json.dumps(
                {
                    "format": {
                        "format_name": "matroska,webm",
                        "start_time": "4",
                        "duration": "5.5",
                    },
                    "streams": [
                        {
                            "index": 0,
                            "codec_type": "video",
                            "codec_name": "mjpeg",
                            "disposition": {"default": 0, "attached_pic": 1},
                        },
                        {
                            "index": 2,
                            "codec_type": "video",
                            "codec_name": "hevc",
                            "pix_fmt": " yuv420p10le ",
                            "profile": "Main 10\0",
                        },
                        {
                            "index": 3,
                            "codec_type": "audio",
                            "codec_name": "flac",
                            "channels": 2,
                            "tags": {
                                "LANGUAGE" if uppercase_tags else "language": "  jpn\0\u202e  ",
                                "TITLE" if uppercase_tags else "title": "日本語\n" * 200,
                            },
                            "disposition": {"default": 1, "attached_pic": 0},
                        },
                    ],
                }
            ),
        )

    monkeypatch.setattr(media_tools, "_run_command", run)
    probe = media_tools.inspect_video(settings, tmp_path / "sample.mkv", Event())
    assert (probe.status, probe.start_time_ms, probe.duration_ms) == ("available", 4000, 1500)
    cover, video, audio = probe.streams
    assert cover.attached_pic and not cover.is_default
    assert (video.pix_fmt, video.profile) == ("yuv420p10le", "Main 10")
    assert audio.is_default and not audio.attached_pic
    assert audio.language == "jpn" and audio.title == ("日本語" * 200)[:256]
    assert video.title is None and cover.pix_fmt is None


@pytest.mark.asyncio
async def test_media_tool_settings_compare_revision_and_survive_restart(tmp_path: Path) -> None:
    database = tmp_path / "media-tools.db"
    async with api_client(database) as client:
        initial = await client.get(SETTINGS, headers=LOCAL)
        assert initial.json() == {
            "ffmpeg_path": None,
            "ffprobe_path": None,
            "revision": 0,
            "updated_at": None,
        }
        left, right = await asyncio.gather(
            *(
                client.put(
                    SETTINGS,
                    headers=LOCAL,
                    json={"ffmpeg_path": str(tmp_path / name), "ffprobe_path": None, "revision": 0},
                )
                for name in ("first.exe", "second.exe")
            )
        )
        assert sorted((left.status_code, right.status_code)) == [200, 409]
        saved = (left if left.status_code == 200 else right).json()
        assert saved["revision"] == 1
        assert_utc_timestamp(saved["updated_at"])
        invalid = await client.put(
            SETTINGS,
            headers=LOCAL,
            json={"ffmpeg_path": "relative/ffmpeg", "ffprobe_path": None, "revision": 1},
        )
        assert invalid.status_code == 422

    async with api_client(database) as client:
        assert (await client.get(SETTINGS, headers=LOCAL)).json() == saved
        cleared = await client.put(
            SETTINGS,
            headers=LOCAL,
            json={"ffmpeg_path": None, "ffprobe_path": None, "revision": saved["revision"]},
        )
        assert cleared.status_code == 200, cleared.text
        assert cleared.json()["revision"] == 2
        assert cleared.json()["ffmpeg_path"] is None


@pytest.mark.asyncio
async def test_probe_resolves_saved_and_temporary_paths_and_detects_live_encoders(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tools = tmp_path / "媒体 工具"
    automatic = tmp_path / "automatic"
    ffmpeg = _tool_file(tools, "custom-ffmpeg")
    ffprobe = _tool_file(tools, "ffprobe")
    auto_ffmpeg = _tool_file(automatic, "ffmpeg")
    auto_ffprobe = _tool_file(automatic, "ffprobe")
    # Working-directory tools must not take precedence over configured PATH entries.
    cwd = tmp_path / "application"
    _tool_file(cwd, "ffmpeg")
    monkeypatch.chdir(cwd)
    monkeypatch.setenv("PATH", os.pathsep.join((".", str(automatic))))
    calls: list[tuple[str, tuple[str, ...]]] = []
    encoders = "Encoders:\n V....D libx264  H.264\n A..... aac  AAC\n V..... mjpeg  JPEG\n"

    def run(
        path: str, arguments: tuple[str, ...], _deadline: float, _stop: Event
    ) -> _CommandResult:
        calls.append((path, arguments))
        if arguments == ("-hide_banner", "-encoders"):
            return _CommandResult("available", output=encoders)
        tool = "ffprobe" if path in (ffprobe, auto_ffprobe) else "ffmpeg"
        return _CommandResult("available", output=f"{tool} version test\nconfiguration: test")

    monkeypatch.setattr(media_tools, "_run_command", run)

    async with api_client(tmp_path / "tools.db") as client:
        saved = await client.put(
            SETTINGS,
            headers=LOCAL,
            json={"ffmpeg_path": ffmpeg, "ffprobe_path": None, "revision": 0},
        )
        assert saved.status_code == 200, saved.text
        assert calls == []

        stale = await client.post(PROBE, headers=LOCAL, params={"expected_revision": 0})
        assert stale.status_code == 409
        assert calls == []
        result = await client.post(
            PROBE, headers=LOCAL, params={"expected_revision": saved.json()["revision"]}
        )
        assert result.status_code == 200, result.text
        diagnosis = result.json()
        assert diagnosis["ffmpeg"] == {
            "path": ffmpeg,
            "source": "custom",
            "status": "available",
            "version": "ffmpeg version test",
            "message": None,
        }
        assert diagnosis["ffprobe"]["path"] == ffprobe
        assert diagnosis["ffprobe"]["source"] == "sibling"
        assert diagnosis["encoders"] == ["aac", "libx264", "mjpeg"]
        assert diagnosis["mkv_remux_ready"] is True
        assert diagnosis["video_transcode_ready"] is True
        assert diagnosis["frame_capture_ready"] is True
        assert diagnosis["audio_clip_ready"] is False
        assert calls == [
            (ffmpeg, ("-version",)),
            (ffprobe, ("-version",)),
            (ffmpeg, ("-hide_banner", "-encoders")),
        ]

        encoders = "Encoders:\n A..... libmp3lame  MP3\n"
        temporary = await client.post(
            PROBE, headers=LOCAL, json={"ffmpeg_path": None, "ffprobe_path": None}
        )
        assert temporary.status_code == 200, temporary.text
        diagnosis = temporary.json()
        assert diagnosis["ffmpeg"]["path"] == auto_ffmpeg
        assert diagnosis["ffmpeg"]["source"] == "path"
        assert diagnosis["ffprobe"]["path"] == auto_ffprobe
        assert diagnosis["encoders"] == ["libmp3lame"]
        assert diagnosis["mkv_remux_ready"] is False
        assert diagnosis["frame_capture_ready"] is False
        assert diagnosis["audio_clip_ready"] is True
        assert (await client.get(SETTINGS, headers=LOCAL)).json() == saved.json()

        encoders = "invalid encoder list"
        failed = await client.post(
            PROBE,
            headers=LOCAL,
            json={"ffmpeg_path": ffmpeg, "ffprobe_path": str(tmp_path / "missing.exe")},
        )
        assert failed.status_code == 200, failed.text
        assert failed.json()["ffprobe"]["status"] == "missing"
        assert failed.json()["encoder_status"] == "failed"
        assert failed.json()["encoders"] is None

        access = os.access

        def access_except_sibling(path: str | os.PathLike[str], mode: int) -> bool:
            return str(path) != ffprobe and access(path, mode)

        monkeypatch.setattr(os, "access", access_except_sibling)
        fallback = await client.post(PROBE, headers=LOCAL)
        assert fallback.status_code == 200, fallback.text
        assert fallback.json()["ffprobe"]["path"] == auto_ffprobe
        assert fallback.json()["ffprobe"]["source"] == "path"


@pytest.mark.asyncio
async def test_probe_saved_foreign_platform_path_reports_diagnosis_without_revalidating_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    foreign_path = "/opt/tools/ffmpeg" if sys.platform == "win32" else r"C:\Tools\ffmpeg.exe"
    database = tmp_path / "restored.db"
    monkeypatch.setenv("PATH", "")
    async with api_client(database) as client:
        # Restoring a database preserves the previous machine's path verbatim.
        with closing(sqlite3.connect(database)) as connection, connection:
            connection.execute(
                "INSERT INTO media_tool_settings "
                "(id, ffmpeg_path, ffprobe_path, revision, updated_at) "
                "VALUES (1, ?, NULL, 1, '2026-11-29 00:00:00')",
                (foreign_path,),
            )
        saved = (await client.get(SETTINGS, headers=LOCAL)).json()
        assert saved["ffmpeg_path"] == foreign_path
        diagnosis = await client.post(PROBE, headers=LOCAL, params={"expected_revision": 1})
        assert diagnosis.status_code == 200, diagnosis.text
        assert diagnosis.json()["ffmpeg"]["status"] == "not_executable"
        assert diagnosis.json()["ffprobe"]["status"] == "missing"
        assert (await client.get(SETTINGS, headers=LOCAL)).json() == saved
        # New drafts still require valid paths for the current platform.
        invalid_draft = await client.post(
            PROBE, headers=LOCAL, json={"ffmpeg_path": foreign_path, "ffprobe_path": None}
        )
        assert invalid_draft.status_code == 422


@pytest.mark.asyncio
@pytest.mark.skipif(sys.platform != "win32", reason="Windows UNC paths and mapped drive letters")
async def test_probe_rejects_windows_network_locations_before_executable_lookup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    ffmpeg = _tool_file(tmp_path, "ffmpeg")
    network_drive = "Z:" if tmp_path.drive.upper() != "Z:" else "Y:"
    network_tool = network_drive + r"\tools\ffmpeg.exe"
    monkeypatch.setenv("PATH", network_drive + r"\tools" + os.pathsep + str(tmp_path))

    def is_local_drive(anchor: str) -> bool:
        return anchor == tmp_path.anchor

    monkeypatch.setattr(media_tools, "is_local_windows_drive", is_local_drive)

    def run(
        path: str, arguments: tuple[str, ...], _deadline: float, _stop: Event
    ) -> _CommandResult:
        assert path == ffmpeg
        if arguments == ("-version",):
            return _CommandResult("available", output="ffmpeg version test")
        return _CommandResult("available", output="Encoders:\n A..... aac  AAC\n")

    monkeypatch.setattr(media_tools, "_run_command", run)
    async with api_client(tmp_path / "network-guard.db") as client:
        unc = await client.post(
            PROBE,
            headers=LOCAL,
            json={"ffmpeg_path": r"\\server\share\ffmpeg.exe", "ffprobe_path": None},
        )
        assert unc.status_code == 422
        mapped = await client.post(
            PROBE, headers=LOCAL, json={"ffmpeg_path": network_tool, "ffprobe_path": None}
        )
        assert mapped.status_code == 200, mapped.text
        assert mapped.json()["ffmpeg"]["status"] == "not_executable"
        assert mapped.json()["ffprobe"]["status"] == "missing"
        automatic = await client.post(PROBE, headers=LOCAL)
        assert automatic.status_code == 200, automatic.text
        assert automatic.json()["ffmpeg"]["path"] == ffmpeg


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("failure", "status", "message"),
    (
        ("permission", "not_executable", "检查执行权限"),
        ("format", "failed", "无法启动或读取此工具"),
        ("version", "failed", "未找到 ffmpeg 版本"),
        ("exit", "failed", "状态码 7"),
        ("timeout", "timed_out", "探测超时"),
    ),
)
async def test_probe_reports_unusable_executable(
    failure: str,
    status: str,
    message: str,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    ffmpeg = _tool_file(tmp_path, "ffmpeg")
    popen = subprocess.Popen

    def start(args: list[str], **kwargs: Any) -> subprocess.Popen[bytes]:
        assert args == [ffmpeg, "-version"]
        if failure == "permission":
            raise PermissionError(errno.EACCES, "synthetic permission failure")
        if failure == "format":
            raise OSError(errno.ENOEXEC, "synthetic invalid executable format")
        scripts = {
            "version": "print('unexpected version banner')",
            "exit": "raise SystemExit(7)",
            "timeout": "import time; time.sleep(15)",
        }
        kwargs["executable"] = sys.executable
        return cast(
            "subprocess.Popen[bytes]",
            popen([sys.executable, "-c", scripts[failure]], text=False, **kwargs),
        )

    monkeypatch.setenv("PATH", str(tmp_path))
    monkeypatch.setattr(media_tools.subprocess, "Popen", start)
    if failure == "timeout":
        monkeypatch.setattr(media_tools, "_IDLE_TIMEOUT", 0.15)

    async with api_client(tmp_path / "unusable-tool.db") as client:
        response = await client.post(
            PROBE, headers=LOCAL, json={"ffmpeg_path": ffmpeg, "ffprobe_path": None}
        )
    assert response.status_code == 200, response.text
    diagnosis = response.json()
    assert diagnosis["ffmpeg"]["status"] == status
    assert diagnosis["ffmpeg"]["version"] is None
    assert message in diagnosis["ffmpeg"]["message"]
    assert diagnosis["encoders"] is None
    assert diagnosis["encoder_status"] == "unavailable"


@pytest.mark.asyncio
async def test_media_tools_require_loopback_peer_and_app_origin(tmp_path: Path) -> None:
    application = create_app(database_path=tmp_path / "unused.db")
    for peer, headers in (
        ("192.0.2.25", {"x-forwarded-for": "127.0.0.1"}),
        ("127.0.0.1", {"origin": "http://untrusted.example"}),
    ):
        transport = ASGITransport(app=application, client=(peer, 52000))
        async with AsyncClient(transport=transport, base_url="http://127.0.0.1") as client:
            assert (await client.get(SETTINGS, headers=headers)).status_code == 403
            payload = {"ffmpeg_path": str(tmp_path / "untrusted.exe"), "ffprobe_path": None}
            assert (await client.post(PROBE, headers=headers, json=payload)).status_code == 403
            saved = await client.put(SETTINGS, headers=headers, json={**payload, "revision": 0})
            assert saved.status_code == 403


@pytest.fixture
def probe_processes(monkeypatch: pytest.MonkeyPatch) -> tuple[list[subprocess.Popen[bytes]], Event]:
    popen = subprocess.Popen
    processes: list[subprocess.Popen[bytes]] = []
    started = Event()

    def start(args: list[str], **kwargs: Any) -> subprocess.Popen[bytes]:
        child = cast("subprocess.Popen[bytes]", popen(args, text=False, **kwargs))
        processes.append(child)
        started.set()
        return child

    monkeypatch.setattr(media_tools.subprocess, "Popen", start)
    return processes, started


def test_command_collects_output_and_reaps_successful_child(
    probe_processes: tuple[list[subprocess.Popen[bytes]], Event],
) -> None:
    result = _run_command(
        sys.executable,
        ("-c", "import sys; print('stdout', flush=True); print('stderr', file=sys.stderr)"),
        monotonic() + 5,
        Event(),
    )
    assert result.status == "available", result.message
    assert result.output.splitlines() == ["stdout", "stderr"]
    (process,) = probe_processes[0]
    assert process.returncode == 0
    assert process.stdout is not None and process.stdout.closed


@pytest.mark.parametrize(
    ("script", "idle_timeout", "total_timeout", "status"),
    (
        ("import time; time.sleep(15)", 0.15, 2.0, "timed_out"),
        (
            "import time\nwhile True:\n print('progress', flush=True)\n time.sleep(0.03)",
            2.0,
            0.25,
            "timed_out",
        ),
        ("import time; print('x'*1000000, flush=True); time.sleep(15)", 2.0, 3.0, "failed"),
    ),
    ids=["idle", "deadline", "output-limit"],
)
def test_command_limits_kill_and_reap_child(
    script: str,
    idle_timeout: float,
    total_timeout: float,
    status: str,
    probe_processes: tuple[list[subprocess.Popen[bytes]], Event],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setattr(media_tools, "_IDLE_TIMEOUT", idle_timeout)
    monkeypatch.setattr(media_tools, "_OUTPUT_LIMIT", 1024)
    result = _run_command(sys.executable, ("-c", script), monotonic() + total_timeout, Event())
    assert result.status == status
    assert result.output == ""
    (process,) = probe_processes[0]
    assert process.returncode is not None and process.returncode != 0
    assert process.stdout is not None and process.stdout.closed


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["timeout", "cancel", "wrapper-exit"])
async def test_command_terminates_descendants(
    ending: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    wrapper = """\
import subprocess, sys, time
from pathlib import Path

subprocess.Popen([sys.executable, '-c', sys.argv[1], *sys.argv[2:5]])
while not Path(sys.argv[5]).exists():
    time.sleep(0.01)
"""
    descendant = """\
import sys, time
from pathlib import Path
from app.platform_io import exclusive_file_lock

with exclusive_file_lock(Path(sys.argv[1])):
    Path(sys.argv[2]).touch()
    while not Path(sys.argv[3]).exists():
        time.sleep(0.01)
"""
    lock = tmp_path / "descendant.lock"
    ready = tmp_path / "descendant-ready"
    release = tmp_path / "descendant-release"
    wrapper_exit = tmp_path / "wrapper-exit"
    stopped = Event()
    expired = Event()
    monkeypatch.setattr(media_tools, "monotonic", lambda: monotonic() + 120 * expired.is_set())
    monkeypatch.setattr(media_tools, "_IDLE_TIMEOUT", 30.0)
    arguments = ("-c", wrapper, descendant, str(lock), str(ready), str(release), str(wrapper_exit))
    worker = asyncio.create_task(
        asyncio.to_thread(_run_command, sys.executable, arguments, monotonic() + 30, stopped)
    )
    try:
        ready_deadline = monotonic() + 10
        while not ready.exists():
            assert not worker.done() and monotonic() < ready_deadline, "Descendant did not start"
            await asyncio.sleep(0.02)

        if ending == "timeout":
            expired.set()
            assert (await worker).status == "timed_out"
        elif ending == "cancel":
            stopped.set()
            with pytest.raises(_ProbeCancelled):
                await worker
        else:
            wrapper_exit.touch()
            assert (await worker).status == "available"

        # The OS releases the descendant's lock when it actually exits.
        cleanup_deadline = monotonic() + 3
        while True:
            try:
                with exclusive_file_lock(lock):
                    break
            except FileLockError:
                assert monotonic() < cleanup_deadline, "Descendant remained alive after probe"
                await asyncio.sleep(0.02)
    finally:
        release.touch()
        if not worker.done():
            stopped.set()
            with suppress(_ProbeCancelled):
                await worker


@pytest.mark.asyncio
@pytest.mark.parametrize("disconnect", [False, True], ids=["task-cancel", "client-disconnect"])
async def test_cancelled_probe_kills_and_reaps_child(
    disconnect: bool,
    probe_processes: tuple[list[subprocess.Popen[bytes]], Event],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    disconnected = asyncio.Event()

    async def is_disconnected() -> bool:
        return disconnected.is_set()

    def run(path: str, _arguments: tuple[str, ...], deadline: float, stop: Event) -> _CommandResult:
        return _run_command(path, ("-c", "import time; time.sleep(15)"), deadline, stop)

    monkeypatch.setattr(media_tools, "_run_command", run)
    paths = MediaToolPaths(ffmpeg_path=sys.executable, ffprobe_path=None)
    processes, started = probe_processes
    async with AsyncSession() as session:
        probe = asyncio.create_task(media_tools.probe_settings(session, paths, is_disconnected))
        assert await asyncio.to_thread(started.wait, 5)
        if disconnect:
            disconnected.set()
            with pytest.raises(HTTPException) as error:
                await probe
            assert error.value.status_code == 499
        else:
            probe.cancel()
            with pytest.raises(asyncio.CancelledError):
                await probe
    (process,) = processes
    assert process.returncode is not None and process.returncode != 0
    assert process.stdout is not None and process.stdout.closed
