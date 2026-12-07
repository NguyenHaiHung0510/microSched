"""Coherent desired/applied configuration with an immutable history of content."""

from collections.abc import Callable
from datetime import UTC, datetime, timedelta
from typing import Literal
from uuid import uuid4

from pydantic import Field
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.domain.migarden.models import ConfigRecord, ReportRecord, ZoneState
from app.domain.migarden.overview import OverviewOpportunities, overview_opportunities
from app.domain.migarden.schedule import Forecast, forecast
from app.domain.migarden.schedule_authoring import ScheduleEdit, already_moved, apply_edits
from app.domain.migarden.schedule_controls import (
    Opportunity,
    ScheduleRollout,
    reservation_preview,
    upcoming,
)
from app.domain.migarden.storage import Rejected, StoredConfig, config_record, get_config, lock_zone
from app.domain.migarden.wire import (
    BundleContent,
    Identity,
    Once,
    ReservationRef,
    WireModel,
    omit_none,
)


class SaveConfig(BundleContent):
    expected_config_ref: Identity | None
    schedule_controls: ScheduleEdit | None = None


class ReservationOutcome(ReservationRef):
    result: str | None
    reason: str | None


class ScheduleProjection(WireModel):
    saved: Forecast
    last_confirmed: Forecast
    application_status: Literal["not_saved", "pending", "applied", "rejected"]
    possible_previous_run: bool


class ConfigView(WireModel):
    desired: StoredConfig | None = None
    desired_saved_at: datetime | None = None
    applied: StoredConfig | None = None
    applied_confirmed_at: datetime | None = None
    application_status: Literal["not_saved", "pending", "applied", "rejected"] = "not_saved"
    reason: str | None = None
    schedule_projection: ScheduleProjection | None = None
    applied_opportunities: list[Opportunity] | None = Field(default=None, exclude_if=omit_none)
    overview_opportunities: OverviewOpportunities | None = Field(default=None, exclude_if=omit_none)
    reservation_previews: list[Opportunity] | None = Field(default=None, exclude_if=omit_none)
    reservation_outcomes: list[ReservationOutcome] | None = Field(
        default=None, exclude_if=omit_none
    )


async def reservation_outcomes(
    db: AsyncSession, refs: tuple[StoredConfig | None, StoredConfig | None]
) -> list[ReservationOutcome]:
    ids = {
        str(entry.reservation_id)
        for bundle in refs
        if bundle and bundle.schedule_controls
        for entry in bundle.schedule_controls.reservations
    }
    if not ids:
        return []
    reservation = ReportRecord.body["payload"]["reservation"]["reservation_id"].as_string()
    rows = await db.scalars(
        select(ReportRecord)
        .where(
            ReportRecord.kind == "occurrence_decided",
            ReportRecord.source == "reservation",
            reservation.in_(ids),
        )
        .distinct(reservation)
        .order_by(reservation, ReportRecord.sequence.desc())
    )
    return [
        ReservationOutcome(
            **row.body["payload"]["reservation"],
            result=row.result,
            reason=row.body["payload"].get("reason"),
        )
        for row in rows
    ]


async def read_config(
    db: AsyncSession, zone: ZoneState | None, now: datetime | None = None
) -> ConfigView:
    view = await _read_config(db, zone)
    now = now or datetime.now(UTC)
    saved, confirmed = forecast(view.desired, now), forecast(view.applied, now)
    extended = any(bundle and bundle.schedule_controls for bundle in (view.desired, view.applied))
    outcomes = await reservation_outcomes(db, (view.desired, view.applied)) if extended else None
    decided = {(item.reservation_id, item.scheduled_at) for item in outcomes or []}
    opportunities = upcoming(view.applied, now, decided=decided) if extended else None
    previews = None
    if view.applied and view.desired and view.desired.schedule_controls:
        previews = [
            reservation_preview(view.applied, entry)
            for entry in view.desired.schedule_controls.reservations
            if entry.at > now
        ]
    projection = ScheduleProjection(
        saved=saved,
        last_confirmed=confirmed,
        application_status=view.application_status,
        possible_previous_run=bool(
            view.desired
            and view.applied
            and (
                view.desired.schedule != view.applied.schedule
                or view.desired.schedule_controls != view.applied.schedule_controls
            )
            and view.application_status != "applied"
            and (confirmed.status == "scheduled" or opportunities)
        ),
    )
    return view.model_copy(
        update={
            "schedule_projection": projection,
            "applied_opportunities": opportunities,
            "overview_opportunities": overview_opportunities(view.applied, now, decided),
            "reservation_previews": previews,
            "reservation_outcomes": outcomes,
        }
    )


async def _read_config(db: AsyncSession, zone: ZoneState | None) -> ConfigView:
    if zone is None:
        return ConfigView()
    same_ref = zone.desired_ref == zone.applied_ref
    applied = None if same_ref else await get_config(db, zone.applied_ref)
    saved = await config_record(db, zone.desired_ref)
    if saved is None:
        return ConfigView(applied=applied, applied_confirmed_at=zone.applied_confirmed_at)
    desired = StoredConfig.model_validate(saved.bundle)
    if same_ref:
        applied = desired
    status, reason = "pending", None
    if applied and desired.config_ref == applied.config_ref:
        status = "applied"
    elif zone.boot_id is not None:
        rejected = await db.scalar(
            select(ReportRecord)
            .where(
                ReportRecord.kind == "config_rejected",
                ReportRecord.config_ref == desired.config_ref,
                ReportRecord.boot_id == zone.boot_id,
            )
            .order_by(ReportRecord.sequence.desc())
            .limit(1)
        )
        if rejected is not None:
            status, reason = "rejected", rejected.body["payload"].get("reason")
    return ConfigView(
        desired=desired,
        desired_saved_at=saved.saved_at,
        applied=applied,
        applied_confirmed_at=zone.applied_confirmed_at,
        application_status=status,
        reason=reason,
    )


async def save_config(
    db: AsyncSession, form: SaveConfig, clock: Callable[[], datetime], rollout: ScheduleRollout
) -> ConfigView:
    zone = await lock_zone(db, create=True)
    now = clock()
    if form.expected_config_ref != zone.desired_ref:
        raise Rejected("config_conflict")
    previous = await config_record(db, zone.desired_ref)
    current = StoredConfig.model_validate(previous.bundle) if previous else None
    controls = current.schedule_controls if current else None
    labels = current.block_labels if current else {}
    ceiling = current.reservation_high_water if current else 0
    if zone.applied_ref and zone.applied_ref != zone.desired_ref:
        applied = await config_record(db, zone.applied_ref)
        if (
            applied
            and applied.bundle.get("schedule_controls") is not None
            and (
                controls is None
                or previous is None
                or (previous.saved_at, previous.id) < (applied.saved_at, applied.id)
            )
        ):
            raise Rejected("schedule_config_drift")
    schedule = form.schedule
    edit = form.schedule_controls
    moved = None
    if edit and (edit.blocks is not None or edit.reservations is not None or edit.move_legacy_once):
        authoring = rollout.authoring(zone, now)
        if not authoring.blocks or (
            (edit.reservations is not None or edit.move_legacy_once) and not authoring.reservations
        ):
            raise Rejected(authoring.reason or "schedule_rollout_disabled")
        if current is None:
            raise Rejected("config_unconfirmed")
        observation = rollout.runtime.latest
        assert observation is not None
        cutoff = max(now, observation.observed_at).replace(second=0, microsecond=0)
        schedule, controls, labels, ceiling, moved = await apply_edits(
            db, current, schedule, edit, cutoff
        )
    if schedule.enabled and isinstance(schedule.recurrence, Once):
        if controls and controls.reservations:
            raise Rejected("reservation_recurring_required", 422)
        if await already_moved(db, schedule.recurrence.at):
            raise Rejected("legacy_once_already_moved")
    if controls and any(
        entry.duration_seconds > form.policy.max_session_seconds for entry in controls.reservations
    ):
        raise Rejected("reservation_exceeds_limit", 422)
    if current and (
        current.policy,
        current.schedule,
        current.schedule_controls,
        current.block_labels,
    ) == (form.policy, schedule, controls, labels):
        return await read_config(db, zone, now)
    ref = str(uuid4())
    bundle = StoredConfig(
        config_ref=ref,
        policy=form.policy,
        schedule=schedule,
        schedule_controls=controls,
        block_labels=labels,
        reservation_high_water=ceiling,
        converted_once_at=moved,
    )
    saved_at = max(now, previous.saved_at + timedelta(microseconds=1)) if previous else now
    db.add(ConfigRecord(config_ref=ref, saved_at=saved_at, bundle=bundle.model_dump(mode="json")))
    await db.flush()
    zone.desired_ref = ref
    return await read_config(db, zone, now)
