"""Process-local observation of the physical inputs on the accepted snapshot."""

from dataclasses import dataclass
from datetime import datetime

from app.domain.migarden.models import ZoneState
from app.domain.migarden.schedule_controls import ScheduleReading
from app.domain.migarden.wire import CLOCK_LEAD, Snapshot, WireModel


class ButtonState(WireModel):
    green_pressed: bool
    red_pressed: bool
    observed_at: datetime
    snapshot_received_at: datetime


@dataclass(frozen=True)
class ButtonReading:
    evidence: ScheduleReading
    mask: int

    def visible(
        self, zone: ZoneState | None, snapshot: Snapshot | None, now: datetime
    ) -> ButtonState | None:
        reading = self.evidence
        if (
            zone is None
            or not reading.matches(zone)
            or zone.stop_target_epoch != reading.control_epoch
            or zone.report_reconciliation is not None
            or snapshot is None
            or snapshot.time_quality == "unknown"
            or snapshot.observed_at != reading.observed_at
            or not reading.received_at <= now < reading.expires_at
            or reading.observed_at > now + CLOCK_LEAD
        ):
            return None
        return ButtonState(
            green_pressed=bool(self.mask & 1),
            red_pressed=bool(self.mask & 2),
            observed_at=reading.observed_at,
            snapshot_received_at=reading.received_at,
        )
