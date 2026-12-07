import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { CalendarTask } from './calendar-scroll'
import {
  assertCalendarMoveAccess, CalendarMoveUnconfirmed, executeCalendarMove, reconcileCalendarMove, waitForCalendarTaskAck,
  type CalendarMoveOperation,
} from './calendar-move'

const h = vi.hoisted(() => ({
  state: { context: { verified: true, expires: 0, principal: 'synthetic' }, authRequired: false,
    rows: [] as Array<{ aggregate: string; principal: string; state: string }>, reconciling: [] as string[] },
  listeners: new Set<() => void>(), open: true, barrier: vi.fn(), admit: vi.fn(), release: vi.fn(), read: vi.fn(), write: vi.fn(),
}))
vi.mock('@/outbox/core', () => ({
  barrier: h.barrier, getSnapshot: () => h.state, unlocked: () => h.open,
  admitCalendarTaskSchedule: h.admit,
  subscribe: (fn: () => void) => { h.listeners.add(fn); return () => h.listeners.delete(fn) },
}))
vi.mock('@/api', async importOriginal => ({ ...await importOriginal<typeof import('@/api')>(), apiRequest: h.read }))
vi.mock('@/outbox/adapters', () => ({ taskRequest: h.write }))
const schedule = { due_precision: 'datetime' as const, due_on: null, due_at: '2026-10-27T09:30:45.123+07:00' }
const before = { ...schedule, due_at: '2026-10-25T09:30:45.123+07:00' }
const task = { id: 'own-task', is_private: false, version: 4, updated_at: null, ...before } as CalendarTask
const move: CalendarMoveOperation = {
  kind: 'task', id: task.id, isPrivate: false, before, after: schedule, expectedUpdatedAt: null, expectedVersion: 4,
}
const principal = 'synthetic'
const emit = () => { for (const fn of [...h.listeners]) fn() }
beforeEach(() => {
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('navigator', { onLine: true })
  h.state.context = { verified: true, expires: Date.now() + 60000, principal: 'synthetic' }
  h.state.authRequired = false; h.state.rows = []; h.state.reconciling = []; h.open = true
  h.barrier.mockReset().mockResolvedValue(undefined)
  h.release.mockReset()
  h.admit.mockReset().mockResolvedValue(h.release)
  h.write.mockReset().mockResolvedValue(undefined)
  h.read.mockReset().mockResolvedValue({ ...task, ...schedule })
})
afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); h.listeners.clear() })

it('refuses offline/private-locked/unverified admission before any typed write', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  await expect(executeCalendarMove(move, principal)).rejects.toThrow('Kết nối mạng')
  vi.stubGlobal('navigator', { onLine: true }); h.open = false
  await expect(executeCalendarMove({ ...move, isPrivate: true }, principal)).rejects.toThrow('Mở khoá')
  h.open = true; h.state.context.verified = false
  expect(() => assertCalendarMoveAccess(false)).toThrow('Đăng nhập lại')
  expect(h.admit).not.toHaveBeenCalled()
})

it('preserves local outbox admission for the existing public offline move shortcut', async () => {
  vi.stubGlobal('navigator', { onLine: false })
  h.state.context.verified = false
  h.state.rows = [{ aggregate: 'task:own-task', principal: 'synthetic', state: 'pending' }]
  const onScheduleCommand = vi.fn()
  await expect(executeCalendarMove({ ...move, allowPublicOffline: true }, principal, { onScheduleCommand }))
    .rejects.toMatchObject({ waitForOutbox: true })
  expect(h.admit).toHaveBeenCalledExactlyOnceWith(task.id, {
    ...schedule, starts_on: null, expected_version: 4,
    expected_schedule: { ...before, starts_on: null, is_private: false, updated_at: null },
  }, expect.any(Function), onScheduleCommand)
  expect(h.read).not.toHaveBeenCalled()
  await expect(executeCalendarMove({ ...move, allowPublicOffline: true, isPrivate: true }, principal)).rejects.toThrow('Kết nối mạng')
  expect(h.admit).toHaveBeenCalledTimes(1)
})
it('retains existing same-object ordering by refusing the core barrier', async () => {
  h.barrier.mockRejectedValue(Error('Đối tượng còn thay đổi đang chờ.'))
  await expect(executeCalendarMove(move, principal)).rejects.toThrow('đang chờ')
  expect(h.admit).not.toHaveBeenCalled()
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
  expect(h.admit).not.toHaveBeenCalled()
})
it('requires canonical time after ACK instead of treating local acceptance as saved', async () => {
  await expect(executeCalendarMove(move, principal)).resolves.toEqual({ updatedAt: null, version: 4, undoEligible: false })
  expect(h.read).toHaveBeenCalledExactlyOnceWith('/api/tasks/own-task?task_contract=2', { cache: 'no-store' })
  h.read.mockResolvedValue({ ...task, ...schedule, due_precision: 'date', due_at: null })
  await expect(reconcileCalendarMove(move, principal)).rejects.toThrow('Lịch đã thay đổi')
})

it('copies one Task and new unchecked checklist identities through the existing create seam', async () => {
  const copyId = '019a0000-0000-7000-8000-000000000011'
  const original = {
    ...task, id: '019a0000-0000-7000-8000-000000000012', is_private: true,
    status: 'partial', title: 'Task gốc', body_md: 'Chi tiết', pinned: true, priority: 'p1',
    version: 4, items: [{ id: 'old', position: 0, content: 'Giữ', is_completed: true }],
  }
  h.read.mockReset().mockResolvedValueOnce(original).mockResolvedValueOnce({
    ...original, ...schedule, id: copyId, status: 'open', version: 1, items: [],
  })
  await expect(executeCalendarMove({
    ...move, id: original.id, isPrivate: true, expectedVersion: 4, copyId,
  },principal)).resolves.toEqual({ updatedAt: null, version: 1, undoEligible: false })
  expect(h.write).toHaveBeenCalledTimes(1)
  const [path, request] = h.write.mock.calls[0]
  expect(path).toBe('/api/tasks')
  expect(request.method).toBe('POST')
  const body = JSON.parse(request.body)
  expect(body).toMatchObject({
    id:copyId, copy_from:original.id, status:'open', pinned:true, title:original.title,
    body_md:original.body_md, is_private:true, items:['Giữ'], ...schedule,
  })
  expect(body.item_ids).toHaveLength(1)
  expect(body.item_ids[0]).not.toBe(original.items[0].id)
  expect(body).not.toHaveProperty('closed_at')
  expect(body).not.toHaveProperty('reminder')
  expect(original.items[0].is_completed).toBe(true)
})

it('binds Undo to the exact Task ACK, even when a later revision has the same schedule', async () => {
  const acknowledged = '2026-12-06T08:00:00Z'
  const later = '2026-12-06T09:00:00Z'
  h.admit.mockImplementation(async (_id, _body, onAck) => { onAck(acknowledged, 5); return h.release })
  h.read.mockResolvedValueOnce({ ...task, ...schedule, version: 6, updated_at: later })
  await expect(executeCalendarMove(move, principal)).resolves.toEqual({ updatedAt: later, version: 6, undoEligible: false })
  h.read.mockResolvedValueOnce({ ...task, ...schedule, version: 6, updated_at: acknowledged })
  await expect(executeCalendarMove(move, principal)).resolves.toEqual({ updatedAt: acknowledged, version: 6, undoEligible: false })
  h.read.mockResolvedValueOnce({ ...task, ...schedule, version: 5, updated_at: acknowledged })
  await expect(executeCalendarMove(move, principal)).resolves.toEqual({ updatedAt: acknowledged, version: 5, undoEligible: true })
  expect(h.release).toHaveBeenCalledTimes(3)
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
  expect(h.state.rows).toHaveLength(1); expect(h.admit).not.toHaveBeenCalled()
})

const annotationMove = {
  kind: 'annotation' as const,
  id: 'synthetic-range',
  isPrivate: false,
  expectedUpdatedAt: null,
  before: { starts_on: '2026-10-26', ends_on: '2026-10-28' },
  after: { starts_on: '2026-11-01', ends_on: '2026-11-03' },
}

it('holds an annotation when the PATCH response is lost and a range read does not prove its new dates', async () => {
  const previous = { id: annotationMove.id, is_private: false, ...annotationMove.before }
  h.read.mockReset()
    .mockRejectedValueOnce(Error('Lost response'))
    .mockResolvedValueOnce({ items: [previous] })
  await expect(executeCalendarMove(annotationMove, principal)).rejects.toBeInstanceOf(CalendarMoveUnconfirmed)
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
  expect(h.read).toHaveBeenLastCalledWith('/api/calendar/annotations?from=2026-11-01&to=2026-11-01', { cache: 'no-store' })
  h.read.mockResolvedValueOnce({ items: [{ ...previous, ...annotationMove.after }] })
  await expect(reconcileCalendarMove(annotationMove, principal)).resolves.toEqual({ updatedAt: null })
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
})

it('confirms a visible annotation outcome after lost ACK without issuing an Undo ticket', async () => {
  const previous = { id: annotationMove.id, is_private: false, ...annotationMove.before }
  h.read.mockReset().mockRejectedValueOnce(Error('Lost response'))
    .mockResolvedValueOnce({ items: [{ ...previous, ...annotationMove.after }] })
  await expect(executeCalendarMove(annotationMove, principal)).resolves.toEqual({ updatedAt: null, undoEligible: false })
  expect(h.read).toHaveBeenNthCalledWith(1, '/api/calendar/annotations/synthetic-range/schedule', {
    method: 'PATCH', body: JSON.stringify({
      ...annotationMove.after, expected_schedule: { ...annotationMove.before, is_private: false, updated_at: null },
    }),
  })
})

it('can retry an unknown annotation only after observing the exact predecessor', async () => {
  const previous = { id: annotationMove.id, is_private: false, ...annotationMove.before, updated_at: null }
  const next = { ...previous, ...annotationMove.after, updated_at: '2026-10-27T09:00:00Z' }
  const options = { retryUnknownAnnotation: true }
  h.read.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [{ ...previous, updated_at: next.updated_at }] })
  await expect(executeCalendarMove(annotationMove, principal, options)).rejects.toBeInstanceOf(CalendarMoveUnconfirmed)
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0)
  h.read.mockResolvedValueOnce({ items: [] }).mockRejectedValueOnce(Error('Cannot read predecessor'))
  await expect(executeCalendarMove(annotationMove, principal, options)).rejects.toBeInstanceOf(CalendarMoveUnconfirmed)
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0)
  h.read.mockResolvedValueOnce({ items: [next] })
  await expect(executeCalendarMove(annotationMove, principal, options)).resolves.toMatchObject({ undoEligible: false })
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(0)
  h.read.mockResolvedValueOnce({ items: [] }).mockResolvedValueOnce({ items: [previous] }).mockResolvedValueOnce(next)
  await expect(executeCalendarMove(annotationMove, principal, options)).resolves.toMatchObject({ undoEligible: true })
  expect(h.read.mock.calls.filter(([, init]) => init?.method === 'PATCH')).toHaveLength(1)
})
