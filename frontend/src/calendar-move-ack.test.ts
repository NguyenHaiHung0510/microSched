import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CalendarTask } from './calendar-scroll'
import {
  assertCalendarMoveAccess, CalendarMoveUnconfirmed, executeCalendarMove, reconcileCalendarMove, waitForCalendarTaskAck,
  type CalendarMoveOperation,
} from './calendar-move'

const h = vi.hoisted(() => ({
  state: { context: { verified: true, expires: 0, principal: 'synthetic' }, authRequired: false,
    rows: [] as Array<{ aggregate: string; principal: string; state: string }>, reconciling: [] as string[] },
  listeners: new Set<() => void>(), open: true, barrier: vi.fn(), write: vi.fn(), read: vi.fn(),
}))
vi.mock('@/outbox/core', () => ({
  barrier: h.barrier, getSnapshot: () => h.state, unlocked: () => h.open,
  subscribe: (fn: () => void) => { h.listeners.add(fn); return () => h.listeners.delete(fn) },
}))
vi.mock('@/outbox/adapters', () => ({ taskRequest: h.write }))
vi.mock('@/api', async importOriginal => ({ ...await importOriginal<typeof import('@/api')>(), apiRequest: h.read }))
const schedule = { due_precision: 'datetime' as const, due_on: null, due_at: '2026-10-27T09:30:45.123+07:00' }
const before = { ...schedule, due_at: '2026-10-25T09:30:45.123+07:00' }
const task = { id: 'own-task', is_private: false, ...before } as CalendarTask
const move: CalendarMoveOperation = { kind: 'task', id: task.id, isPrivate: false, before, after: schedule }
const principal = 'synthetic'
const emit = () => { for (const fn of [...h.listeners]) fn() }
beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('navigator', { onLine: true })
  h.state.context = { verified: true, expires: Date.now() + 60000, principal: 'synthetic' }
  h.state.authRequired = false; h.state.rows = []; h.state.reconciling = []; h.open = true
  h.barrier.mockReset().mockResolvedValue(undefined)
  h.write.mockReset().mockResolvedValue({ local_acceptance: true })
  h.read.mockReset().mockResolvedValue({ ...task, ...schedule }).mockResolvedValueOnce(task)
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); h.listeners.clear() })

it('refuses offline/private-locked/unverified admission before any typed write', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  await expect(executeCalendarMove(move, principal)).rejects.toThrow('Kết nối mạng')
  vi.stubGlobal('navigator', { onLine: true }); h.open = false
  await expect(executeCalendarMove({ ...move, isPrivate: true }, principal)).rejects.toThrow('Mở khoá')
  h.open = true; h.state.context.verified = false
  expect(() => assertCalendarMoveAccess(false)).toThrow('Đăng nhập lại')
  expect(h.write).not.toHaveBeenCalled()
})

it('preserves local outbox admission for the existing public offline move shortcut', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  h.state.context.verified = false
  await expect(executeCalendarMove({ ...move, allowPublicOffline: true }, principal)).rejects.toMatchObject({ waitForOutbox: true })
  expect(h.write).toHaveBeenCalledExactlyOnceWith('/api/tasks/own-task', { method: 'PATCH', body: JSON.stringify(schedule) })
  expect(h.read).not.toHaveBeenCalled()
  await expect(executeCalendarMove({ ...move, allowPublicOffline: true, isPrivate: true }, principal)).rejects.toThrow('Kết nối mạng')
  expect(h.write).toHaveBeenCalledTimes(1)
})
it('retains existing same-object ordering by refusing the core barrier', async () => {
  h.barrier.mockRejectedValue(Error('Đối tượng còn thay đổi đang chờ.'))
  await expect(executeCalendarMove(move, principal)).rejects.toThrow('đang chờ')
  expect(h.write).not.toHaveBeenCalled()
})
it('keeps local acceptance pending through both durable queue and reconciliation', async () => {
  h.state.rows = [{ aggregate: 'task:own-task', principal: 'synthetic', state: 'queued' }]
  const promise = waitForCalendarTaskAck(task.id, false)
  let done = false; void promise.then(() => { done = true })
  await Promise.resolve(); expect(done).toBe(false)
  h.state.rows = []; h.state.reconciling = ['task:own-task']; emit()
  await Promise.resolve(); expect(done).toBe(false)
  h.state.reconciling = []; emit(); await promise
  expect(done).toBe(true); expect(h.listeners.size).toBe(0)
})
it('preserves unknown durable commands and refuses to claim confirmation', async () => {
  h.state.rows = [{ aggregate: 'task:own-task', principal: 'synthetic', state: 'unknown' }]
  await expect(waitForCalendarTaskAck(task.id, false)).rejects.toThrow('chưa được xác minh')
  expect(h.state.rows).toHaveLength(1)
  expect(h.write).not.toHaveBeenCalled()
})
it('requires canonical time after ACK instead of treating local acceptance as saved', async () => {
  await expect(executeCalendarMove(move, principal)).resolves.toEqual({ updatedAt: null })
  expect(h.read).toHaveBeenCalledTimes(2)
  expect(h.read).toHaveBeenLastCalledWith('/api/tasks/own-task')
  h.read.mockResolvedValue({ ...task, ...schedule, due_precision: 'date', due_at: null })
  await expect(reconcileCalendarMove(move, principal)).rejects.toThrow('Lịch đã thay đổi')
})

it('will not reverse a Task whose canonical deadline changed since the move', async () => {
  h.read.mockReset().mockResolvedValue({ ...task, ...before })
  await expect(executeCalendarMove({ ...move, before: schedule, after: before }, principal)).rejects.toThrow('Lịch đã thay đổi')
  expect(h.write).not.toHaveBeenCalled()
})

it('will not reverse an old move if a newer version has the same deadline', async () => {
  h.read.mockReset().mockResolvedValue({ ...task, ...schedule, updated_at: '2026-12-06T09:00:00Z' })
  const undo: CalendarMoveOperation = {
    ...move, before: schedule, after: before, expectedUpdatedAt: '2026-12-06T08:00:00Z',
  }
  await expect(executeCalendarMove(undo, principal)).rejects.toThrow('Lịch đã thay đổi')
  expect(h.write).not.toHaveBeenCalled()
  h.read.mockReset().mockResolvedValueOnce({ ...task, ...schedule, updated_at: undo.expectedUpdatedAt })
    .mockResolvedValueOnce({ ...task, ...before, updated_at: '2026-12-06T10:00:00Z' })
  await expect(executeCalendarMove(undo, principal)).resolves.toEqual({ updatedAt: '2026-12-06T10:00:00Z' })
  expect(h.write).toHaveBeenCalledTimes(1)
})
it('ends a private wait on lock without deleting its queued command', async () => {
  h.state.rows = [{ aggregate: 'task:own-task', principal: 'synthetic', state: 'queued' }]
  const promise = waitForCalendarTaskAck(task.id, true)
  h.open = false; window.dispatchEvent(new Event('microsched:visibility'))
  await expect(promise).rejects.toThrow('Mở khoá')
  expect(h.state.rows).toHaveLength(1)
})
it('bounds waiting without adding polling or automatic retries', async () => {
  vi.useFakeTimers()
  h.state.rows = [{ aggregate: 'task:own-task', principal: 'synthetic', state: 'queued' }]
  const result = expect(waitForCalendarTaskAck(task.id, false)).rejects.toThrow('Chưa xác minh được lưu')
  await vi.advanceTimersByTimeAsync(30000); await result
  expect(h.state.rows).toHaveLength(1); expect(h.write).not.toHaveBeenCalled()
})

const annotationMove = {
  kind: 'annotation' as const,
  id: 'synthetic-range',
  isPrivate: false,
  before: { starts_on: '2026-10-26', ends_on: '2026-10-28' },
  after: { starts_on: '2026-11-01', ends_on: '2026-11-03' },
}

it('holds an annotation when the PATCH response is lost and a range read does not prove its new dates', async () => {
  const previous = { id: annotationMove.id, is_private: false, ...annotationMove.before }
  h.read.mockReset()
    .mockResolvedValueOnce({ items: [previous] })
    .mockRejectedValueOnce(Error('Lost response'))
    .mockResolvedValueOnce({ items: [previous] })
  await expect(executeCalendarMove(annotationMove, principal)).rejects.toBeInstanceOf(CalendarMoveUnconfirmed)
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
  expect(h.read).toHaveBeenLastCalledWith('/api/calendar/annotations?from=2026-11-01&to=2026-11-01')
  h.read.mockResolvedValueOnce({ items: [{ ...previous, ...annotationMove.after }] })
  await expect(reconcileCalendarMove(annotationMove, principal)).resolves.toBeNull()
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
})

it('confirms a visible annotation outcome after lost ACK without issuing an Undo ticket', async () => {
  const previous = { id: annotationMove.id, is_private: false, ...annotationMove.before }
  h.read.mockReset().mockResolvedValueOnce({ items: [previous] })
    .mockRejectedValueOnce(Error('Lost response'))
    .mockResolvedValueOnce({ items: [{ ...previous, ...annotationMove.after }] })
  await expect(executeCalendarMove(annotationMove, principal)).resolves.toBeUndefined()
})
