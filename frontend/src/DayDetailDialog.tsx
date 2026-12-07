import { taskRequest } from '@/outbox/adapters'
import { maskedTaskIds } from '@/outbox/core'
import { useTaskProjection } from '@/outbox/view'
import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Calendar, Edit3, Plus, Trash2 } from 'lucide-react'
import { toast } from 'sonner'

import { apiRequest } from '@/api'
import {
  formatVietnamTime,
  importErrorMessage,
  sourceColorToken,
  sourceTone,
  type CalendarEvent,
  type CalendarSource,
} from '@/calendar-ui'
import {
  formatFullVietnameseDate,
  formatShortVietnamDate,
  isTaskOverdue,
  sortOpenTasksForMove,
  type CalendarTask,
  type DayAnnotation,
} from '@/calendar-scroll'
import { AnnotationForm, type AnnotationFormValue } from '@/AnnotationForm'
import { ReminderButton } from '@/ReminderEditor'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EventForm } from '@/EventForm'
import { TaskForm, type TaskPickerReceipt } from '@/TaskForm'
import { TaskOutcomeBadge, TaskStatusActions, TaskStatusToggle } from '@/TaskStatusActions'
import { CalendarTaskDateControls } from '@/CalendarTaskBand'
import { cn } from '@/lib/utils'
import { restoreTask } from '@/task-undo'
import {
  isTaskOutcome,
  scheduleDay,
  type TaskWritePayload,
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
        <Button type="button" variant="outline" size="sm" onClick={onCheck}>Kiểm tra lần lưu</Button>
      ) : null}
    </div>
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
  onEditTask: (task: CalendarTask) => void
  onMoveTask: (task: CalendarTask) => void
  onDeleteTask: (taskId: string) => void
  moveStatus: (kind: CalendarMoveKind, id: string) => CalendarMoveStatus | undefined
  onCheckMove: (kind: CalendarMoveKind, id: string) => void
  isDeleting: boolean
}) {
  const [extraOverdue, setExtraOverdue] = useState<CalendarTask[]>([])
  const [extraCursor, setExtraCursor] = useState<string | null>(null)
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
    const due = task.due_on ?? task.due_at?.slice(0,10)
    return due !== null && due !== undefined && due < day
  })

  const overdueNextCursor = extraCursor ?? overdueQuery.data?.next_cursor ?? null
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
    <section aria-labelledby="day-overdue-tasks-heading" className="space-y-2">
                <h4
                  id="day-overdue-tasks-heading"
                  className="text-sm font-bold uppercase tracking-wider text-muted-foreground"
                >
                  Việc quá hạn trước ngày này ({isOverdueLoading && allOverdueTasks.length === 0 ? '…' : allOverdueTasks.length})
                </h4>
                {isOverdueLoading && allOverdueTasks.length === 0 ? (
                  <p data-testid="calendar-day-overdue-loading" className="text-sm text-muted-foreground">
                    Đang tải việc quá hạn…
                  </p>
                ) : overdueErrorText ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <p data-testid="calendar-day-overdue-error" className="text-sm text-bad" role="alert">
                      {overdueErrorText}
                    </p>
                    <Button size="sm" variant="outline" onClick={() => void overdueQuery.refetch()}>
                      Thử lại
                    </Button>
                  </div>
                ) : allOverdueTasks.length === 0 ? (
                  <p data-testid="calendar-day-overdue-empty" className="text-sm text-muted-foreground">
                    Không có việc quá hạn trước ngày này.
                  </p>
                ) : (
                  allOverdueTasks.map((task) => (
                    <div
                      data-testid="calendar-day-overdue-task"
                      data-task-id={task.id}
                      data-private={task.is_private}
                      key={task.id}
                      className={cn(
                        'flex items-center gap-2 rounded-lg border border-bad/30 bg-bad/5 p-2 text-left transition-colors hover:bg-bad/10',
                        task.is_private && PRIVATE_SURFACE_CLASS,
                        task.status === 'completed' && 'opacity-70',
                      )}
                    >
                      <TaskStatusToggle task={task} testId="calendar-day-overdue-task-toggle" className="ml-1 size-6 rounded-sm" />
                      <div className="min-w-0 flex-1">
                        <Button
                          variant="ghost"
                          data-testid="calendar-day-overdue-task-edit-trigger"
                          className={cn(
                            'h-auto min-w-0 max-w-full flex-col items-start justify-start whitespace-normal [overflow-wrap:anywhere] p-1 text-left text-sm font-semibold hover:bg-transparent hover:underline',
                            task.status === 'completed' && 'line-through',
                          )}
                          onClick={() => onEditTask(task)}
                        >
                          <span className="min-w-0 max-w-full [overflow-wrap:anywhere]">{task.title}</span>
                          {scheduleDay(task) ? (
                            <span className="text-xs font-bold text-bad">
                              Hạn: {formatShortVietnamDate(scheduleDay(task) as string)}
                            </span>
                          ) : null}
                          {task.is_private ? <PrivateMarker /> : null}
                        </Button>
                        <MoveFeedback status={moveStatus('task', task.id)} onCheck={() => onCheckMove('task', task.id)} />
                      </div>
                      <Button
                        size="icon-sm"
                        variant="ghost"
                        data-testid="calendar-day-overdue-task-reschedule"
                        className="text-muted-foreground hover:text-foreground"
                        aria-label={`Dời ${task.title} sang ngày này`}
                        title="Dời sang ngày này"
                        onClick={() => onMoveTask(task)}
                      >
                        <Calendar className="size-4" />
                      </Button>
                      <Button
                        data-testid="calendar-day-overdue-task-delete"
                        size="icon-sm"
                        variant="ghost"
                        className="text-bad hover:text-bad"
                        aria-label={`Xoá ${task.title}`}
                        disabled={isDeleting}
                        onClick={() => onDeleteTask(task.id)}
                      >
                        <Trash2 />
                      </Button>
                    </div>
                  ))
                )}
                {overdueNextCursor ? (
                  <Button
                    data-testid="calendar-day-overdue-load-more"
                    size="sm"
                    variant="outline"
                    disabled={isOverdueLoading}
                    onClick={() => void loadMoreOverdue()}
                  >
                    {isOverdueLoading ? 'Đang tải…' : 'Xem thêm việc quá hạn'}
                  </Button>
                ) : null}
              </section>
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
  const [taskEdit, setTaskEdit] = useState<CalendarTask | null>(null)
  const savedTask = tasks.find(task => task.id === taskEdit?.id) ?? taskEdit
  const currentTaskEdit = useTaskProjection(savedTask ? [savedTask] : []).find(task => task.id === taskEdit?.id)
  const [moveOpen, setMoveOpen] = useState(false)
  const [moveNow, setMoveNow] = useState(0)
  const [moveTasks, setMoveTasks] = useState<CalendarTask[]>([])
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
      setAnnotationForm(form => form?.mode === 'edit' && form.annotation.is_private ? null : form)
    }
    window.addEventListener('microsched:visibility', mask)
    return () => window.removeEventListener('microsched:visibility', mask)
  }, [])

  function openTaskEditor(task: CalendarTask) {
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

  const editTask = useMutation({
    networkMode: 'always',
    mutationFn: ({ taskId, payload }: { taskId: string; payload: Partial<TaskWritePayload> }) =>
      taskRequest<CalendarTask>(`/api/tasks/${taskId}`, {
        method: 'PATCH',
        awaitTaskVersionAck: true,
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      closeTaskEditor()
      refreshAll()
    },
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
          data-testid="calendar-day-dialog"
          className="max-h-[85vh] grid-cols-[minmax(0,1fr)] overflow-y-auto sm:max-w-lg"
          onCloseAutoFocus={event => {
            if (document.querySelector('[data-testid="calendar-move-dialog"]')) {
              event.preventDefault()
              return
            }
            event.preventDefault()
            onRestoreFocus()
          }}
        >
          <DialogHeader>
            <DialogTitle>{formatFullVietnameseDate(day)}</DialogTitle>
            <DialogDescription>Chi tiết buổi, việc và dấu ngày.</DialogDescription>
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
          ) : (
            <div className="min-w-0 max-w-full space-y-5">
              <section aria-labelledby="day-annotations-heading" className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h4
                    id="day-annotations-heading"
                    className="text-sm font-bold uppercase tracking-wider text-muted-foreground"
                  >
                    Dấu ngày
                  </h4>
                  <Button
                    data-testid="calendar-day-add-annotation"
                    size="sm"
                    variant="outline"
                    onClick={() => setAnnotationForm({ mode: 'create' })}
                  >
                    <Plus data-icon="inline-start" />
                    Đánh dấu ngày này
                  </Button>
                </div>
                {annotations.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Chưa có dấu ngày nào.</p>
                ) : (
                  annotations.map((annotation) => (
                    <div
                      key={annotation.id}
                      data-testid="calendar-annotation-detail"
                      data-annotation-id={annotation.id}
                      data-private={annotation.is_private}
                      className={cn('flex items-start gap-3 rounded-lg border p-3', annotation.is_private && PRIVATE_SURFACE_CLASS)}
                    >
                      <span
                        aria-hidden="true"
                        className="mt-1 size-3 shrink-0 rounded-full"
                        style={{ backgroundColor: sourceColorToken(annotation.color) }}
                      />
                      <div className="min-w-0 flex-1">
                        <p className="break-words text-sm font-bold">{annotation.label}</p>
                        {annotation.is_private ? <PrivateMarker /> : null}
                        <p className="text-xs text-muted-foreground">
                          {annotation.starts_on === annotation.ends_on
                            ? formatShortVietnamDate(annotation.starts_on)
                            : `${formatShortVietnamDate(annotation.starts_on)} – ${formatShortVietnamDate(annotation.ends_on)}`}
                        </p>
                        {annotation.note_md ? (
                          <p className="mt-1 break-words whitespace-pre-wrap text-sm text-muted-foreground">
                            {annotation.note_md}
                          </p>
                        ) : null}
                        <MoveFeedback status={moveStatus('annotation', annotation.id)} onCheck={() => onCheckMove('annotation', annotation.id)} />
                        {onRequestMove ? <Button type="button" variant="outline" className="mt-2 min-h-11"
                          data-testid="calendar-annotation-move" aria-label={`Chuyển ngày dấu ${annotation.label}`}
                          onClick={event => onRequestMove({ kind: 'annotation', item: annotation, grabbedDay: day }, event.currentTarget)}>
                          <Calendar aria-hidden="true" />Chuyển ngày
                        </Button> : null}
                        {onRequestMove ? <Button type="button" variant="outline" className="mt-2 ms-2 min-h-11"
                          data-testid="calendar-annotation-range" aria-label={`Chỉnh khoảng ngày · ${annotation.label}`}
                          onClick={event => onRequestMove({ kind: 'annotation', item: annotation, grabbedDay: day, intent: 'range' }, event.currentTarget)}>
                          Chỉnh khoảng ngày
                        </Button> : null}
                      </div>
                      <div className="flex shrink-0 gap-1">
                        <ReminderButton kind="annotation" sourceId={annotation.id} compact />
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          aria-label={`Sửa dấu ${annotation.label}`}
                          onClick={() => setAnnotationForm({ mode: 'edit', annotation })}
                        >
                          <Edit3 />
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="text-bad hover:text-bad"
                          aria-label={`Xoá dấu ${annotation.label}`}
                          disabled={deleteAnnotation.isPending}
                          onClick={() => deleteAnnotation.mutate(annotation.id)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    </div>
                  ))
                )}
                {deleteAnnotation.isError ? (
                  <p className="text-sm text-bad" role="alert">
                    {importErrorMessage(deleteAnnotation.error)}
                  </p>
                ) : null}
              </section>

              <section aria-labelledby="day-events-heading" className="space-y-2">
                <h4
                  id="day-events-heading"
                  className="text-sm font-bold uppercase tracking-wider text-muted-foreground"
                >
                  Buổi
                </h4>
                {events.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Không có buổi nào.</p>
                ) : (
                 events.map((event) => {
                   const source = sourceById.get(event.source_id)
                   return (
                      <div
                        key={event.id}
                        className="flex items-center gap-2 rounded-lg border border-s-2 p-1 pr-2"
                        style={{ ...sourceTone(source?.color ?? null), borderInlineStartColor: sourceColorToken(source?.color ?? null) }}
                      >
                        <Button
                          data-testid="calendar-day-event"
                          data-event-id={event.id}
                          variant="ghost"
                          className="h-auto min-w-0 flex-1 justify-start gap-3 rounded-md p-2 text-left hover:bg-muted/50"
                          onClick={() => setEventForm({ mode: 'edit', event })}
                        >
                          <span
                            aria-hidden="true"
                            className="size-3 shrink-0 rounded-full"
                            style={{
                              backgroundColor: sourceColorToken(source?.color ?? null),
                            }}
                          />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate text-sm font-bold">
                              {event.title}
                            </span>
                            <span className="block truncate text-xs">
                              {formatVietnamTime(event)} · {source?.name ?? 'Nguồn không còn'}
                              {event.location ? ` · ${event.location}` : ''}
                            </span>
                          </span>
                        </Button>
                        <Button
                          size="icon-sm"
                          variant="ghost"
                          className="text-bad hover:text-bad"
                          aria-label={`Xoá ${event.title}`}
                          onClick={() => setDeleteEventConfirm(event)}
                        >
                          <Trash2 />
                        </Button>
                      </div>
                    )
                  })
                )}
              </section>

              <section aria-labelledby="day-tasks-heading" className="space-y-2">
                <h4
                  id="day-tasks-heading"
                  className="text-sm font-bold uppercase tracking-wider text-muted-foreground"
                >
                  Task trong ngày
                </h4>
                {tasks.length === 0 ? (
                  <p className="text-sm text-muted-foreground">Không có task trong ngày này.</p>
                ) : (
                 tasks.map((task) => (
                   <div
                     data-testid="calendar-day-task"
                     data-task-id={task.id}
                     data-private={task.is_private}
                     key={task.id}
                     className={cn(
                        'flex items-center gap-2 rounded-lg border p-2 text-left transition-colors hover:bg-muted/50',
                       task.is_private && PRIVATE_SURFACE_CLASS,
                       task.status === 'completed' && 'opacity-70',
                     )}
                   >
                     <TaskStatusToggle task={task} testId="calendar-day-task-toggle" className="ml-1 size-6 rounded-sm" />
                      <div className="min-w-0 flex-1">
                        <Button
                          variant="ghost"
                          data-testid="calendar-day-task-edit-trigger"
                          className={cn(
                            'h-auto min-w-0 max-w-full flex-col items-start justify-start whitespace-normal [overflow-wrap:anywhere] p-1 text-left text-sm font-semibold hover:bg-transparent hover:underline',
                            task.status === 'completed' && 'line-through',
                          )}
                          onClick={() => openTaskEditor(task)}
                        >
                          {task.title}
                          {task.is_private ? <PrivateMarker /> : null}
                        </Button>
                        <TaskOutcomeBadge status={task.status} />
                        <MoveFeedback status={moveStatus('task', task.id)} onCheck={() => onCheckMove('task', task.id)} />
                      </div>
                      {onRequestMove ? <Button
                        type="button"
                        variant="ghost"
                        size="icon"
                        className="min-h-11 min-w-11 shrink-0 text-muted-foreground hover:text-foreground"
                        data-testid="calendar-task-move"
                        aria-label={`Chuyển ngày ${task.title}`}
                        title="Chuyển ngày"
                        onClick={event => onRequestMove({ kind: 'task', item: task, grabbedDay: day }, event.currentTarget)}
                      >
                        <Calendar aria-hidden="true" className="size-4" />
                      </Button> : null}
                      {!isTaskOutcome(task.status) && <Button
                        data-testid="calendar-day-task-delete"
                        size="icon-sm"
                        variant="ghost"
                        className="text-bad hover:text-bad"
                        aria-label={`Xoá ${task.title}`}
                        disabled={deleteTask.isPending}
                        onClick={() => deleteTask.mutate(task.id)}
                      >
                        <Trash2 />
                      </Button>}
                    </div>
                  ))
                )}
              </section>

              <DayOverdueTasksSection
                key={day}
                day={day}
                open={open}
                privateLocked={privateLocked}
                onEditTask={openTaskEditor}
                onMoveTask={(task) => moveTask(task)}
                onDeleteTask={(taskId) => deleteTask.mutate(taskId)}
                moveStatus={moveStatus}
                onCheckMove={onCheckMove}
                isDeleting={deleteTask.isPending}
              />

              <div className="flex flex-wrap gap-2 border-t pt-4">
                <Button
                  data-testid="calendar-day-add-event"
                  size="lg"
                  onClick={() => setEventForm({ mode: 'create' })}
                >
                  <Plus data-icon="inline-start" />
                  Thêm buổi vào ngày này
                </Button>
                <Button
                  data-testid="calendar-day-move-task"
                  size="lg"
                  variant="outline"
                  onClick={openMoveDialog}
                >
                  Dời một việc sang ngày này
                </Button>
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>

      <Dialog open={moveOpen} onOpenChange={setMoveOpen}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg"
          onCloseAutoFocus={event => {
            event.preventDefault()
            if (open) document.querySelector<HTMLButtonElement>('[data-testid="calendar-day-move-task"]')?.focus({ preventScroll: true })
          }}>
          <DialogHeader>
            <DialogTitle>Dời việc sang ngày này</DialogTitle>
            <DialogDescription>
              Ngày sẽ đổi sang {formatShortVietnamDate(day)}; task có giờ giữ nguyên giờ.
            </DialogDescription>
          </DialogHeader>
          <div className="space-y-2">
            {moveLoading && moveTasks.length === 0 ? (
              <p className="text-sm text-muted-foreground">Đang tải việc…</p>
            ) : moveTasks.length === 0 ? (
              <p className="text-sm text-muted-foreground">Không có việc đang mở.</p>
            ) : (
              moveTasks.map((task) => (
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

      <Dialog open={taskEdit !== null} onOpenChange={(next) => !next && closeTaskEditor()}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Sửa · {taskEdit?.title}</DialogTitle>
            <DialogDescription>Cập nhật nội dung, ưu tiên, hạn hoặc chế độ riêng tư.</DialogDescription>
          </DialogHeader>
          {currentTaskEdit ? <>
            <TaskStatusActions task={currentTaskEdit} />
            {onRequestMove ? <CalendarTaskDateControls task={currentTaskEdit} anchorDay={day}
              onRequestMove={(target, opener) => onRequestMove(target, opener, true)} /> : null}
            <TaskForm
              key={currentTaskEdit.id}
              initial={currentTaskEdit}
              pickerReceipt={pickerReceipt}
              submitError={editTask.error}
              submitLabel="Lưu thay đổi"
              pending={editTask.isPending}
              onSubmit={(patch) =>
                editTask.mutate({ taskId: currentTaskEdit.id, payload: patch })
              }
              onCancel={closeTaskEditor}
            />
          </> : null}
        </DialogContent>
      </Dialog>

      {eventForm ? (
        <EventForm
          open
          onOpenChange={(next) => !next && setEventForm(null)}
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
        <DialogContent className="sm:max-w-lg">
          <DialogHeader>
            <DialogTitle>Xoá buổi?</DialogTitle>
            <DialogDescription>
              {deleteEventConfirm ? `Xoá buổi “${deleteEventConfirm.title}”? Không thể hoàn tác.` : ''}
            </DialogDescription>
          </DialogHeader>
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
    </>
  )
}
