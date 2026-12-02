"""Feature switches affect authoring only, never the negotiated transport."""

from fastapi import Request

from app.core.settings import get_settings
from app.domain.migarden.schedule_controls import ScheduleRollout, ScheduleRuntime


def schedule_runtime(request: Request) -> ScheduleRuntime:
    if not hasattr(request.app.state, "migarden_schedule"):
        request.app.state.migarden_schedule = ScheduleRuntime()
    return request.app.state.migarden_schedule


def schedule_rollout(request: Request) -> ScheduleRollout:
    settings = get_settings()
    return ScheduleRollout(
        schedule_runtime(request),
        settings.migarden_schedule_build_id,
        settings.migarden_schedule_blocks_enabled,
        settings.migarden_schedule_reservations_enabled,
    )
