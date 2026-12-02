"""Validate human edits and allocate reservation IDs under the Zone lock."""

from datetime import datetime
from typing import Annotated
from unicodedata import category

from pydantic import Field, field_validator
from sqlalchemy import BigInteger, cast, func, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.migarden.models import ConfigRecord, ReportRecord
from app.domain.migarden.storage import Rejected, StoredConfig
from app.domain.migarden.wire import (
    BINDING,
    CONTROL_LIMIT,
    MAX_CONTROL_ID,
    ControlId,
    Once,
    OnceBlock,
    OnceWindow,
    Reservation,
    ReservationTime,
    Schedule,
    ScheduleControls,
    WeeklyBlock,
    WeeklyWindow,
    WireModel,
)


class BlockName(WireModel):
    block_id: ControlId | None = None
    label: str

    @field_validator("label")
    @classmethod
    def valid_label(cls, value: str) -> str:
        value = value.strip()
        if not 1 <= len(value) <= 160 or any(
            category(char) in {"Cc", "Cs", "Zl", "Zp"} for char in value
        ):
            raise ValueError("a block name needs 1–160 display characters on one line")
        return value


class OnceEdit(OnceWindow, BlockName):
    pass


class WeeklyEdit(WeeklyWindow, BlockName):
    pass


BlockEdit = Annotated[OnceEdit | WeeklyEdit, Field(discriminator="kind")]


class ReservationEdit(ReservationTime):
    reservation_id: ControlId | None = None


class ScheduleEdit(WireModel):
    blocks: Annotated[list[BlockEdit], Field(max_length=CONTROL_LIMIT)] | None = None
    reservations: Annotated[list[ReservationEdit], Field(max_length=CONTROL_LIMIT)] | None = None
    move_legacy_once: Annotated[bool, Field(strict=True)] = False


def edit_blocks(
    existing: ScheduleControls, prior_labels: dict[int, str], edits: list[BlockEdit] | None
):
    if edits is None:
        return existing.blocks, prior_labels
    existing_ids = {block.block_id for block in existing.blocks}
    ceiling = max(existing_ids, default=0)
    blocks, labels = [], {}
    for edit in edits:
        block_id = edit.block_id
        if block_id is None:
            ceiling += 1
            block_id = ceiling
            if block_id > MAX_CONTROL_ID:
                raise Rejected("block_capacity", 422)
        elif block_id not in existing_ids or block_id in labels:
            raise Rejected("block_changed")
        model = OnceBlock if isinstance(edit, OnceEdit) else WeeklyBlock
        fields = edit.model_dump(exclude={"block_id", "label"})
        if isinstance(edit, WeeklyEdit):
            fields["days_of_week"] = sorted(edit.days_of_week)
        blocks.append(model(block_id=block_id, **fields))
        labels[block_id] = edit.label
    return sorted(blocks, key=lambda block: block.block_id), labels


def stored_binding():
    return ConfigRecord.bundle["binding_ref"].as_string() == BINDING


async def high_water(db: AsyncSession) -> int:
    allocated = await db.scalar(
        select(
            func.max(cast(ConfigRecord.bundle["reservation_high_water"].as_string(), BigInteger))
        ).where(stored_binding())
    )
    reported = await db.scalar(
        select(
            func.max(
                cast(
                    ReportRecord.body["payload"]["reservation"]["reservation_id"].as_string(),
                    BigInteger,
                )
            )
        ).where(ReportRecord.source == "reservation")
    )
    return max(allocated or 0, reported or 0)


def utc_text(at: datetime) -> str:
    return at.isoformat().replace("+00:00", "Z")


async def already_moved(db: AsyncSession, at: datetime) -> bool:
    return bool(
        await db.scalar(
            select(ConfigRecord.id)
            .where(
                stored_binding(),
                or_(
                    ConfigRecord.bundle["converted_once_at"].as_string() == utc_text(at),
                    ConfigRecord.bundle["converted_once_at"].as_string() == at.isoformat(),
                ),
            )
            .limit(1)
        )
    )


async def reported_floor(db: AsyncSession) -> datetime | None:
    at = await db.scalar(
        select(func.max(ReportRecord.body["payload"]["scheduled_at"].as_string())).where(
            ReportRecord.kind == "occurrence_decided",
            ReportRecord.body["binding_ref"].as_string() == BINDING,
        )
    )
    return datetime.fromisoformat(at) if at else None


async def decided_reservations(db: AsyncSession, ids: list[int]) -> set[int]:
    if not ids:
        return set()
    identity = ReportRecord.body["payload"]["reservation"]["reservation_id"].as_string()
    rows = await db.scalars(
        select(identity)
        .where(
            ReportRecord.kind == "occurrence_decided",
            ReportRecord.source == "reservation",
            ReportRecord.body["binding_ref"].as_string() == BINDING,
            identity.in_([str(entry_id) for entry_id in ids]),
        )
        .distinct()
    )
    return {int(value) for value in rows}


async def edit_reservations(
    db: AsyncSession,
    existing: ScheduleControls,
    edits: list[ReservationEdit],
    cutoff: datetime,
    cap: int,
) -> tuple[list[Reservation], int]:
    prior = {entry.reservation_id: entry for entry in existing.reservations}
    minutes = {edit.at for edit in edits}
    if len(minutes) != len(edits):
        raise Rejected("reservation_duplicate", 422)
    if len(edits) > CONTROL_LIMIT:
        raise Rejected("reservation_capacity", 422)
    floor = await reported_floor(db)
    cutoff = max(cutoff, floor) if floor else cutoff
    decided = await decided_reservations(db, list(prior))
    used, result = set(), []
    for edit in edits:
        entry_id = edit.reservation_id
        if entry_id is not None:
            old = prior.get(entry_id)
            if old is None or entry_id in used:
                raise Rejected("reservation_changed")
            used.add(entry_id)
            if (edit.at, edit.duration_seconds) == (old.at, old.duration_seconds):
                result.append(old)
                continue
            if old.at <= cutoff or entry_id in decided:
                raise Rejected("reservation_elapsed", 422)
        if edit.at <= cutoff:
            raise Rejected("reservation_elapsed", 422)
        if entry_id is None:
            cap += 1
            entry_id = cap
            if cap > MAX_CONTROL_ID:
                raise Rejected("reservation_id_exhausted")
        result.append(
            Reservation(reservation_id=entry_id, at=edit.at, duration_seconds=edit.duration_seconds)
        )
    return sorted(result, key=lambda entry: entry.reservation_id), cap


async def apply_edits(
    db: AsyncSession,
    current: StoredConfig,
    schedule: Schedule,
    edit: ScheduleEdit,
    cutoff: datetime,
) -> tuple[Schedule, ScheduleControls, dict[int, str], int, datetime | None]:
    existing = current.schedule_controls or ScheduleControls(blocks=[], reservations=[])
    blocks, labels = edit_blocks(existing, current.block_labels, edit.blocks)
    entries, ceiling, moved = existing.reservations, current.reservation_high_water, None
    edits = edit.reservations
    if edit.move_legacy_once:
        old = current.schedule.recurrence
        if (
            not current.schedule.enabled
            or not isinstance(old, Once)
            or schedule != current.schedule
            or old.at <= cutoff
            or await already_moved(db, old.at)
        ):
            raise Rejected("legacy_once_unavailable")
        edits = (
            edits
            if edits is not None
            else [ReservationEdit.model_validate(entry.model_dump()) for entry in entries]
        )
        edits = [
            *edits,
            ReservationEdit(at=old.at, duration_seconds=current.schedule.duration_seconds),
        ]
        schedule = schedule.model_copy(update={"enabled": False})
        moved = old.at
    elif (
        edits
        and current.schedule.enabled
        and isinstance(current.schedule.recurrence, Once)
        and current.schedule.recurrence.at > cutoff
        and schedule != current.schedule
    ):
        raise Rejected("legacy_once_choose_migration")
    if edits is not None:
        ceiling = max(ceiling, await high_water(db))
        entries, ceiling = await edit_reservations(db, existing, edits, cutoff, ceiling)
        old_times = {entry.reservation_id: entry.at for entry in existing.reservations}
        for entry in entries:
            if entry.at != old_times.get(entry.reservation_id) and entry.at != moved:
                if await already_moved(db, entry.at):
                    raise Rejected("legacy_once_already_moved")
    return schedule, ScheduleControls(blocks=blocks, reservations=entries), labels, ceiling, moved
