"""Bounded read-side schedule summaries for the Owner's Overview."""

from datetime import datetime, timedelta

from pydantic import Field

from app.domain.migarden.schedule import (
    ONE_DAY,
    ONE_MINUTE,
    day_start,
    first_at_or_after,
    local_day,
)
from app.domain.migarden.schedule_controls import (
    WEEK_MINUTES,
    Opportunity,
    block_at,
    reservation_preview,
    week_index,
    weekly_start_minutes,
)
from app.domain.migarden.storage import StoredConfig
from app.domain.migarden.wire import (
    BLOCK_WINDOW_ACTIVE,
    Block,
    Interval,
    OnceBlock,
    Schedule,
    WireModel,
    omit_none,
)

ONE_WEEK = 7 * ONE_DAY


class OverviewOpportunity(Opportunity):
    block_ends_at: datetime | None = Field(default=None, exclude_if=omit_none)


class RecurringDay(WireModel):
    first: OverviewOpportunity
    count: int
    blocked_count: int
    blocked_ranges: list[tuple[int, int]] = Field(
        default_factory=list, exclude_if=lambda ranges: not ranges
    )


class OverviewOpportunities(WireModel):
    recurring: list[RecurringDay]
    reservations: list[OverviewOpportunity]


def block_end(bundle: StoredConfig, at: datetime) -> datetime | None:
    """Find the end of the contiguous block containing at, if one is finite."""
    if bundle.schedule_controls is None:
        return None
    blocks = bundle.schedule_controls.blocks
    start = weekly_start = at
    while True:
        once_end = max(
            (b.end_at for b in blocks if isinstance(b, OnceBlock) and b.start_at <= at < b.end_at),
            default=at,
        )
        if once_end > at:
            at = weekly_start = once_end
            continue
        index = week_index(at)
        remaining = max(
            (
                block.duration_minutes - (index - begin) % WEEK_MINUTES
                for block in blocks
                if not isinstance(block, OnceBlock)
                for begin in weekly_start_minutes(block)
            ),
            default=0,
        )
        if remaining <= 0:
            return at if at > start else None
        try:
            at = at.replace(second=0, microsecond=0) + remaining * ONE_MINUTE
        except OverflowError:
            return None
        # A continuous week of weekly windows repeats forever. A once window
        # can jump across weeks, so each such jump resets this check.
        if at - weekly_start >= ONE_WEEK:
            return None


def _blocked_spans(
    blocks: list[Block], start: datetime, end: datetime
) -> list[tuple[datetime, datetime]]:
    """Merge all covered intervals in a horizon of at most three local days."""
    spans = []
    monday = start.replace(second=0, microsecond=0) - week_index(start) * ONE_MINUTE
    for block in blocks:
        if isinstance(block, OnceBlock):
            spans.append((block.start_at, block.end_at))
        else:
            for minute in weekly_start_minutes(block):
                offset = minute * ONE_MINUTE
                # A weekly window can start in the previous week. Include the
                # next week's windows when the three days cross local Monday.
                for week in (-ONE_WEEK, timedelta(), ONE_WEEK):
                    begin = monday + week + offset
                    spans.append((begin, begin + block.duration_minutes * ONE_MINUTE))
    merged: list[tuple[datetime, datetime]] = []
    for begin, finish in sorted(spans):
        begin, finish = max(begin, start), min(finish, end)
        if begin >= finish:
            continue
        if merged and begin <= merged[-1][1]:
            previous_begin, previous_finish = merged[-1]
            merged[-1] = (previous_begin, max(previous_finish, finish))
        else:
            merged.append((begin, finish))
    return merged


def _count_slots(schedule: Schedule, first: datetime, end: datetime) -> int:
    if first >= end:
        return 0
    if isinstance(schedule.recurrence, Interval):
        return -(-(end - first) // (schedule.recurrence.interval_minutes * ONE_MINUTE))
    return 1


def _recurring_days(bundle: StoredConfig, now: datetime) -> list[RecurringDay]:
    schedule = bundle.schedule
    if not schedule.enabled:
        return []
    next_at = first_at_or_after(schedule, now + timedelta(microseconds=1))
    today = local_day(now)
    first_day = today if next_at is not None and local_day(next_at) == today else today + ONE_DAY
    horizon = day_start(first_day + 3 * ONE_DAY)
    if next_at is None or next_at >= horizon:
        return []
    spans = _blocked_spans(
        bundle.schedule_controls.blocks if bundle.schedule_controls else [], next_at, horizon
    )
    days = []
    for offset in range(3):
        start = max(next_at, day_start(first_day + offset * ONE_DAY))
        end = day_start(first_day + (offset + 1) * ONE_DAY)
        end = min(end, schedule.effective_until or end)
        first = first_at_or_after(schedule, start) if start < end else None
        if first is None or first >= end:
            continue
        block = block_at(bundle, first)
        blocked_ranges = []
        for begin, finish in spans:
            lower, upper = max(first, begin), min(end, finish)
            if lower >= upper:
                continue
            slot = first_at_or_after(schedule, lower)
            if slot is not None and slot < upper:
                blocked_ranges.append(
                    (_count_slots(schedule, first, slot), _count_slots(schedule, first, upper))
                )
        days.append(
            RecurringDay(
                first=OverviewOpportunity(
                    at=first,
                    config_ref=bundle.config_ref,
                    source="schedule",
                    duration_seconds=schedule.duration_seconds,
                    reason=BLOCK_WINDOW_ACTIVE if block else None,
                    block=block,
                    block_ends_at=block_end(bundle, first) if block else None,
                ),
                count=_count_slots(schedule, first, end),
                blocked_count=sum(end - start for start, end in blocked_ranges),
                blocked_ranges=blocked_ranges if isinstance(schedule.recurrence, Interval) else [],
            )
        )
    return days


def overview_opportunities(
    bundle: StoredConfig | None, now: datetime, decided: set[tuple[int, datetime]]
) -> OverviewOpportunities:
    if bundle is None:
        return OverviewOpportunities(recurring=[], reservations=[])
    controls = bundle.schedule_controls
    reservations = []
    if controls:
        future = sorted(
            (
                entry
                for entry in controls.reservations
                if entry.at > now and (entry.reservation_id, entry.at) not in decided
            ),
            key=lambda entry: entry.at,
        )
        for entry in future[:5]:
            item = reservation_preview(bundle, entry)
            reservations.append(
                OverviewOpportunity(
                    **item.model_dump(),
                    block_ends_at=block_end(bundle, item.at) if item.block else None,
                )
            )
    return OverviewOpportunities(recurring=_recurring_days(bundle, now), reservations=reservations)
