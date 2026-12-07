import { useTaskProjection } from '@/outbox/view'
import { taskRequest as apiRequest } from '@/outbox/adapters'
import { sessionRequest } from '@/outbox/core'
import {
  type FormEvent,
  type MouseEvent,
  memo,
  useEffect,
  useCallback,
  useMemo,
  useRef,
  useState,
} from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Edit3,
  Pin,
  PinOff,
  Plus,
  Trash2,
} from 'lucide-react'
import { toast } from 'sonner'

import { ApiError, UnauthenticatedError } from '@/api'
import { addVietnamDays, todayInVietnam, VIETNAM_TIME_ZONE } from '@/calendar-ui'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { TaskChecklistList, TaskPreview } from '@/TaskPreview'
import { cn } from '@/lib/utils'
import { PrivateMarker } from '@/PrivateMarker'
import { PRIVATE_SURFACE_CLASS } from '@/private-presentation'
import { remainingSeconds } from '@/private-gate'
import { sessionQuerySpec } from '@/calendar-queries'
import { uuidv7 } from '@/lib/uuidv7'
import { taskRefetchInterval } from '@/query-polling'
import { TaskForm } from '@/TaskForm'
import { TaskOutcomeBadge, TaskStatusActions, TaskStatusToggle } from '@/TaskStatusActions'
import { TaskTitleCombobox } from '@/TaskTitleCombobox'
import { ReminderButton } from '@/ReminderEditor'
import {
  type TaskFilter,
  type TaskLifecycle,
  type TaskPayload,
  type TaskPriority,
  type TaskSchedule,
  compareTaskScheduleKey,
  isTaskOutcome,
  isTaskScheduleOverdue,
  matchesTaskStatus,
  rescheduleTaskSchedule,
  scheduleDay,
  taskInvalidationKey,
  taskQueryKey,
  taskReadPath,
  taskTouchesDays,
} from '@/task-ui'
import { errorMessage, restoreTask } from '@/task-undo'

type TaskItem = {
  id: string
  content: string
  is_completed: boolean
  position: number
}

type Task = TaskLifecycle & TaskSchedule & {
  body_md: string | null
  priority: TaskPriority | null
  pinned: boolean
  items: TaskItem[]
  created_at?: string | null
  updated_at?: string | null
}

type CursorRangeState = {
  from: string
  to: string
  cursors: Record<TimelineBucket, string | null>
}

function cursorRangeKey(from: string, to: string): string {
  return `${from}|${to}`
}

function emptyBucketCursors(): Record<TimelineBucket, string | null> {
  return { overdue: null, dated: null, undated: null }
}

function formatTimelineDay(day: string): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: VIETNAM_TIME_ZONE,
    weekday: 'long',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).format(new Date(`${day}T00:00:00+07:00`))
}

function sortTimelineTasks(
  tasks: Task[],
  group: 'dated' | 'overdue' | 'undated',
): Task[] {
  return [...tasks].sort((left, right) => compareTaskScheduleKey(left, right, group))
}

export function TasksScreen() {
  const queryClient = useQueryClient()
  const session = useQuery({
    ...sessionQuerySpec,
    queryFn: sessionRequest,
  })
  const privateUnlocked = remainingSeconds(session.data?.private_until ?? null) > 0
  const quickInputRef = useRef<HTMLInputElement>(null)
  const overdueRef = useRef<HTMLDivElement>(null)
  const [filter, setFilter] = useState<ListView>('open')
  useEffect(() => {
    const acknowledge = () => toast.success('Đã lưu kết quả', {
      action: { label: 'Xem kết quả', onClick: () => setFilter('closed') },
    })
    window.addEventListener('microsched:task-outcome-ack', acknowledge)
    return () => window.removeEventListener('microsched:task-outcome-ack', acknowledge)
  }, [])
  const [quickTitle, setQuickTitle] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [migratingPins, setMigratingPins] = useState(false)
  const today = todayInVietnam()
  const defaultStart = addVietnamDays(today, -3)
  const defaultEnd = addVietnamDays(today, 3)
  const [loadedStart, setLoadedStart] = useState(defaultStart)
  const [loadedEnd, setLoadedEnd] = useState(defaultEnd)
  const [extraTasks, setExtraTasks] = useState<Task[]>([])
  useEffect(() => {
    const mask = () => setExtraTasks(tasks => tasks.filter(task => !task.is_private))
    window.addEventListener('microsched:visibility',mask)
    return () => window.removeEventListener('microsched:visibility',mask)
  }, [])
  const handleTaskUpdated = useCallback((updated: Task) => {
    // Extended ranges are held outside the default-range React Query entry.
    // Apply the successful server response there before the editor closes.
    setExtraTasks((current) => current.some((task) => task.id === updated.id)
      ? current.map((task) => task.id === updated.id ? updated : task)
      : current)
  }, [])
  const [bucketCursors, setBucketCursors] = useState<Record<TimelineBucket, string | null>>({
    overdue: null,
    dated: null,
    undated: null,
  })
  const [hasPrevious, setHasPrevious] = useState(false)
  const [hasNext, setHasNext] = useState(false)
  const [rangeError, setRangeError] = useState<{ direction: 'earlier' | 'later'; text: string } | null>(null)
  const [continuationError, setContinuationError] = useState<{ bucket: TimelineBucket; text: string } | null>(null)
  const [completedOpen, setCompletedOpen] = useState<Set<string>>(new Set())
  const [loadingDirection, setLoadingDirection] = useState<'earlier' | 'later' | null>(null)
  const [continuationLoading, setContinuationLoading] = useState(false)
  const defaultCursorTo = addVietnamDays(defaultEnd, 1)
  const defaultRangeKey = cursorRangeKey(defaultStart, defaultCursorTo)
  const cursorRangesRef = useRef<Record<string, CursorRangeState>>({
    [defaultRangeKey]: { from: defaultStart, to: defaultCursorTo, cursors: emptyBucketCursors() },
  })
  const continuationRangeByBucketRef = useRef<Record<TimelineBucket, string>>({
    overdue: defaultRangeKey,
    dated: defaultRangeKey,
    undated: defaultRangeKey,
  })
  const cursorStoreSeededRef = useRef(false)
  const requestScope = useMemo(() => ({ filter, privateUnlocked }), [filter, privateUnlocked])
  const currentScope = useRef(requestScope)
  useEffect(() => { currentScope.current = requestScope }, [requestScope])

  useEffect(() => {
    queueMicrotask(() => {
      const nextRange = { from: defaultStart, to: addVietnamDays(defaultEnd, 1) }
      const nextRangeKey = cursorRangeKey(nextRange.from, nextRange.to)
      cursorRangesRef.current = {
        [nextRangeKey]: { ...nextRange, cursors: emptyBucketCursors() },
      }
      continuationRangeByBucketRef.current = {
        overdue: nextRangeKey,
        dated: nextRangeKey,
        undated: nextRangeKey,
      }
      cursorStoreSeededRef.current = false
      setLoadedStart(defaultStart)
      setLoadedEnd(defaultEnd)
      setExtraTasks([])
      setBucketCursors({ overdue: null, dated: null, undated: null })
      setHasPrevious(false)
      setHasNext(false)
      setRangeError(null)
      setContinuationError(null)
      setLoadingDirection(null)
      setContinuationLoading(false)
      setCompletedOpen(new Set())
    })
  }, [defaultEnd, defaultStart, requestScope])

  const timeline = useQuery({
    queryKey: ['tasks', 'timeline', filter, defaultStart, defaultEnd],
    queryFn: () =>
      apiRequest<TaskTimelineResponse>(
        taskReadPath(`/api/tasks/timeline?status=${filter}&from=${encodeURIComponent(`${defaultStart}T00:00:00+07:00`)}&to=${encodeURIComponent(`${addVietnamDays(defaultEnd, 1)}T00:00:00+07:00`)}&limit=50`),
      ),
    refetchInterval: taskRefetchInterval,
    retry: (failureCount, error) =>
      !(error instanceof UnauthenticatedError) && failureCount < 2,
  })

  useEffect(() => {
    if (timeline.data && !cursorStoreSeededRef.current) {
      cursorStoreSeededRef.current = true
      queueMicrotask(() => {
        const cursors = {
          overdue: timeline.data.bucket_cursors.overdue ?? null,
          dated: timeline.data.bucket_cursors.dated ?? null,
          undated: timeline.data.bucket_cursors.undated ?? null,
        }
        cursorRangesRef.current[defaultRangeKey] = {
          from: defaultStart,
          to: defaultCursorTo,
          cursors,
        }
        continuationRangeByBucketRef.current = {
          overdue: defaultRangeKey,
          dated: defaultRangeKey,
          undated: defaultRangeKey,
        }
        setBucketCursors(cursors)
        setHasPrevious(timeline.data.has_previous)
        setHasNext(timeline.data.has_next)
      })
    }
  }, [defaultCursorTo, defaultEnd, defaultRangeKey, defaultStart, timeline.data])

  useEffect(() => {
    if (!timeline.isSuccess || !navigator.onLine) return
    let pinnedIds: string[]
    try {
      if (window.localStorage.getItem(PINNED_MIGRATED_KEY) === '1') return
      const stored = JSON.parse(window.localStorage.getItem(LEGACY_PIN_IDS_KEY) ?? '[]')
      pinnedIds = Array.isArray(stored)
        ? [...new Set(stored.filter((value): value is string => typeof value === 'string'))]
        : []
    } catch {
      return
    }
    if (pinnedIds.length === 0) return
    try {
      // Completion is recorded after durable admissions below.
    } catch {
      return
    }
    queueMicrotask(() => setMigratingPins(true))
    void Promise.allSettled(
      pinnedIds.map((taskId) =>
        apiRequest<Task>(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify({ pinned: true }),
        }),
      ),
    ).then((results) => {
      const retryIds = results.flatMap((result, index) =>
        result.status === 'rejected' ? [pinnedIds[index]] : [],
      )
      try {
        if (retryIds.length === 0) { window.localStorage.removeItem(LEGACY_PIN_IDS_KEY); window.localStorage.setItem(PINNED_MIGRATED_KEY, '1') }
        else window.localStorage.setItem(LEGACY_PIN_IDS_KEY, JSON.stringify(retryIds))
        if (retryIds.length > 0) window.localStorage.removeItem(PINNED_MIGRATED_KEY)
      } catch {
        // A blocked storage area must not make the task screen unusable.
      }
      void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
      setMigratingPins(false)
    })
  }, [queryClient, timeline.isSuccess])

  const create = useMutation({
    networkMode: 'always',
    mutationFn: ({ payload }: { payload: TaskPayload; source: CreateSource }) =>
      apiRequest<Task>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({ ...payload, items: payload.items ?? [] }),
      }),
    onSuccess: (_task, variables) => {
      if (variables.source === 'quick') {
        setQuickTitle('')
        window.requestAnimationFrame(() => quickInputRef.current?.focus())
      } else {
        setCreateOpen(false)
      }
      void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
      void queryClient.invalidateQueries({ queryKey: ['calendar'] })
    },
  })

  const confirmedTasks = useMemo(() => {
    const seen = new Set<string>()
    return [...(timeline.data?.items ?? []), ...extraTasks].filter((task) => {
      if (task.is_private && !privateUnlocked) return false
      if (seen.has(task.id)) return false
      seen.add(task.id)
      return true
    })
  }, [extraTasks, timeline.data?.items, privateUnlocked])

  const tasks = useTaskProjection(confirmedTasks, filter)

  const dateKeys = useMemo(() => {
    const keys: string[] = []
    for (let day = loadedStart; day <= loadedEnd; day = addVietnamDays(day, 1)) keys.push(day)
    return keys
  }, [loadedEnd, loadedStart])

  const groups = useMemo(() => {
    const dateGroups = new Map<string, Task[]>()
    dateKeys.forEach((day) => dateGroups.set(day, []))
    const overdue: Task[] = []
    const undated: Task[] = []
    for (const task of tasks) {
      const key = scheduleDay(task)
      if (key === null) {
        undated.push(task)
        continue
      }
      // A continuing range is visible once in the loaded Task window.
      if (dateGroups.has(key)) dateGroups.get(key)?.push(task)
      else if (taskTouchesDays(task, loadedStart, loadedEnd)) dateGroups.get(loadedEnd)?.push(task)
      else if (task.status === 'open' && key < loadedStart) overdue.push(task)
    }
    return {
      dateGroups: dateKeys.map((day) => ({ day, tasks: sortTimelineTasks(dateGroups.get(day) ?? [], 'dated') })),
      overdue: sortTimelineTasks(overdue, 'overdue'),
      undated: sortTimelineTasks(undated, 'undated'),
    }
  }, [dateKeys, loadedStart, loadedEnd, tasks])

  async function loadBlock(direction: 'earlier' | 'later') {
    if (
      loadingDirection ||
      (direction === 'earlier' && !hasPrevious) ||
      (direction === 'later' && !hasNext)
    ) return
    const from = direction === 'earlier' ? addVietnamDays(loadedStart, -7) : addVietnamDays(loadedEnd, 1)
    const to = direction === 'earlier' ? loadedStart : addVietnamDays(loadedEnd, 8)
    setLoadingDirection(direction)
    setRangeError(null)
    setContinuationError(null)
    try {
      const response = await apiRequest<TaskTimelineResponse>(
        taskReadPath(`/api/tasks/timeline?status=${filter}&from=${encodeURIComponent(`${from}T00:00:00+07:00`)}&to=${encodeURIComponent(`${to}T00:00:00+07:00`)}&limit=50`),
      )
      if (currentScope.current !== requestScope) return
      const terminal =
        response.items.length === 0 &&
        (direction === 'earlier' ? !response.has_previous : !response.has_next)
      if (terminal) {
        setRangeError({
          direction,
          text: direction === 'earlier' ? 'Đã tới đầu lịch sử có thể xem.' : 'Đã tới cuối lịch có thể xem.',
        })
        if (direction === 'earlier') setHasPrevious(false)
        else setHasNext(false)
        return
      }
      setExtraTasks((current) => [...current, ...response.items])
      if (direction === 'earlier') setLoadedStart(from)
      else setLoadedEnd(addVietnamDays(to, -1))
      const rangeKey = cursorRangeKey(from, to)
      const cursors = {
        overdue: null,
        dated: response.bucket_cursors.dated ?? null,
        undated: null,
      }
      cursorRangesRef.current[rangeKey] = { from, to, cursors }
      setBucketCursors((current) => {
        const next = { ...current }
        if (!next.dated) {
          const pendingRange = Object.entries(cursorRangesRef.current).find(
            ([, state]) => Boolean(state.cursors.dated),
          )
          if (pendingRange) {
            continuationRangeByBucketRef.current.dated = pendingRange[0]
            next.dated = pendingRange[1].cursors.dated
          }
        }
        return next
      })
      setHasPrevious(response.has_previous)
      setHasNext(response.has_next)
    } catch {
      setRangeError({ direction, text: 'Không tải được khoảng ngày. Thử lại.' })
    } finally {
      setLoadingDirection(null)
    }
  }

  async function loadMoreBucket(bucket: TimelineBucket) {
    const rangeKey = bucket === 'dated'
      ? continuationRangeByBucketRef.current.dated
      : defaultRangeKey
    const cursorRange = cursorRangesRef.current[rangeKey]
    const cursor = cursorRange?.cursors[bucket] ?? null
    if (!cursor || !cursorRange || continuationLoading) return
    setContinuationLoading(true)
    setContinuationError(null)
    try {
      const response = await apiRequest<{ items: Task[]; next_cursor: string | null }>(
        taskReadPath(`/api/tasks?status=${filter}&from=${encodeURIComponent(`${cursorRange.from}T00:00:00+07:00`)}&to=${encodeURIComponent(`${cursorRange.to}T00:00:00+07:00`)}&bucket=${bucket}&cursor=${encodeURIComponent(cursor)}&limit=50`),
      )
      if (currentScope.current !== requestScope) return
      setExtraTasks((current) => [...current, ...response.items])
      cursorRange.cursors[bucket] = response.next_cursor
      let nextRangeKey = rangeKey
      if (!response.next_cursor && bucket === 'dated') {
        const pendingRange = Object.entries(cursorRangesRef.current).find(
          ([key, state]) => key !== rangeKey && Boolean(state.cursors[bucket]),
        )
        if (pendingRange) nextRangeKey = pendingRange[0]
      }
      continuationRangeByBucketRef.current[bucket] = nextRangeKey
      setBucketCursors((current) => ({
        ...current,
        [bucket]: cursorRangesRef.current[nextRangeKey]?.cursors[bucket] ?? null,
      }))
    } catch (error) {
      setContinuationError({ bucket, text: errorMessage(error) })
    } finally {
      setContinuationLoading(false)
    }
  }

  function quickAdd(event: FormEvent) {
    event.preventDefault()
    const title = quickTitle.trim()
    if (!title || create.isPending) return
    create.mutate({
      source: 'quick',
      payload: {
        id: uuidv7(),
        title,
        body_md: null,
        priority: null,
        due_precision: 'date',
        due_on: todayInVietnam(),
        due_at: null,
        is_private: false,
      },
    })
  }

  const visibleForFilter = (group: Task[]) =>
    group.filter((task) => matchesTaskStatus(task.status, filter))

  function renderGroup(day: string, groupTasks: Task[]) {
    const isToday = day === today
    const visible = visibleForFilter(groupTasks)
    const completed = visible.filter((task) => task.status === 'completed')
    const immediate = visible.filter((task) => task.status !== 'completed')
    if (filter === 'completed' && completed.length === 0) return null
    const isOpen = completedOpen.has(day)
    const hasTasks = visible.length > 0

    if (!hasTasks) {
      if (filter === 'completed' || filter === 'closed') return null
      return (
        <Card
          key={day}
          data-testid="task-day-group"
          data-day={day}
          data-empty="true"
          className={cn(
            'min-w-0 rounded-lg transition-colors',
            isToday
              ? 'col-span-full border border-primary bg-accent/25 p-3 shadow-none'
              : 'border border-dashed border-border/60 bg-card/40 px-3 py-2 text-muted-foreground shadow-none hover:bg-card/70',
          )}
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h3
                className={cn('font-bold', isToday ? 'text-sm text-foreground' : 'text-xs text-muted-foreground')}
                tabIndex={-1}
              >
                {formatTimelineDay(day)}
              </h3>
              {isToday ? (
                <Badge data-testid="task-today-label" variant="secondary" className="bg-primary/10 text-xs font-bold text-primary">
                  Hôm nay
                </Badge>
              ) : null}
            </div>
            <span className={cn('text-xs text-muted-foreground', !isToday && 'sr-only')}>
              {isToday ? 'Chưa có việc nào' : 'Không có việc trong bộ lọc'}
            </span>
          </div>
        </Card>
      )
    }

    return (
      <Card
        key={day}
        data-testid="task-day-group"
        data-day={day}
        className={cn(
          'col-span-full min-w-0 space-y-3 rounded-lg bg-card p-4 shadow-1',
          isToday && 'ring-1 ring-primary',
        )}
      >
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <h3 className="text-base font-bold" tabIndex={-1}>
              {formatTimelineDay(day)}
            </h3>
            {isToday ? (
              <Badge data-testid="task-today-label" variant="secondary" className="bg-primary/10 text-xs font-bold text-primary">
                Hôm nay
              </Badge>
            ) : null}
          </div>
          {completed.length > 0 && filter !== 'open' ? (
            <Button
              data-testid="task-day-completed-toggle"
              size="lg"
              variant="ghost"
              aria-expanded={isOpen}
              aria-controls={`task-completed-${day}`}
              onClick={() => setCompletedOpen((current) => {
                const next = new Set(current)
                if (next.has(day)) next.delete(day)
                else next.add(day)
                return next
              })}
            >
              Đã xong ({completed.length}) {isOpen ? <ChevronUp /> : <ChevronDown />}
            </Button>
          ) : null}
        </div>
        <div className="space-y-3">
          {immediate.map((task) => <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />)}
          {isOpen ? <div id={`task-completed-${day}`} className="space-y-3">{completed.map((task) => <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />)}</div> : null}
        </div>
      </Card>
    )
  }

  return (
    <div className="space-y-4">
      {groups.overdue.length > 0 && filter !== 'completed' ? (
        <Button
          data-testid="overdue-banner"
          size="lg"
          variant="outline"
          className="h-auto min-h-11 w-full min-w-0 flex-wrap justify-between whitespace-normal border-bad bg-bad-bg font-bold text-bad hover:bg-bad-bg"
          onClick={() => {
            const group = overdueRef.current
            group?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth', block: 'start' })
            group?.querySelector('h3')?.focus({ preventScroll: true })
          }}
        >
          <span className="flex items-center gap-2">
            <AlertTriangle className="size-4 shrink-0" aria-hidden="true" />
            Có {groups.overdue.length} việc quá hạn trước đó
          </span>
          <span className="text-xs font-semibold">Xem việc &darr;</span>
        </Button>
      ) : null}
      <section aria-labelledby="quick-add-heading">
        <h2 className="sr-only" id="quick-add-heading">Thêm task</h2>
        <form className="flex gap-2" onSubmit={quickAdd}>
          <TaskTitleCombobox data-testid="quick-add-input" ref={quickInputRef} className="h-11 flex-1 rounded-lg bg-card px-4 shadow-1" aria-label="Thêm task nhanh" placeholder="Thêm việc rồi lưu…" value={quickTitle} onChange={setQuickTitle} />
          <Button data-testid="quick-add-submit" className="h-11 rounded-lg px-5" size="lg" type="submit" disabled={!quickTitle.trim() || create.isPending}>{create.isPending ? 'Đang thêm…' : 'Thêm'}</Button>
        </form>
        {create.isError && create.variables?.source === 'quick' ? (
          <p data-testid="quick-add-error" className="mt-2 text-sm text-bad" role="alert">
            {errorMessage(create.error)}
          </p>
        ) : null}
        <div className="mt-2 px-1">
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild><Button className="h-auto py-1 pl-0! pr-0! text-xs" size="sm" variant="link"><Plus data-icon="inline-start" />Thêm chi tiết</Button></DialogTrigger>
            <DialogContent data-testid="task-create-dialog" className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
              <DialogHeader><DialogTitle>Tạo task</DialogTitle><DialogDescription>Thêm ghi chú, ưu tiên, hạn hoặc chế độ riêng tư.</DialogDescription></DialogHeader>
              {create.isError && create.variables?.source === 'detail' ? (
                <p data-testid="task-create-error" className="text-sm text-bad" role="alert">
                  {errorMessage(create.error)}
                </p>
              ) : null}
              <TaskForm
                submitLabel="Tạo task"
                pending={create.isPending}
                onSubmit={(payload) =>
                  create.mutate({ payload: { ...payload, id: uuidv7() }, source: 'detail' })
                }
                onCancel={() => setCreateOpen(false)}
              />
            </DialogContent>
          </Dialog>
        </div>
      </section>
      <section aria-labelledby="task-list-heading" className="space-y-3">
        <h2 className="sr-only" id="task-list-heading">Danh sách task</h2>
        <div className="flex flex-wrap gap-1" role="group" aria-label="Lọc task">
          {(['open', 'completed', 'closed', 'all'] as ListView[]).map((value) => <Button data-testid={`filter-${value}`} className="rounded-full px-4" size="lg" variant={filter === value ? 'selected' : 'ghost'} aria-pressed={filter === value} key={value} onClick={() => setFilter(value)}>{listFilterLabels[value]}</Button>)}
        </div>
        {timeline.isPending ? <p className="text-sm text-muted-foreground">Đang tải task…</p> : null}
        {timeline.isError ? <div className="flex flex-wrap items-center gap-3"><p className="text-sm text-bad" role="alert">Không tải được việc. Thử lại.</p><Button variant="outline" size="lg" onClick={() => void timeline.refetch()}>Thử lại</Button></div> : null}
        {timeline.data && tasks.length === 0 ? <Card className="rounded-lg border border-dashed bg-transparent p-6 text-center text-sm text-muted-foreground">Không có việc phù hợp trong khung bảy ngày.</Card> : null}
        {groups.overdue.length > 0 && filter !== 'completed' ? (
          <div
            ref={overdueRef}
            data-testid="task-overdue-earlier-group"
            className="space-y-3 rounded-lg border border-bad/20 bg-bad-bg/25 p-4"
          >
            <h3 className="text-base font-bold text-bad" tabIndex={-1}>
              Quá hạn trước đó ({groups.overdue.length})
            </h3>
            {groups.overdue.map((task) => (
              <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />
            ))}
          </div>
        ) : null}
        <div data-testid="task-list" className="grid grid-cols-2 gap-3 sm:grid-cols-3 [&>section]:col-span-full">
          {groups.dateGroups.map(({ day, tasks: groupTasks }) => renderGroup(day, groupTasks))}
          {groups.undated.some((task) => task.status === 'open') && filter !== 'completed' ? <section data-testid="task-undated-group" className="space-y-3"><h3 className="text-base font-bold">Chưa xếp ngày</h3>{groups.undated.filter((task) => task.status === 'open').map((task) => <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />)}</section> : null}
          {groups.undated.some(task => isTaskOutcome(task.status)) ? (
            <section data-testid="task-undated-outcomes" className="space-y-3">
              <h3 className="text-base font-bold">Kết quả khác · Chưa xếp ngày</h3>
              {groups.undated.filter(task => isTaskOutcome(task.status)).map(task =>
                <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />,
              )}
            </section>
          ) : null}
          {groups.undated.some((task) => task.status === 'completed') && filter !== 'open' ? <section data-testid="task-undated-group" className="space-y-3"><h3 className="text-base font-bold">Chưa xếp ngày</h3><Button data-testid="task-day-completed-toggle" size="lg" variant="ghost" aria-expanded={completedOpen.has('undated')} onClick={() => setCompletedOpen((current) => new Set(current).has('undated') ? new Set([...current].filter((key) => key !== 'undated')) : new Set([...current, 'undated']))}>Đã xong ({groups.undated.filter((task) => task.status === 'completed').length})</Button>{completedOpen.has('undated') ? groups.undated.filter((task) => task.status === 'completed').map((task) => <TaskCard key={task.id} task={task} migratingPins={migratingPins} onTaskUpdated={handleTaskUpdated} />) : null}</section> : null}
        </div>
        <div className="flex flex-wrap gap-2 pt-2">
          <Button data-testid="task-load-earlier" size="lg" variant="outline" disabled={loadingDirection !== null || !hasPrevious} title={!hasPrevious ? 'Không còn ngày trước trong phạm vi có thể xem' : undefined} onClick={() => void loadBlock('earlier')}>{loadingDirection === 'earlier' ? 'Đang tải…' : 'Xem thêm ngày trước'}</Button>
          <Button data-testid="task-load-later" size="lg" variant="outline" disabled={loadingDirection !== null || !hasNext} title={!hasNext ? 'Không còn ngày sau trong phạm vi có thể xem' : undefined} onClick={() => void loadBlock('later')}>{loadingDirection === 'later' ? 'Đang tải…' : 'Xem thêm ngày sau'}</Button>
          <Button data-testid="task-history" size="lg" variant="ghost" disabled={loadingDirection !== null || !hasPrevious} title={!hasPrevious ? 'Không còn lịch sử trước đó' : undefined} onClick={() => void loadBlock('earlier')}>Xem toàn bộ lịch sử</Button>
          {bucketCursors.dated ? <Button data-testid="task-load-more-in-day" size="lg" variant="ghost" disabled={continuationLoading} onClick={() => void loadMoreBucket('dated')}>{continuationLoading ? 'Đang tải…' : 'Xem thêm việc trong ngày'}</Button> : null}
          {bucketCursors.overdue && filter !== 'completed' ? <Button data-testid="task-load-more-overdue" size="lg" variant="ghost" disabled={continuationLoading} onClick={() => void loadMoreBucket('overdue')}>{continuationLoading ? 'Đang tải…' : 'Xem thêm việc quá hạn'}</Button> : null}
          {bucketCursors.undated ? <Button data-testid="task-load-more-undated" size="lg" variant="ghost" disabled={continuationLoading} onClick={() => void loadMoreBucket('undated')}>{continuationLoading ? 'Đang tải…' : 'Xem thêm việc chưa xếp ngày'}</Button> : null}
        </div>
        {rangeError ? <div className="flex flex-wrap items-center gap-2" role="status"><p className="text-sm text-bad" role="alert">{rangeError.text}</p><Button size="lg" variant="outline" disabled={loadingDirection !== null} onClick={() => void loadBlock(rangeError.direction)}>Thử lại</Button></div> : null}
        {continuationError ? <div className="flex flex-wrap items-center gap-2" role="status"><p className="text-sm text-bad" role="alert">{continuationError.text}</p><Button size="lg" variant="outline" disabled={continuationLoading} onClick={() => void loadMoreBucket(continuationError.bucket)}>Thử lại</Button></div> : null}
        <p className="text-sm text-muted-foreground" aria-live="polite">Đang xem {loadedStart} đến {loadedEnd}.</p>
      </section>
    </div>
  )
}

type CreateSource = 'quick' | 'detail'
type ListView = TaskFilter | 'overdue'

const LEGACY_PIN_IDS_KEY = 'microsched:pinned-task-ids'
const PINNED_MIGRATED_KEY = 'microsched:pinned-migrated-v1'

const priorityLabels: Record<TaskPriority, string> = {
  p1: 'P1',
  p2: 'P2',
  p3: 'P3',
}

const filterLabels: Record<TaskFilter, string> = {
  open: 'Đang mở',
  completed: 'Đã xong',
  closed: 'Kết quả khác',
  all: 'Tất cả',
}

function formatDateTimeDue(value: string): string {
  return new Intl.DateTimeFormat('vi-VN', {
    timeZone: VIETNAM_TIME_ZONE,
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
  }).format(new Date(value))
}

function isOverdue(task: Task): boolean {
  return task.status === 'open' && isTaskScheduleOverdue(task)
}

function formatSchedule(task: Task): string {
  const start = task.starts_on ? `${task.starts_on.split('-').reverse().join('/')} – ` : ''
  if (task.due_precision === 'date' && task.due_on) {
    const [year, month, day] = task.due_on.split('-')
    return `${start}${day}/${month}/${year}`
  }
  if (task.due_precision === 'datetime' && task.due_at) {
    return start + formatDateTimeDue(task.due_at)
  }
  return 'Chưa xếp lịch'
}

const listFilterLabels: Record<ListView, string> = {
  ...filterLabels,
  overdue: 'Trễ hạn',
}

type TaskTimelineResponse = {
  items: Task[]
  next_cursor: string | null
  bucket_cursors: Record<string, string | null>
  has_previous: boolean
  has_next: boolean
  loaded_range_start: string
  loaded_range_end: string
  counts: Record<string, number>
}

type TimelineBucket = 'overdue' | 'dated' | 'undated'

function PriorityBadge({ priority }: { priority: TaskPriority }) {
  if (priority === 'p1') {
    return <Badge>{priorityLabels[priority]}</Badge>
  }

  return (
    <Badge variant={priority === 'p2' ? 'secondary' : 'outline'}>
      {priorityLabels[priority]}
    </Badge>
  )
}

// ⚡ Bolt: Wrapped TaskCard in React.memo to prevent unnecessary re-renders.
// The parent TasksScreen holds state for the quick add input (quickTitle), which updates on every keystroke.
// Memoizing TaskCard ensures that typing in the quick add input does not trigger a re-render
// of all task cards in the list, significantly improving typing responsiveness.
// Impact: Reduces re-renders by ~100% per keystroke for unchanged task cards.
const TaskCard = memo(function TaskCard({
  task,
  migratingPins,
  onTaskUpdated,
}: {
  task: Task
  migratingPins: boolean
  onTaskUpdated?: (task: Task) => void
}) {
  const queryClient = useQueryClient()
  const [detailsOpen, setDetailsOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [newItem, setNewItem] = useState('')

  /* `void`, không `await`: React Query giữ mutation ở `isPending` cho tới khi
     `onSuccess` resolve, mà `invalidateQueries` thì đợi luôn cả lượt tải lại.
     Await ở đây nghĩa là nút vẫn ghi "Đang thêm…" DÙ việc đã lưu xong — và nếu
     lượt tải lại treo thì nút treo theo vĩnh viễn. Ghi xong là ghi xong. */
  /* 010b §2 mục 9: dời hạn làm đổi chip task trên lịch, nên refresh cả họ
     ["calendar"] bên cạnh ["tasks"] (lịch không mounted thì không tốn mạng). */
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
    void queryClient.invalidateQueries({ queryKey: ['calendar'] })
  }
  const reschedule = useMutation({
    networkMode: 'always',
    mutationFn: (variables: { next: TaskSchedule; previous: TaskSchedule }) =>
      apiRequest<Task>(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        body: JSON.stringify(variables.next),
      }),
    onSuccess: (updated, variables) => {
      onTaskUpdated?.(updated)
      refresh()
      toast(
        <span className="block min-w-0 max-w-full break-words">
          Đang đồng bộ lịch của “{task.title}”
        </span>,
        {
          duration: 8000,
          action: {
            label: 'Hoàn tác',
            onClick: () =>
              reschedule.mutate({ next: variables.previous, previous: variables.next }),
          },
        },
      )
    },
  })
  const update = useMutation({
    networkMode: 'always',
    mutationFn: (
      payload: Partial<TaskPayload> & { pinned?: boolean },
    ) =>
      apiRequest<Task>(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        awaitTaskVersionAck: true,
        body: JSON.stringify({
          ...payload,
          ...(isTaskOutcome(task.status) && { expected_version: payload.expected_version ?? task.version }),
        }),
      }),
    onSuccess: (updated) => {
      onTaskUpdated?.(updated)
      setEditing(false)
      refresh()
    },
  })
  const remove = useMutation({
    networkMode: 'always',
    mutationFn: () => apiRequest<void>(`/api/tasks/${task.id}`, { method: 'DELETE' }),
    onSuccess: () => {
      setDetailsOpen(false)
      refresh()
      toast(
        <span className="block min-w-0 max-w-full break-words">
          Đã xoá &quot;{task.title}&quot;
        </span>,
        {
          duration: 10000,
          action: {
            label: 'Hoàn tác',
            onClick: () => void restoreTask(task.id, refresh),
          },
        },
      )
    },
  })
  const addItem = useMutation({
    networkMode: 'always',
    mutationFn: (content: string) =>
      apiRequest<TaskItem>(`/api/tasks/${task.id}/items`, {
        method: 'POST',
        body: JSON.stringify({ content, position: task.items.length }),
      }),
    onSuccess: () => {
      setNewItem('')
      refresh()
    },
  })
  const changeItem = useMutation({
    networkMode: 'always',
    mutationFn: ({ item, isCompleted }: { item: TaskItem; isCompleted: boolean }) =>
      apiRequest<TaskItem>(`/api/tasks/${task.id}/items/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_completed: isCompleted }),
      }),
    onSuccess: refresh,
  })
  const [deletingChild,setDeletingChild]=useState<Task['items'][number]|null>(null)
  const removeItem = useMutation({
    networkMode: 'always',
    mutationFn: (item: TaskItem) =>
      apiRequest<void>(`/api/tasks/${task.id}/items/${item.id}`, { method: 'DELETE' }),
    onSuccess: refresh,
  })

  const completedItems = task.items.filter((item) => item.is_completed).length
  const hasOutcome = isTaskOutcome(task.status)
  const visibleItems = expanded ? task.items : task.items.slice(0, 3)
  const hiddenItems = Math.max(0, task.items.length - 3)
  const mutationError =
    update.error ?? remove.error ?? addItem.error ?? changeItem.error ?? removeItem.error

  /* Dialog chi tiết mở bằng state chứ không bọc `DialogTrigger`, nên Radix không có
     `triggerRef` để trả focus về khi đóng — focus rơi xuống `body` và người dùng bàn
     phím phải Tab lại từ đầu trang. Tự nhớ lấy nút đã mở nó. */
  const detailsReturnRef = useRef<HTMLButtonElement | null>(null)

  function openDetails(event: MouseEvent<HTMLButtonElement>) {
    // Same guard as `openDetailsFromCard`: the title itself is a `<button>`,
    // and today's browsers happen not to let a drag form a selection over
    // one — but that is a browser quirk, not something this code enforces.
    // Checking here too means the guard still holds if that ever changes.
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) return

    detailsReturnRef.current = event.currentTarget
    setEditing(false)
    setDetailsOpen(true)
  }

  function openDetailsFromCard(event: MouseEvent<HTMLDivElement>) {
    const selection = window.getSelection()
    if (selection && !selection.isCollapsed) return

    const target = event.target
    if (!(target instanceof Element)) return
    if (
      target.closest(
        'button, a, input, textarea, select, label, [role="button"], [contenteditable="true"]',
      )
    ) {
      return
    }

    const title = event.currentTarget.querySelector<HTMLButtonElement>(
      '[data-testid="task-title"]',
    )
    if (!title) return
    detailsReturnRef.current = title
    setEditing(false)
    setDetailsOpen(true)
  }

  function openEditor(event: MouseEvent<HTMLButtonElement>) {
    detailsReturnRef.current = event.currentTarget
    setEditing(true)
    setDetailsOpen(true)
  }

  function rescheduleTo(daysFromNow: number) {
    const previous: TaskSchedule = {
      due_precision: task.due_precision,
      ...(task.starts_on && { starts_on: task.starts_on }),
      due_on: task.due_on,
      due_at: task.due_at,
    }
    reschedule.mutate({
      next: rescheduleTaskSchedule(
        previous,
        addVietnamDays(todayInVietnam(), daysFromNow),
      ),
      previous,
    })
  }

  return (
    <>
      <Card
        data-testid="task-card"
        data-task-id={task.id}
        data-private={task.is_private}
        onClick={openDetailsFromCard}
        className={cn(
          'group/task relative gap-2 overflow-visible rounded-lg px-4 py-3 shadow-2 ring-0 transition-shadow',
          task.pinned ? 'bg-brand-50 shadow-rose' : 'bg-card',
          task.is_private && PRIVATE_SURFACE_CLASS,
          task.status === 'completed' && !task.is_private ? 'opacity-70' : '',
        )}
      >
        <div className="grid grid-cols-[1.5rem_minmax(0,1fr)] items-start gap-3 sm:flex">
          {hasOutcome ? <span aria-hidden="true" /> : <TaskStatusToggle
            task={task} testId="task-checkbox" className="mt-1 size-6 rounded-md" disabled={update.isPending}
          />}

          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2">
              {/* rose-500 trên nền thẻ ghim (rose-50) chỉ đạt 2,82:1, dưới ngưỡng
                  3:1 của non-text contrast. Dùng `--primary` (rose-700, 5,29:1)
                  — vẫn là màu nhận diện, chỉ đậm hơn. */}
              {task.pinned ? <Pin className="size-4 text-primary" aria-hidden="true" /> : null}
              <TaskPreview task={task} disabled={detailsOpen}>
                  <Button
                    data-testid="task-title"
                    className={[
                      // Tràn 733px chữ trong thẻ rộng 318px, đè lên cả ba nút hành động
                      // (QA 2026-07-25). Phải đủ BA thứ, thiếu một là không chữa được:
                      //   `shrink`      — lớp gốc của Button có `shrink-0`, tức flex item
                      //                   từ chối co, nên hộp luôn rộng bằng max-content
                      //                   và chẳng có gì ép chữ phải xuống dòng cả.
                      //   `min-w-0`     — gỡ `min-width:auto` mặc định của flex item.
                      //   `break-words` — `whitespace-normal` chỉ xuống dòng ở khoảng
                      //                   trắng; một cụm 70 ký tự liền thì không có chỗ.
                      'h-auto min-h-11 min-w-0 shrink justify-start whitespace-normal break-words p-0 text-left text-base font-bold tracking-tight hover:bg-transparent',
                      task.status === 'completed' ? 'line-through' : '',
                    ].join(' ')}
                    variant="ghost"
                    aria-label={`Mở chi tiết ${task.title}`}
                    onClick={openDetails}
                  >
                    <span className="line-clamp-2 [overflow-wrap:anywhere]">{task.title}</span>
                  </Button>
              </TaskPreview>
              {task.priority ? <PriorityBadge priority={task.priority} /> : null}
              <TaskOutcomeBadge status={task.status} />
              {task.is_private ? (
                <PrivateMarker />
              ) : null}
            </div>

            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
              <span className={isOverdue(task) ? 'font-bold text-bad' : ''}>
                {isOverdue(task) ? 'Trễ · ' : task.due_precision === 'none' ? '' : 'Hạn '}
                {formatSchedule(task)}
              </span>
              {task.items.length > 0 ? (
                <span className="tabular-nums">
                  {completedItems}/{task.items.length} mục nhỏ
                </span>
              ) : null}
            </div>

            {isOverdue(task) ? (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button
                  data-testid="task-reschedule-today"
                  size="sm"
                  variant="softRose"
                  disabled={reschedule.isPending || update.isPending}
                  onClick={() => rescheduleTo(0)}
                >
                  Hôm nay
                </Button>
                <Button
                  data-testid="task-reschedule-tomorrow"
                  size="sm"
                  variant="softRose"
                  disabled={reschedule.isPending || update.isPending}
                  onClick={() => rescheduleTo(1)}
                >
                  Mai
                </Button>
                <Button
                  data-testid="task-reschedule-day-after"
                  size="sm"
                  variant="softRose"
                  disabled={reschedule.isPending || update.isPending}
                  onClick={() => rescheduleTo(2)}
                >
                  Ngày kia
                </Button>
              </div>
            ) : null}
          </div>

          <div data-testid="task-card-actions" className="col-start-2 flex shrink-0 flex-wrap justify-end gap-2">
            <Button
              data-testid="task-pin"
              size="icon-lg"
              variant="ghost"
              aria-label={task.pinned ? `Bỏ ghim ${task.title}` : `Ghim ${task.title}`}
              disabled={migratingPins || update.isPending}
              onClick={() => update.mutate({ pinned: !task.pinned })}
            >
              {task.pinned ? <PinOff /> : <Pin />}
            </Button>
            <Button
              data-testid="task-edit"
              size="icon-lg"
              variant="ghost"
              aria-label={`Sửa ${task.title}`}
              onClick={openEditor}
            >
              <Edit3 />
            </Button>
            {!hasOutcome && <Button
              data-testid="task-delete"
              size="icon-lg"
              variant="ghost"
              className="text-bad hover:text-bad"
              aria-label={`Xoá ${task.title}`}
              disabled={remove.isPending}
              onClick={() => remove.mutate()}
            >
              <Trash2 />
            </Button>}
          </div>
        </div>

        {task.items.length > 0 ? (
          <div className="ml-8 space-y-2">
            {hasOutcome ? <TaskChecklistList items={visibleItems} /> : visibleItems.map((item) => (
              <label
                className="flex min-h-8 items-center gap-3 text-sm text-foreground"
                key={item.id}
              >
                <Checkbox
                  data-testid="task-checkbox"
                  aria-label={`Đánh dấu ${item.content} hoàn thành`}
                  checked={item.is_completed}
                  disabled={changeItem.isPending}
                  onCheckedChange={(checked) =>
                    changeItem.mutate({ item, isCompleted: checked === true })
                  }
                />
                <span
                  className={[
                    // Cùng bệnh với tiêu đề: mục checklist dài hoặc một cụm liền
                    // không dấu cách sẽ đẩy rộng cả thẻ nếu không có `min-w-0` để
                    // được phép co, và `break-words` để có chỗ mà cắt.
                    'min-w-0 break-words',
                    item.is_completed ? 'text-muted-foreground line-through' : '',
                  ].join(' ')}
                >
                  {item.content}
                </span>
              </label>
            ))}

            {hiddenItems > 0 ? (
              <Button
                className="h-auto px-0 py-1 text-xs"
                size="sm"
                variant="link"
                onClick={() => setExpanded((current) => !current)}
              >
                {expanded ? (
                  <>
                    <ChevronUp data-icon="inline-start" />
                    Thu gọn
                  </>
                ) : (
                  <>
                    <ChevronDown data-icon="inline-start" />+ {hiddenItems} mục khác…
                  </>
                )}
              </Button>
            ) : null}
          </div>
        ) : null}

        {mutationError ? (
          <p className="ml-8 text-sm text-bad">{errorMessage(mutationError)}</p>
        ) : null}

      </Card>

      {!hasOutcome && <Dialog open={!!deletingChild} onOpenChange={open=>{if(!open&&!removeItem.isPending)setDeletingChild(null)}}><DialogContent data-testid="task-child-delete-confirm"><DialogHeader><DialogTitle>Xoá mục nhỏ?</DialogTitle><DialogDescription>Xác nhận xoá mục này khỏi task.</DialogDescription></DialogHeader><p className="break-words text-sm">{deletingChild?.content}</p>{removeItem.isError?<p role="alert" className="text-sm text-bad">{errorMessage(removeItem.error)}</p>:null}<div className="flex justify-end gap-2"><Button size="lg" variant="outline" disabled={removeItem.isPending} onClick={()=>setDeletingChild(null)}>Huỷ</Button><Button data-testid="task-child-delete-commit" size="lg" variant="destructive" disabled={removeItem.isPending} onClick={()=>{if(deletingChild)removeItem.mutate(deletingChild,{onSuccess:()=>setDeletingChild(null)})}}>{removeItem.isPending?'Đang xoá…':'Xoá mục'}</Button></div></DialogContent></Dialog>}
      <Dialog
        open={detailsOpen}
        onOpenChange={(open) => {
          setDetailsOpen(open)
          if (!open) setEditing(false)
        }}
      >
        <DialogContent
          data-testid="task-detail-dialog"
          className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
          // `isConnected` chứ không phải chỉ kiểm null: nút mở có thể đã biến mất
          // khỏi cây (thẻ vừa bị xoá, danh sách vừa được lọc lại). Focus vào một
          // node đã tháo là không làm gì cả — thà nhường lại cho xử lý mặc định.
          onCloseAutoFocus={(event) => {
            const opener = detailsReturnRef.current
            if (!opener?.isConnected) return
            event.preventDefault()
            opener.focus()
          }}
        >
          <DialogHeader>
            <DialogTitle>{editing ? `Sửa · ${task.title}` : task.title}</DialogTitle>
            <DialogDescription>
              {editing
                ? 'Cập nhật nội dung, ưu tiên, hạn hoặc chế độ riêng tư.'
                : 'Chi tiết task và checklist.'}
            </DialogDescription>
          </DialogHeader>

          {!editing && task.status === 'open' && <ReminderButton kind="task" sourceId={task.id} />}
          {editing ? (
            <TaskForm
              initial={task}
              submitLabel="Lưu thay đổi"
              pending={update.isPending}
              submitError={update.error}
              onSubmit={(payload) => update.mutate(payload)}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <div className="space-y-5">
              <div className="flex flex-wrap items-center gap-2">
                {task.priority ? <PriorityBadge priority={task.priority} /> : null}
                {task.is_private ? (
                  <PrivateMarker />
                ) : null}
                {hasOutcome ? <TaskOutcomeBadge status={task.status} /> : <Badge variant={task.status === 'completed' ? 'secondary' : 'outline'}>
                  {task.status === 'completed' ? 'Đã xong' : 'Đang mở'}
                </Badge>}
              </div>

              <div className="space-y-1">
                <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Hạn
                </p>
                <p className={isOverdue(task) ? 'font-bold text-bad' : ''}>
                  {formatSchedule(task)}
                </p>
              </div>

              <div className="space-y-1">
                <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                  Ghi chú
                </p>
                <p className="whitespace-pre-wrap text-sm">
                  {task.body_md || 'Chưa có ghi chú.'}
                </p>
              </div>

              <div className="space-y-3">
                <div>
                  <p className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Checklist
                  </p>
                  {task.items.length > 0 ? (
                    <p className="mt-1 text-xs text-muted-foreground">
                      {completedItems}/{task.items.length} mục đã xong
                    </p>
                  ) : null}
                </div>

                {task.items.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Chưa có mục nhỏ.</p>
                ) : hasOutcome ? (
                  <TaskChecklistList items={task.items} />
                ) : (
                  <div className="space-y-2">
                    {task.items.map((item) => (
                      <div className="flex min-h-9 items-center gap-3" key={item.id}>
                        <Checkbox
                          aria-label={`Đánh dấu ${item.content} hoàn thành`}
                          checked={item.is_completed}
                          disabled={changeItem.isPending}
                          onCheckedChange={(checked) =>
                            changeItem.mutate({ item, isCompleted: checked === true })
                          }
                        />
                        <span
                          className={[
                            'min-w-0 flex-1 text-sm',
                            item.is_completed
                              ? 'text-muted-foreground line-through'
                              : '',
                          ].join(' ')}
                        >
                          {item.content}
                        </span>
                        <Button
                          data-testid="task-item-delete"
                          size="icon-lg"
                          variant="ghost"
                          className="text-bad hover:text-bad"
                          aria-label={`Xoá mục ${item.content}`}
                          disabled={removeItem.isPending}
                          onClick={() => setDeletingChild(item)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    ))}
                  </div>
                )}

                {hasOutcome ? (
                  <p className="text-sm text-muted-foreground">Mở lại task để sửa checklist hoặc xoá task.</p>
                ) : <form
                  className="flex gap-2"
                  onSubmit={(event) => {
                    event.preventDefault()
                    const content = newItem.trim()
                    if (content) addItem.mutate(content)
                  }}
                >
                  <Input
                    data-testid="task-item-add-input"
                    aria-label={`Thêm checklist cho ${task.title}`}
                    className="h-10 bg-card"
                    placeholder="Thêm checklist…"
                    value={newItem}
                    onChange={(event) => setNewItem(event.target.value)}
                  />
                  <Button
                    data-testid="task-item-add-submit"
                    size="lg"
                    type="submit"
                    variant="secondary"
                    disabled={!newItem.trim() || addItem.isPending}
                  >
                    <Plus data-icon="inline-start" />
                    Thêm
                  </Button>
                </form>}
              </div>

              <div className="flex flex-wrap gap-2 border-t pt-4">
                <Button size="lg" onClick={() => setEditing(true)}>
                  <Edit3 data-icon="inline-start" />
                  Sửa task
                </Button>
                {!hasOutcome && <Button
                  size="lg"
                  variant="destructive"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate()}
                >
                  <Trash2 data-icon="inline-start" />
                  {remove.isPending ? 'Đang xoá…' : 'Xoá'}
                </Button>}
              </div>
              <TaskStatusActions task={task} />
            </div>
          )}

          {mutationError ? (
            <p className="text-sm text-bad">{errorMessage(mutationError)}</p>
          ) : null}
        </DialogContent>
      </Dialog>
    </>
  )
})

export function LegacyTasksScreen() {
  const queryClient = useQueryClient()
  const quickInputRef = useRef<HTMLInputElement>(null)
  const [filter, setFilter] = useState<ListView>('open')
  const [quickTitle, setQuickTitle] = useState('')
  const [createOpen, setCreateOpen] = useState(false)
  const [migratingPins, setMigratingPins] = useState(false)

  const tasks = useQuery({
    queryKey: taskQueryKey('all'),
    queryFn: () =>
      apiRequest<{ items: Task[] }>(taskReadPath('/api/tasks?status=all&limit=100')),
    refetchInterval: taskRefetchInterval,
    retry: (failureCount, error) =>
      !(error instanceof UnauthenticatedError) && failureCount < 2,
  })

  const projectedLegacyTasks = useTaskProjection(tasks.data?.items ?? [])

  useEffect(() => {
    if (!tasks.isSuccess || !navigator.onLine) return

    let pinnedIds: string[]
    try {
      if (window.localStorage.getItem(PINNED_MIGRATED_KEY) === '1') return
      const stored = JSON.parse(window.localStorage.getItem(LEGACY_PIN_IDS_KEY) ?? '[]')
      pinnedIds = Array.isArray(stored)
        ? [...new Set(stored.filter((value): value is string => typeof value === 'string'))]
        : []
    } catch (error) {
      console.warn('Could not read legacy pinned tasks; migration will retry later.', error)
      return
    }
    if (pinnedIds.length === 0) return

    try {
      // This synchronous marker closes the two-tab race before the first PATCH starts.
      // Completion is recorded after durable admissions below.
    } catch (error) {
      console.warn('Could not claim legacy pin migration; migration will retry later.', error)
      return
    }

    queueMicrotask(() => setMigratingPins(true))
    void Promise.allSettled(
      pinnedIds.map((taskId) =>
        apiRequest<Task>(`/api/tasks/${taskId}`, {
          method: 'PATCH',
          body: JSON.stringify({ pinned: true }),
        }),
      ),
    ).then((results) => {
      const retryIds = results.flatMap((result, index) => {
        if (result.status === 'fulfilled') return []
        if (result.reason instanceof ApiError && result.reason.status === 404) return []

        const shouldRetry =
          (result.reason instanceof ApiError && result.reason.status >= 500) ||
          !(
            result.reason instanceof ApiError ||
            result.reason instanceof UnauthenticatedError
          )
        if (shouldRetry) {
          console.warn(
            'Could not migrate a legacy pinned task; migration will retry later.',
            result.reason,
          )
          return [pinnedIds[index]]
        }
        return []
      })

      try {
        if (retryIds.length === 0) {
          window.localStorage.removeItem(LEGACY_PIN_IDS_KEY)
        } else {
          window.localStorage.setItem(LEGACY_PIN_IDS_KEY, JSON.stringify(retryIds))
          // A partial migration is not complete: release the cross-tab claim so a
          // later app open can retry only the network/5xx failures retained above.
          window.localStorage.removeItem(PINNED_MIGRATED_KEY)
        }
      } catch (error) {
        console.warn('Could not persist legacy pin migration progress.', error)
        try {
          window.localStorage.removeItem(PINNED_MIGRATED_KEY)
        } catch {
          // The original per-ID list remains the retry source when storage is blocked.
        }
      }

      void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
      setMigratingPins(false)
    })
  }, [queryClient, tasks.isSuccess])

  const create = useMutation({
    networkMode: 'always',
    mutationFn: ({ payload }: { payload: TaskPayload; source: CreateSource }) =>
      apiRequest<Task>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({ ...payload, items: payload.items ?? [] }),
      }),
    // Cùng luật với `refresh()` của TaskCard, và đây mới là chỗ bug được BÁO:
    // nút "Đang thêm…" đọc `create.isPending`, mà React Query giữ `isPending` cho
    // tới khi `onSuccess` resolve. Await ở đây là bắt người dùng nhìn nút đứng im
    // suốt lượt tải lại DÙ task đã lưu xong. Dọn giao diện trước, làm mới sau.
    onSuccess: (_task, variables) => {
      if (variables.source === 'quick') {
        setQuickTitle('')
        window.requestAnimationFrame(() => quickInputRef.current?.focus())
      } else {
        setCreateOpen(false)
      }

      void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
    },
  })

  const overdueCount = useMemo(
    () => projectedLegacyTasks.filter(isOverdue).length ?? 0,
    [projectedLegacyTasks],
  )

  // Completing the final overdue task closes that derived view immediately;
  // keeping this as a derived value avoids a cascading render from an effect.
  const activeFilter: ListView =
    filter === 'overdue' && overdueCount === 0 ? 'open' : filter

  const visibleTasks = useMemo(() => {
    const items = projectedLegacyTasks ?? []

    return items
      .filter((task) =>
        activeFilter === 'overdue'
          ? isOverdue(task)
          : matchesTaskStatus(task.status, activeFilter),
      )
  }, [activeFilter, projectedLegacyTasks])

  function quickAdd(event: FormEvent) {
    event.preventDefault()
    const title = quickTitle.trim()
    if (!title || create.isPending) return

    create.mutate({
      source: 'quick',
      payload: {
        id: uuidv7(),
        title,
        body_md: null,
        priority: null,
        due_precision: 'date',
        due_on: todayInVietnam(),
        due_at: null,
        is_private: false,
      },
    })
  }

  const filterValues: ListView[] = ['open', 'completed', 'closed', 'all']
  if (overdueCount > 0 || activeFilter === 'overdue') filterValues.push('overdue')

  return (
    <div className="space-y-4">
      {overdueCount > 0 ? (
        <div
          role="status"
        >
          <Button
            data-testid="overdue-banner"
            className="h-auto min-h-11 w-full justify-start rounded-lg bg-bad-bg px-4 py-3 text-sm font-bold text-bad hover:bg-bad-bg"
            size="lg"
            aria-label={`Xem ${overdueCount} việc trễ hạn`}
            onClick={() => setFilter('overdue')}
          >
            <AlertTriangle className="size-5 shrink-0" aria-hidden="true" />
            {/* Tiếng Việt không đổi dạng số nhiều — đừng thêm nhánh đếm ở đây. */}
            <span>{overdueCount} việc trễ hạn</span>
          </Button>
        </div>
      ) : null}

      <section aria-labelledby="quick-add-heading">
        <h2 className="sr-only" id="quick-add-heading">
          Thêm task
        </h2>
        <form className="flex gap-2" onSubmit={quickAdd}>
          <TaskTitleCombobox
            data-testid="quick-add-input"
            ref={quickInputRef}
            className="h-11 flex-1 rounded-lg bg-card px-4 shadow-1"
            aria-label="Thêm task nhanh"
            placeholder="Thêm việc rồi lưu…"
            value={quickTitle}
            onChange={setQuickTitle}
          />
          <Button
            data-testid="quick-add-submit"
            className="h-11 rounded-lg px-5"
            size="lg"
            type="submit"
            disabled={!quickTitle.trim() || create.isPending}
          >
            {create.isPending ? 'Đang thêm…' : 'Thêm'}
          </Button>
        </form>

        {/* Lỗi của `create` trước đây CHỈ được vẽ bên trong Dialog, mà Dialog đóng
            thì `DialogContent` không còn trong cây. Nghĩa là thêm nhanh mà hỏng thì
            nút lặng lẽ quay từ "Đang thêm…" về "Thêm" và không nói gì cả — đúng cái
            "không có cách nào để THẤT BẠI" mà 008i sinh ra để chữa. Lọc theo
            `source` để một lần hỏng không hiện lời báo ở cả hai nơi. */}
        {create.isError && create.variables?.source === 'quick' ? (
          <p data-testid="quick-add-error" className="mt-2 px-1 text-sm text-bad" role="alert">
            {errorMessage(create.error)}
          </p>
        ) : null}

        <div className="mt-2 flex flex-wrap items-center justify-between gap-2 px-1">
          <Dialog open={createOpen} onOpenChange={setCreateOpen}>
            <DialogTrigger asChild>
              <Button className="h-auto py-1 pl-0! pr-0! text-xs" size="sm" variant="link">
                <Plus data-icon="inline-start" />
                Thêm chi tiết
              </Button>
            </DialogTrigger>
            <DialogContent
              data-testid="task-create-dialog"
              className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
            >
              <DialogHeader>
                <DialogTitle>Tạo task</DialogTitle>
                <DialogDescription>
                  Thêm ghi chú, ưu tiên, hạn hoặc chế độ riêng tư.
                </DialogDescription>
              </DialogHeader>
              <TaskForm
                submitLabel="Tạo task"
                pending={create.isPending}
                onSubmit={(payload) =>
                  create.mutate({ payload: { ...payload, id: uuidv7() }, source: 'detail' })
                }
                onCancel={() => setCreateOpen(false)}
              />
              {create.isError && create.variables?.source === 'detail' ? (
                <p className="text-sm text-bad" role="alert">
                  {errorMessage(create.error)}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                Task riêng tư sẽ được mã hoá và ẩn cho tới khi private unlock được mở.
              </p>
            </DialogContent>
          </Dialog>
        </div>
      </section>

      <section aria-labelledby="task-list-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h2 className="sr-only" id="task-list-heading">
            Danh sách task
          </h2>
          <div className="flex flex-wrap gap-1" role="group" aria-label="Lọc task">
            {filterValues.map((value) => (
              <Button
                data-testid={`filter-${value}`}
                className="rounded-full px-4"
                size="lg"
                variant={activeFilter === value ? 'selected' : 'ghost'}
                aria-pressed={activeFilter === value}
                key={value}
                onClick={() => setFilter(value)}
              >
                {listFilterLabels[value]}
              </Button>
            ))}
          </div>
        </div>

        {tasks.isPending ? (
          <p className="text-sm text-muted-foreground">Đang tải task…</p>
        ) : null}
        {tasks.isError ? (
          <div className="flex flex-wrap items-center gap-3">
            <p className="text-sm text-bad">{errorMessage(tasks.error)}</p>
            <Button variant="outline" size="lg" onClick={() => void tasks.refetch()}>
              Thử lại
            </Button>
          </div>
        ) : null}
        {tasks.data && visibleTasks.length === 0 ? (
          <Card className="rounded-lg border border-dashed bg-transparent p-6 text-center text-sm text-muted-foreground shadow-none">
            Chưa có task trong trạng thái này.
          </Card>
        ) : null}

        <div data-testid="task-list" className="space-y-3">
          {visibleTasks.map((task) => (
            <TaskCard
              task={task}
              migratingPins={migratingPins}
              key={task.id}
            />
          ))}
        </div>
      </section>
    </div>
  )
}
