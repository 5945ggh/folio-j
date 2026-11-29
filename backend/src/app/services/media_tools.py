"""Resolve local FFmpeg tools and probe their live capabilities off the event loop."""

from __future__ import annotations

import asyncio
import math
import os
import re
import select
import shutil
import signal
import subprocess
import sys
from collections.abc import Awaitable, Callable, Generator
from contextlib import closing, contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Literal, TypeVar

from fastapi import HTTPException
from pydantic import BaseModel, Field, ValidationError
from sqlalchemy import delete, text
from sqlalchemy import select as sql_select
from sqlalchemy.ext.asyncio import AsyncSession

from app.material_models import Material, MaterialCover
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
from app.video_schemas import VideoProbeInfo, VideoStreamInfo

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
        if current.ffmpeg_path != data.ffmpeg_path:
            await session.execute(
                delete(MaterialCover).where(
                    MaterialCover.material_id.in_(
                        sql_select(Material.id).where(Material.material_type == "video")
                    ),
                    MaterialCover.media_type.is_(None),
                )
            )
        return _settings(row)


async def probe_settings(
    session: AsyncSession,
    data: MediaToolPaths | None,
    is_disconnected: Callable[[], Awaitable[bool]],
    *,
    expected_revision: int | None = None,
) -> MediaToolProbeResult:
    paths: MediaToolPaths | MediaToolSettings
    if data is None:
        async with session.begin():
            paths = await get_settings(session)
        if expected_revision is not None and paths.revision != expected_revision:
            raise HTTPException(409, "媒体工具设置已更新，请读取最新设置后重新检测")
    else:
        paths = data
    return await media_work(
        lambda stopped: _probe(paths.ffmpeg_path, paths.ffprobe_path, stopped), is_disconnected
    )


_T = TypeVar("_T")


async def media_work(
    operation: Callable[[Event], _T], is_disconnected: Callable[[], Awaitable[bool]] | None = None
) -> _T:
    """Run a bounded native process in a worker; stop and reap it on disconnect."""
    stopped = Event()
    worker = asyncio.create_task(asyncio.to_thread(operation, stopped))
    try:
        while not worker.done():
            await asyncio.wait({worker}, timeout=0.1)
            if not worker.done() and is_disconnected and await is_disconnected():
                raise HTTPException(499, "媒体操作已取消")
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
    binary_output: bytes = b""


if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    from app.windows_process import start_job_process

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


@contextmanager
def _start_probe_process(
    start: Callable[[int], subprocess.Popen[bytes]],
) -> Generator[subprocess.Popen[bytes], None, None]:
    if sys.platform == "win32":
        with start_job_process(start) as process:
            yield process
    else:
        with start(0) as process:
            try:
                yield process
            finally:
                # The unreaped group leader keeps its PID reserved through cleanup.
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                except PermissionError:
                    # macOS can report EPERM for an exited but unreaped leader.
                    # Confirm the group is gone after reaping, using signal zero.
                    if sys.platform != "darwin" or process.poll() is None:
                        raise
                    with suppress(ProcessLookupError):
                        os.killpg(process.pid, 0)
                        raise


@contextmanager
def _watch_process_exit(
    process: subprocess.Popen[bytes],
) -> Generator[Callable[[], bool], None, None]:
    if sys.platform == "win32":
        yield lambda: process.poll() is not None
    elif sys.platform == "darwin":
        # Python 3.11 on macOS has no os.waitid. kqueue also observes exit
        # without reaping the process and releasing its PID for reuse.
        with closing(select.kqueue()) as queue:
            event = select.kevent(
                process.pid, filter=select.KQ_FILTER_PROC, fflags=select.KQ_NOTE_EXIT
            )
            try:
                queue.control([event], 0, 0)
            except ProcessLookupError:
                yield lambda: True
            else:
                yield lambda: bool(queue.control(None, 1, 0))
    else:
        flags = os.WEXITED | os.WNOHANG | os.WNOWAIT
        yield lambda: os.waitid(os.P_PID, process.pid, flags) is not None


def _collect_output(
    process: subprocess.Popen[bytes],
    has_exited: Callable[[], bool],
    deadline: float,
    stopped: Event,
    binary: bool,
) -> _CommandResult:
    assert process.stdout is not None
    descriptor = process.stdout.fileno()
    if sys.platform != "win32":
        os.set_blocking(descriptor, False)
    limit = 1024 * 1024 if binary else _OUTPUT_LIMIT
    output = bytearray()
    idle_deadline = monotonic() + _IDLE_TIMEOUT
    exited = False
    while True:
        if stopped.is_set():
            raise _ProbeCancelled
        now = monotonic()
        if now >= min(deadline, idle_deadline):
            return _CommandResult("timed_out", "探测超时，请检查可执行文件")

        # Poll before reading so an exit cannot race with an empty pipe read.
        exited = exited or has_exited()
        chunk = _read_available(descriptor, min(4096, limit - len(output) + 1))
        if chunk:
            output.extend(chunk)
            if len(output) > limit:
                return _CommandResult("failed", "探测输出超过大小限制")
            idle_deadline = monotonic() + _IDLE_TIMEOUT
            continue
        if exited:
            if binary:
                return _CommandResult("available", binary_output=bytes(output))
            return _CommandResult("available", output=output.decode("utf-8", errors="replace"))
        stopped.wait(min(0.025, deadline - now, idle_deadline - now))


def _run_command(
    path: str, arguments: tuple[str, ...], deadline: float, stopped: Event, *, binary: bool = False
) -> _CommandResult:
    if stopped.is_set():
        raise _ProbeCancelled
    if monotonic() >= deadline:
        return _CommandResult("timed_out", "探测超时，请检查可执行文件")

    def start(creationflags: int) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            [path, *arguments],
            executable=path,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL if binary else subprocess.STDOUT,
            shell=False,
            start_new_session=sys.platform != "win32",
            creationflags=creationflags,
        )

    try:
        with _start_probe_process(start) as process, _watch_process_exit(process) as has_exited:
            result = _collect_output(process, has_exited, deadline, stopped, binary)
        if result.status == "available" and process.returncode != 0:
            return _CommandResult("failed", f"工具退出，状态码 {process.returncode}")
        return result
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


# Only containers supported by the video-import UI may demux a local input.
# Restricting protocols alone still permits playlist formats to open other files.
_INPUT_OPTIONS = (
    "-v",
    "error",
    "-protocol_whitelist",
    "file",
    "-format_whitelist",
    "matroska,webm,mov,mp4,m4a,3gp,3g2,mj2",
    "-probesize",
    "5000000",
    "-analyzeduration",
    "5000000",
)


class _Container(BaseModel):
    format_name: str | None = None
    duration: float | None = None


class _ProbeDocument(BaseModel):
    format: _Container
    streams: list[VideoStreamInfo] = Field(max_length=256)


def inspect_video(settings: MediaToolSettings, path: Path, stopped: Event) -> VideoProbeInfo:
    deadline = monotonic() + _PROBE_TIMEOUT
    tool = _probe_tool("ffprobe", settings.ffprobe_path, settings.ffmpeg_path, deadline, stopped)
    if tool.status != "available" or not tool.path:
        return VideoProbeInfo(status="unavailable" if tool.status == "missing" else "failed")
    result = _run_command(
        tool.path,
        (
            *_INPUT_OPTIONS,
            "-show_entries",
            "format=format_name,duration:stream=index,codec_type,codec_name,width,height,channels",
            "-of",
            "json",
            "-i",
            str(path),
        ),
        deadline,
        stopped,
    )
    if result.status == "available":
        try:
            doc = _ProbeDocument.model_validate_json(result.output)
            seconds = doc.format.duration
            duration_ms = (
                round(seconds * 1000)
                if seconds is not None and math.isfinite(seconds) and 0 <= seconds <= 2**53 / 1000
                else None
            )
            return VideoProbeInfo(
                status="available",
                format_name=doc.format.format_name,
                streams=doc.streams,
                duration_ms=duration_ms,
            )
        except ValidationError:
            pass
    return VideoProbeInfo(status="failed")


def video_thumbnail(settings: MediaToolSettings, path: Path, stopped: Event) -> bytes | None:
    deadline = monotonic() + _PROBE_TIMEOUT
    tool = _probe_tool("ffmpeg", settings.ffmpeg_path, None, deadline, stopped)
    if tool.status != "available" or not tool.path:
        return None
    result = _run_command(
        tool.path,
        (
            *_INPUT_OPTIONS,
            "-nostdin",
            "-threads",
            "1",
            "-i",
            str(path),
            "-map",
            "0:v:0",
            "-an",
            "-sn",
            "-dn",
            "-frames:v",
            "1",
            "-vf",
            "scale=480:480:force_original_aspect_ratio=decrease",
            "-c:v",
            "mjpeg",
            "-threads",
            "1",
            "-f",
            "image2pipe",
            "pipe:1",
        ),
        deadline,
        stopped,
        binary=True,
    )
    return result.binary_output if result.status == "available" else None
