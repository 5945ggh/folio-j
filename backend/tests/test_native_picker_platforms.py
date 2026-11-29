"""Exercise desktop command and result protocols without opening a window."""

import json
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from app.services import native_picker_platforms as platforms
from app.services.native_picker import PickerAdapter, PickerCommand, PickerError

TITLE = r"""选择 "日本語" \ 文件 `$()`"""
MAC_PATH = r"""/tmp/中文 日本語/"字幕" \ e.srt"""
WINDOWS_PATH = r"C:\中文 日本語\工具\ffmpeg"
FILTER_GLOBS = "*.[aA][sS][sS] *.[mM][pP]4"


def platform(monkeypatch: pytest.MonkeyPatch, name: str) -> PickerAdapter:
    monkeypatch.setattr(platforms, "sys", SimpleNamespace(platform=name))
    return platforms.platform_adapter()


def test_macos_osascript_uses_a_bundled_script_and_separate_json_argument(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    osascript = tmp_path / "osascript"
    osascript.touch()
    monkeypatch.setattr(platforms, "_OSASCRIPT", osascript)
    adapter = platform(monkeypatch, "darwin")
    command = adapter.command("file", TITLE, MAC_PATH, ["ass", "srt", "mkv", "mp4", "db"])
    assert command.args[:3] == (str(osascript), "-l", "JavaScript")
    script = Path(command.args[3])
    assert script.is_file() and script.name == "macos.js"
    assert json.loads(command.args[4]) == {
        "mode": "file",
        "title": TITLE,
        "initial_directory": MAC_PATH,
        "extensions": ["ass", "srt", "mkv", "mp4", "db"],
    }
    with pytest.raises(PickerError, match="无法构造.+筛选"):
        adapter.parse(command, 1, b"", b"Error: FOLIO_PICKER_FILTER_UNAVAILABLE (-2700)")
    with pytest.raises(PickerError, match="无法打开桌面"):
        adapter.parse(command, 1, b"", b"Error: FOLIO_PICKER_DESKTOP_UNAVAILABLE (-2700)")


def test_windows_use_system_powershell_sta_even_with_empty_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    system_root = tmp_path / "Windows 中文"
    powershell = system_root / "System32/WindowsPowerShell/v1.0/powershell.exe"
    powershell.parent.mkdir(parents=True)
    powershell.touch()
    monkeypatch.setenv("SystemRoot", str(system_root))
    monkeypatch.setenv("PATH", "")
    adapter = platform(monkeypatch, "win32")
    command = adapter.command("file", TITLE, WINDOWS_PATH, [])
    assert command.args[0] == str(powershell)
    assert "-STA" in command.args and "-NonInteractive" in command.args
    script = Path(command.args[-1])
    assert script.is_file() and script.name == "windows.ps1"
    assert script.with_suffix(".cs").is_file()
    assert TITLE not in command.args and WINDOWS_PATH not in command.args
    assert command.env is not None
    assert json.loads(command.env["FOLIO_NATIVE_PICKER_REQUEST"]) == {
        "mode": "file",
        "title": TITLE,
        "initial_directory": WINDOWS_PATH,
        "extensions": [],
    }


@pytest.mark.parametrize(("system", "path"), [("darwin", MAC_PATH), ("win32", WINDOWS_PATH)])
def test_owned_scripts_require_structured_valid_utf8_output(
    system: str, path: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = platform(monkeypatch, system)
    command = PickerCommand(("fixture",))
    selected = json.dumps({"status": "selected", "path": path}, ensure_ascii=False).encode("utf-8")
    cancelled = b'{"status":"cancelled","path":null}'
    assert adapter.parse(command, 0, selected, b"") == path
    assert adapter.parse(command, 0, cancelled, b"") is None
    for malformed in (
        b"",
        b"\xff",
        b'{"status":"selected","path":null}',
        b'{"status":"cancelled","path":"/tmp"}',
        b'{"status":"cancelled"}',
        b'{"status":"selected","path":"/tmp","unexpected":true}',
        b'{"status":"unavailable","path":null}',
        selected + b"{}",
    ):
        with pytest.raises(PickerError, match="无效数据"):
            adapter.parse(command, 0, malformed, b"")
    with pytest.raises(PickerError, match="执行失败"):
        adapter.parse(command, 1, cancelled, b"script failed")


@pytest.mark.parametrize("executable", ["zenity", "kdialog"])
def test_linux_commands_cover_file_directory_initial_position_and_filters(
    executable: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("DISPLAY", ":9")
    monkeypatch.setenv("ZENITY_CANCEL", "0")

    def which(name: str) -> str | None:
        return f"/usr/bin/{name}" if name == executable else None

    monkeypatch.setattr(platforms.shutil, "which", which)
    adapter = platform(monkeypatch, "linux")
    file = adapter.command("file", TITLE, MAC_PATH, ["ass", "mp4"])
    directory = adapter.command("directory", TITLE, MAC_PATH, [])
    all_files = adapter.command("file", TITLE, None, [])
    start = MAC_PATH + "/"
    assert f"--title={TITLE}" in file.args
    assert "--multiple" not in file.args
    if executable == "zenity":
        assert file.args[-3:] == (
            f"--title={TITLE}",
            f"--filename={start}",
            f"--file-filter=文件 | {FILTER_GLOBS}",
        )
        assert directory.args[-2:] == ("--directory", f"--filename={start}")
        assert all_files.args[1:] == ("--file-selection", f"--title={TITLE}")
        assert file.env is not None and file.env["ZENITY_CANCEL"] == "1"
    else:
        assert file.args[-3:] == ("--getopenfilename", start, FILTER_GLOBS)
        assert directory.args[-2:] == ("--getexistingdirectory", start)
        assert all_files.args[-1] == "--getopenfilename"
    assert file.env is not None and file.env["LC_ALL"] == "C.UTF-8"


@pytest.mark.parametrize(
    ("executable", "benign_warning"),
    [
        (
            "zenity",
            b"Gtk-Message: GtkDialog mapped without a transient parent. This is discouraged.",
        ),
        ("kdialog", b"QStandardPaths: XDG_RUNTIME_DIR not set, defaulting to '/tmp/runtime-user'"),
    ],
)
def test_linux_parse_distinguishes_cancellation_failures_and_invalid_paths(
    executable: str, benign_warning: bytes, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = platform(monkeypatch, "linux")
    command = PickerCommand((executable,))
    path = MAC_PATH + " \r\n"
    assert adapter.parse(command, 0, (path + "\n").encode("utf-8"), b"") == path
    assert adapter.parse(command, 1, b"", b"") is None
    assert adapter.parse(command, 1, b"", benign_warning + b"\n") is None
    with pytest.raises(PickerError, match="无法连接 Linux 桌面"):
        adapter.parse(command, 1, b"", b"Gtk-WARNING: cannot open display")
    with pytest.raises(PickerError, match="无法返回 UTF-8"):
        adapter.parse(command, 0, b"/tmp/\xff\n", b"")
    for code, output, diagnostic in (
        (0, b"", b""),
        (0, b"/tmp/truncated", b""),
        (1, b"", benign_warning + b"\nunknown error"),
        (1, b"/tmp/unexpected\n", b""),
        (-6, b"", b""),
        (5, b"", b""),
        (255, b"", b""),
    ):
        with pytest.raises(PickerError, match="未返回有效结果"):
            adapter.parse(command, code, output, diagnostic)


def test_linux_without_desktop_or_dialog_tools_gets_a_manual_path_diagnostic(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    adapter = platform(monkeypatch, "linux")
    with pytest.raises(PickerError, match="Linux 桌面会话.+手动粘贴"):
        adapter.command("directory", TITLE, None, [])
    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-99")
    monkeypatch.setattr(platforms.shutil, "which", Mock(return_value=None))
    with pytest.raises(PickerError, match="zenity 或 kdialog.+手动粘贴"):
        adapter.command("directory", TITLE, None, [])
