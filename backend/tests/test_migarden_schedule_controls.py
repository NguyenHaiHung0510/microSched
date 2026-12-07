"""Schedule adapter contracts with no PostgreSQL or socket dependency."""

import asyncio
from copy import deepcopy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from unittest.mock import AsyncMock

import httpx
import pytest
from fastapi import APIRouter, Depends, FastAPI
from pydantic import TypeAdapter, ValidationError

from app.core.sessions import SESSION_COOKIE_NAME
from app.domain.migarden import configuration, queries
from app.domain.migarden import exchange as engine
from app.domain.migarden.configuration import ConfigView
from app.domain.migarden.credentials import digest
from app.domain.migarden.overview import block_end, overview_opportunities
from app.domain.migarden.schedule_authoring import ReservationEdit, ScheduleEdit, edit_reservations
from app.domain.migarden.schedule_controls import (
    ScheduleReading,
    ScheduleRollout,
    ScheduleRuntime,
    block_at,
    upcoming,
)
from app.domain.migarden.storage import Rejected, StoredConfig
from app.domain.migarden.wire import (
    BINDING,
    SCHEDULE_EXTENSION,
    Block,
    ControlMinute,
    ExchangeEnvelope,
    ExchangeOut,
    Report,
    Reservation,
    Schedule,
    Snapshot,
)
from app.web import deps
from app.web.routers import migarden_device as route
from app.web.routers import migarden_human as human

NOW = datetime(2026, 12, 6, 18, tzinfo=UTC)  # Monday 01:00 Hanoi
HEADER = "X-MiGarden-Schedule-Extension"
OFFER = {HEADER: SCHEDULE_EXTENSION}
BUILD = "fixture-build"
TOKEN = "s" * 43


def packet(at=NOW, *, ref="base-1", boot="boot-1", build=None, installed=False, block=None):
    data = {
        "protocol": "migarden.zone-a.v1",
        "device_id": "fixture-device",
        "boot_id": boot,
        "control_epoch": 1,
        "snapshot": {
            "observed_at": at.isoformat(),
            "time_quality": "synced",
            "output": "off",
            "active_session": None,
            "applied_config_ref": ref,
            "ready": True,
            "blocked_reason": "BLOCK_WINDOW_ACTIVE" if block else None,
        },
        "reports": [],
    }
    if build:
        data["schedule_controls"] = {
            "version": SCHEDULE_EXTENSION,
            "build_id": build,
            "applied": installed,
            "active_block": block,
            "active_reservation": None,
        }
    return data


def zone_for(wire):
    at = datetime.fromisoformat(wire["snapshot"]["observed_at"])
    return SimpleNamespace(
        device_id=wire["device_id"],
        token_hash=digest(TOKEN),
        device_environment="qa",
        revoked_at=None,
        boot_id=wire["boot_id"],
        stop_target_boot_id=wire["boot_id"],
        control_epoch=wire["control_epoch"],
        stop_target_epoch=wire["control_epoch"],
        applied_ref=wire["snapshot"]["applied_config_ref"],
        snapshot_received_at=at,
        last_observed_at=at,
        report_reconciliation=None,
        unidentified_execution=False,
        desired_ref="plan-2",
    )


def bundle():
    return StoredConfig.model_validate(
        {
            "config_ref": "plan-2",
            "policy": {},
            "schedule": {
                "enabled": True,
                "effective_from": "2026-12-01T00:00:00Z",
                "effective_until": None,
                "duration_seconds": 60,
                "recurrence": {"kind": "daily", "at_local_time": "01:00"},
            },
            "schedule_controls": {
                "version": SCHEDULE_EXTENSION,
                "timezone": "Asia/Saigon",
                "blocks": [
                    {
                        "kind": "weekly",
                        "block_id": 4,
                        "days_of_week": [7],
                        "start_local_time": "22:00",
                        "duration_minutes": 480,
                    },
                    {
                        "kind": "once",
                        "block_id": 2,
                        "start_at": "2026-12-06T18:00:00Z",
                        "end_at": "2026-12-06T19:00:00Z",
                    },
                ],
                "reservations": [
                    {
                        "reservation_id": 19,
                        "at": "2026-12-06T18:00:00.000Z",
                        "duration_seconds": 45,
                    },
                    {"reservation_id": 20, "at": "2026-12-07T18:00:00Z", "duration_seconds": 45},
                ],
            },
            "block_labels": {"2": "Bảo trì 💧", "4": "Nghỉ tối"},
            "reservation_high_water": 20,
        }
    )


@pytest.mark.parametrize(
    "invalid",
    [
        "1969-12-31T23:59:00Z",
        "2026-12-06T18:00:00.000000001Z",
        "2026-12-06T18:00:01Z",
        "2026-12-06T18:00:00-00:00",
        "2026-12-06T18:00:00+07:00",
    ],
)
def test_schedule_minute_is_exact(invalid):
    with pytest.raises(ValidationError):
        TypeAdapter(ControlMinute).validate_python(invalid)


def test_control_dates_cover_wire_years_and_zero_fraction():
    parser = TypeAdapter(ControlMinute)
    assert parser.validate_python("1970-01-01T00:00:00.000000000Z").year == 1970
    assert parser.validate_python("9999-12-31T23:59:00+00:00").year == 9999


def test_preview_matches_lower_id_and_recurring_priority_without_losing_collisions():
    revision = bundle()
    assert block_at(revision, NOW).model_dump() == {
        "config_ref": "plan-2",
        "block_id": 2,
        "label": "Bảo trì 💧",
    }
    assert block_at(revision, NOW + timedelta(hours=1)).block_id == 4
    assert block_at(revision, NOW + timedelta(hours=5)) is None  # Monday 06:00
    preview = upcoming(revision, NOW - timedelta(seconds=1), limit=4)
    assert [(item.source, item.reason) for item in preview] == [
        ("schedule", "BLOCK_WINDOW_ACTIVE"),
        ("reservation", "BLOCK_WINDOW_ACTIVE"),
        ("schedule", None),
        ("reservation", "RECURRING_PRIORITY"),
    ]


@pytest.mark.parametrize("label", ["  ", "x" * 161, "Gió\nMưa"])
def test_block_rejects_invalid_display_labels(label):
    with pytest.raises(ValidationError):
        ScheduleEdit.model_validate(
            {
                "blocks": [
                    {
                        "kind": "weekly",
                        "label": label,
                        "days_of_week": [1],
                        "start_local_time": "00:00",
                        "duration_minutes": 1440,
                    }
                ]
            }
        )


def test_snapshot_metadata_and_report_reservation_are_correlated():
    wire = packet(build=BUILD)
    wire["schedule_controls"]["active_block"] = {"config_ref": "wrong", "block_id": 1}
    with pytest.raises(ValidationError):
        ExchangeEnvelope.model_validate(wire)
    occurrence = {
        "kind": "occurrence_decided",
        "event_id": "reservation-event",
        "boot_id": "boot-old",
        "sequence": 42,
        "time_quality": "holdover",
        "occurred_at": NOW.isoformat(),
        "zone_id": "zone-a",
        "binding_ref": BINDING,
        "config_ref": "plan-2",
        "trigger_source": "reservation",
        "payload": {
            "occurrence_id": "zone-a.r.19",
            "scheduled_at": NOW.isoformat(),
            "disposition": "skipped",
            "reason": "RECURRING_PRIORITY",
            "reservation": {"reservation_id": 19, "scheduled_at": NOW.isoformat()},
        },
    }
    parser = TypeAdapter(Report)
    assert parser.validate_python(occurrence).payload.reservation.reservation_id == 19
    occurrence["payload"]["occurrence_id"] = "zone-a.r.20"
    with pytest.raises(ValidationError):
        parser.validate_python(occurrence)


def test_authoring_fences_lost_echo_boot_build_epoch_and_credential():
    runtime = ScheduleRuntime()
    rollout = ScheduleRollout(runtime, BUILD, True, True)
    v1 = packet()
    zone = zone_for(v1)
    runtime.committed(
        ScheduleReading.current(ExchangeEnvelope.model_validate(v1), zone, metadata_matches=True),
        offered=True,
    )
    assert not rollout.authoring(zone, NOW).blocks

    def read(seconds, build, *, offered=True, boot="boot-1"):
        wire = packet(NOW + timedelta(seconds=seconds), build=build, boot=boot)
        current = zone_for(wire)
        runtime.committed(
            ScheduleReading.current(
                ExchangeEnvelope.model_validate(wire), current, metadata_matches=True
            ),
            offered=offered,
        )
        return current

    valid = read(1, BUILD)
    assert rollout.authoring(valid, NOW + timedelta(seconds=2)).reservations
    valid.control_epoch = 2
    assert not rollout.authoring(valid, NOW + timedelta(seconds=2)).blocks
    valid.control_epoch = 1
    valid.token_hash = "t" * 64
    assert not rollout.authoring(valid, NOW + timedelta(seconds=2)).blocks
    valid.token_hash = digest(TOKEN)
    assert not rollout.authoring(valid, NOW + timedelta(seconds=46)).blocks
    drift = read(3, "other-build")
    assert (
        rollout.authoring(drift, NOW + timedelta(seconds=3)).reason == "schedule_build_unconfirmed"
    )
    assert not rollout.authoring(read(4, BUILD), NOW + timedelta(seconds=4)).blocks
    assert not rollout.authoring(read(5, None, boot="boot-2"), NOW + timedelta(seconds=5)).blocks
    assert rollout.authoring(read(6, BUILD, boot="boot-2"), NOW + timedelta(seconds=6)).blocks
    assert not rollout.authoring(
        read(7, None, offered=False, boot="boot-2"), NOW + timedelta(seconds=7)
    ).blocks
    assert not rollout.authoring(read(8, BUILD, boot="boot-2"), NOW + timedelta(seconds=8)).blocks


def test_legacy_transport_holds_whole_extension_while_still_delivering_stop(monkeypatch):
    async def check():
        plan = bundle()
        base = plan.model_copy(update={"config_ref": "base-1", "schedule_controls": None})
        wire = packet()
        zone = zone_for(wire)
        envelope = ExchangeEnvelope.model_validate(wire)
        db = SimpleNamespace(flush=AsyncMock())
        stopping = SimpleNamespace(
            status="stop_requested", boot_id=zone.boot_id, request_id="stop-42", confirmed_at=NOW
        )
        monkeypatch.setattr(engine, "observe_stop_target", AsyncMock())
        monkeypatch.setattr(engine, "ingest_reports", AsyncMock(return_value=([], [], [])))
        monkeypatch.setattr(engine, "observe_snapshot", AsyncMock(return_value=False))
        monkeypatch.setattr(engine, "latest", AsyncMock(return_value=stopping))
        monkeypatch.setattr(engine, "waiting_start", AsyncMock(return_value=None))
        monkeypatch.setattr(engine, "get_config", AsyncMock(side_effect=[base, plan, base, plan]))
        unoffered, _ = await engine.exchange(db, zone, envelope, NOW, schedule_offered=False)
        assert unoffered.desired_config is None, "legacy exchange exposed protected revision"
        assert [item.request_id for item in unoffered.stops] == ["stop-42"]
        offered, _ = await engine.exchange(db, zone, envelope, NOW, schedule_offered=True)
        wire_bundle = offered.model_dump(mode="json")["desired_config"]
        assert wire_bundle["schedule_controls"]["blocks"][0]["block_id"] == 4
        assert wire_bundle.keys() == {
            "config_ref",
            "zone_id",
            "binding_ref",
            "policy",
            "schedule",
            "schedule_controls",
        }
        assert "label" not in wire_bundle["schedule_controls"]["blocks"][0]

    asyncio.run(check())


def test_fb02_overview_separate_earliest_reservations_and_three_local_days():
    applied = bundle()
    schedule = Schedule.model_validate(
        {
            **applied.schedule.model_dump(),
            "effective_until": NOW + timedelta(days=2, hours=21),  # Wednesday 22:00 local
            "recurrence": {"kind": "interval", "anchor_at": NOW, "interval_minutes": 60},
        }
    )
    reservations = [
        Reservation(reservation_id=day, at=NOW + timedelta(days=day), duration_seconds=45)
        for day in range(8, 0, -1)
    ]
    controls = applied.schedule_controls.model_copy(update={"reservations": reservations})
    applied = applied.model_copy(update={"schedule": schedule, "schedule_controls": controls})
    decided = {(1, NOW + timedelta(days=1))}
    legacy = upcoming(applied, NOW, decided=decided)
    assert len(legacy) == 6 and {slot.source for slot in legacy} == {"schedule"}

    overview = overview_opportunities(applied, NOW, decided)
    assert [slot.reservation_id for slot in overview.reservations] == [2, 3, 4, 5, 6]
    assert [slot.reason for slot in overview.reservations] == [
        "RECURRING_PRIORITY",
        None,
        None,
        None,
        None,
    ]
    assert [(day.first.at, day.count, day.blocked_count) for day in overview.recurring] == [
        (NOW + timedelta(hours=1), 22, 4),
        (NOW + timedelta(hours=23), 24, 0),
        (NOW + timedelta(days=1, hours=23), 22, 0),
    ]
    assert overview.recurring[0].first.block_ends_at == NOW + timedelta(hours=5)
    assert overview.recurring[0].blocked_ranges == [(0, 4)]


def test_fb02_calendar_horizon_rolls_to_tomorrow_without_skipping_empty_days():
    applied = bundle()
    today = overview_opportunities(applied, NOW - timedelta(seconds=1), set())
    tomorrow = overview_opportunities(applied, NOW, set())
    assert [day.first.at for day in today.recurring] == [NOW + timedelta(days=i) for i in range(3)]
    assert [day.first.at for day in tomorrow.recurring] == [
        NOW + timedelta(days=i) for i in range(1, 4)
    ]
    weekly = Schedule.model_validate(
        {
            **applied.schedule.model_dump(),
            "recurrence": {"kind": "weekly", "days_of_week": [3, 5], "at_local_time": "01:00"},
        }
    )
    result = overview_opportunities(applied.model_copy(update={"schedule": weekly}), NOW, set())
    assert [day.first.at for day in result.recurring] == [NOW + timedelta(days=2)]


def test_fb02_pending_config_keeps_the_applied_projection_and_legacy_rows(monkeypatch):
    applied = bundle()
    desired_schedule = Schedule.model_validate(
        {
            **applied.schedule.model_dump(),
            "recurrence": {"kind": "daily", "at_local_time": "23:00"},
        }
    )
    desired = applied.model_copy(
        update={"config_ref": "waiting-for-esp", "schedule": desired_schedule}
    )
    outcomes = AsyncMock(
        return_value=[
            configuration.ReservationOutcome(
                reservation_id=19, scheduled_at=NOW, result="skipped", reason="CLOCK_JUMP"
            )
        ]
    )
    monkeypatch.setattr(configuration, "reservation_outcomes", outcomes)
    view = ConfigView(applied=applied, desired=desired, application_status="pending")
    monkeypatch.setattr(configuration, "_read_config", AsyncMock(return_value=view))

    now = NOW - timedelta(seconds=1)
    response = asyncio.run(configuration.read_config(None, None, now))
    assert response.schedule_projection.saved.config_ref == desired.config_ref
    assert response.schedule_projection.last_confirmed.config_ref == applied.config_ref
    assert response.overview_opportunities.recurring[0].first.at == NOW
    assert [row.reservation_id for row in response.overview_opportunities.reservations] == [20]
    assert response.applied_opportunities == upcoming(applied, now, decided={(19, NOW)})
    outcomes.assert_awaited_once_with(None, (desired, applied))


def test_fb02_block_chain_handles_overlap_adjacency_year_boundary_and_indefinite_weekly():
    applied = bundle()
    blocks = TypeAdapter(list[Block]).validate_python(
        [
            {
                "kind": "weekly",
                "block_id": 1,
                "days_of_week": [4],
                "start_local_time": "23:00",
                "duration_minutes": 60,
            },
            {
                "kind": "once",
                "block_id": 2,
                "start_at": "2026-12-31T17:00:00Z",
                "end_at": "2026-12-31T18:30:00Z",
            },
            {
                "kind": "weekly",
                "block_id": 3,
                "days_of_week": [5],
                "start_local_time": "01:00",
                "duration_minutes": 60,
            },
            {
                "kind": "once",
                "block_id": 4,
                "start_at": "2026-12-31T19:01:00Z",
                "end_at": "2026-12-31T20:00:00Z",
            },
        ]
    )
    controls = applied.schedule_controls.model_copy(update={"blocks": blocks})
    applied = applied.model_copy(update={"schedule_controls": controls})
    start = datetime(2026, 12, 31, 16, 59, 59, tzinfo=UTC)
    end = datetime(2026, 12, 31, 19, tzinfo=UTC)
    assert block_end(applied, start) == end
    assert block_end(applied, end) is None
    infinite = blocks[0].model_copy(update={"duration_minutes": 10080})
    applied = applied.model_copy(
        update={"schedule_controls": controls.model_copy(update={"blocks": [infinite]})}
    )
    assert block_at(applied, start) is not None
    assert block_end(applied, start) is None


def test_fb02_state_uses_applied_block_and_omits_uncertain_end(monkeypatch):
    applied = bundle()
    saved = applied.model_copy(
        update={"config_ref": "saved-unconfirmed", "schedule_controls": None}
    )
    cfg = ConfigView(applied=applied, desired=saved, application_status="pending")
    wire = packet(ref=applied.config_ref, block={"config_ref": applied.config_ref, "block_id": 2})
    zone = zone_for(wire)
    zone.snapshot = wire["snapshot"]
    zone.last_seen_at = NOW
    monkeypatch.setattr(queries, "read_config", AsyncMock(return_value=cfg))
    monkeypatch.setattr(
        queries, "start_block_reason", AsyncMock(return_value="BLOCK_WINDOW_ACTIVE")
    )
    monkeypatch.setattr(queries, "latest", AsyncMock(return_value=None))
    monkeypatch.setattr(queries, "latest_health", AsyncMock(return_value=None))
    rollout = ScheduleRollout(ScheduleRuntime(), None, False, False)

    result = asyncio.run(queries.state(None, zone, NOW, rollout))
    assert result.config.application_status == "pending"
    assert result.active_block_ends_at == NOW + timedelta(hours=5)
    assert result.stop_available

    zone.snapshot = {**zone.snapshot, "applied_config_ref": saved.config_ref}
    result = asyncio.run(queries.state(None, zone, NOW, rollout))
    assert result.start_block_reason == "BLOCK_WINDOW_ACTIVE"
    assert "active_block_ends_at" not in result.model_dump()
    zone.snapshot = wire["snapshot"]
    result = asyncio.run(queries.state(None, zone, NOW + timedelta(seconds=46), rollout))
    assert "active_block_ends_at" not in result.model_dump()


def test_fb02_buttons_follow_only_committed_advancing_authenticated_snapshots(monkeypatch):
    async def check():
        app = FastAPI()
        app.include_router(route.router)
        protected = APIRouter(prefix="/api", dependencies=[Depends(deps.require_session)])
        protected.include_router(human.router)
        app.include_router(protected)
        app.dependency_overrides[route.require_enabled] = lambda: None
        app.dependency_overrides[deps.get_session_store] = lambda: SimpleNamespace(
            load_valid=AsyncMock(return_value=SimpleNamespace(id="fixture-owner"))
        )
        initial = packet()
        durable = zone_for(initial)
        durable.snapshot = Snapshot.model_validate(initial["snapshot"]).model_dump(mode="json")
        durable.last_seen_at = NOW
        durable.desired_ref = durable.applied_ref
        current, now, fail_commit = durable, NOW, False

        async def transaction(_request):
            nonlocal current
            current = deepcopy(durable)
            before = getattr(app.state, "migarden_button_reading", None)
            yield SimpleNamespace(info={}, flush=AsyncMock(), add=lambda record: None)
            assert getattr(app.state, "migarden_button_reading", None) is before
            if fail_commit:
                raise RuntimeError("synthetic failed commit")
            durable.__dict__.update(vars(current))

        async def read_session():
            yield None

        app.dependency_overrides[deps.get_session] = read_session
        monkeypatch.setattr(route, "get_session", transaction)
        monkeypatch.setattr(route, "read_zone", AsyncMock(side_effect=lambda db: current))
        monkeypatch.setattr(route, "lock_zone", AsyncMock(side_effect=lambda db: current))
        monkeypatch.setattr(route, "get_settings", lambda: SimpleNamespace(is_production=False))
        monkeypatch.setattr(route, "now_utc", lambda: now)
        monkeypatch.setattr(
            route, "hint_idle", AsyncMock(side_effect=lambda req, db, env, result, z: result)
        )
        monkeypatch.setattr(
            engine, "ingest_reports", AsyncMock(return_value=(["ack-fixture"], [], []))
        )
        stopping = SimpleNamespace(
            status="stop_requested", boot_id="boot-1", request_id="stop-fixture", confirmed_at=NOW
        )
        monkeypatch.setattr(engine, "latest", AsyncMock(return_value=stopping))
        monkeypatch.setattr(engine, "waiting_start", AsyncMock(return_value=None))
        monkeypatch.setattr(engine, "observe_active", AsyncMock())
        monkeypatch.setattr(
            engine,
            "boot_seen",
            AsyncMock(side_effect=lambda db, boot: boot if boot == "boot-1" else None),
        )
        monkeypatch.setattr(human, "read_zone", AsyncMock(return_value=durable))
        monkeypatch.setattr(human, "now_utc", lambda: now)
        monkeypatch.setattr(
            human,
            "schedule_rollout",
            lambda request: ScheduleRollout(ScheduleRuntime(), None, False, False),
        )
        applied = bundle().model_copy(
            update={"config_ref": durable.applied_ref, "schedule_controls": None}
        )
        monkeypatch.setattr(
            queries, "read_config", AsyncMock(return_value=ConfigView(applied=applied))
        )
        monkeypatch.setattr(queries, "start_block_reason", AsyncMock(return_value="stop_pending"))
        monkeypatch.setattr(queries, "latest", AsyncMock(return_value=None))
        monkeypatch.setattr(queries, "latest_health", AsyncMock(return_value=None))

        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://fixture.test",
        ) as client:
            url = "/api/migarden/device/exchange"
            auth = ("Authorization", "Bearer " + TOKEN)
            header = "X-MiGarden-Button-State"
            owner_headers = {"Cookie": f"{SESSION_COOKIE_NAME}=fixture-session"}

            async def state():
                response = await client.get("/api/migarden/state", headers=owner_headers)
                response.raise_for_status()
                return response.json()

            assert (await client.get("/api/migarden/state", headers=[auth])).status_code == 401
            baseline = await client.post(url, json=initial, headers=[auth])
            assert baseline.json()["stops"][0]["request_id"] == stopping.request_id
            assert baseline.json()["acked_event_ids"] == ["ack-fixture"]
            control = {key: value for key, value in baseline.json().items() if key != "server_time"}
            assert "button_state" not in await state()

            for mask in range(4):
                now += timedelta(seconds=1)
                wire = packet(now)
                sent = await client.post(url, json=wire, headers=[auth, (header, f"v1-{mask}")])
                sent.raise_for_status()
                assert {
                    key: value for key, value in sent.json().items() if key != "server_time"
                } == control
                view = await state()
                assert view["button_state"] == {
                    "green_pressed": bool(mask & 1),
                    "red_pressed": bool(mask & 2),
                    "snapshot_received_at": view["snapshot_received_at"],
                    "observed_at": view["snapshot"]["observed_at"],
                }

            accepted = (await state())["button_state"]
            now += timedelta(seconds=1)
            await client.post(url, json=wire, headers=[auth, (header, "v1-0")])
            assert (await state())["button_state"] == accepted
            old = packet(NOW)
            await client.post(url, json=old, headers=[auth, (header, "v1-1")])
            assert (await state())["button_state"] == accepted
            bad_auth = await client.post(
                url,
                json=packet(now),
                headers=[("Authorization", "Bearer " + "t" * 43), (header, "v1-0")],
            )
            assert bad_auth.status_code == 401
            assert (await state())["button_state"] == accepted
            fail_commit = True
            failed = await client.post(url, json=packet(now), headers=[auth, (header, "v1-0")])
            assert failed.status_code == 500
            fail_commit = False
            assert (await state())["button_state"] == accepted

            for headers in [
                [],
                [(header, "v1-4")],
                [(header, "v1-1, v1-2")],
                [(header, "v1-2")] * 2,
            ]:
                now += timedelta(seconds=1)
                okay = await client.post(url, json=packet(now), headers=[auth, *headers])
                assert {
                    key: value for key, value in okay.json().items() if key != "server_time"
                } == control
                assert "button_state" not in await state()

            now += timedelta(seconds=1)
            wire = packet(now)
            await client.post(url, json=wire, headers=[auth, (header, "v1-1")])
            assert (await state())["button_state"]["green_pressed"] is True
            now += timedelta(seconds=44)
            await client.post(url, json=wire, headers=[auth, (header, "v1-0")])
            assert (await state())["button_state"]["green_pressed"] is True
            now += timedelta(seconds=1)
            assert "button_state" not in await state()

            now += timedelta(seconds=1)
            await client.post(url, json=packet(now), headers=[auth, (header, "v1-1")])
            assert "button_state" in await state()
            new_boot = packet(now + timedelta(seconds=1), boot="boot-2")
            new_boot["snapshot"].update(observed_at=None, time_quality="unknown")
            now += timedelta(seconds=1)
            await client.post(url, json=new_boot, headers=[auth, (header, "v1-3")])
            assert "button_state" not in await state()

            now += timedelta(seconds=1)
            await client.post(
                url, json=packet(now, boot="boot-2"), headers=[auth, (header, "v1-2")]
            )
            assert (await state())["button_state"]["red_pressed"] is True
            accepted_snapshot = durable.snapshot
            durable.snapshot = {**accepted_snapshot, "observed_at": NOW.isoformat()}
            assert "button_state" not in await state()
            durable.snapshot = accepted_snapshot
            durable.stop_target_epoch += 1
            assert "button_state" not in await state()
            durable.stop_target_epoch = durable.control_epoch
            durable.revoked_at = now
            assert "button_state" not in await state()
            durable.revoked_at = None
            del app.state.migarden_button_reading
            assert "button_state" not in await state()

    asyncio.run(check())


def test_exact_application_needs_snapshot_marker_and_durable_context():
    async def check():
        wire = packet(ref="plan-2", build=BUILD, installed=True)
        zone = zone_for(wire)
        zone.applied_ref = "base-1"
        envelope = ExchangeEnvelope.model_validate(wire)
        rows = {
            "plan-2": SimpleNamespace(saved_at=NOW, id=2, bundle=bundle().model_dump(mode="json")),
            "base-1": SimpleNamespace(saved_at=NOW - timedelta(seconds=1), id=1, bundle={}),
        }

        class Db:
            committed_report = None

            async def scalar(self, statement):
                params = statement.compile().params.values()
                assert {
                    "plan-2",
                    "config_applied",
                    SCHEDULE_EXTENSION,
                    wire["device_id"],
                    BINDING,
                } <= set(params)
                return self.committed_report

        db = Db()
        from unittest.mock import patch

        async def config(db, ref):
            return rows[ref]

        with patch.object(engine, "config_record", config):
            await engine.confirm_applied(db, zone, envelope, NOW)
            assert zone.applied_ref == "base-1", "snapshot alone changed the confirmed revision"
            db.committed_report = "event-from-previous-boot"
            await engine.confirm_applied(db, zone, envelope, NOW)
            assert zone.applied_ref == "plan-2"

    asyncio.run(check())


def test_reservation_preserves_ids_across_cancel_and_rejects_duplicate_or_decided(monkeypatch):
    async def check():
        controls = bundle().schedule_controls
        old = controls.reservations[1]
        db = SimpleNamespace(scalar=AsyncMock(return_value=None))
        from app.domain.migarden import schedule_authoring

        monkeypatch.setattr(
            schedule_authoring, "decided_reservations", AsyncMock(return_value={20})
        )
        unchanged = ReservationEdit.model_validate(old.model_dump())
        first = ReservationEdit(at=NOW + timedelta(days=2), duration_seconds=90)
        entries, ceiling = await edit_reservations(db, controls, [unchanged, first], NOW, 70)
        assert [entry.reservation_id for entry in entries] == [20, 71] and ceiling == 71
        with pytest.raises(Rejected, match="reservation_duplicate"):
            await edit_reservations(db, controls, [first, first], NOW, 71)
        moved = unchanged.model_copy(update={"at": NOW + timedelta(days=3)})
        with pytest.raises(Rejected, match="reservation_elapsed"):
            await edit_reservations(db, controls, [moved], NOW, 71)
        retired, cap = await edit_reservations(db, controls, [], NOW, 71)
        assert retired == [] and cap == 71
        empty = controls.model_copy(update={"reservations": []})
        with pytest.raises(Rejected, match="reservation_changed"):
            await edit_reservations(db, empty, [unchanged], NOW, 71)
        later, _ = await edit_reservations(db, empty, [first], NOW, 71)
        assert later[0].reservation_id == 72

    asyncio.run(check())


def test_auth_and_commit_precede_authoring_and_two_echoes_are_independent(monkeypatch):
    async def check():
        app = FastAPI()
        app.include_router(route.router)
        app.dependency_overrides[route.require_enabled] = lambda: None
        called, fail_commit = [], False
        zone = zone_for(packet())

        async def exchange(db, current, envelope, now, *, schedule_offered):
            called.append("exchange")
            zone.last_observed_at = zone.snapshot_received_at = envelope.snapshot.observed_at
            return ExchangeOut(server_time=NOW), ScheduleReading.current(
                envelope, zone, metadata_matches=True
            )

        monkeypatch.setattr(route, "read_zone", AsyncMock(return_value=zone))
        monkeypatch.setattr(route, "lock_zone", AsyncMock(return_value=zone))
        monkeypatch.setattr(route, "exchange", exchange)
        monkeypatch.setattr(route, "get_settings", lambda: SimpleNamespace(is_production=False))
        monkeypatch.setattr(route, "now_utc", lambda: NOW)
        monkeypatch.setattr(
            route, "hint_idle", AsyncMock(side_effect=lambda req, db, env, result, z: result)
        )

        class Db:
            info = {}

        async def transaction(request):
            yield Db()
            if fail_commit:
                raise RuntimeError("synthetic failed commit")
            called.append("commit")

        monkeypatch.setattr(route, "get_session", transaction)
        monkeypatch.setattr(route, "ingest_health", AsyncMock())
        quiet = route.gate(SimpleNamespace(app=app))
        quiet.remember_zone(zone)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app, raise_app_exceptions=False),
            base_url="http://fixture.test",
        ) as client:
            url = "/api/migarden/device/exchange"
            auth = {"Authorization": "Bearer " + TOKEN}
            bad = await client.post(
                url, json=packet(), headers=OFFER | {"Authorization": "Bearer " + "t" * 43}
            )
            assert bad.status_code == 401 and not called
            assert "schedule_extension" not in bad.json()
            no_echo = await client.post(
                url, json=packet(), headers=auth | {HEADER: SCHEDULE_EXTENSION + ", unknown"}
            )
            assert no_echo.status_code == 200 and "schedule_extension" not in no_echo.json()
            first = await client.post(
                url, json=packet(NOW + timedelta(seconds=1)), headers=auth | OFFER
            )
            assert first.json()["schedule_extension"] == SCHEDULE_EXTENSION
            assert "extension" not in first.json()
            assert app.state.migarden_schedule.latest.metadata is None

            fail_commit = True
            enhanced = packet(NOW + timedelta(seconds=2), build=BUILD)
            failed = await client.post(url, json=enhanced, headers=auth | OFFER)
            assert failed.status_code == 500
            assert app.state.migarden_schedule.latest.metadata is None
            fail_commit = False
            only_quiet = await client.post(
                url,
                json=packet(NOW + timedelta(seconds=3)),
                headers=auth | {"X-MiGarden-Extension": "quiet-health-v1"},
            )
            assert only_quiet.json()["extension"] == "quiet-health-v1"
            assert "schedule_extension" not in only_quiet.json()
            wait = await client.post(
                url,
                json=packet(NOW + timedelta(seconds=3)),
                headers=auth | OFFER | {"X-MiGarden-Extension": "quiet-health-v1"},
            )
            assert wait.status_code == 202
            assert wait.json() == {"protocol": "migarden.wait.v1", "retry_after_seconds": 5}
            quiet.present()
            second = await client.post(
                url, json=packet(NOW + timedelta(seconds=4)), headers=auth | OFFER
            )
            assert second.json()["schedule_extension"] == SCHEDULE_EXTENSION
            final = await client.post(
                url,
                json=packet(NOW + timedelta(seconds=5), build=BUILD),
                headers=auth | OFFER | {"X-MiGarden-Extension": "quiet-health-v1"},
            )
            assert final.json()["extension"] == "quiet-health-v1"
            assert final.json()["schedule_extension"] == SCHEDULE_EXTENSION
            assert app.state.migarden_schedule.latest.metadata.build_id == BUILD
            assert called.count("commit") == 5

    asyncio.run(check())
