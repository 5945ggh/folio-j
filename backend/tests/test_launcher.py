"""Exercise the frozen CLI's migration and lifecycle seams without network access."""

import asyncio
import io
import logging
import os
import shutil
import signal
import socket
import sqlite3
import subprocess
import sys
from collections.abc import AsyncGenerator
from contextlib import asynccontextmanager, closing
from pathlib import Path
from types import FrameType, SimpleNamespace

import httpx
import pytest
import uvicorn
from alembic.config import Config
from alembic.script import ScriptDirectory
from fastapi import FastAPI
from starlette.types import Message, Scope
from uvicorn.config import LOGGING_CONFIG

from alembic import command
from app import config, launcher, resources
from app.config import DatabaseSettings, Settings
from app.platform_io import exclusive_file_lock
from app.startup import StartupApplication


def test_frozen_assets_and_installation_paths_are_separate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    installation = tmp_path / "安装 Folio-J"
    bundle = installation / "_internal"
    monkeypatch.setattr(sys, "frozen", True, raising=False)
    monkeypatch.setattr(sys, "_MEIPASS", str(bundle), raising=False)
    monkeypatch.setattr(sys, "executable", str(installation / "folio-j"))
    assert resources.resource_root() == bundle
    assert resources.installation_root() == installation
    monkeypatch.setattr(config, "REPO_ROOT", resources.installation_root())
    (installation / "config").mkdir(parents=True)
    (installation / "config/app.toml").write_text(
        '[database]\npath = "data/learning.db"\n[server]\nport = 8055\n', encoding="utf-8"
    )
    (bundle / "config").mkdir(parents=True)
    (bundle / "config/app.toml").write_text('[database]\npath = "wrong.db"\n', encoding="utf-8")
    settings = config.load_settings()
    assert settings.database.path == installation / "data/learning.db"
    assert settings.server.port == 8055


def test_cli_migration_rebuilds_empty_database_and_refuses_active_worker(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    database = tmp_path / "learning" / "app.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    assert launcher.main(["migrate"]) == 0
    with sqlite3.connect(database) as connection:
        version = connection.execute("SELECT version_num FROM alembic_version").fetchone()
        assert version is not None
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
    with exclusive_file_lock(Path(str(database) + ".worker.lock")):
        assert launcher.main(["migrate"]) == 1
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == version


@pytest.mark.parametrize("recipe", ["justfile", "scripts/release/justfile"])
def test_migrate_recipe_refuses_in_use_database_before_applying_pending_revision(
    recipe: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    runner = shutil.which("just")
    if runner is None or shutil.which("uv") is None:
        pytest.skip("The migration entry-point regression requires just and uv")
    root = Path(__file__).resolve().parents[2]
    database = tmp_path / "学习 data" / "app.db"
    guard = tmp_path / "offline-python"
    guard.mkdir()
    marker = guard / "network-attempt"
    (guard / "sitecustomize.py").write_text(
        "from pathlib import Path\n"
        "from support_network import install_network_guard\n"
        "def record_network_attempt():\n"
        f"    Path({str(marker)!r}).touch()\n"
        "install_network_guard(on_denied=record_network_attempt)\n"
        "from app import config\n"
        f"config.REPO_ROOT = Path({str(tmp_path / 'installation')!r})\n",
        encoding="utf-8",
    )
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    environment = {
        **os.environ,
        "PYTHONIOENCODING": "utf-8",
        "PYTHONPATH": os.pathsep.join((str(guard), str(root / "backend/tests"))),
        "UV_PROJECT_ENVIRONMENT": sys.prefix,
        "UV_NO_SYNC": "1",
        "UV_OFFLINE": "1",
        "UV_CACHE_DIR": str(tmp_path / "uv-cache"),
    }

    def migrate_recipe() -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [runner, "--justfile", str(root / recipe), "--working-directory", str(root), "migrate"],
            env=environment,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            encoding="utf-8",
            timeout=30,
            check=False,
        )
        assert not marker.exists(), "migration attempted real network access"
        return result

    created = migrate_recipe()
    assert created.returncode == 0, created.stdout + created.stderr
    configuration = Config()
    configuration.attributes["database_path"] = database
    configuration.set_main_option("script_location", str(root / "backend/alembic"))
    scripts = ScriptDirectory.from_config(configuration)
    head = scripts.get_current_head()
    assert head is not None
    revision = scripts.get_revision(head)
    assert revision is not None and isinstance(revision.down_revision, str)
    previous = revision.down_revision
    command.downgrade(configuration, previous)
    with closing(sqlite3.connect(database)) as connection:
        before = list(connection.iterdump())
    with exclusive_file_lock(Path(str(database) + ".worker.lock")):
        rejected = migrate_recipe()
        assert rejected.returncode != 0, rejected.stdout + rejected.stderr
        assert "无法使用数据库文件" in rejected.stderr
        with closing(sqlite3.connect(database)) as connection:
            assert list(connection.iterdump()) == before
    upgraded = migrate_recipe()
    assert upgraded.returncode == 0, upgraded.stdout + upgraded.stderr
    with closing(sqlite3.connect(database)) as connection:
        assert connection.execute("SELECT version_num FROM alembic_version").fetchone() == (head,)
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []


def test_cli_backup_and_restore_preserve_database(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    database = tmp_path / "learning.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    assert launcher.main(["data-path"]) == 0
    assert str(database) in capsys.readouterr().out
    assert not database.exists()
    assert launcher.main(["migrate"]) == 0
    backup, restored = tmp_path / "backup", tmp_path / "restored"
    assert launcher.main(["backup", str(backup)]) == 0
    assert launcher.main(["restore", str(backup), str(restored)]) == 0
    with sqlite3.connect(database) as original, sqlite3.connect(restored / "app.db") as copy:
        assert list(original.iterdump()) == list(copy.iterdump())
    assert launcher.main(["restore", str(backup), str(restored)]) == 1


@pytest.mark.parametrize("ready", [False, True])
@pytest.mark.parametrize("no_browser", [False, True])
def test_browser_opens_only_after_successful_startup(
    ready: bool, no_browser: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    opened: list[str] = []

    async def startup(server: uvicorn.Server, sockets: list[socket.socket] | None = None) -> None:
        assert opened == []
        server.started = ready

    def open_browser(url: str) -> bool:
        opened.append(url)
        return True

    monkeypatch.setattr(uvicorn.Server, "startup", startup)
    monkeypatch.setattr(launcher.webbrowser, "open", open_browser)
    url = "http://127.0.0.1:8010"
    server = launcher.BrowserServer(uvicorn.Config("unused"), None if no_browser else url)
    asyncio.run(server.startup())
    assert opened == ([url] if ready and not no_browser else [])


@pytest.mark.parametrize("startup_failure", [False, True])
def test_cli_drives_application_lifespan_and_closes_resources(
    startup_failure: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app import main

    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").touch()
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    database = tmp_path / "chosen/app.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    events: list[str] = []

    def migrate(path: Path, require_existing: bool) -> None:
        assert not require_existing
        assert path == database
        events.append("migrate")

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncGenerator[None]:
        events.append("start")
        try:
            if startup_failure:
                raise RuntimeError("初始化失败")
            yield
        finally:
            events.append("close")

    application = FastAPI(lifespan=lifespan)

    def create_application(
        *, frontend_dir: Path, database_path: Path, require_existing: bool
    ) -> FastAPI:
        assert require_existing
        assert frontend_dir == frontend
        assert database_path == database
        return application

    monkeypatch.setattr(launcher, "migrate", migrate)
    monkeypatch.setattr(main, "create_app", create_application)

    async def lifecycle(bootstrap: StartupApplication) -> None:
        initialized = asyncio.Event()
        initialize = bootstrap.service.initialize

        async def observe_initialization() -> None:
            try:
                await initialize()
            finally:
                initialized.set()

        monkeypatch.setattr(bootstrap.service, "initialize", observe_initialization)
        incoming: asyncio.Queue[Message] = asyncio.Queue()
        outgoing: asyncio.Queue[Message] = asyncio.Queue()
        scope: Scope = {"type": "lifespan", "asgi": {"version": "3.0"}, "state": {}}
        task = asyncio.create_task(bootstrap(scope, incoming.get, outgoing.put))
        try:
            await incoming.put({"type": "lifespan.startup"})
            assert await asyncio.wait_for(outgoing.get(), 5) == {
                "type": "lifespan.startup.complete"
            }
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=bootstrap), base_url="http://127.0.0.1:8010"
            ) as client:
                await asyncio.wait_for(initialized.wait(), 5)
                state = (await client.get("/_startup/state")).json()
                assert not state["busy"]
                assert events == ["migrate", "start", *(["close"] if startup_failure else [])]
                assert state["ready"] is not startup_failure
                assert state["recovery"] is startup_failure
                if startup_failure:
                    assert "初始化学习应用失败" in state["error"]
                    assert "RuntimeError" in state["error"]
                    assert (await client.get("/api/health")).status_code == 503
        finally:
            await incoming.put({"type": "lifespan.shutdown"})
            await asyncio.wait_for(task, 5)
        assert await outgoing.get() == {"type": "lifespan.shutdown.complete"}
        assert events == ["migrate", "start", "close"]

    def run(server: launcher.BrowserServer) -> None:
        assert events == []
        assert server.config.workers == 1
        assert server.config.proxy_headers is False
        assert server.browser_url is None
        bootstrap = server.config.app
        assert isinstance(bootstrap, StartupApplication)
        asyncio.run(lifecycle(bootstrap))
        server.started = True

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    assert launcher.main(["start", "--no-browser"]) == 0
    assert not database.parent.exists()


@pytest.mark.parametrize("platform", ["win32", "linux"])
def test_windows_logs_are_plain_text_even_when_console_reports_tty(
    platform: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").touch()
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(tmp_path / "unused.db"))
    monkeypatch.setattr(launcher, "sys", SimpleNamespace(platform=platform))

    def register(number: int, handler: object) -> signal.Handlers:
        return signal.SIG_DFL

    monkeypatch.setattr(sys.stdout, "isatty", lambda: True)
    monkeypatch.setattr(sys.stderr, "isatty", lambda: True)
    # Uvicorn mutates its shared logging defaults when configuring colors.
    for name in ("default", "access"):
        monkeypatch.setitem(LOGGING_CONFIG["formatters"][name], "use_colors", None)
    monkeypatch.setattr(
        launcher,
        "signal",
        SimpleNamespace(
            SIGBREAK=21,
            default_int_handler=signal.default_int_handler,
            signal=register,
        ),
    )

    def run(server: launcher.BrowserServer) -> None:
        access = logging.LogRecord(
            "uvicorn.access",
            logging.INFO,
            __file__,
            0,
            '%s - "%s %s HTTP/%s" %d',
            ("127.0.0.1:54306", "GET", "/api/sources", "1.1", 200),
            None,
        )
        startup = logging.LogRecord(
            "uvicorn", logging.INFO, __file__, 0, "Application startup complete.", (), None
        )
        access_output = logging.getLogger("uvicorn.access").handlers[0].format(access)
        startup_output = logging.getLogger("uvicorn").handlers[0].format(startup)
        assert "GET /api/sources HTTP/1.1" in access_output
        assert "200 OK" in access_output
        assert "INFO" in startup_output
        assert "Application startup complete." in startup_output
        for output in (access_output, startup_output):
            assert ("\x1b[" in output) == (platform != "win32")
        server.started = True

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    assert launcher.start_interactive(no_browser=True) == 0


def test_start_checks_frontend_before_touching_database(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    database = tmp_path / "untouched.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))
    assert launcher.main(["start", "--no-browser"]) == 1
    assert not database.exists()


def test_browser_failure_keeps_server_ready(monkeypatch: pytest.MonkeyPatch) -> None:
    async def startup(server: uvicorn.Server, sockets: list[socket.socket] | None = None) -> None:
        server.started = True

    def open_browser(url: str) -> bool:
        raise OSError("browser executable unavailable")

    monkeypatch.setattr(uvicorn.Server, "startup", startup)
    monkeypatch.setattr(launcher.webbrowser, "open", open_browser)
    server = launcher.BrowserServer(uvicorn.Config("unused"), "http://127.0.0.1:8010")
    asyncio.run(server.startup())
    assert server.started


@pytest.mark.parametrize("ready", [False, True])
@pytest.mark.parametrize("interrupt", [False, True])
def test_server_exit_preserves_startup_result_after_cleanup(
    ready: bool, interrupt: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").write_text("Folio-J", encoding="utf-8")
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(tmp_path / "unused.db"))
    cleanup: list[str] = []

    def run(server: launcher.BrowserServer) -> None:
        server.started = ready
        try:
            if interrupt:
                raise KeyboardInterrupt
        finally:
            cleanup.append("complete")

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    assert launcher.start_interactive(no_browser=True) == (0 if ready else 1)
    assert cleanup == ["complete"]


def test_server_bind_failure_is_not_reported_as_success(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").write_text("Folio-J", encoding="utf-8")
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(tmp_path / "unused.db"))

    def run(server: launcher.BrowserServer) -> None:
        raise SystemExit(1)

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    with pytest.raises(SystemExit) as stopped:
        launcher.start_interactive(no_browser=True)
    assert stopped.value.code == 1


@pytest.mark.parametrize("command", ["data-path", "backup"])
def test_windows_cli_reconfigures_cp936_output_and_errors(
    command: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "学习📚𠮷" / "app.db"
    output, errors = io.BytesIO(), io.BytesIO()
    stdout = io.TextIOWrapper(output, encoding="cp936")
    stderr = io.TextIOWrapper(errors, encoding="cp936")
    monkeypatch.setattr(
        launcher, "sys", SimpleNamespace(platform="win32", stdout=stdout, stderr=stderr)
    )
    monkeypatch.setattr(sys, "stdout", stdout)
    monkeypatch.setattr(sys, "stderr", stderr)
    monkeypatch.setattr(
        launcher, "load_settings", lambda: Settings(database=DatabaseSettings(path=path))
    )

    def backup(destination: Path) -> Path:
        # An unpaired surrogate must not turn the error report into another error.
        raise ValueError(f"无法备份 {path} \ud800")

    monkeypatch.setattr(launcher, "create_backup", backup)
    try:
        result = launcher.main(
            [command, str(tmp_path / "backup")] if command == "backup" else [command]
        )
        stdout.flush()
        stderr.flush()
        assert stdout.encoding == stderr.encoding == "utf-8"
        assert stdout.errors == stderr.errors == "replace"
        if command == "backup":
            assert result == 1
            assert f"操作失败：无法备份 {path} ?" in errors.getvalue().decode("utf-8")
        else:
            assert result == 0
            assert str(path) in output.getvalue().decode("utf-8")
    finally:
        # Keep pytest's stream restoration separate from owning these buffers.
        stdout.detach()
        stderr.detach()


@pytest.mark.parametrize("missing", [False, True])
def test_windows_cli_accepts_replacement_and_missing_streams(
    missing: bool, monkeypatch: pytest.MonkeyPatch
) -> None:
    stdout = None if missing else io.StringIO()
    stderr = None if missing else io.StringIO()
    monkeypatch.setattr(
        launcher, "sys", SimpleNamespace(platform="win32", stdout=stdout, stderr=stderr)
    )
    monkeypatch.setattr(sys, "stdout", stdout)
    monkeypatch.setattr(sys, "stderr", stderr)
    assert launcher.main(["data-path"]) == 0
    if stdout is not None:
        assert "下次迁移和启动时使用的数据库文件" in stdout.getvalue()


@pytest.mark.parametrize("outcome", ["complete", "interrupt", "startup_interrupt", "bind_failure"])
def test_windows_server_restores_sigbreak_after_every_exit(
    outcome: str, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").touch()
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(tmp_path / "unused.db"))
    monkeypatch.setattr(launcher, "sys", SimpleNamespace(platform="win32"))

    # SIGBREAK is absent on POSIX; keep this registration regression portable.
    sigbreak = getattr(signal, "SIGBREAK", 21)
    monkeypatch.setattr(signal, "SIGBREAK", sigbreak, raising=False)
    events: list[str] = []

    def original_handler(number: int, frame: FrameType | None) -> None:
        pass

    def register(number: int, handler: object) -> object:
        assert number == sigbreak
        if not events:
            assert handler is signal.default_int_handler
            events.append("registered")
            return original_handler
        assert events == ["registered", "cleanup"]
        assert handler is original_handler
        events.append("restored")
        return signal.default_int_handler

    def run(server: launcher.BrowserServer) -> None:
        assert events == ["registered"]
        server.started = outcome not in ("startup_interrupt", "bind_failure")
        try:
            if outcome == "bind_failure":
                raise SystemExit(1)
            if outcome in ("interrupt", "startup_interrupt"):
                signal.default_int_handler(sigbreak, None)
        finally:
            events.append("cleanup")

    monkeypatch.setattr(signal, "signal", register)
    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    if outcome == "bind_failure":
        with pytest.raises(SystemExit) as stopped:
            launcher.start_interactive(no_browser=True)
        assert stopped.value.code == 1
    else:
        assert launcher.start_interactive(no_browser=True) == (
            1 if outcome == "startup_interrupt" else 0
        )
    assert events == ["registered", "cleanup", "restored"]


@pytest.mark.parametrize("choose_data", [False, True])
def test_cli_interactive_entry_can_reopen_selection_without_touching_data(
    choose_data: bool, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import data_location
    from app.services.data_location import LocationStatus
    from app.startup import StartupApplication

    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").touch()
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    settings = Settings(database=DatabaseSettings(path=tmp_path / "chosen/app.db"))
    status = LocationStatus(
        settings=settings,
        needs_selection=False,
        recovery=False,
        selected_path=settings.database.path,
        default_path=tmp_path / "default/app.db",
        error=None,
        source="remembered",
        warning=None,
    )
    monkeypatch.setattr(data_location, "location_status", lambda: status)

    migrated: list[Path] = []

    def migrate(database: Path, require_existing: bool) -> None:
        assert require_existing
        migrated.append(database)

    monkeypatch.setattr(launcher, "migrate", migrate)
    from app import main

    def create_application(**kwargs: object) -> FastAPI:
        return FastAPI()

    monkeypatch.setattr(main, "create_app", create_application)

    async def check(app: StartupApplication) -> None:
        assert app.service.state().busy
        await app.service.initialize()
        state = app.service.state()
        assert not state.busy
        assert state.ready is not choose_data
        assert state.selected_path == str(settings.database.path)
        assert migrated == ([] if choose_data else [settings.database.path])
        await app.service.close()

    def run(server: launcher.BrowserServer) -> None:
        app = server.config.app
        assert isinstance(app, StartupApplication)
        asyncio.run(check(app))
        assert server.browser_url is None
        server.started = True

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    argv = ["start", "--no-browser"] + (["--choose-data"] if choose_data else [])
    assert launcher.main(argv) == 0
    assert not settings.database.path.parent.exists()
    assert not (tmp_path / "default").exists()


def test_migrate_permission_error_preserves_write_failure_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from collections.abc import Generator
    from contextlib import contextmanager

    from app.platform_io import FileLockError

    database = tmp_path / "app.db"
    monkeypatch.setenv("FOLIO_J_DATABASE_PATH", str(database))

    @contextmanager
    def denied(path: Path) -> Generator[None, None, None]:
        raise FileLockError("access denied") from PermissionError("access denied")
        yield

    monkeypatch.setattr(launcher, "exclusive_file_lock", denied)
    assert launcher.main(["migrate"]) == 1
    error = capsys.readouterr().err
    assert "没有权限" in error
    assert "启动页选择可写的数据目录" in error


def test_recovery_server_uses_configured_port_when_database_cannot_load(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from app.services import data_location

    frontend = tmp_path / "frontend/dist"
    frontend.mkdir(parents=True)
    (frontend / "index.html").touch()
    monkeypatch.setattr(launcher, "RESOURCE_ROOT", tmp_path)
    user_config = config.LEGACY_USER_DIRECTORY.expanduser() / "app.toml"
    user_config.parent.mkdir()
    user_config.write_text("[server]\nport=8055\n", encoding="utf-8")
    pointer = config.selection_record_paths()[0]
    pointer.parent.mkdir(parents=True)
    pointer.write_text("invalid json", encoding="utf-8")
    assert data_location.location_status().recovery

    def run(server: launcher.BrowserServer) -> None:
        assert server.config.port == 8055
        server.started = True

    monkeypatch.setattr(launcher.BrowserServer, "run", run)
    assert launcher.main(["start", "--no-browser"]) == 0
    assert not (tmp_path / "missing").exists()


@pytest.mark.parametrize("first_signal", [signal.SIGINT, signal.SIGTERM])
@pytest.mark.parametrize("second_signal", [signal.SIGINT, signal.SIGTERM, 21])
def test_repeated_stop_preserves_graceful_cleanup_and_only_first_replayed_signal(
    first_signal: int,
    second_signal: int,
) -> None:
    server = launcher.BrowserServer(uvicorn.Config("unused"), None)
    server.handle_exit(first_signal, None)
    assert server.should_exit
    assert not server.force_exit
    server.handle_exit(second_signal, None)
    assert server.should_exit
    assert not server.force_exit
    assert server._captured_signals == [first_signal]  # type: ignore[reportPrivateUsage]
