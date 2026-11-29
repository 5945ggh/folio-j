"""Select a local file or directory using one isolated native dialog per process."""

from __future__ import annotations

import asyncio
import os
import stat
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from pathlib import Path
from threading import Event, Lock
from time import monotonic
from typing import Annotated, Literal, Protocol

from pydantic import (
    BaseModel,
    ConfigDict,
    Field,
    StringConstraints,
    field_validator,
    model_validator,
)

from app.process_tree import output_descriptor, process_tree, read_available

PICKER_TIMEOUT = 600.0
_OUTPUT_LIMIT = 64 * 1024
_POLL_INTERVAL = 0.05
PickerMode = Literal["file", "directory"]
Extension = Annotated[
    str, StringConstraints(max_length=32, pattern=r"^\.?[A-Za-z0-9][A-Za-z0-9_+\-]*$")
]


class PickRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")

    mode: PickerMode
    title: str = Field(min_length=1, max_length=120, pattern=r"^[^\x00-\x1f\x7f]+$")
    initial_path: str | None = Field(default=None, max_length=4096, pattern=r"^[^\x00]*$")
    extensions: list[Extension] = Field(default_factory=list, max_length=32)

    @field_validator("extensions")
    @classmethod
    def normalize_extensions(cls, extensions: list[str]) -> list[str]:
        return list(dict.fromkeys(extension.removeprefix(".").lower() for extension in extensions))

    @model_validator(mode="after")
    def validate_mode(self) -> PickRequest:
        if self.mode == "directory" and self.extensions:
            raise ValueError("选择目录时不能限制扩展名")
        return self


class PickResult(BaseModel):
    status: Literal["selected", "cancelled"]
    path: str | None

    @model_validator(mode="after")
    def validate_status(self) -> PickResult:
        if self.status == "selected":
            if self.path is None or not Path(self.path).is_absolute():
                raise ValueError("已选择的路径必须是绝对路径")
        elif self.path is not None:
            raise ValueError("取消选择时不能返回路径")
        return self


class PickerError(Exception):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code


@dataclass(frozen=True, slots=True)
class PickerCommand:
    args: tuple[str, ...]
    env: dict[str, str] | None = None


class PickerAdapter(Protocol):
    """Translate dialog options and the tool's output. None means explicit dialog cancellation."""

    def command(
        self, mode: PickerMode, title: str, initial_directory: str | None, extensions: list[str]
    ) -> PickerCommand: ...

    def parse(
        self, command: PickerCommand, returncode: int, stdout: bytes, stderr: bytes
    ) -> str | None: ...


@dataclass(slots=True)
class _Selection:
    stopped: Event = field(default_factory=Event)
    finished: Event = field(default_factory=Event)


def _initial_directory(raw: str | None) -> str | None:
    if not raw:
        return None
    path = Path(raw)
    if not path.is_absolute():
        return None
    try:
        mode = path.stat().st_mode
        if stat.S_ISREG(mode):
            path = path.parent
        elif not stat.S_ISDIR(mode):
            return None
        if os.access(path, os.R_OK | os.X_OK):
            return str(path)
    except (OSError, ValueError):
        pass
    return None


def _checked_result(path: str | None, criteria: PickRequest) -> PickResult:
    if path is None:
        return PickResult(status="cancelled", path=None)
    candidate = Path(path)
    try:
        path.encode("utf-8")
        if not candidate.is_absolute():
            raise ValueError("expected an absolute path")
        mode = candidate.stat().st_mode
    except (OSError, ValueError) as exc:
        raise PickerError(503, "系统选择窗口返回了无法访问的路径。") from exc

    valid_kind = stat.S_ISREG(mode) if criteria.mode == "file" else stat.S_ISDIR(mode)
    if not valid_kind:
        raise PickerError(503, "系统选择窗口返回的路径类型不符。")
    if criteria.extensions and candidate.suffix.removeprefix(".").casefold() not in (
        criteria.extensions
    ):
        raise PickerError(503, "系统选择窗口返回的文件扩展名不符。")
    return PickResult(status="selected", path=path)


def _check_wait(stopped: Event, deadline: float) -> None:
    if stopped.is_set():
        raise PickerError(499, "系统选择请求已中止。")
    if monotonic() >= deadline:
        raise PickerError(504, "系统选择等待超时，请重新打开窗口。")


def _run(command: PickerCommand, stopped: Event, deadline: float) -> tuple[int, bytes, bytes]:
    _check_wait(stopped, deadline)
    with process_tree(command.args, env=command.env) as (process, has_exited):
        assert process.stdout is not None and process.stderr is not None
        descriptors = (output_descriptor(process.stdout), output_descriptor(process.stderr))
        output = (bytearray(), bytearray())
        exited = False
        while True:
            _check_wait(stopped, deadline)
            # Check exit before reading so an empty pipe can't race with the final write.
            exited = exited or has_exited()
            received_output = False
            for descriptor, buffer in zip(descriptors, output, strict=True):
                chunk = read_available(descriptor, min(4096, _OUTPUT_LIMIT - len(buffer) + 1))
                if chunk:
                    received_output = True
                    buffer.extend(chunk)
                    if len(buffer) > _OUTPUT_LIMIT:
                        raise PickerError(503, "系统选择窗口的输出超过大小限制。")
            if not received_output:
                if exited:
                    break
                stopped.wait(min(_POLL_INTERVAL, max(0, deadline - monotonic())))
    assert process.returncode is not None
    return process.returncode, bytes(output[0]), bytes(output[1])


class NativePicker:
    """Own the adapter, a process-wide selection slot, and cancellation through tree cleanup."""

    def __init__(self, adapter: PickerAdapter | None = None, *, timeout: float = PICKER_TIMEOUT):
        self._adapter = adapter
        self._timeout = timeout
        self._guard = Lock()
        self._active: _Selection | None = None
        self._shutting_down = False

    async def pick(
        self, criteria: PickRequest, is_disconnected: Callable[[], Awaitable[bool]] | None = None
    ) -> PickResult:
        selection = _Selection()
        deadline = monotonic() + self._timeout
        with self._guard:
            if self._shutting_down:
                raise PickerError(503, "应用正在关闭，无法打开系统选择窗口。")
            if self._active is not None:
                raise PickerError(409, "已有系统选择窗口打开，请先完成或取消")
            self._active = selection

        try:
            worker = asyncio.get_running_loop().run_in_executor(
                None, self._complete, criteria, selection, deadline
            )
        except BaseException:
            self._release(selection)
            raise
        # Even repeated task cancellation can only interrupt the waiter, not cleanup.
        # Observe background exceptions if the request no longer exists to receive them.
        worker.add_done_callback(_observe_worker)
        try:
            while True:
                await asyncio.wait({worker}, timeout=_POLL_INTERVAL)
                if selection.stopped.is_set() or (is_disconnected and await is_disconnected()):
                    raise PickerError(499, "系统选择请求已中止。")
                if worker.done():
                    return worker.result()
        finally:
            if not worker.done():
                selection.stopped.set()
                await asyncio.shield(asyncio.gather(worker, return_exceptions=True))

    def begin_shutdown(self) -> None:
        """Reject new picks and signal the active worker before server connection cleanup."""
        with self._guard:
            self._shutting_down = True
            if self._active is not None:
                self._active.stopped.set()

    async def stop(self) -> None:
        """Cancel and wait for the active operation, including its process-tree cleanup."""
        with self._guard:
            selection = self._active
            if selection is None:
                return
            selection.stopped.set()
        await asyncio.to_thread(selection.finished.wait)

    def _complete(
        self, criteria: PickRequest, selection: _Selection, deadline: float
    ) -> PickResult:
        try:
            _check_wait(selection.stopped, deadline)
            adapter = self._adapter
            if adapter is None:
                from app.services.native_picker_platforms import platform_adapter

                adapter = platform_adapter()
            command = adapter.command(
                criteria.mode,
                criteria.title,
                _initial_directory(criteria.initial_path),
                criteria.extensions,
            )
            if not command.args:
                raise ValueError("empty picker command")
            returncode, stdout, stderr = _run(command, selection.stopped, deadline)
            _check_wait(selection.stopped, deadline)
            result = _checked_result(adapter.parse(command, returncode, stdout, stderr), criteria)
            _check_wait(selection.stopped, deadline)
            return result
        except (OSError, ValueError) as exc:
            raise PickerError(503, "无法启动系统选择窗口或读取结果，请手动粘贴路径。") from exc
        finally:
            self._release(selection)

    def _release(self, selection: _Selection) -> None:
        with self._guard:
            self._active = None
            selection.finished.set()


def _observe_worker(worker: asyncio.Future[PickResult]) -> None:
    if not worker.cancelled():
        worker.exception()


native_picker = NativePicker()
