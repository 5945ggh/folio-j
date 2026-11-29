"""Exercise native selection without involving a desktop session."""

from __future__ import annotations

import asyncio
import json
import os
import subprocess
import sys
from collections.abc import Callable, Generator, Mapping, Sequence
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from threading import Event
from typing import Any, cast

import pytest
import uvicorn
from pydantic import ValidationError
from starlette.types import Message, Scope

from app import launcher
from app.api import local_fs
from app.main import create_app
from app.platform_io import FileLockError, exclusive_file_lock
from app.services import native_picker
from app.services.native_picker import (
    NativePicker,
    PickerCommand,
    PickerError,
    PickerMode,
    PickRequest,
    PickResult,
)


@dataclass
class StubAdapter:
    script: str
    args: tuple[str, ...] = ()
    options: tuple[PickerMode, str, str | None, list[str]] | None = None

    def command(
        self, mode: PickerMode, title: str, initial_directory: str | None, extensions: list[str]
    ) -> PickerCommand:
        self.options = (mode, title, initial_directory, extensions)
        return PickerCommand((sys.executable, "-c", self.script, *self.args))

    def parse(
        self, command: PickerCommand, returncode: int, stdout: bytes, stderr: bytes
    ) -> str | None:
        if returncode:
            raise PickerError(503, f"stub failed ({returncode})")
        assert stderr == b""
        return PickResult.model_validate_json(stdout).path


def _report(path: str | None) -> StubAdapter:
    encoded = json.dumps({"status": "selected" if path else "cancelled", "path": path})
    return StubAdapter("import sys; sys.stdout.write(sys.argv[1])", (encoded,))


def _criteria(
    mode: PickerMode = "file", *, initial: str | None = None, extensions: tuple[str, ...] = ()
) -> PickRequest:
    return PickRequest(
        mode=mode,
        title="用空格、引号 ' 与日本語",
        initial_path=initial,
        extensions=list(extensions),
    )


@pytest.mark.asyncio
@pytest.mark.parametrize("extension", ["", ".ASS"])
async def test_select_file_with_unicode_and_special_characters(
    tmp_path: Path, extension: str
) -> None:
    name = "中文 日本語 ' 文件" if os.name == "nt" else "中文 日本語 ' \\ 文件"
    selected = tmp_path / f"{name}{extension}"
    selected.touch()
    adapter = _report(str(selected))
    request = _criteria(
        initial=str(selected), extensions=(".ass", "ASS", "srt") if extension else ()
    )
    result = await NativePicker(adapter).pick(request)
    assert result == PickResult(status="selected", path=str(selected))
    assert adapter.options == (
        "file",
        request.title,
        str(tmp_path),
        ["ass", "srt"] if extension else [],
    )


@pytest.mark.asyncio
async def test_select_directory_or_cancel_preserves_contract(tmp_path: Path) -> None:
    directory = tmp_path / "目录"
    directory.mkdir()
    adapter = _report(str(directory))
    picker = NativePicker(adapter)
    result = await picker.pick(_criteria("directory", initial=str(tmp_path)))
    assert result.model_dump() == {"status": "selected", "path": str(directory)}
    assert adapter.options is not None and adapter.options[2] == str(tmp_path)
    cancelled = _report(None)
    result = await NativePicker(cancelled).pick(
        _criteria("directory", initial=str(tmp_path / "missing"))
    )
    assert result.model_dump() == {"status": "cancelled", "path": None}
    assert cancelled.options is not None and cancelled.options[2] is None


@pytest.mark.parametrize(
    "data",
    [
        {"mode": "invalid"},
        {"title": ""},
        {"title": "长" * 121},
        {"title": "test\ntext"},
        {"initial_path": "a" * 4097},
        {"initial_path": "bad\0path"},
        {"mode": "directory", "extensions": ["ass"]},
        {"extensions": ["mp*"]},
        {"extensions": ["*.ass"]},
        {"extensions": ["a.b"]},
        {"extensions": ["a/b"]},
        {"extensions": ["."]},
        {"extensions": [".ass"] * 33},
        {"extensions": ["a" * 33]},
    ],
)
def test_validate_parameters(data: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        PickRequest.model_validate({"mode": "file", "title": "选择文件", **data})


@pytest.mark.asyncio
@pytest.mark.parametrize(
    ("script", "message"),
    [
        ("print('malformed output')", "读取结果"),
        ("import sys; sys.stdout.buffer.write(bytes([255]))", "读取结果"),
        ('print(\'{"status":"cancelled","path":null}\'); raise SystemExit(8)', "stub failed"),
        ("print('x' * 70000)", "超过大小限制"),
        ("import sys; sys.stderr.write('x' * 70000)", "超过大小限制"),
    ],
)
async def test_failure_never_becomes_cancelled(script: str, message: str) -> None:
    with pytest.raises(PickerError, match=message) as failed:
        await NativePicker(StubAdapter(script)).pick(_criteria())
    assert failed.value.status_code == 503


@pytest.mark.asyncio
async def test_result_validation(tmp_path: Path) -> None:
    wrong_extension = tmp_path / "subtitle.txt"
    wrong_extension.touch()
    cases: list[tuple[Path, PickRequest, str]] = [
        (wrong_extension, _criteria(extensions=("ass",)), "扩展名不符"),
        (wrong_extension, _criteria("directory"), "路径类型不符"),
        (tmp_path, _criteria(), "路径类型不符"),
        (tmp_path / "not-found", _criteria(), "无法访问"),
    ]
    for path, request, message in cases:
        with pytest.raises(PickerError, match=message) as failed:
            await NativePicker(_report(str(path))).pick(request)
        assert failed.value.status_code == 503


@pytest.mark.asyncio
async def test_timeout_cleans_up_and_allows_immediate_next_pick() -> None:
    adapter = StubAdapter("import time; time.sleep(30)")
    picker = NativePicker(adapter, timeout=1)
    with pytest.raises(PickerError, match="超时") as timed_out:
        await picker.pick(_criteria())
    assert timed_out.value.status_code == 504
    adapter.script = _report(None).script
    adapter.args = _report(None).args
    assert (await picker.pick(_criteria())).status == "cancelled"


def _capture_processes(monkeypatch: pytest.MonkeyPatch) -> list[subprocess.Popen[bytes]]:
    processes: list[subprocess.Popen[bytes]] = []
    popen = subprocess.Popen

    def capture(args: list[str], **kwargs: Any) -> subprocess.Popen[bytes]:
        child = cast("subprocess.Popen[bytes]", popen(args, text=False, **kwargs))
        processes.append(child)
        return child

    monkeypatch.setattr(subprocess, "Popen", capture)
    return processes


async def _wait_until(condition: Callable[[], bool]) -> None:
    async with asyncio.timeout(5):
        while not condition():  # noqa: ASYNC110 - observe OS state in a separate process
            await asyncio.sleep(0.01)


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["disconnect", "cancel", "stop", "shutdown"])
async def test_shutdown_and_client_cancellation_reap_real_descendants(
    ending: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    processes = _capture_processes(monkeypatch)
    lock, ready, release = (tmp_path / name for name in ("tree.lock", "tree.ready", "tree.release"))
    wrapper = """
import subprocess, sys, time
subprocess.Popen([sys.executable, '-c', sys.argv[1], *sys.argv[2:]])
time.sleep(30)
"""
    descendant = """
from pathlib import Path
import sys, time
from app.platform_io import exclusive_file_lock
with exclusive_file_lock(Path(sys.argv[1])):
    Path(sys.argv[2]).touch()
    while not Path(sys.argv[3]).exists():
        time.sleep(0.01)
"""
    stub = StubAdapter(wrapper, (descendant, str(lock), str(ready), str(release)))
    picker = NativePicker(stub)
    monkeypatch.setattr(local_fs, "native_picker", picker)
    monkeypatch.setattr(launcher, "native_picker", picker)
    application = create_app(database_path=tmp_path / "unused.db")
    # Exercise Uvicorn's actual request-draining shutdown without opening a listener.
    server = launcher.BrowserServer(uvicorn.Config(application, lifespan="off"), None)
    server.config.load()
    server.lifespan = server.config.lifespan_class(server.config)
    await server.startup(sockets=[])
    incoming: asyncio.Queue[Message] = asyncio.Queue()
    incoming.put_nowait({"type": "http.request", "body": _criteria().model_dump_json().encode()})
    messages: list[Message] = []
    scope: Scope = {
        "type": "http",
        "method": "POST",
        "path": "/api/local-fs/pick",
        "scheme": "http",
        "query_string": b"",
        "headers": [(b"host", b"127.0.0.1"), (b"content-type", b"application/json")],
        "client": ("127.0.0.1", 50000),
        "server": ("127.0.0.1", 80),
    }

    async def send(message: Message) -> None:
        messages.append(message)

    pending = asyncio.create_task(application(scope, incoming.get, send))
    server.server_state.tasks.add(pending)
    pending.add_done_callback(server.server_state.tasks.discard)
    try:
        await _wait_until(ready.exists)
        with pytest.raises(PickerError) as conflict:
            await picker.pick(_criteria())
        assert conflict.value.status_code == 409
        if ending == "cancel":
            pending.cancel()
            with pytest.raises(asyncio.CancelledError):
                await pending
        else:
            if ending == "disconnect":
                incoming.put_nowait({"type": "http.disconnect"})
            elif ending == "shutdown":
                async with asyncio.timeout(5):
                    await server.shutdown(sockets=[])
            else:
                await picker.stop()
            async with asyncio.timeout(5):
                await pending
            assert messages[0]["type"] == "http.response.start"
            assert messages[0]["status"] == 499
        (process,) = processes
        assert process.returncode is not None and process.returncode != 0
        assert process.stdout is not None and process.stdout.closed
        assert process.stderr is not None and process.stderr.closed

        try:
            with exclusive_file_lock(lock):
                pass
        except FileLockError:
            pytest.fail("The descendant still owned resources after selection cleanup finished")
        stub.script, stub.args = _report(None).script, _report(None).args
        if ending == "shutdown":
            with pytest.raises(PickerError) as closed:
                await picker.pick(_criteria())
            assert closed.value.status_code == 503
        else:
            assert (await picker.pick(_criteria())).status == "cancelled"
    finally:
        release.touch()
        await picker.stop()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
async def test_stop_during_launch_keeps_slot_until_process_cleanup(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    processes = _capture_processes(monkeypatch)
    starting, continue_launch, cleaning, continue_cleanup = (Event() for _ in range(4))
    original = native_picker.process_tree

    @contextmanager
    def gated_tree(
        args: Sequence[str], *, env: Mapping[str, str] | None = None
    ) -> Generator[tuple[subprocess.Popen[bytes], Callable[[], bool]], None, None]:
        try:
            starting.set()
            assert continue_launch.wait(5)
            with original(args, env=env) as process:
                yield process
        finally:
            cleaning.set()
            assert continue_cleanup.wait(5)

    monkeypatch.setattr(native_picker, "process_tree", gated_tree)
    adapter = StubAdapter("import time; time.sleep(30)")
    picker = NativePicker(adapter)
    pending = asyncio.create_task(picker.pick(_criteria()))
    try:
        assert await asyncio.to_thread(starting.wait, 5)
        pending.cancel()
        await asyncio.sleep(0)
        continue_launch.set()
        assert await asyncio.to_thread(cleaning.wait, 5)
        assert not pending.done()
        with pytest.raises(PickerError) as conflict:
            await picker.pick(_criteria())
        assert conflict.value.status_code == 409
        assert len(processes) == 1 and processes[0].returncode is not None
        continue_cleanup.set()
        with pytest.raises(asyncio.CancelledError):
            await pending
        adapter.script, adapter.args = _report(None).script, _report(None).args
        assert (await picker.pick(_criteria())).status == "cancelled"
    finally:
        continue_launch.set()
        continue_cleanup.set()
        await picker.stop()
        await asyncio.gather(pending, return_exceptions=True)


@pytest.mark.asyncio
async def test_disconnect_wins_against_a_successful_result(tmp_path: Path) -> None:
    chosen = tmp_path / "chosen.ass"
    chosen.touch()
    finished = Event()

    class SelectedWhileDisconnecting(StubAdapter):
        def parse(
            self, command: PickerCommand, returncode: int, stdout: bytes, stderr: bytes
        ) -> str | None:
            result = super().parse(command, returncode, stdout, stderr)
            finished.set()
            return result

    async def disconnected() -> bool:
        return await asyncio.to_thread(finished.wait, 5)

    stub = _report(str(chosen))
    with pytest.raises(PickerError) as stopped:
        await NativePicker(SelectedWhileDisconnecting(stub.script, stub.args)).pick(
            _criteria(), disconnected
        )
    assert stopped.value.status_code == 499
