"""SQLModel definitions for the complete initial microSched schema."""

from datetime import date, datetime, time
from decimal import Decimal
from enum import Enum
from typing import ClassVar
from uuid import UUID

from pgvector.sqlalchemy import Vector
from sqlalchemy import (
    BigInteger,
    Boolean,
    CheckConstraint,
    Column,
    Date,
    DateTime,
    ForeignKey,
    ForeignKeyConstraint,
    Index,
    Integer,
    Numeric,
    Text,
    Time,
    UniqueConstraint,
    func,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.dialects.postgresql import UUID as PGUUID
from sqlalchemy.schema import conv
from sqlmodel import Field, SQLModel

SCHEMA = "microsched"


class Gate(str, Enum):
    """How a model participates in a privacy or soft-delete read gate."""

    APPLIES = "applies"
    NONE = "none"
    VIA_PARENT = "via_parent"


SQLModel.metadata.naming_convention = {
    "ix": "ix_%(table_name)s_%(column_0_name)s",
    "uq": "uq_%(table_name)s_%(column_0_name)s",
    "ck": "ck_%(table_name)s_%(constraint_name)s",
    "fk": "fk_%(table_name)s_%(column_0_name)s_%(referred_table_name)s",
    "pk": "pk_%(table_name)s",
}


def uuid_primary_key() -> Field:
    """Build the UUIDv7 primary-key field shared by every table."""
    return Field(
        default=None,
        primary_key=True,
        nullable=False,
        sa_type=PGUUID,
        sa_column_kwargs={"server_default": text("uuidv7()")},
    )


def created_timestamp() -> Field:
    """Build a database-owned creation timestamp field."""
    return Field(
        default=None,
        nullable=False,
        sa_type=DateTime(timezone=True),
        sa_column_kwargs={"server_default": func.now()},
    )


def updated_timestamp() -> Field:
    """Build the timestamp maintained by the shared database trigger."""
    return Field(
        default=None,
        nullable=False,
        sa_type=DateTime(timezone=True),
        sa_column_kwargs={"server_default": func.now()},
    )


def deleted_timestamp() -> Field:
    """Build a nullable soft-delete marker."""
    return Field(
        default=None,
        nullable=True,
        sa_type=DateTime(timezone=True),
    )


class UUIDTimestampModel(SQLModel):
    """Fields required on every persisted entity by B1 and B2."""

    id: UUID | None = uuid_primary_key()
    created_at: datetime | None = created_timestamp()
    updated_at: datetime | None = updated_timestamp()


class Task(UUIDTimestampModel, table=True):
    """A task with structured scheduling fields and optionally encrypted prose."""

    __tablename__ = "task"
    __privacy_gate__: ClassVar[Gate] = Gate.APPLIES
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        CheckConstraint("status IN ('open', 'completed')", name="status_values"),
        CheckConstraint("collection_version >= 1", name="collection_version"),
        CheckConstraint(
            "starts_on IS NULL OR COALESCE(("
            "due_precision = 'date' AND due_at IS NULL AND due_on >= starts_on"
            ") OR (COALESCE(due_precision, 'datetime') = 'datetime' AND due_on IS NULL "
            "AND (due_at AT TIME ZONE 'Asia/Ho_Chi_Minh')::date >= starts_on), false)",
            name="range_shape",
        ),
        CheckConstraint(
            "(terminal_outcome IS NULL AND outcome_at IS NULL) OR ("
            "terminal_outcome IS NOT NULL AND "
            "terminal_outcome IN ('skipped', 'partial', 'unsatisfactory') AND "
            "status = 'completed' AND completed_at IS NULL AND outcome_at IS NOT NULL "
            "AND last_transition_id IS NOT NULL AND terminal_outcome = last_transition_target)",
            name="terminal_outcome_shape",
        ),
        CheckConstraint(
            "(last_transition_id IS NULL AND last_transition_from_version IS NULL "
            "AND last_transition_target IS NULL) OR ("
            "last_transition_id IS NOT NULL AND last_transition_from_version IS NOT NULL "
            "AND last_transition_target IS NOT NULL "
            "AND last_transition_target IN "
            "('open', 'completed', 'skipped', 'partial', 'unsatisfactory') "
            "AND last_transition_from_version >= 1 "
            "AND last_transition_from_version < collection_version)",
            name="transition_receipt_shape",
        ),
        CheckConstraint(
            "priority IS NULL OR priority IN ('p1', 'p2', 'p3')",
            name="priority_values",
        ),
        CheckConstraint(
            "NOT is_private OR ("
            "title LIKE 'enc:v1:%' "
            "AND (body_md IS NULL OR body_md LIKE 'enc:v1:%'))",
            name="private_ciphertext",
        ),
        {"schema": SCHEMA},
    )

    collection_version: int = Field(
        default=1, sa_column=Column(BigInteger, nullable=False, server_default=text("1"))
    )
    title: str = Field(sa_column=Column(Text, nullable=False))
    body_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    status: str = Field(
        default="open",
        sa_column=Column(Text, nullable=False, server_default=text("'open'")),
    )
    priority: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    # 026A expand phase: nullable until the compatibility trigger has protected
    # the full rolling-deploy window and 026B can add NOT NULL + CHECK safely.
    due_precision: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    starts_on: date | None = Field(default=None, sa_column=Column(Date, nullable=True))
    due_on: date | None = Field(default=None, sa_column=Column(Date, nullable=True))
    due_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    completed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    terminal_outcome: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    outcome_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True), nullable=True)
    )
    last_transition_id: UUID | None = Field(
        default=None, sa_column=Column(PGUUID(as_uuid=True), nullable=True)
    )
    last_transition_from_version: int | None = Field(
        default=None, sa_column=Column(BigInteger, nullable=True)
    )
    last_transition_target: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    is_private: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    pinned: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    deleted_at: datetime | None = deleted_timestamp()


class TaskItem(UUIDTimestampModel, table=True):
    """An ordered checklist item belonging to a task."""

    __tablename__ = "task_item"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        Index(
            "ix_task_item_active_position",
            "task_id",
            "position",
            "id",
            postgresql_where=text("deleted_at IS NULL"),
        ),
        CheckConstraint("position >= 0", name="position_nonnegative"),
        {"schema": SCHEMA},
    )

    deleted_at: datetime | None = deleted_timestamp()

    task_id: UUID = Field(
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.task.id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    content: str = Field(sa_column=Column(Text, nullable=False))
    is_completed: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    position: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default=text("0")),
    )


class Note(UUIDTimestampModel, table=True):
    """A note with an intentionally unbounded, unindexed vector placeholder."""

    __tablename__ = "note"
    __privacy_gate__: ClassVar[Gate] = Gate.APPLIES
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        CheckConstraint(
            "priority IS NULL OR priority IN ('p1', 'p2', 'p3')",
            name="priority_values",
        ),
        CheckConstraint(
            "NOT is_private OR ("
            "(title IS NULL OR title LIKE 'enc:v1:%') "
            "AND (body_md IS NULL OR body_md LIKE 'enc:v1:%'))",
            name="private_ciphertext",
        ),
        {"schema": SCHEMA},
    )

    title: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    body_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    embedding: list[float] | None = Field(
        default=None,
        sa_column=Column(Vector(), nullable=True),
    )
    pinned: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    priority: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    is_private: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    deleted_at: datetime | None = deleted_timestamp()


class NoteItem(UUIDTimestampModel, table=True):
    """An ordered checklist item belonging to a note."""

    __tablename__ = "note_item"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __table_args__ = (
        CheckConstraint("position >= 0", name="position_nonnegative"),
        {"schema": SCHEMA},
    )

    note_id: UUID = Field(
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.note.id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    content: str = Field(sa_column=Column(Text, nullable=False))
    is_completed: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    position: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default=text("0")),
    )


class CalendarSource(UUIDTimestampModel, table=True):
    """A uniquely named import or manual calendar source."""

    __tablename__ = "calendar_source"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("kind IN ('ics', 'excel', 'manual')", name="kind_values"),
        {"schema": SCHEMA},
    )

    name: str = Field(sa_column=Column(Text, nullable=False))
    kind: str = Field(sa_column=Column(Text, nullable=False))
    color: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    is_visible: bool = Field(
        default=True,
        sa_column=Column(Boolean, nullable=False, server_default=text("true")),
    )


class CalendarEvent(UUIDTimestampModel, table=True):
    """A timezone-aware event generated by a calendar source."""

    __tablename__ = "calendar_event"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("ends_at > starts_at", name="positive_duration"),
        {"schema": SCHEMA},
    )

    source_id: UUID = Field(
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.calendar_source.id", ondelete="CASCADE"),
            nullable=False,
        )
    )
    title: str = Field(sa_column=Column(Text, nullable=False))
    location: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    starts_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    ends_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    description_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    all_day: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    is_hidden: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )


class DayAnnotation(UUIDTimestampModel, table=True):
    """A date-range marker with no clock time, kept apart from real events.

    ``calendar_event`` carries CHECK ``ends_at > starts_at`` and a timezone-aware
    clock, neither of which fits a plain calendar day ("về quê 20/08-25/08").
    The privacy gate applies from the first migration (0006) exactly like
    ``note``: a locked session must not see rows with ``is_private`` true.
    """

    __tablename__ = "day_annotation"
    __privacy_gate__: ClassVar[Gate] = Gate.APPLIES
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("ends_on >= starts_on", name=conv("day_range")),
        {"schema": SCHEMA},
    )

    starts_on: date = Field(sa_column=Column(Date, nullable=False))
    ends_on: date = Field(sa_column=Column(Date, nullable=False))
    label: str = Field(sa_column=Column(Text, nullable=False))
    note_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    color: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    is_private: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )


class TrackerGroup(UUIDTimestampModel, table=True):
    """The optional single grouping layer for trackers."""

    __tablename__ = "tracker_group"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("kind IN ('health', 'finance', 'general')", name="kind_values"),
        CheckConstraint("position >= 0", name="position_nonnegative"),
        UniqueConstraint("id", "kind", name="uq_tracker_group_id_kind"),
        {"schema": SCHEMA},
    )

    name: str = Field(sa_column=Column(Text, nullable=False))
    kind: str = Field(sa_column=Column(Text, nullable=False))
    color: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    position: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default=text("0")),
    )


class Tracker(UUIDTimestampModel, table=True):
    """A health, finance, or general stream whose name is always ciphertext."""

    __tablename__ = "tracker"
    __privacy_gate__: ClassVar[Gate] = Gate.APPLIES
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        CheckConstraint("name LIKE 'enc:v1:%'", name="name_ciphertext"),
        CheckConstraint("kind IN ('health', 'finance', 'general')", name="kind_values"),
        CheckConstraint("direction IN ('in', 'out')", name="direction_values"),
        CheckConstraint(
            "input_mode IN ('event', 'money', 'quantity')",
            name="input_mode_values",
        ),
        CheckConstraint(
            "(input_mode = 'quantity' AND unit IS NOT NULL) OR "
            "(input_mode <> 'quantity' AND unit IS NULL)",
            name="unit_matches_input_mode",
        ),
        CheckConstraint(
            "reminder_mode IS NULL OR reminder_mode IN ('fixed', 'after_entry')",
            name="reminder_mode_values",
        ),
        CheckConstraint(
            "reminder_interval_days IS NULL OR reminder_interval_days > 0",
            name="reminder_interval_days_positive",
        ),
        CheckConstraint(
            "reminder_action IS NULL OR reminder_action IN ('confirm_event', 'open_tracker')",
            name="reminder_action_values",
        ),
        CheckConstraint(
            "reminder_action IS NULL OR reminder_action = 'open_tracker' OR "
            "(reminder_action = 'confirm_event' AND input_mode = 'event')",
            name="reminder_action_input_mode",
        ),
        CheckConstraint(
            "reminder_time IS NULL OR "
            "(EXTRACT(MICROSECONDS FROM reminder_time)::bigint % 1000000) = 0",
            name="reminder_time_whole_second",
        ),
        ForeignKeyConstraint(
            ["group_id", "kind"],
            [f"{SCHEMA}.tracker_group.id", f"{SCHEMA}.tracker_group.kind"],
            name="fk_tracker_group_kind",
            ondelete="SET NULL (group_id)",
        ),
        {"schema": SCHEMA},
    )

    name: str = Field(sa_column=Column(Text, nullable=False))
    kind: str = Field(sa_column=Column(Text, nullable=False))
    direction: str = Field(
        default="out",
        sa_column=Column(Text, nullable=False, server_default=text("'out'")),
    )
    input_mode: str = Field(
        default="event",
        sa_column=Column(Text, nullable=False, server_default=text("'event'")),
    )
    group_id: UUID | None = Field(
        default=None,
        sa_column=Column(PGUUID(as_uuid=True), nullable=True),
    )
    unit: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    color: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    reminder_time: time | None = Field(default=None, sa_column=Column(Time, nullable=True))
    reminder_text: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    reminder_mode: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    reminder_interval_days: int | None = Field(
        default=None,
        sa_column=Column(Integer, nullable=True),
    )
    reminder_action: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    is_private: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    deleted_at: datetime | None = deleted_timestamp()


class Subscription(UUIDTimestampModel, table=True):
    """A time-bounded recurring or prepaid agreement."""

    __tablename__ = "subscription"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        CheckConstraint("name LIKE 'enc:v1:%'", name="name_ciphertext"),
        CheckConstraint("amount LIKE 'enc:v1:%'", name="amount_ciphertext"),
        CheckConstraint(
            "list_amount IS NULL OR list_amount LIKE 'enc:v1:%'",
            name="list_amount_ciphertext",
        ),
        CheckConstraint("period_count > 0", name="period_count_positive"),
        CheckConstraint(
            "period_unit IN ('day', 'week', 'month', 'year')",
            name="period_unit_values",
        ),
        CheckConstraint("expires_on >= started_on", name="date_order"),
        {"schema": SCHEMA},
    )

    name: str = Field(sa_column=Column(Text, nullable=False))
    tracker_id: UUID = Field(
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.tracker.id", ondelete="RESTRICT"),
            nullable=False,
        )
    )
    amount: str = Field(sa_column=Column(Text, nullable=False))
    list_amount: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    period_count: int = Field(
        default=1,
        sa_column=Column(Integer, nullable=False, server_default=text("1")),
    )
    period_unit: str = Field(
        default="month",
        sa_column=Column(Text, nullable=False, server_default=text("'month'")),
    )
    started_on: date = Field(sa_column=Column(Date, nullable=False))
    expires_on: date = Field(sa_column=Column(Date, nullable=False))
    auto_renew: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    canceled_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    note_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    deleted_at: datetime | None = deleted_timestamp()


class Entry(UUIDTimestampModel, table=True):
    """A timestamped tracker event with optional quantity or encrypted money."""

    __tablename__ = "entry"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.APPLIES
    __table_args__ = (
        CheckConstraint(
            "funding_entry_id IS NULL OR funding_entry_id <> id", name="funding_not_self"
        ),
        CheckConstraint("quantity IS NULL OR quantity > 0", name="quantity_positive"),
        CheckConstraint(
            "amount IS NULL OR amount LIKE 'enc:v1:%'",
            name="amount_ciphertext",
        ),
        CheckConstraint(
            "list_amount IS NULL OR list_amount LIKE 'enc:v1:%'",
            name="list_amount_ciphertext",
        ),
        CheckConstraint(
            "note_md IS NULL OR note_md LIKE 'enc:v1:%'",
            name="note_ciphertext",
        ),
        {"schema": SCHEMA},
    )

    tracker_id: UUID = Field(
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.tracker.id", ondelete="RESTRICT"),
            nullable=False,
        )
    )
    subscription_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.subscription.id", ondelete="SET NULL"),
            nullable=True,
        ),
    )
    funding_entry_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID(as_uuid=True),
            ForeignKey(f"{SCHEMA}.entry.id", ondelete="RESTRICT"),
            nullable=True,
            index=True,
        ),
    )
    quantity: Decimal | None = Field(
        default=None,
        sa_column=Column(Numeric(10, 2), nullable=True),
    )
    amount: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    list_amount: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    occurred_at: datetime | None = Field(
        default=None,
        sa_column=Column(
            DateTime(timezone=True),
            nullable=False,
            server_default=func.now(),
        ),
    )
    note_md: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    deleted_at: datetime | None = deleted_timestamp()


class AppSetting(UUIDTimestampModel, table=True):
    """A JSON setting addressed by a stable unique key."""

    __tablename__ = "app_setting"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint("key", name="uq_app_setting_key"),
        {"schema": SCHEMA},
    )

    key: str = Field(sa_column=Column(Text, nullable=False))
    value: dict = Field(sa_column=Column(JSONB, nullable=False))


class Message(UUIDTimestampModel, table=True):
    """Encrypted tier-one conversation content."""

    __tablename__ = "message"
    __privacy_gate__: ClassVar[Gate] = Gate.APPLIES
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("role IN ('user', 'assistant')", name="role_values"),
        CheckConstraint("content LIKE 'enc:v1:%'", name="content_ciphertext"),
        {"schema": SCHEMA},
    )

    role: str = Field(sa_column=Column(Text, nullable=False))
    content: str = Field(sa_column=Column(Text, nullable=False))
    is_private: bool = Field(
        default=False,
        sa_column=Column(Boolean, nullable=False, server_default=text("false")),
    )
    trace_id: UUID = Field(sa_column=Column(PGUUID(as_uuid=True), nullable=False))


class AuditLog(UUIDTimestampModel, table=True):
    """Compact tier-two trace and tool metadata; raw replay remains off-database."""

    __tablename__ = "audit_log"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint(
            "(entity_type IS NULL) = (entity_id IS NULL)",
            name="entity_reference_complete",
        ),
        {"schema": SCHEMA},
    )

    trace_id: UUID = Field(sa_column=Column(PGUUID(as_uuid=True), nullable=False))
    turn_id: UUID = Field(sa_column=Column(PGUUID(as_uuid=True), nullable=False))
    action: str = Field(sa_column=Column(Text, nullable=False))
    tool: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    entity_type: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    entity_id: UUID | None = Field(
        default=None,
        sa_column=Column(PGUUID(as_uuid=True), nullable=True),
    )
    payload: dict = Field(
        default_factory=dict,
        sa_column=Column(
            JSONB,
            nullable=False,
            server_default=text("'{}'::jsonb"),
        ),
    )


class PushSubscription(UUIDTimestampModel, table=True):
    """A device registration for Web Push notifications."""

    __tablename__ = "push_subscription"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint("endpoint", name="uq_push_subscription_endpoint"),
        {"schema": SCHEMA},
    )

    endpoint: str = Field(sa_column=Column(Text, nullable=False))
    p256dh: str = Field(sa_column=Column(Text, nullable=False))
    auth: str = Field(sa_column=Column(Text, nullable=False))
    user_agent: str | None = Field(default=None, sa_column=Column(Text, nullable=True))
    last_seen_at: datetime | None = Field(
        default=None,
        sa_column=Column(
            DateTime(timezone=True),
            nullable=False,
            server_default=func.now(),
        ),
    )


class ReminderDispatch(UUIDTimestampModel, table=True):
    """Execution and confirmation log for reminder occurrences."""

    __tablename__ = "reminder_dispatch"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint(
            "subject_type",
            "subject_id",
            "dispatched_on",
            name="uq_reminder_dispatch_subject_date",
        ),
        UniqueConstraint(
            "confirmed_entry_id",
            name="uq_reminder_dispatch_confirmed_entry_id",
        ),
        ForeignKeyConstraint(
            ["confirmed_entry_id"],
            [f"{SCHEMA}.entry.id"],
            name="fk_reminder_dispatch_confirmed_entry_id",
        ),
        CheckConstraint(
            "subject_type IN ('tracker', 'subscription')",
            name="subject_type",
        ),
        CheckConstraint(
            "status IN ('pending', 'sent', 'no_device', 'cancelled', 'exhausted')",
            name="status",
        ),
        CheckConstraint(
            "attempt_count >= 0",
            name="attempt_count",
        ),
        {"schema": SCHEMA},
    )

    subject_type: str = Field(sa_column=Column(Text, nullable=False))
    subject_id: UUID = Field(sa_column=Column(PGUUID, nullable=False))
    dispatched_on: date = Field(sa_column=Column(Date, nullable=False))
    status: str = Field(
        default="pending",
        sa_column=Column(Text, nullable=False, server_default=text("'pending'")),
    )
    attempt_count: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default=text("0")),
    )
    last_attempt_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )
    confirmed_entry_id: UUID | None = Field(
        default=None,
        sa_column=Column(PGUUID, nullable=True),
    )
    confirmed_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class OneShotReminder(UUIDTimestampModel, table=True):
    """A durable occurrence; prose and visibility always come from its live parent."""

    __tablename__ = "one_shot_reminder"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __table_args__ = (
        CheckConstraint(
            "num_nonnulls(task_id, event_id, tracker_id, annotation_id) = 1", name="one_source"
        ),
        CheckConstraint("mode IN ('absolute', 'relative')", name="mode"),
        CheckConstraint(
            "(mode = 'absolute' AND offset_minutes IS NULL AND anchor_time IS NULL) OR "
            "(mode = 'relative' AND offset_minutes IS NOT NULL "
            "AND offset_minutes BETWEEN -525600 AND 525600 "
            "AND tracker_id IS NULL)",
            name="schedule_config",
        ),
        CheckConstraint(
            "status IN ('pending', 'sending', 'sent', 'missed', 'needs_reschedule', "
            "'no_device', 'failed', 'cancelled')",
            name="status",
        ),
        CheckConstraint("revision >= 1", name="revision"),
        CheckConstraint("attempt_count BETWEEN 0 AND 4", name="attempt_count"),
        {"schema": SCHEMA},
    )

    task_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID, ForeignKey(f"{SCHEMA}.task.id", ondelete="CASCADE"), nullable=True
        ),
    )
    event_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID, ForeignKey(f"{SCHEMA}.calendar_event.id", ondelete="CASCADE"), nullable=True
        ),
    )
    tracker_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID, ForeignKey(f"{SCHEMA}.tracker.id", ondelete="CASCADE"), nullable=True
        ),
    )
    annotation_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID, ForeignKey(f"{SCHEMA}.day_annotation.id", ondelete="CASCADE"), nullable=True
        ),
    )
    mode: str = Field(sa_column=Column(Text, nullable=False))
    offset_minutes: int | None = Field(default=None, sa_column=Column(Integer))
    anchor_time: time | None = Field(default=None, sa_column=Column(Time))
    due_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    status: str = Field(
        default="pending", sa_column=Column(Text, nullable=False, server_default=text("'pending'"))
    )
    revision: int = Field(
        default=1, sa_column=Column(Integer, nullable=False, server_default=text("1"))
    )
    attempt_count: int = Field(
        default=0, sa_column=Column(Integer, nullable=False, server_default=text("0"))
    )
    next_attempt_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True))
    )
    last_attempt_at: datetime | None = Field(
        default=None, sa_column=Column(DateTime(timezone=True))
    )
    sent_at: datetime | None = Field(default=None, sa_column=Column(DateTime(timezone=True)))


for _source_column in ("task_id", "event_id", "tracker_id", "annotation_id"):
    Index(
        f"uq_one_shot_reminder_active_{_source_column}",
        OneShotReminder.__table__.c[_source_column],
        unique=True,
        postgresql_where=text("status IN ('pending', 'sending', 'needs_reschedule')"),
    )
Index(
    "ix_one_shot_reminder_due_at",
    OneShotReminder.__table__.c.due_at,
    postgresql_where=text("status IN ('pending', 'sending')"),
)


class TrackerReminderBatch(UUIDTimestampModel, table=True):
    """One immutable tracker-reminder membership generation for a civil instant."""

    __tablename__ = "tracker_reminder_batch"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint(
            "occurrence_on",
            "reminder_time",
            "generation",
            name="uq_tracker_reminder_batch_occurrence_time_generation",
        ),
        CheckConstraint("generation >= 1", name="generation"),
        CheckConstraint(
            "status IN ('pending', 'sent', 'no_device', 'cancelled', 'exhausted')",
            name="status",
        ),
        CheckConstraint("attempt_count >= 0 AND attempt_count <= 4", name="attempt_count"),
        CheckConstraint(
            "(EXTRACT(MICROSECONDS FROM reminder_time)::bigint % 1000000) = 0",
            name="time_whole_second",
        ),
        {"schema": SCHEMA},
    )

    occurrence_on: date = Field(sa_column=Column(Date, nullable=False))
    reminder_time: time = Field(sa_column=Column(Time, nullable=False))
    generation: int = Field(
        default=1,
        sa_column=Column(Integer, nullable=False, server_default=text("1")),
    )
    status: str = Field(
        default="pending",
        sa_column=Column(Text, nullable=False, server_default=text("'pending'")),
    )
    attempt_count: int = Field(
        default=0,
        sa_column=Column(Integer, nullable=False, server_default=text("0")),
    )
    last_attempt_at: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


class TrackerReminderBatchItem(UUIDTimestampModel, table=True):
    """Non-sensitive configuration snapshot for one immutable batch member."""

    __tablename__ = "tracker_reminder_batch_item"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint(
            "batch_id",
            "dispatch_id",
            name="uq_tracker_reminder_batch_item_batch_dispatch",
        ),
        UniqueConstraint(
            "dispatch_id",
            name="uq_tracker_reminder_batch_item_dispatch_id",
        ),
        ForeignKeyConstraint(
            ["batch_id"],
            [f"{SCHEMA}.tracker_reminder_batch.id"],
            name="fk_tracker_reminder_batch_item_batch_id",
            ondelete="CASCADE",
        ),
        ForeignKeyConstraint(
            ["dispatch_id"],
            [f"{SCHEMA}.reminder_dispatch.id"],
            name="fk_tracker_reminder_batch_item_dispatch_id",
            ondelete="RESTRICT",
        ),
        CheckConstraint("reminder_mode IN ('fixed', 'after_entry')", name="reminder_mode"),
        CheckConstraint("reminder_interval_days >= 1", name="reminder_interval_days"),
        CheckConstraint(
            "reminder_action IN ('confirm_event', 'open_tracker')",
            name="reminder_action",
        ),
        CheckConstraint("input_mode IN ('event', 'money', 'quantity')", name="input_mode"),
        CheckConstraint(
            "state IN ('pending', 'sent', 'no_device', 'cancelled', 'exhausted')",
            name="state",
        ),
        {"schema": SCHEMA},
    )

    batch_id: UUID = Field(sa_column=Column(PGUUID(as_uuid=True), nullable=False))
    dispatch_id: UUID = Field(sa_column=Column(PGUUID(as_uuid=True), nullable=False))
    reminder_mode: str = Field(sa_column=Column(Text, nullable=False))
    reminder_interval_days: int = Field(sa_column=Column(Integer, nullable=False))
    reminder_action: str = Field(sa_column=Column(Text, nullable=False))
    input_mode: str = Field(sa_column=Column(Text, nullable=False))
    state: str = Field(
        default="pending",
        sa_column=Column(Text, nullable=False, server_default=text("'pending'")),
    )


class AuthSession(UUIDTimestampModel, table=True):
    """A server-side login session identified by an opaque-token hash."""

    __tablename__ = "session"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        UniqueConstraint("token_hash", name="uq_session_token_hash"),
        {"schema": SCHEMA},
    )

    token_hash: str = Field(sa_column=Column(Text, nullable=False))
    user_email: str = Field(sa_column=Column(Text, nullable=False))
    last_seen_at: datetime | None = Field(
        default=None,
        sa_column=Column(
            DateTime(timezone=True),
            nullable=False,
            server_default=func.now(),
        ),
    )
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    private_until: datetime | None = Field(
        default=None,
        sa_column=Column(DateTime(timezone=True), nullable=True),
    )


Index("ix_task_due_at", Task.__table__.c.due_at)
Index("ix_task_due_on", Task.__table__.c.due_on)
Index("ix_task_item_task_id", TaskItem.__table__.c.task_id)
Index("ix_note_item_note_id", NoteItem.__table__.c.note_id)
Index(
    "uq_calendar_source_name_lower",
    func.lower(CalendarSource.__table__.c.name),
    unique=True,
)
Index("ix_calendar_event_source_id", CalendarEvent.__table__.c.source_id)
Index("ix_calendar_event_starts_at", CalendarEvent.__table__.c.starts_at)
Index("ix_day_annotation_starts_on", DayAnnotation.__table__.c.starts_on)
Index("ix_day_annotation_ends_on", DayAnnotation.__table__.c.ends_on)
Index(
    "uq_tracker_group_name_lower",
    func.lower(TrackerGroup.__table__.c.name),
    unique=True,
)
Index("ix_tracker_group_id", Tracker.__table__.c.group_id)
Index("ix_subscription_tracker_id", Subscription.__table__.c.tracker_id)
Index("ix_subscription_expires_on", Subscription.__table__.c.expires_on)
Index(
    "ix_entry_tracker_occurred_at",
    Entry.__table__.c.tracker_id,
    Entry.__table__.c.occurred_at.desc(),
)
Index("ix_entry_occurred_at", Entry.__table__.c.occurred_at)
Index("ix_entry_subscription_id", Entry.__table__.c.subscription_id)
Index("ix_message_trace_id", Message.__table__.c.trace_id)
Index("ix_audit_log_trace_id", AuditLog.__table__.c.trace_id)
Index("ix_audit_log_turn_id", AuditLog.__table__.c.turn_id)

Index(
    "ix_reminder_dispatch_subject",
    ReminderDispatch.__table__.c.subject_type,
    ReminderDispatch.__table__.c.subject_id,
)
Index("ix_reminder_dispatch_status", ReminderDispatch.__table__.c.status)
Index("ix_tracker_reminder_batch_status", TrackerReminderBatch.__table__.c.status)


class ReminderOccurrenceHandled(UUIDTimestampModel, table=True):
    """Per-owner occurrence acknowledgement; never source completion or device delivery."""

    __tablename__ = "reminder_occurrence_handled"
    __privacy_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __delete_gate__: ClassVar[Gate] = Gate.VIA_PARENT
    __table_args__ = (
        CheckConstraint(
            "num_nonnulls(one_shot_id, dispatch_id, mimi_intent_id) = 1", name="one_receipt"
        ),
        UniqueConstraint("owner_id", "one_shot_id", name="uq_history_handled_one_shot"),
        UniqueConstraint("owner_id", "dispatch_id", name="uq_history_handled_dispatch"),
        UniqueConstraint("owner_id", "mimi_intent_id", name="uq_history_handled_mimi"),
        {"schema": SCHEMA},
    )
    owner_id: UUID = Field(sa_column=Column(PGUUID, nullable=False, index=True))
    one_shot_id: UUID | None = Field(
        default=None,
        sa_column=Column(PGUUID, ForeignKey(f"{SCHEMA}.one_shot_reminder.id", ondelete="CASCADE")),
    )
    dispatch_id: UUID | None = Field(
        default=None,
        sa_column=Column(PGUUID, ForeignKey(f"{SCHEMA}.reminder_dispatch.id", ondelete="CASCADE")),
    )
    mimi_intent_id: UUID | None = Field(
        default=None,
        sa_column=Column(
            PGUUID, ForeignKey(f"{SCHEMA}.mimi_notification_intent.id", ondelete="CASCADE")
        ),
    )
    handled_at: datetime = Field(
        sa_column=Column(DateTime(timezone=True), nullable=False, server_default=func.now())
    )


class ReminderHandledBatch(UUIDTimestampModel, table=True):
    """Frozen owner-scoped typed targets and replay result, without source prose."""

    __tablename__ = "reminder_handled_batch"
    __privacy_gate__: ClassVar[Gate] = Gate.NONE  # Owner authorization, no public inventory API.
    __delete_gate__: ClassVar[Gate] = Gate.NONE
    __table_args__ = (
        CheckConstraint("schema_version = 1", name="version"),
        CheckConstraint(
            "jsonb_typeof(target_refs) = 'array' "
            "AND jsonb_array_length(target_refs) = selected_count",
            name="target_count",
        ),
        CheckConstraint("selected_count >= 0 AND expires_at > cutoff", name="scope"),
        CheckConstraint("jsonb_typeof(normalized_filter) = 'object'", name="filter_object"),
        CheckConstraint("fingerprint ~ '^[0-9a-f]{64}$'", name="fingerprint"),
        CheckConstraint("(committed_at IS NULL) = (result IS NULL)", name="result_state"),
        {"schema": SCHEMA},
    )
    owner_id: UUID = Field(sa_column=Column(PGUUID, nullable=False, index=True))
    schema_version: int = Field(
        default=1, sa_column=Column(Integer, nullable=False, server_default=text("1"))
    )
    normalized_filter: dict = Field(sa_column=Column(JSONB, nullable=False))
    fingerprint: str = Field(sa_column=Column(Text, nullable=False))
    target_refs: list = Field(sa_column=Column(JSONB, nullable=False))
    selected_count: int = Field(sa_column=Column(Integer, nullable=False))
    cutoff: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    expires_at: datetime = Field(sa_column=Column(DateTime(timezone=True), nullable=False))
    committed_at: datetime | None = Field(default=None, sa_column=Column(DateTime(timezone=True)))
    result: dict | None = Field(default=None, sa_column=Column(JSONB))
