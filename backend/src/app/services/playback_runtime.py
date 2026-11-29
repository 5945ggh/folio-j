"""Prepare local playback proxies and retain them while responses are streaming."""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import os
import re
import stat
import subprocess
from collections import OrderedDict
from collections.abc import Awaitable, Callable, Iterable
from contextlib import suppress
from dataclasses import dataclass, field, replace
from pathlib import Path
from threading import Event
from time import monotonic
from typing import Literal
from weakref import WeakValueDictionary

from fastapi import HTTPException

from app.ids import ALPHABET, new_ulid
from app.media_cache import (
    MEDIA_CACHE_FILE,
    MEDIA_CACHE_TEMPORARY_FILE,
    initialize_media_cache_directory,
    media_cache_directory,
)
from app.process_tree import output_descriptor, process_tree, read_available
from app.services.media_tools import _INPUT_OPTIONS  # pyright: ignore[reportPrivateUsage]
from app.services.playback_decision import PlaybackDecision, build_playback_arguments
from app.services.video_files import stable_video_file
from app.video_schemas import PlaybackProfile, PlaybackStage

_LOGGER = logging.getLogger(__name__)
_MATERIAL_ID = rf"[{ALPHABET}]{{26}}"
_MAX_SETTLED_JOBS = 128
_MAX_PROGRESS_LINE = 4096
_CACHE_RETENTION_SECONDS = 30.0
_REMOVAL_RETRY_SECONDS = 1.0
_MAX_REMOVAL_ATTEMPTS = 3
DEFAULT_PLAYBACK_CACHE_BYTES = 2 * 1024**3

PlaybackJobStatus = Literal["preparing", "ready", "failed", "cancelled"]
PlaybackFailureReason = Literal[
    "source_changed", "timed_out", "ffmpeg_failed", "cache_failed", "cancelled"
]


def playback_cache_key(material_id: str, fingerprint: str, decision: PlaybackDecision) -> str:
    if decision.mode != "proxy" or decision.profile is None or decision.video_stream_index is None:
        raise ValueError("只有代理播放决策可以生成缓存键")
    identity = (
        material_id,
        fingerprint,
        decision.video_stream_index,
        decision.selected_audio_stream,
        decision.profile,
    )
    return hashlib.sha256(json.dumps(identity, separators=(",", ":")).encode("ascii")).hexdigest()


@dataclass(frozen=True, slots=True)
class PlaybackJobSnapshot:
    material_id: str
    job_id: str
    cache_key: str
    profile: PlaybackProfile
    status: PlaybackJobStatus
    stage: PlaybackStage | None = None
    progress: float | None = None
    reason: PlaybackFailureReason | None = None


@dataclass(frozen=True, slots=True)
class _CacheKey:
    material_id: str
    digest: str

    @property
    def name(self) -> str:
        return f"{self.material_id}__{self.digest}.mp4"


@dataclass(slots=True)
class _CacheEntry:
    size: int
    identity: tuple[int, int]
    job_id: str | None = None
    leases: int = 0
    invalidated: bool = False
    retained_until: float = 0.0
    removal_failures: int = 0
    removal_retry_at: float = 0.0
    released: asyncio.Event = field(default_factory=asyncio.Event)
    removing: asyncio.Task[bool] | None = None


@dataclass(slots=True)
class PlaybackLease:
    path: Path
    identity: tuple[int, int]
    size: int
    _release: Callable[[], None] | None

    def release(self) -> None:
        """Release the lease on the same event loop that acquired it."""
        if self._release is not None:
            release, self._release = self._release, None
            release()


@dataclass(slots=True)
class _Job:
    snapshot: PlaybackJobSnapshot
    stopped: Event = field(default_factory=Event)
    task: asyncio.Task[None] | None = None


class _PreparationFailed(Exception):
    def __init__(self, reason: PlaybackFailureReason) -> None:
        super().__init__(reason)
        self.reason: PlaybackFailureReason = reason


class VideoPlaybackRuntime:
    """Per-application job supervision, disk cache and leases on one event loop."""

    def __init__(
        self,
        database_path: Path,
        *,
        max_cache_bytes: int = DEFAULT_PLAYBACK_CACHE_BYTES,
        idle_timeout: float = 60,
        total_timeout: float = 6 * 60 * 60,
    ) -> None:
        if max_cache_bytes < 0 or any(
            not math.isfinite(timeout) or timeout <= 0 for timeout in (idle_timeout, total_timeout)
        ):
            raise ValueError("视频播放缓存容量不能为负数，超时必须为正数")
        self._directory = media_cache_directory(database_path)
        self._max_cache_bytes = max_cache_bytes
        self._idle_timeout = idle_timeout
        self._total_timeout = total_timeout
        self._semaphore = asyncio.Semaphore(1)
        self._material_locks: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()
        self._cache: OrderedDict[_CacheKey, _CacheEntry] = OrderedDict()
        self._cache_bytes = 0
        self._pending: dict[_CacheKey, _Job] = {}
        self._jobs: OrderedDict[str, PlaybackJobSnapshot] = OrderedDict()
        self._removals: set[asyncio.Task[bool]] = set()
        self._startup: asyncio.Task[None] | None = None
        self._available = False
        self._closed = False
        self._expiry: asyncio.TimerHandle | None = None

    async def start(self) -> None:
        """Recover complete entries and remove interrupted preparations."""
        if self._closed:
            return
        if self._startup is None:
            self._startup = asyncio.create_task(self._recover_cache())
        try:
            await asyncio.shield(self._startup)
        except asyncio.CancelledError:
            await self._startup
            raise

    async def _recover_cache(self) -> None:
        try:
            entries = await asyncio.to_thread(_scan_cache, self._directory)
        except OSError:
            _LOGGER.warning("无法初始化视频播放缓存")
            return
        if self._closed:
            return
        for key, entry in entries:
            self._cache[key] = entry
            self._cache_bytes += entry.size
        self._available = True
        await self._wait(self._maintain())

    def validate_source(self, path: Path) -> None:
        """Keep managed proxy files out of persistent video bindings."""
        try:
            source = path.resolve(strict=True)
            cache_directory = self._directory.resolve()
        except (OSError, RuntimeError) as exc:
            raise HTTPException(422, "无法确认本机视频文件路径") from exc
        if source.is_relative_to(cache_directory):
            raise HTTPException(422, "请选择播放缓存目录之外的视频文件，或先将视频复制到其他位置")

    def material_lock(self, material_id: str) -> asyncio.Lock:
        """Serialize request admission against invalidation for the same material."""
        lock = self._material_locks.get(material_id)
        if lock is None:
            lock = asyncio.Lock()
            self._material_locks[material_id] = lock
        return lock

    def cached(
        self, material_id: str, fingerprint: str, decision: PlaybackDecision
    ) -> PlaybackJobSnapshot | None:
        profile = decision.profile
        if self._closed or profile is None:
            return None
        key = _CacheKey(material_id, playback_cache_key(material_id, fingerprint, decision))
        entry = self._find(key)
        if entry is None:
            return None
        self._retain(entry)
        self._cache.move_to_end(key)
        if entry.job_id is None:
            entry.job_id = new_ulid()
        return PlaybackJobSnapshot(
            material_id, entry.job_id, key.digest, profile, "ready", progress=1
        )

    async def prepare(
        self,
        material_id: str,
        path: Path,
        fingerprint: str,
        decision: PlaybackDecision,
        ffmpeg_path: str,
        duration_ms: int | None,
    ) -> PlaybackJobSnapshot:
        """Reuse an existing proxy or enqueue one shared conversion for its identity."""
        profile = decision.profile
        if profile is None or re.fullmatch(_MATERIAL_ID, material_id) is None:
            raise ValueError("视频播放代理需要有效的材料 ID 和输出配置")
        cached = self.cached(material_id, fingerprint, decision)
        if cached is not None:
            self._remember(cached)
            return cached
        key = _CacheKey(material_id, playback_cache_key(material_id, fingerprint, decision))
        current = self._pending.get(key)
        if current is not None:
            return current.snapshot
        job_id = new_ulid()
        if not self._available or self._closed:
            failed = PlaybackJobSnapshot(
                material_id, job_id, key.digest, profile, "failed", reason="cache_failed"
            )
            self._remember(failed)
            return failed
        queued = PlaybackJobSnapshot(
            material_id,
            job_id,
            key.digest,
            profile,
            "preparing",
            "queued",
            0 if duration_ms is not None and duration_ms > 0 else None,
        )
        job = _Job(queued)
        self._pending[key] = job
        job.task = asyncio.create_task(
            self._prepare(key, job, path, fingerprint, decision, ffmpeg_path, duration_ms)
        )
        return queued

    def snapshot(self, material_id: str, job_id: str) -> PlaybackJobSnapshot | None:
        for job in self._pending.values():
            if job.snapshot.job_id == job_id and job.snapshot.material_id == material_id:
                return job.snapshot
        snapshot = self._jobs.get(job_id)
        if snapshot is None or snapshot.material_id != material_id:
            return None
        if snapshot.status == "ready":
            entry = self._find(_CacheKey(material_id, snapshot.cache_key))
            if entry is None:
                return replace(snapshot, status="failed", progress=None, reason="cache_failed")
            self._retain(entry)
        return snapshot

    async def cancel(self, material_id: str, job_id: str) -> PlaybackJobSnapshot | None:
        snapshot = self.snapshot(material_id, job_id)
        if snapshot is not None and snapshot.status == "preparing":
            key = _CacheKey(material_id, snapshot.cache_key)
            job = self._pending[key]
            task = self._stop(key, job)
            await self._wait((task,))
            return job.snapshot
        return snapshot

    def acquire(self, material_id: str, cache_key: str) -> PlaybackLease | None:
        """Pin a regular cache file until the response finishes or disconnects."""
        if self._closed:
            return None
        key = _CacheKey(material_id, cache_key)
        entry = self._find(key)
        if entry is None:
            return None
        entry.leases += 1
        entry.released.clear()
        self._cache.move_to_end(key)

        def release() -> None:
            entry.leases -= 1
            if entry.leases == 0:
                entry.released.set()
                if entry.invalidated:
                    self._schedule_removal(key, entry)
                elif not self._closed:
                    # Keep the URL usable while a browser schedules the next range.
                    self._retain(entry)
                    self._maintain()

        return PlaybackLease(self._directory / key.name, entry.identity, entry.size, release)

    async def invalidate_material(self, material_id: str) -> None:
        """Stop pending work and remove matching proxies after their leases end."""
        async with self.material_lock(material_id):
            await self.invalidate_material_locked(material_id)

    async def invalidate_material_locked(self, material_id: str) -> None:
        """Invalidate committed changes with the caller's material lock still held."""
        pending = [
            self._stop(key, job)
            for key, job in tuple(self._pending.items())
            if key.material_id == material_id
        ]
        for key, entry in self._cache.items():
            if key.material_id == material_id:
                entry.invalidated = True
        await self._wait([*pending, *self._maintain()])

    async def close(self) -> None:
        self._closed = True
        if self._expiry is not None:
            self._expiry.cancel()
            self._expiry = None
        pending = [self._stop(key, job) for key, job in tuple(self._pending.items())]
        if self._startup is not None:
            pending.append(self._startup)
        try:
            await self._wait(pending)
        finally:
            await self._wait(self._removals)

    def _find(self, key: _CacheKey) -> _CacheEntry | None:
        entry = self._cache.get(key)
        if entry is None or entry.invalidated:
            return None
        try:
            info = (self._directory / key.name).lstat()
            if (
                stat.S_ISREG(info.st_mode)
                and (info.st_dev, info.st_ino) == entry.identity
                and info.st_size == entry.size
            ):
                return entry
        except OSError:
            pass
        entry.invalidated = True
        self._maintain()
        return None

    def _remember(self, snapshot: PlaybackJobSnapshot) -> None:
        self._jobs[snapshot.job_id] = snapshot
        self._jobs.move_to_end(snapshot.job_id)
        if len(self._jobs) > _MAX_SETTLED_JOBS:
            self._jobs.popitem(last=False)

    def _stop(self, key: _CacheKey, job: _Job) -> asyncio.Task[None]:
        job.stopped.set()
        task = job.task
        assert task is not None
        if job.snapshot.stage == "queued":
            self._settle(key, job, "cancelled", "cancelled")
            task.cancel()
        return task

    def _settle(
        self,
        key: _CacheKey,
        job: _Job,
        status: PlaybackJobStatus,
        reason: PlaybackFailureReason | None = None,
    ) -> None:
        if self._pending.get(key) is job:
            self._pending.pop(key)
            job.snapshot = replace(
                job.snapshot,
                status=status,
                stage=None,
                progress=1 if status == "ready" else job.snapshot.progress,
                reason=reason,
            )
            self._remember(job.snapshot)

    @staticmethod
    def _retain(entry: _CacheEntry) -> None:
        entry.retained_until = monotonic() + _CACHE_RETENTION_SECONDS

    def _maintain(self) -> list[asyncio.Task[bool]]:
        # Publish unavailability before handing filesystem removal to a worker.
        if self._expiry is not None:
            self._expiry.cancel()
            self._expiry = None
        remaining = self._cache_bytes
        tasks: list[asyncio.Task[bool]] = []
        now = monotonic()
        deadlines: list[float] = []

        def remove(key: _CacheKey, entry: _CacheEntry) -> None:
            nonlocal remaining
            entry.invalidated = True
            remaining -= entry.size
            tasks.append(self._schedule_removal(key, entry))

        for key, entry in self._cache.items():
            if entry.invalidated and not entry.leases:
                if entry.removal_failures >= _MAX_REMOVAL_ATTEMPTS:
                    continue
                if entry.removal_retry_at > now:
                    remaining -= entry.size
                    deadlines.append(entry.removal_retry_at)
                else:
                    remove(key, entry)
        for key, entry in self._cache.items():
            if remaining <= self._max_cache_bytes:
                break
            if not entry.invalidated and not entry.leases and entry.retained_until <= now:
                remove(key, entry)
        if remaining > self._max_cache_bytes and not self._closed:
            deadlines.extend(
                entry.retained_until
                for entry in self._cache.values()
                if not entry.invalidated and not entry.leases and entry.retained_until > now
            )
        if deadlines and not self._closed:
            self._expiry = asyncio.get_running_loop().call_later(
                min(deadlines) - now, self._maintain
            )
        return tasks

    def _schedule_removal(self, key: _CacheKey, entry: _CacheEntry) -> asyncio.Task[bool]:
        task = entry.removing
        if task is None:
            task = asyncio.create_task(self._remove(key, entry))
            entry.removing = task
            self._removals.add(task)
            task.add_done_callback(self._removals.discard)
        return task

    async def _remove(self, key: _CacheKey, entry: _CacheEntry) -> bool:
        try:
            path = self._directory / key.name
            await asyncio.to_thread(path.unlink, missing_ok=True)
        except OSError:
            _LOGGER.warning("无法清理视频播放缓存文件")
            entry.removal_failures += 1
            entry.removal_retry_at = monotonic() + _REMOVAL_RETRY_SECONDS
            return False
        else:
            self._cache.pop(key)
            self._cache_bytes -= entry.size
            return True
        finally:
            entry.removing = None
            if entry.removal_failures and not self._closed:
                self._maintain()

    @staticmethod
    async def _wait(tasks: Iterable[Awaitable[object]]) -> None:
        pending = tuple(tasks)
        if pending:
            draining = asyncio.gather(*pending, return_exceptions=True)
            try:
                await asyncio.shield(draining)
            except asyncio.CancelledError:
                await draining
                raise

    async def _prepare(
        self,
        key: _CacheKey,
        job: _Job,
        path: Path,
        fingerprint: str,
        decision: PlaybackDecision,
        ffmpeg_path: str,
        duration_ms: int | None,
    ) -> None:
        final_path = self._directory / key.name
        try:
            old = self._cache.get(key)
            if old is not None:
                if old.leases:
                    await old.released.wait()
                # An explicit retry starts a fresh cleanup attempt; ordinary LRU
                # maintenance must still honor the entry's backoff and attempt limit.
                old.removal_failures = 0
                old.removal_retry_at = 0
                removal = self._schedule_removal(key, old)
                if not await asyncio.shield(removal):
                    raise _PreparationFailed("cache_failed")
            async with self._semaphore:
                stage = "remuxing" if job.snapshot.profile == "remux_aac" else "transcoding"
                job.snapshot = replace(job.snapshot, stage=stage)
                entry = await self._convert(
                    job, path, fingerprint, decision, ffmpeg_path, duration_ms, final_path
                )
                if job.stopped.is_set():
                    with suppress(OSError):
                        await asyncio.to_thread(final_path.unlink, missing_ok=True)
                    raise _PreparationFailed("cancelled")
                self._cache[key] = entry
                self._cache_bytes += entry.size
                self._retain(entry)
                self._maintain()
                self._settle(key, job, "ready")
        except _PreparationFailed as exc:
            reason: PlaybackFailureReason = "cancelled" if job.stopped.is_set() else exc.reason
            self._settle(key, job, "cancelled" if reason == "cancelled" else "failed", reason)
        except asyncio.CancelledError:
            self._settle(key, job, "cancelled", "cancelled")
            raise

    async def _convert(
        self,
        job: _Job,
        path: Path,
        fingerprint: str,
        decision: PlaybackDecision,
        ffmpeg_path: str,
        duration_ms: int | None,
        final_path: Path,
    ) -> _CacheEntry:
        loop = asyncio.get_running_loop()

        def report_progress(progress: float) -> None:
            loop.call_soon_threadsafe(update_progress, progress)

        def update_progress(progress: float) -> None:
            if not job.stopped.is_set():
                job.snapshot = replace(job.snapshot, progress=progress)

        def report_finalizing() -> None:
            loop.call_soon_threadsafe(update_stage)

        def update_stage() -> None:
            if not job.stopped.is_set():
                job.snapshot = replace(job.snapshot, stage="finalizing")

        worker = asyncio.create_task(
            asyncio.to_thread(
                _convert_video,
                ffmpeg_path,
                decision,
                path,
                fingerprint,
                final_path,
                job.snapshot.job_id,
                duration_ms,
                self._idle_timeout,
                self._total_timeout,
                job.stopped,
                report_progress,
                report_finalizing,
            )
        )
        try:
            return await asyncio.shield(worker)
        except asyncio.CancelledError:
            job.stopped.set()
            with suppress(_PreparationFailed):
                await worker
                with suppress(OSError):
                    await asyncio.to_thread(final_path.unlink, missing_ok=True)
            raise


def _scan_cache(directory: Path) -> list[tuple[_CacheKey, _CacheEntry]]:
    initialize_media_cache_directory(directory)
    recovered: list[tuple[int, _CacheKey, _CacheEntry]] = []
    for path in directory.iterdir():
        try:
            info = path.lstat()
            if MEDIA_CACHE_TEMPORARY_FILE.fullmatch(path.name) and (
                stat.S_ISREG(info.st_mode) or stat.S_ISLNK(info.st_mode)
            ):
                path.unlink(missing_ok=True)
                continue
        except OSError:
            continue
        match = MEDIA_CACHE_FILE.fullmatch(path.name)
        if match is not None and stat.S_ISREG(info.st_mode) and info.st_size > 0:
            key = _CacheKey(match["material_id"], match["digest"])
            entry = _CacheEntry(info.st_size, (info.st_dev, info.st_ino))
            recovered.append((max(info.st_atime_ns, info.st_mtime_ns), key, entry))
    recovered.sort(key=lambda item: item[0])
    return [(key, entry) for _, key, entry in recovered]


def _convert_video(
    ffmpeg_path: str,
    decision: PlaybackDecision,
    path: Path,
    fingerprint: str,
    final_path: Path,
    job_id: str,
    duration_ms: int | None,
    idle_timeout: float,
    total_timeout: float,
    stopped: Event,
    progress: Callable[[float], None],
    finalizing: Callable[[], None],
) -> _CacheEntry:
    temporary = final_path.with_suffix(f".part.{job_id}.mp4")
    try:
        temporary.touch(mode=0o600, exist_ok=False)
    except OSError as exc:
        raise _PreparationFailed("cache_failed") from exc
    try:
        with stable_video_file(path) as current:
            if current != fingerprint:
                raise _PreparationFailed("source_changed")
            if stopped.is_set():
                raise _PreparationFailed("cancelled")
            command = [
                ffmpeg_path,
                *_INPUT_OPTIONS,
                "-nostdin",
                "-progress",
                "pipe:1",
                "-nostats",
                "-y",
                "-i",
                str(path),
                *build_playback_arguments(decision),
                str(temporary),
            ]
            deadline = monotonic() + total_timeout
            try:
                with process_tree(command, stderr=subprocess.DEVNULL) as (process, has_exited):
                    _read_progress(
                        process,
                        has_exited,
                        duration_ms,
                        deadline,
                        idle_timeout,
                        stopped,
                        progress,
                        finalizing,
                    )
                if process.returncode != 0:
                    raise _PreparationFailed("ffmpeg_failed")
            except (OSError, ValueError) as exc:
                raise _PreparationFailed("ffmpeg_failed") from exc
            finalizing()
        if stopped.is_set():
            raise _PreparationFailed("cancelled")
        try:
            info = temporary.lstat()
            if not stat.S_ISREG(info.st_mode) or not info.st_size:
                raise _PreparationFailed("ffmpeg_failed")
            os.replace(temporary, final_path)
            return _CacheEntry(info.st_size, (info.st_dev, info.st_ino), job_id)
        except OSError as exc:
            raise _PreparationFailed("cache_failed") from exc
    except HTTPException as exc:
        raise _PreparationFailed("source_changed") from exc
    finally:
        with suppress(OSError):
            temporary.unlink(missing_ok=True)


def _read_progress(
    process: subprocess.Popen[bytes],
    has_exited: Callable[[], bool],
    duration_ms: int | None,
    deadline: float,
    idle_timeout: float,
    stopped: Event,
    progress: Callable[[float], None],
    finalizing: Callable[[], None],
) -> None:
    assert process.stdout is not None
    descriptor = output_descriptor(process.stdout)
    last_time = -1
    last_size = -1
    block_time = -1
    block_size = -1
    reported = 0.0
    idle_deadline = monotonic() + idle_timeout
    remainder = b""
    exited = False
    while True:
        if stopped.is_set():
            raise _PreparationFailed("cancelled")
        now = monotonic()
        if now >= min(deadline, idle_deadline):
            raise _PreparationFailed("timed_out")
        # Observe exit before reading so the final empty read cannot race an exit.
        exited = exited or has_exited()
        chunk = read_available(descriptor, _MAX_PROGRESS_LINE)
        if chunk:
            *lines, remainder = (remainder + chunk).split(b"\n")
            if len(remainder) > _MAX_PROGRESS_LINE:
                raise _PreparationFailed("ffmpeg_failed")
            for line in lines:
                key, _, raw = line.strip().partition(b"=")
                if key == b"progress" and raw in (b"continue", b"end"):
                    if block_time > last_time or block_size > last_size:
                        idle_deadline = monotonic() + idle_timeout
                    if block_time > last_time and duration_ms is not None and duration_ms > 0:
                        fraction = min(0.99, block_time / (duration_ms * 1000))
                        if fraction > reported:
                            reported = fraction
                            progress(reported)
                    last_time = max(last_time, block_time)
                    last_size = max(last_size, block_size)
                    block_time = block_size = -1
                    if raw == b"end":
                        finalizing()
                elif len(raw) <= 20 and raw.isdigit():
                    if key in (b"out_time_us", b"out_time_ms"):
                        # FFmpeg reports microseconds for both keys.
                        block_time = max(block_time, int(raw))
                    elif key == b"total_size":
                        block_size = int(raw)
        elif exited:
            return
        else:
            stopped.wait(min(0.025, deadline - now, idle_deadline - now))
