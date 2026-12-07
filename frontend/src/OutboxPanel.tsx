import { useEffect, useId, useRef, useState } from 'react'
import { Activity, CalendarDays, CloudUpload, ListTodo, RefreshCw } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogTrigger } from '@/components/ui/dialog'
import { formatShortVietnamDate } from '@/calendar-scroll'
import type { CalendarMoveOperation } from '@/calendar-move'
import { duplicateSource } from '@/outbox/task-contract'
import { taskDateRange } from '@/task-ui'
import { useCalendarMove } from '@/use-calendar-move'
import {
  canRetryPrivateSchedule, discardRejected, effectivePrivate, known, loadPrivateScheduleTargets,
  retry, retryPrivateSchedule, unlocked,
} from '@/outbox/core'
import { useOutbox } from '@/outbox/view'
import { snapshotAt } from '@/outbox/public-cache'
import type { Command, Fields } from '@/outbox/protocol'

type CalendarMovement = ReturnType<typeof useCalendarMove>
type PendingMove = CalendarMovement['pending'][number]
type CalendarNotice = CalendarMovement['notices'][number]

function calendarMoveDate(position: CalendarMoveOperation['after']): string {
  const range = 'ends_on' in position ? position : taskDateRange(position)
  if (!range) return 'Không có hạn'
  const start = formatShortVietnamDate(range.starts_on)
  return range.starts_on === range.ends_on ? start : `${start} – ${formatShortVietnamDate(range.ends_on)}`
}

function moveWriteKey(move: PendingMove | CalendarNotice): string | undefined {
  if (move.commandId) return `schedule:${move.commandId}`
  if (move.copyId) return `copy:${move.copyId}`
}

function rowWriteKey(row: Command): string | undefined {
  if (row.invalid) return
  if (row.kind === 'task.schedule') return `schedule:${row.id}`
  if (duplicateSource(row)) return `copy:${row.entity}`
}

function CalendarRecovery({ move, movement, linked = false }: {
  move: PendingMove; movement: CalendarMovement; linked?: boolean
}) {
  const { kind, id, destination, status, dismissible, blocked, queued, retryAnnotation, retryWrite, confirmationSource } = move
  return <div data-testid="calendar-move-recovery" className="space-y-2">
    <p role="status" className="break-words text-sm text-muted-foreground">
      {calendarMoveDate(destination)} · {status.message}
    </p>
    {confirmationSource && <p className="text-sm text-muted-foreground">Ngày đã đọc lại: {calendarMoveDate(confirmationSource)}</p>}
    {move.error && <p role="alert" className="break-words text-sm text-bad">{move.error}</p>}
    {queued && <p className="text-sm text-muted-foreground">Đích chưa gửi chỉ được giữ trong tab này.</p>}
    <div className="flex flex-wrap gap-2">
      {confirmationSource && <Button type="button" variant="outline" size="lg" onClick={() => void movement.confirm(kind, id)}>
        Xác nhận gửi đích
      </Button>}
      {status.canCheck && <Button type="button" variant="outline" size="lg" onClick={() => movement.check(kind, id)}>
        {retryWrite ? 'Thử gửi đích' : 'Kiểm tra lại'}
      </Button>}
      {retryAnnotation && <Button type="button" variant="outline" size="lg" onClick={() => movement.check(kind, id, true)}>
        Thử gửi lại dấu ngày
      </Button>}
      {dismissible && <Button type="button" variant="ghost" size="lg" onClick={() => movement.dismiss(kind, id)}>
        {queued || blocked ? 'Bỏ đích chưa gửi' : 'Dừng theo dõi'}
      </Button>}
    </div>
    {dismissible && !queued && !blocked && !linked && <p className="text-xs text-muted-foreground">
      Lần chuyển đã gửi vẫn có thể hoàn tất sau khi dừng theo dõi.
    </p>}
  </div>
}

export function OutboxPanel() {
  const state=useOutbox(),[open,setOpen]=useState(false),[discard,setDiscard]=useState<string|null>(null),[error,setError]=useState('')
  const movement = useCalendarMove()
  const trigger = useRef<HTMLButtonElement>(null)
  const title = useRef<HTMLHeadingElement>(null)
  const statusId = useId()
  const [retrying, setRetrying] = useState<string | null>(null)
  const rows=state.rows.filter(r => r.principal===state.context.principal)
  const pendingWrites = new Map(movement.pending.map(move => [moveWriteKey(move), move]))
  const noticeWrites = new Map(movement.notices.map(notice => [moveWriteKey(notice), notice]))
  const durableKeys = new Set(rows.map(rowWriteKey).filter(id => id !== undefined))
  const hasActivity = rows.length > 0 || Boolean(state.error) || state.reconciling.length > 0 ||
    movement.pending.length > 0 || movement.notices.length > 0
  const { principal, privateUntil, taskContractVersion, verified } = state.context
  useEffect(() => {
    if (open && verified && privateUntil > Date.now()) void loadPrivateScheduleTargets()
  }, [open, principal, privateUntil, taskContractVersion, verified, state.rows.length])

  async function retrySchedule(row: Command) {
    if (retrying !== null) return
    setRetrying(row.id)
    setError('')
    try {
      const result = await retryPrivateSchedule(row).catch(() => 'unconfirmed' as const)
      if (result === 'unconfirmed') setError('Chưa xác minh được lượt thử gửi. Kiểm tra kết nối và quyền riêng tư rồi thử lại.')
      if (result === 'already-current') setError('Lịch hiện tại đã khớp. Lần gửi trước vẫn chưa được xác minh.')
    } finally {
      setRetrying(null)
    }
  }

  return <>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button ref={trigger} type="button" data-testid="outbox-trigger" variant="outline" size="icon-lg"
          className="relative size-11" aria-label="Hàng đợi gửi" aria-describedby={statusId}>
          <CloudUpload aria-hidden="true" />
          {hasActivity && <span data-testid="outbox-indicator" aria-hidden="true"
            className="pointer-events-none absolute end-2 top-2 size-2 rounded-full bg-primary ring-2 ring-background" />}
        </Button>
      </DialogTrigger>
      <span id={statusId} className="sr-only" role="status">{hasActivity ? 'Có thay đổi cần xem' : 'Hàng đợi trống'}</span>
      <DialogContent data-testid="outbox-panel" className="left-auto right-0 top-0 flex h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 flex-col rounded-none border-0 p-5 sm:max-w-md"
        onOpenAutoFocus={event => {
          event.preventDefault()
          title.current?.focus({ preventScroll: true })
        }}
        onCloseAutoFocus={event => {
          event.preventDefault()
          trigger.current?.focus({ preventScroll: true })
        }}>
        <DialogHeader className="pe-9"><DialogTitle ref={title} tabIndex={-1} className="outline-none">Hàng đợi gửi</DialogTitle>
          <DialogDescription>Xem thay đổi đang gửi và kết quả chuyển trên lịch.</DialogDescription>
        </DialogHeader>
        {state.error && <p role="alert" className="text-sm text-bad">{state.error}</p>}
        {rows.length > 0 && <p role="status" className="text-sm text-muted-foreground">{state.capability}</p>}
        <div className="min-h-0 flex-1 space-y-3 overflow-y-auto">
          {rows.length===0 && movement.pending.length===0 && movement.notices.length===0 && !state.error &&
            <p role="status">Đã gửi hết</p>}
          {rows.map(row => {
            const hidden=row.invalid || effectivePrivate(row)&&!unlocked(),p=hidden?{}:JSON.parse(row.payload) as Fields
            const task=row.kind.startsWith('task'),parent=known(task?'task':'tracker',row.parent)
            const label=row.invalid?'Lệnh cần kiểm tra định dạng':hidden?'Thay đổi riêng tư':String(p.title??parent?.[task?'title':'name']??(task?'Task':'Bản ghi'))
            const canRetry = canRetryPrivateSchedule(row)
            const writeKey = rowWriteKey(row)
            const move = writeKey ? pendingWrites.get(writeKey) : undefined
            const notice = writeKey ? noticeWrites.get(writeKey) : undefined
            const status=row.state==='rejected'?row.reason || 'Chưa gửi được · Nội dung cần kiểm tra':
              canRetry?'Đang giữ lệnh chuyển ngày. Có thể thử gửi lại.':
              row.reason||(!navigator.onLine?'Chờ kết nối':row.state==='sending'?'Đang gửi':'Đang chờ gửi')
            return <div key={row.id} data-testid="outbox-row" className="flex min-w-0 items-start gap-3 rounded-xl border border-border bg-card p-4 shadow-1">
              {task?<ListTodo className="mt-1 size-5 shrink-0 text-primary" />:<Activity className="mt-1 size-5 shrink-0 text-primary" />}
              <div className="min-w-0 flex-1 space-y-2"><p className="break-words text-sm font-bold">{label}</p>
                <p role={notice && !hidden ? 'alert' : undefined} className={notice && !hidden ? 'text-sm text-bad' : 'text-sm text-muted-foreground'}>
                  {row.invalid?'Định dạng/toàn vẹn chưa hỗ trợ; đang giữ nguyên lệnh':hidden?'Cần mở khoá để xem và gửi':notice?.message ?? status}
                </p>
                {move && !hidden && <CalendarRecovery move={move} movement={movement} linked />}
                {canRetry && <Button data-testid="outbox-private-schedule-retry" variant="outline" size="lg" disabled={retrying !== null} onClick={() => void retrySchedule(row)}>
                  {retrying === row.id ? 'Đang thử gửi…' : 'Thử gửi lại'}
                </Button>}
                {row.state==='rejected' && <Button variant="outline" size="lg" onClick={() => setDiscard(row.id)}>Bỏ thay đổi</Button>}
              </div>
            </div>
          })}
          {movement.pending.filter(move => !durableKeys.has(moveWriteKey(move) ?? '')).map(move => (
            <div key={`${move.kind}:${move.id}`} className="flex min-w-0 items-start gap-3 rounded-xl border border-border bg-card p-4">
              <CalendarDays aria-hidden="true" className="mt-1 size-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1 space-y-2">
                <p className="break-words text-sm font-bold">{move.label ?? (move.kind === 'task' ? 'Task' : 'Dấu ngày')}</p>
                <CalendarRecovery move={move} movement={movement} />
              </div>
            </div>
          ))}
          {movement.notices.filter(notice => !durableKeys.has(moveWriteKey(notice) ?? '')).map(notice => (
            <div key={notice.id} data-testid="calendar-move-result" className="flex min-w-0 items-start gap-3 rounded-xl border border-border bg-card p-4">
              <CalendarDays aria-hidden="true" className="mt-1 size-5 shrink-0 text-primary" />
              <div className="min-w-0 flex-1 space-y-2">
                {notice.label && <p className="break-words text-sm font-bold">{notice.label}</p>}
                {notice.destination && <p className="text-sm text-muted-foreground">{calendarMoveDate(notice.destination)}</p>}
                <p role={notice.tone === 'error' ? 'alert' : 'status'} className={notice.tone === 'error' ? 'text-sm text-bad' : 'text-sm'}>
                  {notice.message}
                </p>
                <div className="flex flex-wrap gap-2">
                  {notice.undo && <Button type="button" variant="outline" size="lg" onClick={notice.undo}>Hoàn tác</Button>}
                  <Button type="button" variant="ghost" size="lg" onClick={notice.dismiss}>Bỏ thông báo</Button>
                </div>
              </div>
            </div>
          ))}
        </div>
        {(error||state.reconciling.length>0)&&<p role="status" className="text-sm text-muted-foreground">{error||'Đang đối chiếu dữ liệu vừa gửi…'}</p>}
        {rows.length>0 && <Button variant="outline" size="lg" onClick={() => void retry().catch(() => setError('Chưa đọc được hàng đợi. Giữ thay đổi.'))}><RefreshCw />Thử kết nối lại</Button>}
      </DialogContent>
    </Dialog>
    <Dialog open={discard!==null} onOpenChange={v => {if(!v)setDiscard(null)}}>
      <DialogContent><DialogHeader><DialogTitle>Bỏ thay đổi chưa được áp dụng?</DialogTitle>
        <DialogDescription>Chỉ bỏ lệnh bị từ chối và các thay đổi thực sự phụ thuộc vào nó. Những thay đổi độc lập được giữ.</DialogDescription></DialogHeader>
        <Button variant="destructive" size="lg" onClick={() => {
          if (!discard) return
          const discarded = rows.find(row => row.id === discard)
          const writeKey = discarded && rowWriteKey(discarded)
          void discardRejected(discard).then(() => {
            if (writeKey) noticeWrites.get(writeKey)?.dismiss()
            setDiscard(null)
          }).catch(() => setError('Không thể bỏ lệnh chưa rõ kết quả.'))
        }}>Bỏ thay đổi</Button>
        <Button variant="outline" size="lg" onClick={() => setDiscard(null)}>Giữ lại</Button>
      </DialogContent>
    </Dialog>
  </>
}
export function OfflineCoverage() {
  const state=useOutbox()
  if(navigator.onLine&&!state.context.principal)return null
  return !navigator.onLine?<p role="status" data-testid="offline-coverage" className="text-sm text-muted-foreground">
    Đang ngoại tuyến · Dữ liệu đã tải chỉ một phần{snapshotAt?' · '+new Date(snapshotAt).toLocaleString('vi-VN'):''}. Đăng nhập/mở khoá và các phần chưa hỗ trợ cần kết nối.
  </p>:null
}
