"""Calendar moves and Undo compete with the same parent row as normal edits."""

import asyncio
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import httpx
import pytest
from pydantic import ValidationError
from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine

from app.core.database_urls import async_postgres_url
from app.core.settings import get_settings
from app.domain.annotations import AnnotationSchedulePatch
from app.domain.models import AuthSession
from app.domain.tasks import TaskSchedulePatch
from app.main import create_app
from app.web.deps import get_session, require_session

CASES = [
    (
        "/api/tasks",
        TaskSchedulePatch,
        {"title": "Synthetic task"},
        {"due_precision": "date", "due_on": "2026-12-07", "due_at": None},
        {"due_precision": "datetime", "due_on": None, "due_at": "2026-12-08T09:30:45.123456+07:00"},
        "task",
    ),
    (
        "/api/calendar/annotations",
        AnnotationSchedulePatch,
        {"label": "Synthetic annotation"},
        {"starts_on": "2026-12-07", "ends_on": "2026-12-09"},
        {"starts_on": "2026-12-08", "ends_on": "2026-12-10"},
        "day_annotation",
    ),
]


@pytest.mark.parametrize("path,model,label,before,after,table", CASES, ids=["task", "annotation"])
def test_conditional_patch_requires_complete_canonical_precondition(
    path, model, label, before, after, table
) -> None:
    with pytest.raises(ValidationError):
        model.model_validate(after)
    with pytest.raises(ValidationError):
        model.model_validate({**after, "expected_schedule": before})
    with pytest.raises(ValidationError):
        model.model_validate(
            {
                **after,
                "expected_schedule": {
                    **before,
                    "is_private": False,
                    "updated_at": "2026-12-06T10:00:00",
                },
            }
        )
    model.model_validate(
        {**after, "expected_schedule": {**before, "is_private": False, "updated_at": None}}
    )


@pytest.mark.pg
@pytest.mark.parametrize("path,model,label,before,after,table", CASES, ids=["task", "annotation"])
def test_conditional_patch_rechecks_schedule_after_waiting_for_row_lock(
    pg_dsn, monkeypatch, path, model, label, before, after, table
) -> None:
    async def scenario() -> None:
        engine = create_async_engine(async_postgres_url(pg_dsn))
        maker = async_sessionmaker(engine, expire_on_commit=False)
        app = create_app()
        now = datetime.now(UTC)
        auth = AuthSession(
            token_hash="calendar-cas-synthetic",
            user_email="owner@example.test",
            last_seen_at=now,
            expires_at=now + timedelta(hours=1),
            private_until=None,
        )
        queued = asyncio.Event()
        application_name = f"calendar-cas-{uuid4()}"
        resource = None

        async def session():
            return auth

        async def database():
            async with maker.begin() as db:
                await db.execute(
                    text("SELECT set_config('application_name', :name, true)"),
                    {"name": application_name},
                )
                queued.set()
                yield db

        app.dependency_overrides[require_session] = session
        app.dependency_overrides[get_session] = database
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url="http://test"
            ) as browser:
                created = await browser.post(path, json={**before, **label})
                assert created.status_code == 201, created.text
                first = created.json()
                resource = first["id"]
                guarded_path = f"{path}/{resource}/schedule"
                original = {**before, "is_private": False, "updated_at": first["updated_at"]}
                moved = await browser.patch(
                    guarded_path, json={**after, "expected_schedule": original}
                )
                assert moved.status_code == 200, moved.text
                saved = moved.json()
                assert saved["updated_at"] != first["updated_at"]
                expected_saved = {key: saved[key] for key in after | original}
                undo = {**before, "expected_schedule": expected_saved}

                # This intervening writer keeps exactly the same date tuple.
                # Undo must compare the changed revision after acquiring the row lock.
                queued.clear()
                competing = None
                try:
                    async with maker.begin() as writer:
                        await writer.execute(
                            text(
                                f"UPDATE microsched.{table} SET updated_at = now() WHERE id = :id"
                            ),
                            {"id": resource},
                        )
                        competing = asyncio.create_task(browser.patch(guarded_path, json=undo))
                        await asyncio.wait_for(queued.wait(), timeout=5)
                        async with engine.connect() as monitor:
                            async with asyncio.timeout(5):
                                while not await monitor.scalar(
                                    text(
                                        "SELECT wait_event_type = 'Lock' FROM pg_stat_activity "
                                        "WHERE application_name = :name"
                                    ),
                                    {"name": application_name},
                                ):
                                    await monitor.rollback()
                                    await asyncio.sleep(0.02)
                    blocked = await asyncio.wait_for(competing, timeout=5)
                    assert blocked.status_code == 409
                    assert (
                        blocked.headers["X-MicroSched-Error-Code"] == "CALENDAR_SCHEDULE_CONFLICT"
                    )
                finally:
                    if competing is not None and not competing.done():
                        competing.cancel()
                        await asyncio.gather(competing, return_exceptions=True)

                # The previous attempt had no side effects. A fresh expected
                # revision permits an ordinary Undo of the same date tuple.
                async with engine.connect() as monitor:
                    stamp = await monitor.scalar(
                        text(f"SELECT updated_at FROM microsched.{table} WHERE id = :id"),
                        {"id": resource},
                    )
                undo["expected_schedule"]["updated_at"] = stamp.isoformat()
                restored = await browser.patch(guarded_path, json=undo)
                assert restored.status_code == 200, restored.text
                assert {key: restored.json()[key] for key in before} == before
        finally:
            if resource is not None:
                async with engine.begin() as db:
                    await db.execute(
                        text(f"DELETE FROM microsched.{table} WHERE id = :id"), {"id": resource}
                    )
            await engine.dispose()

    with monkeypatch.context() as settings:
        settings.setenv("OAUTH_STATE_SECRET", "synthetic-calendar-cas-state")
        get_settings.cache_clear()
        try:
            asyncio.run(scenario())
        finally:
            get_settings.cache_clear()
