import { useEffect, useId, useRef, useState } from 'react'
import { formatFullVietnameseDate } from '@/calendar-scroll'
import { formatVietnamTime } from '@/calendar-ui'
import {
  calendarScheduleDates, isSameCalendarPosition, planCalendarMove, validMoveDay,
  type CalendarMoveDestination, type CalendarMoveOperation, type CalendarMoveTarget,
} from '@/calendar-move'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { taskDateRange } from '@/task-ui'

export function CalendarMoveDialog({ target, opener, onMove, onClose }: {
  target: CalendarMoveTarget
  opener: HTMLElement | null
  onMove: (destination: CalendarMoveDestination) => Promise<void>
  onClose: () => void
}) {
  const [day, setDay] = useState(target.grabbedDay)
  const [range, setRange] = useState(() => calendarScheduleDates(target.item) ?? {
    starts_on: target.grabbedDay, ends_on: target.grabbedDay,
  })
  const [message, setMessage] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const submitting = useRef(false)
  const input = useRef<HTMLInputElement>(null)
  const progress = useRef<HTMLParagraphElement>(null)
  const errorId = useId()
  useEffect(() => { if (message) input.current?.focus() }, [message])
  useEffect(() => { if (pending) progress.current?.focus({ preventScroll: true }) }, [pending])
  const editRange = target.intent === 'range'
  const destination = editRange ? range : day
  const valid = editRange ? [range.starts_on, range.ends_on].every(validMoveDay) : validMoveDay(day)
  let plan: CalendarMoveOperation | undefined
  let planError: string | undefined
  if (valid) {
    try { plan = planCalendarMove(target, destination) }
    catch (error) { planError = error instanceof Error ? error.message : 'Chọn ngày hợp lệ.' }
  }
  const dates = plan?.kind === 'annotation' ? plan.after : null
  const schedule = plan?.kind === 'task' ? plan.after : null
  const taskDays = schedule && taskDateRange(schedule)
  const intent = target.intent
  const label = editRange ? 'Chỉnh khoảng ngày' : intent === 'copy' ? 'Nhân bản sang ngày…'
    : intent === 'start' ? 'Chỉnh ngày bắt đầu' : intent === 'end' ? 'Chỉnh ngày kết thúc' : 'Chuyển ngày'
  const unchangedRange = editRange && (!plan || isSameCalendarPosition(plan))

  async function submit() {
    if (!valid || planError) {
      setMessage(planError ?? 'Chọn ngày hợp lệ.')
      input.current?.focus()
      return
    }
    if (submitting.current || unchangedRange) return
    submitting.current = true
    setPending(true)
    setMessage(null)
    try {
      await onMove(destination)
      onClose()
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Không thể chuyển ngày.')
    } finally {
      submitting.current = false
      setPending(false)
    }
  }
  function requestClose() {
    if (!submitting.current) onClose()
  }

  return <Dialog open onOpenChange={open => { if (!open) requestClose() }}>
    <DialogContent data-testid="calendar-move-dialog" className="max-h-[85dvh] overflow-y-auto overscroll-contain max-sm:bottom-0 max-sm:left-0 max-sm:top-auto max-sm:max-w-none max-sm:translate-x-0 max-sm:translate-y-0 max-sm:rounded-b-none sm:max-w-md"
      showCloseButton={!pending}
      onEscapeKeyDown={event => { if (submitting.current) event.preventDefault() }}
      onInteractOutside={event => { if (submitting.current) event.preventDefault() }}
      onCloseAutoFocus={event => {
        const focus = opener?.isConnected ? opener : document.querySelector<HTMLButtonElement>(
          `[data-testid="calendar-day-cell"][data-day="${target.grabbedDay}"] [data-testid="calendar-day-open"], [data-testid="calendar-agenda-day-button"][data-day="${target.grabbedDay}"]`,
        )
        if (focus) {
          event.preventDefault()
          focus.focus({ preventScroll: true })
        }
      }}>
      <DialogHeader className="pr-10">
        <DialogTitle>{label}</DialogTitle>
        <DialogDescription>{editRange ? 'Chọn ngày bắt đầu và ngày kết thúc. Hai ngày có thể trùng nhau.'
          : intent === 'copy' ? 'Tạo task mở ở ngày mới với checklist chưa đánh dấu.'
          : intent === 'start' || intent === 'end' ? 'Chọn ngày cho đầu khoảng này.'
          : target.kind === 'task' ? 'Giữ lịch và giờ của việc theo cùng độ dời.'
          : 'Giữ nguyên độ dài dấu ngày; ngày đang chọn được chuyển tới ngày mới.'}</DialogDescription>
      </DialogHeader>
      <p className="min-w-0 break-words text-sm font-bold [overflow-wrap:anywhere]">{target.kind === 'task' ? target.item.title : target.item.label}</p>
      <form className="space-y-4" onSubmit={event => {
        event.preventDefault()
        void submit()
      }}>
        {editRange ? <div className="grid gap-3 sm:grid-cols-2">
          <label className="min-w-0 space-y-1.5 text-sm font-semibold">
            <span>Ngày bắt đầu</span>
            <Input ref={input} name="calendar-range-start" autoComplete="off" type="date" required value={range.starts_on}
              disabled={pending} className="h-11 bg-card"
              aria-invalid={Boolean(message || planError) || undefined} aria-describedby={message || planError ? errorId : undefined}
              onChange={event => { setRange({ ...range, starts_on: event.target.value }); setMessage(null) }} />
          </label>
          <label className="min-w-0 space-y-1.5 text-sm font-semibold">
            <span>Ngày kết thúc</span>
            <Input name="calendar-range-end" autoComplete="off" type="date" required value={range.ends_on}
              disabled={pending} className="h-11 bg-card"
              aria-invalid={Boolean(message || planError) || undefined} aria-describedby={message || planError ? errorId : undefined}
              onChange={event => { setRange({ ...range, ends_on: event.target.value }); setMessage(null) }} />
          </label>
        </div> : <label className="block space-y-1.5 text-sm font-semibold">
          <span>{target.kind === 'annotation' ? 'Chuyển ngày đã chọn tới' : 'Ngày mới'}</span>
          <Input ref={input} name="calendar-move-day" autoComplete="off" type="date" required value={day} disabled={pending} className="h-11 bg-card"
            aria-invalid={Boolean(message) || undefined} aria-describedby={message ? errorId : undefined}
            onChange={event => { setDay(event.target.value); setMessage(null) }} />
        </label>}
        {dates ? <p data-testid="calendar-move-preview" className="break-words rounded-lg bg-accent p-3 text-sm">
          {editRange ? '' : 'Sau khi chuyển: '}{formatFullVietnameseDate(dates.starts_on)}
          {!editRange || dates.ends_on !== dates.starts_on ? ` – ${formatFullVietnameseDate(dates.ends_on)}` : ''}
          {' · '}{(Date.parse(dates.ends_on) - Date.parse(dates.starts_on)) / 86400000 + 1} ngày
        </p> : taskDays ? <p data-testid="calendar-move-preview" className="break-words rounded-lg bg-ok-bg p-3 text-sm font-semibold">
          <span className="mb-1 block text-xs font-normal">Lịch sau khi lưu</span>
          {formatFullVietnameseDate(taskDays.starts_on)}
          {taskDays.ends_on !== taskDays.starts_on ? ` – ${formatFullVietnameseDate(taskDays.ends_on)}` : ''}
          {schedule?.due_at ? ` · ${formatVietnamTime({ starts_at: schedule.due_at, ends_at: schedule.due_at, all_day: false }).split('–')[0]}` : ''}
        </p> : null}
        {message || editRange && planError ? <p id={errorId} data-testid="calendar-move-error" role="alert" className="break-words text-sm text-bad">
          {message ?? planError}
        </p> : null}
        {pending ? <p ref={progress} tabIndex={-1} role="status" className="text-xs text-muted-foreground">
          Đang xử lý lần chuyển. Xem trạng thái sau khi đóng trong Hàng đợi gửi.
        </p> : null}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" className="min-h-11" onClick={requestClose} disabled={pending}>Huỷ</Button>
          <Button type="submit" className="min-h-11" disabled={pending || unchangedRange ||
            target.kind === 'task' && (Boolean(planError) || !editRange && day === target.grabbedDay)}>
            {pending ? 'Đang xác minh…' : editRange ? 'Lưu khoảng ngày' : label}
          </Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>
}
