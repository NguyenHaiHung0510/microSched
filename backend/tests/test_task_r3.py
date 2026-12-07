"""Task range, explicit outcome, and compatibility contracts for CALREM-20261206-03."""

import asyncio
import hashlib
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime, time, timedelta
from unittest.mock import AsyncMock
from uuid import UUID, uuid4, uuid7

import asyncpg
import httpx
import pytest
from fastapi import FastAPI, HTTPException, Request
from pydantic import ValidationError
from sqlalchemy import func, select
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from test_tasks_api import (
    _auth,
    _cleanup,
    _wait_until_blocked,
    local_settings,  # noqa: F401
)

from app.agent.task_collection import (
    CollectionCandidate,
    TaskCommand,
    execute_collection,
    freeze_collection,
    freeze_undo,
)
from app.agent.tools.calendar_reads import CALENDAR_READ_TOOL, execute_calendar_tool
from app.agent.tools.task_reads import TaskAggregate, TaskFilter, TaskQuery, aggregate_tasks
from app.core.database_urls import async_postgres_url
from app.core.settings import get_settings
from app.domain.models import OneShotReminder, Task
from app.domain.one_shot import ReminderWrite, list_reminders, save_reminder
from app.domain.private_gate import GateStatus
from app.domain.tasks import (
    ScheduledTaskCreate,
    TaskRead,
    TaskScheduleConflict,
    TaskSchedulePatch,
    TaskStore,
    TaskTransition,
    TaskUpdate,
    TaskWriteConflict,
)
from app.web.deps import get_session, require_outbox_session, require_session
from app.web.routers.me import router as me_router
from app.web.routers.tasks import router

pytestmark = pytest.mark.usefixtures("local_settings")

RANGE = {"starts_on": "2049-11-28", "due_precision": "date", "due_on": "2050-01-03"}
TIMED_RANGE = {
    "starts_on": "2049-12-02",
    "due_precision": "datetime",
    "due_at": "2050-01-03T17:00:00Z",
}
DECEMBER = {"from": "2049-12-01T00:00:00+07:00", "to": "2050-01-01T00:00:00+07:00"}


def test_range_is_a_civil_start_with_local_inclusive_end():
    timed = ScheduledTaskCreate(
        title="Timed",
        starts_on="2050-01-04",
        **{k: v for k, v in TIMED_RANGE.items() if k != "starts_on"},
    )
    assert timed.starts_on == date(2050, 1, 4)
    assert timed.due_on is None
    assert timed.due_at == datetime(2050, 1, 3, 17, tzinfo=UTC)
    for invalid in (
        {"starts_on": "2050-01-05", "due_at": TIMED_RANGE["due_at"]},
        {"starts_on": "2050-01-04"},
        {"starts_on": 2524953600, "due_at": TIMED_RANGE["due_at"]},
        {"starts_on": "2050-01-04T00:00:00", "due_at": TIMED_RANGE["due_at"]},
    ):
        with pytest.raises(ValidationError, match="task_schedule_invalid"):
            ScheduledTaskCreate(title="Invalid", **invalid)
    assert TaskUpdate(starts_on="2049-12-02").model_fields_set == {"starts_on"}
    assert TaskUpdate(starts_on=None).model_dump(exclude_unset=True) == {"starts_on": None}
    with pytest.raises(ValidationError, match="UUIDv7"):
        TaskTransition(target="skipped", expected_version=1, operation_id=uuid4())


@asynccontextmanager
async def task_api(pg_dsn):
    engine = create_async_engine(async_postgres_url(pg_dsn))
    maker = async_sessionmaker(engine, expire_on_commit=False)
    actor = {"session": _auth()}
    ids = []

    async def current_session():
        return actor["session"]

    async def request_session():
        async with maker.begin() as db:
            yield db

    app = FastAPI()
    app.include_router(router, prefix="/api")
    app.dependency_overrides.update(
        {get_session: request_session, require_session: current_session}
    )
    try:
        transport = httpx.ASGITransport(app=app)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
            yield api, maker, actor, ids
    finally:
        await engine.dispose()
        await _cleanup(pg_dsn, ids)


async def create_task(api, ids, **fields):
    task_id = uuid7()
    ids.append(task_id)
    response = await api.post("/api/tasks", json={"id": str(task_id), "title": "Task", **fields})
    assert response.status_code == 201, response.text
    return response.json()


def transition(target, version):
    return {"target": target, "expected_version": version, "operation_id": str(uuid7())}


def assert_conflict(response, code):
    assert response.status_code == 409, response.text
    assert response.headers["X-MicroSched-Error-Code"] == code


def test_range_schedule_patch_requires_both_starts_and_current_version():
    desired = {**RANGE, "due_on": "2050-01-04", "due_at": None}
    expected = {**RANGE, "due_at": None, "is_private": False, "updated_at": None}
    model = TaskSchedulePatch.model_validate(
        {**desired, "expected_schedule": expected, "expected_version": 5}
    )
    assert model.expected_version == 5
    assert model.expected_schedule.starts_on == date(2049, 11, 28)
    for payload in (
        {**desired, "expected_schedule": expected},
        {**desired, "expected_schedule": expected, "expected_version": None},
        {
            **desired,
            "expected_schedule": {k: v for k, v in expected.items() if k != "starts_on"},
            "expected_version": 5,
        },
    ):
        with pytest.raises(
            ValidationError, match="include both starts_on values and expected_version"
        ):
            TaskSchedulePatch.model_validate(payload)


@pytest.mark.pg
def test_guarded_range_resize_rechecks_start_and_version_under_task_lock(pg_dsn):
    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            task = await create_task(
                api, ids, **{**TIMED_RANGE, "due_at": "2050-01-03T17:00:00.123456Z"}
            )
            task_id = UUID(task["id"])
            path = f"/api/tasks/{task_id}/schedule"
            keys = ("starts_on", "due_precision", "due_on", "due_at", "is_private", "updated_at")
            desired = {
                "starts_on": "2049-11-29",
                "due_precision": "datetime",
                "due_on": None,
                "due_at": "2050-01-03T17:00:00.123456Z",
            }

            def resize(row):
                return {
                    **desired,
                    "expected_schedule": {key: row[key] for key in keys},
                    "expected_version": row["version"],
                }

            stale = resize(task)
            async with maker() as winner, maker() as writer:
                pid = await writer.scalar(select(func.pg_backend_pid()))
                changed = await TaskStore().update(
                    winner, actor["session"], task_id, TaskUpdate(starts_on="2049-12-01")
                )
                assert changed is not None
                desired_patch = TaskSchedulePatch.model_validate(stale)
                write = asyncio.create_task(
                    TaskStore().update(
                        writer,
                        actor["session"],
                        task_id,
                        TaskUpdate(**desired_patch.model_dump(exclude={"expected_schedule"})),
                        expected_schedule=desired_patch.expected_schedule,
                    )
                )
                monitor = await asyncpg.connect(pg_dsn)
                try:
                    await _wait_until_blocked(monitor, pid)
                    await winner.commit()
                    with pytest.raises(TaskScheduleConflict) as conflict:
                        await asyncio.wait_for(write, timeout=5)
                    assert not conflict.value.already_current
                finally:
                    await monitor.close()
                    if not write.done():
                        write.cancel()
                    await asyncio.gather(write, return_exceptions=True)

            fresh = resize(changed.model_dump(mode="json"))
            assert_conflict(await api.patch(path, json=stale), "CALENDAR_SCHEDULE_CONFLICT")
            assert_conflict(
                await api.patch(
                    path, json={**fresh, "expected_version": stale["expected_version"]}
                ),
                "CALENDAR_SCHEDULE_CONFLICT",
            )
            written = await api.patch(path, json=fresh)
            assert written.status_code == 200, written.text
            canonical = written.json()
            assert {key: canonical[key] for key in desired} == desired
            assert_conflict(await api.patch(path, json=fresh), "CALENDAR_SCHEDULE_ALREADY_CURRENT")
            assert (await api.get(f"/api/tasks/{task_id}?task_contract=2")).json() == canonical

    asyncio.run(scenario())


def test_failed_task_commit_is_not_acknowledged(monkeypatch):
    task_id = uuid7()
    now = datetime.now(UTC)
    result = TaskRead(
        id=task_id,
        title="Task",
        body_md=None,
        status="completed",
        priority=None,
        due_precision="none",
        starts_on=None,
        due_on=None,
        due_at=None,
        completed_at=now,
        closed_at=now,
        version=2,
        is_private=False,
        pinned=False,
        items=[],
        created_at=now,
        updated_at=now,
    )
    monkeypatch.setattr("app.web.routers.tasks.store.transition", AsyncMock(return_value=result))

    async def auth():
        return _auth()

    async def fail_at_commit():
        yield object()
        raise RuntimeError("synthetic commit failure")

    app = FastAPI()
    app.include_router(router, prefix="/api")
    app.dependency_overrides.update({get_session: fail_at_commit, require_session: auth})

    async def scenario():
        transport = httpx.ASGITransport(app=app, raise_app_exceptions=False)
        async with httpx.AsyncClient(transport=transport, base_url="http://test") as api:
            response = await api.post(
                f"/api/tasks/{task_id}/transition", json=transition("completed", 1)
            )
            assert response.status_code == 500

    asyncio.run(scenario())


def test_task_outbox_v2_transport_is_scoped_and_principal_bound():
    actor = _auth()
    principal = hashlib.sha256(actor.user_email.strip().lower().encode()).hexdigest()

    def request(path, protocol, bound=principal):
        return Request(
            {
                "type": "http",
                "path": path,
                "headers": [
                    (b"x-microsched-outbox-principal", bound.encode()),
                    (b"x-microsched-outbox-protocol", protocol.encode()),
                ],
            }
        )

    async def scenario():
        assert await require_outbox_session(request("/api/tasks", "1"), actor) is actor
        assert await require_outbox_session(request("/api/tasks", "2"), actor) is actor
        with pytest.raises(HTTPException) as unsupported:
            await require_outbox_session(request("/api/tracker/entries", "2"), actor)
        assert unsupported.value.status_code == 409
        with pytest.raises(HTTPException) as mismatch:
            await require_outbox_session(request("/api/tasks", "2", "other"), actor)
        assert mismatch.value.status_code == 401

    asyncio.run(scenario())


@pytest.mark.parametrize("configured", [None, "1"], ids=["default-off", "enabled"])
def test_me_advertises_task_v2_and_outcome_activation(configured, monkeypatch):
    if configured is None:
        monkeypatch.delenv("TASK_OUTCOMES_ENABLED", raising=False)
    else:
        monkeypatch.setenv("TASK_OUTCOMES_ENABLED", configured)
    monkeypatch.setattr(
        "app.web.routers.me.gate_status",
        AsyncMock(return_value=GateStatus(None, None, False, False)),
    )

    async def current_session():
        return _auth()

    async def request_session():
        yield object()

    app = FastAPI()
    app.include_router(me_router, prefix="/api")
    app.dependency_overrides[get_session] = request_session

    async def scenario():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as api:
            assert (await api.get("/api/me")).status_code == 401
            app.dependency_overrides[require_session] = current_session
            response = await api.get("/api/me")
            assert response.status_code == 200
            capability = response.json()
            assert capability["task_contract_version"] == 2
            assert capability["task_outcomes_enabled"] is (configured == "1")

    asyncio.run(scenario())


@pytest.mark.pg
def test_range_overlap_pages_patch_and_legacy_timed_boundary(pg_dsn):
    async def scenario():
        async with task_api(pg_dsn) as (api, _, actor, ids):
            date_task = await create_task(api, ids, **RANGE)
            timed = await create_task(api, ids, **TIMED_RANGE)
            private = await create_task(api, ids, **RANGE, is_private=True)
            legacy = await create_task(api, ids, due_at="2050-01-01T00:00:00+07:00")
            undated = await create_task(api, ids)
            actor["session"] = _auth(unlocked=False)

            params = {**DECEMBER, "task_contract": "2", "limit": 1}
            seen = []
            for _ in range(10):
                page = await api.get("/api/tasks", params=params)
                assert page.status_code == 200
                data = page.json()
                seen.extend(
                    row["id"]
                    for row in data["items"]
                    if row["id"] in {str(identity) for identity in ids}
                )
                if not data["next_cursor"]:
                    break
                params["cursor"] = data["next_cursor"]
                wrong_scope = await api.get("/api/tasks", params={**params, "task_contract": "1"})
                assert wrong_scope.status_code == 422
            else:
                pytest.fail("range cursor did not exhaust")
            assert set(seen) == {date_task["id"], timed["id"]}
            assert len(seen) == 2
            assert not {private["id"], legacy["id"], undated["id"]} & set(seen)

            timeline = await api.get(
                "/api/tasks/timeline", params={**DECEMBER, "task_contract": "2"}
            )
            counts = [row["id"] for row in timeline.json()["items"]]
            assert counts.count(date_task["id"]) == counts.count(timed["id"]) == 1
            timed_boundary = await api.get(
                "/api/tasks",
                params={
                    "from": "2050-01-04T00:00:00+07:00",
                    "to": "2050-01-05T00:00:00+07:00",
                },
            )
            assert timed["id"] in {row["id"] for row in timed_boundary.json()["items"]}

            path = "/api/tasks/" + date_task["id"]
            changed = await api.patch(path, json={"title": "Rename"})
            assert changed.json()["starts_on"] == RANGE["starts_on"]
            inverted = {"due_precision": "date", "due_on": "2049-11-27", "due_at": None}
            assert_conflict(await api.patch(path, json=inverted), "TASK_RANGE_START_REQUIRED")
            rejected = await api.patch(path, json={**inverted, "starts_on": RANGE["starts_on"]})
            assert rejected.status_code == 422
            assert rejected.json()["detail"][0]["type"] == "task_schedule_invalid"
            assert (await api.get(path)).json() == changed.json()
            assert_conflict(
                await api.patch(path, json={"due_at": None}), "TASK_RANGE_START_REQUIRED"
            )
            start_only = await api.patch(path, json={"starts_on": "2049-12-03"})
            assert start_only.json()["due_on"] == RANGE["due_on"]
            cleared = await api.patch(path, json={"starts_on": None, "due_at": None})
            assert cleared.json()["due_precision"] == "none"
            assert cleared.json()["starts_on"] is None

    asyncio.run(scenario())


@pytest.mark.pg
@pytest.mark.parametrize("target", ["skipped", "partial", "unsatisfactory"])
def test_outcome_rollout_replay_reopen_and_task_reminders(pg_dsn, monkeypatch, target):
    monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "0")

    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            task = await create_task(api, ids, **RANGE, body_md="Original", items=["First"])
            path = "/api/tasks/" + task["id"]
            read_v2 = path + "?task_contract=2"
            task_id = UUID(task["id"])
            child = task["items"][0]
            updated = await api.patch(path + "/items/" + child["id"], json={"is_completed": True})
            assert updated.status_code == 200
            task = (await api.get(read_v2)).json()
            await_reminder = ReminderWrite(mode="absolute", due_at=datetime.now(UTC) + timedelta(1))
            overdue = {
                "status": "all",
                "bucket": "overdue",
                "from_instant": datetime(2050, 2, 1, tzinfo=UTC),
                "now": datetime(2050, 2, 2, tzinfo=UTC),
                "include_outcomes": True,
            }
            async with maker.begin() as db:
                reminder = await save_reminder(
                    db, actor["session"], "task", task_id, await_reminder
                )
                page = await TaskStore().list_cursor(db, actor["session"], **overdue)
                assert task_id in {row.id for row in page.items}

            close = transition(target, task["version"])
            blocked = await api.post(path + "/transition", json=close)
            assert_conflict(blocked, "TASK_OUTCOMES_DISABLED")
            assert (await api.get(read_v2)).json() == task
            monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "1")
            get_settings.cache_clear()
            first, replay = await asyncio.gather(
                api.post(path + "/transition", json=close),
                api.post(path + "/transition", json=close),
            )
            assert first.status_code == replay.status_code == 200
            closed = first.json()
            assert closed == replay.json()
            assert closed["status"] == target
            assert closed["completed_at"] is None and closed["closed_at"] is not None
            assert closed["version"] == task["version"] + 1
            assert (await api.get(path)).status_code == 404
            assert (await api.get(read_v2)).json() == closed
            assert_conflict(
                await api.post(path + "/transition", json={**close, "target": "open"}),
                "TASK_OPERATION_CONFLICT",
            )
            for legacy_status in ("open", "completed"):
                assert_conflict(
                    await api.patch(path, json={"title": "Stale", "status": legacy_status}),
                    "TASK_TRANSITION_REQUIRED",
                )

            for query in (
                {"status": "all"},
                {"status": "completed", "task_contract": "2"},
                {"status": "open", "task_contract": "2"},
            ):
                page = await api.get("/api/tasks", params={**DECEMBER, **query})
                assert task["id"] not in {row["id"] for row in page.json()["items"]}
            terminal = await api.get(
                "/api/tasks", params={**DECEMBER, "status": "closed", "task_contract": "2"}
            )
            assert task["id"] in {row["id"] for row in terminal.json()["items"]}

            async with maker.begin() as db:
                row = await db.get(OneShotReminder, reminder.id)
                assert (row.status, row.revision, row.attempt_count) == ("cancelled", 2, 0)
                page = await TaskStore().list_cursor(db, actor["session"], **overdue)
                assert task_id not in {row.id for row in page.items}
                active = await list_reminders(
                    db, actor["session"], kind="task", source_id=task_id, section="active"
                )
                assert active["items"] == []
                with pytest.raises(HTTPException) as invalid:
                    await save_reminder(db, actor["session"], "task", task_id, await_reminder)
                assert invalid.value.status_code == 409

            assert_conflict(
                await api.patch(path, json={"title": "Blind edit"}), "TASK_VERSION_REQUIRED"
            )
            patch = await api.patch(
                path, json={"pinned": True, "expected_version": closed["version"]}
            )
            assert patch.status_code == 200
            assert patch.json()["status"] == target
            assert (await api.post(path + "/transition", json=close)).json() == patch.json()
            assert_conflict(
                await api.post(path + "/transition", json=transition("open", closed["version"])),
                "TASK_VERSION_CONFLICT",
            )
            reopened = await api.post(
                path + "/transition", json=transition("open", patch.json()["version"])
            )
            assert reopened.status_code == 200
            opened = reopened.json()
            assert (opened["status"], opened["closed_at"], opened["completed_at"]) == (
                "open",
                None,
                None,
            )
            for key in ("title", "body_md", "starts_on", "due_on", "items"):
                assert opened[key] == task[key]
            assert_conflict(
                await api.patch(path, json={"status": "completed"}), "TASK_TRANSITION_REQUIRED"
            )
            assert_conflict(
                await api.post(path + "/transition", json=close), "TASK_VERSION_CONFLICT"
            )
            async with maker.begin() as db:
                rows = (
                    await db.scalars(
                        select(OneShotReminder).where(OneShotReminder.task_id == task_id)
                    )
                ).all()
                assert [(row.id, row.status) for row in rows] == [(reminder.id, "cancelled")]

            done = await api.post(
                path + "/transition", json=transition("completed", opened["version"])
            )
            assert done.json()["completed_at"] == done.json()["closed_at"]
            assert done.json()["completed_at"] is not None
            assert (await api.get(path)).json()["status"] == "completed"

    asyncio.run(scenario())


@pytest.mark.pg
def test_sending_reminder_is_preserved_and_duplicate_has_independent_identity(pg_dsn, monkeypatch):
    monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "1")

    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            origin = await create_task(
                api,
                ids,
                **{**TIMED_RANGE, "due_at": "2050-01-03T17:00:00.123456Z"},
                title="Origin",
                body_md="Details",
                priority="p1",
                is_private=True,
                pinned=True,
                items=["First", "Second"],
            )
            origin_id = UUID(origin["id"])
            path = "/api/tasks/" + origin["id"]
            checked = await api.patch(
                path + "/items/" + origin["items"][0]["id"], json={"is_completed": True}
            )
            assert checked.status_code == 200 and checked.json()["is_completed"]
            origin = (await api.get(path)).json()
            async with maker.begin() as db:
                reminder = await save_reminder(
                    db,
                    actor["session"],
                    "task",
                    origin_id,
                    ReminderWrite(mode="relative", offset_minutes=-15),
                )
            resized = await api.patch(path, json={"starts_on": "2049-12-01"})
            assert resized.status_code == 200
            origin = resized.json()
            assert origin["due_precision"] == "datetime" and origin["due_on"] is None
            assert origin["due_at"] == "2050-01-03T17:00:00.123456Z"
            async with maker.begin() as db:
                row = await db.get(OneShotReminder, reminder.id)
                assert (row.due_at, row.revision) == (reminder.due_at, 1)
                row.status = "sending"
                row.attempt_count = 1
            close = transition("skipped", origin["version"])
            assert_conflict(
                await api.post(path + "/transition", json=close), "TASK_REMINDER_SENDING"
            )
            assert_conflict(
                await api.patch(path, json={"status": "completed", "title": "Must stay Origin"}),
                "TASK_REMINDER_SENDING",
            )
            assert (await api.get(path)).json() == origin
            async with maker.begin() as db:
                row = await db.get(OneShotReminder, reminder.id)
                assert (row.status, row.revision, row.attempt_count) == ("sending", 1, 1)
                row.status = "sent"
                row.sent_at = datetime.now(UTC)
            closed = await api.post(path + "/transition", json=close)
            assert closed.status_code == 200

            duplicate_id = uuid7()
            ids.append(duplicate_id)
            copy = {
                "id": str(duplicate_id),
                "title": origin["title"],
                "body_md": origin["body_md"],
                "priority": origin["priority"],
                "pinned": origin["pinned"],
                "is_private": origin["is_private"],
                "status": "open",
                "due_precision": "datetime",
                "due_at": "2050-01-04T17:00:00.123456Z",
                "starts_on": "2049-12-02",
                "items": [item["content"] for item in origin["items"]],
                "item_ids": [str(uuid7()) for _ in origin["items"]],
            }
            result = await api.post("/api/tasks", json=copy)
            replay = await api.post("/api/tasks", json=copy)
            assert result.status_code == 201 and replay.status_code == 200
            assert result.json() == replay.json()
            duplicate = result.json()
            for field in (
                "id",
                "title",
                "body_md",
                "priority",
                "pinned",
                "is_private",
                "starts_on",
                "due_precision",
                "due_at",
            ):
                assert duplicate[field] == copy[field]
            assert duplicate["status"] == "open" and duplicate["closed_at"] is None
            assert duplicate["completed_at"] is None and duplicate["due_on"] is None
            assert duplicate["id"] != origin["id"]
            assert [item["id"] for item in duplicate["items"]] == copy["item_ids"]
            assert not {item["id"] for item in duplicate["items"]} & {
                item["id"] for item in origin["items"]
            }
            assert [(item["content"], item["position"]) for item in duplicate["items"]] == [
                (item["content"], item["position"]) for item in origin["items"]
            ]
            assert not any(item["is_completed"] for item in duplicate["items"])
            assert closed.json()["items"][0]["is_completed"]
            assert (await api.get("/api/tasks/" + duplicate["id"])).json() == duplicate
            assert (await api.get(path + "?task_contract=2")).json() == closed.json()
            async with maker.begin() as db:
                assert (
                    await db.scalar(
                        select(OneShotReminder).where(OneShotReminder.task_id == duplicate_id)
                    )
                    is None
                )
                row = await db.get(OneShotReminder, reminder.id)
                assert (row.status, row.attempt_count) == ("sent", 1)
            actor["session"] = _auth(unlocked=False)
            assert (await api.get(path + "?task_contract=2")).status_code == 404
            assert (await api.get("/api/tasks/" + duplicate["id"])).status_code == 404
            assert (await api.post(path + "/transition", json=close)).status_code == 404
            assert (await api.post("/api/tasks", json=copy)).status_code == 403

    asyncio.run(scenario())


@pytest.mark.pg
def test_closed_task_and_checklist_writes_require_current_version(pg_dsn, monkeypatch):
    monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "1")

    async def scenario():
        async with task_api(pg_dsn) as (api, _, actor, ids):
            task = await create_task(
                api, ids, **RANGE, body_md="Keep this body", items=["First"], is_private=True
            )
            path = "/api/tasks/" + task["id"]
            read_v2 = path + "?task_contract=2"
            items = path + "/items"
            first = items + "/" + task["items"][0]["id"]
            close = await api.post(
                path + "/transition", json=transition("partial", task["version"])
            )
            assert close.status_code == 200
            closed = close.json()
            assert (await api.get(items)).json() == closed["items"]
            writes = (
                ("POST", items, {"content": "Second", "position": 1}, 201),
                ("PATCH", first, {"is_completed": True}, 200),
                ("DELETE", first, None, 204),
                ("DELETE", path, None, 204),
            )
            for method, url, payload, _ in writes:
                assert_conflict(
                    await api.request(method, url, json=payload), "TASK_VERSION_REQUIRED"
                )
                assert_conflict(
                    await api.request(
                        method,
                        url,
                        json=payload,
                        headers={"X-MicroSched-Task-Version": str(task["version"])},
                    ),
                    "TASK_VERSION_CONFLICT",
                )
                assert (await api.get(read_v2)).json() == closed

            actor["session"] = _auth(unlocked=False)
            for method, url, payload, _ in writes:
                hidden = await api.request(
                    method,
                    url,
                    json=payload,
                    headers={"X-MicroSched-Task-Version": str(closed["version"])},
                )
                assert hidden.status_code == 404 and "X-MicroSched-Error-Code" not in hidden.headers
            actor["session"] = _auth()

            for method, url, payload, expected in writes:
                before = (await api.get(read_v2)).json()
                written = await api.request(
                    method,
                    url,
                    json=payload,
                    headers={"X-MicroSched-Task-Version": str(before["version"])},
                )
                assert written.status_code == expected, written.text
                if url == path:
                    assert (await api.get(read_v2)).status_code == 404
                    replay = await api.delete(path)
                    assert replay.status_code == 404
                    assert replay.headers["X-MicroSched-Error-Code"] == "TASK_ALREADY_DELETED"
                else:
                    after = (await api.get(read_v2)).json()
                    assert after["status"] == "partial" and after["version"] > before["version"]
                    for field in ("body_md", "starts_on", "due_on", "due_precision"):
                        assert after[field] == task[field]
                    if method == "POST":
                        assert [item["content"] for item in after["items"]] == ["First", "Second"]
                    elif method == "PATCH":
                        assert after["items"][0]["is_completed"]
                    else:
                        assert [item["content"] for item in after["items"]] == ["Second"]

    asyncio.run(scenario())


@pytest.mark.pg
@pytest.mark.parametrize("write", ["complete", "delete"])
def test_legacy_write_checks_the_state_after_waiting_for_task_lock(pg_dsn, monkeypatch, write):
    monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "1")

    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            task = await create_task(api, ids, **RANGE, title="Parent lock", items=["First"])
            task_id = UUID(task["id"])
            auth = actor["session"]
            store = TaskStore()
            if write == "complete":
                async with maker.begin() as db:
                    reminder = await save_reminder(
                        db,
                        auth,
                        "task",
                        task_id,
                        ReminderWrite(mode="relative", offset_minutes=-15, anchor_time=time(8)),
                    )
            monitor = await asyncpg.connect(pg_dsn)
            try:
                async with maker() as predecessor, maker() as writer:
                    pid = await writer.scalar(select(func.pg_backend_pid()))
                    if write == "complete":
                        # The dispatcher locks the Task before marking the reminder sending.
                        assert await predecessor.get(Task, task_id, with_for_update=True)
                        row = await predecessor.get(OneShotReminder, reminder.id)
                        row.status = "sending"
                        row.attempt_count = 1
                        await predecessor.flush()
                        pending = store.update(
                            writer, auth, task_id, TaskUpdate(status="completed", title="Old")
                        )
                        conflict = "TASK_REMINDER_SENDING"
                        expected_task = task
                    else:
                        closed = await store.transition(
                            predecessor,
                            auth,
                            task_id,
                            TaskTransition.model_validate(transition("partial", task["version"])),
                        )
                        expected_task = closed.model_dump(mode="json")
                        pending = store.soft_delete(writer, auth, task_id)
                        conflict = "TASK_VERSION_REQUIRED"
                    attempt = asyncio.create_task(pending)
                    try:
                        await _wait_until_blocked(monitor, pid)
                        await predecessor.commit()
                        with pytest.raises(TaskWriteConflict) as blocked:
                            await asyncio.wait_for(attempt, timeout=5)
                        assert blocked.value.code == conflict
                    finally:
                        if not attempt.done():
                            attempt.cancel()
                        await asyncio.gather(attempt, return_exceptions=True)
            finally:
                await monitor.close()
            read = await api.get(f"/api/tasks/{task_id}?task_contract=2")
            assert read.json() == expected_task

    asyncio.run(scenario())


@pytest.mark.pg
def test_mimi_range_reads_and_old_pending_collection_cas(pg_dsn, monkeypatch):
    monkeypatch.setenv("TASK_OUTCOMES_ENABLED", "1")
    prefix = f"r3-synthetic-{uuid4()}"

    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            task = await create_task(api, ids, **TIMED_RANGE, title=prefix)
            private = await create_task(api, ids, **TIMED_RANGE, title=prefix, is_private=True)
            task_id, version = UUID(task["id"]), task["version"]
            candidate = CollectionCandidate(
                selection_id=uuid7(),
                entries=(
                    TaskCommand(
                        action="edit",
                        id=task_id,
                        expected_collection_version=version,
                        fields={"status": "completed"},
                    ),
                ),
            )
            async with maker.begin() as db:
                frozen = await freeze_collection(db, candidate, covered_versions={task_id: version})
            outcome = await api.post(
                f"/api/tasks/{task_id}/transition", json=transition("partial", version)
            )
            assert outcome.status_code == 200
            calendar_args = {"dates": ["2049-12-01", "2049-12-02", "2050-01-04"], "kinds": ["task"]}
            # The Calendar tool limits a sparse request by count, preserving exact membership.
            cfg = get_settings()
            async with maker.begin() as db:
                with pytest.raises(ValueError, match="mimi_calendar_read_disabled"):
                    await execute_calendar_tool(
                        db,
                        CALENDAR_READ_TOOL,
                        calendar_args,
                        settings=cfg.model_copy(update={"mimi_calendar_read_enabled": False}),
                    )
                result = await execute_calendar_tool(
                    db,
                    CALENDAR_READ_TOOL,
                    calendar_args,
                    settings=cfg.model_copy(update={"mimi_calendar_read_enabled": True}),
                )
                rows = [row for row in result["rows"] if row["id"] == task["id"]]
                assert len(rows) == 1
                assert rows[0]["matched_dates"] == ["2049-12-02", "2050-01-04"]
                assert rows[0]["starts_on"] == "2049-12-02"
                assert rows[0]["status"] == "partial"
                assert private["id"] not in {row["id"] for row in result["rows"]}
                assert "items" not in rows[0] and "body_md" not in rows[0]
                counts = await aggregate_tasks(
                    db, TaskAggregate(group_by="status", filter=TaskFilter(title_contains=prefix))
                )
                assert counts["groups"] == [{"value": "partial", "count": 1}]
                assert TaskQuery(filter=TaskFilter(status="partial")).filter.status == "partial"
                with pytest.raises(HTTPException, match="task_collection_source_stale"):
                    await execute_collection(db, actor["session"], frozen)

    asyncio.run(scenario())


@pytest.mark.pg
def test_mimi_fenced_status_cannot_supersede_transition_receipt(pg_dsn):
    async def scenario():
        async with task_api(pg_dsn) as (api, maker, actor, ids):
            task = await create_task(api, ids, **RANGE, title="Before", items=["First"])
            task_id = UUID(task["id"])
            path = "/api/tasks/" + task["id"]
            close = transition("completed", task["version"])
            done = await api.post(path + "/transition", json=close)
            assert done.status_code == 200
            reopen = transition("open", done.json()["version"])
            reopened = await api.post(path + "/transition", json=reopen)
            assert reopened.status_code == 200 and reopened.json()["status_transition_required"]
            current = reopened.json()
            version = current["version"]

            status_change = TaskCommand(
                action="edit",
                id=task_id,
                expected_collection_version=version,
                fields={"status": "completed"},
            )
            edit_title = status_change.model_copy(update={"fields": {"title": "After"}})
            candidate = CollectionCandidate(selection_id=uuid7(), entries=(status_change,))
            async with maker.begin() as db:
                with pytest.raises(
                    HTTPException, match="task_collection_status_requires_task_screen"
                ):
                    await freeze_collection(db, candidate, covered_versions={task_id: version})
                allowed = await freeze_collection(
                    db,
                    candidate.model_copy(update={"entries": (edit_title,)}),
                    covered_versions={task_id: version},
                )
                entry = allowed.entries[0]
                # A pre-repair plan can match the current digest and still change a fenced status.
                legacy_entry = entry.model_copy(
                    update={
                        "command": status_change,
                        "after": {
                            **entry.after,
                            "fields": {**entry.before["fields"], "status": "completed"},
                        },
                        "reminder_effect": {"action": "none", "before": None},
                    },
                )
                with pytest.raises(
                    HTTPException, match="task_collection_status_requires_task_screen"
                ):
                    await execute_collection(
                        db,
                        actor["session"],
                        allowed.model_copy(update={"entries": (legacy_entry,)}),
                    )
            assert (await api.get(path)).json() == current

            async with maker.begin() as db:
                recovery = await execute_collection(db, actor["session"], allowed)
                before = recovery["before"][0]
                retained_undo = {
                    **recovery,
                    "before": [{**before, "fields": {**before["fields"], "status": "completed"}}],
                }
                with pytest.raises(
                    HTTPException, match="task_collection_status_requires_task_screen"
                ):
                    await freeze_undo(db, uuid7(), retained_undo)
            after = (await api.get(path)).json()
            assert after["title"] == "After" and after["version"] > version
            assert after["status"] == "open" and after["items"] == task["items"]
            assert (await api.post(path + "/transition", json=reopen)).json() == after
            assert_conflict(
                await api.post(path + "/transition", json=close), "TASK_VERSION_CONFLICT"
            )

    asyncio.run(scenario())
