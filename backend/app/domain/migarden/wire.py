"""Frozen miGarden exchange v1 and clarification A. No HTTP or storage here."""

import re
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, model_validator

PROTOCOL = "migarden.zone-a.v1"
ZONE = "zone-a"
BINDING = "zone-a-v1"
WINDOW_SECONDS = 10_800
HOLDOFF = timedelta(seconds=45)
CLOCK_LEAD = timedelta(seconds=5)
REPORT_LIMIT = 16
SCHEDULE_EXTENSION = "schedule-controls-v1"
BLOCK_WINDOW_ACTIVE = "BLOCK_WINDOW_ACTIVE"
CONTROL_LIMIT = 16
MAX_CONTROL_ID = 2**32 - 1

Identity = Annotated[str, Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$")]
Reason = Annotated[str, Field(min_length=1, max_length=256)]
Source = Literal["schedule", "remote", "local_button", "reservation"]
TimeQuality = Literal["synced", "holdover", "unknown"]
Outcome = Literal["completed", "stopped", "fault", "unknown"]
LocalTime = Annotated[str, Field(pattern=r"^(?:[01][0-9]|2[0-3]):[0-5][0-9]$")]
Seconds = Annotated[int, Field(strict=True, ge=15, le=WINDOW_SECONDS, multiple_of=15)]
MeasuredSeconds = Annotated[int, Field(strict=True, ge=0, le=2**31 - 1)]
Sequence = Annotated[int, Field(strict=True, ge=0, le=2**63 - 1)]
ControlId = Annotated[int, Field(strict=True, ge=1, le=MAX_CONTROL_ID)]
Weekdays = Annotated[
    list[Annotated[int, Field(strict=True, ge=1, le=7)]], Field(min_length=1, max_length=7)
]


def _utc(value: object) -> datetime:
    if isinstance(value, str):
        if "T" not in value or len(value) > 40:
            raise ValueError("expected UTC date and time")
        value = datetime.fromisoformat(value)
    if not isinstance(value, datetime) or value.utcoffset() != timedelta(0):
        raise ValueError("expected UTC date and time")
    # The last UTC day might overflow when projected to Asia/Saigon.
    if value.year in {1, 9999}:
        raise ValueError("date out of range")
    return value.astimezone(UTC)


def _minute(value: object) -> datetime:
    value = _utc(value)
    if value.second or value.microsecond:
        raise ValueError("expected whole minute")
    return value


UTCDateTime = Annotated[datetime, BeforeValidator(_utc)]
UTCMinute = Annotated[datetime, BeforeValidator(_minute)]

_CONTROL_MINUTE = re.compile(
    r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:00(?:\.0{1,9})?(?:Z|\+00:00)"
)


def _control_minute(value: object) -> datetime:
    if isinstance(value, str):
        if not _CONTROL_MINUTE.fullmatch(value):
            raise ValueError("expected a UTC whole minute")
        value = datetime.fromisoformat(value)
    if (
        not isinstance(value, datetime)
        or value.year < 1970
        or value.utcoffset() != timedelta(0)
        or value.second
        or value.microsecond
    ):
        raise ValueError("expected a UTC whole minute, 1970 through 9999")
    return value.astimezone(UTC)


ControlMinute = Annotated[datetime, BeforeValidator(_control_minute)]


def omit_none(value: object) -> bool:
    return value is None


class WireModel(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=False, frozen=True)


class Policy(WireModel):
    manual_duration_seconds: Seconds = 900
    max_session_seconds: Seconds = 1800
    window_seconds: Literal[10_800] = 10_800
    max_window_seconds: Seconds = 7200

    @model_validator(mode="after")
    def limit_order(self):
        if not (
            self.manual_duration_seconds <= self.max_session_seconds <= self.max_window_seconds
        ):
            raise ValueError("manual_duration <= max_session <= max_window")
        return self


class Once(WireModel):
    kind: Literal["once"]
    at: UTCMinute


class Daily(WireModel):
    kind: Literal["daily"]
    at_local_time: LocalTime


class Weekly(WireModel):
    kind: Literal["weekly"]
    at_local_time: LocalTime
    days_of_week: Weekdays

    @model_validator(mode="after")
    def distinct_days(self):
        if len(set(self.days_of_week)) != len(self.days_of_week):
            raise ValueError("days_of_week must be distinct")
        return self


class Interval(WireModel):
    kind: Literal["interval"]
    anchor_at: UTCMinute
    interval_minutes: Annotated[int, Field(strict=True, ge=1, le=2**31 - 1)]


Recurrence = Annotated[Once | Daily | Weekly | Interval, Field(discriminator="kind")]


class Schedule(WireModel):
    enabled: Annotated[bool, Field(strict=True)]
    effective_from: UTCMinute
    effective_until: UTCMinute | None
    duration_seconds: Seconds
    recurrence: Recurrence

    @model_validator(mode="after")
    def effective_range(self):
        if self.effective_until is not None and self.effective_until <= self.effective_from:
            raise ValueError("effective_until must be after effective_from")
        if self.enabled and isinstance(self.recurrence, Once):
            at = self.recurrence.at
            if at < self.effective_from or (
                self.effective_until is not None and at >= self.effective_until
            ):
                raise ValueError("once must be within the effective range")
        return self


class BundleContent(WireModel):
    policy: Policy
    schedule: Schedule

    @model_validator(mode="after")
    def schedule_duration(self):
        if self.schedule.duration_seconds > self.policy.max_session_seconds:
            raise ValueError("schedule duration exceeds max_session")
        return self


class BlockRef(WireModel):
    config_ref: Identity
    block_id: ControlId


class ReservationRef(WireModel):
    reservation_id: ControlId
    scheduled_at: ControlMinute


class OnceWindow(WireModel):
    kind: Literal["once"]
    start_at: ControlMinute
    end_at: ControlMinute

    @model_validator(mode="after")
    def increasing(self):
        if self.start_at >= self.end_at:
            raise ValueError("block end must be after start")
        return self


class WeeklyWindow(WireModel):
    kind: Literal["weekly"]
    days_of_week: Weekdays
    start_local_time: LocalTime
    duration_minutes: Annotated[int, Field(strict=True, ge=1, le=10_080)]

    @model_validator(mode="after")
    def distinct_days(self):
        if len(set(self.days_of_week)) != len(self.days_of_week):
            raise ValueError("days_of_week must be distinct")
        return self


class OnceBlock(OnceWindow):
    block_id: ControlId


class WeeklyBlock(WeeklyWindow):
    block_id: ControlId


Block = Annotated[OnceBlock | WeeklyBlock, Field(discriminator="kind")]


class ReservationTime(WireModel):
    at: ControlMinute
    duration_seconds: Seconds


class Reservation(ReservationTime):
    reservation_id: ControlId


class ScheduleControls(WireModel):
    version: Literal["schedule-controls-v1"] = SCHEDULE_EXTENSION
    timezone: Literal["Asia/Saigon"] = "Asia/Saigon"
    blocks: Annotated[list[Block], Field(max_length=CONTROL_LIMIT)]
    reservations: Annotated[list[Reservation], Field(max_length=CONTROL_LIMIT)]

    @model_validator(mode="after")
    def distinct_entries(self):
        if len({block.block_id for block in self.blocks}) != len(self.blocks):
            raise ValueError("block IDs must be distinct")
        if len({entry.reservation_id for entry in self.reservations}) != len(self.reservations):
            raise ValueError("reservation IDs must be distinct")
        if len({entry.at for entry in self.reservations}) != len(self.reservations):
            raise ValueError("reservation minutes must be distinct")
        return self


class ConfigurationBundle(BundleContent):
    config_ref: Identity
    zone_id: Literal["zone-a"] = ZONE
    binding_ref: Literal["zone-a-v1"] = BINDING
    schedule_controls: ScheduleControls | None = Field(default=None, exclude_if=omit_none)

    @model_validator(mode="after")
    def compatible_queue(self):
        if self.schedule_controls and self.schedule_controls.reservations:
            if self.schedule.enabled and isinstance(self.schedule.recurrence, Once):
                raise ValueError("reservations require recurring or paused base schedule")
            if any(
                entry.duration_seconds > self.policy.max_session_seconds
                for entry in self.schedule_controls.reservations
            ):
                raise ValueError("reservation duration exceeds max_session")
        return self


class ActiveSession(WireModel):
    session_id: Identity
    request_id: Identity | None
    trigger_source: Source
    started_at: UTCDateTime | None
    duration_seconds: Seconds
    elapsed_seconds: MeasuredSeconds
    config_ref: Identity


class Snapshot(WireModel):
    observed_at: UTCDateTime | None
    time_quality: TimeQuality
    output: Literal["off", "on", "unknown"]
    active_session: ActiveSession | None
    applied_config_ref: Identity | None
    ready: Annotated[bool, Field(strict=True)]
    blocked_reason: Reason | None

    @model_validator(mode="after")
    def observation_time(self):
        if self.time_quality != "unknown" and self.observed_at is None:
            raise ValueError("a usable clock needs an observation time")
        return self


class Empty(WireModel):
    pass


class OptionalReason(WireModel):
    reason: Reason | None = None


class RequiredReason(WireModel):
    reason: Reason


class Applied(OptionalReason):
    schedule_controls: Literal["schedule-controls-v1"] | None = Field(
        default=None, exclude_if=omit_none
    )


class Rejection(RequiredReason):
    block: BlockRef | None = Field(default=None, exclude_if=omit_none)

    @model_validator(mode="after")
    def device_reason(self):
        if self.reason.startswith("app_block:"):
            raise ValueError("device report cannot use a server reason")
        return self


class Started(WireModel):
    started_at: UTCDateTime | None
    duration_seconds: Seconds
    reservation: ReservationRef | None = Field(default=None, exclude_if=omit_none)


class Ended(WireModel):
    started_at: UTCDateTime | None
    ended_at: UTCDateTime | None
    output_duration_seconds: MeasuredSeconds | None
    outcome: Outcome
    reason: Reason | None
    block: BlockRef | None = Field(default=None, exclude_if=omit_none)
    reservation: ReservationRef | None = Field(default=None, exclude_if=omit_none)


class StopProcessed(WireModel):
    outcome: Literal["close_requested", "already_off", "unconfirmed"]
    reason: Reason | None = None


class OccurrenceDecided(WireModel):
    occurrence_id: Identity
    scheduled_at: UTCMinute | ControlMinute | None
    disposition: Literal["started", "skipped", "rejected", "unknown"]
    reason: Reason | None = None
    block: BlockRef | None = Field(default=None, exclude_if=omit_none)
    reservation: ReservationRef | None = Field(default=None, exclude_if=omit_none)


class FaultEvidence(RequiredReason):
    reservation: ReservationRef | None = Field(default=None, exclude_if=omit_none)


class ReportBase(WireModel):
    event_id: Identity
    boot_id: Identity
    sequence: Sequence
    occurred_at: UTCDateTime | None
    time_quality: TimeQuality
    zone_id: Literal["zone-a"]
    binding_ref: Literal["zone-a-v1"]
    config_ref: Identity | None
    request_id: Identity | None = None
    session_id: Identity | None = None
    trigger_source: Source | None = None

    @model_validator(mode="after")
    def event_time(self):
        if self.occurred_at is None and self.time_quality != "unknown":
            raise ValueError("only an unknown clock may omit event time")
        return self

    @model_validator(mode="after")
    def schedule_provenance(self):
        payload = self.payload
        reservation = getattr(payload, "reservation", None)
        if (reservation is not None) != (self.trigger_source == "reservation"):
            raise ValueError("reservation source and evidence must agree")
        if isinstance(payload, (Rejection, Ended, OccurrenceDecided)):
            if (payload.block is not None) != (payload.reason == BLOCK_WINDOW_ACTIVE):
                raise ValueError("block rejection needs its exact block reference")
        if isinstance(payload, Ended) and payload.block and payload.outcome != "stopped":
            raise ValueError("a session closed at a block boundary is stopped")
        return self


class ConfigAppliedReport(ReportBase):
    kind: Literal["config_applied"]
    config_ref: Identity
    payload: Applied


class ConfigRejectedReport(ReportBase):
    kind: Literal["config_rejected"]
    config_ref: Identity
    payload: OptionalReason


class RequestReceivedReport(ReportBase):
    kind: Literal["request_received"]
    request_id: Identity
    payload: Empty


class RequestRejectedReport(ReportBase):
    kind: Literal["request_rejected"]
    request_id: Identity
    payload: Rejection


class StartedReport(ReportBase):
    kind: Literal["session_started"]
    config_ref: Identity
    session_id: Identity
    trigger_source: Source
    payload: Started


class EndedReport(ReportBase):
    kind: Literal["session_ended"]
    config_ref: Identity
    session_id: Identity
    trigger_source: Source
    payload: Ended


class FaultReport(ReportBase):
    kind: Literal["fault", "recovered"]
    payload: FaultEvidence


class StopProcessedReport(ReportBase):
    kind: Literal["stop_processed"]
    trigger_source: Literal["remote", "local_button"]
    payload: StopProcessed

    @model_validator(mode="after")
    def remote_identity(self):
        if self.trigger_source == "remote" and self.request_id is None:
            raise ValueError("remote STOP needs its request_id")
        return self


class OccurrenceReport(ReportBase):
    kind: Literal["occurrence_decided"]
    trigger_source: Literal["schedule", "reservation"]
    payload: OccurrenceDecided

    @model_validator(mode="after")
    def executing_ref(self):
        if self.payload.disposition == "started" and self.config_ref is None:
            raise ValueError("a started occurrence needs the installed config_ref")
        reservation = self.payload.reservation
        if reservation and (
            self.config_ref is None
            or self.payload.occurrence_id != f"zone-a.r.{reservation.reservation_id}"
            or self.payload.scheduled_at != reservation.scheduled_at
        ):
            raise ValueError("reservation occurrence does not match its metadata")
        return self


Report = Annotated[
    ConfigAppliedReport
    | ConfigRejectedReport
    | RequestReceivedReport
    | RequestRejectedReport
    | StartedReport
    | EndedReport
    | FaultReport
    | StopProcessedReport
    | OccurrenceReport,
    Field(discriminator="kind"),
]


class ScheduleObservation(WireModel):
    version: Literal["schedule-controls-v1"]
    build_id: Identity
    applied: Annotated[bool, Field(strict=True)]
    active_block: BlockRef | None
    active_reservation: ReservationRef | None


class ExchangeEnvelope(WireModel):
    """Validate the root separately so each bounded report can be checked in isolation."""

    protocol: Literal["migarden.zone-a.v1"]
    device_id: Identity
    boot_id: Identity
    control_epoch: Sequence
    snapshot: Snapshot
    reports: Annotated[list[object], Field(max_length=REPORT_LIMIT)]
    # Optional transport extension; validated independently from control/report data.
    health: object | None = None
    schedule_controls: ScheduleObservation | None = Field(default=None, exclude_if=omit_none)

    @model_validator(mode="after")
    def schedule_snapshot_context(self):
        metadata = self.schedule_controls
        active = self.snapshot.active_session
        reserved = active is not None and active.trigger_source == "reservation"
        if metadata is None:
            if reserved or "schedule_controls" in self.model_fields_set:
                raise ValueError("missing schedule metadata")
            return self
        ref = self.snapshot.applied_config_ref
        if (
            (metadata.applied and ref is None)
            or (reserved != (metadata.active_reservation is not None))
            or (reserved and (not metadata.applied or active.config_ref != ref))
            or (
                metadata.active_block
                and (not metadata.applied or metadata.active_block.config_ref != ref)
            )
            or (self.snapshot.blocked_reason == BLOCK_WINDOW_ACTIVE and not metadata.active_block)
        ):
            raise ValueError("schedule metadata does not match the snapshot")
        return self


class ExchangeIn(WireModel):
    protocol: Literal["migarden.zone-a.v1"]
    device_id: Identity
    boot_id: Identity
    control_epoch: Sequence
    snapshot: Snapshot
    reports: Annotated[list[Report], Field(max_length=REPORT_LIMIT)]


class StartContext(WireModel):
    zone_id: Literal["zone-a"] = ZONE
    binding_ref: Literal["zone-a-v1"] = BINDING
    config_ref: Identity
    boot_id: Identity
    control_epoch: Sequence


class Candidate(StartContext):
    request_id: Identity
    kind: Literal["start"] = "start"
    confirmed_at: UTCDateTime
    expires_at: UTCDateTime
    duration_seconds: Seconds


class Grant(Candidate):
    grant_id: Identity


class Stop(WireModel):
    request_id: Identity
    kind: Literal["stop"] = "stop"
    zone_id: Literal["zone-a"] = ZONE
    binding_ref: Literal["zone-a-v1"] = BINDING
    boot_id: Identity
    confirmed_at: UTCDateTime


class ExchangeOut(WireModel):
    protocol: Literal["migarden.zone-a.v1"] = PROTOCOL
    server_time: UTCDateTime
    desired_config: ConfigurationBundle | None = None
    candidates: Annotated[list[Candidate], Field(max_length=1)] = Field(default_factory=list)
    grants: Annotated[list[Grant], Field(max_length=1)] = Field(default_factory=list)
    stops: Annotated[list[Stop], Field(max_length=1)] = Field(default_factory=list)
    acked_event_ids: Annotated[list[Identity], Field(max_length=REPORT_LIMIT)] = Field(
        default_factory=list
    )
    retry_after_seconds: int | None = None
