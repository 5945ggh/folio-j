"""Shared path and directory ownership rules for derived video files."""

import os
import re
import stat
from pathlib import Path

from app.ids import ALPHABET
from app.platform_io import chmod_posix, is_link_or_reparse, make_private_directory

_MATERIAL_ID = rf"[{ALPHABET}]{{26}}"
_CACHE_STEM = rf"(?P<material_id>{_MATERIAL_ID})__(?P<digest>[0-9a-f]{{64}})"
MEDIA_CACHE_FILE = re.compile(rf"{_CACHE_STEM}\.mp4")
MEDIA_CACHE_TEMPORARY_FILE = re.compile(rf"{_CACHE_STEM}\.part\.{_MATERIAL_ID}\.mp4")


def media_cache_directory(database_path: Path) -> Path:
    return database_path.with_name(database_path.name + ".media-cache")


def initialize_media_cache_directory(directory: Path) -> None:
    """Create the cache or recognize an existing cache before changing it."""
    try:
        make_private_directory(directory)
    except FileExistsError:
        if is_link_or_reparse(directory) or not stat.S_ISDIR(directory.lstat().st_mode):
            raise OSError("cache directory is not a regular directory") from None
        # A native backup or restored library may already occupy this path.
        if any(os.path.lexists(directory / name) for name in ("manifest.json", "app.db")):
            raise OSError("cache directory is occupied by a backup or a library") from None
        entries = list(directory.iterdir())
        if entries and not any(_is_cache_entry(path) for path in entries):
            raise OSError("cache directory is occupied by unrelated files") from None
        chmod_posix(directory, 0o700)


def _is_cache_entry(path: Path) -> bool:
    name = path.name
    if not (MEDIA_CACHE_FILE.fullmatch(name) or MEDIA_CACHE_TEMPORARY_FILE.fullmatch(name)):
        return False
    return stat.S_ISREG(path.lstat().st_mode) and not is_link_or_reparse(path)
