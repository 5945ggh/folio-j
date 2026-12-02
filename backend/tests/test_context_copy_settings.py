"""Context-copy defaults survive restart and never rewrite learning content."""

import asyncio
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from pydantic import ValidationError
from support_api import api_client

from app.context_copy_schemas import ContextCopySettingsUpdate

URL = "/api/settings/context-copy"
DEFAULTS: dict[str, Any] = {
    "include_source": True,
    "before_sentences": 2,
    "after_sentences": 2,
    "before_characters": 100,
    "after_characters": 100,
    "revision": 0,
}
BUDGET_FIELDS = ("before_sentences", "after_sentences", "before_characters", "after_characters")


def update(**changes: Any) -> dict[str, Any]:
    values = {key: value for key, value in DEFAULTS.items() if key != "revision"}
    return {**values, **changes}


def old_content(database: Path) -> dict[str, list[tuple[Any, ...]]]:
    with sqlite3.connect(database) as connection:
        return {
            table: connection.execute(f'SELECT * FROM "{table}" ORDER BY rowid').fetchall()
            for (table,) in connection.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name != 'context_copy_settings'"
            )
        }


@pytest.mark.asyncio
async def test_default_roundtrip_restart_and_independent_save(tmp_path: Path) -> None:
    database = tmp_path / "settings.db"
    async with api_client(database) as client:
        defaults = await client.get(URL)
        assert defaults.status_code == 200 and defaults.json() == DEFAULTS
        with sqlite3.connect(database) as connection:
            assert connection.execute("SELECT * FROM context_copy_settings").fetchall() == []
        general = (await client.get("/api/settings")).json()
        source_id = (await client.post("/api/sources", json={"title": "保持"})).json()["id"]
        segment = await client.post(
            f"/api/sources/{source_id}/segments",
            json={"text": "対象", "context_before": "保存された前文", "context_after": "後文"},
        )
        assert segment.status_code == 201, segment.text
        before = old_content(database)
        payload = update(
            include_source=False,
            before_sentences=0,
            after_sentences=100000,
            before_characters=100000,
            after_characters=0,
        )
        saved = await client.put(URL, json=payload)
        assert saved.status_code == 200, saved.text
        expected = payload
        assert saved.json() == {**expected, "revision": 1}
        assert old_content(database) == before
        assert (await client.get("/api/settings")).json() == general
        assert (await client.get(f"/api/segments/{segment.json()['id']}")).json()[
            "context_before"
        ] == "保存された前文"
        repeated = await client.put(URL, json=payload)
        assert repeated.status_code == 200, repeated.text
        assert repeated.json() == {**expected, "revision": 2}
        assert old_content(database) == before
        saved = repeated
        assert (await client.get(URL)).json() == saved.json()
        changed_general = await client.patch(
            "/api/settings", json={"profile": {**general["profile"], "level_note": "別の設定"}}
        )
        assert changed_general.status_code == 200, changed_general.text
        assert (await client.get(URL)).json() == saved.json()
    async with api_client(database) as client:
        assert (await client.get(URL)).json() == saved.json()
        second = await client.put(URL, json=update())
        assert second.status_code == 200, second.text
        assert second.json() == {**DEFAULTS, "revision": 3}


@pytest.mark.parametrize("field", BUDGET_FIELDS)
@pytest.mark.parametrize("value", [-1, 100001, 1.5, "3", True, None])
def test_budgets_are_bounded_strict_nonnegative_integers(field: str, value: Any) -> None:
    with pytest.raises(ValidationError) as error:
        ContextCopySettingsUpdate.model_validate(update(**{field: value}))
    assert {issue["loc"] for issue in error.value.errors()} == {(field,)}


@pytest.mark.parametrize(
    "changes",
    [
        {"include_source": "true"},
        {"include_source": 1},
        {"include_source": None},
        {"expected_revision": 0},
        {"revision": 1},
        {"extra": "ignored"},
    ],
)
def test_other_fields_remain_strict(changes: dict[str, Any]) -> None:
    with pytest.raises(ValidationError) as error:
        ContextCopySettingsUpdate.model_validate(update(**changes))
    assert {issue["loc"] for issue in error.value.errors()} == {(next(iter(changes)),)}


@pytest.mark.asyncio
async def test_invalid_api_updates_preserve_saved_settings_and_revision(tmp_path: Path) -> None:
    async with api_client(tmp_path / "invalid.db") as client:
        payload = update(include_source=False, before_sentences=7, after_characters=91)
        saved = await client.put(URL, json=payload)
        assert saved.status_code == 200, saved.text
        expected = payload
        assert saved.json() == {**expected, "revision": 1}
        for field, value in (
            ("include_source", "false"),
            ("before_sentences", True),
            ("before_sentences", -1),
            ("before_sentences", 100001),
            ("expected_revision", 1),
            ("revision", 2),
            ("extra", "ignored"),
        ):
            invalid = {**payload, field: value}
            result = await client.put(URL, json=invalid)
            assert result.status_code == 422, result.text
            assert (await client.get(URL)).json() == saved.json()


@pytest.mark.asyncio
async def test_put_requires_complete_group_and_serializes_first_write(tmp_path: Path) -> None:
    database = tmp_path / "concurrent.db"
    async with api_client(database) as client:
        assert (await client.put(URL, json={"include_source": False})).status_code == 422
        first, second = await asyncio.gather(
            client.put(
                URL, json=update(before_sentences=1, after_sentences=11, include_source=False)
            ),
            client.put(URL, json=update(before_sentences=2, after_sentences=22)),
        )
        assert first.status_code == second.status_code == 200
        assert sorted((first.json()["revision"], second.json()["revision"])) == [1, 2]
        later = max((first.json(), second.json()), key=lambda value: value["revision"])
        assert (await client.get(URL)).json() == later
        assert (
            first.json()["before_sentences"],
            first.json()["after_sentences"],
            first.json()["include_source"],
        ) == (1, 11, False)
        assert (second.json()["before_sentences"], second.json()["after_sentences"]) == (2, 22)
        saved = await client.put(URL, json=update(before_sentences=9))
        assert saved.status_code == 200, saved.text
        assert saved.json()["before_sentences"] == 9 and saved.json()["revision"] == 3
    with sqlite3.connect(database) as connection:
        assert connection.execute("SELECT count(*) FROM context_copy_settings").fetchone() == (1,)
        for table in ("runs", "chat_threads", "chat_jobs"):
            assert connection.execute(f"SELECT count(*) FROM {table}").fetchone() == (0,)


@pytest.mark.asyncio
async def test_existing_revision_writes_serialize_and_other_context_settings_stay_independent(
    tmp_path: Path,
) -> None:
    database = tmp_path / "existing.db"
    async with api_client(database) as client:
        segment_defaults = (await client.get("/api/settings/segment-context")).json()
        assert (await client.put(URL, json=update())).status_code == 200
        first, second = await asyncio.gather(
            client.put(URL, json=update(before_characters=123)),
            client.put(URL, json=update(before_characters=456)),
        )
        assert first.status_code == second.status_code == 200
        assert sorted((first.json()["revision"], second.json()["revision"])) == [2, 3]
        later = max((first.json(), second.json()), key=lambda value: value["revision"])
        assert (await client.get(URL)).json() == later
        assert (await client.get("/api/settings/segment-context")).json() == segment_defaults


@pytest.mark.asyncio
async def test_database_rejects_invalid_settings(tmp_path: Path, subtests: pytest.Subtests) -> None:
    database = tmp_path / "constraints.db"
    cases = [
        ("id", 2),
        ("include_source", 2),
        ("include_source", -1),
        ("include_source", 0.5),
        ("revision", -1),
        ("revision", 0.5),
        *((field, value) for field in BUDGET_FIELDS for value in (-1, 100001, 0.5)),
    ]
    async with api_client(database) as client:
        assert (await client.put(URL, json=update())).status_code == 200
        for field, value in cases:
            with subtests.test(field=field, value=value):
                with sqlite3.connect(database) as connection, pytest.raises(sqlite3.IntegrityError):
                    connection.execute(f"UPDATE context_copy_settings SET {field} = ?", (value,))
                assert (await client.get(URL)).json() == {**DEFAULTS, "revision": 1}
