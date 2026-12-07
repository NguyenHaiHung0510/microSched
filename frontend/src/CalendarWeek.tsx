import { useRef } from 'react'
import { ArrowLeft, ArrowRight, CircleEllipsis, LockKeyhole } from 'lucide-react'

import { DayCell } from '@/DayCell'
import { CalendarRangeGrip } from '@/CalendarRangeGrip'
import { CalendarTaskBand } from '@/CalendarTaskBand'
import { calendarTaskRanges } from '@/calendar-task-ranges'
import { taskDateRange } from '@/task-ui'
import { startCalendarDrag, type CalendarGripActions } from '@/calendar-drag'
import { layoutWeekRanges, type WeekRangeSegment } from '@/calendar-ranges'
import { CHIP_LIMIT_DESKTOP, CHIP_LIMIT_MOBILE, type CalendarTask, type DayAnnotation, type WeekRow } from '@/calendar-scroll'
import { sourceColorToken, sourceTone, type CalendarEvent } from '@/calendar-ui'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import type { useCalendarGridDrag } from '@/use-calendar-grid-drag'

const ANNOTATION_LANE_LIMIT = 2

function AnnotationBar({ segment, days, isDesktop, onSelect, rangeGrip, active, moveMessage }: {
  segment: WeekRangeSegment<DayAnnotation>
  days: string[]
  isDesktop: boolean
  onSelect: (day: string, opener: HTMLElement) => void
  rangeGrip: CalendarGripActions
  active: boolean
  moveMessage?: string
}) {
  const { item, lane, firstColumn, lastColumn, continuesBefore, continuesAfter } = segment
  const didDrag = useRef(false)
  const grabbedDay = useRef<string | null>(null)
  const dayAtPointer = (clientX: number, button: HTMLButtonElement) => {
    const week = button.closest('[data-week-key]')
    for (const cell of week?.querySelectorAll<HTMLElement>('[data-day]') ?? []) {
      const { left, right } = cell.getBoundingClientRect()
      const day = cell.dataset.day
      if (day && day >= days[firstColumn] && day <= days[lastColumn] && left <= clientX && clientX < right) return day
    }
    return days[firstColumn]
  }
  const label = [
    item.label,
    item.is_private && 'Riêng tư',
    continuesBefore && 'Tiếp từ trước',
    continuesAfter && 'Còn tiếp',
  ].filter(Boolean).join(' · ')
  return (
    <div
      data-annotation-range-id={item.id}
      data-calendar-range-active={active || undefined}
      style={{
        ...sourceTone(item.color),
        borderBlockEndColor: sourceColorToken(item.color),
        gridColumn: `${firstColumn + 1} / ${lastColumn + 2}`,
        gridRow: 1,
        marginBlockStart: `calc(1.75rem + ${lane} * var(--calendar-range-step))`,
      }}
      className={cn(
        'z-[1] mx-0.5 flex h-6 min-w-0 items-center self-start rounded-sm border-b-2',
        continuesBefore && 'rounded-s-none',
        continuesAfter && 'rounded-e-none',
        item.is_private && 'border-s-2 border-s-primary',
        active && 'ring-2 ring-primary',
      )}
    >
      {!continuesBefore ? <CalendarRangeGrip title={item.label} draggable={isDesktop} actions={rangeGrip}
        source={{ itemKind: 'annotation', id: item.id, day: days[firstColumn] }} /> : null}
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
        className={cn(
          'h-6 min-w-0 flex-1 justify-start gap-0.5 rounded-sm px-0.5 text-left text-xs font-bold sm:px-1',
          isDesktop && 'cursor-grab active:cursor-grabbing',
        )}
      >
        {continuesBefore ? <ArrowLeft aria-hidden="true" className="size-3" /> : null}
        {item.is_private ? <LockKeyhole aria-hidden="true" className="size-3 text-primary" /> : null}
        <span className="min-w-0 flex-1 truncate">{item.label}</span>
        {moveMessage ? <span role="status" className="flex shrink-0">
          <CircleEllipsis aria-hidden="true" className="size-3" />
          <span className="sr-only">{moveMessage}</span>
        </span> : null}
        {continuesAfter ? <ArrowRight aria-hidden="true" className="size-3" /> : null}
      </Button>
    </div>
  )
}

export function CalendarWeek({
  week, month, today, isDesktop, eventsByDay, tasksByDay, annotationsByDay, previewDisabled,
  sourceColorOf, onSelect, moveMessage, onOpenTask, rangeGrip, dragDay, rangePreview,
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
  moveMessage?: (kind: 'task' | 'annotation', id: string) => string | undefined
  onOpenTask: (task: CalendarTask, opener: HTMLElement) => void
  rangeGrip: CalendarGripActions
  dragDay?: string | null
  rangePreview?: ReturnType<typeof useCalendarGridDrag>['preview']
}) {
  const { days } = week
  const layout = layoutWeekRanges(days, month, days.flatMap(day => annotationsByDay.get(day) ?? []), ANNOTATION_LANE_LIMIT)
  const tasks = layoutWeekRanges(days, month, calendarTaskRanges(days.flatMap(day => tasksByDay.get(day) ?? [])), 2)

  return (
    <div data-week-key={week.key} className="isolate grid grid-cols-7 gap-0.5 [--calendar-range-step:1.625rem]">
      {days.map((day, column) => {
        if (!day.startsWith(month)) return null
        const preview = rangePreview && day >= rangePreview.projected.starts_on && day <= rangePreview.projected.ends_on
          ? day >= rangePreview.original.starts_on && day <= rangePreview.original.ends_on ? 'original' : 'extension'
          : undefined
        return <DayCell key={day} day={day} column={column} isToday={day === today} isDesktop={isDesktop}
          isDragOver={day === dragDay} rangePreview={preview} events={eventsByDay.get(day) ?? []}
          tasks={(tasksByDay.get(day) ?? []).filter(task => {
            const range = taskDateRange(task)
            return range?.starts_on === range?.ends_on
          })}
          chipLimit={isDesktop ? CHIP_LIMIT_DESKTOP : CHIP_LIMIT_MOBILE}
          rangeLanes={layout.lanes + tasks.lanes} rangeOverflow={layout.overflow.get(day) ?? 0}
          taskRangeOverflow={tasks.overflow.get(day) ?? 0}
          sourceColorOf={sourceColorOf} onSelect={onSelect} rangeGrip={rangeGrip}
          activeTaskId={rangePreview?.itemKind === 'task' ? rangePreview.id : undefined}
          previewDisabled={previewDisabled} moveMessage={id => moveMessage?.('task', id)} />
      })}
      {layout.segments.map(segment => (
        <AnnotationBar key={segment.item.id} segment={segment} days={days} isDesktop={isDesktop} onSelect={onSelect}
          rangeGrip={rangeGrip} active={rangePreview?.itemKind === 'annotation' && rangePreview.id === segment.item.id}
          moveMessage={moveMessage?.('annotation', segment.item.id)} />
      ))}
      {tasks.segments.map(segment => (
        <CalendarTaskBand key={segment.item.id} segment={segment} week={days} lane={layout.lanes + segment.lane}
          draggable={isDesktop} onOpen={onOpenTask} rangeGrip={rangeGrip}
          active={rangePreview?.itemKind === 'task' && rangePreview.id === segment.item.id}
          moveMessage={moveMessage?.('task', segment.item.id)} />
      ))}
    </div>
  )
}
