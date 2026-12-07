import { taskRequest } from '@/outbox/adapters'
import { maskedTaskIds } from '@/outbox/core'
import { useTaskProjection } from '@/outbox/view'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Bell, Calendar, CalendarRange, Edit3, Hourglass, ListTodo, Plus, Tag, Trash2, type LucideIcon } from 'lucide-react'
import { toast } from 'sonner'

import { apiRequest } from '@/api'
import {
  formatVietnamTime,
  importErrorMessage,
  sourceTone,
  toVietnamDateTimeInput,
  type CalendarEvent,
  type CalendarSource,
} from '@/calendar-ui'
import {
  eventDayRange,
  formatFullVietnameseDate,
  formatShortVietnamDate,
  isTaskOverdue,
  sortOpenTasksForMove,
  type CalendarTask,
  type DayAnnotation,
} from '@/calendar-scroll'
import { AnnotationForm, type AnnotationFormValue } from '@/AnnotationForm'
import { ReminderEditor } from '@/ReminderEditor'
import { CalendarActionMenu, type CalendarAction } from '@/CalendarActionMenu'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EventForm } from '@/EventForm'
import type { TaskPickerReceipt } from '@/TaskForm'
import { CalendarTaskStatus, TaskStatusToggle } from '@/TaskStatusActions'
import { CalendarTaskEditor } from '@/CalendarTaskEditor'
import { cn } from '@/lib/utils'
import { restoreTask } from '@/task-undo'
import {
  isTaskOutcome,
  scheduleDay,
  taskDateRange,
} from '@/task-ui'
import { CALENDAR_FAMILY_KEY } from '@/calendar-queries'
import { PrivateMarker } from '@/PrivateMarker'
import { PRIVATE_SURFACE_CLASS } from '@/private-presentation'
import type { CalendarMoveTarget } from '@/calendar-move'
import type { CalendarMoveKind, CalendarMoveStatus } from '@/calendar-move-queue'

type OpenTaskPage = { items: CalendarTask[]; next_cursor?: string | null }

type EventFormValue = {
  source_id?: string
  title: string
  starts_at: string
  ends_at: string
  all_day: boolean
  location: string | null
  description_md: string | null
}

type EventFormState =
  | { mode: 'create' }
  | { mode: 'edit'; event: CalendarEvent }
  | null

type AnnotationFormState =
  | { mode: 'create' }
  | { mode: 'edit'; annotation: DayAnnotation }
  | null

function MoveFeedback({ status, onCheck }: { status?: CalendarMoveStatus; onCheck: () => void }) {
  if (!status) return null
  return (
    <div className="space-y-1">
      <p role="status" className="text-xs text-muted-foreground">{status.message}</p>
      {status.canCheck ? (
        <Button type="button" variant="outline" size="sm" className="min-h-11" onClick={onCheck}>Kiểm tra lần lưu</Button>
      ) : null}
    </div>
  )
}

function DayGroup({ id, title, icon: Icon, action, children }: {
  id: string
  title: string
  icon: LucideIcon
  action?: ReactNode
  children?: ReactNode
}) {
  return (
    <section aria-labelledby={id} className="space-y-2 border-t border-border/60 pt-3 first:border-t-0 first:pt-0">
      <div className="flex min-h-11 flex-wrap items-center justify-between gap-x-2 rounded-lg bg-muted px-2.5">
        <h3 id={id} className="flex min-w-0 items-center gap-2 py-2 text-base font-bold">
          <Icon aria-hidden="true" className="size-5 shrink-0" />
          {title}
        </h3>
        {action}
      </div>
      {children}
    </section>
  )
}

function dayInterval(from: string, to: string) {
  const [fromYear, fromMonth, fromDay] = from.split('-')
  const [toYear, toMonth, toDay] = to.split('-')
  if (from === to) return `${fromDay}/${fromMonth}`
  if (fromYear !== toYear) return `${fromDay}/${fromMonth}/${fromYear} – ${toDay}/${toMonth}/${toYear}`
  if (fromMonth !== toMonth) return `${fromDay}/${fromMonth} – ${toDay}/${toMonth}`
  return `${fromDay}–${toDay}/${toMonth}`
}

function DayTaskRow({ task, overdue = false, onEdit, move, onDelete, isDeleting, status, onCheck }: {
  task: CalendarTask
  overdue?: boolean
  onEdit: (opener: HTMLElement) => void
  move?: CalendarAction
  onDelete: () => void
  isDeleting: boolean
  status?: CalendarMoveStatus
  onCheck: () => void
}) {
  const testId = overdue ? 'calendar-day-overdue-task' : 'calendar-day-task'
  const range = taskDateRange(task)
  const time = task.due_at ? toVietnamDateTimeInput(task.due_at).split('T')[1] : null
  const actions: CalendarAction[] = [{ label: 'Sửa task', icon: Edit3, select: onEdit }]
  if (move) actions.push(move)
  if (!isTaskOutcome(task.status)) actions.push({
    label: 'Xoá task', icon: Trash2, testId: `${testId}-delete`, select: onDelete, disabled: isDeleting, destructive: true,
  })

  return (
    <li
      data-testid={testId}
      data-task-id={task.id}
      data-private={task.is_private}
      className={cn('flex min-w-0 items-start gap-2 px-1 py-2', task.is_private && PRIVATE_SURFACE_CLASS)}
    >
      <div className="grid size-11 shrink-0 place-items-center">
        <TaskStatusToggle task={task} testId={`${testId}-toggle`} className="size-6 rounded-sm after:-inset-2.5" />
      </div>
      <div className="min-w-0 flex-1">
        <Button
          type="button"
          variant="ghost"
          data-testid={`${testId}-edit-trigger`}
          className={cn(
            'h-auto min-h-8 max-w-full justify-start whitespace-normal p-0 text-left text-sm font-semibold [overflow-wrap:anywhere] hover:bg-transparent hover:underline',
            task.status === 'completed' && 'line-through',
          )}
          onClick={event => onEdit(event.currentTarget)}
        >
          {task.title}
        </Button>
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
          <CalendarTaskStatus status={task.status} />
          {range ? (
            <span className={overdue ? 'font-bold text-bad' : 'text-muted-foreground'}>
              {overdue ? 'Hạn: ' : ''}{dayInterval(range.starts_on, range.ends_on)}
              {time ? ` · ${time}` : ''}
            </span>
          ) : null}
          {task.is_private ? <PrivateMarker /> : null}
        </div>
        <MoveFeedback status={status} onCheck={onCheck} />
      </div>
      <CalendarActionMenu name={`Thao tác cho ${task.title}`} actions={actions} />
    </li>
  )
}

function DayOverdueTasksSection({
  day,
  open,
  privateLocked,
  onEditTask,
  onMoveTask,
  onDeleteTask,
  moveStatus,
  onCheckMove,
  isDeleting,
}: {
  day: string
  open: boolean
  privateLocked: boolean
  onEditTask: (task: CalendarTask, opener: HTMLElement) => void
  onMoveTask: (task: CalendarTask) => void
  onDeleteTask: (taskId: string) => void
  moveStatus: (kind: CalendarMoveKind, id: string) => CalendarMoveStatus | undefined
  onCheckMove: (kind: CalendarMoveKind, id: string) => void
  isDeleting: boolean
}) {
  const [extraOverdue, setExtraOverdue] = useState<CalendarTask[]>([])
  const [extraCursor, setExtraCursor] = useState<string | null>()
  const [extraLoading, setExtraLoading] = useState(false)
  const [extraError, setExtraError] = useState<string | null>(null)

  const overdueQuery = useQuery({
    queryKey: ['tasks', 'overdue-before', day, privateLocked],
    queryFn: async () => {
      const params = new URLSearchParams({
        status: 'open',
        to: `${day}T00:00:00+07:00`,
        bucket: 'dated',
        limit: '50',
      })
      return apiRequest<{ items: CalendarTask[]; next_cursor?: string | null }>(
        `/api/tasks?${params.toString()}`,
      )
    },
    enabled: open && Boolean(day),
  })

  const confirmedOverdueTasks = useMemo(() => {
    const base = overdueQuery.data?.items ?? []
    return [...base, ...extraOverdue]
  }, [overdueQuery.data?.items, extraOverdue])

  const allOverdueTasks = useTaskProjection(confirmedOverdueTasks, 'open').filter(task => {
    const due = scheduleDay(task)
    return due !== null && due < day && (!task.is_private || !privateLocked)
  })

  const overdueNextCursor = extraCursor === undefined ? overdueQuery.data?.next_cursor ?? null : extraCursor
  const isOverdueLoading = overdueQuery.isLoading || extraLoading
  const overdueErrorText = overdueQuery.isError
    ? importErrorMessage(overdueQuery.error)
    : extraError

  async function loadMoreOverdue() {
    const cursor = overdueNextCursor
    if (!cursor || extraLoading) return
    setExtraLoading(true)
    setExtraError(null)
    try {
      const params = new URLSearchParams({
        status: 'open',
        to: `${day}T00:00:00+07:00`,
        bucket: 'dated',
        limit: '50',
        cursor,
      })
      const page = await apiRequest<{ items: CalendarTask[]; next_cursor?: string | null }>(
        `/api/tasks?${params.toString()}`,
      )
      setExtraOverdue((current) => {
        const existingIds = new Set([
          ...(overdueQuery.data?.items ?? []).map((t) => t.id),
          ...current.map((t) => t.id),
        ])
        const newItems = page.items.filter((t) => !existingIds.has(t.id))
        return [...current, ...newItems]
      })
      setExtraCursor(page.next_cursor ?? null)
    } catch (error) {
      setExtraError(importErrorMessage(error))
    } finally {
      setExtraLoading(false)
    }
  }

  return (
    <DayGroup
      id="day-overdue-tasks-heading"
      icon={Hourglass}
      title={`Quá hạn (${overdueQuery.isLoading ? '…' : allOverdueTasks.length})`}
    >
      {overdueQuery.isLoading ? (
        <p data-testid="calendar-day-overdue-loading" className="px-2 text-sm text-muted-foreground">Đang tải việc quá hạn…</p>
      ) : null}
      {overdueErrorText ? (
        <div className="flex flex-wrap items-center gap-2 px-2">
          <p data-testid="calendar-day-overdue-error" className="text-sm text-bad" role="alert">{overdueErrorText}</p>
          <Button className="min-h-11" size="sm" variant="outline" onClick={() => {
            if (overdueQuery.isError) void overdueQuery.refetch()
            else void loadMoreOverdue()
          }}>Thử lại</Button>
        </div>
      ) : null}
      {allOverdueTasks.length > 0 ? (
        <ul className="divide-y divide-border/60">
          {allOverdueTasks.map(task => (
            <DayTaskRow
              key={task.id}
              task={task}
              overdue
              onEdit={opener => onEditTask(task, opener)}
              move={{ label: 'Dời vào ngày này', icon: Calendar, testId: 'calendar-day-overdue-task-reschedule',
                select: () => onMoveTask(task) }}
              onDelete={() => onDeleteTask(task.id)}
              isDeleting={isDeleting}
              status={moveStatus('task', task.id)}
              onCheck={() => onCheckMove('task', task.id)}
            />
          ))}
        </ul>
      ) : null}
      {overdueNextCursor && !overdueErrorText ? (
        <Button
          data-testid="calendar-day-overdue-load-more"
          size="sm"
          variant="outline"
          className="min-h-11"
          disabled={isOverdueLoading}
          onClick={() => void loadMoreOverdue()}
        >
          {isOverdueLoading ? 'Đang tải…' : 'Xem thêm việc quá hạn'}
        </Button>
      ) : null}
    </DayGroup>
  )
}

export function DayDetailDialog({
  open,
  onOpenChange,
  day,
  events,
  tasks,
  loadOpenTasks,
  annotations,
  sourceById,
  privateLocked,
  onRequestMove,
  pickerReceipt,
  onCancelTaskPicker,
  onMoveTask,
  moveStatus,
  onCheckMove,
  onRestoreFocus,
}: {
  open: boolean
  onOpenChange: (open: boolean) => void
  day: string
  events: CalendarEvent[]
  tasks: CalendarTask[]
  loadOpenTasks: (cursor: string | null) => Promise<OpenTaskPage>
  annotations: DayAnnotation[]
  sourceById: Map<string, CalendarSource>
  privateLocked: boolean
  onRequestMove?: (target: CalendarMoveTarget, opener: HTMLElement, retainEditor?: boolean) => void
  pickerReceipt?: TaskPickerReceipt | null
  onCancelTaskPicker?: (taskId: string) => void
  onMoveTask: (task: CalendarTask, day: string) => Promise<void>
  moveStatus: (kind: CalendarMoveKind, id: string) => CalendarMoveStatus | undefined
  onCheckMove: (kind: CalendarMoveKind, id: string) => void
  onRestoreFocus: () => void
}) {
  const queryClient = useQueryClient()
  const [annotationForm, setAnnotationForm] = useState<AnnotationFormState>(null)
  const [eventForm, setEventForm] = useState<EventFormState>(null)
  const dialogContent = useRef<HTMLDivElement>(null)
  const taskOpener = useRef<HTMLElement | null>(null)
  const annotationOpener = useRef<HTMLElement | null>(null)
  const eventOpener = useRef<HTMLElement | null>(null)
  const deleteEventOpener = useRef<HTMLElement | null>(null)
  const addEventTrigger = useRef<HTMLButtonElement>(null)
  const moveOpener = useRef<HTMLElement | null>(null)
  const reminderOpener = useRef<HTMLElement | null>(null)
  const [reminder, setReminder] = useState<{ id: string; isPrivate: boolean } | null>(null)
  const [taskEdit, setTaskEdit] = useState<CalendarTask | null>(null)
  const savedTask = tasks.find(task => task.id === taskEdit?.id) ?? taskEdit
  const currentTaskEdit = useTaskProjection(savedTask ? [savedTask] : []).find(task => task.id === taskEdit?.id)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveNow, setMoveNow] = useState(0)
  const [moveTasks, setMoveTasks] = useState<CalendarTask[]>([])
  const visibleMoveTasks = privateLocked ? moveTasks.filter(task => !task.is_private) : moveTasks
  const [moveCursor, setMoveCursor] = useState<string | null>(null)
  const [moveLoading, setMoveLoading] = useState(false)
  const [moveError, setMoveError] = useState<string | null>(null)
  const [annotationError, setAnnotationError] = useState<string | null>(null)
  const [eventError, setEventError] = useState<string | null>(null)
  const [deleteEventConfirm, setDeleteEventConfirm] = useState<CalendarEvent | null>(null)
  useEffect(() => {
    const mask = () => {
      const masked = maskedTaskIds()
      setTaskEdit(task => task && (task.is_private || masked.has(task.id)) ? null : task)
      setMoveTasks(tasks => tasks.filter(task => !task.is_private))
      setReminder(current => current?.isPrivate ? null : current)
      setAnnotationForm(form => form?.mode === 'edit' && form.annotation.is_private ? null : form)
    }
    window.addEventListener('microsched:visibility', mask)
    return () => window.removeEventListener('microsched:visibility', mask)
  }, [])

  useEffect(() => {
    if (annotationForm || !annotationOpener.current) return
    const opener = annotationOpener.current
    annotationOpener.current = null
    if (open) (opener.isConnected ? opener : dialogContent.current)?.focus({ preventScroll: true })
  }, [annotationForm, open])

  function restoreRowFocus(opener: HTMLElement | null) {
    if (!dialogContent.current?.isConnected) return
    const focus = opener?.isConnected ? opener : dialogContent.current
    focus.focus({ preventScroll: true })
  }

  function openAnnotation(form: NonNullable<AnnotationFormState>, opener: HTMLElement) {
    annotationOpener.current = opener
    setAnnotationError(null)
    setAnnotationForm(form)
  }

  function openEvent(form: NonNullable<EventFormState>, opener: HTMLElement) {
    eventOpener.current = opener
    setEventError(null)
    setEventForm(form)
  }

  function openTaskEditor(task: CalendarTask, opener: HTMLElement) {
    taskOpener.current = opener
    onCancelTaskPicker?.(task.id)
    setTaskEdit(task)
  }

  function closeTaskEditor() {
    if (taskEdit) onCancelTaskPicker?.(taskEdit.id)
    setTaskEdit(null)
  }

  const refreshCalendar = () =>
    void queryClient.invalidateQueries({ queryKey: CALENDAR_FAMILY_KEY })
  const refreshAll = () => {
    void queryClient.invalidateQueries({ queryKey: ['tasks'] })
    refreshCalendar()
  }

  const manualSources = useMemo(
    () =>
      [...sourceById.values()].filter(
        (source) => source.kind === 'manual' && source.is_visible,
      ),
    [sourceById],
  )

  const createAnnotation = useMutation({
    mutationFn: (value: AnnotationFormValue) =>
      apiRequest<DayAnnotation>('/api/calendar/annotations', {
        method: 'POST',
        body: JSON.stringify(value),
      }),
    onSuccess: () => {
      setAnnotationForm(null)
      setAnnotationError(null)
      refreshCalendar()
    },
    onError: (error) => setAnnotationError(importErrorMessage(error)),
  })

  const updateAnnotation = useMutation({
    mutationFn: ({ id, value }: { id: string; value: AnnotationFormValue }) =>
      apiRequest<DayAnnotation>(`/api/calendar/annotations/${id}`, {
        method: 'PATCH',
        body: JSON.stringify(value),
      }),
    onSuccess: () => {
      setAnnotationForm(null)
      setAnnotationError(null)
      refreshCalendar()
    },
    onError: (error) => setAnnotationError(importErrorMessage(error)),
  })

  const deleteAnnotation = useMutation({
    mutationFn: (id: string) =>
      apiRequest<void>(`/api/calendar/annotations/${id}`, { method: 'DELETE' }),
    onSuccess: refreshCalendar,
    onError: (error) => setAnnotationError(importErrorMessage(error)),
  })

  const createEvent = useMutation({
    mutationFn: (value: EventFormValue) =>
      apiRequest<CalendarEvent>('/api/calendar/events', {
        method: 'POST',
        body: JSON.stringify(value),
      }),
    onSuccess: () => {
      setEventForm(null)
      setEventError(null)
      refreshCalendar()
    },
    onError: (error) => setEventError(importErrorMessage(error)),
  })

  const updateEvent = useMutation({
    mutationFn: ({ eventId, value }: { eventId: string; value: EventFormValue }) =>
      apiRequest<CalendarEvent>(`/api/calendar/events/${eventId}`, {
        method: 'PATCH',
        body: JSON.stringify(value),
      }),
    onSuccess: () => {
      setEventForm(null)
      setEventError(null)
      refreshCalendar()
    },
    onError: (error) => setEventError(importErrorMessage(error)),
  })

  const deleteTask = useMutation({
    networkMode: 'always',
    mutationFn: (taskId: string) =>
      taskRequest<void>('/api/tasks/' + taskId, { method: 'DELETE' }),
    onSuccess: (_data, taskId) => {
      refreshAll()
      const task = tasks.find((t) => t.id === taskId)
      toast(
        <span className="block min-w-0 max-w-full break-words">
          Đã xoá &quot;{task?.title ?? 'task'}&quot;
        </span>,
        {
          duration: 8000,
          action: {
            label: 'Hoàn tác',
            onClick: () => void restoreTask(taskId, refreshAll),
          },
        },
      )
    },
  })

  const deleteEvent = useMutation({
    mutationFn: (eventId: string) =>
      apiRequest<void>('/api/calendar/events/' + eventId, { method: 'DELETE' }),
    onSuccess: () => {
      deleteEventOpener.current = addEventTrigger.current
      setDeleteEventConfirm(null)
      setEventForm(null)
      refreshCalendar()
      toast.success('Đã xoá buổi')
    },
    onError: (error) => setEventError(importErrorMessage(error)),
  })

  function moveTask(task: CalendarTask) {
    closeDialog()
    void onMoveTask(task, day).catch(error => toast.error(importErrorMessage(error)))
  }

  async function openMoveDialog() {
    const now = Date.now()
    setMoveNow(now)
    setMoveTasks([])
    setMoveCursor(null)
    setMoveError(null)
    setMoveOpen(true)
    setMoveLoading(true)
    try {
      const page = await loadOpenTasks(null)
      setMoveTasks(sortOpenTasksForMove(page.items, now))
      setMoveCursor(page.next_cursor ?? null)
    } catch (error) {
      setMoveError(importErrorMessage(error))
    } finally {
      setMoveLoading(false)
    }
  }

  async function loadMoreMoveTasks() {
    if (!moveCursor || moveLoading) return
    setMoveLoading(true)
    setMoveError(null)
    try {
      const page = await loadOpenTasks(moveCursor)
      setMoveTasks((current) => [
        ...current,
        ...sortOpenTasksForMove(page.items, moveNow),
      ])
      setMoveCursor(page.next_cursor ?? null)
    } catch (error) {
      setMoveError(importErrorMessage(error))
    } finally {
      setMoveLoading(false)
    }
  }

  function closeDialog() {
    onOpenChange(false)
    setReminder(null)
    setDeleteEventConfirm(null)
    setAnnotationForm(null)
    setEventForm(null)
    setMoveOpen(false)
    setMoveTasks([])
    setMoveCursor(null)
    setMoveError(null)
    closeTaskEditor()
  }

  const editingIcsEvent =
    eventForm?.mode === 'edit' &&
    sourceById.get(eventForm.event.source_id)?.kind === 'ics'

  return (
    <>
      <Dialog open={open} onOpenChange={(next) => (next ? undefined : closeDialog())}>
        <DialogContent
          ref={dialogContent}
          data-testid="calendar-day-dialog"
          className="max-h-[90dvh] grid-cols-[minmax(0,1fr)] gap-3 overflow-y-auto overscroll-contain sm:max-w-xl"
          onCloseAutoFocus={event => {
            if (document.querySelector('[data-testid="calendar-move-dialog"]')) {
              event.preventDefault()
              return
            }
            event.preventDefault()
            onRestoreFocus()
          }}
        >
          <DialogHeader className="pr-10">
            <DialogTitle className="text-xl font-bold">{formatFullVietnameseDate(day)}</DialogTitle>
            <DialogDescription className="sr-only">Chi tiết buổi, việc và dấu ngày.</DialogDescription>
          </DialogHeader>

          {annotationForm ? (
            <div className="space-y-3">
              <AnnotationForm
                initial={
                  annotationForm.mode === 'edit' ? annotationForm.annotation : undefined
                }
                defaultStartsOn={annotationForm.mode === 'create' ? day : undefined}
                privateLocked={privateLocked}
                pending={createAnnotation.isPending || updateAnnotation.isPending}
                onSubmit={(value) => {
                  if (annotationForm.mode === 'edit') {
                    updateAnnotation.mutate({
                      id: annotationForm.annotation.id,
                      value,
                    })
                  } else {
                    createAnnotation.mutate(value)
                  }
                }}
                onCancel={() => setAnnotationForm(null)}
              />
              {annotationError ? (
                <p className="text-sm text-bad" role="alert">
                  {annotationError}
                </p>
              ) : null}
            </div>
          ) : null}
          <div hidden={annotationForm !== null} className="min-w-0 space-y-3">
            <DayGroup
              id="day-annotations-heading"
              icon={Tag}
              title="Dấu ngày"
              action={
                <Button
                  data-testid="calendar-day-add-annotation"
                  className="min-h-11 px-2 text-primary"
                  variant="ghost"
                  onClick={event => openAnnotation({ mode: 'create' }, event.currentTarget)}
                >
                  <Plus aria-hidden="true" />
                  Đánh dấu
                </Button>
              }
            >
              {annotations.length === 0 ? (
                <p className="px-2 text-sm text-muted-foreground">Chưa có dấu ngày nào.</p>
              ) : (
                <ul className="space-y-1">
                  {annotations.map(annotation => {
                    const actions: CalendarAction[] = [
                      { label: 'Sửa dấu ngày', icon: Edit3,
                        select: opener => openAnnotation({ mode: 'edit', annotation }, opener) },
                      { label: 'Nhắc tôi', icon: Bell, testId: 'source-reminder', select: opener => {
                        reminderOpener.current = opener
                        setReminder({ id: annotation.id, isPrivate: annotation.is_private })
                      } },
                      { label: 'Xoá dấu ngày', icon: Trash2, disabled: deleteAnnotation.isPending, destructive: true,
                        select: () => deleteAnnotation.mutate(annotation.id) },
                    ]
                    if (onRequestMove) actions.unshift(
                      {
                        label: 'Chuyển ngày', icon: Calendar, testId: 'calendar-annotation-move',
                        select: opener => onRequestMove({ kind: 'annotation', item: annotation, grabbedDay: day }, opener),
                      },
                      {
                        label: 'Chỉnh khoảng ngày', icon: CalendarRange, testId: 'calendar-annotation-range',
                        select: opener => onRequestMove({ kind: 'annotation', item: annotation, grabbedDay: day, intent: 'range' }, opener),
                      },
                    )
                    return (
                      <li
                        key={annotation.id}
                        data-testid="calendar-annotation-detail"
                        data-annotation-id={annotation.id}
                        data-private={annotation.is_private}
                        className={cn('flex items-start gap-2 rounded-lg p-2', annotation.is_private && PRIVATE_SURFACE_CLASS)}
                        style={sourceTone(annotation.color)}
                      >
                        <Tag aria-hidden="true" className="m-2 size-5 shrink-0" />
                        <div className="min-w-0 flex-1 py-1 [overflow-wrap:anywhere]">
                          <p className="text-sm font-bold">{annotation.label}</p>
                          <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                            <span>{dayInterval(annotation.starts_on, annotation.ends_on)}</span>
                            {annotation.is_private ? <PrivateMarker /> : null}
                          </div>
                          {annotation.note_md ? (
                            <p className="mt-1 whitespace-pre-wrap text-sm">{annotation.note_md}</p>
                          ) : null}
                          <MoveFeedback status={moveStatus('annotation', annotation.id)}
                            onCheck={() => onCheckMove('annotation', annotation.id)} />
                        </div>
                        <CalendarActionMenu name={`Thao tác cho ${annotation.label}`} actions={actions} />
                      </li>
                    )
                  })}
                </ul>
              )}
              {deleteAnnotation.isError ? (
                <p className="text-sm text-bad" role="alert">{importErrorMessage(deleteAnnotation.error)}</p>
              ) : null}
            </DayGroup>

            <DayGroup
              id="day-events-heading"
              icon={Calendar}
              title="Buổi"
              action={
                <Button
                  ref={addEventTrigger}
                  data-testid="calendar-day-add-event"
                  className="min-h-11 px-2 text-primary"
                  variant="ghost"
                  onClick={event => openEvent({ mode: 'create' }, event.currentTarget)}
                >
                  <Plus aria-hidden="true" />
                  Thêm buổi
                </Button>
              }
            >
              {events.length === 0 ? (
                <p className="px-2 text-sm text-muted-foreground">Không có buổi nào.</p>
              ) : (
                <ul className="space-y-1">
                  {events.map(event => {
                    const source = sourceById.get(event.source_id)
                    const { first, last } = eventDayRange(event)
                    return (
                      <li key={event.id} className="flex items-start gap-2 rounded-lg p-2"
                        style={sourceTone(source?.color ?? null)}>
                        <Calendar aria-hidden="true" className="m-2 size-5 shrink-0" />
                        <Button
                          data-testid="calendar-day-event"
                          data-event-id={event.id}
                          type="button"
                          variant="ghost"
                          className="h-auto min-w-0 flex-1 flex-col items-start gap-0 whitespace-normal p-1 text-left [overflow-wrap:anywhere] hover:bg-transparent hover:underline"
                          onClick={click => openEvent({ mode: 'edit', event }, click.currentTarget)}
                        >
                          <span className="max-w-full text-sm font-bold">{event.title}</span>
                          <span className="max-w-full text-xs font-normal">
                            {formatVietnamTime(event)} · {source?.name ?? 'Nguồn không còn'}
                            {first !== last ? ` · ${dayInterval(first, last)}` : ''}
                            {event.location ? ` · ${event.location}` : ''}
                          </span>
                        </Button>
                        <CalendarActionMenu name={`Thao tác cho ${event.title}`} actions={[
                          { label: 'Sửa buổi', icon: Edit3, select: opener => openEvent({ mode: 'edit', event }, opener) },
                          { label: 'Xoá buổi', icon: Trash2, destructive: true, disabled: deleteEvent.isPending, select: opener => {
                            deleteEventOpener.current = opener
                            deleteEvent.reset()
                            setDeleteEventConfirm(event)
                          } },
                        ]} />
                      </li>
                    )
                  })}
                </ul>
              )}
            </DayGroup>

            <DayGroup
              id="day-tasks-heading"
              icon={ListTodo}
              title="Task trong ngày"
              action={
                <Button
                  data-testid="calendar-day-move-task"
                  className="min-h-11 px-2 text-primary"
                  variant="ghost"
                  onClick={event => {
                    moveOpener.current = event.currentTarget
                    void openMoveDialog()
                  }}
                >
                  Dời việc vào đây
                </Button>
              }
            >
              {tasks.length === 0 ? (
                <p className="px-2 text-sm text-muted-foreground">Không có task trong ngày này.</p>
              ) : (
                <ul className="divide-y divide-border/60">
                  {tasks.map(task => (
                    <DayTaskRow
                      key={task.id}
                      task={task}
                      onEdit={opener => openTaskEditor(task, opener)}
                      move={onRequestMove ? {
                        label: 'Chuyển ngày', icon: Calendar, testId: 'calendar-task-move',
                        select: opener => onRequestMove({ kind: 'task', item: task, grabbedDay: day }, opener),
                      } : undefined}
                      onDelete={() => deleteTask.mutate(task.id)}
                      isDeleting={deleteTask.isPending}
                      status={moveStatus('task', task.id)}
                      onCheck={() => onCheckMove('task', task.id)}
                    />
                  ))}
                </ul>
              )}
            </DayGroup>

            <DayOverdueTasksSection
              key={`${day}:${privateLocked}`}
              day={day}
              open={open}
              privateLocked={privateLocked}
              onEditTask={openTaskEditor}
              onMoveTask={moveTask}
              onDeleteTask={taskId => deleteTask.mutate(taskId)}
              moveStatus={moveStatus}
              onCheckMove={onCheckMove}
              isDeleting={deleteTask.isPending}
            />
          </div>
        </DialogContent>
      </Dialog>

      <Dialog open={moveOpen} onOpenChange={setMoveOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
          onCloseAutoFocus={event => {
            event.preventDefault()
            restoreRowFocus(moveOpener.current)
          }}>
          <DialogHeader>
            <DialogTitle>Dời việc sang ngày này</DialogTitle>
            <DialogDescription>
              Ngày sẽ đổi sang {formatShortVietnamDate(day)}; task có giờ giữ nguyên giờ.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {moveLoading && visibleMoveTasks.length === 0 ? (
              <p className="text-sm text-muted-foreground">Đang tải việc…</p>
            ) : visibleMoveTasks.length === 0 ? (
              <p className="text-sm text-muted-foreground">Không có việc đang mở.</p>
            ) : (
              visibleMoveTasks.map((task) => (
                <Button
                  key={task.id}
                  data-testid="calendar-move-task"
                  data-task-id={task.id}
                  variant="outline"
                  className="h-auto w-full justify-start gap-3 p-3 text-left"
                  onClick={() => moveTask(task)}
                >
                  <span className="min-w-0 flex-1 truncate text-sm font-semibold">
                    {task.title}
                    {moveStatus('task', task.id) ? (
                      <span className="block text-xs">{moveStatus('task', task.id)?.message}</span>
                    ) : null}
                  </span>
                  {scheduleDay(task) ? (
                    <span
                      className={cn(
                        'shrink-0 text-xs',
                        isTaskOverdue(task, moveNow)
                          ? 'font-bold text-bad'
                          : 'text-muted-foreground',
                      )}
                    >
                      {formatShortVietnamDate(scheduleDay(task) as string)}
                    </span>
                  ) : null}
                </Button>
              ))
            )}
            {moveCursor ? (
              <Button
                data-testid="calendar-move-load-more"
                size="lg"
                variant="outline"
                disabled={moveLoading}
                onClick={() => void loadMoreMoveTasks()}
              >
                {moveLoading ? 'Đang tải…' : 'Xem thêm việc'}
              </Button>
            ) : null}
            {moveError ? (
              <div className="flex flex-wrap items-center gap-2">
                <p className="text-sm text-bad" role="alert">{moveError}</p>
                <Button size="lg" variant="outline" disabled={moveLoading} onClick={() => void (moveCursor ? loadMoreMoveTasks() : openMoveDialog())}>Thử lại</Button>
              </div>
            ) : null}
          </div>
        </DialogContent>
      </Dialog>

      {currentTaskEdit ? (
        <CalendarTaskEditor
          key={currentTaskEdit.id}
          task={currentTaskEdit}
          anchorDay={day}
          pickerReceipt={pickerReceipt}
          onRequestMove={onRequestMove && ((target, opener) => onRequestMove(target, opener, true))}
          onClose={closeTaskEditor}
          onRestoreFocus={() => restoreRowFocus(taskOpener.current)}
          onSaved={refreshAll}
        />
      ) : null}

      {eventForm ? (
        <EventForm
          open
          onOpenChange={(next) => !next && setEventForm(null)}
          onCloseAutoFocus={event => {
            event.preventDefault()
            restoreRowFocus(eventOpener.current)
          }}
          initialEvent={eventForm.mode === 'edit' ? eventForm.event : undefined}
          defaultDate={eventForm.mode === 'create' ? day : undefined}
          allowedSourceIds={manualSources.map((source) => source.id)}
          manualSources={manualSources}
          pending={createEvent.isPending || updateEvent.isPending}
          icsWarning={Boolean(editingIcsEvent)}
          error={eventError}
          onSubmit={(value) => {
            if (eventForm.mode === 'edit') {
              updateEvent.mutate({ eventId: eventForm.event.id, value })
            } else {
              createEvent.mutate(value)
            }
          }}
        />
      ) : null}

      <Dialog open={deleteEventConfirm !== null} onOpenChange={(open) => !open && setDeleteEventConfirm(null)}>
        <DialogContent className="sm:max-w-lg" onCloseAutoFocus={event => {
          event.preventDefault()
          restoreRowFocus(deleteEventOpener.current)
        }}>
          <DialogHeader>
            <DialogTitle>Xoá buổi?</DialogTitle>
            <DialogDescription>
              {deleteEventConfirm ? `Xoá buổi “${deleteEventConfirm.title}”? Không thể hoàn tác.` : ''}
            </DialogDescription>
          </DialogHeader>
          {deleteEvent.isError ? <p role="alert" className="text-sm text-bad">{importErrorMessage(deleteEvent.error)}</p> : null}
          <div className="flex flex-wrap gap-2">
            <Button
              size="lg"
              variant="destructive"
              disabled={deleteEvent.isPending}
              onClick={() => {
                if (deleteEventConfirm) deleteEvent.mutate(deleteEventConfirm.id)
              }}
            >
              {deleteEvent.isPending ? 'Đang xoá…' : 'Xoá buổi'}
            </Button>
            <Button size="lg" variant="outline" onClick={() => setDeleteEventConfirm(null)}>
              Huỷ
            </Button>
          </div>
        </DialogContent>
      </Dialog>
      {reminder ? (
        <ReminderEditor
          kind="annotation"
          sourceId={reminder.id}
          onClose={() => setReminder(null)}
          onCloseAutoFocus={event => {
            event.preventDefault()
            restoreRowFocus(reminderOpener.current)
          }}
        />
      ) : null}
    </>
  )
}
