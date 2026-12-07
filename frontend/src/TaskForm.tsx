import { useTaskProjection } from '@/outbox/view'
import { taskRequest as apiRequest } from '@/outbox/adapters'
import { discardRejected, getSnapshot, known, maskedTaskIds, RejectedTaskEdit, unlocked } from '@/outbox/core'
import { type FormEvent, type ReactNode, useEffect, useId, useRef, useState } from 'react'
import { ReminderButton } from '@/ReminderEditor'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Edit3, Plus, Trash2 } from 'lucide-react'

import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
} from '@/components/ui/select'
import { Textarea } from '@/components/ui/textarea'
import { TaskTitleInput } from '@/TaskTitleInput'
import { TaskTitleCombobox } from '@/TaskTitleCombobox'
import { TaskChecklistList } from '@/TaskPreview'
import {
  canSubmitTask,
  isTaskOutcome,
  sameTaskSchedule,
  type TaskDuePrecision,
  type TaskFormState,
  type TaskWritePayload,
  type TaskPriority,
  type TaskStatus,
  taskInvalidationKey,
  taskPayload,
  taskReadPath,
  transitionTaskDuePrecision,
} from '@/task-ui'
import { todayInVietnam, toVietnamDateTimeInput } from '@/calendar-ui'
import { errorMessage } from '@/task-undo'
import { cn } from '@/lib/utils'

export type TaskItem = {
  id: string
  content: string
  is_completed: boolean
  position: number
}

export type EditableTask = {
  id: string
  title: string
  body_md: string | null
  priority: TaskPriority | null
  due_precision: TaskDuePrecision
  due_on: string | null
  due_at: string | null
  starts_on?: string | null
  status?: TaskStatus
  version?: number
  is_private: boolean
  items?: TaskItem[]
}

export type TaskPickerReceipt = { taskId: string; fromVersion: number; version: number }

type TaskFormProps = {
  submitLabel: string
  pending: boolean
  onCancel?: () => void
} & (
  | { initial?: undefined; onSubmit: (payload: TaskWritePayload) => void }
  | {
      initial: EditableTask
      onSubmit: (patch: Partial<TaskWritePayload>) => void
      pickerReceipt?: TaskPickerReceipt | null
      submitError?: unknown
      calendar?: {
        statusActions: (disabled: boolean) => ReactNode
        dateActions?: (disabled: boolean) => ReactNode
      }
    }
)

const priorityLabels: Record<TaskPriority, string> = {
  p1: 'P1',
  p2: 'P2',
  p3: 'P3',
}

const duePrecisionLabels: Record<TaskDuePrecision, string> = {
  date: 'Ngày',
  datetime: 'Ngày + giờ',
  none: 'Chưa xếp lịch',
}

function initialDue(initial?: EditableTask): { precision: TaskDuePrecision; day: string; time: string } {
  if (!initial) return { precision: 'date', day: todayInVietnam(), time: '' }
  if (initial.due_precision === 'date') {
    return { precision: 'date', day: initial.due_on ?? '', time: '' }
  }
  if (initial.due_precision === 'datetime') {
    const local = toVietnamDateTimeInput(initial.due_at)
    const [day = '', time = ''] = local.split('T')
    return { precision: 'datetime', day, time }
  }
  return { precision: 'none', day: '', time: '' }
}

function selectedPriorityLabel(priority: TaskPriority | ''): string {
  return priority ? priorityLabels[priority] : 'Không đặt'
}

function PersistedChecklistSection({
  taskId,
  initialItems,
  disabled,
  onPendingChange,
}: {
  taskId: string
  initialItems: TaskItem[]
  disabled: boolean
  onPendingChange: (pending: boolean) => void
}) {
  const queryClient = useQueryClient()
  const [items, setItems] = useState<TaskItem[]>(initialItems)
  const [deletingItem,setDeletingItem]=useState<TaskItem|null>(null)
  const projectedParent = useTaskProjection([{id:taskId,items}])[0]
  const visibleItems = (projectedParent?.items ?? items) as TaskItem[]
  const [newContent, setNewContent] = useState('')
  const [editingItemId, setEditingItemId] = useState<string | null>(null)
  const [editingContent, setEditingContent] = useState('')

  const refreshQueries = () => {
    void queryClient.invalidateQueries({ queryKey: taskInvalidationKey })
    void queryClient.invalidateQueries({ queryKey: ['calendar'] })
  }

  const addItemMutation = useMutation({
    networkMode: 'always',
    mutationFn: (content: string) =>
      apiRequest<TaskItem>(`/api/tasks/${taskId}/items`, {
        method: 'POST',
        body: JSON.stringify({ content, position: items.length }),
      }),
    onMutate: () => onPendingChange(true),
    onSettled: () => onPendingChange(false),
    onSuccess: (createdItem) => {
      setNewContent('')
      setItems((prev) => [...prev, createdItem])
      refreshQueries()
    },
  })

  const updateContentMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ itemId, content }: { itemId: string; content: string }) =>
      apiRequest<TaskItem>(`/api/tasks/${taskId}/items/${itemId}`, {
        method: 'PATCH',
        body: JSON.stringify({ content }),
      }),
    onMutate: () => onPendingChange(true),
    onSettled: () => onPendingChange(false),
    onSuccess: (updatedItem) => {
      setItems((prev) =>
        prev.map((i) => (i.id === updatedItem.id ? updatedItem : i)),
      )
      setEditingItemId(null)
      setEditingContent('')
      refreshQueries()
    },
  })

  const toggleCompletedMutation = useMutation({
    networkMode: 'always',
    mutationFn: ({ item, isCompleted }: { item: TaskItem; isCompleted: boolean }) =>
      apiRequest<TaskItem>(`/api/tasks/${taskId}/items/${item.id}`, {
        method: 'PATCH',
        body: JSON.stringify({ is_completed: isCompleted }),
      }),
    onMutate: () => onPendingChange(true),
    onSettled: () => onPendingChange(false),
    onSuccess: (updatedItem) => {
      setItems((prev) =>
        prev.map((i) => (i.id === updatedItem.id ? updatedItem : i)),
      )
      refreshQueries()
    },
  })

  const removeItemMutation = useMutation({
    networkMode: 'always',
    mutationFn: (item: TaskItem) =>
      apiRequest<void>(`/api/tasks/${taskId}/items/${item.id}`, {
        method: 'DELETE',
      }),
    onMutate: () => onPendingChange(true),
    onSettled: () => onPendingChange(false),
    onSuccess: (_data, item) => {
      setDeletingItem(null)
      setItems((prev) => prev.filter((i) => i.id !== item.id))
      if (editingItemId === item.id) {
        setEditingItemId(null)
        setEditingContent('')
      }
      refreshQueries()
    },
  })

  const childPending =
    addItemMutation.isPending ||
    updateContentMutation.isPending ||
    toggleCompletedMutation.isPending ||
    removeItemMutation.isPending

  const childError =
    addItemMutation.error ??
    updateContentMutation.error ??
    toggleCompletedMutation.error ??
    removeItemMutation.error

  function addPersisted() {
    const trimmed = newContent.trim()
    if (!trimmed || childPending || disabled) return
    addItemMutation.mutate(trimmed)
  }

  function startEdit(item: TaskItem) {
    setEditingItemId(item.id)
    setEditingContent(item.content)
  }

  function saveEdit(item: TaskItem) {
    const trimmed = editingContent.trim()
    if (!trimmed || childPending || disabled) return
    updateContentMutation.mutate({ itemId: item.id, content: trimmed })
  }

  function cancelEdit() {
    setEditingItemId(null)
    setEditingContent('')
  }

  return (
    <div className="space-y-3 rounded-lg border border-input p-3" data-testid="task-checklist-section">
      <div className="flex items-center justify-between">
        <span className="text-sm font-semibold">Checklist (mục nhỏ)</span>
        {items.length > 0 ? (
          <span className="text-xs text-muted-foreground">
            {items.filter((i) => i.is_completed).length}/{items.length} mục
          </span>
        ) : null}
      </div>

      <div className="space-y-2">
        {visibleItems.map((item) =>
          editingItemId === item.id ? (
            <div
              key={item.id}
              data-testid="task-item"
              data-task-item-id={item.id}
              className="flex min-h-9 items-center gap-2 rounded-md bg-muted/40 px-2 py-1 text-sm"
            >
              <Input
                data-testid="task-item-edit-input"
                className="h-8 flex-1 bg-card md:text-sm"
                value={editingContent}
                disabled={disabled || childPending}
                autoFocus
                onChange={(e) => setEditingContent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    saveEdit(item)
                  } else if (e.key === 'Escape') {
                    e.preventDefault()
                    cancelEdit()
                  }
                }}
              />
              <Button
                data-testid="task-item-edit-save"
                size="xs"
                type="button"
                variant="secondary"
                disabled={!editingContent.trim() || disabled || childPending}
                onClick={() => saveEdit(item)}
              >
                {updateContentMutation.isPending ? 'Đang lưu…' : 'Lưu'}
              </Button>
              <Button
                data-testid="task-item-edit-cancel"
                size="xs"
                type="button"
                variant="outline"
                disabled={disabled || childPending}
                onClick={cancelEdit}
              >
                Huỷ
              </Button>
            </div>
          ) : (
            <div
              key={item.id}
              data-testid="task-item"
              data-task-item-id={item.id}
              className="flex min-h-9 items-center justify-between gap-2 rounded-md bg-muted/40 px-2 py-1 text-sm"
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <Checkbox
                  data-testid="task-item-checkbox"
                  aria-label={`Đánh dấu ${item.content} hoàn thành`}
                  checked={item.is_completed}
                  disabled={disabled || childPending}
                  onCheckedChange={(checked) =>
                    toggleCompletedMutation.mutate({ item, isCompleted: checked === true })
                  }
                />
                <span
                  data-testid="task-item-content"
                  className={`min-w-0 flex-1 break-words ${
                    item.is_completed ? 'text-muted-foreground line-through' : ''
                  }`}
                >
                  {item.content}
                </span>
              </div>
             <div className="flex shrink-0 items-center gap-1">
               <Button
                 data-testid="task-item-edit"
                 size="icon-sm"
                 variant="ghost"
                 type="button"
                  className="size-11 min-h-11 min-w-11 sm:size-8 sm:min-h-8 sm:min-w-8"
                  aria-label={`Sửa mục ${item.content}`}
                  disabled={disabled || childPending}
                  onClick={() => startEdit(item)}
                >
                  <Edit3 className="size-4" />
                </Button>
                <Button
                  data-testid="task-item-delete"
                  size="icon-sm"
                  variant="ghost"
                  type="button"
                  className="size-11 min-h-11 min-w-11 sm:size-8 sm:min-h-8 sm:min-w-8 text-bad hover:text-bad"
                  aria-label={`Xoá mục ${item.content}`}
                  disabled={disabled || childPending}
                  onClick={() => setDeletingItem(item)}
                >
                  <Trash2 className="size-4" />
                </Button>
              </div>
            </div>
          ),
        )}

        <div className="flex gap-2 pt-1">
          <Input
            data-testid="task-item-add-input"
            className="h-10 bg-card"
            placeholder="Thêm checklist…"
            value={newContent}
            disabled={disabled || childPending}
            onChange={(e) => setNewContent(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                addPersisted()
              }
            }}
          />
          <Button
            data-testid="task-item-add-submit"
            size="lg"
            type="button"
            variant="secondary"
            disabled={!newContent.trim() || disabled || childPending}
            onClick={addPersisted}
          >
            <Plus data-icon="inline-start" />
            {addItemMutation.isPending ? 'Đang thêm…' : 'Thêm'}
          </Button>
        </div>
        {childError ? (
          <p className="text-sm text-bad" role="alert">
            {errorMessage(childError)}
          </p>
        ) : null}
      </div>
      <Dialog open={!!deletingItem} onOpenChange={open=>{if(!open&&!removeItemMutation.isPending)setDeletingItem(null)}}><DialogContent data-testid="task-child-delete-confirm"><DialogHeader><DialogTitle>Xoá mục nhỏ?</DialogTitle><DialogDescription>Mục này sẽ bị xoá khỏi task. Bạn cần xác nhận trước khi lưu thay đổi này.</DialogDescription></DialogHeader><p className="break-words text-sm">{deletingItem?.content}</p>{removeItemMutation.isError?<p role="alert" className="text-sm text-bad">{errorMessage(removeItemMutation.error)}</p>:null}<div className="flex justify-end gap-2"><Button type="button" size="lg" variant="outline" disabled={removeItemMutation.isPending} onClick={()=>setDeletingItem(null)}>Huỷ</Button><Button type="button" data-testid="task-child-delete-commit" size="lg" variant="destructive" disabled={removeItemMutation.isPending} onClick={()=>{if(deletingItem)removeItemMutation.mutate(deletingItem)}}>{removeItemMutation.isPending?'Đang xoá…':'Xoá mục'}</Button></div></DialogContent></Dialog>
    </div>
  )
}

export function TaskForm(props: TaskFormProps) {
  const { initial, submitLabel, pending, onCancel } = props
  const taskId = initial?.id
  const calendar = props.initial ? props.calendar : undefined
  const titleId = useId()

  const [title, setTitle] = useState(initial?.title ?? '')
  const [body, setBody] = useState(initial?.body_md ?? '')
  const [priority, setPriority] = useState<TaskPriority | ''>(initial?.priority ?? '')
  const [base, setBase] = useState(initial)
  const dueInitial = initialDue(base)
  const [duePrecision, setDuePrecision] = useState<TaskDuePrecision>(dueInitial.precision)
  const [dueOn, setDueOn] = useState(dueInitial.day)
  const [dueTime, setDueTime] = useState(dueInitial.time)
  const [rangeMode, setRangeMode] = useState(Boolean(initial?.starts_on))
  const [startsOn, setStartsOn] = useState(initial?.starts_on ?? '')
  const [isPrivate, setIsPrivate] = useState(initial?.is_private ?? false)
  const [conflict, setConflict] = useState<string | null>(null)
  const [resolvedError, setResolvedError] = useState<unknown>(null)
  const submitError = props.initial && props.submitError !== resolvedError ? props.submitError : null
  const draftMessage = conflict ?? (submitError ? errorMessage(submitError) : null)
  const [refreshing, setRefreshing] = useState(false)
  const refreshingRef = useRef(false)
  const busy = pending || refreshing
  useEffect(() => {
    const mask = () => {
      if (isPrivate || base?.is_private || initial?.is_private || taskId && maskedTaskIds().has(taskId)) onCancel?.()
    }
    window.addEventListener('microsched:visibility',mask)
    return () => window.removeEventListener('microsched:visibility',mask)
  }, [base?.is_private, initial?.is_private, isPrivate, onCancel, taskId])

  // Checklist state for Create mode (draft items before parent exists)
  const [draftItems, setDraftItems] = useState<string[]>([])
  const [newDraftContent, setNewDraftContent] = useState('')
  const [editingDraftIdx, setEditingDraftIdx] = useState<number | null>(null)
  const [editingDraftContent, setEditingDraftContent] = useState('')
  const [childPending, setChildPending] = useState(false)

  function addDraftItem() {
    const trimmed = newDraftContent.trim()
    if (!trimmed) return
    setDraftItems((prev) => [...prev, trimmed])
    setNewDraftContent('')
  }

  function startEditDraftItem(index: number) {
    setEditingDraftIdx(index)
    setEditingDraftContent(draftItems[index] ?? '')
  }

  function saveEditDraftItem() {
    if (editingDraftIdx === null) return
    const trimmed = editingDraftContent.trim()
    if (!trimmed) return
    setDraftItems((prev) => prev.map((item, i) => (i === editingDraftIdx ? trimmed : item)))
    setEditingDraftIdx(null)
    setEditingDraftContent('')
  }

  function cancelEditDraftItem() {
    setEditingDraftIdx(null)
    setEditingDraftContent('')
  }

  function removeDraftItem(index: number) {
    setDraftItems((prev) => prev.filter((_, i) => i !== index))
    if (editingDraftIdx === index) {
      setEditingDraftIdx(null)
      setEditingDraftContent('')
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault()
    if (busy || refreshingRef.current || childPending || (duePrecision !== 'none' && rangeMode && !startsOn)
      || !canSubmitTask(title, busy, { duePrecision, dueOn, dueTime, startsOn: rangeMode ? startsOn : '' })) return
    const state: TaskFormState = {
      title,
      body,
      priority,
      duePrecision,
      dueOn,
      dueTime,
      startsOn: duePrecision !== 'none' && rangeMode ? startsOn : base?.starts_on ? '' : undefined,
      isPrivate,
    }
    const payload = taskPayload(state)
    // The date and time inputs display minutes. Preserve a stored exact instant
    // when only the beginning of a range or another field is edited.
    if (duePrecision === 'datetime' && base?.due_precision === 'datetime'
      && dueOn === dueInitial.day && dueTime === dueInitial.time) payload.due_at = base.due_at
    if (!props.initial) {
      const validDraftItems = draftItems.map((item) => item.trim()).filter(Boolean)
      props.onSubmit({ ...payload, items: validDraftItems })
      return
    }
    if (!base) return
    const changedSchedule = !sameTaskSchedule(payload, base)
    const changedPrivacy = payload.is_private !== base.is_private
    const patch: Partial<TaskWritePayload> = {
      ...(payload.title !== base.title && { title: payload.title }),
      ...(body !== (base.body_md ?? '') && { body_md: payload.body_md }),
      ...(payload.priority !== base.priority && { priority: payload.priority }),
      ...(changedPrivacy && { is_private: payload.is_private }),
      ...(changedSchedule && {
        starts_on: payload.starts_on ?? null,
        due_precision: payload.due_precision, due_on: payload.due_on, due_at: payload.due_at,
      }),
    }
    if (!Object.keys(patch).length) {
      onCancel?.()
      return
    }
    if (submitError instanceof RejectedTaskEdit) {
      setConflict('Tải lại Task để bỏ lượt lưu bị từ chối. Nội dung đang nhập vẫn được giữ.')
      return
    }
    const current = known('task', base.id)
    const outcome = isTaskOutcome(base.status) || isTaskOutcome(props.initial.status) || isTaskOutcome(current?.status)
    if (changedSchedule || changedPrivacy || outcome) {
      const receipt = props.pickerReceipt
      let version = base.version
      // The picker receipt belongs to this editor and to the exact version
      // from which it moved. Only the text/priority draft can use its ACK.
      if (!changedSchedule && !changedPrivacy && receipt && receipt.taskId === base.id &&
        receipt.fromVersion === version && current?.version === receipt.version &&
        current.status === base.status && current.is_private === base.is_private) version = receipt.version
      const latest = Math.max(typeof current?.version === 'number' ? current.version : 0, props.initial.version ?? 0)
      if (!version || latest > version ||
        (version === base.version && current?.version === version && current?.is_private !== base.is_private)) {
        setConflict('Task đã thay đổi hoặc chưa có phiên bản xác nhận. Bản nháp vẫn được giữ.')
        return
      }
      const state = getSnapshot()
      const aggregate = 'task:' + base.id
      if (state.reconciling.includes(aggregate) || state.rows.some(row =>
        row.principal === state.context.principal && row.aggregate === aggregate)) {
        setConflict('Task còn thay đổi đang chờ. Đợi đồng bộ rồi kiểm tra lại bản nháp.')
        return
      }
      patch.expected_version = version
    }
    setConflict(null)
    props.onSubmit(patch)
  }

  async function refreshDraftBase() {
    if (!base || pending || childPending || refreshingRef.current) return
    refreshingRef.current = true
    setRefreshing(true)
    const { principal } = getSnapshot().context
    try {
      const latest = await apiRequest<EditableTask>(taskReadPath(`/api/tasks/${base.id}`), { cache: 'no-store' })
      if (latest.id !== base.id || !latest.version || getSnapshot().context.principal !== principal ||
        latest.is_private && !unlocked()) throw Error('Task is not visible')
      const newest = known('task', base.id)
      if (typeof newest?.version === 'number' && newest.version > latest.version) throw Error('Task changed')
      if (submitError instanceof RejectedTaskEdit &&
        getSnapshot().rows.some(row => row.id === submitError.commandId && row.principal === principal)) {
        await discardRejected(submitError.commandId)
      }
      if (getSnapshot().context.principal !== principal || latest.is_private && !unlocked()) return
      setTitle(value => value === base.title ? latest.title : value)
      setBody(value => value === (base.body_md ?? '') ? latest.body_md ?? '' : value)
      setPriority(value => value === (base.priority ?? '') ? latest.priority ?? '' : value)
      const schedule = initialDue(latest)
      setDuePrecision(schedule.precision)
      setDueOn(schedule.day)
      setDueTime(schedule.time)
      setRangeMode(Boolean(latest.starts_on))
      setStartsOn(latest.starts_on ?? '')
      setIsPrivate(latest.is_private)
      setBase(latest)
      setResolvedError(submitError)
      setConflict(null)
    } catch {
      setConflict('Chưa tải được phiên bản Task hiện tại. Bạn vẫn có thể giữ hoặc sao chép nội dung đang nhập.')
    } finally {
      refreshingRef.current = false
      setRefreshing(false)
    }
  }

  function changeDuePrecision(value: string) {
    const next = value as TaskDuePrecision
    const schedule = transitionTaskDuePrecision(
      { duePrecision, dueOn, dueTime },
      next,
      todayInVietnam(),
    )
    setDuePrecision(schedule.duePrecision)
    setDueOn(schedule.dueOn)
    setDueTime(schedule.dueTime)
    if (next === 'none') setRangeMode(false)
  }

  const invalidRange = duePrecision !== 'none' && rangeMode && Boolean(startsOn && dueOn && startsOn > dueOn)
  const rangeErrorId = useId()

  const controlsDisabled = busy || childPending
  const contentField = (
    <label className="block space-y-1.5 text-sm font-semibold">
      <span>Nội dung</span>
      <Textarea
        className={cn(calendar ? 'min-h-16' : 'min-h-24', 'bg-card font-normal')}
        value={body}
        disabled={controlsDisabled}
        onChange={(event) => setBody(event.target.value)}
      />
    </label>
  )
  const priorityField = (
    <div className="space-y-1.5">
      <span className="text-sm font-semibold">Ưu tiên</span>
      <Select
        value={priority || 'none'}
        disabled={controlsDisabled}
        onValueChange={(value) =>
          setPriority(value === 'none' ? '' : (value as TaskPriority))
        }
      >
        <SelectTrigger size="lg" className="w-full bg-card" aria-label="Ưu tiên">
          <span data-selected-priority={priority || 'none'}>
            {selectedPriorityLabel(priority)}
          </span>
        </SelectTrigger>
        <SelectContent position="popper" align="start">
          <SelectItem value="none">Không đặt</SelectItem>
          <SelectItem value="p1">{priorityLabels.p1}</SelectItem>
          <SelectItem value="p2">{priorityLabels.p2}</SelectItem>
          <SelectItem value="p3">{priorityLabels.p3}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
  const precisionField = (
    <Select value={duePrecision} disabled={controlsDisabled} onValueChange={changeDuePrecision}>
      <SelectTrigger size="lg" className="w-full bg-card" aria-label="Kiểu lịch">
        <span data-selected-due-precision={duePrecision}>
          {duePrecisionLabels[duePrecision]}
        </span>
      </SelectTrigger>
      <SelectContent position="popper" align="start">
        <SelectItem value="date">Ngày</SelectItem>
        <SelectItem value="datetime">Ngày + giờ</SelectItem>
        <SelectItem value="none">Chưa xếp lịch</SelectItem>
      </SelectContent>
    </Select>
  )
  const dateFields = (
    <>
      {duePrecision !== 'none' ? (
        <>
          <div className="flex flex-wrap gap-2" role="group" aria-label="Số ngày của task">
            <Button type="button" variant={rangeMode ? 'outline' : 'selected'} aria-pressed={!rangeMode}
              disabled={controlsDisabled} onClick={() => setRangeMode(false)}>Một ngày</Button>
            <Button type="button" variant={rangeMode ? 'selected' : 'outline'} aria-pressed={rangeMode}
              disabled={controlsDisabled} onClick={() => {
                if (!startsOn) setStartsOn(dueOn)
                setRangeMode(true)
              }}>Khoảng ngày</Button>
          </div>
          <div className="grid gap-4 sm:grid-cols-2">
            {rangeMode ? <label className="block min-w-0 space-y-1.5 text-sm font-semibold">
              <span>Từ ngày</span>
              <Input type="date" required max={dueOn || undefined} value={startsOn}
                className="h-11 min-w-0 bg-card" disabled={controlsDisabled}
                aria-invalid={invalidRange || undefined} aria-describedby={invalidRange ? rangeErrorId : undefined}
                onChange={event => setStartsOn(event.target.value)} />
            </label> : null}
            <label className="block space-y-1.5 text-sm font-semibold">
              <span>{rangeMode ? 'Đến ngày' : 'Ngày'}</span>
              <Input className="h-11 min-w-0 bg-card" type="date" required min={rangeMode ? startsOn || undefined : undefined}
                value={dueOn} disabled={controlsDisabled} onChange={(event) => setDueOn(event.target.value)} />
            </label>
            {duePrecision === 'datetime' ? (
              <label className="block space-y-1.5 text-sm font-semibold">
                <span>{rangeMode ? 'Giờ đến hạn' : 'Giờ'}</span>
                <Input className="h-11 bg-card" type="time" value={dueTime} disabled={controlsDisabled} onChange={(event) => setDueTime(event.target.value)} />
              </label>
            ) : null}
          </div>
          {invalidRange ? <p role="alert" id={rangeErrorId} className="text-sm text-bad">Ngày bắt đầu phải trước hoặc cùng ngày kết thúc.</p> : null}
        </>
      ) : null}
      {duePrecision === 'datetime' && !dueTime ? (
        <p className="text-sm text-muted-foreground" role="status">Chọn giờ để lưu task có giờ.</p>
      ) : null}
    </>
  )
  const reminder = taskId && (!initial?.status || initial.status === 'open')
    ? <ReminderButton kind="task" sourceId={taskId} restoreFocus={Boolean(calendar)} />
    : null
  const save = (
    <Button
      size="lg"
      type="submit"
      disabled={controlsDisabled || (duePrecision !== 'none' && rangeMode && !startsOn) ||
        !canSubmitTask(title, busy, { duePrecision, dueOn, dueTime, startsOn: rangeMode ? startsOn : '' })}
    >
      {pending ? 'Đang lưu…' : submitLabel}
    </Button>
  )
  const cancel = onCancel ? (
    <Button size="lg" variant="outline" type="button" disabled={controlsDisabled} onClick={onCancel}>
      Huỷ
    </Button>
  ) : null

  const fields = (
    <>
      {calendar?.statusActions(controlsDisabled)}
      <div className="block space-y-1.5 text-sm font-semibold">
        <label htmlFor={titleId}>Tiêu đề</label>
        {taskId ? <TaskTitleInput
          id={titleId}
          value={title}
          disabled={busy || childPending}
          onChange={setTitle}
        /> : <TaskTitleCombobox
          multiline
          id={titleId}
          value={title}
          disabled={busy || childPending}
          onChange={setTitle}
        />}
      </div>

      {calendar ? (
        <>
          <section aria-label="Lịch" className="space-y-2.5 rounded-xl border p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-base font-bold">Lịch</h3>
              {calendar.dateActions?.(controlsDisabled)}
            </div>
            {precisionField}
            {dateFields}
          </section>
          {contentField}
          {priorityField}
        </>
      ) : (
        <>
          {contentField}
          <div className="grid gap-4 sm:grid-cols-2">
            {priorityField}
            <div className="space-y-1.5">
              <span className="text-sm font-semibold">Lịch</span>
              {precisionField}
            </div>
          </div>
          {dateFields}
        </>
      )}

      {/* Checklist section */}
      {!taskId ? (
        <div className="space-y-3 rounded-lg border border-input p-3" data-testid="task-checklist-section">
          <div className="flex items-center justify-between">
            <span className="text-sm font-semibold">Checklist (mục nhỏ)</span>
            {draftItems.length > 0 ? (
              <span className="text-xs text-muted-foreground">{draftItems.length} mục</span>
            ) : null}
          </div>

          <div className="space-y-2">
            {draftItems.map((item, idx) =>
              editingDraftIdx === idx ? (
                <div
                  key={idx}
                  data-testid="task-item"
                  className="flex min-h-9 items-center gap-2 rounded-md bg-muted/40 px-2 py-1 text-sm"
                >
                  <Input
                    data-testid="task-item-edit-input"
                    className="h-8 flex-1 bg-card md:text-sm"
                    value={editingDraftContent}
                    disabled={busy}
                    autoFocus
                    onChange={(e) => setEditingDraftContent(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') {
                        e.preventDefault()
                        saveEditDraftItem()
                      } else if (e.key === 'Escape') {
                        e.preventDefault()
                        cancelEditDraftItem()
                      }
                    }}
                  />
                  <Button
                    data-testid="task-item-edit-save"
                    size="xs"
                    type="button"
                    variant="secondary"
                    disabled={!editingDraftContent.trim() || pending}
                    onClick={saveEditDraftItem}
                  >
                    Lưu
                  </Button>
                  <Button
                    data-testid="task-item-edit-cancel"
                    size="xs"
                    type="button"
                    variant="outline"
                    disabled={busy}
                    onClick={cancelEditDraftItem}
                  >
                    Huỷ
                  </Button>
                </div>
              ) : (
                <div
                  key={idx}
                  data-testid="task-item"
                  className="flex min-h-9 items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-1 text-sm"
                >
                  <span data-testid="task-item-content" className="min-w-0 flex-1 break-words">
                    {item}
                  </span>
                 <div className="flex shrink-0 items-center gap-1">
                   <Button
                     data-testid="task-item-edit"
                     size="icon-sm"
                     variant="ghost"
                     type="button"
                      className="size-11 min-h-11 min-w-11 sm:size-8 sm:min-h-8 sm:min-w-8"
                      aria-label={`Sửa mục ${item}`}
                      disabled={busy}
                      onClick={() => startEditDraftItem(idx)}
                    >
                      <Edit3 className="size-4" />
                    </Button>
                    <Button
                      data-testid="task-item-delete"
                      size="icon-sm"
                      variant="ghost"
                      type="button"
                      className="size-11 min-h-11 min-w-11 sm:size-8 sm:min-h-8 sm:min-w-8 text-bad hover:text-bad"
                      aria-label={`Xoá mục ${item}`}
                      disabled={busy}
                      onClick={() => removeDraftItem(idx)}
                    >
                      <Trash2 className="size-4" />
                    </Button>
                  </div>
                </div>
              ),
            )}

            <div className="flex gap-2 pt-1">
              <Input
                data-testid="task-item-add-input"
                className="h-10 bg-card"
                placeholder="Thêm checklist…"
                value={newDraftContent}
                disabled={busy}
                onChange={(e) => setNewDraftContent(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault()
                    addDraftItem()
                  }
                }}
              />
              <Button
                data-testid="task-item-add-submit"
                size="lg"
                type="button"
                variant="secondary"
                disabled={!newDraftContent.trim() || pending}
                onClick={addDraftItem}
              >
                <Plus data-icon="inline-start" />
                Thêm
              </Button>
            </div>
          </div>
        </div>
      ) : isTaskOutcome(initial?.status) ? (
        <section className="space-y-2">
          <p className="text-sm font-semibold">Checklist</p>
          {initial?.items?.length
            ? <TaskChecklistList items={initial.items} />
            : <p className="text-sm text-muted-foreground">Chưa có mục nhỏ.</p>}
          <p className="text-sm text-muted-foreground">Mở lại task để sửa checklist hoặc xoá task.</p>
        </section>
      ) : (
        <PersistedChecklistSection
          taskId={taskId}
          initialItems={initial?.items ?? []}
          disabled={busy}
          onPendingChange={setChildPending}
        />
      )}

      <label className="flex min-h-11 items-center gap-3 text-sm font-semibold">
        <Checkbox
          className="size-5 rounded-md"
          checked={isPrivate}
          disabled={busy || childPending}
          onCheckedChange={(checked) => setIsPrivate(checked === true)}
        />
        <span>Riêng tư</span>
      </label>

      {draftMessage ? (
        <div className="space-y-2 rounded-lg border border-border p-3">
          <p className="text-sm text-bad" role="alert">{draftMessage}</p>
          <p className="text-sm text-muted-foreground">
            Tải lại sẽ giữ tiêu đề, nội dung và ưu tiên đã sửa. Hãy chọn lại lịch hoặc quyền riêng tư nếu cần.
          </p>
          <Button type="button" size="lg" variant="outline" disabled={busy || childPending}
            onClick={() => void refreshDraftBase()}>
            {refreshing ? 'Đang tải task…' : submitError instanceof RejectedTaskEdit
              ? 'Bỏ lượt gửi và tải lại task' : 'Tải lại task và giữ nội dung'}
          </Button>
        </div>
      ) : null}
    </>
  )

  return (
    <form className={calendar ? 'grid min-h-0 grid-rows-[minmax(0,1fr)_auto]' : 'space-y-4'} onSubmit={submit}>
      {calendar ? (
        <>
          <div
            className="min-h-0 space-y-4 overflow-y-auto overscroll-contain px-4 pt-1 pb-3"
            onFocus={event => {
              const scrollport = event.currentTarget
              const field = event.target
              if (!scrollport.contains(field)) return
              requestAnimationFrame(() => {
                if (document.activeElement !== field || !scrollport.isConnected) return
                const view = scrollport.getBoundingClientRect()
                const target = field.getBoundingClientRect()
                const padding = 8
                if (target.top < view.top + padding) {
                  scrollport.scrollTop += target.top - view.top - padding
                } else if (target.bottom > view.bottom - padding) {
                  scrollport.scrollTop += target.bottom - view.bottom + padding
                }
              })
            }}
          >{fields}</div>
          <div className="flex flex-wrap items-center gap-2 border-t bg-popover px-4 py-3">
            {reminder}
            <div className="ml-auto flex flex-wrap justify-end gap-2">{cancel}{save}</div>
          </div>
        </>
      ) : (
        <>{fields}<div className="flex flex-wrap gap-2 pt-1">{reminder}{save}{cancel}</div></>
      )}
    </form>
  )
}
