"""Browse metadata in a single local directory without opening any files."""

import asyncio
import ctypes
import errno
import heapq
import os
import stat
import sys
from collections.abc import Callable, Iterator
from datetime import UTC, datetime
from pathlib import Path
from string import ascii_uppercase
from typing import Literal, cast

from app.local_fs_schemas import LocalFsEntry, LocalFsListing, LocalFsListRequest
from app.platform_io import is_local_windows_drive

_ENTRY_LIMIT = 2000


class LocalFsError(ValueError):
    def __init__(self, status_code: int, detail: str) -> None:
        super().__init__(detail)
        self.status_code = status_code


def _volume_roots() -> list[str]:
    if sys.platform != "win32":
        return ["/"]
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    logical_drives = cast(Callable[[], int], kernel.GetLogicalDrives)
    mask = logical_drives()
    if not mask:
        raise ctypes.WinError()
    roots: list[str] = []
    for index, letter in enumerate(ascii_uppercase):
        if mask & (1 << index):
            root = f"{letter}:\\"
            if is_local_windows_drive(root):
                roots.append(root)
    return roots


def _resolve_directory(raw_path: str, roots: list[str]) -> Path:
    path = Path(raw_path).expanduser()
    if not path.is_absolute() or "\0" in str(path):
        raise LocalFsError(400, "请输入本机目录或文件的完整路径。")
    if sys.platform == "win32" and path.anchor.upper() not in roots:
        raise LocalFsError(400, "请选择本机磁盘上的路径。")
    resolved = path.resolve(strict=True)
    if sys.platform == "win32" and resolved.anchor.upper() not in roots:
        raise LocalFsError(400, "请选择本机磁盘上的路径。")
    resolved_kind = resolved.stat().st_mode
    if stat.S_ISDIR(resolved_kind):
        return resolved
    if stat.S_ISREG(resolved_kind):
        return resolved.parent
    raise LocalFsError(400, "此路径不是普通文件或目录。")


def _entries(
    scan: Iterator[os.DirEntry[str]], request: LocalFsListRequest
) -> Iterator[LocalFsEntry]:
    extensions = [value.casefold().lstrip(".") for value in request.extensions]
    suffixes = tuple(f".{value}" for value in extensions if not value.endswith("*"))
    prefixes = tuple(value[:-1] for value in extensions if value.endswith("*"))
    for entry in scan:
        if not request.include_hidden and entry.name.startswith("."):
            continue
        try:
            # POSIX can return undecodable bytes as surrogates, which JSON cannot encode.
            entry.name.encode("utf-8")
            info = entry.stat(follow_symlinks=False)
            attributes = getattr(info, "st_file_attributes", 0)
            if not request.include_hidden and attributes & stat.FILE_ATTRIBUTE_HIDDEN:
                continue
            if stat.S_ISLNK(info.st_mode):
                info = entry.stat()
        except (OSError, UnicodeError):
            continue

        kind: Literal["directory", "file"]
        if stat.S_ISDIR(info.st_mode):
            kind = "directory"
            access = os.R_OK | os.X_OK
        elif stat.S_ISREG(info.st_mode) and request.mode != "directory":
            name = entry.name.casefold()
            if extensions and not (
                name.endswith(suffixes)
                or (prefixes and Path(name).suffix.removeprefix(".").startswith(prefixes))
            ):
                continue
            kind = "file"
            access = os.R_OK
        else:
            continue

        try:
            modified_at = datetime.fromtimestamp(info.st_mtime, UTC)
        except (OverflowError, OSError, ValueError):
            modified_at = None
        yield LocalFsEntry(
            name=entry.name,
            path=entry.path,
            kind=kind,
            size_bytes=info.st_size if kind == "file" else None,
            modified_at=modified_at,
            readable=os.access(entry.path, access),
        )


def _browse(raw_path: str, request: LocalFsListRequest, volume_roots: list[str]) -> LocalFsListing:
    try:
        directory = _resolve_directory(raw_path, volume_roots)
        current_path = str(directory)
        current_path.encode("utf-8")
        with os.scandir(directory) as scan:
            entries = heapq.nsmallest(
                _ENTRY_LIMIT + 1,
                _entries(scan, request),
                key=lambda item: (item.kind != "directory", item.name.casefold(), item.name),
            )
    except LocalFsError:
        raise
    except PermissionError as exc:
        raise LocalFsError(403, "无法访问此目录，请检查访问权限。") from exc
    except (FileNotFoundError, NotADirectoryError) as exc:
        raise LocalFsError(404, "找不到此路径，请检查后重试。") from exc
    except (ValueError, RuntimeError) as exc:
        raise LocalFsError(400, "无法解析此路径。") from exc
    except OSError as exc:
        message = (
            "路径无效。" if exc.errno in (errno.EINVAL, errno.ENAMETOOLONG) else "无法浏览此目录。"
        )
        raise LocalFsError(400, message) from exc

    return LocalFsListing(
        current_path=current_path,
        parent_path=str(directory.parent) if directory.parent != directory else None,
        roots=volume_roots,
        entries=entries[:_ENTRY_LIMIT],
        truncated=len(entries) > _ENTRY_LIMIT,
    )


def _list_directory(request: LocalFsListRequest) -> LocalFsListing:
    try:
        roots = _volume_roots()
    except OSError as exc:
        raise LocalFsError(400, "无法读取本机磁盘列表。") from exc
    if request.path:
        return _browse(request.path, request, roots)

    try:
        home = str(Path.home())
    except RuntimeError:
        home = None
    candidates = [home, *roots] if home else roots
    for candidate in dict.fromkeys(candidates):
        try:
            return _browse(candidate, request, roots)
        except LocalFsError:
            continue
    raise LocalFsError(403, "找不到可访问的本机目录，请手动填写完整路径。")


async def list_directory(request: LocalFsListRequest) -> LocalFsListing:
    return await asyncio.to_thread(_list_directory, request)
