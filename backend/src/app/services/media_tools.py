"""Resolve local FFmpeg tools and probe their live capabilities off the event loop."""

import asyncio
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Literal

from fastapi import HTTPException
from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession

from app.media_tools_models import MediaToolPreferences
from app.media_tools_schemas import (
    EncoderStatus,
    MediaToolPaths,
    MediaToolProbeResult,
    MediaToolSettings,
    MediaToolSettingsUpdate,
    MediaToolStatus,
    ToolSource,
    ToolStatus,
)
from app.platform_io import is_local_windows_drive

_PROBE_TIMEOUT = 10.0
_IDLE_TIMEOUT = 4.0
_OUTPUT_LIMIT = 256 * 1024
_ENCODER_LINE = re.compile(r"^\s*[VAS][A-Z.]{5}\s+([\w.-]+)(?:\s|$)", re.ASCII)


def _settings(row: MediaToolPreferences | None) -> MediaToolSettings:
    if row is None:
        return MediaToolSettings(ffmpeg_path=None, ffprobe_path=None, revision=0, updated_at=None)
    return MediaToolSettings(
        ffmpeg_path=row.ffmpeg_path,
        ffprobe_path=row.ffprobe_path,
        revision=row.revision,
        # SQLite's DATETIME stores the UTC timestamp without its offset.
        updated_at=row.updated_at.replace(tzinfo=UTC),
    )


async def get_settings(session: AsyncSession) -> MediaToolSettings:
    return _settings(await session.get(MediaToolPreferences, 1))


async def save_settings(session: AsyncSession, data: MediaToolSettingsUpdate) -> MediaToolSettings:
    async with session.begin():
        await session.execute(text("BEGIN IMMEDIATE"))
        row = await session.get(MediaToolPreferences, 1, populate_existing=True)
        current = _settings(row)
        if current.revision != data.revision:
            raise HTTPException(409, "媒体工具设置已更新，请读取最新设置后重试")
        if (current.ffmpeg_path, current.ffprobe_path) == (data.ffmpeg_path, data.ffprobe_path):
            return current
        if row is None:
            row = MediaToolPreferences(id=1)
            session.add(row)
        row.ffmpeg_path = data.ffmpeg_path
        row.ffprobe_path = data.ffprobe_path
        row.revision = current.revision + 1
        row.updated_at = datetime.now(UTC)
        return _settings(row)


async def probe_settings(
    session: AsyncSession,
    data: MediaToolPaths | None,
    is_disconnected: Callable[[], Awaitable[bool]],
) -> MediaToolProbeResult:
    paths: MediaToolPaths | MediaToolSettings
    if data is None:
        async with session.begin():
            paths = await get_settings(session)
    else:
        paths = data
    stopped = Event()
    worker = asyncio.create_task(
        asyncio.to_thread(_probe, paths.ffmpeg_path, paths.ffprobe_path, stopped)
    )
    try:
        while not worker.done():
            await asyncio.wait({worker}, timeout=0.1)
            if not worker.done() and await is_disconnected():
                raise HTTPException(499, "媒体工具探测已取消")
        return worker.result()
    finally:
        if not worker.done():
            stopped.set()
            with suppress(_ProbeCancelled):
                await asyncio.shield(worker)


class _ProbeCancelled(Exception):
    pass


CommandStatus = Literal["available", "not_executable", "failed", "timed_out"]


@dataclass(frozen=True, slots=True)
class _CommandResult:
    status: CommandStatus
    message: str | None = None
    output: str = ""


if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    _peek_pipe = ctypes.WinDLL("kernel32", use_last_error=True).PeekNamedPipe
    _peek_pipe.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
    ]
    _peek_pipe.restype = wintypes.BOOL

    def _read_available(descriptor: int, size: int) -> bytes:
        # Python 3.11 cannot set Windows pipes to nonblocking mode via os.set_blocking.
        available = wintypes.DWORD()
        handle = msvcrt.get_osfhandle(descriptor)
        if _peek_pipe(handle, None, 0, None, ctypes.byref(available), None):
            return os.read(descriptor, min(size, available.value)) if available.value else b""
        error = ctypes.get_last_error()
        if error in (109, 232):  # Writer closed the pipe.
            return b""
        raise ctypes.WinError(error)
else:

    def _read_available(descriptor: int, size: int) -> bytes:
        try:
            return os.read(descriptor, size)
        except BlockingIOError:
            return b""


def _collect_output(
    process: subprocess.Popen[bytes], deadline: float, stopped: Event
) -> _CommandResult:
    assert process.stdout is not None
    descriptor = process.stdout.fileno()
    if sys.platform != "win32":
        os.set_blocking(descriptor, False)
    output = bytearray()
    idle_deadline = monotonic() + _IDLE_TIMEOUT
    while True:
        if stopped.is_set():
            raise _ProbeCancelled
        now = monotonic()
        if now >= min(deadline, idle_deadline):
            return _CommandResult("timed_out", "探测超时，请检查可执行文件")

        # Poll before reading so an exit cannot race with an empty pipe read.
        code = process.poll()
        chunk = _read_available(descriptor, min(4096, _OUTPUT_LIMIT - len(output) + 1))
        if chunk:
            output.extend(chunk)
            if len(output) > _OUTPUT_LIMIT:
                return _CommandResult("failed", "探测输出超过大小限制")
            idle_deadline = monotonic() + _IDLE_TIMEOUT
            continue
        if code is not None:
            if code != 0:
                return _CommandResult("failed", f"工具退出，状态码 {code}")
            return _CommandResult("available", output=output.decode("utf-8", errors="replace"))
        stopped.wait(min(0.025, deadline - now, idle_deadline - now))


def _run_command(
    path: str, arguments: tuple[str, ...], deadline: float, stopped: Event
) -> _CommandResult:
    if stopped.is_set():
        raise _ProbeCancelled
    if monotonic() >= deadline:
        return _CommandResult("timed_out", "探测超时，请检查可执行文件")
    try:
        with subprocess.Popen(
            [path, *arguments],
            executable=path,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            shell=False,
            creationflags=subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0,
        ) as process:
            try:
                return _collect_output(process, deadline, stopped)
            finally:
                if process.poll() is None:
                    process.kill()
                # The Popen context waits for and reaps the child even after a failure.
    except PermissionError:
        return _CommandResult("not_executable", "无法执行此文件，请检查执行权限")
    except (OSError, ValueError):
        return _CommandResult("failed", "无法启动或读取此工具，请检查可执行文件")


def _is_local_path(path: Path) -> bool:
    return path.is_absolute() and (sys.platform != "win32" or is_local_windows_drive(path.anchor))


def _is_executable(path: Path) -> bool:
    # Windows can run .bat/.cmd through the system shell even with shell=False.
    if sys.platform == "win32" and path.suffix.lower() != ".exe":
        return False
    return path.is_file() and os.access(path, os.X_OK)


def _find_on_path(name: str) -> Path | None:
    # Pass each absolute candidate so Windows cannot implicitly search CWD.
    for directory in os.environ.get("PATH", os.defpath).split(os.pathsep):
        folder = Path(directory.strip('"') if sys.platform == "win32" else directory)
        if _is_local_path(folder):
            with suppress(OSError, ValueError):
                candidate = folder / name
                if shutil.which(str(candidate)) is not None and candidate.is_file():
                    return candidate
    return None


def _locate_tool(
    tool: Literal["ffmpeg", "ffprobe"], custom_path: str | None, sibling_for: str | None
) -> tuple[Path | None, ToolSource]:
    if custom_path is not None:
        return Path(custom_path), "custom"
    name = f"{tool}.exe" if sys.platform == "win32" else tool
    if sibling_for is not None:
        directory = Path(sibling_for).parent
        if _is_local_path(directory):
            sibling = directory / name
            with suppress(OSError, ValueError):
                if _is_executable(sibling):
                    return sibling, "sibling"
    return _find_on_path(name), "path"


def _probe_tool(
    tool: Literal["ffmpeg", "ffprobe"],
    custom_path: str | None,
    sibling_for: str | None,
    deadline: float,
    stopped: Event,
) -> MediaToolStatus:
    if stopped.is_set():
        raise _ProbeCancelled
    path, source = _locate_tool(tool, custom_path, sibling_for)
    status: ToolStatus = "missing"
    message = "未找到可执行文件"
    version = None
    if path is not None:
        try:
            if not _is_local_path(path):
                status, message = "not_executable", "请选择本机磁盘上的可执行文件"
            elif _is_executable(path):
                command = _run_command(str(path), ("-version",), deadline, stopped)
                status, message = command.status, command.message
                if status == "available":
                    version = next(
                        (
                            line
                            for line in command.output.splitlines()
                            if line.startswith(f"{tool} version ")
                        ),
                        None,
                    )
                    if version is None:
                        status, message = "failed", f"输出中未找到 {tool} 版本"
                    else:
                        version = "".join(char for char in version[:512] if char.isprintable())
            elif path.exists():
                status, message = "not_executable", "请选择可执行文件并检查执行权限"
        except (OSError, ValueError):
            status, message = "not_executable", "无法访问此文件，请检查路径与权限"
    return MediaToolStatus(
        path=str(path) if path is not None else None,
        source=source,
        status=status,
        version=version,
        message=message,
    )


def _probe_encoders(
    ffmpeg: MediaToolStatus, deadline: float, stopped: Event
) -> tuple[list[str] | None, EncoderStatus, str | None]:
    if ffmpeg.status != "available" or ffmpeg.path is None:
        return None, "unavailable", None
    result = _run_command(ffmpeg.path, ("-hide_banner", "-encoders"), deadline, stopped)
    if result.status != "available":
        status = "timed_out" if result.status == "timed_out" else "failed"
        return None, status, result.message
    lines = result.output.splitlines()
    if "Encoders:" not in lines:
        return None, "failed", "输出中未找到编码器列表"
    encoders = {match[1] for line in lines if (match := _ENCODER_LINE.match(line))}
    return sorted(encoders), "available", None


def _probe(
    ffmpeg_path: str | None, ffprobe_path: str | None, stopped: Event
) -> MediaToolProbeResult:
    deadline = monotonic() + _PROBE_TIMEOUT
    ffmpeg = _probe_tool("ffmpeg", ffmpeg_path, None, deadline, stopped)
    ffprobe = _probe_tool("ffprobe", ffprobe_path, ffmpeg_path, deadline, stopped)
    encoders, encoder_status, encoder_message = _probe_encoders(ffmpeg, deadline, stopped)
    available = set(encoders or ())
    remux_ready = ffprobe.status == "available" and "aac" in available
    return MediaToolProbeResult(
        ffmpeg=ffmpeg,
        ffprobe=ffprobe,
        encoders=encoders,
        encoder_status=encoder_status,
        encoder_message=encoder_message,
        mkv_remux_ready=remux_ready,
        video_transcode_ready=remux_ready and "libx264" in available,
        audio_clip_ready="libmp3lame" in available,
        frame_capture_ready="mjpeg" in available,
    )
