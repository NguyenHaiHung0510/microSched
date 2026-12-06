import { useEffect, useMemo, useRef, useState } from 'react'
import { toVietnamDateTimeInput } from '@/calendar-ui'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import {
  Archive,
  Bell,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Folder,
  Layers,
  Pencil,
  Plus,
  RefreshCw,
  Sparkles,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'

import { apiRequest } from '@/api'
import { vietnamInputToIso } from '@/calendar-ui'
import { navigate } from '@/lib/route'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { CaptureGrid } from '@/CaptureGrid'
import { DashboardPanel } from '@/DashboardPanel'
import { FundingReport } from '@/FundingReport'
import { FundingSelector } from '@/FundingSelector'
import { TrackerRecords } from '@/TrackerRecords'
import { TrackerHeatmap } from '@/TrackerHeatmap'
import { initialRecordsSelection } from '@/tracker-records'
import { EntryEditDialog, type EntryEditPayload } from '@/EntryEditDialog'
import { GroupForm } from '@/GroupForm'
import { TrackerForm, type TrackerWritePayload } from '@/TrackerForm'
import { TrackerCard } from '@/TrackerCard'
import { PrivateMarker } from '@/PrivateMarker'
import { PRIVATE_SURFACE_CLASS } from '@/private-presentation'
import {
  subscriptionQueryKey,
  type SettingsItem,
  type Subscription,
} from '@/subscription-ui'
import { errorMessage } from '@/tracker-undo'
import { ensurePushSubscription } from '@/push-subscription'
import { standardRefetchInterval } from '@/query-polling'
import {
  backdateOptions,
  canSubmitAmount,
  decimalInput,
  digitsOnly,
  capturePayload,
  currentVietnamMonth,
  formatReminderSummary,
  formatVnd,
  groupUpcomingReminders,
  upcomingReminderDate,
  upcomingReminderTime,
  groupTrackersByGroup,
  reminderConfigurationChanged,
  sortTrackersForGrid,
  trackerKindLabel,
  trackerInvalidationKey,
  trackerQueryKey,
  isSelectableReportMonth,
  minimumReportMonth,
  useTrackerWrites,
  type DashboardResponse,
  type Entry,
  type Tracker,
  type TrackerGroup,
} from '@/tracker-ui'

const UNLOCK_MS = 1500
const EMPTY_TRACKERS: Tracker[] = []
const EMPTY_GROUPS: TrackerGroup[] = []

type BackdateChoice = 'yesterday' | '2h' | 'custom'

function monthLabel(month: string): string {
  const [year, monthNum] = month.split('-').map(Number)
  return new Intl.DateTimeFormat('vi-VN', { month: 'long', year: 'numeric' }).format(
    new Date(year, monthNum - 1, 1),
  )
}

function shiftMonth(month: string, delta: number): string {
  const [year, number] = month.split('-').map(Number)
  const index = (year - 1) * 12 + number - 1 + delta
  return `${String(Math.floor(index / 12) + 1).padStart(4, '0')}-${String((index % 12) + 1).padStart(2, '0')}`
}

function reportMonthLabel(month: string, months: 1 | 3 | 6 | 12): string {
  if (months === 1) return monthLabel(month)
  return `${monthLabel(shiftMonth(month, 1 - months))} – ${monthLabel(month)}`
}

import { useDerivedPending } from '@/outbox/view'

type Props = {
  privateUnlocked: boolean
  captureTarget?: string | null
  onCaptureTargetClose?: () => void
}

export function TrackerScreen({ privateUnlocked, captureTarget, onCaptureTargetClose }: Props) {
  const derivedPending = useDerivedPending()
  const queryClient = useQueryClient()
  const [records, setRecords] = useState(initialRecordsSelection)
  const refresh = () => {
    setRecords(previous => ({ ...previous, page: 0 }))
    void queryClient.invalidateQueries({ queryKey: trackerInvalidationKey })
  }
  const writes = useTrackerWrites(refresh)
  const currentMonth = currentVietnamMonth()
  const [month, setMonth] = useState(currentMonth)
  const [region,setRegion]=useState<'capture'|'journal'|'report'|'manage'>('capture')
  function selectRegion(next:'capture'|'journal'|'report'|'manage'){
    setRegion(next)
    if(next==='report')setRhythmCollapsed(false)
    if(next==='journal')setRecords(previous=>({...previous,expanded:true}))
  }
  const [reportMonths, setReportMonths] = useState<1 | 3 | 6 | 12>(1)
  const chooseReportMonths = (months: 1 | 3 | 6 | 12) => {
    setReportMonths(months)
    if (month < minimumReportMonth(months)) setMonth(minimumReportMonth(months))
  }
  const wasUnlocked = useRef(privateUnlocked)

  const groupsQuery = useQuery({
    queryKey: trackerQueryKey('groups'),
    queryFn: () => apiRequest<{ items: TrackerGroup[] }>('/api/tracker/groups'),
    refetchInterval: standardRefetchInterval,
  })
  const trackersQuery = useQuery({
    queryKey: trackerQueryKey('trackers'),
    queryFn: () => apiRequest<{ items: Tracker[] }>('/api/tracker/trackers'),
    refetchInterval: standardRefetchInterval,
  })
  const dashboardQuery = useQuery({
    queryKey: [...trackerQueryKey('dashboard'), month, reportMonths],
    queryFn: () => apiRequest<DashboardResponse>(`/api/tracker/dashboard?month=${month}&months=${reportMonths}`),
    refetchInterval: standardRefetchInterval,
  })
  const subscriptionsQuery = useQuery({
    queryKey: subscriptionQueryKey('subscriptions'),
    queryFn: () => apiRequest<{ items: Subscription[] }>('/api/subscriptions'),
    refetchInterval: standardRefetchInterval,
  })
  const settingsQuery = useQuery({
    queryKey: subscriptionQueryKey('settings'),
    queryFn: () => apiRequest<{ items: SettingsItem[] }>('/api/settings'),
    refetchInterval: standardRefetchInterval,
  })

  const trackerRows = trackersQuery.data?.items ?? EMPTY_TRACKERS
  const trackers = privateUnlocked ? trackerRows : trackerRows.filter(tracker => !tracker.is_private)
  const groups = groupsQuery.data?.items ?? EMPTY_GROUPS

  // §5.2: order is computed once per membership change and then frozen — a capture
  // must never re-sort the grid under the finger.
  const membershipKey = trackers.map((tracker) => tracker.id).sort().join(',')
  const frozenIds = useMemo(
    () => sortTrackersForGrid(trackers).map((tracker) => tracker.id),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [membershipKey],
  )
  // Map the frozen id order against the LATEST tracker rows so last_entry_at /
  // entry_count_30d are live — a capture then shows "Vừa xong" immediately
  // instead of waiting for the refetch to land a fresh row.
  const trackerMap = useMemo(() => new Map(trackers.map((tracker) => [tracker.id, tracker])), [trackers])
  const captureTracker = captureTarget ? trackerMap.get(captureTarget) : undefined
  const frozenOrder = frozenIds
    .map((id) => trackerMap.get(id))
    .filter((tracker): tracker is Tracker => Boolean(tracker))

  const [createOpen, setCreateOpen] = useState(false)
  const [editingTracker, setEditingTracker] = useState<Tracker | null>(null)
  const [groupOpen, setGroupOpen] = useState(false)
  const [editingGroup, setEditingGroup] = useState<TrackerGroup | null>(null)
  const [deletingGroup, setDeletingGroup] = useState<TrackerGroup | null>(null)
  const [backdateFor, setBackdateFor] = useState<Tracker | null>(null)
  const [backdateChoice, setBackdateChoice] = useState<BackdateChoice>('yesterday')
  const [backdateCustom, setBackdateCustom] = useState('')
  const [backdateInput, setBackdateInput] = useState('')
  const [backdateFunding,setBackdateFunding]=useState('none')
  const [archiveFor, setArchiveFor] = useState<Tracker | null>(null)
  const [editingEntry, setEditingEntry] = useState<Entry | null>(null)
  const openingEntry = useRef<AbortController | null>(null)
  const [lockedIds, setLockedIds] = useState<ReadonlySet<string>>(new Set())
  const [capturingIds, setCapturingIds] = useState<ReadonlySet<string>>(new Set())
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(() => new Set(groups.map((g) => g.id)))
 const [unassignedCollapsed, setUnassignedCollapsed] = useState(true)
 const [rhythmCollapsed, setRhythmCollapsed] = useState(true)
 const createReturnRef = useRef<HTMLButtonElement | null>(null)
  const editReturnRef = useRef<HTMLButtonElement | null>(null)
 const unlockTimers = useRef<Map<string, number>>(new Map())

  // C1: lock is a local-state boundary as well as a query-cache boundary.
  // TrackerForm owns its draft internally, so neither create nor edit can tell
  // whether an unsaved field has become private while the dialog is open.
  // Close every tracker-related dialog on a lock transition to unmount those
  // drafts fail-closed before a tracker refetch can paint.
  /* eslint-disable react-hooks/set-state-in-effect -- Mask private local state synchronously at the lock boundary. */
  useEffect(() => {
    const previous = wasUnlocked.current
    if (previous && !privateUnlocked) {
      setCreateOpen(false)
      setEditingTracker(null)
      setGroupOpen(false)
      setEditingGroup(null)
      setDeletingGroup(null)
      if(backdateFor?.is_private){setBackdateFor(null);setBackdateChoice('yesterday');setBackdateCustom('');setBackdateInput('')}
      setArchiveFor(null)
      if(editingEntry) {
        if(trackerMap.get(editingEntry.tracker_id)?.is_private!==false)setEditingEntry(null)
        else setEditingEntry({...editingEntry,funding:undefined})
      }
      setRecords(initialRecordsSelection())
      setLockedIds(new Set())
      setCapturingIds(new Set())
      editReturnRef.current = null
      // Core masks private rows; retain public forms and their dirty drafts during refetch.
      void queryClient.invalidateQueries({ queryKey: trackerInvalidationKey })
    } else if (!previous && privateUnlocked) {
      void queryClient.invalidateQueries({ queryKey: trackerInvalidationKey })
    }
    wasUnlocked.current = privateUnlocked
  }, [privateUnlocked, queryClient, backdateFor, editingEntry, trackerMap])
  /* eslint-enable react-hooks/set-state-in-effect */

 useEffect(() => {
    const timers = unlockTimers.current
    const cancelEntryOpen = () => openingEntry.current?.abort()
    window.addEventListener('microsched:private-lock', cancelEntryOpen)
    window.addEventListener('microsched:visibility', cancelEntryOpen)
    return () => {
      cancelEntryOpen()
      window.removeEventListener('microsched:private-lock', cancelEntryOpen)
      window.removeEventListener('microsched:visibility', cancelEntryOpen)
      for (const timer of timers.values()) window.clearTimeout(timer)
      timers.clear()
    }
  }, [])

  function lock(trackerId: string) {
    setLockedIds((previous) => {
      const next = new Set(previous)
      next.add(trackerId)
      return next
    })
  }

  function unlockLater(trackerId: string) {
    const existing = unlockTimers.current.get(trackerId)
    if (existing) window.clearTimeout(existing)
    const timer = window.setTimeout(() => {
      unlockTimers.current.delete(trackerId)
      setLockedIds((previous) => {
        const next = new Set(previous)
        next.delete(trackerId)
        return next
      })
    }, UNLOCK_MS)
    unlockTimers.current.set(trackerId, timer)
  }

  async function capture(tracker: Tracker, input?: string, occurredAt?: string, fundingId?:string|null) {
    if (lockedIds.has(tracker.id)) return false
    lock(tracker.id)
    setCapturingIds(previous => new Set(previous).add(tracker.id))
    try {
      if(fundingId==='locked'||fundingId==='keep')return false
      const payload=capturePayload(tracker,input??'',occurredAt)
      if(fundingId!==undefined)payload.funding_entry_id=fundingId
      const entry = await writes.createEntry.mutateAsync(payload)
      unlockLater(tracker.id)
      toast(<span className="block min-w-0 max-w-full break-words">Đã ghi “{tracker.name}”</span>, {
        duration: 10_000, action: {label: 'Hoàn tác', onClick: () => undoDeleteEntry(entry.id)},
      })
      return true
    } catch (error) {
      // Failed admission has no durable command to protect with a duplicate-click lock.
      const timer = unlockTimers.current.get(tracker.id)
      if (timer) window.clearTimeout(timer)
      unlockTimers.current.delete(tracker.id)
      setLockedIds(previous => { const next = new Set(previous); next.delete(tracker.id); return next })
      toast.error(errorMessage(error))
      return false
    } finally {
      setCapturingIds(previous => { const next = new Set(previous); next.delete(tracker.id); return next })
    }
  }

  async function submitBackdate() {
    if (!backdateFor) return
    const option =
      backdateChoice === 'custom'
        ? backdateCustom
          ? vietnamInputToIso(backdateCustom)
          : undefined
        : backdateOptions().find(({ label }) =>
            backdateChoice === 'yesterday' ? label === 'Hôm qua' : label === '2 giờ trước',
          )?.value
    if (await capture(backdateFor, backdateInput, option,backdateFunding==='none'?undefined:backdateFunding)) setBackdateFor(null)
  }

  function submitTracker(payload: TrackerWritePayload) {
    const { ensure_push: ensurePush, ...trackerPayload } = payload
    if (editingTracker) {
      const saveTracker = () =>
        writes.updateTracker.mutate(
          { trackerId: editingTracker.id, payload: trackerPayload },
          {
            onSuccess: () => setEditingTracker(null),
            onError: (error) => toast.error(errorMessage(error)),
          },
        )
      if (ensurePush && reminderConfigurationChanged(editingTracker, trackerPayload)) {
        void ensurePushSubscription()
          .then(saveTracker)
          .catch((error: unknown) =>
            toast.error(error instanceof Error ? error.message : errorMessage(error)),
          )
      } else {
        saveTracker()
      }
      return
    }
    const saveTracker = () =>
      writes.createTracker.mutate(trackerPayload, {
        onSuccess: () => setCreateOpen(false),
        onError: (error) => toast.error(errorMessage(error)),
      })
    if (ensurePush) {
      void ensurePushSubscription()
        .then(saveTracker)
        .catch((error: unknown) =>
          toast.error(error instanceof Error ? error.message : errorMessage(error)),
        )
    } else {
      saveTracker()
    }
  }

  async function openEntry(entry: Entry) {
    // Keep cached offline editing on the existing V1 admission path.
    if (!navigator.onLine) {
      setEditingEntry(entry)
      return
    }
    if (openingEntry.current) return
    const controller = new AbortController()
    openingEntry.current = controller
    const openingToast = toast.loading('Đang mở bản ghi…')
    try {
      // Refresh the visible row after tracker metadata is known. A journal read
      // can precede that metadata and therefore cannot seed a public baseline.
      const current = await apiRequest<Entry>(`/api/tracker/entries/${entry.id}?include_funding=true`, { signal: controller.signal })
      if (controller.signal.aborted || openingEntry.current !== controller) {
        toast.dismiss(openingToast)
        return
      }
      setEditingEntry(current)
      toast.dismiss(openingToast)
    } catch (error) {
      if (controller.signal.aborted) toast.dismiss(openingToast)
      else toast.error(errorMessage(error), { id: openingToast })
    } finally {
      if (openingEntry.current === controller) openingEntry.current = null
    }
  }

  function submitEntry(entryId: string, payload: EntryEditPayload) {
    writes.updateEntry.mutate(
      { entryId, payload },
      {
        onSuccess: () => setEditingEntry(null),
        onError: (error) => toast.error(errorMessage(error)),
      },
    )
  }

  function removeEntry(entry: Entry) {
    writes.deleteEntry.mutate(entry.id, {
      onSuccess: () => {
        toast(<span>Đã xoá bản ghi</span>, {
          duration: 10_000,
          action: { label: 'Hoàn tác', onClick: () => undoRestoreEntry(entry.id) },
        })
      },
      onError: (error) => toast.error(errorMessage(error)),
    })
  }

  // M4: an undo/restore failure must be visible and retryable — the toast action
  // disappearing silently would make the user believe the delete was undone.
  function undoDeleteEntry(entryId: string) {
    writes.deleteEntry.mutate(entryId, {
      onError: (error) => {
        toast.error('Không hoàn tác được bản ghi', {
          description: errorMessage(error),
          action: { label: 'Thử lại', onClick: () => undoDeleteEntry(entryId) },
        })
      },
    })
  }

  function undoRestoreEntry(entryId: string) {
    writes.restoreEntry.mutate(entryId, {
      onError: (error) => {
        toast.error('Không khôi phục được bản ghi', {
          description: errorMessage(error),
          action: { label: 'Thử lại', onClick: () => undoRestoreEntry(entryId) },
        })
      },
    })
  }

  function undoRestoreTracker(trackerId: string) {
    writes.restoreTracker.mutate(trackerId, {
      onError: (error) => {
        toast.error('Không khôi phục được tracker', {
          description: errorMessage(error),
          action: { label: 'Thử lại', onClick: () => undoRestoreTracker(trackerId) },
        })
      },
    })
  }

  // Tracker/dashboard errors render inside their own panels (M3); this card
  // covers the remaining shared queries only.
  const queryError =
    groupsQuery.error ??
    subscriptionsQuery.error ??
    settingsQuery.error
  const showListPrice =
    settingsQuery.data?.items.find((item) => item.key === 'show_list_price')?.value !== false
  const pendingForm = writes.createTracker.isPending || writes.updateTracker.isPending
  const pendingGroup = writes.createGroup.isPending || writes.updateGroup.isPending
  const entryTracker = editingEntry
    ? trackers.find((tracker) => tracker.id === editingEntry?.tracker_id) ?? null
    : null

  const groupedData = useMemo(
    () => groupTrackersByGroup(trackers, groups),
    [trackers, groups],
  )
  const reminderGroups = useMemo(
    () => groupUpcomingReminders(trackers),
    [trackers],
  )

  function toggleGroupCollapse(groupId: string) {
    setCollapsedGroups((prev) => {
      const next = new Set(prev)
      if (next.has(groupId)) {
        next.delete(groupId)
      } else {
        next.add(groupId)
      }
      return next
    })
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-lg font-extrabold text-primary">Theo dõi</h2>
          <p className="text-sm text-muted-foreground">
            Bấm để ghi, giữ để ghi lùi giờ, hoàn tác trong 10 giây.
          </p>
        </div>
        <div className="flex flex-wrap gap-2">
          <Button size="lg" variant="outline" className="min-h-11" onClick={() => setGroupOpen(true)}>
            <Plus data-icon="inline-start" />
            Nhóm mới
          </Button>
          <Button
            ref={createReturnRef}
            size="lg"
            className="min-h-11"
            data-testid="tracker-create"
            onClick={() => setCreateOpen(true)}
          >
            <Plus data-icon="inline-start" />
            Tracker mới
          </Button>
        </div>
      </div>

      {queryError ? (
        <Card className="gap-3 p-4 shadow-1 ring-0" role="alert">
          <p className="text-sm text-bad">Không tải được dữ liệu tracker.</p>
          <Button variant="outline" size="lg" className="min-h-11" onClick={() => void refresh()}>
            <RefreshCw data-icon="inline-start" />
            Thử lại
          </Button>
        </Card>
      ) : null}

      <div role="tablist" aria-label="Vùng Theo dõi" onKeyDown={event => {
        if (!['ArrowLeft','ArrowRight','Home','End'].includes(event.key)) return
        const tabs=[...event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]')]
        const current=tabs.indexOf(document.activeElement as HTMLButtonElement)
        const next=event.key==='Home'?0:event.key==='End'?tabs.length-1:(current+(event.key==='ArrowRight'?1:-1)+tabs.length)%tabs.length
        event.preventDefault();tabs[next]?.focus();tabs[next]?.click()
      }} className="grid grid-cols-4 gap-1 border-b border-border pb-2">
        {([['capture','Ghi nhanh'],['journal','Nhật ký'],['report','Báo cáo'],['manage','Quản lý']] as const).map(([id,label])=><Button key={id} id={'tracker-tab-'+id} data-testid={'tracker-tab-'+id} role="tab" tabIndex={region===id?0:-1} aria-selected={region===id} aria-controls={'tracker-region-'+id} variant={region===id?'selected':'ghost'} className="h-auto min-h-11 min-w-0 whitespace-normal px-1 text-xs sm:text-sm" onClick={()=>selectRegion(id)}>{label}</Button>)}
      </div>
      <section id="tracker-region-capture" data-testid="tracker-region-capture" role="tabpanel" aria-labelledby="tracker-tab-capture" hidden={region!=='capture'} className="space-y-5">
      {reminderGroups.length > 0 ? (
        <Card data-testid="tracker-reminders-overview" className="gap-3 p-4 shadow-1 ring-0">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Bell className="size-4 shrink-0 text-primary" aria-hidden="true" />
              <h3 className="text-base font-bold">Nhắc nhở sắp tới</h3>
            </div>
            <span className="text-xs text-muted-foreground">
              {reminderGroups.length} mốc nhắc
            </span>
          </div>
          <p className="text-xs text-muted-foreground">Theo lịch · giờ Việt Nam</p>
          <div className="space-y-2 pt-1">
          {reminderGroups.map((group) => (
            <div
              key={group.key}
              data-testid="tracker-reminder-group"
              data-next-at={group.nextAt ?? ''}
                className="flex flex-col lg:flex-row lg:items-center justify-between gap-3 rounded-lg bg-muted/40 p-3 border border-border/60"
            >
               <div className="min-w-0 flex-1 space-y-1">
                  <p data-testid="tracker-reminder-date" className="text-sm font-bold capitalize">
                    {upcomingReminderDate(group.nextAt)}
                  </p>
                  <div className="flex items-start gap-2 min-w-0">
                    <span data-testid="tracker-upcoming-time" className="shrink-0 rounded bg-primary/10 px-2 py-0.5 text-xs font-extrabold text-primary tabular-nums">
                      {upcomingReminderTime(group)}
                    </span>
                    <span
                      data-testid="tracker-reminder-preview"
                      className="block min-w-0 flex-1 break-words text-sm font-semibold"
                    >
                      {group.previewText}
                    </span>
                  </div>
                  <ul className="space-y-1">
                    {group.trackers.map((tracker) => (
                      <li key={tracker.id} className="flex flex-wrap items-center gap-x-2 gap-y-1 break-words text-xs text-muted-foreground">
                        <span className="min-w-0 break-words">{tracker.name} · {formatReminderSummary(tracker)}</span>
                        {tracker.is_private ? <PrivateMarker /> : null}
                      </li>
                    ))}
                  </ul>
                </div>
                <div data-testid="tracker-reminder-actions" className="flex flex-wrap items-center justify-start lg:justify-end gap-2 min-w-0 max-w-full lg:max-w-[50%]">
                  {group.trackers.map((tracker) =>
                    tracker.input_mode === 'event' &&
                    tracker.reminder_action !== 'open_tracker' ? (
                      <Button
                        key={tracker.id}
                        data-testid="tracker-reminder-action"
                        size="sm"
                        variant="outline"
                        className="h-auto min-h-11 w-full min-w-0 max-w-full text-xs whitespace-normal break-words justify-start sm:min-h-8 sm:w-auto sm:justify-center"
                        disabled={lockedIds.has(tracker.id)}
                        onClick={() => capture(tracker)}
                      >
                        <CheckCircle2 className="size-4 shrink-0 text-ok mr-1" />
                        <span className="break-all sm:break-words">Ghi {tracker.name}</span>
                      </Button>
                    ) : null,
                  )}
                </div>
              </div>
            ))}
          </div>
        </Card>
      ) : null}

      <div className="flex justify-end"><Button data-testid="tracker-open-report" variant="outline" className="min-h-11" onClick={()=>selectRegion('report')}>Xem biểu đồ</Button></div>
      {/* 2. Lưới ghi nhanh (Phân theo nhóm, mặc định mở rộng) */}
      <CaptureGrid
        trackers={frozenOrder}
        groups={groups}
        locked={lockedIds}
        pendingTrackerId={capturingIds.size === 1 ? [...capturingIds][0] : null}
        loading={trackersQuery.isPending}
        error={trackersQuery.error}
        onRetry={() => void refresh()}
        onCapture={(tracker,input,funding)=>capture(tracker,input,undefined,funding)}
        onBackdate={(tracker) => {
          setBackdateFunding('none')
          setBackdateChoice('yesterday')
          setBackdateCustom('')
          setBackdateInput('')
          setBackdateFor(tracker)
        }}
      />

      </section>
      <section id="tracker-region-journal" data-testid="tracker-region-journal" role="tabpanel" aria-labelledby="tracker-tab-journal" hidden={region!=='journal'} className="space-y-5">
      <TrackerRecords trackers={trackers} groups={groups} selection={records} onChange={setRecords} onEdit={openEntry} onRemove={removeEntry} showListPrice={showListPrice} privateUnlocked={privateUnlocked} />

      </section>
      <section id="tracker-region-report" data-testid="tracker-region-report" role="tabpanel" aria-labelledby="tracker-tab-report" hidden={region!=='report'} className="space-y-5">
      {/* 1. Tài chính tháng X năm Y lên đầu */}
      <Card data-testid="tracker-finance-overview" className="gap-3 p-4 shadow-1 ring-0 bg-gradient-to-br from-brand-50/60 to-card border-brand-200">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div className="min-w-0 basis-full space-y-1 sm:basis-0 sm:flex-1">
            <p className="text-xs font-bold uppercase tracking-wider text-primary">
              Tài chính {reportMonthLabel(month, reportMonths)}
            </p>
            {dashboardQuery.isError ? (
              <p role="alert" className="text-sm text-bad">Không tải được số liệu. Mở báo cáo để thử lại.</p>
            ) : dashboardQuery.isPending ? (
              <p className="text-sm text-muted-foreground">Đang tải số liệu chi tiêu…</p>
            ) : dashboardQuery.data ? (
              <div className="space-y-1">
                <div className="flex items-baseline gap-2">
                  <span data-testid="tracker-finance-total" className="text-2xl font-extrabold text-foreground tabular-nums">
                    {derivedPending ? 'Đang chờ cập nhật' : formatVnd(dashboardQuery.data.f1_total)}
                  </span>
                  <span className="text-xs text-muted-foreground">đã chi</span>
                </div>
                {dashboardQuery.data.previous_period_start && dashboardQuery.data.previous_period_end ? (
                  <p className="text-xs font-medium text-muted-foreground flex items-center gap-1.5 flex-wrap">
                    <span>So với kỳ trước trọn vẹn:</span>
                    {(() => {
                      const delta = dashboardQuery.data.f2_current - dashboardQuery.data.f2_previous
                      const dir = delta > 0 ? 'Nhiều hơn' : delta < 0 ? 'Ít hơn' : 'Bằng kỳ trước'
                      return (
                        <span data-testid="tracker-finance-compare" className="font-bold tabular-nums text-foreground">
                          {dir}{delta !== 0 ? ` ${formatVnd(Math.abs(delta))}` : ''}
                        </span>
                      )
                    })()}
                  </p>
                ) : (
                  <p className="text-xs font-medium text-muted-foreground">
                    <span data-testid="tracker-finance-compare">Chưa đủ kỳ so sánh</span>
                  </p>
                )}
              </div>
            ) : (
              <p className="text-sm font-semibold text-foreground">Chưa có chi tiêu trong kỳ</p>
            )}
          </div>
          <Button
            data-testid="subscription-entry"
            size="default"
            variant="outline"
            className="min-h-11 bg-card shrink-0"
            onClick={() => navigate('/subscription')}
          >
            Đăng ký · {subscriptionsQuery.data?.items.length ?? 0} khoản
          </Button>
        </div>
        <div className="flex flex-wrap items-end justify-between gap-3">
          <label className="flex min-w-0 flex-col gap-2 text-xs font-semibold">
            <span>Tháng báo cáo</span>
            <Input data-testid="tracker-report-month" type="month" value={month} min={minimumReportMonth(reportMonths)} max={currentMonth} className="min-h-11 w-full text-base sm:w-auto"
              onChange={(event) => { const value = event.target.value; if (isSelectableReportMonth(value, reportMonths, currentMonth)) setMonth(value) }} />
          </label>
          <div className="grid grid-cols-4 gap-1 sm:flex" role="group" aria-label="Khoảng báo cáo">
            {([1, 3, 6, 12] as const).map((months) => <Button key={months} size="lg" variant={reportMonths === months ? 'selected' : 'ghost'} aria-pressed={reportMonths === months} onClick={() => chooseReportMonths(months)}>{months === 12 ? '1 năm' : `${months} tháng`}</Button>)}
          </div>
          <Button data-testid="tracker-report-jump" variant="outline" className="min-h-11" onClick={() => {
            selectRegion('report')
            window.requestAnimationFrame(() => document.getElementById('tracker-report')?.scrollIntoView({ block: 'start' }))
          }}>Xem biểu đồ</Button>
        </div>
      </Card>

      <Card id="tracker-report" className="scroll-mt-4 gap-3 p-4 shadow-1 ring-0">
        <Button
          type="button"
          variant="ghost"
          className="flex w-full items-center justify-between gap-3 text-left cursor-pointer select-none h-auto p-0 hover:bg-transparent"
          onClick={() => setRhythmCollapsed(!rhythmCollapsed)}
          data-testid="tracker-report-toggle"
          aria-expanded={!rhythmCollapsed}
        >
          <div className="flex items-center gap-2">
            <h3 className="text-base font-bold">Nhịp ghi & Báo cáo</h3>
          </div>
          {rhythmCollapsed ? (
            <ChevronDown className="size-4 text-muted-foreground" />
          ) : (
            <ChevronUp className="size-4 text-muted-foreground" />
          )}
        </Button>
        {!rhythmCollapsed ? (
          <div className="pt-2">
      <FundingReport month={month} months={reportMonths} onOpenSource={source=>{selectRegion('journal');setRecords({mode:'day',trackerId:source.tracker_id,anchor:toVietnamDateTimeInput(source.occurred_at).slice(0,10),order:'desc',page:0,expanded:true});window.requestAnimationFrame(()=>document.getElementById('tracker-records')?.scrollIntoView({block:'start'}))}}/>
      <DashboardPanel
        dashboard={dashboardQuery.data ?? null}
        monthLabel={reportMonthLabel(month, reportMonths)}
        financeExtra={<div className="flex flex-wrap gap-1" role="group" aria-label="Đổi khoảng báo cáo trong chi tiết">{([1, 3, 6, 12] as const).map((months) => <Button key={months} size="lg" variant={reportMonths === months ? 'selected' : 'ghost'} aria-pressed={reportMonths === months} onClick={() => chooseReportMonths(months)}>{months === 12 ? '1 năm' : `${months} tháng`}</Button>)}</div>}
        trackers={trackers}
        loading={dashboardQuery.isPending}
        error={dashboardQuery.error}
        onRetry={() => void refresh()}
      />
      <div className="mt-4"><TrackerHeatmap key={String(privateUnlocked) + month} trackers={trackers} groups={groups} initialMonth={month} privateUnlocked={privateUnlocked} onDay={(trackerId, day, groupId) => {
        selectRegion('journal')
        setRecords({ mode: 'day', trackerId, groupId, anchor: day, order: 'desc', page: 0, expanded: true })
        window.requestAnimationFrame(() => document.getElementById('tracker-records')?.scrollIntoView({ block: 'start' }))
      }} /></div>
          </div>
        ) : null}
      </Card>

      </section>
      <section id="tracker-region-manage" data-testid="tracker-region-manage" role="tabpanel" aria-labelledby="tracker-tab-manage" hidden={region!=='manage'} className="space-y-5">
      {/* 3. Quản lý nhóm & Tracker (Mặc định thu gọn) */}
      <Card data-testid="tracker-management" className="gap-4 p-4 shadow-1 ring-0">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex min-w-0 items-start gap-2">
            <Layers className="size-4 text-primary" />
            <h3 className="min-w-0 break-words text-base font-bold">Quản lý nhóm & Tracker</h3>
          </div>
          <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto sm:flex-nowrap">
            <Button
              variant="ghost"
              size="sm"
              className="min-h-11 flex-1 text-xs sm:flex-none"
              onClick={() => {
                if (collapsedGroups.size > 0 || unassignedCollapsed) {
                  setCollapsedGroups(new Set())
                  setUnassignedCollapsed(false)
                } else {
                  setCollapsedGroups(new Set(groups.map((g) => g.id)))
                  setUnassignedCollapsed(true)
                }
              }}
            >
              {collapsedGroups.size > 0 || unassignedCollapsed ? 'Mở rộng tất cả' : 'Thu gọn tất cả'}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="min-h-11 flex-1 sm:flex-none"
              aria-label="Thêm nhóm"
              onClick={() => setGroupOpen(true)}
            >
              <Plus data-icon="inline-start" />
              Thêm nhóm
            </Button>
          </div>
        </div>

        {groups.length === 0 && trackers.length === 0 ? (
          <p className="text-sm text-muted-foreground">Chưa có nhóm hoặc tracker nào.</p>
        ) : (
          <div className="space-y-3">
            {groupedData.grouped.map(({ group, trackers: groupTrackers }) => {
              const isCollapsed = collapsedGroups.has(group.id)
              return (
                <div
                  key={group.id}
                  className="rounded-lg border border-border/80 bg-card p-3 shadow-sm transition-all"
                >
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-start sm:justify-between">
                    <Button
                      type="button"
                      variant="ghost"
                      className="flex w-full min-w-0 shrink items-start justify-start gap-2 text-left font-semibold !whitespace-normal [&_*]:!whitespace-normal cursor-pointer select-none h-auto p-0 hover:bg-transparent sm:w-auto sm:flex-1"
                      onClick={() => toggleGroupCollapse(group.id)}
                    >
                      <Folder className="size-4 text-primary shrink-0" />
                      <span className="min-w-0 flex-1"><span data-testid="tracker-group-title" className="block max-w-full break-words text-sm font-bold text-foreground">{group.name}</span><span className="mt-1 inline-block rounded bg-muted px-1.5 py-0.5 text-xs font-normal text-muted-foreground">{trackerKindLabel(group.kind)} · {groupTrackers.length} tracker</span></span>
                      {isCollapsed ? <ChevronDown className="mt-0.5 size-4 shrink-0 text-muted-foreground" /> : <ChevronUp className="mt-0.5 size-4 shrink-0 text-muted-foreground" />}
                    </Button>

                   <div className="flex w-full items-center justify-end gap-1 border-t border-border/50 pt-2 sm:w-auto sm:border-0 sm:pt-0">
                     <Button
                       variant="ghost"
                       size="icon-lg"
                        className="size-11 min-h-11 min-w-11"
                       aria-label={`Sửa nhóm ${group.name}`}
                       onClick={() => setEditingGroup(group)}
                     >
                       <Pencil className="size-3.5" />
                     </Button>
                     <Button
                       variant="ghost"
                       size="icon-lg"
                        className="size-11 min-h-11 min-w-11"
                       aria-label={`Xoá nhóm ${group.name}`}
                       onClick={() => setDeletingGroup(group)}
                     >
                        <Trash2 className="size-3.5" />
                      </Button>
                    </div>
                  </div>

                  {!isCollapsed ? (
                    <div className="mt-3 space-y-2 border-t border-border/50 pt-2">
                      {groupTrackers.length > 0 ? (
                        groupTrackers.map((tracker) => (
                          <div
                            key={tracker.id}
                            data-testid="tracker-management-row"
                            data-private={tracker.is_private}
                            className={cn('flex flex-col items-stretch gap-2 rounded-md bg-muted/40 p-2.5 sm:flex-row sm:items-center sm:justify-between', tracker.is_private && PRIVATE_SURFACE_CLASS)}
                          >
                            <div className="min-w-0">
                              <p className="max-w-full break-words text-sm font-semibold">
                                {tracker.name}
                              </p>
                              {tracker.is_private ? <PrivateMarker /> : null}
                              <p className="text-xs text-muted-foreground">
                                {tracker.input_mode === 'event'
                                  ? 'Một chạm'
                                  : tracker.input_mode === 'money'
                                    ? 'Số tiền'
                                    : `Số lượng (${tracker.unit ?? 'đơn vị'})`}
                                {tracker.reminder_time ? ` · ${formatReminderSummary(tracker) ?? `Nhắc ${tracker.reminder_time}`}` : ''}
                              </p>
                            </div>
                            <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 sm:justify-end sm:border-0 sm:pt-0">
                              <label className="flex min-h-11 items-center gap-1.5 text-xs font-semibold">
                                <Checkbox
                                  data-testid="tracker-private-toggle"
                                  data-tracker-id={tracker.id}
                                  className="size-4 rounded-[4px]"
                                  checked={tracker.is_private}
                                  disabled={!tracker.is_private && !privateUnlocked}
                                  onCheckedChange={(checked) =>
                                    writes.updateTracker.mutate(
                                      { trackerId: tracker.id, payload: { is_private: checked === true } },
                                      { onError: (error) => toast.error(errorMessage(error)) },
                                    )
                                  }
                               />
                              Riêng tư
                            </label>
                           <Button
                             data-testid="tracker-edit"
                             data-tracker-id={tracker.id}
                             variant="ghost"
                             size="icon-lg"
                              className="size-11 min-h-11 min-w-11"
                             aria-label={`Sửa ${tracker.name}`}
                             onClick={(e) => {
                               editReturnRef.current = e.currentTarget
                               setEditingTracker(tracker)
                             }}
                           >
                             <Pencil className="size-3.5" />
                           </Button>
                             <Button
                               data-testid="tracker-archive"
                               data-tracker-id={tracker.id}
                               variant="ghost"
                               size="icon-lg"
                                className="size-11 min-h-11 min-w-11"
                               aria-label={`Lưu trữ ${tracker.name}`}
                               onClick={() => setArchiveFor(tracker)}
                             >
                                <Archive className="size-3.5" />
                              </Button>
                            </div>
                          </div>
                        ))
                      ) : (
                        <p className="text-xs text-muted-foreground py-1">Chưa có tracker nào trong nhóm này.</p>
                      )}
                    </div>
                  ) : null}
                </div>
              )
            })}

            {groupedData.unassigned.length > 0 ? (
              <div className="rounded-lg border border-border/80 bg-card p-3 shadow-sm">
                <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                  <Button
                    type="button"
                    variant="ghost"
                    className="flex min-w-0 w-full items-center justify-start gap-2 text-left font-semibold cursor-pointer select-none h-auto p-0 hover:bg-transparent"
                    onClick={() => setUnassignedCollapsed(!unassignedCollapsed)}
                  >
                    <Sparkles className="size-4 text-muted-foreground shrink-0" />
                    <span className="text-sm font-bold">Tracker chưa phân nhóm</span>
                    <span className="rounded bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
                      {groupedData.unassigned.length} tracker
                    </span>
                    {unassignedCollapsed ? (
                      <ChevronDown className="size-4 text-muted-foreground ml-auto" />
                    ) : (
                      <ChevronUp className="size-4 text-muted-foreground ml-auto" />
                    )}
                  </Button>
                </div>

                {!unassignedCollapsed ? (
                  <div className="mt-3 space-y-2 border-t border-border/50 pt-2">
                    {groupedData.unassigned.map((tracker) => (
                      <div
                        key={tracker.id}
                        data-testid="tracker-management-row"
                        data-private={tracker.is_private}
                        className={cn('flex flex-col items-stretch gap-2 rounded-md bg-muted/40 p-2.5 sm:flex-row sm:items-center sm:justify-between', tracker.is_private && PRIVATE_SURFACE_CLASS)}
                      >
                        <div className="min-w-0">
                          <p className="max-w-full break-words text-sm font-semibold">
                            {tracker.name}
                          </p>
                          {tracker.is_private ? <PrivateMarker /> : null}
                          <p className="text-xs text-muted-foreground">
                            {tracker.input_mode === 'event'
                              ? 'Một chạm'
                              : tracker.input_mode === 'money'
                                ? 'Số tiền'
                                : `Số lượng (${tracker.unit ?? 'đơn vị'})`}
                            {tracker.reminder_time ? ` · ${formatReminderSummary(tracker) ?? `Nhắc ${tracker.reminder_time}`}` : ''}
                          </p>
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/50 pt-2 sm:justify-end sm:border-0 sm:pt-0">
                          <label className="flex min-h-11 items-center gap-1.5 text-xs font-semibold">
                            <Checkbox
                              data-testid="tracker-private-toggle"
                              data-tracker-id={tracker.id}
                              className="size-4 rounded-[4px]"
                              checked={tracker.is_private}
                              disabled={!tracker.is_private && !privateUnlocked}
                              onCheckedChange={(checked) =>
                                writes.updateTracker.mutate(
                                  { trackerId: tracker.id, payload: { is_private: checked === true } },
                                  { onError: (error) => toast.error(errorMessage(error)) },
                               )
                             }
                           />
                          Riêng tư
                        </label>
                       <Button
                         data-testid="tracker-edit"
                         data-tracker-id={tracker.id}
                         variant="ghost"
                         size="icon-lg"
                          className="size-11 min-h-11 min-w-11"
                         aria-label={`Sửa ${tracker.name}`}
                         onClick={(e) => {
                           editReturnRef.current = e.currentTarget
                           setEditingTracker(tracker)
                         }}
                       >
                         <Pencil className="size-3.5" />
                       </Button>
                         <Button
                           data-testid="tracker-archive"
                           data-tracker-id={tracker.id}
                           variant="ghost"
                           size="icon-lg"
                            className="size-11 min-h-11 min-w-11"
                           aria-label={`Lưu trữ ${tracker.name}`}
                           onClick={() => setArchiveFor(tracker)}
                         >
                            <Archive className="size-3.5" />
                          </Button>
                        </div>
                      </div>
                    ))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        )}
      </Card>

      </section>
      <Dialog open={createOpen} onOpenChange={(open) => !open && setCreateOpen(false)}>
        <DialogContent
          data-testid="tracker-dialog"
          className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
          onCloseAutoFocus={(event) => {
            const opener = createReturnRef.current
            if (!opener?.isConnected) return
            event.preventDefault()
            opener.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>Tracker mới</DialogTitle>
            <DialogDescription>Tạo một nút ghi một chạm mới.</DialogDescription>
          </DialogHeader>
          <TrackerForm
            groups={groups}
            pending={pendingForm}
            privateLocked={!privateUnlocked}
            onSubmit={submitTracker}
            onCancel={() => setCreateOpen(false)}
          />
        </DialogContent>
      </Dialog>

     <Dialog open={editingTracker !== null} onOpenChange={(open) => !open && setEditingTracker(null)}>
       <DialogContent
         data-testid="tracker-dialog"
         className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg"
         onCloseAutoFocus={(event) => {
           const opener = editReturnRef.current
           if (!opener?.isConnected) return
           event.preventDefault()
           opener.focus()
         }}
       >
         <DialogHeader>
            <DialogTitle>Sửa tracker</DialogTitle>
            <DialogDescription>Cập nhật thông tin của tracker này.</DialogDescription>
          </DialogHeader>
          {editingTracker ? (
            <TrackerForm
              initial={editingTracker}
              groups={groups}
              pending={pendingForm}
              privateLocked={!privateUnlocked}
              onSubmit={submitTracker}
              onCancel={() => setEditingTracker(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog open={groupOpen} onOpenChange={(open) => !open && setGroupOpen(false)}>
        <DialogContent data-testid="group-dialog">
          <DialogHeader>
            <DialogTitle>Nhóm mới</DialogTitle>
            <DialogDescription>Nhóm các tracker cùng loại lại với nhau.</DialogDescription>
          </DialogHeader>
          <GroupForm
            pending={pendingGroup}
            onSubmit={(payload) =>
              writes.createGroup.mutate(payload, {
                onSuccess: () => setGroupOpen(false),
                onError: (error) => toast.error(errorMessage(error)),
              })
            }
            onCancel={() => setGroupOpen(false)}
          />
        </DialogContent>
      </Dialog>

      <Dialog
        open={editingGroup !== null}
        onOpenChange={(open) => !open && setEditingGroup(null)}
      >
        <DialogContent data-testid="group-dialog">
          <DialogHeader>
            <DialogTitle>Sửa nhóm</DialogTitle>
            <DialogDescription>Cập nhật tên nhóm này.</DialogDescription>
          </DialogHeader>
          {editingGroup ? (
            <GroupForm
              initial={editingGroup}
              pending={pendingGroup}
              onSubmit={(payload) =>
                writes.updateGroup.mutate(
                  { groupId: editingGroup.id, payload },
                  {
                    onSuccess: () => setEditingGroup(null),
                    onError: (error) => toast.error(errorMessage(error)),
                  },
                )
              }
              onCancel={() => setEditingGroup(null)}
            />
          ) : null}
        </DialogContent>
      </Dialog>

      <Dialog
        open={deletingGroup !== null}
        onOpenChange={(open) => !open && setDeletingGroup(null)}
      >
        <DialogContent data-testid="group-delete-dialog">
          <DialogHeader>
            <DialogTitle>Xoá nhóm?</DialogTitle>
            <DialogDescription>
              {deletingGroup
                ? `“${deletingGroup.name}” sẽ bị xoá. Các tracker trong nhóm được bỏ nhóm lại, không bị xoá.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="destructive"
              size="lg"
              className="min-h-11"
              onClick={() => {
                if (!deletingGroup) return
                writes.deleteGroup.mutate(deletingGroup.id, {
                  onSuccess: () =>
                    toast(<span>Đã xoá nhóm “{deletingGroup.name}”</span>, { duration: 10_000 }),
                  onError: (error) => toast.error(errorMessage(error)),
                })
                setDeletingGroup(null)
              }}
            >
              Xoá nhóm
            </Button>
            <Button size="lg" variant="outline" className="min-h-11" onClick={() => setDeletingGroup(null)}>
              Huỷ
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog
        open={backdateFor !== null}
        onOpenChange={(open) => !open && setBackdateFor(null)}
      >
        <DialogContent data-testid="tracker-backdate-dialog">
          <DialogHeader>
            <DialogTitle>Ghi lùi giờ</DialogTitle>
            <DialogDescription>
              {backdateFor ? `Ghi cho “${backdateFor.name}” vào một thời điểm trước.` : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-3">
              {backdateFor && backdateFor.input_mode !== 'event' ? (
                <label className="block space-y-1.5 text-sm font-semibold">
                  <span>{backdateFor.input_mode === 'money' ? 'Số tiền' : `Số lượng (${backdateFor.unit ?? 'đơn vị'})`}</span>
                  <Input data-testid="tracker-backdate-amount" className="min-h-11 text-base" inputMode="decimal" value={backdateInput} onChange={event => setBackdateInput(backdateFor.input_mode === 'money' ? digitsOnly(event.target.value) : decimalInput(event.target.value))} disabled={writes.createEntry.isPending} />
                </label>
              ) : null}
            <div className="grid grid-cols-2 gap-2">
              <Button
                variant={backdateChoice === 'yesterday' ? 'secondary' : 'ghost'}
                className="min-h-11"
                onClick={() => setBackdateChoice('yesterday')}
              >
                Hôm qua
              </Button>
              <Button
                variant={backdateChoice === '2h' ? 'secondary' : 'ghost'}
                className="min-h-11"
                onClick={() => setBackdateChoice('2h')}
              >
                2 giờ trước
              </Button>
            </div>
            <label className="flex items-center gap-2 text-sm font-semibold">
              <Clock className="size-4 text-muted-foreground" />
              <Input
                className="h-10 bg-card"
                type="datetime-local"
                value={backdateCustom}
                onChange={(event) => {
                  setBackdateCustom(event.target.value)
                  if (event.target.value) setBackdateChoice('custom')
                }}
              />
            </label>
            {backdateFor?.input_mode==='money'&&backdateFor.direction==='out'?<FundingSelector value={backdateFunding} onChange={setBackdateFunding} disabled={writes.createEntry.isPending}/>:null}
            <Button size="lg" className="min-h-11 w-full" onClick={() => void submitBackdate()} disabled={writes.createEntry.isPending || backdateFunding==='locked' || !!backdateFor && (lockedIds.has(backdateFor.id) || backdateFor.input_mode !== 'event' && !canSubmitAmount(backdateInput))}>
              {writes.createEntry.isPending ? 'Đang ghi…' : 'Ghi'}
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={archiveFor !== null} onOpenChange={(open) => !open && setArchiveFor(null)}>
        <DialogContent data-testid="tracker-archive-dialog">
          <DialogHeader>
            <DialogTitle>Lưu trữ tracker?</DialogTitle>
            <DialogDescription>
              {archiveFor
                ? `“${archiveFor.name}” sẽ biến mất khỏi lưới ghi, nhưng lịch sử bản ghi vẫn được giữ.`
                : ''}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-wrap gap-2">
            <Button
              variant="destructive"
              size="lg"
              className="min-h-11"
              onClick={() => {
                if (!archiveFor) return
                writes.archiveTracker.mutate(archiveFor.id, {
                  onSuccess: () => {
                    setArchiveFor(null)
                    toast(<span>Đã lưu trữ “{archiveFor.name}”</span>, {
                      duration: 10_000,
                      action: {
                        label: 'Hoàn tác',
                        onClick: () => undoRestoreTracker(archiveFor.id),
                      },
                    })
                  },
                  onError: (error) => toast.error(errorMessage(error)),
                })
              }}
            >
              Lưu trữ
            </Button>
            <Button size="lg" variant="outline" className="min-h-11" onClick={() => setArchiveFor(null)}>
              Huỷ
            </Button>
          </div>
        </DialogContent>
      </Dialog>

      {captureTarget && <Dialog open onOpenChange={open => { if (!open) onCaptureTargetClose?.() }}>
        <DialogContent data-testid="tracker-notification-capture" className="max-h-[90dvh] overflow-y-auto">
          <DialogHeader>
            <DialogTitle>{captureTracker ? `Ghi nhận · ${captureTracker.name}` : 'Ghi nhận tracker'}</DialogTitle>
            <DialogDescription>Nhập giá trị để tạo bản ghi.</DialogDescription>
          </DialogHeader>
          {captureTracker && captureTracker.input_mode !== 'event' ? <TrackerCard key={captureTracker.id}
            tracker={captureTracker} startWithAmount onCancelCapture={onCaptureTargetClose}
            locked={lockedIds.has(captureTracker.id)} pending={capturingIds.has(captureTracker.id)}
            onBackdate={() => onCaptureTargetClose?.()}
            onCapture={async (input, funding) => {
              const saved = await capture(captureTracker, input, undefined, funding)
              if (saved) onCaptureTargetClose?.()
              return saved
            }} />
            : trackersQuery.isPending ? <p role="status">Đang tải tracker…</p>
              : <p role="status">Tracker không còn hiển thị hoặc đã đổi kiểu ghi nhận.</p>}
        </DialogContent>
      </Dialog>}

      {editingEntry ? (
        <EntryEditDialog
          key={editingEntry.id}
          entry={editingEntry}
          tracker={entryTracker}
          pending={writes.updateEntry.isPending}
          onClose={() => {
            // M11: closing the dialog while the PATCH is in flight would discard
            // the user's draft on failure — keep it mounted until it settles.
            if (!writes.updateEntry.isPending) setEditingEntry(null)
          }}
          onSubmit={submitEntry}
        />
      ) : null}
    </div>
  )
}
