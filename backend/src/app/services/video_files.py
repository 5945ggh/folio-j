"""Resolve user-selected local files and sample a video without loading it in memory."""

import hashlib
import os
import stat
import sys
from pathlib import Path
from typing import BinaryIO

from fastapi import HTTPException

from app.platform_io import is_local_windows_drive

VIDEO_EXTENSIONS = {".mp4", ".mkv", ".webm"}
SUBTITLE_EXTENSIONS = {".ass", ".srt"}
_SAMPLE_BYTES = 64 * 1024


def local_file(value: str, extensions: set[str]) -> Path:
    try:
        path = Path(value)
        if not path.is_absolute() or "\0" in value:
            raise ValueError
        if sys.platform == "win32" and not is_local_windows_drive(path.anchor):
            raise ValueError
        path = path.resolve(strict=True)
        if sys.platform == "win32" and not is_local_windows_drive(path.anchor):
            raise ValueError
        if path.suffix.lower() not in extensions:
            raise HTTPException(422, "此文件的扩展名不受支持")
        if not path.is_file():
            raise ValueError
        return path
    except (ValueError, OSError, RuntimeError) as exc:
        raise HTTPException(422, "请选择可读取的本机普通文件，并提供完整路径") from exc


def _open_regular(path: Path) -> BinaryIO:
    # A file replaced by a FIFO between selection and open must not block a worker.
    handle = os.fdopen(
        os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)), "rb"
    )
    if not stat.S_ISREG(os.fstat(handle.fileno()).st_mode):
        handle.close()
        raise OSError("not a regular file")
    return handle


def subtitle_bytes(path: Path, limit: int) -> bytes:
    try:
        with _open_regular(path) as source:
            data = source.read(limit + 1)
    except OSError as exc:
        raise HTTPException(422, "无法读取字幕文件") from exc
    if len(data) > limit:
        raise HTTPException(422, "字幕文件超过大小限制")
    return data


def fingerprint(path: Path) -> str:
    try:
        with _open_regular(path) as source:
            size = os.fstat(source.fileno()).st_size
            digest = hashlib.sha256(b"folio-j-media-v1\0" + size.to_bytes(8, "big"))
            digest.update(source.read(_SAMPLE_BYTES))
            source.seek(max(0, size - _SAMPLE_BYTES))
            digest.update(source.read(_SAMPLE_BYTES))
            return digest.hexdigest()
    except OSError as exc:
        raise HTTPException(422, "无法读取本机视频文件") from exc
