export type CalendarDateSpan = {
  starts_on: string
  ends_on: string
}

export type CalendarDateRange = CalendarDateSpan & { id: string }

export function extendCalendarDates(range: CalendarDateSpan, extension: CalendarDateSpan): CalendarDateSpan {
  return {
    starts_on: extension.starts_on < range.starts_on ? extension.starts_on : range.starts_on,
    ends_on: extension.ends_on > range.ends_on ? extension.ends_on : range.ends_on,
  }
}

export type WeekRangeSegment<T extends CalendarDateRange> = {
  item: T
  lane: number
  firstColumn: number
  lastColumn: number
  continuesBefore: boolean
  continuesAfter: boolean
}

/** Plan the whole Monday-first week before clipping to the visible month. */
export function layoutWeekRanges<T extends CalendarDateRange>(
  days: string[], month: string, items: Iterable<T>, limit: number,
): { segments: WeekRangeSegment<T>[]; lanes: number; overflow: Map<string, number> } {
  const ranges = [...new Map(Array.from(items, item => [item.id, item])).values()]
    .filter(item => item.starts_on <= days[days.length - 1] && item.ends_on >= days[0])
    .sort((a, b) => a.starts_on.localeCompare(b.starts_on) ||
      b.ends_on.localeCompare(a.ends_on) || a.id.localeCompare(b.id))
  const laneEnds: string[] = []
  const segments: WeekRangeSegment<T>[] = []
  const overflow = new Map<string, number>()
  let lanes = 0

  for (const item of ranges) {
    const freeLane = laneEnds.findIndex(end => end < item.starts_on)
    const lane = freeLane === -1 ? laneEnds.length : freeLane
    laneEnds[lane] = item.ends_on
    const visible = days.map((day, column) => ({ day, column }))
      .filter(({ day }) => day.startsWith(month) && day >= item.starts_on && day <= item.ends_on)
    if (!visible.length) continue

    if (lane >= limit) {
      for (const { day } of visible) overflow.set(day, (overflow.get(day) ?? 0) + 1)
      continue
    }

    const first = visible[0]
    const last = visible[visible.length - 1]
    lanes = Math.max(lanes, lane + 1)
    segments.push({
      item, lane, firstColumn: first.column, lastColumn: last.column,
      continuesBefore: item.starts_on < first.day,
      continuesAfter: item.ends_on > last.day,
    })
  }

  return { segments, lanes, overflow }
}

export function columnAtPointer(clientX: number, bounds: { left: number; width: number }, columns: number): number {
  if (bounds.width <= 0) return 0
  return Math.max(0, Math.min(columns - 1, Math.floor((clientX - bounds.left) / bounds.width * columns)))
}
