"""Shared schedule evidence and projections for the singleton Zone A binding."""

from collections.abc import Iterable
from dataclasses import dataclass, replace
from datetime import datetime, timedelta
from typing import Literal

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.migarden.models import ConfigRecord, ZoneState
from app.domain.migarden.schedule import HANOI, first_at_or_after
from app.domain.migarden.storage import StoredConfig, get_config
from app.domain.migarden.wire import (
    BINDING,
    BLOCK_WINDOW_ACTIVE,
    CLOCK_LEAD,
    HOLDOFF,
    Block,
    BlockRef,
    ExchangeEnvelope,
    OnceBlock,
    Reservation,
    ScheduleObservation,
    Snapshot,
    WeeklyBlock,
    WireModel,
)

WEEK_MINUTES = 7 * 24 * 60
RECEIPT_KEY = "_schedule_receipt"


@dataclass(frozen=True)
class ScheduleReading:
    device_id: str
    credential_hash: str
    binding_ref: str
    boot_id: str
    control_epoch: int
    observed_at: datetime
    received_at: datetime
    applied_ref: str | None
    metadata: ScheduleObservation | None
    advancing: bool

    @classmethod
    def current(
        cls,
        packet: ExchangeEnvelope,
        zone: ZoneState,
        *,
        metadata_matches: bool,
        advancing: bool = True,
    ) -> "ScheduleReading":
        assert zone.token_hash and zone.last_observed_at and zone.snapshot_received_at
        return cls(
            packet.device_id,
            zone.token_hash,
            BINDING,
            packet.boot_id,
            packet.control_epoch,
            zone.last_observed_at,
            zone.snapshot_received_at,
            packet.snapshot.applied_config_ref,
            packet.schedule_controls if metadata_matches else None,
            advancing,
        )

    def matches(self, zone: ZoneState | None) -> bool:
        return bool(
            zone
            and zone.revoked_at is None
            and zone.device_id == self.device_id
            and zone.token_hash == self.credential_hash
            and self.binding_ref == BINDING
            and zone.boot_id == zone.stop_target_boot_id == self.boot_id
            and zone.control_epoch == self.control_epoch
            and zone.last_observed_at == self.observed_at
            and zone.snapshot_received_at == self.received_at
        )

    @property
    def expires_at(self) -> datetime:
        return min(self.observed_at, self.received_at) + HOLDOFF


@dataclass
class ScheduleRuntime:
    """Process-local authoring evidence fenced by the latest durable Zone observation."""

    latest: ScheduleReading | None = None
    build_id: str | None = None
    build_drift: bool = False
    echoed: bool = False

    def committed(self, reading: ScheduleReading, *, offered: bool) -> None:
        previous = self.latest
        if previous and (reading.observed_at, reading.received_at, reading.control_epoch) < (
            previous.observed_at,
            previous.received_at,
            previous.control_epoch,
        ):
            return
        if previous is None or (
            previous.boot_id,
            previous.device_id,
            previous.credential_hash,
        ) != (reading.boot_id, reading.device_id, reading.credential_hash):
            self.build_id = None
            self.build_drift = False
            self.echoed = False
        if not self.echoed or not offered:
            reading = replace(reading, metadata=None)
        self.echoed = offered
        if reading.metadata:
            if self.build_id is not None and reading.metadata.build_id != self.build_id:
                self.build_drift = True
            self.build_id = reading.metadata.build_id
        if not reading.advancing and (
            previous is None or reading != replace(previous, advancing=False)
        ):
            reading = replace(reading, metadata=None)
        self.latest = reading


class Authoring(WireModel):
    blocks: bool = False
    reservations: bool = False
    blocks_released: bool = False
    reservations_released: bool = False
    expires_at: datetime | None = None
    reason: str | None = None


@dataclass(frozen=True)
class ScheduleRollout:
    runtime: ScheduleRuntime
    approved_build: str | None
    blocks_enabled: bool
    reservations_enabled: bool

    def authoring(self, zone: ZoneState | None, now: datetime) -> Authoring:
        released = dict(
            blocks_released=self.blocks_enabled,
            reservations_released=self.blocks_enabled and self.reservations_enabled,
        )
        reading = self.runtime.latest
        if not self.blocks_enabled:
            return Authoring(**released, reason="schedule_rollout_disabled")
        if (
            reading is None
            or not reading.matches(zone)
            or reading.metadata is None
            or reading.expires_at <= now
            or reading.observed_at > now + CLOCK_LEAD
            or zone.report_reconciliation is not None
        ):
            return Authoring(**released, reason="schedule_capability_unavailable")
        if not self.approved_build or (
            reading.metadata.build_id != self.approved_build or self.runtime.build_drift
        ):
            return Authoring(**released, reason="schedule_build_unconfirmed")
        if reading.applied_ref is None or reading.applied_ref != zone.applied_ref:
            return Authoring(**released, reason="config_unconfirmed")
        return Authoring(
            **released,
            blocks=True,
            reservations=self.reservations_enabled,
            expires_at=reading.expires_at,
        )


class BlockLabel(BlockRef):
    label: str | None = None


class Opportunity(WireModel):
    at: datetime
    config_ref: str
    source: Literal["schedule", "reservation"]
    duration_seconds: int
    reservation_id: int | None = None
    reason: str | None = None
    block: BlockLabel | None = None


def week_index(at: datetime) -> int:
    # Work modulo a week in fixed UTC+7 without overflowing at year 9999.
    return (at.weekday() * 1440 + at.hour * 60 + at.minute + HANOI.seconds // 60) % WEEK_MINUTES


def weekly_start_minutes(block: WeeklyBlock) -> Iterable[int]:
    hour, minute = map(int, block.start_local_time.split(":"))
    return ((day - 1) * 1440 + hour * 60 + minute for day in block.days_of_week)


def covers(block: Block, at: datetime) -> bool:
    if isinstance(block, OnceBlock):
        return block.start_at <= at < block.end_at
    index = week_index(at)
    return any(
        (index - start) % WEEK_MINUTES < block.duration_minutes
        for start in weekly_start_minutes(block)
    )


def block_at(bundle: StoredConfig, at: datetime) -> BlockLabel | None:
    if bundle.schedule_controls is None:
        return None
    match = min(
        (block.block_id for block in bundle.schedule_controls.blocks if covers(block, at)),
        default=None,
    )
    if match is None:
        return None
    return BlockLabel(
        config_ref=bundle.config_ref, block_id=match, label=bundle.block_labels.get(match)
    )


async def confirmed_block(
    db: AsyncSession, zone: ZoneState | None, now: datetime, *, applied: StoredConfig | None = None
) -> BlockLabel | None:
    if zone is None or zone.snapshot is None or zone.applied_ref is None:
        return None
    snapshot = Snapshot.model_validate(zone.snapshot)
    if (
        snapshot.applied_config_ref != zone.applied_ref
        or snapshot.time_quality == "unknown"
        or snapshot.observed_at is None
        or not now - HOLDOFF <= snapshot.observed_at <= now + CLOCK_LEAD
    ):
        return None
    bundle = applied if applied is not None else await get_config(db, zone.applied_ref)
    if bundle is None or bundle.schedule_controls is None:
        return None
    # A Controller block report refers to the exact observed instant. A newer
    # boundary can also be forecast while awaiting the next Controller snapshot.
    at = snapshot.observed_at if snapshot.blocked_reason == BLOCK_WINDOW_ACTIVE else now
    return block_at(bundle, at)


async def resolve_blocks(
    db: AsyncSession, links: Iterable[BlockRef], binding: str = BINDING
) -> dict[tuple[str, int], BlockLabel]:
    if binding != BINDING:
        return {}
    pairs = {(link.config_ref, link.block_id) for link in links}
    if not pairs:
        return {}
    rows = await db.scalars(
        select(ConfigRecord).where(ConfigRecord.config_ref.in_({ref for ref, _ in pairs}))
    )
    labels = {
        row.config_ref: row.bundle.get("block_labels", {})
        for row in rows
        if row.bundle.get("binding_ref") == binding
    }
    return {
        (ref, block_id): BlockLabel(
            config_ref=ref, block_id=block_id, label=labels.get(ref, {}).get(str(block_id))
        )
        for ref, block_id in pairs
    }


def upcoming(
    bundle: StoredConfig | None,
    now: datetime,
    limit: int = 6,
    *,
    decided: set[tuple[int, datetime]] | None = None,
) -> list[Opportunity]:
    if bundle is None:
        return []
    schedule = bundle.schedule
    opportunities = []
    if schedule.enabled:
        at = first_at_or_after(schedule, now + timedelta(microseconds=1))
        for _ in range(limit):
            if at is None:
                break
            block = block_at(bundle, at)
            opportunities.append(
                Opportunity(
                    at=at,
                    config_ref=bundle.config_ref,
                    source="schedule",
                    duration_seconds=schedule.duration_seconds,
                    reason=BLOCK_WINDOW_ACTIVE if block else None,
                    block=block,
                )
            )
            at = first_at_or_after(schedule, at + timedelta(minutes=1))
    if bundle.schedule_controls:
        for entry in bundle.schedule_controls.reservations:
            if entry.at <= now or (decided and (entry.reservation_id, entry.at) in decided):
                continue
            opportunities.append(reservation_preview(bundle, entry))
    opportunities.sort(key=lambda item: (item.at, item.source == "reservation"))
    return opportunities[:limit]


def reservation_preview(bundle: StoredConfig, entry: Reservation) -> Opportunity:
    schedule = bundle.schedule
    recurring_first = schedule.enabled and first_at_or_after(schedule, entry.at) == entry.at
    block = block_at(bundle, entry.at)
    return Opportunity(
        at=entry.at,
        config_ref=bundle.config_ref,
        source="reservation",
        duration_seconds=entry.duration_seconds,
        reservation_id=entry.reservation_id,
        reason=BLOCK_WINDOW_ACTIVE if block else "RECURRING_PRIORITY" if recurring_first else None,
        block=block,
    )
