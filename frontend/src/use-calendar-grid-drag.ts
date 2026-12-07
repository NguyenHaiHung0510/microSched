import { useCallback, useEffect, useRef, useState, type DragEvent, type RefObject } from 'react'
import { isCalendarDrag, readCalendarDrop, type CalendarDropPayload } from '@/calendar-drag'
import { extendCalendarDates, type CalendarDateSpan } from '@/calendar-ranges'
import { calendarScheduleDates, type CalendarMoveTarget } from '@/calendar-move'

type RangeDrag = { target: CalendarMoveTarget; original: CalendarDateSpan; principal: string }
const EDGE_ZONE = 42

function calendarDropDay(container: HTMLElement, target: EventTarget | null, x: number): string | null {
  if (!(target instanceof Element)) return null
  const week = target.closest('[data-week-key]')
  if (!week || !container.contains(week)) return null
  const cell = target.closest<HTMLElement>('[data-testid="calendar-day-cell"]')
  if (cell) return cell.dataset.day ?? null
  // A spanning bar is a sibling of the cells. Find the column with its actual grid bounds.
  for (const column of week.querySelectorAll<HTMLElement>('[data-testid="calendar-day-cell"]')) {
    const { left, right } = column.getBoundingClientRect()
    if (left <= x && x < right) return column.dataset.day ?? null
  }
  return null
}

export function useCalendarGridDrag(
  container: RefObject<HTMLDivElement | null>,
  enabled: boolean,
  privateLocked: boolean,
  onDrop: (day: string, payload: Exclude<CalendarDropPayload, { kind: 'extend-range' }>) => void,
  onExtend: (day: string, target: CalendarMoveTarget, principal: string) => void,
) {
  const [day, setDay] = useState<string | null>(null)
  const [range, setRange] = useState<RangeDrag | null>(null)
  const active = useRef<RangeDrag | null>(null)
  const frame = useRef<number>(0)
  const pointer = useRef<{ x: number; y: number } | null>(null)

  const stopScroll = useCallback(() => {
    cancelAnimationFrame(frame.current)
    frame.current = 0
    pointer.current = null
  }, [])

  const finish = useCallback(() => {
    stopScroll()
    active.current = null
    setRange(null)
    setDay(null)
  }, [stopScroll])

  useEffect(() => {
    function cancelOnEscape(event: KeyboardEvent) {
      if (event.key === 'Escape') finish()
    }
    window.addEventListener('dragend', finish)
    window.addEventListener('drop', finish)
    window.addEventListener('blur', finish)
    window.addEventListener('resize', finish)
    window.addEventListener('keydown', cancelOnEscape)
    window.addEventListener('microsched:visibility', finish)
    return () => {
      stopScroll()
      window.removeEventListener('dragend', finish)
      window.removeEventListener('drop', finish)
      window.removeEventListener('blur', finish)
      window.removeEventListener('resize', finish)
      window.removeEventListener('keydown', cancelOnEscape)
      window.removeEventListener('microsched:visibility', finish)
    }
  }, [finish, stopScroll])

  function scrollAtEdge() {
    frame.current = 0
    const scrollport = container.current
    const point = pointer.current
    if (!active.current || !scrollport || !point) return
    const rect = scrollport.getBoundingClientRect()
    const top = Math.max(0, rect.top)
    const bottom = Math.min(window.innerHeight, rect.bottom)
    if (point.x < rect.left || point.x >= rect.right || point.y < top || point.y >= bottom) return
    const edge = Math.min(EDGE_ZONE, (bottom - top) / 3)
    const step = point.y < top + edge ? point.y - top - edge :
      point.y > bottom - edge ? point.y - bottom + edge : 0
    if (!step) return
    const before = scrollport.scrollTop
    scrollport.scrollTop += Math.sign(step) * Math.max(1, Math.ceil(Math.abs(step) / 4))
    setDay(calendarDropDay(scrollport, document.elementFromPoint(point.x, point.y), point.x))
    if (scrollport.scrollTop !== before) frame.current = requestAnimationFrame(scrollAtEdge)
  }

  const span = enabled && range && (!range.target.item.is_private || !privateLocked) ? range : null
  return {
    day: enabled ? day : null,
    cancel: finish,
    preview: span ? {
      itemKind: span.target.kind, id: span.target.item.id,
      original: span.original,
      projected: day ? extendCalendarDates(span.original, { starts_on: day, ends_on: day }) : span.original,
    } : null,
    start(target: CalendarMoveTarget, original: CalendarDateSpan, principal: string) {
      active.current = { target, original, principal }
      setRange(active.current)
      setDay(null)
    },
    handlers: {
      onDragOver(event: DragEvent<HTMLDivElement>) {
        if (!enabled || !isCalendarDrag(event.dataTransfer)) return
        const day = calendarDropDay(event.currentTarget, event.target, event.clientX)
        setDay(day)
        if (active.current) {
          pointer.current = { x: event.clientX, y: event.clientY }
          if (!frame.current) frame.current = requestAnimationFrame(scrollAtEdge)
        }
        if (!day) return
        event.preventDefault()
        const effect = event.dataTransfer.effectAllowed
        event.dataTransfer.dropEffect = effect === 'copy' || effect === 'copyMove' && event.ctrlKey ? 'copy' : 'move'
      },
      onDragLeave(event: DragEvent<HTMLDivElement>) {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
          stopScroll()
          setDay(null)
        }
      },
      onDrop(event: DragEvent<HTMLDivElement>) {
        const range = active.current
        finish()
        if (!enabled || !isCalendarDrag(event.dataTransfer)) return
        event.preventDefault()
        const hit = range ? document.elementFromPoint(event.clientX, event.clientY) : event.target
        const day = calendarDropDay(event.currentTarget, hit, event.clientX)
        const payload = readCalendarDrop(event.dataTransfer, event.ctrlKey)
        if (!day || !payload) return
        if (payload.kind === 'extend-range') {
          if (!range || payload.itemKind !== range.target.kind || payload.id !== range.target.item.id ||
            range.target.item.is_private && privateLocked) return
          const visible = calendarScheduleDates(range.target.item)
          if (visible && (day < visible.starts_on || day > visible.ends_on)) onExtend(day, range.target, range.principal)
        } else if (!range) {
          onDrop(day, payload)
        }
      },
    },
  }
}
