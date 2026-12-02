"""Purpose is immutable human metadata and requires device evidence for totals."""

import asyncio
from datetime import timedelta

import pytest
from test_migarden_pg import HUMAN, NOW, ROOT
from test_migarden_pg import run_cell as run_cell

pytestmark = pytest.mark.pg


async def preview(cell, purpose):
    body = {"duration_seconds": 45}
    if purpose is not None:
        body["purpose"] = purpose
    return await cell.human.post(ROOT + "/start/preview", json=body, headers=HUMAN)


async def confirm(cell, key, purpose):
    return await cell.human.post(
        ROOT + "/start/confirm",
        json={"preview_id": key, "expected_purpose": purpose},
        headers=HUMAN,
    )


def test_pg_purpose_preview_fences_and_idempotent_stop(run_cell):
    async def case(cell, admin, _):
        ref = await cell.configured()
        assert (await preview(cell, "other")).status_code == 422
        plant = (await preview(cell, "plant")).json()
        assert plant["purpose"] == "plant"
        key = plant["preview_id"]
        mismatch = await confirm(cell, key, "free")
        assert (mismatch.status_code, mismatch.json()["detail"]) == (
            409,
            "preview_purpose_mismatch",
        )
        assert await admin.fetchval("SELECT count(*) FROM microsched.migarden_command") == 0

        free = (await preview(cell, "free")).json()
        assert free["purpose"] == "free"
        superseded = await confirm(cell, key, "plant")
        assert superseded.json()["detail"] == "preview_expired"
        cell.tick(46)
        expired = await confirm(cell, free["preview_id"], "free")
        assert (expired.status_code, expired.json()["detail"]) == (409, "preview_expired")

        await cell.device_post(ref=ref)
        old_context = (await preview(cell, "plant")).json()
        cell.tick()
        await cell.device_post(ref=ref, epoch=1)
        invalidated = await confirm(cell, old_context["preview_id"], "plant")
        assert (invalidated.status_code, invalidated.json()["detail"]) == (409, "preview_missing")

        key = (await preview(cell, "plant")).json()["preview_id"]
        first, retry = await asyncio.gather(
            confirm(cell, key, "plant"), confirm(cell, key, "plant")
        )
        assert first.status_code == retry.status_code == 200
        assert first.json() == retry.json()
        assert first.json()["purpose"] == "plant"
        assert (await confirm(cell, key, "free")).status_code == 409
        assert await admin.fetchval("SELECT count(*) FROM microsched.migarden_command") == 1

        stop = (await cell.stop()).json()
        assert stop["purpose"] is None
        cell.tick(46)
        ambiguous = (await cell.stop()).json()
        assert ambiguous["request_id"] == stop["request_id"]
        assert ambiguous["status"] == "stop_unconfirmed"
        start = (await confirm(cell, key, "plant")).json()
        assert (start["request_id"], start["purpose"], start["status"]) == (
            key,
            "plant",
            "canceled",
        )
        assert (await cell.state())["start_block_reason"] == "stop_pending"

    run_cell(case)


def test_pg_attributed_purpose_and_all_source_daily_share_measured_intervals(run_cell):
    async def case(cell, _, __):
        cell.time.now = NOW - timedelta(seconds=80)
        ref = await cell.configured()
        remote = {}
        for name, purpose, seconds in (
            ("web-plant", "plant", 30),
            ("web-free", "free", 45),
            ("web-legacy", None, 15),
        ):
            draft = (await preview(cell, purpose)).json()
            assert draft["purpose"] == purpose
            key = draft["preview_id"]
            remote[name] = key
            request = await (cell.confirm(key) if purpose is None else confirm(cell, key, purpose))
            assert request.status_code == 200
            assert request.json()["purpose"] == purpose
            (candidate,) = (await cell.device_post(ref=ref)).json()["candidates"]
            assert candidate["request_id"] == key and "purpose" not in candidate
            received = cell.report(
                "request_received", ref, {}, request_id=key, trigger_source="remote"
            )
            cell.tick()
            (grant,) = (await cell.device_post(ref=ref, reports=[received])).json()["grants"]
            assert grant["request_id"] == key and "purpose" not in grant
            start_at = cell.tick(3)
            identity = {"session_id": name, "request_id": key, "trigger_source": "remote"}
            began = cell.report(
                "session_started",
                ref,
                {"started_at": start_at.isoformat(), "duration_seconds": 45},
                **identity,
            )
            response = await cell.device_post(
                ref=ref,
                reports=[began],
                output="on",
                active_session=identity
                | {
                    "config_ref": ref,
                    "started_at": start_at.isoformat(),
                    "duration_seconds": 45,
                    "elapsed_seconds": 0,
                },
            )
            assert response.json()["acked_event_ids"] == [began["event_id"]]
            state = await cell.state()
            assert state["active_session_purpose"] == purpose
            assert state["start_block_reason"] == "busy"
            reports = []
            stopped = seconds < 45
            stop = (await cell.stop()).json() if stopped else None
            end_at = cell.tick(seconds)
            if stop:
                reports.append(
                    cell.report(
                        "stop_processed",
                        ref,
                        {"outcome": "close_requested"},
                        request_id=stop["request_id"],
                        trigger_source="remote",
                    )
                )
            terminal = cell.report(
                "session_ended",
                ref,
                {
                    "started_at": start_at.isoformat(),
                    "ended_at": end_at.isoformat(),
                    "output_duration_seconds": seconds,
                    "outcome": "stopped" if stopped else "completed",
                    "reason": "remote_stop" if stopped else None,
                },
                **identity,
            )
            reports.append(terminal)
            for _ in range(2):
                response = await cell.device_post(ref=ref, reports=reports)
                assert response.json()["acked_event_ids"] == [
                    event["event_id"] for event in reports
                ]
            assert (await cell.confirm(key)).json()["purpose"] == purpose

        for name, source, config, seconds in (
            ("known-schedule", "schedule", ref, 30),
            ("unlinked-schedule", "schedule", "unknown-config", 45),
            ("local", "local_button", ref, 15),
        ):
            start_at, end_at = cell.tick(), cell.tick(seconds)
            report = cell.report(
                "session_ended",
                config,
                {
                    "started_at": start_at.isoformat(),
                    "ended_at": end_at.isoformat(),
                    "output_duration_seconds": seconds,
                    "outcome": "completed",
                    "reason": None,
                },
                trigger_source=source,
                session_id=name,
            )
            response = await cell.device_post(ref=ref, reports=[report])
            assert response.json()["acked_event_ids"] == [report["event_id"]]

        purposes = {
            "web-plant": "plant",
            "web-free": "free",
            "web-legacy": None,
            "known-schedule": "plant",
            "unlinked-schedule": None,
            "local": None,
        }
        route = ROOT + "/history"
        grouped = (await cell.human.get(route, params={"view": "sessions"})).json()["items"]
        assert {
            row["session_id"]: row["purpose"] for row in grouped if row["kind"] == "session"
        } == purposes
        events = (await cell.human.get(route, params={"limit": 50})).json()["items"]
        for row in events:
            if row["kind"] in ("session_started", "session_ended"):
                assert row["purpose"] == purposes[row["session_id"]]
            if row["kind"] == "remote_stop":
                assert row["purpose"] is None

        totals = []
        for days in (7, 30):
            points = (await cell.human.get(ROOT + "/daily", params={"days": days})).json()["days"]
            assert len(points) == days
            totals.append(
                tuple(
                    sum(row[field] or 0 for row in points)
                    for field in (
                        "remote_seconds",
                        "schedule_seconds",
                        "local_button_seconds",
                        "plant_seconds",
                    )
                )
            )
            assert points[-2]["plant_seconds"] == 15
            assert points[-1]["plant_seconds"] == 45
            assert points[-3]["plant_seconds"] is None
        assert totals == [(90, 75, 15, 60)] * 2

        # A different authenticated report cannot borrow the granted request's purpose.
        forged = cell.report(
            "session_started",
            ref,
            {"started_at": cell.time.now.isoformat(), "duration_seconds": 45},
            session_id="wrong-source",
            trigger_source="local_button",
            request_id=remote["web-plant"],
        )
        denied = await cell.device_post(ref=ref, reports=[forged])
        assert denied.json()["acked_event_ids"] == []

    run_cell(case)
