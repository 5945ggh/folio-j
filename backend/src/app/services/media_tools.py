"""Resolve local FFmpeg tools and probe their live capabilities off the event loop."""

from __future__ import annotations

import asyncio
import math
import os
import re
import shutil
import subprocess
import sys
from collections.abc import Awaitable, Callable
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from decimal import Decimal
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Literal, TypeVar

from fastapi import HTTPException
from pydantic import BaseModel, Field, ValidationError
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
from app.process_tree import output_descriptor, process_tree, read_available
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
    except BaseException:
        stopped.set()
        while not worker.done():
            try:
                await asyncio.shield(worker)
            except asyncio.CancelledError:
                continue
            except Exception:
                break
        if not worker.cancelled():
            worker.exception()
        raise


class _ProbeCancelled(Exception):
    pass


def check_media_cancelled(stopped: Event) -> None:
    if stopped.is_set():
        raise _ProbeCancelled


CommandStatus = Literal["available", "not_executable", "failed", "timed_out"]


@dataclass(frozen=True, slots=True)
class _CommandResult:
    status: CommandStatus
    message: str | None = None
    output: str = ""
    binary_output: bytes = b""


def _collect_output(
    process: subprocess.Popen[bytes],
    has_exited: Callable[[], bool],
    deadline: float,
    stopped: Event,
    binary: bool,
) -> _CommandResult:
    assert process.stdout is not None
    descriptor = output_descriptor(process.stdout)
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
        chunk = read_available(descriptor, min(4096, limit - len(output) + 1))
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

    stderr = subprocess.DEVNULL if binary else subprocess.STDOUT
    try:
        with process_tree((path, *arguments), stderr=stderr) as (process, has_exited):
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


def encoding_tools(
    settings: MediaToolSettings, stopped: Event, deadline: float
) -> tuple[str | None, frozenset[str] | None]:
    deadline = min(deadline, monotonic() + _PROBE_TIMEOUT)
    ffmpeg = _probe_tool("ffmpeg", settings.ffmpeg_path, None, deadline, stopped)
    encoders, _, _ = _probe_encoders(ffmpeg, deadline, stopped)
    path = ffmpeg.path if ffmpeg.status == "available" else None
    return path, frozenset(encoders) if encoders is not None else None


# Only containers supported by the video-import UI may demux a local input.
# Restricting protocols alone still permits playlist formats to open other files.
LOCAL_INPUT_OPTIONS = (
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


def is_matroska_format(name: str | None) -> bool:
    return not {"matroska", "webm"}.isdisjoint((name or "").split(","))


class _Container(BaseModel):
    format_name: str | None = None
    start_time: float | None = None
    duration: float | None = None

    def relative_duration_ms(self) -> int | None:
        seconds = self.duration
        if seconds is None:
            return None
        if is_matroska_format(self.format_name):
            if self.start_time is None:
                return None
            seconds -= self.start_time
        if not 0 <= seconds <= 2**53 / 1000:
            return None
        return round(seconds * 1000)


class _ProbeDocument(BaseModel):
    format: _Container
    streams: list[VideoStreamInfo] = Field(max_length=256)


def inspect_video(
    settings: MediaToolSettings, path: Path, stopped: Event, *, deadline: float = math.inf
) -> VideoProbeInfo:
    deadline = min(deadline, monotonic() + _PROBE_TIMEOUT)
    tool = _probe_tool("ffprobe", settings.ffprobe_path, settings.ffmpeg_path, deadline, stopped)
    if tool.status != "available" or not tool.path:
        unavailable = tool.status in ("missing", "not_executable")
        return VideoProbeInfo(status="unavailable" if unavailable else "failed")
    result = _run_command(
        tool.path,
        (
            *LOCAL_INPUT_OPTIONS,
            "-show_entries",
            "format=format_name,start_time,duration"
            ":stream=index,codec_type,codec_name,width,height,channels,pix_fmt,profile"
            ":stream_tags=language,title:stream_disposition=default,attached_pic",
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
            start = doc.format.start_time
            return VideoProbeInfo(
                status="available",
                format_name=doc.format.format_name,
                streams=doc.streams,
                start_time_ms=round(start * 1000)
                if start is not None and abs(start) <= 2**53 / 1000
                else None,
                duration_ms=doc.format.relative_duration_ms(),
            )
        except ValidationError:
            pass
    return VideoProbeInfo(status="failed")


class _ClipTiming(BaseModel):
    start_time: Decimal
    duration: Decimal


class _DecodedTrack(_ClipTiming):
    codec_type: Literal["video", "audio"]
    nb_read_frames: int = Field(gt=0)


class _DecodedClip(BaseModel):
    format: _ClipTiming
    streams: list[_DecodedTrack] = Field(min_length=1, max_length=2)


def verify_clip(
    settings: MediaToolSettings,
    path: Path,
    duration_ms: int,
    has_audio: bool,
    stopped: Event,
    deadline: float,
) -> bool:
    tool, _ = _locate_tool("ffprobe", settings.ffprobe_path, settings.ffmpeg_path)
    if tool is None or not _is_local_path(tool) or not _is_executable(tool):
        raise FileNotFoundError
    result = _run_command(
        str(tool),
        (
            *LOCAL_INPUT_OPTIONS,
            "-threads",
            "2",
            "-read_intervals",
            "%+1",
            "-count_frames",
            "-show_entries",
            "format=start_time,duration:stream=codec_type,start_time,duration,nb_read_frames",
            "-of",
            "json",
            "-i",
            str(path),
        ),
        deadline,
        stopped,
    )
    if result.status == "timed_out":
        raise TimeoutError
    if result.status != "available":
        return False
    try:
        clip = _DecodedClip.model_validate_json(result.output)
    except ValidationError:
        return False
    expected = Decimal(duration_ms) / 1000
    if clip.format.start_time != 0 or clip.format.duration != expected:
        return False
    if [track.codec_type for track in clip.streams] != (
        ["video", "audio"] if has_audio else ["video"]
    ):
        return False
    return all(track.start_time == 0 and track.duration == expected for track in clip.streams)


def video_thumbnail(settings: MediaToolSettings, path: Path, stopped: Event) -> bytes | None:
    deadline = monotonic() + _PROBE_TIMEOUT
    tool = _probe_tool("ffmpeg", settings.ffmpeg_path, None, deadline, stopped)
    if tool.status != "available" or not tool.path:
        return None
    result = _run_command(
        tool.path,
        (
            *LOCAL_INPUT_OPTIONS,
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
