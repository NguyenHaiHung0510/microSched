import { useEffect, useId, useRef, useState } from 'react'
import { Check, CircleMinus, CircleAlert, CircleDot } from 'lucide-react'
import { toast } from 'sonner'

import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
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
  const row = action.row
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
    {row ? <div className="flex flex-wrap items-center gap-2 text-sm" aria-live="polite">
      <span className={row.state === 'rejected' ? 'text-bad' : 'text-muted-foreground'}>
        {row.reason || (row.state === 'sending' ? 'Đang gửi trạng thái…' : 'Trạng thái đang chờ đồng bộ…')}
      </span>
      {row.state === 'unknown' ? <Button type="button" size="sm" variant="outline"
        onClick={() => void retry().catch(() => toast.error('Chưa đọc được hàng đợi.'))}>Thử đồng bộ lại</Button> : null}
      {row.state === 'rejected' ? <Button type="button" size="sm" variant="outline"
        onClick={() => void discardRejected(row.id).catch(() => toast.error('Chưa bỏ được thao tác.'))}>Bỏ yêu cầu</Button> : null}
    </div> : null}
  </div>
}
