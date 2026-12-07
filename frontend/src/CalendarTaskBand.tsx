import { useRef } from 'react'
import { ArrowLeftToLine, ArrowRightToLine, LockKeyhole } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TaskOutcomeBadge } from '@/TaskStatusActions'
import type { CalendarTask } from '@/calendar-scroll'
import type { TaskRange } from '@/calendar-task-ranges'
import { columnAtPointer, type WeekRangeSegment } from '@/calendar-ranges'
import { taskDateRange } from '@/task-ui'
import type { CalendarMoveTarget } from '@/calendar-move'
import { startCalendarDrag, type TaskCalendarIntent } from '@/calendar-drag'

/** A Task-specific item for the shared week lanes. The caller owns lane placement. */
export function CalendarTaskBand({ segment, week, lane, draggable, moveMessage, onOpen, onRequestMove }: {
  segment: WeekRangeSegment<TaskRange>
  week: string[]
  lane: number
  draggable: boolean
  moveMessage?: string
  onOpen: (task: CalendarTask, opener: HTMLElement) => void
  onRequestMove: (target: CalendarMoveTarget, opener: HTMLElement) => void
}) {
  const { item: { task }, firstColumn, lastColumn, continuesBefore, continuesAfter } = segment
  const bodyDay = useRef<string | null>(null)
  const dragged = useRef(false)
  const first = week[firstColumn]
  const last = week[lastColumn]
  const endpoint = (edge: 'start' | 'end', day: string) => (
    <Button type="button" variant="ghost" size="icon-sm" className="size-6 min-h-6 min-w-6 rounded-none"
      aria-label={edge === 'start' ? `Chỉnh ngày bắt đầu của ${task.title}` : `Chỉnh ngày kết thúc của ${task.title}`}
      data-testid={`calendar-task-range-${edge}`}
      draggable={draggable}
      onDragStart={event => {
        dragged.current = true
        startCalendarDrag(event, { kind: 'reschedule-task', taskId: task.id, fromDay: day, intent: edge })
      }}
      onPointerDown={() => { dragged.current = false }}
      onClick={event => {
        if (dragged.current) { dragged.current = false; return }
        onRequestMove({ kind: 'task', item: task, grabbedDay: day, intent: edge }, event.currentTarget)
      }}
    >
      {edge === 'start' ? <ArrowLeftToLine aria-hidden="true" /> : <ArrowRightToLine aria-hidden="true" />}
    </Button>
  )
  return <div data-testid="calendar-task-range" data-task-id={task.id} data-private={task.is_private}
    data-start-continues={continuesBefore} data-end-continues={continuesAfter}
    style={{
      gridColumn: `${firstColumn + 1} / ${lastColumn + 2}`, gridRow: 1,
      marginBlockStart: `calc(1.75rem + ${lane} * var(--calendar-range-step))`,
    }}
    className={cn('z-[1] mx-0.5 flex h-6 min-w-0 items-center gap-0.5 self-start rounded-md border border-primary/25 bg-accent text-accent-foreground',
      continuesBefore && 'rounded-s-none border-s-0', continuesAfter && 'rounded-e-none border-e-0',
      task.is_private && 'border-s-2 border-s-primary')}>
    {!continuesBefore ? endpoint('start', first) : null}
    <Button type="button" variant="ghost" draggable={draggable}
      data-testid="calendar-task-range-body" aria-label={`Mở chi tiết ${task.title}`}
      className={cn('h-auto min-h-6 min-w-0 flex-1 justify-start gap-1 px-1 text-xs',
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
      {task.is_private ? <LockKeyhole aria-label="Riêng tư" className="size-3 shrink-0" /> : null}
      {continuesBefore ? <span aria-label="Tiếp từ ngày trước">‹</span> : null}
      <span className="min-w-0 truncate">{task.title}</span>
      {continuesAfter ? <span aria-label="Còn tiếp">›</span> : null}
    </Button>
    {moveMessage ? <span className="px-1 text-xs" role="status" aria-label={moveMessage}>…</span> : null}
    <TaskOutcomeBadge status={task.status} compact />
    {!continuesAfter ? endpoint('end', last) : null}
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
