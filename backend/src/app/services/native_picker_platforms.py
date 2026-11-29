"""Translate picker requests and process output for supported desktop tools."""

import json
import os
import shutil
import sys
from pathlib import Path
from typing import Literal, cast

from app.resources import RESOURCE_ROOT
from app.services.native_picker import PickerAdapter, PickerCommand, PickerError

_SCRIPTS = RESOURCE_ROOT / "backend/native_picker"
_OSASCRIPT = Path("/usr/bin/osascript")
_MANUAL_PATH = "请手动粘贴完整路径。"
_DISPLAY_UNAVAILABLE = (
    b"cannot open display",
    b"could not connect to display",
    b"failed to open display",
    b"failed to create wl_display",
    b"no qt platform plugin could be initialized",
)
_CANCEL_WARNINGS = (
    b"GtkDialog mapped without a transient parent. This is discouraged.",
    b"QStandardPaths: XDG_RUNTIME_DIR not set, defaulting to ",
)


class _ScriptAdapter:
    def __init__(self, system: Literal["macOS", "Windows"]) -> None:
        self.system = system

    def command(
        self,
        mode: Literal["file", "directory"],
        title: str,
        initial_directory: str | None,
        extensions: list[str],
    ) -> PickerCommand:
        payload = json.dumps(
            {
                "mode": mode,
                "title": title,
                "initial_directory": initial_directory,
                "extensions": extensions,
            }
        )
        if self.system == "macOS":
            script = _SCRIPTS / "macos.js"
            if not _OSASCRIPT.is_file() or not script.is_file():
                raise PickerError(
                    503, f"缺少 macOS 系统选择框所需的脚本或 osascript。{_MANUAL_PATH}"
                )
            return PickerCommand(args=(str(_OSASCRIPT), "-l", "JavaScript", str(script), payload))

        system_root = os.environ.get("SystemRoot") or os.environ.get("WINDIR")
        if not system_root or not Path(system_root).is_absolute():
            raise PickerError(503, f"找不到 Windows 系统目录。{_MANUAL_PATH}")
        powershell = Path(system_root) / "System32/WindowsPowerShell/v1.0/powershell.exe"
        script = _SCRIPTS / "windows.ps1"
        if (
            not powershell.is_file()
            or not script.is_file()
            or not script.with_suffix(".cs").is_file()
        ):
            raise PickerError(503, f"缺少系统 Windows PowerShell 或系统选择框脚本。{_MANUAL_PATH}")
        return PickerCommand(
            args=(
                str(powershell),
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-STA",
                "-ExecutionPolicy",
                "Bypass",
                "-File",
                str(script),
            ),
            env={**os.environ, "FOLIO_NATIVE_PICKER_REQUEST": payload},
        )

    def parse(
        self, command: PickerCommand, returncode: int, stdout: bytes, stderr: bytes
    ) -> str | None:
        if returncode != 0:
            if self.system == "macOS" and b"FOLIO_PICKER_FILTER_UNAVAILABLE" in stderr:
                raise PickerError(503, f"macOS 无法构造所选文件类型的筛选。{_MANUAL_PATH}")
            if b"FOLIO_PICKER_DESKTOP_UNAVAILABLE" in stderr:
                raise PickerError(503, f"{self.system} 无法打开桌面选择窗口。{_MANUAL_PATH}")
            raise PickerError(503, f"{self.system} 系统选择框执行失败。{_MANUAL_PATH}")
        return _parse_script_result(stdout)


def _parse_script_result(stdout: bytes) -> str | None:
    malformed = f"系统选择框返回了无效数据。{_MANUAL_PATH}"
    try:
        result: object = json.loads(stdout.decode("utf-8"))
    except (UnicodeError, ValueError, RecursionError) as exc:
        raise PickerError(503, malformed) from exc
    if not isinstance(result, dict):
        raise PickerError(503, malformed)
    fields = cast(dict[str, object], result)
    if fields.keys() == {"status", "path"}:
        path = fields["path"]
        if fields["status"] == "cancelled" and path is None:
            return None
        if fields["status"] == "selected" and isinstance(path, str) and path:
            return path
    raise PickerError(503, malformed)


class _LinuxAdapter:
    def command(
        self,
        mode: Literal["file", "directory"],
        title: str,
        initial_directory: str | None,
        extensions: list[str],
    ) -> PickerCommand:
        if not (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
            raise PickerError(503, f"无法连接 Linux 桌面会话。{_MANUAL_PATH}")
        # Keep paths UTF-8 even if the server was launched from a non-UTF-8 terminal.
        env = {**os.environ, "LC_ALL": "C.UTF-8"}
        patterns = " ".join(_extension_glob(extension) for extension in extensions)
        # A trailing slash identifies an initial directory in Zenity 3 and 4.
        start = initial_directory.rstrip("/") + "/" if initial_directory else ""
        zenity = shutil.which("zenity")
        if zenity:
            args = [zenity, "--file-selection", f"--title={title}"]
            if mode == "directory":
                args.append("--directory")
            if start:
                args.append(f"--filename={start}")
            if patterns:
                args.append(f"--file-filter=文件 | {patterns}")
            # Zenity lets the environment override its published exit codes.
            env.update(
                ZENITY_OK="0",
                ZENITY_CANCEL="1",
                ZENITY_ESC="1",
                ZENITY_EXTRA="2",
                ZENITY_ERROR="255",
                ZENITY_TIMEOUT="5",
                G_FILENAME_ENCODING="UTF-8",
            )
            return PickerCommand(args=tuple(args), env=env)

        kdialog = shutil.which("kdialog")
        if kdialog:
            operation = "--getexistingdirectory" if mode == "directory" else "--getopenfilename"
            args = [kdialog, f"--title={title}", operation]
            if start or patterns:
                args.append(start)
            if patterns:
                args.append(patterns)
            return PickerCommand(args=tuple(args), env=env)
        raise PickerError(503, f"系统选择框需要已安装的 zenity 或 kdialog。{_MANUAL_PATH}")

    def parse(
        self, command: PickerCommand, returncode: int, stdout: bytes, stderr: bytes
    ) -> str | None:
        if returncode == 0 and stdout.endswith(b"\n") and len(stdout) > 1:
            try:
                # Remove the terminator alone. A path can itself end in newline or space.
                return stdout[:-1].decode("utf-8")
            except UnicodeError as exc:
                raise PickerError(503, f"系统选择框无法返回 UTF-8 路径。{_MANUAL_PATH}") from exc
        if returncode != 0 and any(marker in stderr.lower() for marker in _DISPLAY_UNAVAILABLE):
            raise PickerError(503, f"无法连接 Linux 桌面会话。{_MANUAL_PATH}")
        if (
            returncode == 1
            and not stdout
            and all(
                any(warning in line for warning in _CANCEL_WARNINGS)
                for line in stderr.strip().splitlines()
            )
        ):
            # Both CLIs report dismissal with 1; an unknown diagnostic makes it a failure.
            return None
        tool = Path(command.args[0]).name
        raise PickerError(503, f"{tool} 系统选择框未返回有效结果。{_MANUAL_PATH}")


def _extension_glob(extension: str) -> str:
    # Gtk and Qt name filters support bracket expressions.
    letters = (
        f"[{letter}{letter.upper()}]" if letter.isalpha() else letter for letter in extension
    )
    return "*." + "".join(letters)


def platform_adapter() -> PickerAdapter:
    if sys.platform == "darwin":
        return _ScriptAdapter("macOS")
    if sys.platform == "win32":
        return _ScriptAdapter("Windows")
    if sys.platform.startswith("linux"):
        return _LinuxAdapter()
    raise PickerError(503, f"当前平台没有可用的系统选择框。{_MANUAL_PATH}")
