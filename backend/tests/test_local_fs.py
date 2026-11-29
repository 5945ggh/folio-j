import asyncio
from collections.abc import Iterator
from contextlib import AbstractContextManager
from os import DirEntry
from pathlib import Path

import httpx
import pytest

from app.main import create_app
from app.services import local_fs


@pytest.mark.asyncio
async def test_listing_filters_and_sorts_metadata_from_a_single_directory(tmp_path: Path) -> None:
    directory = tmp_path / "資料 📚"
    home_path = str(await asyncio.to_thread(tmp_path.resolve))
    directory.mkdir()
    (directory / "z-folder").mkdir()
    (directory / "A-folder").mkdir()
    (directory / "game.txt").touch()
    (directory / "細字.SQLITE3").write_bytes(b"not returned in the listing")
    (directory / ".hidden.db").touch()
    (directory / "another.db").touch()

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app()),
        base_url="http://127.0.0.1:8010",
    ) as client:
        home = await client.get("/api/local-fs/list", params={"mode": "directory"})
        assert home.json()["current_path"] == home_path

        matching = await client.get(
            "/api/local-fs/list",
            params={"path": str(directory), "mode": "file", "extensions": [".sqlite3", "db"]},
        )
        assert matching.status_code == 200
        assert matching.headers["Cache-Control"] == "no-store"
        data = matching.json()
        assert data["current_path"] == str(directory.resolve())
        assert data["parent_path"] == home_path
        assert Path(directory.anchor).as_posix().casefold() in {
            Path(root).as_posix().casefold() for root in data["roots"]
        }
        assert [entry["name"] for entry in data["entries"]] == [
            "A-folder",
            "z-folder",
            "another.db",
            "細字.SQLITE3",
        ]
        folder, _, _, file = data["entries"]
        assert folder["kind"] == "directory"
        assert folder["size_bytes"] is None
        assert file == {
            "name": "細字.SQLITE3",
            "path": str((directory / "細字.SQLITE3").resolve()),
            "kind": "file",
            "size_bytes": len(b"not returned in the listing"),
            "modified_at": file["modified_at"],
            "readable": True,
        }
        assert file["modified_at"]
        assert "not returned in the listing" not in matching.text
        assert not data["truncated"]

        unfiltered = await client.get(
            "/api/local-fs/list",
            params={"path": str(directory / "another.db"), "include_hidden": True},
        )
        assert unfiltered.json()["current_path"] == str(directory.resolve())
        assert {entry["name"] for entry in unfiltered.json()["entries"]} >= {
            ".hidden.db",
            "game.txt",
        }


@pytest.mark.asyncio
async def test_listing_truncates_after_sorting_directories_before_files(tmp_path: Path) -> None:
    for index in range(2000, -1, -1):
        (tmp_path / f"{index:04}.db").touch()
    (tmp_path / "z-last-folder").mkdir()

    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app()),
        base_url="http://127.0.0.1:8010",
    ) as client:
        response = await client.get("/api/local-fs/list", params={"path": str(tmp_path)})

    assert response.status_code == 200
    data = response.json()
    assert data["truncated"]
    assert len(data["entries"]) == 2000
    assert data["entries"][0]["name"] == "z-last-folder"
    assert data["entries"][1]["name"] == "0000.db"
    assert data["entries"][-1]["name"] == "1998.db"


@pytest.mark.asyncio
async def test_path_errors_and_unavailable_home_have_usable_results(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    blocked = tmp_path / "blocked"
    blocked.mkdir()
    real_scandir = local_fs.os.scandir

    def guarded_scandir(path: Path) -> AbstractContextManager[Iterator[DirEntry[str]]]:
        if path == blocked.resolve():
            raise PermissionError("sensitive error")
        return real_scandir(path)

    monkeypatch.setattr(local_fs.os, "scandir", guarded_scandir)
    monkeypatch.setenv("HOME", str(blocked))
    monkeypatch.setenv("USERPROFILE", str(blocked))
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app()),
        base_url="http://127.0.0.1:8010",
    ) as client:
        root = await client.get("/api/local-fs/list", params={"mode": "directory"})
        denied = await client.get("/api/local-fs/list", params={"path": str(blocked)})
        missing = await client.get("/api/local-fs/list", params={"path": str(tmp_path / "missing")})
        relative = await client.get("/api/local-fs/list", params={"path": "relative"})
        nul = await client.get("/api/local-fs/list", params={"path": str(tmp_path / "nul\0path")})

    assert root.status_code == 200
    assert root.json()["parent_path"] is None
    assert root.json()["current_path"] in root.json()["roots"]
    assert denied.status_code == 403
    assert "sensitive error" not in denied.text
    assert missing.status_code == 404
    assert relative.status_code == nul.status_code == 400


@pytest.mark.parametrize(
    ("peer", "headers", "expected"),
    [
        ("127.0.0.1", {}, 200),
        ("::1", {"Host": "[::1]:8010"}, 200),
        ("::ffff:127.0.0.1", {"Host": "localhost:8010"}, 200),
        ("127.0.0.1", {"Host": "127.0.0.1:5187", "Origin": "http://127.0.0.1:5187"}, 200),
        ("192.0.2.10", {"X-Forwarded-For": "127.0.0.1"}, 403),
        ("testclient", {}, 403),
        ("127.0.0.1", {"Host": "evil.example"}, 403),
        ("127.0.0.1", {"Host": "127.0.0.1:invalid"}, 403),
        ("127.0.0.1", {"Origin": "http://evil.example"}, 403),
        ("127.0.0.1", {"Origin": "http://127.0.0.1:5187"}, 403),
        ("127.0.0.1", {"Sec-Fetch-Site": "same-site"}, 403),
    ],
)
@pytest.mark.asyncio
async def test_listing_requires_loopback_peer_and_local_origin(
    peer: str, headers: dict[str, str], expected: int
) -> None:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=create_app(), client=(peer, 50000)),
        base_url="http://127.0.0.1:8010",
    ) as client:
        response = await client.get("/api/local-fs/list", headers=headers)
    assert response.status_code == expected
