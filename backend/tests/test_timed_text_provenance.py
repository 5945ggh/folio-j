"""Public segment and translation flows over an immutable, overlapping bilingual timeline."""

import asyncio
import hashlib
import json
import sqlite3
from pathlib import Path
from typing import Any
from uuid import uuid4

import pytest
from fastapi import FastAPI
from httpx import AsyncClient
from sqlalchemy.ext.asyncio import AsyncSession
from support_api import accept, chat_client, seed_chat
from support_api import offline_chat_discovery as offline_chat_discovery
from support_chat_snapshots import accepted_input
from test_video_import import LOCAL, upload
from test_video_playback import fake_probe as fake_probe

from app.backup import create_backup, restore_backup
from app.launcher import migrate
from app.llm.adapters import GenerateResult
from app.services import context_provenance, material_provenance, translations
from app.video_player_schemas import PrimaryPlayerCue, VideoPlayerResponse

PRIMARY = (
    "00:00:03,000 --> 00:00:04,000\n猫𠮷猫\n\n"
    "00:00:01,250 --> 00:00:08,000\n猫𠮷猫\n\n"
    "00:00:02,000 --> 00:00:02,500\nか\u3099"
)
SECONDARY = "00:00:03,000 --> 00:00:04,000\n副字幕"


async def import_video(client: AsyncClient, source: str, movie: Path) -> VideoPlayerResponse:
    await asyncio.to_thread(movie.write_bytes, b"offline video fixture")
    imported = await client.post(
        f"/api/sources/{source}/videos",
        headers=LOCAL,
        json={
            "title": "猫の声",
            "media_path": str(movie),
            "primary": upload(PRIMARY),
            "secondary": upload(SECONDARY),
        },
    )
    assert imported.status_code == 200, imported.text
    response = await client.get(
        f"/api/videos/{imported.json()['material_id']}/player", headers=LOCAL
    )
    assert response.status_code == 200, response.text
    return VideoPlayerResponse.model_validate_json(response.content)


def span(cue: PrimaryPlayerCue, start: int, end: int) -> dict[str, Any]:
    return dict(
        cue_id=cue.cue_id,
        start=start,
        end=end,
        exact=cue.text[start:end],
        text_sha256=cue.text_sha256,
    )


def target(player: VideoPlayerResponse, *ranges: dict[str, Any]) -> dict[str, Any]:
    return dict(
        kind="timed_text_v1",
        contract_version="1",
        material_id=player.material_id,
        version_id=player.version_id,
        ranges=list(ranges),
    )


@pytest.mark.asyncio
async def test_verified_primary_ranges_and_write_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    database = tmp_path / "app.db"
    async with chat_client(database) as (client, _app):
        source = (await client.post("/api/sources", json={"title": "字幕"})).json()["id"]
        player = await import_video(client, source, tmp_path / "movie.mkv")
        first, middle, last = player.primary_cues
        assert [first.cue_id, middle.cue_id, last.cue_id] == ["cue-2", "cue-3", "cue-1"]
        assert player.secondary_cues[0].cue_id == last.cue_id
        assert first.text_sha256 == hashlib.sha256("猫𠮷猫".encode()).hexdigest()
        assert (
            middle.text == "が" and middle.text_sha256 == hashlib.sha256("が".encode()).hexdigest()
        )
        path = f"/api/sources/{source}/segments"
        matches = path + "/material-provenance/matches"
        combined = target(
            player, span(first, 1, 2), span(first, 2, 3), span(middle, 0, 1), span(last, 0, 2)
        )
        body = {"request_id": str(uuid4()), "material_provenance": combined}
        saved = await client.post(path, json=body)
        assert saved.status_code == 201, saved.text
        assert (await client.post(path, json=body)).json() == saved.json()
        saved_ref = saved.json()["material_provenance"]
        assert saved.json()["text"] == "𠮷猫\nが\n猫𠮷"
        assert saved_ref["ranges"] == [
            span(first, 1, 3) | {"prefix": "猫", "suffix": ""},
            span(middle, 0, 1) | {"prefix": "", "suffix": ""},
            span(last, 0, 2) | {"prefix": "", "suffix": "猫"},
        ]
        assert (await client.post(matches, json=saved_ref)).json()["segments"] == [saved.json()]
        detail = f"/api/segments/{saved.json()['id']}/material-provenance"
        assert (await client.post(detail + "/select", json=combined)).json() == saved.json()
        resolved = (await client.get(detail)).json()
        assert (
            resolved["kind"] == "timed_text_v1"
            and resolved["assembly_rule"] == "cue-newline-nfc-v1"
        )
        assert "parts" not in resolved and "chapter_id" not in resolved
        location = resolved["location"]
        assert (location["start_ms"], location["end_ms"]) == (1250, 8000)
        assert [piece["end_ms"] for piece in location["cue_ranges"]] == [8000, 2500, 4000]
        assert (await client.get(path)).json() == [saved.json()]
        other_source = (await client.post("/api/sources", json={"title": "其他"})).json()["id"]
        assert (
            await client.post(f"/api/sources/{other_source}/segments", json=body)
        ).status_code == 404
        for invalid in (
            target(player, span(first, 0, 3), span(last, 0, 1)),
            target(player, span(first, 0, 1), span(middle, 0, 1)),
            target(player, span(middle, 0, 1), span(last, 1, 3)),
            target(player, span(first, 0, 1), span(first, 2, 3)),
            target(
                player,
                span(last, 0, 2)
                | {"exact": "副字", "text_sha256": hashlib.sha256("副字幕".encode()).hexdigest()},
            ),
            target(player, span(first, 1, 2) | {"exact": "猫"}),
            target(player, span(first, 1, 2) | {"text_sha256": "0" * 64}),
        ):
            assert (await client.post(matches, json=invalid)).status_code == 422
        assert (
            await client.post(matches, json=combined | {"version_id": "old"})
        ).status_code == 409
        entered = asyncio.Event()
        original = material_provenance.begin_write

        async def begin(session: AsyncSession) -> None:
            entered.set()
            await original(session)

        monkeypatch.setattr(material_provenance, "begin_write", begin)
        with sqlite3.connect(database) as writer:
            writer.execute("BEGIN IMMEDIATE")
            writer.execute(
                "UPDATE materials SET deleted_at=CURRENT_TIMESTAMP WHERE id=?",
                (player.material_id,),
            )
            pending = asyncio.create_task(
                client.post(path, json=body | {"request_id": str(uuid4())})
            )
            await asyncio.wait_for(entered.wait(), 5)
            writer.commit()
        assert (await pending).status_code == 404
        assert len((await client.get(path)).json()) == 1


async def complete(
    client: AsyncClient, app: FastAPI, path: str, body: dict[str, Any]
) -> dict[str, Any]:
    accepted = await client.post(path, json=body)
    assert accepted.status_code == 200, accepted.text
    replay = await client.post(path, json=body)
    assert replay.status_code == 200 and replay.json()["id"] == accepted.json()["id"]
    task_id = accepted.json()["id"]
    await translations.execute(app, task_id)
    task = (await client.get(f"/api/translation-tasks/{task_id}")).json()
    assert task["status"] == "succeeded", task
    return (await client.get(f"/api/translation-results/{task['result_id']}")).json()


@pytest.mark.asyncio
async def test_saved_identity_rejects_another_cue_with_identical_text(
    tmp_path: Path, fake_probe: None
) -> None:
    database = tmp_path / "identity.db"
    async with chat_client(database) as (client, _app):
        source = (await client.post("/api/sources", json={"title": "字幕"})).json()["id"]
        player = await import_video(client, source, tmp_path / "movie.mkv")
        first, _, last = player.primary_cues
        assert first.text == last.text and first.start_ms != last.start_ms
        segments = f"/api/sources/{source}/segments"
        created = await client.post(
            segments,
            json={
                "request_id": str(uuid4()),
                "material_provenance": target(player, span(first, 0, 3)),
            },
        )
        assert created.status_code == 201, created.text
        segment = created.json()
        detail = f"/api/segments/{segment['id']}"
        swapped = target(player, span(last, 0, 3))
        with sqlite3.connect(database) as connection:
            connection.execute(
                "UPDATE segment_material_provenance SET "
                "payload=json_set(payload,'$.ranges[0].cue_id',?) WHERE segment_id=?",
                (last.cue_id, segment["id"]),
            )
        assert (await client.get(detail)).json()["text"] == first.text
        resolved = (await client.get(detail + "/material-provenance")).json()
        catalog = (await client.get(f"/api/sources/{source}/catalog/segments")).json()
        for origin in (resolved, catalog["items"][0]["provenance_summary"]):
            assert origin["status"] == "snapshot_mismatch" and origin["kind"] == "timed_text_v1"
            assert origin["location"] is None and origin["display"] == origin["title"]
        selected = await client.post(detail + "/material-provenance/select", json=swapped)
        assert (
            selected.status_code == 409 and selected.json()["detail"]["code"] == "stale_provenance"
        )


@pytest.mark.asyncio
async def test_manual_and_broken_projections_never_invent_an_epub(
    tmp_path: Path, fake_probe: None
) -> None:
    database = tmp_path / "broken.db"
    async with chat_client(database) as (client, _app):
        source = (await client.post("/api/sources", json={"title": "字幕"})).json()["id"]
        player = await import_video(client, source, tmp_path / "movie.mkv")
        segments = f"/api/sources/{source}/segments"
        manual = (await client.post(segments, json={"text": "手动"})).json()["id"]
        reference = target(player, span(player.primary_cues[0], 0, 1))
        saved = (
            await client.post(
                segments, json={"request_id": str(uuid4()), "material_provenance": reference}
            )
        ).json()["id"]
        for material_id, payload, expected_kind in (
            (player.material_id, "broken-json", "timed_text_v1"),
            ("missing", '{"kind":"timed_text_v1"}', "timed_text_v1"),
            ("missing", "{}", "unknown"),
        ):
            with sqlite3.connect(database) as connection:
                connection.execute(
                    "UPDATE segment_material_provenance SET material_id=?,payload=? "
                    "WHERE segment_id=?",
                    (material_id, payload, saved),
                )
            catalog = (await client.get(f"/api/sources/{source}/catalog/segments")).json()
            summaries = {item["id"]: item["provenance_summary"] for item in catalog["items"]}
            for segment_id, kind, status in (
                (manual, "unknown", "none"),
                (saved, expected_kind, "invalid_reference"),
            ):
                detail = f"/api/segments/{segment_id}"
                row = (await client.get(detail)).json()
                assert row["material_provenance"] is None and row["text"] == (
                    "手动" if segment_id == manual else "猫"
                )
                assert row["material_provenance_error"] == (
                    None if segment_id == manual else "invalid_reference"
                )
                for origin in (
                    (await client.get(detail + "/material-provenance")).json(),
                    summaries[segment_id],
                ):
                    assert (origin["kind"], origin["status"]) == (kind, status)
                    assert not {
                        "parts",
                        "chapter_id",
                        "chapter_percent",
                        "chapter_title",
                    }.intersection(origin)
                    assert origin.get("location") is None
                    if kind == "unknown":
                        assert "assembly_rule" not in origin


@pytest.mark.asyncio
async def test_adoption_rejects_tampered_translation_location(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    async def generate(*_args: Any) -> GenerateResult:
        return GenerateResult("译文", True, None, None)

    monkeypatch.setattr(translations, "generate_text", generate)
    database = tmp_path / "adopt.db"
    async with chat_client(database) as (client, app):
        seed = await seed_chat(client)
        source = seed["source"]["id"]
        await client.put(
            "/api/settings/translation",
            json={"model_id": seed["model"]["id"], "expected_revision": 0},
        )
        player = await import_video(client, source, tmp_path / "movie.mkv")
        first, _, last = player.primary_cues
        reference = target(player, span(first, 0, 1))
        material = f"/api/materials/{player.material_id}"
        request = dict(
            source_id=source, text="猫", material_provenance=reference, request_id=str(uuid4())
        )
        result = await complete(client, app, material + "/translations", request)
        segments = f"/api/sources/{source}/segments"
        body = dict(
            request_id=str(uuid4()),
            material_provenance=reference,
            translation_result_id=result["id"],
        )
        saved = await client.post(segments, json=body)
        assert saved.status_code == 201, saved.text
        other = await complete(
            client,
            app,
            material + "/translations",
            request
            | {"material_provenance": target(player, span(last, 0, 1)), "request_id": str(uuid4())},
        )
        tampered = await complete(
            client, app, material + "/translations", request | {"request_id": str(uuid4())}
        )
        location = result["location"]
        for wrong in (
            other["location"],
            location | {"start_ms": last.start_ms},
            location | {"cue_ranges": [location["cue_ranges"][0] | {"end": 2}]},
        ):
            with sqlite3.connect(database) as connection:
                connection.execute(
                    "UPDATE translation_tasks SET payload=json_set(payload,'$.location',json(?)) "
                    "WHERE id=?",
                    (json.dumps(wrong), tampered["task_id"]),
                )
            rejected = await client.post(
                segments,
                json=body | {"request_id": str(uuid4()), "translation_result_id": tampered["id"]},
            )
            assert (
                rejected.status_code == 422
                and rejected.json()["detail"]["code"] == "invalid_provenance"
            )
        assert {row["id"] for row in (await client.get(segments)).json()} == {
            seed["segment"]["id"],
            saved.json()["id"],
        }
        assert (await client.get(f"/api/translation-results/{tampered['id']}")).json()[
            "adopted_segment_ids"
        ] == []
        assert (await client.delete(material)).status_code == 204
        adopted = (
            await client.get(f"/api/segments/{saved.json()['id']}/translation-results")
        ).json()
        assert [row["id"] for row in adopted] == [result["id"]]
        assert adopted[0]["location"] == location and adopted[0]["material_deleted"]


@pytest.mark.asyncio
async def test_timed_translations_survive_media_changes_removal_and_native_restore(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None
) -> None:
    entered, release = asyncio.Event(), asyncio.Event()
    delay = False

    async def generate(*_args: Any) -> GenerateResult:
        if delay:
            entered.set()
            await release.wait()
        return GenerateResult("译文", True, None, None)

    monkeypatch.setattr(translations, "generate_text", generate)
    database = tmp_path / "app.db"
    await asyncio.to_thread(migrate, database, False)
    async with chat_client(database) as (client, app):
        seed = await seed_chat(client)
        source = seed["source"]["id"]
        assert (
            await client.put(
                "/api/settings/translation",
                json={"model_id": seed["model"]["id"], "expected_revision": 0},
            )
        ).status_code == 200
        movie = tmp_path / "original.mkv"
        player = await import_video(client, source, movie)
        video = f"/api/videos/{player.material_id}"
        segments = f"/api/sources/{source}/segments"
        history = f"/api/materials/{player.material_id}/translations"
        first, _, last = player.primary_cues
        first_ref = target(player, span(first, 2, 3))
        other_ref = target(player, span(last, 2, 3))
        request = dict(
            source_id=source, text="猫", material_provenance=first_ref, request_id=str(uuid4())
        )
        result = await complete(client, app, history, request)
        retried = await complete(client, app, history, request | {"request_id": str(uuid4())})
        other = await complete(
            client,
            app,
            history,
            request | {"material_provenance": other_ref, "request_id": str(uuid4())},
        )
        assert "parts" not in result and "chapter_id" not in result
        assert result["identity_sha256"] == retried["identity_sha256"] != other["identity_sha256"]
        segment_body = dict(
            request_id=str(uuid4()),
            material_provenance=first_ref,
            translation_result_id=result["id"],
            translation="保存译文",
        )
        for distinct in (other_ref, target(player, span(first, 0, 1))):
            assert (
                await client.post(segments, json=segment_body | {"material_provenance": distinct})
            ).status_code == 422
        created = await client.post(segments, json=segment_body)
        assert created.status_code == 201, created.text
        segment = created.json()
        detail = f"/api/segments/{segment['id']}"
        location = result["location"]
        assert result["material_provenance"]["ranges"][0]["prefix"] == "猫𠮷"
        matches = segments + "/material-provenance/matches"
        assert (await client.post(matches, json=other_ref)).json()["segments"] == []
        assert (await client.post(matches, json=first_ref)).json()["segments"] == [segment]

        async def assert_readable() -> None:
            resolved = (await client.get(detail + "/material-provenance")).json()
            assert resolved["status"] == "resolved" and resolved["location"] == location
            items = (await client.get(f"/api/sources/{source}/catalog/segments")).json()["items"]
            summary = next(
                item["provenance_summary"] for item in items if item["id"] == segment["id"]
            )
            assert summary["location"] == location and "chapter_percent" not in summary
            assert (
                location["position_label"]
                in (await client.get(detail + "/explanation-prompt")).json()["prompt"]
            )
            async with app.state.session_factory() as session:
                prepared = await context_provenance.prepare(session, segment["id"])
                assert prepared and await prepared.matches(session, segment["id"])
                assert prepared.value.model_dump()["location"] == location
            page = (
                await client.get(history, params={"identity_sha256": result["identity_sha256"]})
            ).json()
            assert [item["id"] for item in page["results"]] == [retried["id"], result["id"]]
            assert all(item["location"] == location for item in page["results"])

        await assert_readable()
        movie.unlink()
        await assert_readable()
        rebound = tmp_path / "rebound.mkv"
        rebound.write_bytes(b"different video fixture")
        assert (
            await client.put(video + "/binding", headers=LOCAL, json={"media_path": str(rebound)})
        ).status_code == 204
        await assert_readable()
        revision = (await client.get(video + "/player", headers=LOCAL)).json()["binding"][
            "binding_revision"
        ]
        updated = await client.patch(
            video + "/binding/preferences",
            headers=LOCAL,
            json={
                "expected_binding_revision": revision,
                "sync_offset_ms": 750,
                "preferred_audio_stream": 2,
            },
        )
        assert updated.status_code == 200, updated.text
        await assert_readable()
        assert (
            await client.put(video + "/binding", headers=LOCAL, json={"media_path": None})
        ).status_code == 204
        await assert_readable()
        thread = await client.post(detail + "/threads", json={"request_id": str(uuid4())})
        assert thread.status_code == 201, thread.text
        job = await accept(client, seed | {"segment": segment, "thread": thread.json()})
        snapshot = accepted_input(database, job["id"])
        assert location["position_label"] in snapshot["messages"][-2]["content"]
        assert snapshot["segment"]["material_provenance"]["version_id"] == player.version_id

        pending = (await client.post(history, json=request | {"request_id": str(uuid4())})).json()
        delay = True
        execution = asyncio.create_task(translations.execute(app, pending["id"]))
        try:
            await asyncio.wait_for(entered.wait(), 5)
            removed = await client.delete(history + "/" + result["identity_sha256"])
            assert removed.json()["cancelled_task_ids"] == [pending["id"]]
        finally:
            release.set()
            await execution
        page = (await client.get(history)).json()
        assert [item["id"] for item in page["results"]] == [other["id"]]
        with sqlite3.connect(database) as connection:
            assert connection.execute(
                "SELECT status,result_id FROM translation_tasks WHERE id=?", (pending["id"],)
            ).fetchone() == ("cancelled", None)
        adopted = (await client.get(detail + "/translation-results")).json()
        assert adopted[0]["location"] == location and adopted[0]["reader_deleted"]
        assert (await client.get(detail)).json()["translation"] == "保存译文"
    package = await asyncio.to_thread(create_backup, tmp_path / "backup", database)
    restored = await asyncio.to_thread(restore_backup, package, tmp_path / "restored")
    async with chat_client(restored) as (client, _app):
        assert (await client.get(detail + "/material-provenance")).json()["location"] == location
        assert (await client.get(detail + "/translation-results")).json() == adopted
        assert (await client.get(history)).json() == page


@pytest.mark.asyncio
@pytest.mark.parametrize("mode", ["keep", "delete_linked", "delete_source"])
async def test_video_deletion_visibility(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fake_probe: None, mode: str
) -> None:
    async def generate(*_args: Any) -> GenerateResult:
        return GenerateResult("译文", True, None, None)

    monkeypatch.setattr(translations, "generate_text", generate)
    database = tmp_path / "delete.db"
    async with chat_client(database) as (client, app):
        seed = await seed_chat(client)
        source = seed["source"]["id"]
        await client.put(
            "/api/settings/translation",
            json={"model_id": seed["model"]["id"], "expected_revision": 0},
        )
        movie = tmp_path / "movie.mkv"
        player = await import_video(client, source, movie)
        reference = target(player, span(player.primary_cues[0], 1, 2))
        path = f"/api/materials/{player.material_id}"
        result = await complete(
            client,
            app,
            path + "/translations",
            dict(
                source_id=source, text="𠮷", material_provenance=reference, request_id=str(uuid4())
            ),
        )
        saved = await client.post(
            f"/api/sources/{source}/segments",
            json=dict(
                request_id=str(uuid4()),
                material_provenance=reference,
                translation_result_id=result["id"],
                translation="编辑译文",
            ),
        )
        assert saved.status_code == 201, saved.text
        detail = f"/api/segments/{saved.json()['id']}"
        for clear in (False, True):
            impact = (
                await client.get(path + "/delete-impact", params={"delete_learning_content": clear})
            ).json()
            assert impact["segment_count"] == 1 and impact["retained_result_count"] == int(
                not clear
            )
        if mode == "delete_source":
            assert (await client.delete(f"/api/sources/{source}")).status_code == 204
        else:
            response = await client.delete(
                path, params={"delete_learning_content": mode == "delete_linked"}
            )
            assert response.status_code == (204 if mode == "keep" else 200), response.text
        assert (await client.get(path + "/translations")).status_code == 404
        assert (await client.get(f"/api/segments/{seed['segment']['id']}")).status_code == (
            404 if mode == "delete_source" else 200
        )
        assert movie.read_bytes() == b"offline video fixture"
        if mode == "keep":
            assert (await client.get(detail)).json()["translation"] == "编辑译文"
            origin = (await client.get(detail + "/material-provenance")).json()
            assert origin["status"] == "material_deleted" and origin["location"] is None
            assert origin["material_provenance"]["ranges"][0]["exact"] == "𠮷"
            snapshot = (await client.get(detail + "/translation-results")).json()[0]
            assert snapshot["material_deleted"] and snapshot["location"] == result["location"]
        else:
            assert (await client.get(detail)).status_code == 404
            assert (await client.get(f"/api/translation-results/{result['id']}")).status_code == 404
        with sqlite3.connect(database) as connection:
            assert connection.execute(
                "SELECT count(*) FROM timed_text_materials WHERE material_id=?",
                (player.material_id,),
            ).fetchone() == (0,)
            if mode == "delete_linked":
                assert connection.execute(
                    "SELECT deleted_at IS NOT NULL FROM segments WHERE id=?", (saved.json()["id"],)
                ).fetchone() == (1,)
