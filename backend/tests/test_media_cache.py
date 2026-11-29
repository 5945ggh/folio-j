"""Ownership checks used before playback recovery scans an existing directory."""

from pathlib import Path

import pytest

from app.media_cache import initialize_media_cache_directory, media_cache_directory

_PROXY_NAME = f"{'0' * 26}__{'0' * 64}.mp4"


def test_cache_initializes_database_sibling_and_reopens_empty_directory(tmp_path: Path) -> None:
    directory = media_cache_directory(tmp_path / "library.sqlite3")
    assert directory == tmp_path / "library.sqlite3.media-cache"
    initialize_media_cache_directory(directory)
    initialize_media_cache_directory(directory)
    assert directory.is_dir()
    assert list(directory.iterdir()) == []


def test_existing_cache_preserves_unrelated_files(tmp_path: Path) -> None:
    directory = tmp_path / "app.db.media-cache"
    directory.mkdir()
    (directory / _PROXY_NAME).write_bytes(b"previous proxy")
    unrelated = directory / "original.mp4"
    unrelated.write_bytes(b"original video")

    initialize_media_cache_directory(directory)

    assert unrelated.read_bytes() == b"original video"


@pytest.mark.parametrize("reserved", ["manifest.json", "app.db", "original.mp4"])
def test_rejects_existing_directory_with_other_contents(tmp_path: Path, reserved: str) -> None:
    directory = tmp_path / "app.db.media-cache"
    directory.mkdir()
    unrelated = directory / reserved
    unrelated.write_bytes(b"user data")
    if reserved != "original.mp4":
        (directory / _PROXY_NAME).write_bytes(b"proxy-shaped name")
    before = {entry.name: entry.read_bytes() for entry in directory.iterdir()}

    with pytest.raises(OSError, match="occupied"):
        initialize_media_cache_directory(directory)

    assert {entry.name: entry.read_bytes() for entry in directory.iterdir()} == before
