"""Serialize receipt, snapshot fencing and response decisions under the Zone lock."""

from datetime import datetime

from pydantic import ValidationError
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.migarden.commands import (
    STOP_PENDING,
    WAITING,
    context_matches,
    expire_or_cancel,
    latest,
    mark_granted,
    start_block_reason,
    start_message,
    stop_message,
    waiting_start,
)
from app.domain.migarden.health import HealthSample
from app.domain.migarden.models import BootRecord, ReportRecord, ZoneState
from app.domain.migarden.reconciliation import reconcile
from app.domain.migarden.reports import ingest_reports, observe_active
from app.domain.migarden.schedule_controls import (
    RECEIPT_KEY,
    ScheduleReading,
    block_at,
    confirmed_block,
)
from app.domain.migarden.storage import StoredConfig, config_record, get_config
from app.domain.migarden.wire import (
    BINDING,
    BLOCK_WINDOW_ACTIVE,
    CLOCK_LEAD,
    HOLDOFF,
    SCHEDULE_EXTENSION,
    ExchangeEnvelope,
    ExchangeOut,
    Snapshot,
)


async def boot_seen(db: AsyncSession, boot_id: str) -> str | None:
    return await db.scalar(select(BootRecord.boot_id).where(BootRecord.boot_id == boot_id))


def trusted_observation(snapshot: Snapshot, now: datetime) -> bool:
    return (
        snapshot.time_quality != "unknown"
        and snapshot.observed_at is not None
        and now - HOLDOFF <= snapshot.observed_at <= now + CLOCK_LEAD
    )


async def observe_stop_target(
    db: AsyncSession, zone: ZoneState, packet: ExchangeEnvelope, now: datetime
) -> None:
    # Only STOP uses this target. Unknown clock cannot establish current OPEN boot.
    # Known retired boots cannot replace it; one pending unseen boot is bounded.
    if packet.boot_id == zone.boot_id:
        if zone.control_epoch is not None and packet.control_epoch < zone.control_epoch:
            return
        if zone.stop_target_boot_id is None or zone.stop_target_boot_id == packet.boot_id:
            zone.stop_target_boot_id = packet.boot_id
            zone.stop_target_epoch = packet.control_epoch
        return
    if await boot_seen(db, packet.boot_id):
        return
    if trusted_observation(packet.snapshot, now):
        observed = packet.snapshot.observed_at
        if zone.last_observed_at is not None and observed <= zone.last_observed_at:
            return
    if zone.stop_target_boot_id not in (None, zone.boot_id, packet.boot_id):
        return  # Competing unknown boots need provenance; do not pick last arrival.
    zone.stop_target_boot_id = packet.boot_id
    zone.stop_target_epoch = packet.control_epoch
    zone.preview = None


async def observe_snapshot(
    db: AsyncSession, zone: ZoneState, packet: ExchangeEnvelope, now: datetime
) -> bool:
    snapshot = packet.snapshot
    payload = snapshot.model_dump(mode="json")
    observed = snapshot.observed_at
    usable = trusted_observation(snapshot, now)
    if not usable:
        observed = None

    if packet.boot_id != zone.boot_id:
        if await boot_seen(db, packet.boot_id):
            return False
        if zone.boot_id is not None and (
            observed is None
            or (zone.last_observed_at is not None and observed <= zone.last_observed_at)
        ):
            return False
        db.add(BootRecord(boot_id=packet.boot_id, first_seen_at=now))
        zone.boot_id = packet.boot_id
        zone.control_epoch = packet.control_epoch
        zone.stop_target_boot_id = packet.boot_id
        zone.stop_target_epoch = packet.control_epoch
        zone.last_observed_at = None
        zone.preview = None
    elif zone.control_epoch is not None and packet.control_epoch < zone.control_epoch:
        return False

    zone.last_seen_at = now
    higher_epoch = zone.control_epoch is not None and packet.control_epoch > zone.control_epoch
    if higher_epoch:
        zone.control_epoch = packet.control_epoch
        if zone.stop_target_boot_id in (None, packet.boot_id):
            zone.stop_target_boot_id = packet.boot_id
            zone.stop_target_epoch = packet.control_epoch
        zone.preview = None
    if observed is not None and zone.last_observed_at is not None:
        if observed < zone.last_observed_at and not higher_epoch:
            return False
        if observed == zone.last_observed_at and not higher_epoch:
            return zone.snapshot == payload
    if observed is not None:
        zone.last_observed_at = max(observed, zone.last_observed_at or observed)
    if observed is None and payload == zone.snapshot and not higher_epoch:
        return True
    zone.snapshot = payload
    zone.snapshot_received_at = now
    return True


async def confirm_applied(
    db: AsyncSession, zone: ZoneState, packet: ExchangeEnvelope, now: datetime
) -> None:
    snapshot = packet.snapshot
    ref = snapshot.applied_config_ref
    if not ref or ref == zone.applied_ref or not trusted_observation(snapshot, now):
        return
    candidate = await config_record(db, ref)
    if candidate is None:
        return
    previous = await config_record(db, zone.applied_ref)
    if previous is not None and (candidate.saved_at, candidate.id) < (
        previous.saved_at,
        previous.id,
    ):
        return
    # An unordered snapshot never establishes applied. Current ordered snapshot
    # corroborates the exact immutable config even if its durable report was delayed.
    proof = select(ReportRecord.event_id).where(
        ReportRecord.kind == "config_applied",
        ReportRecord.config_ref == ref,
        ReportRecord.body["binding_ref"].as_string() == BINDING,
    )
    if candidate.bundle.get("schedule_controls") is not None:
        if packet.schedule_controls is None or not packet.schedule_controls.applied:
            return
        receipt = ReportRecord.body[RECEIPT_KEY]
        proof = proof.where(
            ReportRecord.body["payload"]["schedule_controls"].as_string() == SCHEDULE_EXTENSION,
            receipt["device_id"].as_string() == packet.device_id,
            receipt["binding_ref"].as_string() == BINDING,
            receipt["received_build_id"].as_string().is_not(None),
            receipt["received_boot_id"].as_string().is_not(None),
        )
    if await db.scalar(proof.limit(1)) is not None:
        zone.applied_ref, zone.applied_confirmed_at = ref, now


def schedule_context_matches(packet: ExchangeEnvelope, installed: StoredConfig | None) -> bool:
    metadata = packet.schedule_controls
    if metadata is None:
        return True
    if installed is None and packet.snapshot.applied_config_ref is not None:
        return False
    has_extension = installed is not None and installed.schedule_controls is not None
    if metadata.applied != has_extension:
        return False
    if packet.health is not None:
        try:
            health = HealthSample.model_validate(packet.health)
        except ValidationError:
            pass  # Invalid optional quiet telemetry cannot authorize or deny this exchange.
        else:
            if health.boot_id == packet.boot_id and health.build_id != metadata.build_id:
                return False
    if has_extension and packet.snapshot.observed_at is not None:
        if metadata.active_reservation and not any(
            entry.reservation_id == metadata.active_reservation.reservation_id
            and entry.at == metadata.active_reservation.scheduled_at
            for entry in installed.schedule_controls.reservations
        ):
            return False
        expected = block_at(installed, packet.snapshot.observed_at)
        return (expected.block_id if expected else None) == (
            metadata.active_block.block_id if metadata.active_block else None
        )
    return True


async def exchange(
    db: AsyncSession,
    zone: ZoneState,
    packet: ExchangeEnvelope,
    now: datetime,
    *,
    schedule_offered: bool,
) -> tuple[ExchangeOut, ScheduleReading | None]:
    await observe_stop_target(db, zone, packet, now)
    await db.flush()  # Flush outer target changes outside report savepoints.
    acked, accepted, failed = await ingest_reports(db, packet, now)
    reconciled = reconcile(zone.report_reconciliation, accepted=accepted, failed=failed)
    if zone.report_reconciliation != reconciled:
        zone.report_reconciliation = reconciled

    stops = []
    stopping = await latest(db, "stop")
    if stopping and stopping.status in STOP_PENDING and stopping.boot_id == packet.boot_id:
        stops.append(stop_message(stopping))

    pending = await waiting_start(db)
    if reconciled is not None:
        zone.preview = None
        if pending is not None:
            expire_or_cancel(pending, now, cancel="reports_need_reconciliation")

    if failed:
        # A poisoned exchange may deliver STOP and ACK committed evidence. It
        # cannot certify a snapshot, change desired delivery, or offer OPEN.
        return ExchangeOut(
            server_time=now, stops=stops, acked_event_ids=acked, retry_after_seconds=30
        ), None

    previous_observed = zone.last_observed_at
    current_observation = await observe_snapshot(db, zone, packet, now)
    known_snapshot = (
        await get_config(db, packet.snapshot.applied_config_ref)
        if packet.schedule_controls is not None
        or (zone.desired_ref is not None and zone.desired_ref != packet.snapshot.applied_config_ref)
        else None
    )
    matching = schedule_context_matches(packet, known_snapshot)
    reading = None
    if current_observation:
        if matching:
            await confirm_applied(db, zone, packet, now)
        await observe_active(db, zone, packet.snapshot, packet.boot_id)
        if trusted_observation(packet.snapshot, now):
            advancing = previous_observed is None or packet.snapshot.observed_at > previous_observed
            reading = ScheduleReading.current(
                packet, zone, metadata_matches=matching, advancing=advancing
            )
    current_boot = zone.boot_id == packet.boot_id
    desired = None
    if (
        zone.desired_ref is not None
        and zone.desired_ref != packet.snapshot.applied_config_ref
        and (current_boot or await boot_seen(db, packet.boot_id) is None)
    ):
        desired = await get_config(db, zone.desired_ref)
        # Hold the whole revision when the wire is legacy, or when the device
        # might be enforcing a revision the app does not have. Never strip lists.
        installed_extension = known_snapshot and known_snapshot.schedule_controls is not None
        declares_extension = packet.schedule_controls and packet.schedule_controls.applied
        if desired and (
            (desired.schedule_controls is not None and not schedule_offered)
            or ((installed_extension or declares_extension) and desired.schedule_controls is None)
            or (declares_extension and not matching)
            or (
                packet.snapshot.applied_config_ref is not None
                and known_snapshot is None
                and (desired.schedule_controls is not None or declares_extension)
            )
        ):
            desired = None
        if desired and installed_extension:
            installed_row = await config_record(db, known_snapshot.config_ref)
            desired_row = await config_record(db, desired.config_ref)
            if (desired_row.saved_at, desired_row.id) < (installed_row.saved_at, installed_row.id):
                desired = None

    candidates, grants = [], []
    if pending is not None and reconciled is None:
        expire_or_cancel(pending, now)
        if pending.status in WAITING and (not context_matches(pending, zone) or stops):
            expire_or_cancel(
                pending, now, cancel="context_changed" if not stops else "canceled_by_stop"
            )
        if pending.status in WAITING and current_observation:
            reason = (
                await start_block_reason(db, zone, now, ignore_waiting=True)
                if matching
                else "config_unconfirmed"
            )
            if reason:
                if reason == BLOCK_WINDOW_ACTIVE and (
                    block := await confirmed_block(db, zone, now)
                ):
                    reason = f"app_block:{block.block_id}"
                pending.status, pending.reason = "rejected", reason
            elif pending.status == "received":
                grants.append(mark_granted(pending))
            else:
                pending.candidate_offered_at = pending.candidate_offered_at or now
                candidates.append(start_message(pending))
    return ExchangeOut(
        server_time=now,
        desired_config=desired,
        candidates=candidates,
        grants=grants,
        stops=stops,
        acked_event_ids=acked,
    ), reading
