import { useRef, useState, type DragEvent } from 'react'
import { ArrowLeft, ArrowRight, CircleEllipsis, GripVertical, LockKeyhole } from 'lucide-react'

import { DayCell } from '@/DayCell'
import { CalendarTaskBand } from '@/CalendarTaskBand'
import { calendarTaskRanges } from '@/calendar-task-ranges'
import { taskDateRange } from '@/task-ui'
import type { CalendarMoveTarget } from '@/calendar-move'
import { isCalendarDrag, readCalendarDrop, startCalendarDrag, type CalendarDropPayload } from '@/calendar-drag'
import { columnAtPointer, layoutWeekRanges, type WeekRangeSegment } from '@/calendar-ranges'
import { CHIP_LIMIT_DESKTOP, CHIP_LIMIT_MOBILE, type CalendarTask, type DayAnnotation, type WeekRow } from '@/calendar-scroll'
import { sourceColorToken, sourceTone, type CalendarEvent } from '@/calendar-ui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'

const ANNOTATION_LANE_LIMIT = 2

function AnnotationBar({ segment, days, isDesktop, onSelect, moveMessage }: {
  segment: WeekRangeSegment<DayAnnotation>
  days: string[]
  isDesktop: boolean
  onSelect: (day: string, opener: HTMLElement) => void
  moveMessage?: string
}) {
  const { item, lane, firstColumn, lastColumn, continuesBefore, continuesAfter } = segment
  const didDrag = useRef(false)
  const grabbedDay = useRef<string | null>(null)
  const dayAtPointer = (clientX: number, button: HTMLButtonElement) =>
    days[firstColumn + columnAtPointer(clientX, button.getBoundingClientRect(), lastColumn - firstColumn + 1)]
  const label = [
    item.label,
    item.is_private && 'Riêng tư',
    continuesBefore && 'Tiếp từ trước',
    continuesAfter && 'Còn tiếp',
  ].filter(Boolean).join(' · ')
  return (
    <Button
      type="button"
      variant="ghost"
      data-testid="calendar-day-annotation"
      data-annotation-id={item.id}
      data-private={item.is_private}
      data-first-day={days[firstColumn]}
      data-last-day={days[lastColumn]}
      data-continues-before={continuesBefore}
      data-continues-after={continuesAfter}
      aria-label={label}
      title={[label, moveMessage].filter(Boolean).join(' · ')}
      draggable={isDesktop}
      onPointerDown={event => {
        didDrag.current = false
        grabbedDay.current = dayAtPointer(event.clientX, event.currentTarget)
      }}
      onClick={event => {
        if (event.detail === 0) onSelect(days[firstColumn], event.currentTarget)
        else if (!didDrag.current) onSelect(dayAtPointer(event.clientX, event.currentTarget), event.currentTarget)
      }}
      onDragStart={event => {
        didDrag.current = true
        startCalendarDrag(event, {
          kind: 'move-annotation', annotationId: item.id,
          fromDay: grabbedDay.current ?? dayAtPointer(event.clientX, event.currentTarget),
        })
      }}
      onDragEnd={() => { grabbedDay.current = null }}
      style={{
        ...sourceTone(item.color),
        borderBlockEndColor: sourceColorToken(item.color),
        gridColumn: `${firstColumn + 1} / ${lastColumn + 2}`,
        gridRow: 1,
        marginBlockStart: `calc(1.75rem + ${lane} * var(--calendar-range-step))`,
      }}
      className={cn(
        'z-[1] mx-0.5 h-6 min-w-0 justify-start gap-0.5 self-start rounded-sm border-b-2 px-0.5 text-left text-xs font-bold sm:px-1',
        continuesBefore && 'rounded-s-none',
        continuesAfter && 'rounded-e-none',
        isDesktop && 'cursor-grab active:cursor-grabbing',
        item.is_private && 'border-s-2 border-s-primary',
      )}
    >
      {continuesBefore ? <ArrowLeft aria-hidden="true" className="size-3" /> : null}
      {isDesktop && !continuesBefore ? <GripVertical aria-hidden="true" className="size-3" /> : null}
      {item.is_private ? <LockKeyhole aria-hidden="true" className="size-3 text-primary" /> : null}
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {moveMessage ? <span role="status" className="flex shrink-0">
        <CircleEllipsis aria-hidden="true" className="size-3" />
        <span className="sr-only">{moveMessage}</span>
      </span> : null}
      {continuesAfter ? <ArrowRight aria-hidden="true" className="size-3" /> : null}
    </Button>
  )
}

export function CalendarWeek({
  week, month, today, isDesktop, eventsByDay, tasksByDay, annotationsByDay, previewDisabled,
  sourceColorOf, onSelect, onDrop, moveMessage, onOpenTask, onRequestMove,
}: {
  week: WeekRow
  month: string
  today: string
  isDesktop: boolean
  eventsByDay: Map<string, CalendarEvent[]>
  tasksByDay: Map<string, CalendarTask[]>
  annotationsByDay: Map<string, DayAnnotation[]>
  previewDisabled: boolean
  sourceColorOf: (id: string) => string | null
  onSelect: (day: string, opener: HTMLElement) => void
  onDrop: (day: string, payload: CalendarDropPayload) => void
  moveMessage?: (kind: 'task' | 'annotation', id: string) => string | undefined
  onOpenTask?: (task: CalendarTask, opener: HTMLElement) => void
  onRequestMove?: (target: CalendarMoveTarget, opener: HTMLElement) => void
}) {
  const [dragDay, setDragDay] = useState<string | null>(null)
  const { days } = week
  const layout = layoutWeekRanges(days, month, days.flatMap(day => annotationsByDay.get(day) ?? []), ANNOTATION_LANE_LIMIT)
  const tasks = layoutWeekRanges(days, month, calendarTaskRanges(days.flatMap(day => tasksByDay.get(day) ?? [])), 2)

  function getDropDay(event: DragEvent<HTMLDivElement>) {
    const cell = (event.target as HTMLElement).closest<HTMLElement>('[data-day]')
    const day = cell?.dataset.day ??
      days[columnAtPointer(event.clientX, event.currentTarget.getBoundingClientRect(), days.length)]
    return day?.startsWith(month) ? day : null
  }

  return (
    <div
      data-week-key={week.key}
      className="isolate grid grid-cols-7 gap-0.5 [--calendar-range-step:1.625rem]"
      onDragOver={event => {
        if (!isDesktop || !isCalendarDrag(event.dataTransfer)) return
        const day = getDropDay(event)
        setDragDay(day)
        if (!day) return
        event.preventDefault()
        const effect = event.dataTransfer.effectAllowed
        event.dataTransfer.dropEffect = effect === 'copy' || effect === 'copyMove' && event.ctrlKey ? 'copy' : 'move'
      }}
      onDragLeave={event => {
        if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget))
          setDragDay(null)
      }}
      onDrop={event => {
        setDragDay(null)
        if (!isDesktop || !isCalendarDrag(event.dataTransfer)) return
        event.preventDefault()
        const day = getDropDay(event)
        const payload = readCalendarDrop(event.dataTransfer, event.ctrlKey)
        if (day && payload) onDrop(day, payload)
      }}
    >
      {days.map((day, column) => day.startsWith(month) ? (
        <DayCell key={day} day={day} column={column} isToday={day === today} isDesktop={isDesktop}
          isDragOver={day === dragDay} events={eventsByDay.get(day) ?? []}
          tasks={(tasksByDay.get(day) ?? []).filter(task => {
            const range = taskDateRange(task)
            return range?.starts_on === range?.ends_on
          })}
          chipLimit={isDesktop ? CHIP_LIMIT_DESKTOP : CHIP_LIMIT_MOBILE}
          rangeLanes={layout.lanes + tasks.lanes} rangeOverflow={layout.overflow.get(day) ?? 0}
          taskRangeOverflow={tasks.overflow.get(day) ?? 0}
          sourceColorOf={sourceColorOf} onSelect={onSelect}
          previewDisabled={previewDisabled} moveMessage={id => moveMessage?.('task', id)} />
      ) : null)}
      {layout.segments.map(segment => (
        <AnnotationBar key={segment.item.id} segment={segment} days={days} isDesktop={isDesktop} onSelect={onSelect}
          moveMessage={moveMessage?.('annotation', segment.item.id)} />
      ))}
      {onOpenTask && onRequestMove ? tasks.segments.map(segment => (
        <CalendarTaskBand key={segment.item.id} segment={segment} week={days} lane={layout.lanes + segment.lane}
          draggable={isDesktop} onOpen={onOpenTask} onRequestMove={onRequestMove}
          moveMessage={moveMessage?.('task', segment.item.id)} />
      )) : null}
    </div>
  )
}
