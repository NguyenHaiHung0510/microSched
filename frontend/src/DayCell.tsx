import { useRef, useState } from 'react'
import { LockKeyhole } from 'lucide-react'

import { startCalendarDrag, type CalendarGripActions } from '@/calendar-drag'
import { CalendarRangeGrip } from '@/CalendarRangeGrip'
import { formatVietnamTime, sourceColorToken, sourceTone, type CalendarEvent } from '@/calendar-ui'
import { formatFullVietnameseDate, mergeDayChips, type TaskSummary } from '@/calendar-scroll'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { TaskPreview } from '@/TaskPreview'
import { TaskOutcomeBadge, TaskStatusToggle } from '@/TaskStatusActions'
import { isTaskOutcome } from '@/task-ui'

function TaskChip({ task, day, isDesktop, onSelect, previewDisabled, moveMessage, rangeGrip, active }: {
  task: TaskSummary
  day: string
  onSelect: (day: string, opener: HTMLElement) => void
  isDesktop: boolean
  previewDisabled: boolean
  moveMessage?: string
  rangeGrip: CalendarGripActions
  active: boolean
}) {
  const [dragging, setDragging] = useState(false)
  const didDrag = useRef(false)
  const completed = task.status === 'completed'
  const alternateOutcome = isTaskOutcome(task.status)
  return (
    <div
      data-testid="calendar-day-chip-task"
      data-task-id={task.id}
      data-private={task.is_private ?? false}
      data-calendar-range-active={active || undefined}
      className={cn(
        'pointer-events-auto group flex items-start rounded-sm border border-dashed border-input bg-card/60 text-xs font-semibold text-secondary-foreground hover:border-primary',
        !isDesktop && '-mx-0.5',
        !isDesktop && alternateOutcome && 'grid grid-cols-[1.5rem_minmax(0,1fr)]',
        task.is_private && 'border-s-2 border-s-primary bg-brand-50',
        active && 'ring-2 ring-primary',
      )}
    >
      <CalendarRangeGrip title={task.title} draggable={isDesktop} actions={rangeGrip}
        source={{ itemKind: 'task', id: task.id, day }} />
      <TaskPreview task={task} disabled={!isDesktop || previewDisabled || dragging}>
        <Button
          type="button"
          variant="ghost"
          data-testid="calendar-task-title"
          aria-label={`Mở chi tiết ${task.title}`}
          draggable={isDesktop}
          onPointerDown={() => { didDrag.current = false }}
          onDragStart={event => {
            didDrag.current = true
            setDragging(true)
            startCalendarDrag(event, { kind: 'reschedule-task', taskId: task.id, fromDay: day })
          }}
          onDragEnd={() => setDragging(false)}
          onClick={event => {
            if (event.detail === 0 || !didDrag.current) onSelect(day, event.currentTarget)
          }}
          className={cn('h-auto min-h-6 min-w-0 flex-1 flex-col items-start gap-0 rounded-sm px-0 py-0.5 text-left text-xs font-semibold sm:px-1',
            isDesktop && 'cursor-grab active:cursor-grabbing')}
        >
          <span className={cn('w-full leading-4', isDesktop
            ? 'line-clamp-2 whitespace-normal [overflow-wrap:anywhere]' : 'truncate', completed && 'line-through')}>
            {task.is_private ? <LockKeyhole aria-label="Riêng tư" role="img" className="mr-1 inline size-3 text-primary" /> : null}
            {task.title}
          </span>
          {moveMessage ? <span role="status" className="w-full truncate text-xs">{moveMessage}</span> : null}
        </Button>
      </TaskPreview>
      {isDesktop ? <TaskStatusToggle task={{ ...task, is_private: task.is_private ?? false }} testId="calendar-chip-task-toggle"
        className="size-6 shrink-0 rounded-sm after:inset-0" /> : null}
      {alternateOutcome ? <span className={cn('self-center', !isDesktop && 'col-start-1 justify-self-center pb-px')}>
        <TaskOutcomeBadge status={task.status} iconOnly />
      </span> : null}
    </div>
  )
}

export function DayCell({
  day, column, isToday, isDesktop, isDragOver, events, tasks, chipLimit, rangeLanes, rangeOverflow, taskRangeOverflow,
  sourceColorOf, onSelect, previewDisabled, moveMessage, rangeGrip, activeTaskId, rangePreview,
}: {
  day: string
  column: number
  isToday: boolean
  isDesktop: boolean
  isDragOver: boolean
  events: CalendarEvent[]
  tasks: TaskSummary[]
  chipLimit: number
  rangeLanes: number
  rangeOverflow: number
  taskRangeOverflow: number
  sourceColorOf: (sourceId: string) => string | null
  onSelect: (day: string, opener: HTMLElement) => void
  previewDisabled: boolean
  moveMessage?: (id: string) => string | undefined
  rangeGrip: CalendarGripActions
  activeTaskId?: string
  rangePreview?: 'original' | 'extension'
}) {
  const merged = mergeDayChips(events, tasks, chipLimit)
  const dateLabel = formatFullVietnameseDate(day)

  return (
    <div
      data-testid="calendar-day-cell"
      data-day={day}
      data-calendar-drop-target={isDragOver || undefined}
      data-calendar-range-preview={rangePreview}
      style={{ gridColumn: column + 1, gridRow: 1 }}
      className={cn(
        'relative min-h-16 min-w-0 rounded-lg border p-1 sm:min-h-24 md:min-h-28',
        isToday ? 'border-primary bg-accent' : 'border-transparent',
        rangePreview === 'original' && 'bg-primary/15',
        rangePreview === 'extension' && 'bg-primary/5',
        isDragOver && 'border-primary bg-primary/10 ring-2 ring-primary/40 ring-inset',
      )}
    >
      <Button
        type="button"
        data-testid="calendar-day-open"
        aria-label={dateLabel}
        aria-current={isToday ? 'date' : undefined}
        variant="ghost"
        onClick={event => onSelect(day, event.currentTarget)}
        className="absolute inset-0 h-full w-full items-start justify-start rounded-lg border-0 p-1"
      >
        <span data-testid="calendar-day-number" className={cn('text-sm leading-5 font-bold', isToday && 'text-accent-foreground')}>
          {Number(day.slice(8, 10))}
        </span>
      </Button>
      <div className="pointer-events-none relative flex flex-col gap-0.5">
        <div aria-hidden="true" className="h-5" />
        {rangeLanes > 0 ? <div aria-hidden="true" style={{ blockSize: `calc(${rangeLanes} * var(--calendar-range-step))` }} /> : null}
        <div
          className="flex min-w-0 flex-col gap-0.5"
        >
          {rangeOverflow > 0 ? (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              data-testid="calendar-annotation-overflow"
              aria-label={`Xem thêm ${rangeOverflow} dấu ngày · ${dateLabel}`}
              onClick={event => onSelect(day, event.currentTarget)}
              className="pointer-events-auto h-6 w-fit max-w-full self-start px-1 text-muted-foreground"
            >
              +{rangeOverflow}
            </Button>
          ) : null}
          {taskRangeOverflow > 0 ? (
            <Button type="button" variant="ghost" size="xs" data-testid="calendar-task-range-overflow"
              aria-label={`Xem thêm ${taskRangeOverflow} task · ${dateLabel}`}
              onClick={event => onSelect(day,event.currentTarget)}
              className="pointer-events-auto h-6 w-fit max-w-full self-start px-1 text-muted-foreground">
              +{taskRangeOverflow} task
            </Button>
          ) : null}
          {merged.chips.map(chip => {
            if (chip.kind === 'event') {
              const event = chip.event
              const color = sourceColorOf(event.source_id)
              return (
                <span
                  data-testid="calendar-day-chip-event"
                  key={event.id}
                  title={event.location ? `${event.title} · ${event.location}` : event.title}
                  style={{ ...sourceTone(color), borderInlineStartColor: sourceColorToken(color) }}
                  className={cn('rounded-sm border-s-2 bg-muted px-1 py-px text-xs font-bold',
                    isDesktop ? 'line-clamp-2 whitespace-normal [overflow-wrap:anywhere] leading-4' : 'block truncate')}
                >
                  {!event.all_day && isDesktop ? <span className="mr-1 font-semibold">{formatVietnamTime(event).split('–')[0]}</span> : null}
                  {event.title}
                </span>
              )
            }
            const task = chip.task
            return <TaskChip key={task.id} task={task} day={day} isDesktop={isDesktop} onSelect={onSelect}
              previewDisabled={previewDisabled} moveMessage={moveMessage?.(task.id)}
              rangeGrip={rangeGrip} active={activeTaskId === task.id} />
          })}
          {merged.overflow > 0 ? (
            <span data-testid="calendar-day-overflow" className="px-1 text-xs font-semibold text-muted-foreground">
              +{merged.overflow}
            </span>
          ) : null}
        </div>
      </div>
    </div>
  )
}
