"""Synthetic app-role scenarios for the independently provisioned PostgreSQL cell."""

import asyncio
import json
from datetime import datetime

import pytest
from test_migarden_pg import CONFIG, DEVICE, DEVICE_ID, HUMAN, OWNER_PATH, ROOT
from test_migarden_pg import run_cell as run_cell

from app.core.settings import get_settings
from app.domain.migarden.wire import SCHEDULE_EXTENSION

pytestmark = pytest.mark.pg

BUILD = "synthetic-schedule-build"
OFFER = {"X-MiGarden-Schedule-Extension": SCHEDULE_EXTENSION}
BLOCK = {
    "kind": "once",
    "label": "Bảo trì 💧",
    "start_at": "2026-11-17T17:00:00Z",
    "end_at": "2026-11-17T17:05:00Z",
}


def release(monkeypatch):
    monkeypatch.setenv("MIGARDEN_SCHEDULE_BUILD_ID", BUILD)
    monkeypatch.setenv("MIGARDEN_SCHEDULE_BLOCKS_ENABLED", "true")
    monkeypatch.setenv("MIGARDEN_SCHEDULE_RESERVATIONS_ENABLED", "true")


async def exchange(
    cell,
    ref,
    *,
    offered=True,
    build=None,
    applied=False,
    block=None,
    reports=(),
    boot="boot-1",
    observed=None,
):
    controls = {
        "version": SCHEDULE_EXTENSION,
        "build_id": build,
        "applied": applied,
        "active_block": block,
        "active_reservation": None,
    }
    response = await cell.device.post(
        DEVICE,
        headers=OFFER if offered else {},
        json={
            "protocol": "migarden.zone-a.v1",
            "device_id": DEVICE_ID,
            "boot_id": boot,
            "control_epoch": 0,
            "reports": reports,
            "snapshot": {
                "observed_at": (observed or cell.time.now).isoformat(),
                "time_quality": "synced",
                "output": "off",
                "active_session": None,
                "applied_config_ref": ref,
                "ready": block is None,
                "blocked_reason": "BLOCK_WINDOW_ACTIVE" if block else None,
            },
            **({"schedule_controls": controls} if build else {}),
        },
    )
    assert response.status_code == 200, response.text
    return response.json()


async def open_authoring(cell, ref):
    cell.tick()
    first = await exchange(cell, ref)
    assert first["schedule_extension"] == SCHEDULE_EXTENSION
    assert not (await cell.state())["schedule_authoring"]["blocks"]
    cell.tick()
    await exchange(cell, ref, build=BUILD)
    assert (await cell.state())["schedule_authoring"]["reservations"]


async def save(cell, ref, edit=None, schedule=None):
    return await cell.human.put(
        OWNER_PATH,
        headers=HUMAN,
        json={
            **CONFIG,
            "expected_config_ref": ref,
            "schedule": schedule or CONFIG["schedule"],
            **({"schedule_controls": edit} if edit is not None else {}),
        },
    )


def test_pg_schedule_ack_attribution_rename_legacy_and_stop(run_cell, monkeypatch):
    release(monkeypatch)

    async def case(cell, admin, _):
        base = await cell.configured()
        await open_authoring(cell, base)
        saved = (await save(cell, base, {"blocks": [BLOCK]})).json()
        ref = saved["desired"]["config_ref"]
        assert saved["application_status"] == "pending"
        assert saved["applied"]["config_ref"] == base

        cell.tick()
        legacy = await exchange(cell, base, offered=False)
        assert not legacy["desired_config"] and "schedule_extension" not in legacy
        assert not (await cell.state())["schedule_authoring"]["blocks"]
        cell.tick()
        wire = await exchange(cell, base)
        assert wire["desired_config"]["config_ref"] == ref
        assert "block_labels" not in wire["desired_config"]

        block = {"config_ref": ref, "block_id": 1}
        cell.tick()
        no_ack = await exchange(cell, ref, build=BUILD, applied=True, block=block)
        assert no_ack["acked_event_ids"] == []
        assert (await cell.state())["config"]["application_status"] == "pending"

        cell.tick()
        prior = cell.report(
            "config_applied", ref, {"schedule_controls": SCHEDULE_EXTENSION}, boot="previous-boot"
        )
        local = cell.report(
            "request_rejected",
            ref,
            {"reason": "BLOCK_WINDOW_ACTIVE", "block": block},
            request_id="local-block",
            trigger_source="local_button",
        )
        close = cell.report(
            "session_ended",
            base,
            {
                "started_at": "2026-11-17T17:00:00Z",
                "ended_at": "2026-11-17T17:01:00Z",
                "output_duration_seconds": 60,
                "outcome": "stopped",
                "reason": "BLOCK_WINDOW_ACTIVE",
                "block": block,
            },
            request_id="local-at-boundary",
            session_id="started-before-block",
            trigger_source="local_button",
        )
        ack = await exchange(
            cell, ref, build=BUILD, applied=True, block=block, reports=[prior, local, close]
        )
        assert ack["acked_event_ids"] == [event["event_id"] for event in [prior, local, close]]
        state = await cell.state()
        assert state["config"]["applied"]["config_ref"] == ref
        assert state["active_block"]["label"] == BLOCK["label"]
        assert state["start_block_reason"] == "BLOCK_WINDOW_ACTIVE"
        rejected = await cell.human.post(
            ROOT + "/start/preview", headers=HUMAN, json={"duration_seconds": 45}
        )
        assert rejected.status_code == 409
        assert rejected.json()["detail"]["block"] == block | {"label": BLOCK["label"]}
        row = await admin.fetchval(
            "SELECT body::text FROM microsched.migarden_report WHERE event_id=$1", prior["event_id"]
        )
        proof = json.loads(row)
        assert proof["boot_id"] == "previous-boot"
        assert proof["_schedule_receipt"]["received_boot_id"] == "boot-1"
        assert proof["_schedule_receipt"]["received_build_id"] == BUILD

        renamed = (
            await save(cell, ref, {"blocks": [BLOCK | {"block_id": 1, "label": "Bảo trì lần sau"}]})
        ).json()
        next_ref = renamed["desired"]["config_ref"]
        state = await cell.state()
        assert state["active_block"]["label"] == BLOCK["label"]
        assert renamed["desired"]["block_labels"] == {"1": "Bảo trì lần sau"}
        history = (await cell.human.get(ROOT + "/history?view=sessions")).json()
        assert {
            (item["config_ref"], item["block"]["config_ref"], item["block"]["label"])
            for item in history["items"]
            if item.get("block")
        } == {
            (base, ref, BLOCK["label"]),
            (ref, ref, BLOCK["label"]),
        }

        # Rollback changes authoring policy. A legacy writer changes the base
        # schedule while preserving both protected lists and the app-only label.
        monkeypatch.setenv("MIGARDEN_SCHEDULE_BLOCKS_ENABLED", "false")
        get_settings.cache_clear()
        assert not (await cell.state())["schedule_authoring"]["blocks"]
        legacy_save = await save(
            cell, next_ref, schedule=CONFIG["schedule"] | {"duration_seconds": 60}
        )
        assert legacy_save.json()["desired"]["block_labels"] == {"1": "Bảo trì lần sau"}
        stop = await cell.stop()
        cell.tick()
        blocked_delivery = await exchange(cell, ref, offered=False)
        assert not blocked_delivery["desired_config"]
        assert blocked_delivery["stops"][0]["request_id"] == stop.json()["request_id"]
        cell.tick()
        result = await exchange(cell, ref)
        assert result["desired_config"]["schedule_controls"]["blocks"][0]["block_id"] == 1

    run_cell(case)


def test_pg_reservation_atomic_conversion_duplicate_cas_and_retired_ids(run_cell, monkeypatch):
    release(monkeypatch)

    async def case(cell, _, app_url):
        once = CONFIG["schedule"] | {"recurrence": {"kind": "once", "at": "2026-11-18T00:00:00Z"}}
        response = await save(cell, None, schedule=once)
        base = response.json()["desired"]["config_ref"]
        cell.tick()
        initial = cell.report("config_applied", base, {})
        await cell.device_post(ref=base, reports=[initial])
        await open_authoring(cell, base)
        conversion = {"move_legacy_once": True}
        first, second = await asyncio.gather(
            save(cell, base, conversion, once), save(cell, base, conversion, once)
        )
        assert sorted((first.status_code, second.status_code)) == [200, 409]
        desired = (first if first.status_code == 200 else second).json()["desired"]
        (entry,) = desired["schedule_controls"]["reservations"]
        assert entry["reservation_id"] == 1 and not desired["schedule"]["enabled"]
        assert datetime.fromisoformat(entry["at"]) == datetime.fromisoformat(
            once["recurrence"]["at"]
        )
        ref = desired["config_ref"]

        repeat = await save(cell, ref, conversion, desired["schedule"])
        assert repeat.status_code == 409
        duplicate = await save(
            cell,
            ref,
            {
                "reservations": [
                    entry,
                    {
                        "at": "2026-11-18T00:00:00.000Z",
                        "duration_seconds": 90,
                    },
                ]
            },
            CONFIG["schedule"],
        )
        assert (
            duplicate.status_code == 422 and duplicate.json()["detail"] == "reservation_duplicate"
        )

        cell.tick()
        ack = cell.report("config_applied", ref, {"schedule_controls": SCHEDULE_EXTENSION})
        await exchange(cell, ref, build=BUILD, applied=True, reports=[ack])
        replacement = {"at": "2026-11-18T01:15:00Z", "duration_seconds": 90}
        removed = (await save(cell, ref, {"reservations": []})).json()["desired"]
        assert removed["reservation_high_water"] == 1
        retry_old_minute = await save(
            cell,
            removed["config_ref"],
            {
                "reservations": [
                    {
                        "at": "2026-11-18T00:00:00Z",
                        "duration_seconds": 45,
                    }
                ]
            },
        )
        assert retry_old_minute.status_code == 409
        assert retry_old_minute.json()["detail"] == "legacy_once_already_moved"
        second_plan = (
            await save(
                cell,
                removed["config_ref"],
                {
                    "reservations": [
                        replacement,
                        {"at": "2026-11-18T00:01:00Z", "duration_seconds": 45},
                    ]
                },
            )
        ).json()["desired"]
        assert [
            item["reservation_id"] for item in second_plan["schedule_controls"]["reservations"]
        ] == [2, 3]
        assert (
            await save(cell, second_plan["config_ref"], {"reservations": [entry]})
        ).status_code == 409

        cell.tick(46)
        stale = await save(cell, second_plan["config_ref"], {"reservations": []})
        assert (
            stale.status_code == 409 and stale.json()["detail"] == "schedule_capability_unavailable"
        )

        import asyncpg

        db = await asyncpg.connect(app_url)
        try:
            with pytest.raises(asyncpg.InsufficientPrivilegeError):
                await db.execute(
                    "UPDATE microsched.migarden_config SET bundle='{}'::jsonb WHERE config_ref=$1",
                    second_plan["config_ref"],
                )
        finally:
            await db.close()

    run_cell(case)


def test_pg_reservation_receipt_survives_later_boot_and_cannot_be_moved(run_cell, monkeypatch):
    release(monkeypatch)

    async def case(cell, _, __):
        base = await cell.configured()
        await open_authoring(cell, base)
        item = {"at": "2026-11-18T00:00:00Z", "duration_seconds": 90}
        response = await save(cell, base, {"reservations": [item]})
        ref = response.json()["desired"]["config_ref"]
        cell.tick()
        marker = cell.report("config_applied", ref, {"schedule_controls": SCHEDULE_EXTENSION})
        await exchange(cell, ref, build=BUILD, applied=True, reports=[marker])
        reservation = {"reservation_id": 1, "scheduled_at": item["at"]}
        event = cell.report(
            "occurrence_decided",
            ref,
            {
                "occurrence_id": "zone-a.r.1",
                "scheduled_at": item["at"],
                "disposition": "skipped",
                "reason": "CLOCK_JUMP",
                "reservation": reservation,
            },
            trigger_source="reservation",
        )
        cell.tick()
        await exchange(cell, ref, boot="boot-2")
        cell.tick()
        first = await exchange(cell, ref, boot="boot-2", build=BUILD, applied=True, reports=[event])
        cell.tick()
        replay = await exchange(
            cell, ref, boot="boot-2", build=BUILD, applied=True, reports=[event]
        )
        assert first["acked_event_ids"] == replay["acked_event_ids"] == [event["event_id"]]
        timeline = (await cell.human.get(ROOT + "/history?view=sessions&source=reservation")).json()
        assert len(timeline["items"]) == 1 and timeline["items"][0]["reservation"] == reservation
        config = (await cell.state())["config"]
        assert config["reservation_outcomes"][0]["result"] == "skipped"
        assert all(slot["reservation_id"] != 1 for slot in config["applied_opportunities"])
        moved = await save(
            cell,
            ref,
            {
                "reservations": [
                    item | {"reservation_id": 1, "at": "2026-11-18T01:00:00Z"},
                ]
            },
        )
        assert moved.status_code == 422 and moved.json()["detail"] == "reservation_elapsed"

    run_cell(case)
