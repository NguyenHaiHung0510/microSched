import { ApiError, UnauthenticatedError, apiRequest } from '@/api'
import { addVietnamDays } from '@/calendar-ui'
import { vnDayKey, type CalendarTask, type DayAnnotation } from '@/calendar-scroll'
import { barrier, getSnapshot, subscribe, unlocked } from '@/outbox/core'
import { taskRequest } from '@/outbox/adapters'
import type { TaskSchedule } from '@/task-ui'

export type CalendarMoveTarget =
  | { kind: 'task'; item: CalendarTask; grabbedDay: string }
  | { kind: 'annotation'; item: DayAnnotation; grabbedDay: string }

type AnnotationDates = Pick<DayAnnotation, 'starts_on' | 'ends_on'>
type MoveIdentity = { id: string; isPrivate: boolean; expectedUpdatedAt?: string | null }
export type CalendarMoveOperation = MoveIdentity & (
  | { kind: 'task'; before: TaskSchedule; after: TaskSchedule; allowPublicOffline?: boolean }
  | { kind: 'annotation'; before: AnnotationDates; after: AnnotationDates }
)
export type CalendarMoveConfirmation = { updatedAt: string | null }

export class CalendarMoveUnconfirmed extends Error {
  readonly waitForOutbox: boolean
  constructor(waitForOutbox = false) {
    super('Chưa xác minh được lần chuyển ngày.')
    this.waitForOutbox = waitForOutbox
  }
}

export function validMoveDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day.slice(0, 4) !== '0000' &&
    Number.isFinite(Date.parse(day + 'T00:00:00Z')) && new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day
}

export function taskSchedule(task: TaskSchedule): TaskSchedule {
  return { due_precision: task.due_precision, due_on: task.due_on, due_at: task.due_at }
}

export function shiftedTaskSchedule(task: TaskSchedule, day: string): TaskSchedule {
  if (!validMoveDay(day)) throw Error('Chọn ngày hợp lệ.')
  if (task.due_precision === 'datetime' && task.due_at) {
    const delta = Date.parse(day + 'T00:00:00Z') - Date.parse(vnDayKey(task.due_at) + 'T00:00:00Z')
    const shifted = new Date(Date.parse(task.due_at) + delta).toISOString()
    return { due_precision: 'datetime', due_on: null, due_at: shifted.slice(0, -1) + subMilliseconds(task.due_at) + 'Z' }
  }
  return { due_precision: 'date', due_on: day, due_at: null }
}

export function shiftedAnnotation(annotation: AnnotationDates, grabbedDay: string, day: string) {
  if (![grabbedDay, day].every(validMoveDay) || grabbedDay < annotation.starts_on || grabbedDay > annotation.ends_on) throw Error('Chọn ngày hợp lệ trong dấu ngày.')
  const delta = (Date.parse(day + 'T00:00:00Z') - Date.parse(grabbedDay + 'T00:00:00Z')) / 86400000
  const result = { starts_on: addVietnamDays(annotation.starts_on, delta), ends_on: addVietnamDays(annotation.ends_on, delta) }
  if (![result.starts_on, result.ends_on].every(validMoveDay)) throw Error('Khoảng ngày sau khi chuyển nằm ngoài phạm vi hợp lệ.')
  return result
}

function subMilliseconds(instant: string): string {
  return instant.match(/\.\d{3}(\d+)(?=Z|[+-])/i)?.[1].replace(/0+$/, '') ?? ''
}

function sameSchedule(a: TaskSchedule, b: TaskSchedule): boolean {
  return a.due_precision === b.due_precision && a.due_on === b.due_on &&
    (a.due_at === b.due_at || Boolean(a.due_at && b.due_at &&
      Date.parse(a.due_at) === Date.parse(b.due_at) && subMilliseconds(a.due_at) === subMilliseconds(b.due_at)))
}

function sameDates(a: AnnotationDates, b: AnnotationDates): boolean {
  return a.starts_on === b.starts_on && a.ends_on === b.ends_on
}

export function planCalendarMove(target: CalendarMoveTarget, day: string): CalendarMoveOperation {
  const identity = { id: target.item.id, isPrivate: target.item.is_private }
  if (target.kind === 'task') {
    return { ...identity, kind: 'task', before: taskSchedule(target.item), after: shiftedTaskSchedule(target.item, day) }
  }
  return { ...identity, kind: 'annotation', before: { starts_on: target.item.starts_on, ends_on: target.item.ends_on },
    after: shiftedAnnotation(target.item, target.grabbedDay, day) }
}

export function isSameCalendarPosition(operation: CalendarMoveOperation): boolean {
  return operation.kind === 'task'
    ? sameSchedule(operation.before, operation.after)
    : sameDates(operation.before, operation.after)
}

export function reverseCalendarMove(operation: CalendarMoveOperation, updatedAt: string | null): CalendarMoveOperation {
  return operation.kind === 'task'
    ? { ...operation, before: operation.after, after: operation.before, expectedUpdatedAt: updatedAt, allowPublicOffline: false }
    : { ...operation, before: operation.after, after: operation.before, expectedUpdatedAt: updatedAt }
}

export function afterCalendarMove(previous: CalendarMoveOperation, next: CalendarMoveOperation): CalendarMoveOperation {
  if (previous.id === next.id && previous.isPrivate === next.isPrivate) {
    // Calendar can still display the old day or already show the outbox/canonical projection.
    if (next.kind === 'task' && previous.kind === 'task' &&
      (sameSchedule(next.before, previous.before) || sameSchedule(next.before, previous.after)))
      return { ...next, before: previous.after }
    if (next.kind === 'annotation' && previous.kind === 'annotation' &&
      (sameDates(next.before, previous.before) || sameDates(next.before, previous.after)))
      return { ...next, before: previous.after }
  }
  throw Error('Ngày đã thay đổi. Mở lại mục trước khi chuyển tiếp.')
}

export function assertCalendarMoveAccess(isPrivate: boolean, principal?: string, allowPublicOffline = false): string {
  const { context, authRequired } = getSnapshot()
  const offline = navigator.onLine === false
  if (offline && (!allowPublicOffline || isPrivate)) throw Error('Kết nối mạng để chuyển ngày. Nội dung chưa đổi.')
  if (authRequired || !context.principal || (!context.verified && !offline) ||
    !Number.isFinite(context.expires) || context.expires <= Date.now() ||
    (principal !== undefined && principal !== context.principal)) throw Error('Đăng nhập lại để chuyển ngày.')
  if (isPrivate && !unlocked()) throw Error('Mở khoá riêng tư trước khi chuyển ngày.')
  return context.principal
}

function calendarTaskOutbox(id: string) {
  const snapshot = getSnapshot()
  const aggregate = 'task:' + id
  return {
    rows: snapshot.rows.filter(row => row.aggregate === aggregate && row.principal === snapshot.context.principal),
    reconciling: snapshot.reconciling.includes(aggregate),
  }
}

function sameRevision(operation: CalendarMoveOperation, row: { updated_at: string | null }): boolean {
  return operation.expectedUpdatedAt === undefined || operation.expectedUpdatedAt === (row.updated_at ?? null)
}

export function taskMoveHasOutboxWork(id: string): boolean {
  const { rows, reconciling } = calendarTaskOutbox(id)
  return Boolean(rows.length || reconciling)
}

/** Observe the current outbox aggregate through ACK and canonical reconciliation. */
export function waitForCalendarTaskAck(id: string, isPrivate: boolean, principal?: string): Promise<void> {
  return new Promise((resolve, reject) => {
    let dispose = () => {}
    const finish = (error?: Error) => {
      clearTimeout(timer); dispose(); window.removeEventListener('offline', offline)
      window.removeEventListener('microsched:visibility', check)
      if (error) reject(error); else resolve()
    }
    const check = () => {
      try {
        assertCalendarMoveAccess(isPrivate, principal)
        const { rows, reconciling } = calendarTaskOutbox(id)
        if (rows.some(r => ['held', 'rejected', 'unknown'].includes(r.state))) {
          finish(Error('Chuyển ngày chưa được xác minh. Kiểm tra thay đổi đang chờ trước khi thử lại.'))
        } else if (!rows.length && !reconciling) finish()
      } catch (error) { finish(error as Error) }
    }
    const offline = () => finish(Error('Mất kết nối. Thay đổi đang chờ xác minh; chưa báo đã lưu.'))
    const timer = setTimeout(() => finish(Error('Chưa xác minh được lưu. Giữ thay đổi đang chờ và kiểm tra kết nối.')), 30000)
    dispose = subscribe(check)
    window.addEventListener('offline', offline)
    window.addEventListener('microsched:visibility', check)
    check()
  })
}

async function readTask(operation: Extract<CalendarMoveOperation, { kind: 'task' }>, principal: string) {
  assertCalendarMoveAccess(operation.isPrivate, principal)
  const row = await apiRequest<CalendarTask>(`/api/tasks/${operation.id}`)
  assertCalendarMoveAccess(operation.isPrivate, principal)
  return row
}

async function readAnnotation(operation: Extract<CalendarMoveOperation, { kind: 'annotation' }>, day: string, principal: string) {
  assertCalendarMoveAccess(operation.isPrivate, principal)
  const params = new URLSearchParams({ from: day, to: day })
  const { items } = await apiRequest<{ items: DayAnnotation[] }>(`/api/calendar/annotations?${params}`)
  assertCalendarMoveAccess(operation.isPrivate, principal)
  return items.find(item => item.id === operation.id)
}

/** Read back the intended position. Only the original confirmed write can offer Undo. */
export async function reconcileCalendarMove(operation: CalendarMoveOperation, principal: string): Promise<string | null> {
  if (operation.kind === 'task') {
    if (taskMoveHasOutboxWork(operation.id)) throw new CalendarMoveUnconfirmed(true)
    let row: CalendarTask
    try {
      row = await readTask(operation, principal)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw Error('Việc không còn có thể chuyển ngày.', { cause: error })
      throw new CalendarMoveUnconfirmed()
    }
    if (taskMoveHasOutboxWork(operation.id)) throw new CalendarMoveUnconfirmed(true)
    if (!row) throw new CalendarMoveUnconfirmed()
    if (row.id !== operation.id || row.is_private !== operation.isPrivate || !sameSchedule(row, operation.after))
      throw Error('Lịch đã thay đổi. Mở lại việc trước khi chuyển tiếp.')
    return row.updated_at ?? null
  } else {
    let row: DayAnnotation | undefined
    try {
      row = await readAnnotation(operation, operation.after.starts_on, principal)
    } catch {
      throw new CalendarMoveUnconfirmed()
    }
    // A range read showing the old dates or no row can race a late PATCH commit.
    if (!row || row.is_private !== operation.isPrivate || !sameDates(row, operation.after))
      throw new CalendarMoveUnconfirmed()
    return row.updated_at ?? null
  }
}

export async function executeCalendarMove(operation: CalendarMoveOperation, principal: string): Promise<CalendarMoveConfirmation | undefined> {
  const allowPublicOffline = operation.kind === 'task' && operation.allowPublicOffline
  assertCalendarMoveAccess(operation.isPrivate, principal, allowPublicOffline)
  if (operation.kind === 'task') {
    const path = `/api/tasks/${operation.id}`
    await barrier('task:' + operation.id)
    const cachedPublic = navigator.onLine === false && allowPublicOffline === true && !operation.isPrivate
    if (!cachedPublic) {
      const row = await readTask(operation, principal)
      if (row?.id !== operation.id || row.is_private !== operation.isPrivate ||
        !sameSchedule(row, operation.before) || !sameRevision(operation, row))
        throw Error('Lịch đã thay đổi. Mở lại việc trước khi chuyển ngày.')
      await barrier('task:' + operation.id)
    }
    assertCalendarMoveAccess(operation.isPrivate, principal, cachedPublic)
    await taskRequest(path, { method: 'PATCH', body: JSON.stringify(operation.after) })
    if (cachedPublic) throw new CalendarMoveUnconfirmed(true)
    try {
      await waitForCalendarTaskAck(operation.id, operation.isPrivate, principal)
    } catch {
      throw new CalendarMoveUnconfirmed(taskMoveHasOutboxWork(operation.id))
    }
    return { updatedAt: await reconcileCalendarMove(operation, principal) }
  }

  const before = await readAnnotation(operation, operation.before.starts_on, principal)
  if (!before || before.is_private !== operation.isPrivate ||
    !sameDates(before, operation.before) || !sameRevision(operation, before))
    throw Error('Dấu ngày đã thay đổi. Mở lại dấu ngày trước khi chuyển.')
  try {
    const row = await apiRequest<DayAnnotation>(`/api/calendar/annotations/${operation.id}`, {
      method: 'PATCH', body: JSON.stringify(operation.after),
    })
    assertCalendarMoveAccess(operation.isPrivate, principal)
    if (row?.id === operation.id && row.is_private === operation.isPrivate && sameDates(row, operation.after)) {
      const updatedAt = await reconcileCalendarMove(operation, principal)
      return updatedAt === (row.updated_at ?? null) ? { updatedAt } : undefined
    }
  } catch (error) {
    if (error instanceof UnauthenticatedError || error instanceof ApiError && error.status === 401)
      throw new CalendarMoveUnconfirmed()
    if (error instanceof ApiError && [400, 403, 404, 422].includes(error.status)) throw error
    if (error instanceof CalendarMoveUnconfirmed) throw error
  }
  await reconcileCalendarMove(operation, principal)
}
