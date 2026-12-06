import { useEffect, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { ReminderHistory } from '@/ReminderHistory'
import { Bell } from 'lucide-react'
import { ApiError, apiRequest } from '@/api'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription } from '@/components/ui/dialog'
import { NO_POLLING_QUERY_OPTIONS } from '@/query-polling'
import { ReminderEditor } from '@/ReminderEditor'
import { ReminderSourceDialog } from '@/ReminderSourceDialog'
import { reminderKey, reminderStatus, reminderTime, type Reminder, type ReminderSource } from '@/reminder-ui'
import type { Tracker } from '@/tracker-ui'
import { PrivateMarker } from '@/PrivateMarker'
import { ReminderDevices } from '@/ReminderDevices'
import { ReminderConfirmScreen } from '@/ReminderConfirmScreen'
import { trackerNotificationKey, type TrackerNotificationResolution } from '@/reminder-history'
import type { TrackerNotificationTarget } from '@/notification-target'
import { useOutbox } from '@/outbox/view'

type Props = {
  notification: TrackerNotificationTarget | null
  onCloseNotification: () => void
  onRequestUnlock: (open: boolean) => void
  onOpenTrackerEntry: (id: string, isPrivate: boolean) => void
}

export function ReminderCenter({ notification, onCloseNotification, onRequestUnlock, onOpenTrackerEntry }: Props) {
  const client = useQueryClient()
  const { context } = useOutbox()
  const privateUnlocked = context.privateUntil > 0
  const [manualOpen, setManualOpen] = useState(() => !notification && new URLSearchParams(window.location.search).has('reminders'))
  const [manualSection, setSection] = useState('upcoming')
  const open = manualOpen || notification !== null
  const section = notification ? 'history' : manualSection
  const [offset, setOffset] = useState(0)
  const [edit, setEdit] = useState<{ kind: ReminderSource; id: string } | null>(null)
  const [source, setSource] = useState<{ kind: ReminderSource; id: string } | null>(null)
  const [targetId, setTargetId] = useState(() => new URLSearchParams(window.location.search).get('reminder'))
  const [readOnlyLegacy, setReadOnlyLegacy] = useState<TrackerNotificationTarget | null>(null)
  const locator = notification?.kind === 'unavailable' ? null : notification
  const legacy = locator?.kind === 'dispatch' && locator.legacy && locator !== readOnlyLegacy
  const resolved = useQuery({
    queryKey: [...trackerNotificationKey, context.principal, privateUnlocked, locator?.kind, locator?.id, legacy],
    queryFn: ({ signal }) => apiRequest<TrackerNotificationResolution>(
      `/api/reminder-history/tracker-notification/${locator!.kind}/${encodeURIComponent(locator!.id)}${legacy ? '?legacy=true' : ''}`,
      { signal, cache: 'no-store' },
    ),
    enabled: !!locator, gcTime: 0, retry: false, refetchOnWindowFocus: false,
    ...NO_POLLING_QUERY_OPTIONS,
  })
  // Prompt once per click. Closing the PIN dialog leaves an explicit way to
  // reopen it, including after relocking an already previewed notification.
  const prompted = useRef<TrackerNotificationTarget | null>(null)
  useEffect(() => {
    if (!locator || prompted.current === locator || (legacy && !resolved.isSuccess) ||
        resolved.data?.legacy_confirm) return
    prompted.current = locator
    if (!privateUnlocked) onRequestUnlock(true)
  }, [locator, legacy, privateUnlocked, resolved.isSuccess, resolved.data, onRequestUnlock])
  const autoConfirm = legacy && resolved.data?.legacy_confirm === true
  const missing = resolved.error instanceof ApiError && [404, 422].includes(resolved.error.status)
  function showSection(next: string) {
    if (notification) onCloseNotification()
    setManualOpen(true)
    setSection(next)
    setOffset(0)
  }
  function changeOpen(next: boolean) {
    setManualOpen(next)
    if (!next && notification) onCloseNotification()
  }
  useEffect(() => {
    const mask = () => {
      const isPublic = (value: {kind: ReminderSource; id: string}) => {
        const detail = client.getQueryData<{is_private:boolean}>([...reminderKey,'detail',value.kind,value.id])
        const metadata = client.getQueryData<{is_private:boolean}>([...reminderKey,'source',value.kind,value.id])
        return detail?.is_private === false || metadata?.is_private === false
      }
      if (source && !isPublic(source)) setSource(null)
      if (edit && !isPublic(edit)) setEdit(null)
      if (targetId && client.getQueryData<{is_private:boolean}>([...reminderKey,'target',targetId])?.is_private !== false) setTargetId(null)
    }
    window.addEventListener('microsched:visibility',mask)
    return () => window.removeEventListener('microsched:visibility',mask)
  }, [client, edit, source, targetId])
  const target = useQuery({ queryKey: [...reminderKey, 'target', targetId],
    queryFn: ({ signal }) => apiRequest<Reminder>(`/api/reminders/detail/${encodeURIComponent(targetId!)}`, { signal }),
    enabled: open && !!targetId, ...NO_POLLING_QUERY_OPTIONS, retry: false })
  const selectedSource = source ?? (open && targetId && target.data
    ? { kind: target.data.source_kind, id: target.data.source_id } : null)
  const closeSource = () => {
    setSource(null)
    setTargetId(null)
    const url = new URL(window.location.href)
    url.searchParams.delete('reminder')
    window.history.replaceState(null, '', url.pathname + url.search + url.hash)
  }
  const rows = useQuery({ queryKey: [...reminderKey, 'center', section, offset],
    queryFn: ({ signal }) => apiRequest<{ items: Reminder[]; has_more: boolean }>(
      `/api/reminders?section=${section}&offset=${offset}`, { signal }),
    enabled: open && section !== 'history', ...NO_POLLING_QUERY_OPTIONS })
  const trackers = useQuery({ queryKey: [...reminderKey, 'recurring'],
    queryFn: ({ signal }) => apiRequest<{ items: Tracker[] }>('/api/tracker/trackers', { signal }),
    enabled: open && section === 'upcoming', ...NO_POLLING_QUERY_OPTIONS })
  return <>
    <Button type="button" size="lg" variant="outline" className="min-h-11 min-w-11" aria-label="Nhắc nhở" data-testid="reminder-center-open" onClick={() => setManualOpen(true)}>
      <Bell aria-hidden="true" /><span className="hidden sm:inline">Nhắc nhở</span>
    </Button>
    <Dialog open={open} onOpenChange={changeOpen}>
      <DialogContent data-testid="reminder-center" className="inset-y-0 right-0 left-auto h-dvh max-h-dvh w-full max-w-full translate-x-0 translate-y-0 content-start overflow-y-auto rounded-none p-5 sm:max-w-2xl">
        <DialogHeader><DialogTitle>Nhắc nhở</DialogTitle><DialogDescription>Lịch nhắc của bạn · giờ Việt Nam</DialogDescription></DialogHeader>
        <ReminderDevices compact />
        {targetId && target.isError && <p role="alert">Lời nhắc không còn hiển thị hoặc chưa tải được.</p>}
        <div className="flex flex-wrap gap-2" aria-label="Nhóm lời nhắc">
          {[['upcoming', 'Sắp tới'], ['attention', 'Cần chú ý']].map(([value, label]) =>
            <Button key={value} size="lg" variant={section === value ? 'selected' : 'outline'} aria-pressed={section === value}
              onClick={() => showSection(value)}>{label}</Button>)}
          <Button size="lg" variant={section === 'history' ? 'selected' : 'ghost'} aria-expanded={section === 'history'}
            onClick={() => { if (!notification) showSection(section === 'history' ? 'upcoming' : 'history') }}>Lịch sử</Button>
          <Button size="lg" variant="ghost" onClick={() => {
            if (section === 'history') {
              void client.invalidateQueries({ queryKey: ['reminder-history'] })
              if (locator) void resolved.refetch()
            } else {
              void rows.refetch(); void trackers.refetch(); if (targetId) void target.refetch()
            }
          }}>Làm mới</Button>
        </div>
        {autoConfirm && locator?.kind === 'dispatch' ? <ReminderConfirmScreen key={locator.id} dispatchId={locator.id}
          onConfirmed={() => changeOpen(false)} onUnavailable={() => setReadOnlyLegacy(locator)} />
          : section === 'history' ? <>
            {notification && (locator && resolved.isError && !missing
              ? <p role="alert" className="text-sm">Chưa tải được lời nhắc. Bấm Làm mới để thử lại.</p>
              : locator && resolved.isPending
                ? <p role="status" className="text-sm">Đang tải lời nhắc từ thông báo…</p>
                : locator && !privateUnlocked && !missing
                  ? <div className="space-y-2">
                    <p role="status" className="text-sm">Mở khóa để xem lời nhắc từ thông báo.</p>
                    <Button variant="outline" size="lg" onClick={() => onRequestUnlock(true)}>Mở khóa</Button>
                  </div>
                  : !resolved.data?.items.length && <p role="status" className="text-sm">Không còn tìm thấy lời nhắc từ thông báo này.</p>)}
            <ReminderHistory notification={locator}
              notifiedItems={privateUnlocked ? resolved.data?.items : undefined}
              onOpenTrackerEntry={onOpenTrackerEntry}/>
          </> : rows.isPending ? <p role="status">Đang tải…</p> : rows.isError ? <p role="alert">Chưa tải được lời nhắc. Bấm Làm mới để thử lại.</p>
          : <div className="space-y-3">{rows.data.items.length === 0 && <p className="text-sm text-muted-foreground">Không có lời nhắc trong nhóm này.</p>}
            {rows.data.items.map((row) => <article key={row.id} data-testid="reminder-row" className="space-y-2 rounded-lg border p-3">
              <p className="break-words font-semibold">{row.source_title}</p>
              {row.is_private && <PrivateMarker />}
              <p className="text-sm">{reminderTime(row.due_at)} · Một lần</p>
              <p className="text-sm text-muted-foreground">{reminderStatus[row.status]}</p>
              <div className="flex flex-wrap gap-2">
                <Button size="lg" variant="outline" onClick={() => setSource({ kind: row.source_kind, id: row.source_id })}>Mở đối tượng</Button>
                {row.source_open && <Button size="lg" variant="outline" onClick={() => setEdit({ kind: row.source_kind, id: row.source_id })}>
                  {['pending', 'sending', 'needs_reschedule'].includes(row.status) ? 'Sửa / tắt nhắc' : 'Đặt nhắc mới'}</Button>}
              </div>
            </article>)}
            <div className="flex gap-2">{offset > 0 && <Button size="lg" variant="outline" onClick={() => setOffset(Math.max(0, offset - 50))}>Trang trước</Button>}
              {rows.data.has_more && <Button size="lg" variant="outline" onClick={() => setOffset(offset + 50)}>Trang sau</Button>}</div>
          </div>}
        {section === 'upcoming' && <section className="space-y-3 border-t pt-4"><h3 className="font-semibold">Nhắc định kỳ</h3>
          {trackers.isError ? <p role="alert">Chưa tải được lịch định kỳ.</p> : trackers.data?.items.filter((t) => t.reminder_time).map((tracker) =>
            <article key={tracker.id} className="space-y-2 rounded-lg border p-3"><p className="break-words font-semibold">{tracker.name}</p>
              {tracker.is_private && <PrivateMarker />}
              <p className="text-sm">{tracker.next_reminder_at ? reminderTime(tracker.next_reminder_at) : 'Chưa xác định lần tiếp theo'}</p>
              <Button size="lg" variant="outline" onClick={() => setSource({ kind: 'tracker', id: tracker.id })}>Mở / sửa tracker</Button>
            </article>)}</section>}
      </DialogContent>
    </Dialog>
    {edit && <ReminderEditor kind={edit.kind} sourceId={edit.id} onClose={() => setEdit(null)} />}
    {selectedSource && <ReminderSourceDialog kind={selectedSource.kind} sourceId={selectedSource.id} onClose={closeSource} />}
  </>
}
