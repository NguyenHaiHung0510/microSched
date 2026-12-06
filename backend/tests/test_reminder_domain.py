"""Pure unit tests for reminder payload generation and privacy rules."""

import inspect
from datetime import UTC, date, datetime, timedelta
from unittest.mock import AsyncMock
from uuid import UUID, uuid7

import pytest
from fastapi import HTTPException

import app.domain.reminder as reminder_module
from app.domain.models import AuthSession, Entry, ReminderDispatch, Subscription, Tracker
from app.domain.reminder import (
    allows_legacy_confirmation,
    build_medication_payload,
    build_subscription_expiry_payload,
    build_tracker_reminder_payload,
    confirm_reminder_dispatch,
)

DISPATCH_ID = UUID("01912345-6789-7000-8000-000000000000")


class ConfirmationDB:
    def __init__(self, tracker, dispatch, entry):
        self.entities = {Tracker: tracker, ReminderDispatch: dispatch, Entry: entry}
        self.commits = 0

    async def execute(self, statement):
        class Result:
            def __init__(self, value):
                self.value = value

            def scalar_one_or_none(self):
                return self.value

            def scalar_one(self):
                return self.value

        return Result(self.entities[statement.column_descriptions[0]["entity"]])

    async def commit(self):
        self.commits += 1


def test_confirmation_requires_the_verified_auth_session() -> None:
    """Confirmation must not recreate a session from a boolean unlock hint."""
    parameters = inspect.signature(confirm_reminder_dispatch).parameters

    assert "is_private_unlocked" not in parameters
    assert parameters["auth"].default is inspect.Parameter.empty


@pytest.mark.anyio
@pytest.mark.parametrize("unlocked", [False, True])
@pytest.mark.parametrize("confirmed", [False, True])
async def test_automatic_private_confirmation_never_writes_or_reveals_an_ack(
    unlocked,
    confirmed,
    monkeypatch,
):
    tracker = Tracker(
        id=UUID(int=23),
        is_private=True,
        input_mode="event",
        reminder_action="confirm_event",
    )
    entry = Entry(id=uuid7(), tracker_id=tracker.id)
    dispatch = ReminderDispatch(
        id=DISPATCH_ID,
        subject_type="tracker",
        subject_id=tracker.id,
        status="sent",
        confirmed_entry_id=entry.id if confirmed else None,
    )
    auth = AuthSession(private_until=datetime.now(UTC) + timedelta(minutes=5) if unlocked else None)

    async def forbidden_create(*args, **kwargs):
        pytest.fail("Automatic private confirmation reached Entry creation")

    monkeypatch.setattr(reminder_module.TrackerStore, "create_entry", forbidden_create)

    db = ConfirmationDB(tracker, dispatch, entry)
    with pytest.raises(HTTPException) as error:
        await confirm_reminder_dispatch(db, dispatch.id, entry.id, datetime.now(UTC), auth)
    assert error.value.status_code == 404
    assert error.value.detail == "Reminder dispatch not found"
    assert db.commits == 0


@pytest.mark.anyio
async def test_private_explicit_confirmation_replays_once_and_requires_a_current_gate(monkeypatch):
    now = datetime.now(UTC)
    tracker = Tracker(
        id=uuid7(),
        is_private=True,
        input_mode="event",
        reminder_action="confirm_event",
    )
    entry = Entry(id=uuid7(), tracker_id=tracker.id)
    dispatch = ReminderDispatch(
        id=DISPATCH_ID,
        subject_type="tracker",
        subject_id=tracker.id,
        status="sent",
    )
    auth = AuthSession(private_until=now - timedelta(seconds=1))
    create = AsyncMock(return_value=(entry.id, True))
    monkeypatch.setattr(reminder_module.TrackerStore, "create_entry", create)
    db = ConfirmationDB(tracker, dispatch, entry)

    with pytest.raises(HTTPException) as error:
        await confirm_reminder_dispatch(
            db,
            dispatch.id,
            entry.id,
            now,
            auth,
            explicit_confirmation=True,
        )
    assert error.value.status_code == 404
    create.assert_not_awaited()
    assert db.commits == 0

    auth.private_until = now + timedelta(minutes=5)
    assert await confirm_reminder_dispatch(
        db,
        dispatch.id,
        entry.id,
        now,
        auth,
        explicit_confirmation=True,
    ) == (entry, True)
    assert await confirm_reminder_dispatch(
        db,
        dispatch.id,
        uuid7(),
        now,
        auth,
        explicit_confirmation=True,
    ) == (entry, False)
    create.assert_awaited_once()
    assert dispatch.confirmed_entry_id == entry.id
    assert db.commits == 1


def test_legacy_automatic_confirmation_requires_current_and_dispatch_time_eligibility():
    now = datetime.now(UTC)
    dispatch = ReminderDispatch(status="sent", created_at=now)
    tracker = Tracker(
        input_mode="event",
        reminder_action="confirm_event",
        is_private=False,
        updated_at=now - timedelta(seconds=1),
    )
    assert allows_legacy_confirmation(dispatch, tracker)
    tracker.updated_at = now + timedelta(seconds=1)
    assert not allows_legacy_confirmation(dispatch, tracker)
    tracker.updated_at = now
    tracker.reminder_action = "open_tracker"
    assert not allows_legacy_confirmation(dispatch, tracker)


@pytest.mark.anyio
@pytest.mark.parametrize("terminal_status", ("no_device", "cancelled", "exhausted", "future"))
async def test_confirmation_rejects_terminal_or_unknown_dispatch_before_entry_creation(
    terminal_status,
):
    """035A: rollback must never reopen a terminal future-schema confirmation link."""

    tracker_id = UUID("01912345-6789-7000-8000-000000000018")
    dispatch = ReminderDispatch(
        id=DISPATCH_ID,
        subject_type="tracker",
        subject_id=tracker_id,
        dispatched_on=date(2026, 8, 27),
        status=terminal_status,
    )
    tracker = Tracker(
        id=tracker_id,
        name="Nhắc việc",
        kind="general",
        input_mode="event",
        is_private=False,
        reminder_time=None,
    )

    class Result:
        def __init__(self, value):
            self.value = value

        def scalar_one_or_none(self):
            return self.value

    class Database:
        def __init__(self):
            self.values = [dispatch, tracker, dispatch]
            self.commits = 0

        async def execute(self, stmt):
            return Result(self.values.pop(0))

        async def commit(self):
            self.commits += 1

    auth = AuthSession(
        id=UUID("01912345-6789-7000-8000-000000000019"),
        token_hash="test",
        user_email="owner@test.local",
        expires_at=datetime.now(UTC) + timedelta(hours=1),
    )
    database = Database()

    with pytest.raises(HTTPException) as error:
        await confirm_reminder_dispatch(
            database,
            DISPATCH_ID,
            UUID("01912345-6789-7000-8000-000000000020"),
            datetime.now(UTC),
            auth,
        )

    assert error.value.status_code == 409
    assert database.commits == 0


def test_medication_payload_private_tracker_without_text():
    """Private tracker without custom text MUST NOT leak tracker name or ciphertext."""
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000001"),
        name="enc:v1:secretname",
        kind="health",
        input_mode="event",
        is_private=True,
        reminder_text=None,
    )
    payload = build_medication_payload(tracker, DISPATCH_ID)

    assert payload["title"] == "Nhắc nhở microSched"
    assert payload["body"] == "Có một lời nhắc bạn đã đặt. Mở microSched để xem."
    assert "secretname" not in payload["body"]
    assert "enc:v1:" not in payload["body"]
    assert payload["url"] == f"/trackers?reminders=history&dispatch={DISPATCH_ID}"


def test_medication_payload_private_tracker_with_text():
    """Private classification also hides custom reminder text."""
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000002"),
        name="enc:v1:secretname",
        kind="health",
        input_mode="event",
        is_private=True,
        reminder_text="Uống 1 viên sau ăn sáng",
    )
    payload = build_medication_payload(tracker, DISPATCH_ID)

    assert payload["title"] == "Nhắc nhở microSched"
    assert payload["body"] == "Có một lời nhắc bạn đã đặt. Mở microSched để xem."
    assert tracker.reminder_text not in str(payload)
    assert "secretname" not in payload["body"]


def test_medication_payload_public_tracker():
    """Public tracker displays tracker name in payload."""
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000003"),
        name="Thuốc Huyết Áp",
        kind="health",
        input_mode="event",
        is_private=False,
        reminder_text=None,
    )
    payload = build_medication_payload(tracker, DISPATCH_ID)

    assert payload["title"] == "Nhắc: Thuốc Huyết Áp"
    assert payload["body"] == "Đã tới hạn: Thuốc Huyết Áp"


def test_medication_payload_decrypts_public_tracker_name(monkeypatch):
    """A public stored name is ciphertext at rest but must be readable in its push."""
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000013"),
        name="enc:v1:stored-name",
        kind="health",
        input_mode="event",
        is_private=False,
        reminder_text=None,
    )
    monkeypatch.setattr(reminder_module.crypto, "decrypt", lambda _: "Thuốc Huyết Áp")
    payload = build_medication_payload(tracker, DISPATCH_ID)

    assert payload["body"] == "Đã tới hạn: Thuốc Huyết Áp"


def test_generic_open_tracker_payload_never_uses_confirmation_url():
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000016"),
        name="Việc chung",
        kind="general",
        input_mode="money",
        is_private=False,
    )

    payload = build_tracker_reminder_payload(
        tracker,
        DISPATCH_ID,
        reminder_mode="fixed",
        reminder_interval_days=3,
        reminder_action="open_tracker",
        today_vn=date(2026, 8, 26),
    )

    assert payload["url"] == "/trackers"
    assert "reminder-confirm" not in payload["url"]


def test_after_entry_payload_uses_vn_freshness_for_public_tracker():
    tracker = Tracker(
        id=UUID("01912345-6789-7000-8000-000000000017"),
        name="Tập luyện",
        kind="general",
        input_mode="event",
        is_private=False,
    )
    payload = build_tracker_reminder_payload(
        tracker,
        DISPATCH_ID,
        reminder_mode="after_entry",
        reminder_interval_days=3,
        reminder_action="confirm_event",
        today_vn=date(2026, 8, 26),
        last_entry_date=date(2026, 8, 20),
    )

    assert payload["body"] == "Đã 6 ngày chưa ghi nhận: Tập luyện"
    assert payload["url"] == f"/reminder-confirm?dispatch={DISPATCH_ID}"
    assert "enc:v1:" not in payload["body"]


def test_subscription_expiry_payload_private():
    """Private subscription payload MUST NOT leak subscription name."""
    sub = Subscription(
        id=UUID("01912345-6789-7000-8000-000000000004"),
        tracker_id=UUID("01912345-6789-7000-8000-000000000005"),
        name="enc:v1:secret_sub",
        started_on=date(2026, 1, 1),
        expires_on=date(2026, 8, 10),
        period_count=1,
        period_unit="month",
        is_private=True,
    )
    parent = Tracker(
        id=sub.tracker_id,
        name="enc:v1:private-parent",
        kind="finance",
        input_mode="money",
        is_private=True,
    )
    payload = build_subscription_expiry_payload(sub, parent_tracker=parent, lead_days=3)

    assert payload["title"] == "Hạn đăng ký microSched"
    assert "secret_sub" not in payload["body"]
    assert "enc:v1:" not in payload["body"]
    assert "Một đăng ký sắp hết hạn" in payload["body"]


def test_subscription_expiry_payload_decrypts_public_name(monkeypatch):
    sub = Subscription(
        id=UUID("01912345-6789-7000-8000-000000000014"),
        tracker_id=UUID("01912345-6789-7000-8000-000000000015"),
        name="enc:v1:stored-subscription",
        started_on=date(2026, 1, 1),
        expires_on=date(2026, 8, 10),
        period_count=1,
        period_unit="month",
    )
    parent = Tracker(
        id=sub.tracker_id,
        name="enc:v1:public-parent",
        kind="finance",
        input_mode="money",
        is_private=False,
    )
    monkeypatch.setattr(reminder_module.crypto, "decrypt", lambda _: "Netflix")
    payload = build_subscription_expiry_payload(
        sub, parent_tracker=parent, lead_days=3, today=date(2026, 8, 6)
    )

    assert payload["title"] == "Hạn đăng ký: Netflix"
    assert payload["body"] == ("Đăng ký Netflix sắp hết hạn trong 4 ngày\nHết hạn: 10/08/2026")
    assert "enc:v1:" not in payload["body"]
    assert payload["url"] == f"/subscription?highlight={sub.id}"


def test_subscription_expiry_payload_days_left_uses_vn_today():
    """days_left must follow the VN business day passed in, not the server clock.

    Boundary (F13): at 00:00 UTC (07:00 VN) ``date.today()`` in UTC is still
    yesterday, so a naive implementation reports one extra day. The function
    takes ``today`` explicitly; the caller passes ``datetime.now(+07:00).date()``.
    """
    sub = Subscription(
        id=UUID("01912345-6789-7000-8000-000000000006"),
        tracker_id=UUID("01912345-6789-7000-8000-000000000007"),
        name="Gói mẫu",
        started_on=date(2026, 1, 1),
        expires_on=date(2026, 8, 10),
        period_count=1,
        period_unit="month",
        is_private=False,
    )
    parent = Tracker(name="Đăng ký", kind="finance", input_mode="money", is_private=False)
    # VN "today" is 2026-08-06 → exactly 4 days left.
    payload = build_subscription_expiry_payload(
        sub, parent_tracker=parent, lead_days=3, today=date(2026, 8, 6)
    )
    assert "trong 4 ngày" in payload["body"]

    # A UTC-naive date.today() on 2026-08-05 23:00 UTC (2026-08-06 06:00 VN)
    # would report 5 days — the explicit VN date keeps it at 4.
    payload_next = build_subscription_expiry_payload(
        sub, parent_tracker=parent, lead_days=3, today=date(2026, 8, 7)
    )
    assert "trong 3 ngày" in payload_next["body"]
