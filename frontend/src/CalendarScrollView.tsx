import { taskRequest } from '@/outbox/adapters'
import { getSnapshot, maskedTaskIds, sessionRequest, unlocked } from '@/outbox/core'
import { useTaskProjection } from '@/outbox/view'
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueries, useQueryClient } from '@tanstack/react-query'
import { ChevronLeft, ChevronRight, MapPin, Plus } from 'lucide-react'
import { toast } from 'sonner'

import { apiRequest } from '@/api'
import {
  formatVietnamTime,
  VIETNAM_TIME_ZONE,
  sourceColorToken,
  sourceTone,
  todayInVietnam,
  type CalendarEvent,
  type CalendarSource,
} from '@/calendar-ui'
import {
  WEEKDAY_LABELS,
  addMonths,
  annotationsByDay,
  dedupeById,
  eventsByDay,
  formatFullVietnameseDate,
  formatShortVietnamDate,
  lastDayOfMonth,
  monthFetchRange,
  monthKey,
  monthLabel,
  monthWeeks,
  monthsWindow,
  visibleDayKeys,
  type CalendarTask,
  type DayAnnotation,
  type YearMonth,
} from '@/calendar-scroll'
import {
  CALENDAR_FAMILY_KEY,
  annotationsQuerySpec,
  calendarTasksQuerySpec,
  monthEventsQuerySpec,
  sessionQuerySpec,
  sourcesQuerySpec,
} from '@/calendar-queries'
import { CalendarWeek } from '@/CalendarWeek'
import { CalendarTaskDateControls } from '@/CalendarTaskBand'
import { tasksByOccupiedDay } from '@/calendar-task-ranges'
import { CalendarQuickTaskBar, type CalendarQuickTaskDraft } from '@/CalendarQuickTaskBar'
import type { CalendarDropPayload, CalendarGripActions, CalendarGripSource } from '@/calendar-drag'
import { DayDetailDialog } from '@/DayDetailDialog'
import { CalendarMoveDialog } from '@/CalendarMoveDialog'
import { calendarScheduleDates, validMoveDay, type CalendarMoveDestination, type CalendarMoveTarget } from '@/calendar-move'
import { useCalendarGridDrag } from '@/use-calendar-grid-drag'
import { useCalendarMove } from '@/use-calendar-move'
import { MiniNav } from '@/MiniNav'
import { TaskForm, type TaskPickerReceipt } from '@/TaskForm'
import { TaskOutcomeBadge, TaskStatusActions, TaskStatusToggle } from '@/TaskStatusActions'
import { importErrorMessage } from '@/calendar-ui'
import { isTaskOutcome, scheduleDay, taskReadPath, type TaskWritePayload } from '@/task-ui'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { TaskTitleCombobox } from '@/TaskTitleCombobox'
import { cn } from '@/lib/utils'
import { remainingSeconds } from '@/private-gate'
import { PrivateMarker } from '@/PrivateMarker'
import { PRIVATE_SURFACE_CLASS } from '@/private-presentation'

type Envelope<T> = { items: T[] }
const EMPTY_TASKS: CalendarTask[] = []
type SessionLite = { private_until: string | null }

const EDGE_EXTEND_PX = 80
const EXTEND_MONTHS = 6
const CALENDAR_MODE_KEY = 'microsched:calendar-mode'

function getSavedCalendarMode(): 'grid' | 'agenda' {
  try {
    const saved = localStorage.getItem(CALENDAR_MODE_KEY)
    if (saved === 'agenda' || saved === 'grid') return saved
  } catch {
    // Ignore storage errors
  }
  return 'grid'
}

function saveCalendarMode(mode: 'grid' | 'agenda') {
  try {
    localStorage.setItem(CALENDAR_MODE_KEY, mode)
  } catch {
    // Ignore storage errors
  }
}

function ensureMonthIncluded(target: YearMonth, currentMonths: YearMonth[]): YearMonth[] {
  if (currentMonths.length === 0) return [target]
  const targetIndex = target.year * 12 + (target.month - 1)
  const firstIndex = currentMonths[0].year * 12 + (currentMonths[0].month - 1)
  const lastIndex =
    currentMonths[currentMonths.length - 1].year * 12 +
    (currentMonths[currentMonths.length - 1].month - 1)

  if (targetIndex >= firstIndex && targetIndex <= lastIndex) {
    return currentMonths
  }
  if (targetIndex < firstIndex) {
    const prepended: YearMonth[] = []
    for (let i = targetIndex; i < firstIndex; i++) {
      prepended.push({ year: Math.floor(i / 12), month: (i % 12) + 1 })
    }
    return [...prepended, ...currentMonths]
  }
  const appended: YearMonth[] = []
  for (let i = lastIndex + 1; i <= targetIndex; i++) {
    appended.push({ year: Math.floor(i / 12), month: (i % 12) + 1 })
  }
  return [...currentMonths, ...appended]
}

function formatTaskDue(dueAt: string): string {
  try {
    return new Intl.DateTimeFormat('vi-VN', {
      timeZone: VIETNAM_TIME_ZONE,
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(dueAt))
  } catch {
    return dueAt
  }
}

async function getSources(): Promise<Envelope<CalendarSource>> {
  return apiRequest<Envelope<CalendarSource>>('/api/calendar/sources')
}

async function getMonthEvents(year: number, month: number): Promise<Envelope<CalendarEvent>> {
  const range = monthFetchRange(year, month)
  return apiRequest<Envelope<CalendarEvent>>(
    `/api/calendar/events?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}`,
  )
}

async function getAnnotations(from: string, to: string): Promise<Envelope<DayAnnotation>> {
  return apiRequest<Envelope<DayAnnotation>>(
    `/api/calendar/annotations?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
  )
}

async function fetchSession(): Promise<SessionLite> {
  return sessionRequest()
}

/** Cursor pages are bounded and stop only at the server's explicit end marker. */
async function fetchTaskPages(
  status: 'all' | 'open',
  range?: { from: string; to: string },
): Promise<CalendarTask[]> {
  const items: CalendarTask[] = []
  let cursor: string | null = null
  do {
    const params = new URLSearchParams({ status, limit: '100' })
    if (range) {
      params.set('from', range.from)
      params.set('to', range.to)
      params.set('bucket', 'dated')
    }
    if (cursor) params.set('cursor', cursor)
    const page = await apiRequest<Envelope<CalendarTask> & { next_cursor?: string | null }>(
      taskReadPath(`/api/tasks?${params.toString()}`),
    )
    items.push(...page.items)
    cursor = page.next_cursor ?? null
  } while (cursor)
  return items
}

type OpenTaskPage = { items: CalendarTask[]; next_cursor?: string | null }

async function fetchOpenTaskPage(cursor: string | null = null): Promise<OpenTaskPage> {
  const params = new URLSearchParams({ status: 'open', bucket: 'open_picker', limit: '50' })
  if (cursor) params.set('cursor', cursor)
  return taskRequest<OpenTaskPage>(taskReadPath(`/api/tasks?${params.toString()}`))
}

function useIsDesktop(): boolean {
  const [isDesktop, setIsDesktop] = useState(
    () => typeof window.matchMedia === 'function' && window.matchMedia('(min-width: 640px)').matches,
  )
  useEffect(() => {
    if (typeof window.matchMedia !== 'function') return
    const query = window.matchMedia('(min-width: 640px)')
    const onChange = () => setIsDesktop(query.matches)
    query.addEventListener('change', onChange)
    return () => query.removeEventListener('change', onChange)
  }, [])
  return isDesktop
}

export function CalendarScrollView({ viewSwitch }: { viewSwitch?: ReactNode }) {
  const queryClient = useQueryClient()
  const today = todayInVietnam()
  const todayMonthKey = today.slice(0, 7)
  const isDesktop = useIsDesktop()
  const containerRef = useRef<HTMLDivElement>(null)
  const [scrollbarWidth, setScrollbarWidth] = useState(0)
  const quickDraft = useRef<CalendarQuickTaskDraft>(null)
  const [calendarMode, setCalendarMode] = useState<'grid' | 'agenda'>(getSavedCalendarMode)
  const [showTaskOutcomes, setShowTaskOutcomes] = useState(true)
  useEffect(() => {
    const acknowledge = () => toast.success('Đã lưu kết quả', {
      action: { label: 'Xem kết quả', onClick: () => setShowTaskOutcomes(true) },
    })
    window.addEventListener('microsched:task-outcome-ack', acknowledge)
    return () => window.removeEventListener('microsched:task-outcome-ack', acknowledge)
  }, [])
  const [showMiniNav, setShowMiniNav] = useState(false)
  const [agendaDay, setAgendaDay] = useState(today)
  const [agendaMonth, setAgendaMonth] = useState<YearMonth>(() => ({
    year: Number(today.slice(0, 4)),
    month: Number(today.slice(5, 7)),
  }))
  const [agendaQuickTitle, setAgendaQuickTitle] = useState('')
  const [months, setMonths] = useState<YearMonth[]>(() =>
    monthsWindow(
      { year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) },
      6,
    ),
  )
  const [visibleWeekKeys, setVisibleWeekKeys] = useState<string[]>([])
  const [centerWeekKey, setCenterWeekKey] = useState<string | null>(null)
  const [dayOpener, setDayOpener] = useState<{ day: string; element: HTMLElement } | null>(null)
  const [selectedDay, setSelectedDay] = useState<string | null>(null)
  const [openedTask, setOpenedTask] = useState<CalendarTask | null>(null)
  const taskOpener = useRef<HTMLElement | null>(null)
  const [movePicker, setMovePicker] = useState<{
    target: CalendarMoveTarget; opener: HTMLElement | null; retainEditor: boolean
  } | null>(null)
  const [pickerReceipt, setPickerReceipt] = useState<TaskPickerReceipt | null>(null)
  const moveTarget = movePicker?.target
  const movement = useCalendarMove()
  useEffect(() => {
    const mask = () => {
      const masked = maskedTaskIds()
      setOpenedTask(task => task && (task.is_private || masked.has(task.id)) ? null : task)
      setMovePicker(picker => picker && (
        picker.target.item.is_private || picker.target.kind === 'task' && masked.has(picker.target.item.id)
      ) ? null : picker)
      setPickerReceipt(receipt => receipt && masked.has(receipt.taskId) ? null : receipt)
    }
    window.addEventListener('microsched:visibility', mask)
    return () => window.removeEventListener('microsched:visibility', mask)
  }, [])
  const visibleRef = useRef(new Map<string, boolean>())
  const extendingRef = useRef(false)
  const prependScrollRef = useRef<number | null>(null)
  const gridScrollTopRef = useRef<number | null>(null)
  const hasInitializedRef = useRef(false)
  const agendaInputRef = useRef<HTMLInputElement>(null)

  function openDay(day: string, opener: HTMLElement) {
    setDayOpener({ day, element: opener })
    setSelectedDay(day)
  }

  const weekRows = useMemo(
    () =>
      months.flatMap(({ year, month }) =>
        monthWeeks(year, month).map((week) => ({ ...week, year, month })),
      ),
    [months],
  )

  const sessionQuery = useQuery({ ...sessionQuerySpec, queryFn: fetchSession })
  const sourcesQuery = useQuery({ ...sourcesQuerySpec, queryFn: getSources })
  const monthEventQueries = useQueries({
    queries: months.map(({ year, month }) => ({
      ...monthEventsQuerySpec(year, month),
      queryFn: () => getMonthEvents(year, month),
    })),
  })
  const annotationRange = useMemo(() => {
    const first = months[0]
    const last = months[months.length - 1]
    return {
      from: `${monthKey(first.year, first.month)}-01`,
      to: lastDayOfMonth(last.year, last.month),
    }
  }, [months])
  const taskRange = useMemo(() => {
    const first = months[0]
    const last = months[months.length - 1]
    return {
      from: monthFetchRange(first.year, first.month).from,
      to: monthFetchRange(last.year, last.month).to,
    }
  }, [months])
  const annotationsQuery = useQuery({
    ...annotationsQuerySpec(annotationRange.from, annotationRange.to),
    queryFn: async () => {
      const { principal } = getSnapshot().context
      const result = await getAnnotations(annotationRange.from, annotationRange.to)
      for (const item of result.items) movement.observeCalendarItem('annotation', item, principal)
      return result
    },
  })
  const allTasksQuery = useQuery({
    ...calendarTasksQuerySpec('all', taskRange),
    queryFn: async () => {
      const { principal } = getSnapshot().context
      const tasks = await fetchTaskPages('all', taskRange)
      for (const task of tasks) movement.observeCalendarItem('task', task, principal)
      return tasks
    },
  })

  const refreshCalendar = () =>
    void queryClient.invalidateQueries({ queryKey: CALENDAR_FAMILY_KEY })
  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['tasks'] })
    refreshCalendar()
  }

  const createQuickTask = useMutation({
    networkMode: 'always',
    mutationFn: (variables: { title: string; due_on: string; draftRevision: number }) =>
      taskRequest<CalendarTask>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: variables.title,
          status: 'open',
          priority: null,
          due_precision: 'date',
          due_on: variables.due_on,
          due_at: null,
          is_private: false,
        }),
      }),
    onSuccess: (_data, variables) => {
      quickDraft.current?.clearIfRevision(variables.draftRevision)
      refreshAll()
      toast.success(`Đã thêm task vào ${formatShortVietnamDate(variables.due_on)}`)
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Không thể tạo task.')
    },
  })

  const editAgendaTask = useMutation({
    networkMode: 'always',
    mutationFn: ({ taskId, payload }: { taskId: string; payload: Partial<TaskWritePayload> }) =>
      taskRequest<CalendarTask>(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        awaitTaskVersionAck: true,
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      setOpenedTask(null)
      setPickerReceipt(null)
      refreshAll()
    },
  })

  function handleDropTask(day: string, payload: Exclude<CalendarDropPayload, { kind: 'extend-range' }>) {
    if (payload.kind === 'quick-new-task') {
      createQuickTask.mutate({ title: payload.title, due_on: day, draftRevision: payload.draftRevision })
    } else if (payload.kind === 'reschedule-task') {
      const item = projectedCalendarTasks.find(task => task.id === payload.taskId && (!task.is_private || !privateLocked))
      if (item) void movement.move({ kind: 'task', item, grabbedDay: payload.fromDay, intent: payload.intent }, day)
        .catch(error => toast.error(importErrorMessage(error)))
      else toast.error('Không tìm thấy việc trong phạm vi hiện tại. Tải lại rồi thử lại.')
    } else if (payload.kind === 'move-annotation') {
      const item = annotationsQuery.data?.items.find(annotation => annotation.id === payload.annotationId && (!annotation.is_private || !privateLocked))
      if (item) void movement.move({ kind: 'annotation', item, grabbedDay: payload.fromDay }, day)
        .catch(error => toast.error(importErrorMessage(error)))
      else toast.error('Không tìm thấy dấu ngày trong phạm vi hiện tại. Tải lại rồi thử lại.')
    }
  }

  function requestCalendarMove(target: CalendarMoveTarget, opener?: HTMLElement, retainEditor = false) {
    if (!retainEditor) {
      setSelectedDay(null)
      setOpenedTask(null)
    }
    setMovePicker({ target, opener: opener ?? null, retainEditor })
  }

  async function moveFromPicker(destination: CalendarMoveDestination) {
    if (!movePicker) return
    const { target, opener, retainEditor } = movePicker
    const receipt = await movement.move(target, destination)
    if (!retainEditor || !opener?.isConnected || target.kind !== 'task' || target.intent === 'copy' ||
      !receipt?.undoEligible || typeof receipt.version !== 'number' || typeof target.item.version !== 'number') return
    const { id, version } = target.item
    const appliedVersion = receipt.version
    setPickerReceipt(previous => ({
      taskId: id,
      fromVersion: previous?.taskId === id && previous.version === version ? previous.fromVersion : version,
      version: appliedVersion,
    }))
  }

  function cancelEditorPicker(taskId: string) {
    setMovePicker(picker => picker?.retainEditor && picker.target.kind === 'task' &&
      picker.target.item.id === taskId ? null : picker)
    setPickerReceipt(receipt => receipt?.taskId === taskId ? null : receipt)
  }

  const createAgendaTask = useMutation({
    networkMode: 'always',
    mutationFn: (variables: { title: string; due_on: string }) =>
      taskRequest<CalendarTask>('/api/tasks', {
        method: 'POST',
        body: JSON.stringify({
          title: variables.title,
          status: 'open',
          priority: null,
          due_precision: 'date',
          due_on: variables.due_on,
          due_at: null,
          is_private: false,
        }),
      }),
    onSuccess: (_data, variables) => {
      setAgendaQuickTitle('')
      refreshAll()
      toast.success(`Đã thêm task vào ${formatShortVietnamDate(variables.due_on)}`)
      agendaInputRef.current?.focus()
    },
    onError: (error) => {
      toast.error(error instanceof Error ? error.message : 'Không thể tạo task.')
      agendaInputRef.current?.focus()
    },
  })

  function handleAgendaQuickSubmit(e: React.FormEvent) {
    e.preventDefault()
    const trimmed = agendaQuickTitle.trim()
    if (!trimmed || createAgendaTask.isPending) return
    createAgendaTask.mutate({ title: trimmed, due_on: agendaDay })
  }

  function handleModeChange(mode: 'grid' | 'agenda') {
    if (mode === calendarMode) return
    if (mode === 'agenda') {
      if (containerRef.current) {
        gridScrollTopRef.current = containerRef.current.scrollTop
      }
      if (!agendaDay) setAgendaDay(today)
    }
    gridDrag.cancel()
    setCalendarMode(mode)
    saveCalendarMode(mode)
  }

  function handleTodayClick() {
    const targetMonth = {
      year: Number(today.slice(0, 4)),
      month: Number(today.slice(5, 7)),
    }
    setAgendaMonth(targetMonth)
    setAgendaDay(today)
    setMonths((prev) => ensureMonthIncluded(targetMonth, prev))
    if (calendarMode === 'grid') {
      scrollToToday()
    }
  }

  function navigateAgendaMonth(delta: number) {
    const nextMonth = addMonths(agendaMonth.year, agendaMonth.month, delta)
    setAgendaMonth(nextMonth)
    const isCurrent = monthKey(nextMonth.year, nextMonth.month) === todayMonthKey
    setAgendaDay(isCurrent ? today : `${monthKey(nextMonth.year, nextMonth.month)}-01`)
    setMonths((prev) => ensureMonthIncluded(nextMonth, prev))
  }

  const allEvents = useMemo(
    () => dedupeById(monthEventQueries.flatMap((query) => query.data?.items ?? [])),
    [monthEventQueries],
  )
  const eventsByDayMap = useMemo(
    () => eventsByDay(allEvents, annotationRange),
    [allEvents, annotationRange],
  )
  const privateLocked = !unlocked() || !sessionQuery.data || remainingSeconds(sessionQuery.data.private_until) === 0
  const authorizedAnnotations = (annotationsQuery.data?.items ?? []).filter(annotation => !annotation.is_private || !privateLocked)
  const annotationsByDayMap = annotationsByDay(authorizedAnnotations, annotationRange)
  const projectedCalendarTasks = useTaskProjection(allTasksQuery.data ?? EMPTY_TASKS)
  const authorizedTasks = projectedCalendarTasks.filter(task => !task.is_private || !privateLocked)

  function gripTarget(source: CalendarGripSource, intent: 'extend' | 'range'): CalendarMoveTarget | null {
    if (!validMoveDay(source.day)) return null
    if (source.itemKind === 'task') {
      const item = authorizedTasks.find(task => task.id === source.id && (showTaskOutcomes || !isTaskOutcome(task.status)))
      return item ? { kind: 'task', item, grabbedDay: source.day, intent } : null
    }
    const item = authorizedAnnotations.find(annotation => annotation.id === source.id)
    return item ? { kind: 'annotation', item, grabbedDay: source.day, intent } : null
  }

  const gridDrag = useCalendarGridDrag(containerRef, isDesktop && calendarMode === 'grid', privateLocked, handleDropTask,
    (day, target, principal) => {
      if (getSnapshot().context.principal !== principal || !validMoveDay(day)) return
      const current = gripTarget({ itemKind: target.kind, id: target.item.id, day: target.grabbedDay }, 'extend')
      if (!current || current.item.is_private !== target.item.is_private) return
      void movement.move(target, day).catch(error => toast.error(importErrorMessage(error)))
    })
  const rangeGrip: CalendarGripActions = {
    start(source) {
      const target = gripTarget(source, 'extend')
      if (!target || !calendarScheduleDates(target.item)) return false
      const original = movement.extensionRange(target)
      if (!original) return false
      gridDrag.start(target, original, getSnapshot().context.principal)
      return true
    },
    open(source, opener) {
      const target = gripTarget(source, 'range')
      if (target && calendarScheduleDates(target.item)) requestCalendarMove(target, opener)
    },
  }

  const agendaTaskEdit = openedTask
    ? authorizedTasks.find(task => task.id === openedTask.id) ??
      (privateLocked && (openedTask.is_private || maskedTaskIds().has(openedTask.id)) ? null : openedTask)
    : null
  const tasksByDayMap = tasksByOccupiedDay(
    authorizedTasks.filter(task => showTaskOutcomes || !isTaskOutcome(task.status)), annotationRange,
  )
  const sourceById = useMemo(
    () => new Map((sourcesQuery.data?.items ?? []).map((source) => [source.id, source])),
    [sourcesQuery.data],
  )
  const weekDaysByKey = useMemo(
    () => new Map(weekRows.map((row) => [row.key, row.days])),
    [weekRows],
  )

  const headerMonth = useMemo(() => {
    // Navigation centers its target week in the scrollable calendar.
    // Name that central week, rather than a preceding month at the top edge.
    const visible = new Set(visibleWeekKeys)
    const first = weekRows.find((row) => row.key === centerWeekKey) ?? weekRows.find((row) => visible.has(row.key))
    if (first) return { year: first.year, month: first.month }
    return { year: Number(today.slice(0, 4)), month: Number(today.slice(5, 7)) }
  }, [visibleWeekKeys, centerWeekKey, weekRows, today])

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    // Match the weekday columns to the scrollport on devices with classic scrollbars.
    const measure = () => setScrollbarWidth(container.offsetWidth - container.clientWidth)
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(container)
    return () => observer.disconnect()
  }, [])

  const visibleDays = useMemo(
    () => visibleDayKeys(visibleWeekKeys, weekDaysByKey),
    [visibleWeekKeys, weekDaysByKey],
  )


  const agendaMonthIndex = months.findIndex(
    (m) => m.year === agendaMonth.year && m.month === agendaMonth.month,
  )
  const agendaMonthEventQuery =
    agendaMonthIndex >= 0 ? monthEventQueries[agendaMonthIndex] : undefined
  const agendaDayEvents = eventsByDayMap.get(agendaDay) ?? []
  const agendaDayTasks = tasksByDayMap.get(agendaDay) ?? []
  const agendaDayAnnotations = annotationsByDayMap.get(agendaDay) ?? []

  const staleWithData =
    monthEventQueries.some((query) => query.isError && (query.data?.items.length ?? 0) > 0) ||
    (annotationsQuery.isError && (annotationsQuery.data?.items.length ?? 0) > 0) ||
    (allTasksQuery.isError && (allTasksQuery.data?.length ?? 0) > 0)
  const tasksTruncated = false

  useEffect(() => {
    if (calendarMode !== 'grid') return
    const container = containerRef.current
    if (!container || typeof IntersectionObserver === 'undefined') return
    visibleRef.current.clear()
    const observer = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          const key = (entry.target as HTMLElement).dataset.weekKey
          if (!key) continue
          visibleRef.current.set(key, entry.isIntersecting)
        }
        const next = [...visibleRef.current]
          .filter(([, value]) => value)
          .map(([key]) => key)
        setVisibleWeekKeys((previous) =>
          previous.join(',') === next.join(',') ? previous : next,
        )
        const center = container.getBoundingClientRect().top + container.clientHeight / 2
        const nearest = next.map((key) => {
          const row = container.querySelector<HTMLElement>(`[data-week-key="${key}"]`)
          const bounds = row?.getBoundingClientRect()
          return { key, distance: bounds ? Math.abs((bounds.top + bounds.bottom) / 2 - center) : Infinity }
        }).sort((a, b) => a.distance - b.distance)[0]
        setCenterWeekKey(nearest?.key ?? null)
      },
      { root: container, threshold: [0, 0.5, 1] },
    )
    for (const row of container.querySelectorAll<HTMLElement>('[data-week-key]')) {
      observer.observe(row)
    }
    return () => observer.disconnect()
  }, [weekRows, calendarMode])

  function scrollToRow(row: HTMLElement) {
    const container = containerRef.current
    if (!container) return
    const centered = row.offsetTop - (container.clientHeight - row.clientHeight) / 2
    container.scrollTop = Math.max(0, centered)
  }

  function findRowElement(predicate: (row: (typeof weekRows)[number]) => boolean): HTMLElement | null {
    const row = weekRows.find(predicate)
    if (!row) return null
    return (
      containerRef.current?.querySelector<HTMLElement>(`[data-week-key="${row.key}"]`) ?? null
    )
  }

  function scrollToMonth(target: YearMonth) {
    const el = findRowElement(
      (row) => monthKey(row.year, row.month) === monthKey(target.year, target.month),
    )
    if (el) scrollToRow(el)
  }

  function scrollToDay(day: string) {
    const target = monthKey(Number(day.slice(0, 4)), Number(day.slice(5, 7)))
    const el = findRowElement(
      (row) => monthKey(row.year, row.month) === target && row.days.includes(day),
    )
    if (el) scrollToRow(el)
  }

  function scrollToToday() {
    const el = findRowElement(
      (row) => monthKey(row.year, row.month) === todayMonthKey && row.days.includes(today),
    )
    if (el) scrollToRow(el)
  }

  useLayoutEffect(() => {
    const container = containerRef.current
    if (!container) return
    if (calendarMode === 'agenda') {
      container.scrollTop = 0
      return
    }
    if (!hasInitializedRef.current) {
      scrollToToday()
      hasInitializedRef.current = true
    } else if (gridScrollTopRef.current !== null) {
      container.scrollTop = gridScrollTopRef.current
    } else {
      scrollToToday()
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [calendarMode])

  function extendMonths(direction: 'prev' | 'next') {
    const container = containerRef.current
    if (!container || extendingRef.current) return
    extendingRef.current = true
    if (direction === 'prev') prependScrollRef.current = container.scrollHeight
    setMonths((current) => {
      if (direction === 'next') {
        const last = current[current.length - 1]
        return [
          ...current,
          ...Array.from({ length: EXTEND_MONTHS }, (_, index) =>
            addMonths(last.year, last.month, index + 1),
          ),
        ]
      }
      const first = current[0]
      return [
        ...Array.from({ length: EXTEND_MONTHS }, (_, index) =>
          addMonths(first.year, first.month, index - EXTEND_MONTHS),
        ),
        ...current,
      ]
    })
  }

  useLayoutEffect(() => {
    const container = containerRef.current
    if (prependScrollRef.current !== null && container) {
      const added = container.scrollHeight - prependScrollRef.current
      container.scrollTop += Math.max(0, added)
      prependScrollRef.current = null
    }
    extendingRef.current = false
  }, [months])

  function handleScroll() {
    if (calendarMode !== 'grid') return
    const container = containerRef.current
    if (!container) return
    gridScrollTopRef.current = container.scrollTop
    if (container.scrollTop < EDGE_EXTEND_PX) {
      extendMonths('prev')
    } else if (
      container.scrollTop + container.clientHeight >
      container.scrollHeight - EDGE_EXTEND_PX
    ) {
      extendMonths('next')
    }
  }

  return (
    <div className="-mx-3 flex gap-4 sm:mx-0">
      <div data-testid="calendar-scroll-frame" className="min-w-0 flex-1 overflow-hidden rounded-xl border bg-card p-1 shadow-1">
      <div className="flex h-[calc(100dvh-13rem)] min-h-80 min-w-0 flex-col overflow-hidden rounded-lg bg-card lg:h-[calc(100dvh-8rem)]">
        {/* Keep toolbar focus and activation independent of the saved scroll position. */}
       <div
          style={{ marginInlineEnd: scrollbarWidth }}
          className="relative z-10 flex shrink-0 flex-col gap-2 border-b bg-background px-3 py-2"
       >
         <div className="flex flex-wrap items-center justify-between gap-2 w-full">
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 data-testid="calendar-month-header" className="text-base font-extrabold">
                {calendarMode === 'agenda'
                  ? monthLabel(agendaMonth.year, agendaMonth.month)
                  : monthLabel(headerMonth.year, headerMonth.month)}
              </h2>
              {viewSwitch}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Button type="button" size="lg" variant={showTaskOutcomes ? 'selected' : 'outline'}
                aria-pressed={showTaskOutcomes} data-testid="calendar-show-task-outcomes"
                className="min-h-11" onClick={() => setShowTaskOutcomes(value => !value)}>
                Hiện kết quả khác
              </Button>
              <Button
                data-testid="calendar-today-button"
                size="default"
                variant="outline"
                className="min-h-11 h-11 px-3 text-xs sm:text-sm font-semibold"
                onClick={handleTodayClick}
              >
                Hôm nay
              </Button>
              <div
                className="flex items-center gap-1 rounded-lg bg-muted p-1"
                role="group"
                aria-label="Chế độ xem tháng"
              >
                <Button
                  data-testid="calendar-mode-toggle-grid"
                  size="default"
                  variant={calendarMode === 'grid' ? 'secondary' : 'ghost'}
                  aria-pressed={calendarMode === 'grid'}
                  className="min-h-11 h-11 px-3 text-xs sm:text-sm font-semibold"
                  onClick={() => handleModeChange('grid')}
                >
                  Lưới
                </Button>
                <Button
                  data-testid="calendar-mode-toggle-agenda"
                  size="default"
                  variant={calendarMode === 'agenda' ? 'secondary' : 'ghost'}
                  aria-pressed={calendarMode === 'agenda'}
                  className="min-h-11 h-11 px-3 text-xs sm:text-sm font-semibold"
                  onClick={() => handleModeChange('agenda')}
                >
                  Theo ngày
                </Button>
              </div>
              {calendarMode === 'grid' ? (
                <Button
                  data-testid="calendar-toggle-sidebar"
                  aria-expanded={showMiniNav}
                  size="default"
                  variant="outline"
                  className="hidden sm:inline-flex min-h-11 h-11 px-3 text-xs font-semibold"
                  onClick={() => setShowMiniNav((s) => !s)}
                >
                  {showMiniNav ? 'Thu gọn lịch nhỏ' : 'Hiện lịch nhỏ'}
                </Button>
              ) : null}

            </div>
          </div>

          <CalendarQuickTaskBar
            ref={quickDraft}
            visible={isDesktop && calendarMode === 'grid'}
            pending={createQuickTask.isPending}
            onCreate={(title, draftRevision) => createQuickTask.mutate({ title, due_on: today, draftRevision })}
          />

          {calendarMode === 'grid' ? (
            <div data-testid="calendar-grid-weekdays" className="-mx-3 grid grid-cols-7 gap-0.5 pt-1 text-center">
              {WEEKDAY_LABELS.map((label) => (
                <span key={label} className="text-xs font-bold text-muted-foreground">
                  {label}
                </span>
              ))}
            </div>
          ) : null}
       </div>

        <div
          data-testid="calendar-scroll-container"
          ref={containerRef}
          onScroll={handleScroll}
          {...gridDrag.handlers}
          className="relative min-h-0 min-w-0 flex-1 overflow-y-auto [scrollbar-gutter:stable]"
        >
       {staleWithData ? (
          <p
            data-testid="calendar-stale-indicator"
            className="border-b bg-warn-bg px-3 py-2 text-sm font-semibold text-warn"
          >
            Có thể chưa mới nhất — kiểm tra kết nối.
          </p>
        ) : null}
        {calendarMode === 'grid' && annotationsQuery.isError ? (
          <p
            data-testid="calendar-annotations-error"
            role="alert"
            className="border-b px-3 py-2 text-sm text-bad"
          >
            Không tải được dấu ngày.
          </p>
        ) : null}
        {calendarMode === 'grid' && allTasksQuery.isError ? (
          <p
            data-testid="calendar-tasks-error"
            role="alert"
            className="border-b px-3 py-2 text-sm text-bad"
          >
            Không tải được task.
          </p>
        ) : null}
        {tasksTruncated ? (
          <p
            data-testid="calendar-tasks-truncated"
            className="border-b px-3 py-2 text-sm text-muted-foreground"
          >
            Danh sách task dài hơn mức lịch hiển thị được — mở tab Task để xem đủ.
          </p>
        ) : null}

        {calendarMode === 'agenda' ? (
          <div data-testid="calendar-agenda-container" className="space-y-4 p-3 sm:p-4">
            {/* Compact Month Picker */}
            <div
              data-testid="calendar-agenda-picker"
              className="rounded-xl border bg-card p-3 shadow-sm space-y-2"
            >
              <div className="flex items-center justify-between gap-2 pb-2 border-b">
                <Button
                  data-testid="calendar-agenda-prev-month"
                  variant="ghost"
                  aria-label="Tháng trước"
                  className="min-h-11 min-w-11 size-11 p-0 flex items-center justify-center"
                  onClick={() => navigateAgendaMonth(-1)}
                >
                  <ChevronLeft className="size-5" />
                </Button>
                <span
                  data-testid="calendar-agenda-month-title"
                  className="text-sm font-extrabold text-foreground"
                >
                  {monthLabel(agendaMonth.year, agendaMonth.month)}
                </span>
                <Button
                  data-testid="calendar-agenda-next-month"
                  variant="ghost"
                  aria-label="Tháng sau"
                  className="min-h-11 min-w-11 size-11 p-0 flex items-center justify-center"
                  onClick={() => navigateAgendaMonth(1)}
                >
                  <ChevronRight className="size-5" />
                </Button>
              </div>

              <div className="grid grid-cols-7 gap-1 text-center">
                {WEEKDAY_LABELS.map((label) => (
                  <span key={label} className="text-xs font-bold text-muted-foreground">
                    {label}
                  </span>
                ))}
                {monthWeeks(agendaMonth.year, agendaMonth.month).flatMap((week) =>
                  week.days.map((day) => {
                    const inCurrentMonth =
                      day.slice(0, 7) === monthKey(agendaMonth.year, agendaMonth.month)
                    if (!inCurrentMonth) {
                      return <div key={day} aria-hidden="true" className="min-h-9 h-10 w-full" />
                    }
                    const isDayToday = day === today
                    const isSelected = day === agendaDay
                    const dayEvents = eventsByDayMap.get(day) ?? []
                    const dayTasks = tasksByDayMap.get(day) ?? []
                    const dayAnnotations = annotationsByDayMap.get(day) ?? []
                    const dayNum = Number(day.slice(8, 10))

                    return (
                      <Button
                        key={day}
                        data-testid="calendar-agenda-day-button"
                        disabled={createAgendaTask.isPending}
                        data-day={day}
                        data-selected={isSelected ? 'true' : undefined}
                        variant={isSelected ? 'secondary' : 'ghost'}
                        aria-label={day}
                        aria-pressed={isSelected}
                        onClick={() => setAgendaDay(day)}
                        className={cn(
                          'flex min-h-11 min-w-6 h-11 w-full flex-col items-center justify-center rounded-lg p-0 text-xs transition-colors',
                          isSelected && 'bg-primary text-primary-foreground font-bold hover:bg-primary/90 hover:text-primary-foreground',
                          !isSelected && isDayToday && 'border border-primary font-bold text-primary',
                        )}
                      >
                        <span className="text-xs font-semibold">{dayNum}</span>
                        <div className="flex items-center gap-0.5 mt-0.5">
                          {dayEvents.length > 0 ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                'size-1 rounded-full',
                                isSelected ? 'bg-primary-foreground' : 'bg-primary',
                              )}
                            />
                          ) : null}
                          {dayTasks.length > 0 ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                'size-1 rounded-full',
                                isSelected ? 'bg-primary-foreground/70' : 'bg-muted-foreground',
                              )}
                            />
                          ) : null}
                          {dayAnnotations.length > 0 ? (
                            <span
                              aria-hidden="true"
                              className={cn(
                                'size-1 rounded-full',
                                isSelected ? 'bg-primary-foreground/90' : 'bg-warn',
                              )}
                            />
                          ) : null}
                        </div>
                      </Button>
                    )
                  }),
                )}
              </div>
            </div>

            {/* Selected Day Agenda Content */}
            <div
              data-testid="calendar-agenda-view"
              className="rounded-xl border bg-card p-4 shadow-1 space-y-4"
            >
              <div className="flex flex-wrap items-center justify-between gap-2 border-b pb-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <h4
                    data-testid="calendar-agenda-day-title"
                    className="text-base font-extrabold text-foreground"
                  >
                    {formatFullVietnameseDate(agendaDay)}
                  </h4>
                  {agendaDay === today ? (
                    <Badge variant="secondary" className="bg-primary/10 text-primary text-xs font-bold">
                      Hôm nay
                    </Badge>
                  ) : null}
                </div>
                <Button
                  data-testid="calendar-agenda-open-detail"
                  size="default"
                  variant="outline"
                  className="min-h-11 h-11 px-3 text-xs sm:text-sm font-semibold"
                  onClick={event => openDay(agendaDay, event.currentTarget)}
                >
                  Chi tiết / Sửa
                </Button>
              </div>

              {/* Quick Add for this day */}
              <form
                onSubmit={handleAgendaQuickSubmit}
                data-testid="calendar-agenda-quick-task-bar"
                className="flex gap-2"
              >
                <TaskTitleCombobox
                  ref={agendaInputRef}
                  data-testid="calendar-agenda-quick-task-input"
                  placeholder="Thêm task cho ngày này…"
                  aria-label="Task mới cho ngày đã chọn"
                  value={agendaQuickTitle}
                  readOnly={createAgendaTask.isPending}
                  onChange={setAgendaQuickTitle}
                  className="min-h-11 h-11 min-w-0 text-base sm:text-sm flex-1"
                />
                <Button
                  data-testid="calendar-agenda-quick-task-submit"
                  type="submit"
                  size="default"
                  disabled={!agendaQuickTitle.trim() || createAgendaTask.isPending}
                  className="min-h-11 h-11 px-4 text-sm font-semibold shrink-0"
                >
                  <Plus data-icon="inline-start" />
                  Thêm
                </Button>
              </form>

              {/* Annotations */}
              {annotationsQuery.isLoading ? (
                <p
                  data-testid="calendar-agenda-annotations-loading"
                  className="text-xs text-muted-foreground"
                >
                  Đang tải dấu ngày…
                </p>
              ) : annotationsQuery.isError ? (
                <div
                  data-testid="calendar-agenda-annotations-error"
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-2 text-xs text-destructive"
                >
                  <span>Không tải được dấu ngày.</span>
                  <Button
                    size="sm"
                    variant="outline"
                    className="min-h-11 h-11 px-2 text-xs font-semibold"
                    onClick={() => void annotationsQuery.refetch()}
                  >
                    Thử lại
                  </Button>
                </div>
              ) : agendaDayAnnotations.length > 0 ? (
                <div className="space-y-1.5">
                  <h5 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Dấu ngày
                  </h5>
                  {agendaDayAnnotations.map((ann) => (
                    <div
                      key={ann.id}
                      data-testid="calendar-agenda-annotation"
                      data-private={ann.is_private}
                      className={cn('flex flex-wrap items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-semibold', ann.is_private && PRIVATE_SURFACE_CLASS)}
                    >
                      <span
                        aria-hidden="true"
                        className="size-2.5 rounded-full shrink-0"
                        style={{ backgroundColor: sourceColorToken(ann.color) }}
                      />
                      <span className="min-w-0 break-words font-bold">{ann.label}</span>
                      {ann.is_private ? <PrivateMarker /> : null}
                      {ann.note_md ? (
                        <span className="min-w-0 break-words text-muted-foreground">· {ann.note_md}</span>
                      ) : null}
                      {movement.status('annotation', ann.id) ? (
                        <span role="status" className="basis-full text-muted-foreground">{movement.status('annotation', ann.id)?.message}</span>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : null}

              {/* Events section */}
              <div data-testid="calendar-agenda-events" className="space-y-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Buổi ({agendaMonthEventQuery?.isLoading ? '…' : agendaDayEvents.length})
                  </h5>
                </div>
                {agendaMonthEventQuery?.isLoading ? (
                  <p
                    data-testid="calendar-agenda-events-loading"
                    className="text-sm text-muted-foreground"
                  >
                    Đang tải buổi…
                  </p>
                ) : agendaMonthEventQuery?.isError ? (
                  <div
                    data-testid="calendar-agenda-events-error"
                    role="alert"
                    className="flex items-center justify-between gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
                  >
                    <span>Không tải được buổi của tháng này.</span>
                    <Button
                      size="sm"
                      variant="outline"
                      className="min-h-11 h-11 px-2.5 text-xs font-semibold"
                      onClick={() => void agendaMonthEventQuery.refetch()}
                    >
                      Thử lại
                    </Button>
                  </div>
                ) : agendaDayEvents.length === 0 ? (
                  <p data-testid="calendar-agenda-events-empty" className="text-sm text-muted-foreground">Không có buổi nào trong ngày.</p>
                ) : (
                  agendaDayEvents.map((event) => {
                    const source = sourceById.get(event.source_id)
                    return (
                      <div
                        key={event.id}
                        data-testid="calendar-agenda-event-card"
                        data-event-id={event.id}
                        className="rounded-lg border border-s-2 bg-background p-3 shadow-sm space-y-1 transition-colors"
                        style={{ ...sourceTone(source?.color ?? null), borderInlineStartColor: sourceColorToken(source?.color ?? null) }}
                      >
                        <div className="flex items-start gap-2.5">
                          <span
                            aria-hidden="true"
                            className="mt-1 size-3 shrink-0 rounded-full"
                            style={{
                              backgroundColor: sourceColorToken(source?.color ?? null),
                            }}
                          />
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <p
                              data-testid="calendar-agenda-event-title"
                              className="text-base font-bold text-foreground break-words min-w-0"
                            >
                              {event.title}
                            </p>
                            <p className="text-xs">
                              {formatVietnamTime(event)} · {source?.name ?? 'Nguồn'}
                            </p>
                            {event.location ? (
                              <p className="flex items-start gap-1 text-xs text-secondary-foreground break-words min-w-0">
                                <MapPin className="mt-0.5 size-3 shrink-0" aria-hidden="true" /> {event.location}
                              </p>
                            ) : null}
                            {event.description_md ? (
                              <p className="text-xs text-secondary-foreground whitespace-pre-wrap break-words min-w-0 pt-1">
                                {event.description_md}
                              </p>
                            ) : null}
                          </div>
                        </div>
                      </div>
                    )
                  })
                )}
              </div>

              {/* Tasks section */}
              <div data-testid="calendar-agenda-tasks" className="space-y-2">
                <div className="flex items-center justify-between">
                  <h5 className="text-xs font-bold uppercase tracking-wider text-muted-foreground">
                    Task trong ngày ({allTasksQuery.isLoading ? '…' : agendaDayTasks.length})
                  </h5>
                </div>
                {allTasksQuery.isLoading ? (
                  <p
                    data-testid="calendar-agenda-tasks-loading"
                    className="text-sm text-muted-foreground"
                  >
                    Đang tải task…
                  </p>
                ) : allTasksQuery.isError ? (
                  <div
                    data-testid="calendar-agenda-tasks-error"
                    role="alert"
                    className="flex items-center justify-between gap-2 rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm text-destructive"
                  >
                    <span>Không tải được task.</span>
                    <Button
                      size="sm"
                      variant="outline"
                      data-testid="calendar-agenda-tasks-retry"
                      className="min-h-11 h-11 px-2.5 text-xs font-semibold"
                      onClick={() => void allTasksQuery.refetch()}
                    >
                      Thử lại
                    </Button>
                  </div>
                ) : agendaDayTasks.length === 0 ? (
                  <p data-testid="calendar-agenda-tasks-empty" className="text-sm text-muted-foreground">Không có task trong ngày này.</p>
                ) : (
                  agendaDayTasks.map((task) => (
                    <div
                      key={task.id}
                      data-testid="calendar-agenda-task-card"
                      data-private={task.is_private}
                      data-task-id={task.id}
                      className={cn('flex items-center gap-3 rounded-lg border bg-background p-3 shadow-sm transition-colors', task.is_private && PRIVATE_SURFACE_CLASS)}
                    >
                      <TaskStatusToggle task={task} testId="calendar-agenda-task-toggle" className="size-6 shrink-0 rounded-sm" />
                    <Button
                      variant="ghost"
                      data-testid="calendar-agenda-task-edit-trigger"
                        className={cn(
                        'h-auto min-w-0 flex-1 flex-col items-start justify-start whitespace-normal break-words p-1 text-left text-sm font-semibold hover:bg-transparent hover:underline',
                          task.status === 'completed' && 'line-through text-muted-foreground',
                        )}
                      onClick={event => {
                        taskOpener.current = event.currentTarget
                        setPickerReceipt(null)
                        setOpenedTask(task)
                      }}
                      >
                      <span data-testid="calendar-agenda-task-title">{task.title}</span>
                        <TaskOutcomeBadge status={task.status} />
                        {movement.status('task', task.id) ? (
                          <span role="status" className="mt-1 block text-xs text-muted-foreground">{movement.status('task', task.id)?.message}</span>
                        ) : null}
                        {task.is_private ? <span className="mt-1 block"><PrivateMarker /></span> : null}
                    </Button>
                      {task.due_at ? (
                        <span className="text-xs text-muted-foreground shrink-0">
                          {formatTaskDue(task.due_at)}
                        </span>
                      ) : null}
                    </div>
                  ))
                )}
              </div>
            </div>
          </div>
        ) : (
          months.map(({ year, month }, index) => {
          const query = monthEventQueries[index]
          const currentMonthKey = monthKey(year, month)
          return (
            <div key={currentMonthKey} data-month-key={currentMonthKey} className="pt-3">
              <h4 className="mb-1 px-1 text-base font-extrabold">{monthLabel(year, month)}</h4>
              {query.isError ? (
                <p
                  data-testid="calendar-month-error"
                  role="alert"
                  className="px-1 pb-1 text-sm text-bad"
                >
                  Không tải được buổi của tháng này.
                </p>
              ) : null}
              {monthWeeks(year, month).map(week => (
                <CalendarWeek
                  key={week.key}
                  week={week}
                  month={currentMonthKey}
                  today={today}
                  isDesktop={isDesktop}
                  eventsByDay={eventsByDayMap}
                  tasksByDay={tasksByDayMap}
                  annotationsByDay={annotationsByDayMap}
                  sourceColorOf={id => sourceById.get(id)?.color ?? null}
                  onSelect={openDay}
                  previewDisabled={selectedDay !== null || openedTask !== null}
                  onOpenTask={(task, opener) => {
                    taskOpener.current = opener
                    setPickerReceipt(null)
                    setOpenedTask(task)
                  }}
                  rangeGrip={rangeGrip}
                  dragDay={gridDrag.day}
                  rangePreview={gridDrag.preview}
                  moveMessage={(kind, id) => movement.status(kind, id)?.message}
                />
              ))}
            </div>
          )
        }))}
        </div>
      </div>

      </div>
      {showMiniNav && calendarMode === 'grid' ? (
        <MiniNav
          anchor={headerMonth}
          visibleDays={visibleDays}
          onSelectDay={scrollToDay}
          onPrev={() => scrollToMonth(addMonths(headerMonth.year, headerMonth.month, -1))}
          onNext={() => scrollToMonth(addMonths(headerMonth.year, headerMonth.month, 1))}
        />
      ) : null}

      <DayDetailDialog
        open={selectedDay !== null}
        onOpenChange={(next) => {
          if (!next) setSelectedDay(null)
        }}
        day={selectedDay ?? today}
        events={selectedDay ? (eventsByDayMap.get(selectedDay) ?? []) : []}
        tasks={selectedDay ? (tasksByDayMap.get(selectedDay) ?? []) : []}
        loadOpenTasks={fetchOpenTaskPage}
        annotations={selectedDay ? (annotationsByDayMap.get(selectedDay) ?? []) : []}
        sourceById={sourceById}
        privateLocked={privateLocked}
        onRestoreFocus={() => {
          if (!dayOpener) return
          const opener = dayOpener.element.isConnected ? dayOpener.element : containerRef.current?.querySelector<HTMLElement>(
            `[data-day="${dayOpener.day}"] [data-testid="calendar-day-open"], [data-day="${dayOpener.day}"][data-testid="calendar-agenda-day-button"]`,
          )
          opener?.focus({ preventScroll: true })
        }}
        moveStatus={movement.status}
        onCheckMove={movement.check}
        onMoveTask={async (item, destination) => {
          await movement.move(
            { kind: 'task', item, grabbedDay: scheduleDay(item) ?? '' }, destination, { allowPublicOffline: true },
          )
        }}
        onRequestMove={requestCalendarMove}
        pickerReceipt={pickerReceipt}
        onCancelTaskPicker={cancelEditorPicker}
      />

      <Dialog open={Boolean(agendaTaskEdit)} onOpenChange={(next) => {
        if (next) return
        setOpenedTask(null)
        if (agendaTaskEdit) cancelEditorPicker(agendaTaskEdit.id)
      }}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg" onCloseAutoFocus={event => {
          if (!taskOpener.current?.isConnected) return
          event.preventDefault()
          taskOpener.current.focus({preventScroll:true})
        }}>
          <DialogHeader>
            <DialogTitle>Sửa · {agendaTaskEdit?.title}</DialogTitle>
            <DialogDescription>Cập nhật nội dung, ưu tiên, hạn hoặc chế độ riêng tư.</DialogDescription>
          </DialogHeader>
          {agendaTaskEdit ? <>
            <TaskStatusActions task={agendaTaskEdit} />
            <CalendarTaskDateControls task={agendaTaskEdit}
              anchorDay={calendarMode === 'agenda' ? agendaDay : undefined}
              onRequestMove={(target, opener) => requestCalendarMove(target, opener, true)} />
            <TaskForm
              key={agendaTaskEdit.id}
              initial={agendaTaskEdit}
              pickerReceipt={pickerReceipt}
              submitError={editAgendaTask.error}
              submitLabel="Lưu thay đổi"
              pending={editAgendaTask.isPending}
              onSubmit={(patch) =>
                editAgendaTask.mutate({ taskId: agendaTaskEdit.id, payload: patch })
              }
              onCancel={() => { setOpenedTask(null); cancelEditorPicker(agendaTaskEdit.id) }}
            />
          </> : null}
        </DialogContent>
      </Dialog>
      {movePicker && moveTarget ? <CalendarMoveDialog key={`${moveTarget.kind}:${moveTarget.item.id}:${moveTarget.grabbedDay}:${moveTarget.intent ?? ''}`}
        target={moveTarget}
        opener={movePicker.opener}
        onClose={() => setMovePicker(current => current === movePicker ? null : current)}
        onMove={moveFromPicker} /> : null}
    </div>
  )
}
