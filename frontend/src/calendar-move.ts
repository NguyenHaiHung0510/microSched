import { ApiError, UnauthenticatedError, apiRequest } from '@/api'
import { addVietnamDays } from '@/calendar-ui'
import type { CalendarTask, DayAnnotation } from '@/calendar-scroll'
import { admitCalendarTaskSchedule, barrier, getSnapshot, subscribe, unlocked } from '@/outbox/core'
import { taskRequest } from '@/outbox/adapters'
import { duplicateSource } from '@/outbox/task-contract'
import {
  dayOffset, rescheduleTaskSchedule, sameTaskInstant, sameTaskSchedule, subMilliseconds,
  taskDateRange, taskReadPath, type TaskSchedule,
} from '@/task-ui'
import { extendCalendarDates, type CalendarDateSpan } from '@/calendar-ranges'
import { uuidv7 } from '@/lib/uuidv7'

export type TaskCalendarIntent = 'move' | 'copy' | 'start' | 'end'
type RangeIntent = 'extend' | 'range'
export type CalendarMoveTarget =
  | { kind: 'task'; item: CalendarTask; grabbedDay: string; intent?: TaskCalendarIntent | RangeIntent }
  | { kind: 'annotation'; item: DayAnnotation; grabbedDay: string; intent?: RangeIntent }

export type CalendarMoveDestination = string | CalendarDateSpan
type MoveIdentity = {
  id: string; isPrivate: boolean; expectedUpdatedAt: string | null; label?: string; extension?: CalendarDateSpan
}
export type CalendarMoveOperation = MoveIdentity & (
  | { kind: 'task'; before: TaskSchedule; after: TaskSchedule; allowPublicOffline?: boolean;
      expectedVersion?: number; copyId?: string }
  | { kind: 'annotation'; before: CalendarDateSpan; after: CalendarDateSpan }
)
export type CalendarMoveRevision = { updatedAt: string | null; version?: number }
export type CalendarMoveConfirmation = CalendarMoveRevision & { undoEligible: boolean }
export type CalendarMoveExecution = {
  retryUnknownAnnotation?: boolean
  onScheduleCommand?: (id: string) => void
}

export class CalendarMoveUnconfirmed extends Error {
  readonly waitForOutbox: boolean
  constructor(waitForOutbox = false) {
    super('Chưa xác minh được lần chuyển ngày.')
    this.waitForOutbox = waitForOutbox
  }
}

class CalendarMoveRejected extends Error {}

export function validMoveDay(day: string): boolean {
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day.slice(0, 4) !== '0000' &&
    Number.isFinite(Date.parse(day + 'T00:00:00Z')) && new Date(day + 'T00:00:00Z').toISOString().slice(0, 10) === day
}

export function taskSchedule(task: TaskSchedule): TaskSchedule {
  return { due_precision: task.due_precision, due_on: task.due_on, due_at: task.due_at,
    ...(task.starts_on !== undefined && { starts_on: task.starts_on }) }
}

function shiftedTaskEnd(task: TaskSchedule, day: string): TaskSchedule {
  const schedule = rescheduleTaskSchedule(task,day)
  if (!schedule.due_at) return schedule
  const timestamp = new Date(schedule.due_at).toISOString()
  return { ...schedule, due_at: timestamp.slice(0,-1) + subMilliseconds(schedule.due_at) + 'Z' }
}

export function shiftedTaskSchedule(task: TaskSchedule, day: string, grabbedDay?: string): TaskSchedule {
  if (!validMoveDay(day)) throw Error('Chọn ngày hợp lệ.')
  const range = taskDateRange(task)
  if (!range || grabbedDay === undefined) return shiftedTaskEnd(task, day)
  if (!validMoveDay(grabbedDay) || grabbedDay < range.starts_on || grabbedDay > range.ends_on)
    throw Error('Chọn ngày nằm trong lịch của task.')
  const delta = dayOffset(grabbedDay, day)
  const first = addVietnamDays(range.starts_on, delta)
  const end = addVietnamDays(range.ends_on, delta)
  if (![first,end].every(validMoveDay)) throw Error('Khoảng ngày sau khi chuyển nằm ngoài phạm vi hợp lệ.')
  return shiftedTaskEnd(task, end)
}

function validateCalendarDates({ starts_on, ends_on }: CalendarDateSpan): CalendarDateSpan {
  if (![starts_on, ends_on].every(validMoveDay)) throw Error('Chọn ngày hợp lệ.')
  if (starts_on > ends_on) throw Error('Ngày bắt đầu phải trước hoặc cùng ngày kết thúc.')
  return { starts_on, ends_on }
}

function setTaskRange(task: TaskSchedule, dates: CalendarDateSpan): TaskSchedule {
  const range = taskDateRange(task)
  if (!range) throw Error('Chọn ngày hợp lệ.')
  const { starts_on: start, ends_on: end } = validateCalendarDates(dates)
  if (sameDates(range, dates)) return taskSchedule(task)
  const schedule = end === range.ends_on ? taskSchedule(task) : shiftedTaskEnd(task, end)
  return { ...schedule, starts_on: start === end ? null : start }
}

export function resizeTaskSchedule(task: TaskSchedule, endpoint: 'start' | 'end', day: string): TaskSchedule {
  const range = taskDateRange(task)
  if (!range) throw Error('Chọn ngày hợp lệ.')
  return setTaskRange(task, endpoint === 'start' ? { ...range, starts_on: day } : { ...range, ends_on: day })
}

export function calendarScheduleDates(schedule: TaskSchedule | CalendarDateSpan): CalendarDateSpan | null {
  return 'due_precision' in schedule ? taskDateRange(schedule) : { starts_on: schedule.starts_on, ends_on: schedule.ends_on }
}

export function shiftedAnnotation(annotation: CalendarDateSpan, grabbedDay: string, day: string) {
  if (![grabbedDay, day].every(validMoveDay) || grabbedDay < annotation.starts_on || grabbedDay > annotation.ends_on) throw Error('Chọn ngày hợp lệ trong dấu ngày.')
  const delta = (Date.parse(day + 'T00:00:00Z') - Date.parse(grabbedDay + 'T00:00:00Z')) / 86400000
  const result = { starts_on: addVietnamDays(annotation.starts_on, delta), ends_on: addVietnamDays(annotation.ends_on, delta) }
  if (![result.starts_on, result.ends_on].every(validMoveDay)) throw Error('Khoảng ngày sau khi chuyển nằm ngoài phạm vi hợp lệ.')
  return result
}

function sameDates(a: CalendarDateSpan, b: CalendarDateSpan): boolean {
  return a.starts_on === b.starts_on && a.ends_on === b.ends_on
}

export function planCalendarMove(target: CalendarMoveTarget, destination: CalendarMoveDestination, copyId?: string): CalendarMoveOperation {
  const { intent } = target
  const identity = {
    id: target.item.id, isPrivate: target.item.is_private, expectedUpdatedAt: target.item.updated_at ?? null,
    label: target.kind === 'task' ? target.item.title : target.item.label,
  }
  if (intent === 'range') {
    if (typeof destination === 'string') throw Error('Chọn ngày bắt đầu và ngày kết thúc.')
    const after = validateCalendarDates(destination)
    if (target.kind === 'task') return {
      ...identity, kind: 'task', before: taskSchedule(target.item), after: setTaskRange(target.item, after),
      expectedVersion: target.item.version,
    }
    const { starts_on, ends_on } = target.item
    return { ...identity, kind: 'annotation', before: { starts_on, ends_on }, after }
  }
  if (typeof destination !== 'string' || !validMoveDay(destination)) throw Error('Chọn ngày hợp lệ.')
  const day = destination
  const extension = intent === 'extend' ? { starts_on: day, ends_on: day } : undefined
  if (target.kind === 'task') {
    const { item, grabbedDay } = target
    const before = taskSchedule(item)
    if (extension) {
      return rebaseCalendarExtension({
        ...identity, kind: 'task', before, after: before, expectedVersion: item.version, extension,
      }, before)
    }
    const after = intent === 'start' || intent === 'end'
      ? resizeTaskSchedule(item, intent, day)
      : shiftedTaskSchedule(item, day, grabbedDay || undefined)
    return { ...identity, kind: 'task', before, after,
      ...(item.version !== undefined && { expectedVersion: item.version }),
      ...(copyId && { copyId }) }
  }
  const { starts_on, ends_on } = target.item
  const before = { starts_on, ends_on }
  if (extension) return {
    ...identity, kind: 'annotation', before, after: extendCalendarDates(before, extension), extension,
  }
  return { ...identity, kind: 'annotation', before, after: shiftedAnnotation(before, target.grabbedDay, day) }
}

/** Replay the requested extension against a known predecessor, keeping schedule precision. */
export function rebaseCalendarExtension(
  operation: CalendarMoveOperation, base: CalendarMoveOperation['after'], earlier?: CalendarDateSpan,
): CalendarMoveOperation {
  if (!operation.extension) return operation
  const range = calendarScheduleDates(base)
  if (!range) throw Error('Chọn ngày hợp lệ.')
  const extension = earlier ? extendCalendarDates(earlier, operation.extension) : operation.extension
  const dates = extendCalendarDates(range, extension)
  if (operation.kind === 'task' && 'due_precision' in base)
    return { ...operation, extension, before: base, after: setTaskRange(base, dates) }
  if (operation.kind === 'annotation' && !('due_precision' in base))
    return { ...operation, extension, before: base, after: dates }
  throw Error('Lịch đã thay đổi. Mở lại mục trước khi chuyển tiếp.')
}

export function isSameCalendarPosition(operation: CalendarMoveOperation): boolean {
  return operation.kind === 'task'
    ? sameTaskSchedule(operation.before, operation.after)
    : sameDates(operation.before, operation.after)
}

export function reverseCalendarMove(operation: CalendarMoveOperation, revision: CalendarMoveRevision): CalendarMoveOperation {
  return operation.kind === 'task'
    ? { ...operation, extension: undefined, before: operation.after, after: operation.before, expectedUpdatedAt: revision.updatedAt,
      expectedVersion: revision.version, allowPublicOffline: false }
    : { ...operation, extension: undefined, before: operation.after, after: operation.before, expectedUpdatedAt: revision.updatedAt }
}

export function sameCalendarDestination(a: CalendarMoveOperation, b: CalendarMoveOperation): boolean {
  if (a.kind === 'task' && b.kind === 'task') return sameTaskSchedule(a.after, b.after)
  return a.kind === 'annotation' && b.kind === 'annotation' && sameDates(a.after, b.after)
}

export function afterCalendarMove(
  previous: CalendarMoveOperation, next: CalendarMoveOperation, queued?: CalendarMoveOperation,
): CalendarMoveOperation {
  if (previous.id === next.id && previous.isPrivate === next.isPrivate) {
    // Calendar can still display the old day or already show the outbox/canonical projection.
    if (next.kind === 'task' && previous.kind === 'task' &&
      !next.copyId && !previous.copyId &&
      (sameTaskSchedule(next.before, previous.before) || sameTaskSchedule(next.before, previous.after) ||
        next.extension && queued?.kind === 'task' && sameTaskSchedule(next.before, queued.after)))
      return next.extension ? rebaseCalendarExtension(next, previous.after, queued?.extension)
        : { ...next, before: previous.after, expectedVersion: undefined }
    if (next.kind === 'annotation' && previous.kind === 'annotation' &&
      (sameDates(next.before, previous.before) || sameDates(next.before, previous.after) ||
        next.extension && queued?.kind === 'annotation' && sameDates(next.before, queued.after)))
      return next.extension ? rebaseCalendarExtension(next, previous.after, queued?.extension)
        : { ...next, before: previous.after }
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

export function taskMoveHasOutboxWork(id: string): boolean {
  const { rows, reconciling } = calendarTaskOutbox(id)
  return rows.some(row => row.state !== 'rejected') || reconciling
}

export function taskDuplicateHasOutboxWork(id: string): boolean {
  const { rows, context } = getSnapshot()
  return rows.some(row => row.principal===context.principal && duplicateSource(row)===id)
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
        const rejected = rows.find(row => row.state === 'rejected')
        if (rejected) {
          finish(new CalendarMoveRejected(rejected.reason || 'Kiểm tra lại lịch hiện tại của task.'))
        } else if (rows.some(r => r.state === 'held' || r.state === 'unknown')) {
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

async function readTask(operation: Extract<CalendarMoveOperation, { kind: 'task' }>, principal: string, id = operation.id) {
  assertCalendarMoveAccess(operation.isPrivate, principal)
  const row = await apiRequest<CalendarTask>(taskReadPath(`/api/tasks/${id}`), { cache: 'no-store' })
  assertCalendarMoveAccess(operation.isPrivate, principal)
  return row
}

async function readAnnotation(operation: Extract<CalendarMoveOperation, { kind: 'annotation' }>, day: string, principal: string) {
  assertCalendarMoveAccess(operation.isPrivate, principal)
  const params = new URLSearchParams({ from: day, to: day })
  const { items } = await apiRequest<{ items: DayAnnotation[] }>(`/api/calendar/annotations?${params}`, { cache: 'no-store' })
  assertCalendarMoveAccess(operation.isPrivate, principal)
  return items.find(item => item.id === operation.id)
}

/** Read back the intended position. Only the original confirmed write can offer Undo. */
export async function reconcileCalendarMove(operation: CalendarMoveOperation, principal: string): Promise<CalendarMoveRevision> {
  if (operation.kind === 'task') {
    const id = operation.copyId ?? operation.id
    const rejected = calendarTaskOutbox(id).rows.find(row => row.state === 'rejected')
    if (rejected) throw new CalendarMoveRejected(rejected.reason || 'Kiểm tra lại lịch hiện tại của task.')
    if (taskMoveHasOutboxWork(id)) throw new CalendarMoveUnconfirmed(true)
    let row: CalendarTask
    try {
      row = await readTask(operation, principal, id)
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) throw Error('Việc không còn có thể chuyển ngày.', { cause: error })
      throw new CalendarMoveUnconfirmed()
    }
    if (taskMoveHasOutboxWork(id)) throw new CalendarMoveUnconfirmed(true)
    if (!row) throw new CalendarMoveUnconfirmed()
    if (row.id !== id || row.is_private !== operation.isPrivate || !sameTaskSchedule(row, operation.after) ||
      operation.copyId && row.status !== 'open') throw Error('Lịch đã thay đổi. Mở lại việc trước khi chuyển tiếp.')
    return { updatedAt: row.updated_at ?? null, version: row.version }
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
    return { updatedAt: row.updated_at ?? null }
  }
}

export async function executeCalendarMove(
  operation: CalendarMoveOperation, principal: string,
  { retryUnknownAnnotation, onScheduleCommand }: CalendarMoveExecution = {},
): Promise<CalendarMoveConfirmation> {
  const allowPublicOffline = operation.kind === 'task' && !operation.copyId && operation.allowPublicOffline
  assertCalendarMoveAccess(operation.isPrivate, principal, allowPublicOffline)
  if (operation.kind === 'task') {
    if (taskDuplicateHasOutboxWork(operation.id))
      throw Error('Bản sao của task này còn chờ đồng bộ. Kiểm tra hàng đợi trước khi tiếp tục.')
    await barrier('task:' + operation.id)
    if (operation.copyId) {
      const canonical = await readTask(operation, principal)
      if (canonical?.id !== operation.id || canonical.is_private !== operation.isPrivate ||
        !sameTaskSchedule(canonical, operation.before) ||
        !sameTaskInstant(operation.expectedUpdatedAt, canonical.updated_at ?? null) ||
        operation.expectedVersion !== canonical.version)
        throw Error('Lịch đã thay đổi. Mở lại việc trước khi chuyển ngày.')
      await barrier('task:' + operation.id)
      assertCalendarMoveAccess(operation.isPrivate, principal)
      const items = [...canonical.items].sort((a,b) => a.position - b.position)
      await taskRequest('/api/tasks', { method: 'POST', body: JSON.stringify({
        ...operation.after, id: operation.copyId, copy_from: canonical.id,
        title: canonical.title, body_md: canonical.body_md, priority: canonical.priority,
        pinned: canonical.pinned, is_private: canonical.is_private, status: 'open',
        items: items.map(item => item.content), item_ids: items.map(() => uuidv7()),
      }) })
      return { ...await confirmTaskMove(operation, principal), undoEligible: false }
    }
    if (!operation.expectedVersion) throw Error('Tải lại task để xác minh phiên bản trước khi chuyển ngày.')
    assertCalendarMoveAccess(operation.isPrivate, principal, allowPublicOffline)
    let ack: CalendarMoveRevision | undefined
    const release = await admitCalendarTaskSchedule(operation.id, {
      ...operation.after, starts_on: operation.after.starts_on ?? null, expected_version: operation.expectedVersion,
      expected_schedule: {
        ...operation.before, starts_on: operation.before.starts_on ?? null,
        is_private: operation.isPrivate, updated_at: operation.expectedUpdatedAt,
      },
    }, (updatedAt, version) => { ack = { updatedAt, version } }, onScheduleCommand)
    try {
      if (navigator.onLine === false) throw new CalendarMoveUnconfirmed(true)
      const revision = await confirmTaskMove(operation, principal)
      return { ...revision, undoEligible: Boolean(ack && revision.updatedAt &&
        !sameTaskInstant(revision.updatedAt, operation.expectedUpdatedAt) && revision.version === ack.version &&
        sameTaskInstant(revision.updatedAt, ack.updatedAt)) }
    } finally {
      release()
    }
  }

  if (retryUnknownAnnotation) {
    try {
      return { ...await reconcileCalendarMove(operation, principal), undoEligible: false }
    } catch (error) {
      if (!(error instanceof CalendarMoveUnconfirmed)) throw error
    }
    // A failed read of the destination alone cannot establish that resending is safe.
    const current = await readAnnotation(operation, operation.before.starts_on, principal)
      .catch(() => { throw new CalendarMoveUnconfirmed() })
    if (!current || current.is_private !== operation.isPrivate ||
      !sameDates(current, operation.before) || !sameTaskInstant(current.updated_at, operation.expectedUpdatedAt))
      throw new CalendarMoveUnconfirmed()
  }
  try {
    const row = await apiRequest<DayAnnotation>(`/api/calendar/annotations/${operation.id}/schedule`, {
      method: 'PATCH', body: JSON.stringify({
        ...operation.after,
        expected_schedule: {
          ...operation.before, is_private: operation.isPrivate, updated_at: operation.expectedUpdatedAt,
        },
      }),
    })
    assertCalendarMoveAccess(operation.isPrivate, principal)
    if (row?.id === operation.id && row.is_private === operation.isPrivate && sameDates(row, operation.after)) {
      const updatedAt = row.updated_at ?? null
      return { updatedAt, undoEligible: updatedAt !== null && updatedAt !== operation.expectedUpdatedAt }
    }
  } catch (error) {
    if (error instanceof UnauthenticatedError || error instanceof ApiError && error.status === 401)
      throw new CalendarMoveUnconfirmed()
    if (error instanceof ApiError && [400, 403, 404, 422].includes(error.status)) throw error
    if (error instanceof ApiError && error.status === 409 && !retryUnknownAnnotation &&
      error.headers.get('X-MicroSched-Error-Code') !== 'CALENDAR_SCHEDULE_ALREADY_CURRENT') throw error
  }
  return { ...await reconcileCalendarMove(operation, principal), undoEligible: false }
}

async function confirmTaskMove(operation: Extract<CalendarMoveOperation, {kind: 'task'}>, principal: string) {
  const id = operation.copyId ?? operation.id
  try {
    await waitForCalendarTaskAck(id, operation.isPrivate, principal)
  } catch (error) {
    if (error instanceof CalendarMoveRejected) throw error
    throw new CalendarMoveUnconfirmed(taskMoveHasOutboxWork(id))
  }
  return reconcileCalendarMove(operation, principal)
}
