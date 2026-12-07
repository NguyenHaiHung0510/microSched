import { useEffect, useId, useRef, useState } from 'react'
import { Check, ChevronDown, Circle, CircleMinus, CircleAlert, CircleDot, RotateCcw } from 'lucide-react'
import { RadioGroup } from 'radix-ui'
import { toast } from 'sonner'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { uuidv7 } from '@/lib/uuidv7'
import { taskRequest } from '@/outbox/adapters'
import { admit, barrier, discardRejected, known, retry } from '@/outbox/core'
import { useOutbox } from '@/outbox/view'
import {
  isTaskOutcome,
  taskOutcomeLabels,
  taskOutcomes,
  type TaskLifecycle,
  type TaskOutcome,
  type TaskStatus,
} from '@/task-ui'

const outcomeIcons = { skipped: CircleMinus, partial: CircleDot, unsatisfactory: CircleAlert }
const calendarOutcomeLabels: Record<TaskOutcome, string> = {
  skipped: 'Không làm',
  partial: 'Một phần',
  unsatisfactory: 'Chưa đạt',
}
const outcomeTints: Record<TaskOutcome, string> = {
  skipped: 'bg-muted text-muted-foreground',
  partial: 'bg-warn-bg text-warn',
  unsatisfactory: 'bg-bad-bg text-bad',
}

export function TaskOutcomeBadge({ status, iconOnly = false }: { status: TaskStatus; iconOnly?: boolean }) {
  if (!isTaskOutcome(status)) return null
  const Icon = outcomeIcons[status]
  const label = taskOutcomeLabels[status]
  if (iconOnly) return <span role="img" aria-label={label} title={label}
    data-testid="calendar-task-outcome" data-task-outcome={status}
    className={`flex size-4 shrink-0 items-center justify-center rounded-sm ${outcomeTints[status]}`}>
    <Icon aria-hidden="true" className="size-3" />
  </span>
  return <Badge variant="outline" className="max-w-full gap-1 text-xs" title={label}>
    <Icon aria-hidden="true" className="shrink-0" />
    {label}
  </Badge>
}

function useTaskAction(task: TaskLifecycle) {
  const { rows, context } = useOutbox()
  const sending = useRef(false)
  const [admitting, setAdmitting] = useState(false)
  const aggregate = 'task:' + task.id
  const row = rows.find(command => command.aggregate === aggregate && command.principal === context.principal
    && (command.kind === 'task.transition' || command.kind === 'task.update' && 'status' in JSON.parse(command.payload)))
  async function change(target: TaskStatus, explicit = false) {
    if (sending.current || row || target === task.status) return
    sending.current = true
    setAdmitting(true)
    try {
      if (explicit || task.status_transition_required || isTaskOutcome(task.status)) {
        if (typeof task.version !== 'number') throw Error('Tải lại task để xác minh phiên bản trước khi đổi trạng thái.')
        if (isTaskOutcome(target) && context.taskOutcomesEnabled !== true) throw Error('Kết quả khác đang tắt trên máy chủ.')
        await barrier(aggregate)
        const current = known('task', task.id)
        if (typeof current?.version === 'number' && current.version > task.version)
          throw Error('Task đã thay đổi. Tải lại trước khi tiếp tục.')
        await admit('task.transition', task.id, task.id, {
          operation_id: uuidv7(), target, expected_version: task.version,
        })
      } else {
        await taskRequest(`/api/tasks/${task.id}`, { method: 'PATCH', body: JSON.stringify({ status: target }) })
      }
    } catch (error) {
      toast.error(error instanceof Error ? error.message : 'Chưa lưu thay đổi trạng thái.')
    } finally {
      sending.current = false
      setAdmitting(false)
    }
  }
  return { row, change, disabled: admitting || Boolean(row), outcomesAvailable: context.taskOutcomesEnabled === true }
}

export function TaskStatusToggle({ task, testId, className, disabled = false }: {
  task: TaskLifecycle; testId: string; className?: string; disabled?: boolean
}) {
  const action = useTaskAction(task)
  if (isTaskOutcome(task.status)) return null
  return <Checkbox
    data-testid={testId} className={className} checked={task.status === 'completed'}
    disabled={disabled || action.disabled}
    aria-label={task.status === 'completed' ? `Mở lại ${task.title}` : `Đánh dấu ${task.title} hoàn thành`}
    onClick={event => event.stopPropagation()}
    onCheckedChange={checked => void action.change(checked === true ? 'completed' : 'open')}
  />
}

export function TaskStatusActions({ task }: { task: TaskLifecycle }) {
  const action = useTaskAction(task)
  const [expanded, setExpanded] = useState(false)
  const [target, setTarget] = useState<TaskOutcome | ''>('')
  const optionsId = useId()
  const optionsRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (expanded) optionsRef.current?.scrollIntoView({ block: 'nearest' })
  }, [expanded])

  return <div className="space-y-2" data-testid="task-status-actions">
    {task.status === 'open' ? (
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={action.disabled}
          onClick={() => void action.change('completed')}>Đánh dấu hoàn thành</Button>
        <Button type="button" variant="outline" className="min-h-11" disabled={action.disabled}
          aria-expanded={expanded} aria-controls={optionsId} onClick={() => setExpanded(!expanded)}>
          Kết thúc với kết quả khác…
        </Button>
      </div>
    ) : (
      <Button type="button" variant="outline" className="min-h-11" disabled={action.disabled}
        onClick={() => void action.change('open', task.status_transition_required || isTaskOutcome(task.status))}>
        Mở lại task
      </Button>
    )}
    {expanded && task.status === 'open' ? (
      <div id={optionsId} ref={optionsRef} className="space-y-2">
        {action.outcomesAvailable ? (
          <>
            <div role="group" aria-label="Kết quả kết thúc task" className="grid grid-cols-2 gap-2 sm:grid-cols-3">
              {taskOutcomes.map((outcome) => {
                const selected = target === outcome
                const Icon = selected ? Check : outcomeIcons[outcome]
                return (
                  <Button
                    key={outcome}
                    type="button"
                    size="lg"
                    variant={selected ? 'selected' : 'outline'}
                    aria-pressed={selected}
                    className="h-auto min-w-0 justify-start whitespace-normal py-2 text-left"
                    disabled={action.disabled}
                    onClick={() => setTarget(outcome)}
                  >
                    <Icon aria-hidden="true" data-icon="inline-start" />
                    {taskOutcomeLabels[outcome]}
                  </Button>
                )
              })}
            </div>
            <Button
              type="button"
              size="lg"
              disabled={!target || action.disabled}
              onClick={() => { if (target) void action.change(target, true) }}
            >
              Lưu kết quả
            </Button>
          </>
        ) : (
          <p role="status" className="text-sm text-muted-foreground">Kết quả khác chưa được bật. Kết nối để kiểm tra trạng thái máy chủ.</p>
        )}
      </div>
    ) : null}
    <TaskStatusFeedback row={action.row} />
  </div>
}

function TaskStatusFeedback({ row }: { row: ReturnType<typeof useTaskAction>['row'] }) {
  return row ? <div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
      <span className={row.state === 'rejected' ? 'text-bad' : 'text-muted-foreground'}>
        {row.reason || (row.state === 'sending' ? 'Đang gửi trạng thái…' : 'Trạng thái đang chờ đồng bộ…')}
      </span>
      {row.state === 'unknown' ? <Button type="button" size="sm" variant="outline"
        onClick={() => void retry().catch(() => toast.error('Chưa đọc được hàng đợi.'))}>Thử đồng bộ lại</Button> : null}
      {row.state === 'rejected' ? <Button type="button" size="sm" variant="outline"
        onClick={() => void discardRejected(row.id).catch(() => toast.error('Chưa bỏ được thao tác.'))}>Bỏ yêu cầu</Button> : null}
    </div> : null
}

export function CalendarTaskStatus({ status }: { status: TaskStatus }) {
  if (isTaskOutcome(status)) return <TaskOutcomeBadge status={status} />
  const Icon = status === 'completed' ? Check : Circle
  return <Badge variant="outline" className="gap-1 text-xs">
    <Icon aria-hidden="true" />
    {status === 'completed' ? 'Hoàn thành' : 'Đang mở'}
  </Badge>
}

export function CalendarTaskStatusActions({ task, disabled = false }: {
  task: TaskLifecycle
  disabled?: boolean
}) {
  const action = useTaskAction(task)
  const [outcomeOpen, setOutcomeOpen] = useState(false)
  const [target, setTarget] = useState<TaskOutcome | ''>('')
  const outcomeTrigger = useRef<HTMLButtonElement>(null)
  const status = useRef<HTMLDivElement>(null)
  const open = task.status === 'open'
  const blocked = disabled || action.disabled

  return (
    <div className="space-y-2" data-testid="task-status-actions">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
        <div ref={status} tabIndex={-1}>
          <CalendarTaskStatus status={task.status} />
        </div>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="outline" className="min-h-11 bg-card" disabled={blocked} onClick={() => {
            if (open) void action.change('completed')
            else void action.change('open', task.status_transition_required || isTaskOutcome(task.status))
          }}>
            {open ? <Check aria-hidden="true" /> : <RotateCcw aria-hidden="true" />}
            {open ? 'Hoàn thành' : 'Mở lại'}
          </Button>
          {open ? (
            <Button ref={outcomeTrigger} type="button" variant="outline" className="min-h-11 bg-card" disabled={blocked}
              aria-haspopup="dialog" onClick={() => { setTarget(''); setOutcomeOpen(true) }}>
              Kết quả khác<ChevronDown aria-hidden="true" />
            </Button>
          ) : null}
        </div>
      </div>
      <TaskStatusFeedback row={action.row} />
      <Dialog open={outcomeOpen} onOpenChange={setOutcomeOpen}>
        <DialogContent
          className="max-h-[85dvh] overflow-y-auto max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-md"
          onCloseAutoFocus={event => {
            event.preventDefault()
            const trigger = outcomeTrigger.current
            if (trigger && !trigger.disabled) trigger.focus()
            else status.current?.focus()
          }}
        >
          <DialogHeader className="pr-10">
            <DialogTitle>Chọn kết quả</DialogTitle>
            <DialogDescription className="sr-only">Lưu kết quả của task.</DialogDescription>
          </DialogHeader>
          {action.outcomesAvailable ? (
            <RadioGroup.Root value={target} onValueChange={value => setTarget(value as TaskOutcome)}
              aria-label="Kết quả kết thúc task" className="grid divide-y rounded-lg border">
              {taskOutcomes.map(outcome => {
                const Icon = outcomeIcons[outcome]
                return (
                  <RadioGroup.Item
                    key={outcome}
                    value={outcome}
                    disabled={blocked || !open}
                    className="flex min-h-11 w-full items-center gap-3 px-3 py-2 text-left text-sm font-semibold outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring data-[state=checked]:bg-accent data-[state=checked]:text-accent-foreground disabled:opacity-50"
                  >
                    <Icon aria-hidden="true" className="size-5 shrink-0" />
                    <span className="flex-1">{calendarOutcomeLabels[outcome]}</span>
                    <span aria-hidden="true" className="grid size-5 shrink-0 place-items-center rounded-full border border-input">
                      <RadioGroup.Indicator className="size-3 rounded-full bg-primary" />
                    </span>
                  </RadioGroup.Item>
                )
              })}
            </RadioGroup.Root>
          ) : (
            <p role="status" className="text-sm text-muted-foreground">Kết quả khác chưa được bật. Kết nối để kiểm tra trạng thái máy chủ.</p>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="lg" variant="outline" onClick={() => setOutcomeOpen(false)}>Huỷ</Button>
            <Button type="button" size="lg" disabled={!target || blocked || !open || !action.outcomesAvailable}
              onClick={() => {
                if (!target) return
                setOutcomeOpen(false)
                void action.change(target, true)
              }}>
              Lưu kết quả
            </Button>
          </div>
        </DialogContent>
      </Dialog>
    </div>
  )
}
