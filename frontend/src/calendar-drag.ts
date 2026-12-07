import type { DragEvent } from 'react'

export type CalendarGripSource = { itemKind: 'task' | 'annotation'; id: string; day: string }

export type CalendarGripActions = {
  start: (source: CalendarGripSource) => boolean
  open: (source: CalendarGripSource, opener: HTMLElement) => void
}

export type CalendarDropPayload =
  | { kind: 'quick-new-task'; title: string; draftRevision: number }
  | { kind: 'reschedule-task'; taskId: string; fromDay: string; intent?: 'move' | 'copy' }
  | { kind: 'extend-range'; itemKind: CalendarGripSource['itemKind']; id: string }
  | { kind: 'move-annotation'; annotationId: string; fromDay: string }

const CALENDAR_DRAG_TYPE = 'application/json'

export function startCalendarDrag(event: DragEvent, payload: CalendarDropPayload) {
  event.stopPropagation()
  event.dataTransfer.setData(CALENDAR_DRAG_TYPE, JSON.stringify(payload))
  event.dataTransfer.effectAllowed = payload.kind === 'quick-new-task' ? 'copy' :
    payload.kind === 'reschedule-task' ? 'copyMove' : 'move'
}

export function isCalendarDrag(transfer: DataTransfer): boolean {
  return transfer.types.includes(CALENDAR_DRAG_TYPE)
}

export function readCalendarDrop(transfer: DataTransfer, ctrlKey = false): CalendarDropPayload | null {
  try {
    const data = JSON.parse(transfer.getData(CALENDAR_DRAG_TYPE))
    if (data?.kind === 'quick-new-task' && typeof data.title === 'string' && data.title.trim() &&
      Number.isSafeInteger(data.draftRevision) && data.draftRevision >= 0)
      return { kind: data.kind, title: data.title, draftRevision: data.draftRevision }
    if (data?.kind === 'extend-range' && (data.itemKind === 'task' || data.itemKind === 'annotation') &&
      typeof data.id === 'string' && data.id) return { kind: data.kind, itemKind: data.itemKind, id: data.id }
    if (typeof data?.fromDay !== 'string') return null
    if (data.kind === 'reschedule-task' && typeof data.taskId === 'string') {
      if (data.intent !== undefined && data.intent !== 'move' && data.intent !== 'copy') return null
      const intent = ctrlKey ? 'copy' : 'move'
      return { kind: data.kind, taskId: data.taskId, fromDay: data.fromDay, intent }
    }
    if (data.kind === 'move-annotation' && typeof data.annotationId === 'string')
      return { kind: data.kind, annotationId: data.annotationId, fromDay: data.fromDay }
  } catch {
    // An unrelated or incomplete drag has no calendar action.
  }
  return null
}
