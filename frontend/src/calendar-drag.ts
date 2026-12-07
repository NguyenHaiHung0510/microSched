import type { DragEvent } from 'react'

export type CalendarDropPayload =
  | { kind: 'quick-new-task'; title: string; draftRevision: number }
  | { kind: 'reschedule-task'; taskId: string; fromDay: string }
  | { kind: 'move-annotation'; annotationId: string; fromDay: string }

const CALENDAR_DRAG_TYPE = 'application/json'

export function startCalendarDrag(event: DragEvent, payload: CalendarDropPayload) {
  event.stopPropagation()
  event.dataTransfer.setData(CALENDAR_DRAG_TYPE, JSON.stringify(payload))
  event.dataTransfer.effectAllowed = payload.kind === 'quick-new-task' ? 'copy' : 'move'
}

export function isCalendarDrag(transfer: DataTransfer): boolean {
  return transfer.types.includes(CALENDAR_DRAG_TYPE)
}

export function readCalendarDrop(transfer: DataTransfer): CalendarDropPayload | null {
  try {
    const data = JSON.parse(transfer.getData(CALENDAR_DRAG_TYPE))
    if (data?.kind === 'quick-new-task' && typeof data.title === 'string' && data.title.trim() &&
      Number.isSafeInteger(data.draftRevision) && data.draftRevision >= 0)
      return { kind: data.kind, title: data.title, draftRevision: data.draftRevision }
    if (typeof data?.fromDay !== 'string') return null
    if (data.kind === 'reschedule-task' && typeof data.taskId === 'string')
      return { kind: data.kind, taskId: data.taskId, fromDay: data.fromDay }
    if (data.kind === 'move-annotation' && typeof data.annotationId === 'string')
      return { kind: data.kind, annotationId: data.annotationId, fromDay: data.fromDay }
  } catch {
    // An unrelated or incomplete drag has no calendar action.
  }
  return null
}
