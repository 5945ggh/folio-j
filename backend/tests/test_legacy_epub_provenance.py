"""Replay literal rows captured via the HTTP API and offline worker at 4099695a."""

import json
import sqlite3
from pathlib import Path
from typing import Any

import pytest
from support_api import chat_client
from support_segment_provenance import compiled_provenance, setup_material

from app.provenance_schemas import reference_adapter
from app.services.material_provenance import identity_sha256


@pytest.mark.asyncio
async def test_legacy_epub_rows_replay_and_resolve(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = Path(__file__).with_name("fixtures") / "legacy-epub-provenance-v1.json"
    rows: dict[str, dict[str, Any]] = json.loads(fixture.read_text(encoding="utf-8"))
    origin = rows["segment_material_provenance"]
    task = rows["translation_tasks"]
    fixed_identity = "dad7ded222b67c4978b48fae42da8854063593511b1ef4ac3098fd6755408772"
    reference = reference_adapter.validate_json(origin["payload"])
    assert (
        identity_sha256(reference)
        == origin["identity_sha256"]
        == task["identity_sha256"]
        == fixed_identity
    )
    material_ids = iter([origin["material_id"], origin["version_id"]])
    monkeypatch.setattr("app.services.materials.compile_epub_bytes", compiled_provenance)
    monkeypatch.setattr("app.services.materials.new_ulid", lambda: next(material_ids))
    monkeypatch.setattr("app.services.sources.new_ulid", lambda: origin["source_id"])
    path = tmp_path / "legacy.db"
    async with chat_client(path) as (client, _app):
        source, material = await setup_material(client)
        with sqlite3.connect(path) as database:
            for table, row in rows.items():
                database.execute(
                    f"INSERT INTO {table} ({','.join(row)}) VALUES ({','.join('?' for _ in row)})",
                    tuple(row.values()),
                )
        segments = f"/api/sources/{source}/segments"
        detail = f"/api/segments/{origin['segment_id']}"
        translations = f"/api/materials/{material['id']}/translations"
        creation = json.loads(origin["request_payload"])
        acceptance = json.loads(task["request_payload"])
        del acceptance["path_material_id"]
        for item in acceptance["material_provenance"]["ranges"]:
            assert item.pop("prefix") == item.pop("suffix") == ""
        assert (
            "kind" not in creation["material_provenance"]
            and "kind" not in acceptance["material_provenance"]
        )
        for explicit in (False, True):
            if explicit:
                creation["material_provenance"]["kind"] = "epub_ranges_v1"
                acceptance["material_provenance"]["kind"] = "epub_ranges_v1"
            saved = await client.post(segments, json=creation)
            assert saved.status_code == 201 and saved.json()["id"] == origin["segment_id"]
            matched = await client.post(
                segments + "/material-provenance/matches", json=creation["material_provenance"]
            )
            assert [row["id"] for row in matched.json()["segments"]] == [origin["segment_id"]]
            accepted = await client.post(translations, json=acceptance)
            assert accepted.status_code == 200 and accepted.json()["id"] == task["id"]
        expected = json.loads(origin["payload"]) | {"kind": "epub_ranges_v1"}
        assert (await client.get(detail)).json()["material_provenance"] == expected
        assert (await client.get(segments)).json()[0]["material_provenance"] == expected
        resolved = (await client.get(detail + "/material-provenance")).json()
        assert resolved["status"] == "resolved" and resolved["chapter_id"] == "c1"
        history = (
            await client.get(translations, params={"identity_sha256": fixed_identity})
        ).json()
        assert history["tasks"][0]["material_provenance"] == expected
        result = history["results"][0]
        assert result["material_provenance"] == expected and result["parts"] == resolved["parts"]
        assert result["translation"] == "历史译文" and result["identity_sha256"] == fixed_identity
        assert result["adopted_segment_ids"] == [origin["segment_id"]]
        assert (await client.get(detail + "/translation-results")).json() == [result]
        assert (await client.get(detail)).json()["translation"] == "编辑后译文"
        assert (await client.post(segments, json=creation | {"note": "changed"})).status_code == 409
        assert (
            await client.post(translations, json=acceptance | {"context_after": "changed"})
        ).status_code == 409
