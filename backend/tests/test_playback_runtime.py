import asyncio
import os
import subprocess
import sys
from collections.abc import Callable, Generator, Sequence
from contextlib import contextmanager
from pathlib import Path
from threading import Event
from time import monotonic

import pytest
from fastapi import HTTPException

from app.ids import new_ulid
from app.platform_io import exclusive_file_lock
from app.process_tree import process_tree
from app.services import playback_runtime
from app.services.playback_decision import PlaybackDecision
from app.services.playback_runtime import (
    PlaybackJobSnapshot,
    VideoPlaybackRuntime,
    playback_cache_key,
)
from app.services.video_files import fingerprint

_PROXY = PlaybackDecision(
    mode="proxy",
    profile="remux_aac",
    video_stream_index=0,
    selected_audio_stream=2,
    audio_streams=[],
)

_WRITE_PROXY = """
import sys
from pathlib import Path

Path(sys.argv[-1]).write_bytes(b'1234')
"""


def _install_ffmpeg(
    monkeypatch: pytest.MonkeyPatch, script: str, *script_args: str
) -> list[subprocess.Popen[bytes]]:
    processes: list[subprocess.Popen[bytes]] = []

    @contextmanager
    def start(
        command: Sequence[str], *, stderr: int
    ) -> Generator[tuple[subprocess.Popen[bytes], Callable[[], bool]], None, None]:
        source = command[command.index("-i") + 1]
        target = command[-1]
        assert command[0] == sys.executable
        assert command[command.index("-protocol_whitelist") + 1] == "file"
        assert "-format_whitelist" in command
        assert command[command.index("-progress") + 1] == "pipe:1"
        assert "-nostdin" in command and "-nostats" in command
        assert tuple(command[-3:-1]) == ("-f", "mp4")
        assert ".part." in target and target.endswith(".mp4")
        assert stderr == subprocess.DEVNULL
        with process_tree(
            (sys.executable, "-c", script, *script_args, source, target), stderr=stderr
        ) as pair:
            processes.append(pair[0])
            yield pair

    monkeypatch.setattr(playback_runtime, "process_tree", start)
    return processes


async def _until(check: Callable[[], bool]) -> None:
    async with asyncio.timeout(10):
        while not check():  # noqa: ASYNC110 - observe filesystem or subprocess state.
            await asyncio.sleep(0.01)


async def _snapshot(
    runtime: VideoPlaybackRuntime,
    job: PlaybackJobSnapshot,
    check: Callable[[PlaybackJobSnapshot], bool],
) -> PlaybackJobSnapshot:
    async with asyncio.timeout(10):
        while True:
            snapshot = runtime.snapshot(job.material_id, job.job_id)
            assert snapshot is not None
            if check(snapshot):
                return snapshot
            await asyncio.sleep(0.01)


async def _prepare(
    runtime: VideoPlaybackRuntime, source: Path, *, duration_ms: int | None = 1000
) -> PlaybackJobSnapshot:
    return await runtime.prepare(
        new_ulid(), source, fingerprint(source), _PROXY, sys.executable, duration_ms
    )


@pytest.mark.asyncio
async def test_shared_job_reports_monotonic_progress_and_publishes_once(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    advance = tmp_path / "advance"
    finish = tmp_path / "finish"
    script = r"""
import os
import sys
import time
from pathlib import Path

os.write(1, b'out_time_us=20')
os.write(1, b'0000\n')
print('progress=continue', flush=True)
while not Path(sys.argv[1]).exists():
    time.sleep(0.01)
print('out_time_ms=900000', flush=True)
print('progress=continue', flush=True)
print('out_time_us=100000', flush=True)
print('progress=continue', flush=True)
print('out_time_us=1200000', flush=True)
print('progress=continue', flush=True)
while not Path(sys.argv[2]).exists():
    time.sleep(0.01)
Path(sys.argv[-1]).write_bytes(b'1234')
"""
    processes = _install_ffmpeg(monkeypatch, script, str(advance), str(finish))
    source = tmp_path / "映像 file.mkv"
    source.write_bytes(b"source")
    material_id = new_ulid()
    arguments = (material_id, source, fingerprint(source), _PROXY, sys.executable, 1000)
    runtime = VideoPlaybackRuntime(tmp_path / "data.db")
    await runtime.start()
    try:
        first, second = await asyncio.gather(
            runtime.prepare(*arguments), runtime.prepare(*arguments)
        )
        assert first.job_id == second.job_id
        running = await _snapshot(runtime, first, lambda current: current.progress == 0.2)
        assert running.status == "preparing" and running.stage == "remuxing"
        assert runtime.snapshot(new_ulid(), first.job_id) is None
        assert runtime.acquire(material_id, first.cache_key) is None
        advance.touch()
        capped = await _snapshot(runtime, first, lambda current: current.progress == 0.99)
        assert capped.status == "preparing"
        finish.touch()
        ready = await _snapshot(runtime, first, lambda current: current.status == "ready")
        assert ready.progress == 1 and ready.stage is None
        assert await runtime.prepare(*arguments) == ready
        lease = runtime.acquire(material_id, ready.cache_key)
        assert lease is not None
        assert lease.path.read_bytes() == b"1234"
        lease.release()
        (process,) = processes
        assert process.returncode == 0
        assert process.stdout is not None and process.stdout.closed
    finally:
        await runtime.close()
    assert not tuple((tmp_path / "data.db.media-cache").glob("*.part.*"))


@pytest.mark.asyncio
@pytest.mark.parametrize("ending", ["cancel", "close", "invalidate", "idle", "deadline"])
async def test_jobs_stop_and_reap_descendants(
    ending: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    lock = tmp_path / "child.lock"
    ready = tmp_path / "child-ready"
    release = tmp_path / "release-child"
    wrapper = """
import subprocess
import sys
import time
from pathlib import Path

Path(sys.argv[-1]).write_bytes(b'partial')
subprocess.Popen([sys.executable, '-c', *sys.argv[1:5]])
output_time = 0
while True:
    output_time += 100000
    print(f'out_time_us={output_time}', flush=True)
    print('total_size=100', flush=True)
    print('progress=continue', flush=True)
    time.sleep(0.01)
"""
    descendant = """
import sys
import time
from pathlib import Path
from app.platform_io import exclusive_file_lock

with exclusive_file_lock(Path(sys.argv[1])):
    Path(sys.argv[2]).touch()
    while not Path(sys.argv[3]).exists():
        time.sleep(0.01)
"""
    if ending == "idle":
        wrapper = wrapper.replace("output_time += 100000", "output_time = 0")
    processes = _install_ffmpeg(
        monkeypatch, wrapper, descendant, str(lock), str(ready), str(release)
    )
    expired = Event()
    monkeypatch.setattr(playback_runtime, "monotonic", lambda: monotonic() + 120 * expired.is_set())
    runtime = VideoPlaybackRuntime(
        tmp_path / "data.db",
        idle_timeout=30 if ending == "idle" else 150,
        total_timeout=30 if ending == "deadline" else 150,
    )
    await runtime.start()
    try:
        first = await _prepare(runtime, source, duration_ms=None)
        await _until(ready.exists)
        queued = await _prepare(runtime, source)
        assert queued.stage == "queued"
        active = await _snapshot(runtime, first, lambda current: current.stage == "remuxing")
        assert active.progress is None
        if ending != "close":
            never_started = await runtime.cancel(queued.material_id, queued.job_id)
            assert never_started is not None and never_started.status == "cancelled"
        if ending == "cancel":
            assert (await runtime.cancel(first.material_id, first.job_id)) is not None
        elif ending == "close":
            await runtime.close()
        elif ending == "invalidate":
            await runtime.invalidate_material(first.material_id)
        else:
            expired.set()
        stopped = await _snapshot(runtime, first, lambda current: current.status != "preparing")
        if ending in {"idle", "deadline"}:
            assert stopped.status == "failed" and stopped.reason == "timed_out"
        else:
            assert stopped.status == "cancelled" and stopped.reason == "cancelled"
        assert stopped.progress is None
        process = processes[0]
        assert process.returncode is not None
        assert process.stdout is not None and process.stdout.closed
        # The operating system releases this lock when the descendant exits.
        with exclusive_file_lock(lock):
            pass
        assert runtime.acquire(first.material_id, first.cache_key) is None
        if ending == "close":
            never_started = runtime.snapshot(queued.material_id, queued.job_id)
            assert never_started is not None and never_started.status == "cancelled"
            assert len(processes) == 1
    finally:
        await runtime.close()
        release.touch()
    assert not tuple((tmp_path / "data.db.media-cache").iterdir())


@pytest.mark.asyncio
async def test_replaced_source_with_same_fingerprint_cannot_publish_proxy(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = tmp_path / "source.mkv"
    source.write_bytes(b"same bytes")
    finish = tmp_path / "finish"
    script = """
import sys
import time
from pathlib import Path

print('out_time_us=100000', flush=True)
print('progress=continue', flush=True)
while not Path(sys.argv[1]).exists():
    time.sleep(0.01)
Path(sys.argv[-1]).write_bytes(b'output')
"""
    _install_ffmpeg(monkeypatch, script, str(finish))
    runtime = VideoPlaybackRuntime(tmp_path / "data.db")
    await runtime.start()
    try:
        job = await _prepare(runtime, source)
        await _snapshot(runtime, job, lambda current: current.progress == 0.1)
        replacement = tmp_path / "replacement.mkv"
        replacement.write_bytes(source.read_bytes())
        replacement.replace(source)
        finish.touch()
        failed = await _snapshot(runtime, job, lambda current: current.status == "failed")
        assert failed.reason == "source_changed"
        assert not tuple((tmp_path / "data.db.media-cache").iterdir())
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_unavailable_cache_does_not_modify_existing_file(tmp_path: Path) -> None:
    database = tmp_path / "data.db"
    occupied = tmp_path / "data.db.media-cache"
    occupied.write_bytes(b"existing file")
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    runtime = VideoPlaybackRuntime(database)
    await runtime.start()
    try:
        job = await _prepare(runtime, source)
        assert job.status == "failed" and job.reason == "cache_failed"
        assert runtime.snapshot(job.material_id, job.job_id) == job
        assert occupied.read_bytes() == b"existing file"
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_cancelled_start_and_close_wait_for_worker_scan(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    entered = Event()
    resume = Event()
    finished = Event()

    def delayed_scan(_directory: Path) -> list[object]:
        entered.set()
        assert resume.wait(10)
        finished.set()
        return []

    monkeypatch.setattr(playback_runtime, "_scan_cache", delayed_scan)
    runtime = VideoPlaybackRuntime(tmp_path / "data.db")
    startup = asyncio.create_task(runtime.start())
    try:
        await _until(entered.is_set)
        startup.cancel()
        closing = asyncio.create_task(runtime.close())
        await asyncio.sleep(0)
        assert not startup.done()
        assert not closing.done()
    finally:
        resume.set()
        with pytest.raises(asyncio.CancelledError):
            await startup
        await runtime.close()
    await closing
    assert finished.is_set()


def test_managed_proxy_cannot_be_bound_as_a_source(tmp_path: Path) -> None:
    root = tmp_path / "data.db.media-cache"
    root.mkdir()
    proxy = root / "cached.mp4"
    proxy.touch()
    external = tmp_path / "original.mp4"
    external.touch()
    runtime = VideoPlaybackRuntime(tmp_path / "data.db")

    runtime.validate_source(external)
    with pytest.raises(HTTPException) as caught:
        runtime.validate_source(proxy)
    assert caught.value.status_code == 422
    if sys.platform != "win32":
        alias = tmp_path / "alias.mp4"
        alias.symlink_to(proxy)
        with pytest.raises(HTTPException) as caught:
            runtime.validate_source(alias)
        assert caught.value.status_code == 422


@pytest.mark.asyncio
async def test_startup_recovers_entries_and_lru_and_invalidation_respect_leases(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    database = tmp_path / "data.db"
    directory = tmp_path / "data.db.media-cache"
    directory.mkdir()
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    digest = fingerprint(source)
    entries: list[tuple[str, str, Path]] = []
    for age in (1000, 2000):
        material_id = new_ulid()
        key = playback_cache_key(material_id, digest, _PROXY)
        file = directory / f"{material_id}__{key}.mp4"
        file.write_bytes(b"1234")
        os.utime(file, (age, age))
        entries.append((material_id, key, file))
    (old_id, old_key, old_file), (recent_id, recent_key, recent_file) = entries
    unfinished = old_file.with_suffix(f".part.{new_ulid()}.mp4")
    unfinished.write_bytes(b"partial")
    unrelated = directory / "unrelated.mp4"
    unrelated.write_bytes(b"untouched")
    unrelated_partial = directory / "manual.part.video.mp4"
    unrelated_partial.write_bytes(b"untouched")
    if sys.platform != "win32":
        symlink_id = new_ulid()
        symlink_key = playback_cache_key(symlink_id, digest, _PROXY)
        (directory / f"{symlink_id}__{symlink_key}.mp4").symlink_to(source)

    runtime = VideoPlaybackRuntime(database, max_cache_bytes=8)
    await runtime.start()
    try:
        assert not unfinished.exists()
        assert unrelated.exists()
        assert unrelated_partial.exists()
        if sys.platform != "win32":
            assert runtime.acquire(symlink_id, symlink_key) is None
        lease = runtime.acquire(old_id, old_key)
        assert lease is not None and lease.path == old_file
        ready = await _prepare(runtime, source)
        await _snapshot(runtime, ready, lambda current: current.status == "ready")
        assert runtime.acquire(recent_id, recent_key) is None
        await _until(lambda: not recent_file.exists())
        assert old_file.exists()
        await runtime.invalidate_material(old_id)
        assert runtime.acquire(old_id, old_key) is None
        assert lease.path.read_bytes() == b"1234"
        lease.release()
        await _until(lambda: not old_file.exists())
        assert runtime.cached(ready.material_id, digest, _PROXY) is not None
        assert source.read_bytes() == b"source"
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_oversized_proxy_survives_publication_then_expires_without_more_work(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    monkeypatch.setattr(playback_runtime, "_CACHE_RETENTION_SECONDS", 0.5)
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    runtime = VideoPlaybackRuntime(tmp_path / "data.db", max_cache_bytes=0)
    await runtime.start()
    try:
        job = await _prepare(runtime, source)
        await _snapshot(runtime, job, lambda current: current.status == "ready")
        first = runtime.acquire(job.material_id, job.cache_key)
        assert first is not None
        first.release()

        second = runtime.acquire(job.material_id, job.cache_key)
        assert second is not None
        assert second.path.read_bytes() == b"1234"
        second.release()
        second.release()

        next_job = await _prepare(runtime, source)
        await _snapshot(runtime, next_job, lambda current: current.status == "ready")
        # A new publication cannot revoke a URL handed to the player moments ago.
        assert second.path.exists()
        await _until(lambda: not second.path.exists())
        assert runtime.cached(job.material_id, fingerprint(source), _PROXY) is None
    finally:
        await runtime.close()


@pytest.mark.asyncio
async def test_retention_expiry_cannot_remove_active_stream_and_release_renews_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    monkeypatch.setattr(playback_runtime, "_CACHE_RETENTION_SECONDS", 0.05)
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    runtime = VideoPlaybackRuntime(tmp_path / "data.db", max_cache_bytes=0)
    await runtime.start()
    try:
        job = await _prepare(runtime, source)
        await _snapshot(runtime, job, lambda current: current.status == "ready")
        first = runtime.acquire(job.material_id, job.cache_key)
        assert first is not None
        # Deliberately cross the scheduled expiry while a response owns the file.
        await asyncio.sleep(0.1)
        assert first.path.exists()
        first.release()
        next_range = runtime.acquire(job.material_id, job.cache_key)
        assert next_range is not None
        next_range.release()
        await _until(lambda: not first.path.exists())
    finally:
        await runtime.close()


@pytest.mark.asyncio
@pytest.mark.parametrize("failures", [1, 3])
async def test_idle_cleanup_backoff_survives_other_ranges_and_explicit_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failures: int
) -> None:
    _install_ffmpeg(monkeypatch, _WRITE_PROXY)
    monkeypatch.setattr(playback_runtime, "_CACHE_RETENTION_SECONDS", 0.15)
    monkeypatch.setattr(playback_runtime, "_REMOVAL_RETRY_SECONDS", 0.05)
    source = tmp_path / "source.mkv"
    source.write_bytes(b"source")
    runtime = VideoPlaybackRuntime(tmp_path / "data.db", max_cache_bytes=4)
    await runtime.start()
    try:
        job = await _prepare(runtime, source)
        await _snapshot(runtime, job, lambda current: current.status == "ready")
        lease = runtime.acquire(job.material_id, job.cache_key)
        assert lease is not None
        target = lease.path
        lease.release()
        another = await _prepare(runtime, source)
        await _snapshot(runtime, another, lambda current: current.status == "ready")
        active = runtime.acquire(another.material_id, another.cache_key)
        assert active is not None
        attempts: list[float] = []
        unlink = Path.unlink

        def transient_unlink(path: Path, *, missing_ok: bool = False) -> None:
            if path == target:
                attempts.append(monotonic())
                if len(attempts) <= failures:
                    raise PermissionError("temporary sharing violation")
            unlink(path, missing_ok=missing_ok)

        monkeypatch.setattr(Path, "unlink", transient_unlink)
        await _until(lambda: len(attempts) == 1)
        active.release()
        for _ in range(2):
            next_range = runtime.acquire(another.material_id, another.cache_key)
            assert next_range is not None
            next_range.release()
        if failures == 1:
            await _until(lambda: not target.exists())
            assert len(attempts) == 2
        else:
            await _until(lambda: len(attempts) == 3)
            await asyncio.sleep(0.1)
            assert target.exists() and len(attempts) == 3
            retried = await runtime.prepare(
                job.material_id, source, fingerprint(source), _PROXY, sys.executable, 1000
            )
            ready = await _snapshot(runtime, retried, lambda current: current.status != "preparing")
            assert ready.status == "ready"
            assert len(attempts) == 4
        assert attempts[1] - attempts[0] >= 0.05
    finally:
        await runtime.close()
