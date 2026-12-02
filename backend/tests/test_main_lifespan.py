"""The database lock encloses startup recovery and every shutdown path."""

import asyncio
from pathlib import Path
from unittest.mock import AsyncMock

import pytest
from race_helpers import paused_task
from support_api import api_client

from app import main
from app.jobs.supervision import BackgroundWorker
from app.main import create_app
from app.platform_io import FileLockError, exclusive_file_lock


@pytest.mark.asyncio
async def test_second_application_cannot_run_recovery_or_start_workers(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "app.db"
    recovery = AsyncMock(wraps=main.recover_chat_jobs)
    monkeypatch.setattr(main, "recover_chat_jobs", recovery)
    async with api_client(database):
        second = create_app(database_path=database)
        with pytest.raises(RuntimeError, match="无法锁定数据库文件"):
            async with second.router.lifespan_context(second):
                pytest.fail("second application started")
        assert recovery.await_count == 1
    with exclusive_file_lock(database.with_name(database.name + ".worker.lock")):
        pass


@pytest.mark.asyncio
@pytest.mark.parametrize("stage", ["initialization", "recovery"])
async def test_startup_failure_prevents_entry_and_releases_database_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, stage: str
) -> None:
    database = tmp_path / "app.db"
    failure = RuntimeError(f"injected {stage} failure")

    def fail_initialization(_path: Path) -> None:
        raise failure

    with monkeypatch.context() as patch:
        if stage == "initialization":
            patch.setattr(main, "DictionaryStore", fail_initialization)
        else:
            patch.setattr(main, "recover_chat_jobs", AsyncMock(side_effect=failure))
        with pytest.raises(RuntimeError) as error:
            async with api_client(database):
                pytest.fail(f"application started after {stage} failed")
        assert error.value is failure
    with exclusive_file_lock(database.with_name(database.name + ".worker.lock")):
        pass
    async with api_client(database) as client:
        assert (await client.get("/api/health")).status_code == 200


@pytest.mark.asyncio
async def test_lifespan_body_failure_releases_database_lock(tmp_path: Path) -> None:
    database = tmp_path / "app.db"
    failure = RuntimeError("injected lifespan body failure")

    with pytest.raises(RuntimeError) as error:
        async with api_client(database) as client:
            assert (await client.get("/api/health")).status_code == 200
            raise failure
    assert error.value is failure
    with exclusive_file_lock(database.with_name(database.name + ".worker.lock")):
        pass
    async with api_client(database) as client:
        assert (await client.get("/api/health")).status_code == 200


@pytest.mark.asyncio
async def test_failed_worker_shutdown_waits_for_other_workers_before_releasing_lock(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "app.db"
    lock = database.with_name(database.name + ".worker.lock")
    original = BackgroundWorker.close
    closed: set[str] = set()
    first_close_started = asyncio.Event()
    failure_injected = asyncio.Event()
    other_close_started = asyncio.Event()
    finish_other_workers = asyncio.Event()

    async def close(worker: BackgroundWorker) -> None:
        first = not first_close_started.is_set()
        first_close_started.set()
        if not first:
            other_close_started.set()
            await finish_other_workers.wait()
        await original(worker)
        closed.add(worker.name)
        if first:
            failure_injected.set()
            raise RuntimeError("injected shutdown failure")

    async def shut_down() -> None:
        with pytest.raises(RuntimeError, match="injected shutdown failure"):
            async with api_client(database):
                pass

    monkeypatch.setattr(BackgroundWorker, "close", close)
    async with (
        asyncio.timeout(5),
        paused_task(shut_down(), other_close_started, finish_other_workers),
    ):
        await failure_injected.wait()
        with pytest.raises(FileLockError) as error, exclusive_file_lock(lock):
            pass
        assert isinstance(error.value.__cause__, BlockingIOError)
    assert closed == {"chat", "translation", "verification"}
    with exclusive_file_lock(lock):
        pass
