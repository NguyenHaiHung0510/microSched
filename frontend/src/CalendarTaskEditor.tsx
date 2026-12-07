import { useMutation } from '@tanstack/react-query'
import { Calendar, CalendarArrowDown, CalendarArrowUp, Copy } from 'lucide-react'

import { CalendarActionMenu } from '@/CalendarActionMenu'
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import type { CalendarMoveTarget } from '@/calendar-move'
import type { CalendarTask } from '@/calendar-scroll'
import { taskRequest } from '@/outbox/adapters'
import { TaskForm, type TaskPickerReceipt } from '@/TaskForm'
import { CalendarTaskStatusActions } from '@/TaskStatusActions'
import { taskDateRange, type TaskWritePayload } from '@/task-ui'

export function CalendarTaskEditor({
  task, anchorDay, pickerReceipt, onRequestMove, onClose, onRestoreFocus, onSaved,
}: {
  task: CalendarTask
  anchorDay?: string
  pickerReceipt?: TaskPickerReceipt | null
  onRequestMove?: (target: CalendarMoveTarget, opener: HTMLElement) => void
  onClose: () => void
  onRestoreFocus: () => void
  onSaved: () => void
}) {
  const edit = useMutation({
    networkMode: 'always',
    mutationFn: (payload: Partial<TaskWritePayload>) =>
      taskRequest<CalendarTask>(`/api/tasks/${task.id}`, {
        method: 'PATCH',
        awaitTaskVersionAck: true,
        body: JSON.stringify(payload),
      }),
    onSuccess: () => {
      onClose()
      onSaved()
    },
  })
  const range = taskDateRange(task)
  const grabbedDay = range && anchorDay && anchorDay >= range.starts_on && anchorDay <= range.ends_on
    ? anchorDay : range?.starts_on

  return (
    <Dialog open onOpenChange={open => { if (!open) onClose() }}>
      <DialogContent
        data-testid="calendar-task-editor"
        className="max-h-[90dvh] grid-rows-[auto_minmax(0,1fr)] gap-2 overflow-hidden px-0 pb-0 sm:max-w-xl"
        onCloseAutoFocus={event => {
          event.preventDefault()
          onRestoreFocus()
        }}
      >
        <DialogHeader className="px-4 pr-12">
          <DialogTitle className="line-clamp-2 text-xl font-bold">Sửa · {task.title}</DialogTitle>
          <DialogDescription className="sr-only">Sửa lịch, nội dung và kết quả của task.</DialogDescription>
        </DialogHeader>
        <TaskForm
          key={task.id}
          initial={task}
          pickerReceipt={pickerReceipt}
          submitError={edit.error}
          submitLabel="Lưu thay đổi"
          pending={edit.isPending}
          onSubmit={edit.mutate}
          onCancel={onClose}
          calendar={{
            statusActions: disabled => <CalendarTaskStatusActions task={task} disabled={disabled} />,
            dateActions: onRequestMove && range && grabbedDay ? disabled => (
              <CalendarActionMenu name="Thao tác lịch" label="Thao tác lịch" disabled={disabled} mobileSheet actions={[
                { label: 'Chuyển ngày', icon: Calendar,
                  select: opener => onRequestMove({ kind: 'task', item: task, grabbedDay, intent: 'move' }, opener) },
                { label: 'Chỉnh ngày bắt đầu', icon: CalendarArrowUp,
                  select: opener => onRequestMove({ kind: 'task', item: task, grabbedDay: range.starts_on, intent: 'start' }, opener) },
                { label: 'Chỉnh ngày kết thúc', icon: CalendarArrowDown,
                  select: opener => onRequestMove({ kind: 'task', item: task, grabbedDay: range.ends_on, intent: 'end' }, opener) },
                { label: 'Nhân bản sang ngày…', icon: Copy,
                  select: opener => onRequestMove({ kind: 'task', item: task, grabbedDay, intent: 'copy' }, opener) },
              ]} />
            ) : undefined,
          }}
        />
      </DialogContent>
    </Dialog>
  )
}
