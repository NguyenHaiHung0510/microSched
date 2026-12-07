import { useRef } from 'react'
import { LockKeyhole } from 'lucide-react'
import { CalendarRangeGrip } from '@/CalendarRangeGrip'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TaskOutcomeBadge } from '@/TaskStatusActions'
import type { CalendarTask } from '@/calendar-scroll'
import type { TaskRange } from '@/calendar-task-ranges'
import { columnAtPointer, type WeekRangeSegment } from '@/calendar-ranges'
import { isTaskOutcome, taskDateRange } from '@/task-ui'
import type { CalendarMoveTarget, TaskCalendarIntent } from '@/calendar-move'
import { startCalendarDrag, type CalendarGripActions } from '@/calendar-drag'

/** A Task-specific item for the shared week lanes. The caller owns lane placement. */
export function CalendarTaskBand({ segment, week, lane, draggable, onOpen, rangeGrip, active }: {
  segment: WeekRangeSegment<TaskRange>
  week: string[]
  lane: number
  draggable: boolean
  onOpen: (task: CalendarTask, opener: HTMLElement) => void
  rangeGrip: CalendarGripActions
  active: boolean
}) {
  const { item: { task }, firstColumn, lastColumn, continuesBefore, continuesAfter } = segment
  const bodyDay = useRef<string | null>(null)
  const dragged = useRef(false)
  const first = week[firstColumn]
  const outcome = isTaskOutcome(task.status) ? task.status : undefined

  return <div data-testid="calendar-task-range" data-task-id={task.id} data-private={task.is_private}
    data-start-continues={continuesBefore} data-end-continues={continuesAfter}
    data-calendar-range-active={active || undefined}
    data-calendar-outcome={outcome}
    style={{
      gridColumn: `${firstColumn + 1} / ${lastColumn + 2}`, gridRow: 1,
      marginBlockStart: `calc(1.75rem + ${lane} * var(--calendar-range-step))`,
    }}
    className={cn('z-[1] mx-0.5 flex h-6 min-w-0 items-center self-start rounded-md sm:gap-0.5 border border-primary/25',
      outcome ? 'bg-(--calendar-outcome-bg) text-card-foreground' : 'bg-accent text-accent-foreground',
      continuesBefore && 'rounded-s-none border-s-0', continuesAfter && 'rounded-e-none border-e-0',
      task.is_private && 'border-s-2 border-s-primary', active && 'ring-2 ring-primary')}>
    {!continuesBefore ? <CalendarRangeGrip title={task.title} draggable={draggable} actions={rangeGrip}
      source={{ itemKind: 'task', id: task.id, day: first }} /> : null}
    <Button type="button" variant="ghost" draggable={draggable}
      data-testid="calendar-task-range-body" aria-label={`Mở chi tiết ${task.title}`}
      className={cn('h-auto min-h-6 min-w-0 flex-1 justify-start gap-0 px-0 text-xs sm:gap-1 sm:px-1',
        draggable && 'cursor-grab active:cursor-grabbing', task.status === 'completed' && 'line-through')}
      onPointerDown={event => {
        dragged.current = false
        const bounds = (event.currentTarget.parentElement ?? event.currentTarget).getBoundingClientRect()
        const offset = columnAtPointer(event.clientX, bounds, lastColumn - firstColumn + 1)
        bodyDay.current = week[firstColumn + offset]
      }}
      onDragStart={event => {
        dragged.current = true
        startCalendarDrag(event, { kind: 'reschedule-task', taskId: task.id, fromDay: bodyDay.current ?? first })
      }}
      onDragEnd={() => { bodyDay.current = null }}
      onClick={event => {
        if (dragged.current && event.detail !== 0) { dragged.current = false; return }
        onOpen(task, event.currentTarget)
      }}>
      {task.is_private ? <LockKeyhole aria-label="Riêng tư" className="size-3 shrink-0 text-primary" /> : null}
      {continuesBefore ? <span aria-label="Tiếp từ ngày trước">‹</span> : null}
      <span className="min-w-0 truncate">{task.title}</span>
      {continuesAfter ? <span aria-label="Còn tiếp">›</span> : null}
    </Button>
    <TaskOutcomeBadge status={task.status} iconOnly />
  </div>
}

/** Keyboard and touch equivalents for every drag intent, including a single day. */
export function CalendarTaskDateControls({ task, anchorDay, onRequestMove }: {
  task: CalendarTask
  anchorDay?: string
  onRequestMove: (target: CalendarMoveTarget, opener: HTMLElement) => void
}) {
  const range = taskDateRange(task)
  if (!range) return null
  const grabbedDay = anchorDay && anchorDay >= range.starts_on && anchorDay <= range.ends_on ? anchorDay : range.starts_on
  const open = (intent: TaskCalendarIntent, day: string, opener: HTMLElement) =>
    onRequestMove({ kind: 'task', item: task, grabbedDay: day, intent }, opener)
  return <div className="flex flex-wrap gap-2" role="group" aria-label="Thao tác lịch của task">
    <Button type="button" variant="outline" className="min-h-11" onClick={event => open('move', grabbedDay, event.currentTarget)}>Chuyển ngày</Button>
    <Button type="button" variant="outline" className="min-h-11" onClick={event => open('start', range.starts_on, event.currentTarget)}>Chỉnh ngày bắt đầu</Button>
    <Button type="button" variant="outline" className="min-h-11" onClick={event => open('end', range.ends_on, event.currentTarget)}>Chỉnh ngày kết thúc</Button>
    <Button type="button" variant="outline" className="min-h-11" onClick={event => open('copy', grabbedDay, event.currentTarget)}>Nhân bản sang ngày…</Button>
  </div>
}
