import { useImperativeHandle, useState, type Ref } from 'react'
import { GripVertical, Plus } from 'lucide-react'

import { TaskTitleCombobox } from '@/TaskTitleCombobox'
import { startCalendarDrag } from '@/calendar-drag'
import { Button } from '@/components/ui/button'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip'

export type CalendarQuickTaskDraft = { clearIfRevision: (revision: number) => void }

export function CalendarQuickTaskBar({ ref, visible, pending, onCreate }: {
  ref: Ref<CalendarQuickTaskDraft>
  visible: boolean
  pending: boolean
  onCreate: (title: string, revision: number) => void
}) {
  const [draft, setDraft] = useState({ value: '', revision: 0 })
  const title = draft.value.trim()
  useImperativeHandle(ref, () => ({
    clearIfRevision: revision => setDraft(current =>
      current.revision === revision ? { value: '', revision: revision + 1 } : current),
  }), [])
  if (!visible) return null

  return (
    <form
      onSubmit={event => {
        event.preventDefault()
        if (title && !pending) onCreate(title, draft.revision)
      }}
      data-testid="calendar-quick-task-bar"
      className="flex items-center gap-2"
    >
      <TooltipProvider>
        <Tooltip>
          <TooltipTrigger asChild>
            <div className="min-w-0 flex-1">
              <TaskTitleCombobox
                data-testid="calendar-quick-task-input"
                placeholder="Nhập task nhanh… kéo chip hoặc Enter để lưu vào Hôm nay"
                value={draft.value}
                onChange={value => setDraft(current => ({ value, revision: current.revision + 1 }))}
                aria-label="Task mới cho Hôm nay"
                className="h-8 text-xs"
              />
            </div>
          </TooltipTrigger>
          <TooltipContent>
            Nhập task rồi kéo chip sang ô ngày bất kỳ trên lịch để xếp lịch, hoặc bấm Thêm để đặt cho Hôm nay.
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
      {title ? (
        <div
          data-testid="calendar-quick-task-draggable"
          draggable
          onDragStart={event => startCalendarDrag(event, { kind: 'quick-new-task', title, draftRevision: draft.revision })}
          className="flex cursor-grab items-center gap-1 rounded-md border border-dashed border-primary bg-accent px-2 py-1 text-xs font-bold text-accent-foreground active:cursor-grabbing"
        >
          <GripVertical aria-hidden="true" className="size-3.5" />
          <span className="max-w-28 truncate">{title}</span>
        </div>
      ) : null}
      <Button
        type="submit"
        size="sm"
        variant="secondary"
        disabled={!title || pending}
        data-testid="calendar-quick-task-submit"
        className="h-8 px-2.5 text-xs font-semibold"
      >
        <Plus data-icon="inline-start" className="size-3.5" />
        Thêm
      </Button>
    </form>
  )
}
