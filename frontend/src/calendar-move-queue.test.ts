import { afterEach, expect, it, vi } from 'vitest'
import {
  CalendarMoveUnconfirmed, planCalendarMove, type CalendarMoveConfirmation, type CalendarMoveExecution,
  type CalendarMoveOperation, type CalendarMoveRevision,
} from './calendar-move'
import type { CalendarTask, DayAnnotation } from './calendar-scroll'
import { createCalendarMoveQueue } from './calendar-move-queue'

function task(id: string, before: string, after: string): CalendarMoveOperation {
  return {
    kind: 'task', id, isPrivate: false, expectedUpdatedAt: null,
    before: { due_precision: 'date', due_on: `2026-12-${before}`, due_at: null },
    after: { due_precision: 'date', due_on: `2026-12-${after}`, due_at: null },
  }
}

function pendingConfirmation() {
  let resolve!: (value: CalendarMoveConfirmation) => void
  let reject!: (error: Error) => void
  const promise = new Promise<CalendarMoveConfirmation>((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function setup() {
  const maskedTasks = new Set<string>()
  const versions = new Map<string, number>()
  const access = { principal: 'synthetic', privateOpen: true, maskedTasks, taskVersion: (id: string) => versions.get(id) }
  let environmentChanged = () => {}
  const execute = vi.fn<(_operation: CalendarMoveOperation, _principal: string, _options: CalendarMoveExecution) => Promise<CalendarMoveConfirmation>>()
    .mockResolvedValue({ updatedAt: '2026-12-06T10:00:00Z', version: 2, undoEligible: true })
  const verify = vi.fn<(_operation: CalendarMoveOperation, _principal: string) => Promise<CalendarMoveRevision>>()
    .mockResolvedValue({ updatedAt: null })
  const hasOutboxWork = vi.fn(() => false)
  const queue = createCalendarMoveQueue({
    access: () => access, execute, reconcile: verify, hasOutboxWork,
    refresh: vi.fn(),
    watch: callback => {
      environmentChanged = callback
      return () => { environmentChanged = () => {} }
    },
  })
  return { queue, execute, verify, hasOutboxWork, access, maskedTasks, versions,
    environmentChanged: () => environmentChanged() }
}

afterEach(() => vi.useRealTimers())

it('accepts a different item during an unknown ACK and coalesces the same item until its existing outbox settles', async () => {
  const { queue, execute, verify, hasOutboxWork, environmentChanged } = setup()
  hasOutboxWork.mockReturnValue(true)
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed(true))
  verify.mockRejectedValue(new CalendarMoveUnconfirmed(true))
  const first = task('a', '06', '07')
  await queue.submit(first, 'synthetic')
  await queue.submit(task('a', '06', '08'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  expect(queue.status('task', 'a')).toMatchObject({ canCheck: true, message: expect.stringContaining('ngày chuyển tiếp') })
  expect(queue.notices()).toEqual([])

  const other = task('b', '06', '10')
  await queue.submit(other, 'synthetic')
  expect(execute.mock.calls.map(([op]) => op)).toEqual([first, other])
  expect(queue.notices().map(notice => notice.id)).toEqual(['task:b'])

  hasOutboxWork.mockReturnValue(false)
  verify.mockResolvedValue({ updatedAt: null, version: 3 })
  environmentChanged()
  await vi.waitFor(() => expect(queue.pending()[0].confirmationSource).toMatchObject({ due_on: '2026-12-07' }))
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute.mock.calls.map(([op]) => op)).toEqual([first, other])
  expect(queue.notices().map(notice => notice.id)).toEqual(['task:b'])
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '07', '09'), expectedVersion: 3,
  }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
})

it('does not send 7→9 or offer Undo when another writer made 6→7 already current', async () => {
  const { queue, execute, verify } = setup()
  const revision = '2026-12-06T12:00:00Z'
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise)
  const moving = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  first.resolve({ updatedAt: revision, version: 2, undoEligible: false })
  await moving
  expect(execute).toHaveBeenCalledTimes(1)
  expect(queue.notices()).toEqual([])
  expect(queue.pending()[0]).toMatchObject({
    destination: { due_on: '2026-12-09' }, confirmationSource: { due_on: '2026-12-07' },
  })
  // The dates and timestamp can match while the aggregate version advances.
  verify.mockResolvedValue({ updatedAt: revision, version: 3 })
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenCalledTimes(1)
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '07', '09'), expectedUpdatedAt: revision, expectedVersion: 3,
  }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
})

it('automatically sends the latest queued destination after the predecessor receives an exact write ACK', async () => {
  const { queue, execute, verify } = setup()
  const stamp = '2026-12-06T11:30:00Z'
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise)
  const moving = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '08'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  first.resolve({ updatedAt: stamp, version: 4, undoEligible: true })
  await moving
  await vi.waitFor(() => expect(queue.notices()).toHaveLength(1))
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '07', '09'), expectedUpdatedAt: stamp, expectedVersion: 4,
  }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
  expect(verify).not.toHaveBeenCalled()
})

it('checks each unknown annotation without reissuing it or admitting a newer move too early', async () => {
  const { queue, execute, verify } = setup()
  const first: CalendarMoveOperation = {
    kind: 'annotation', id: 'range', isPrivate: false, expectedUpdatedAt: null,
    before: { starts_on: '2026-12-06', ends_on: '2026-12-08' },
    after: { starts_on: '2026-12-08', ends_on: '2026-12-10' },
  }
  const last = { ...first, after: { starts_on: '2026-12-09', ends_on: '2026-12-11' } }
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed())
  verify.mockRejectedValueOnce(new CalendarMoveUnconfirmed())
  await queue.submit(first, 'synthetic')
  await queue.submit(last, 'synthetic')
  expect(queue.notices()).toEqual([])
  expect(execute).toHaveBeenCalledTimes(1)
  queue.check('annotation', 'range')
  await vi.waitFor(() => expect(queue.pending()[0].confirmationSource).toEqual(first.after))
  expect(execute).toHaveBeenCalledTimes(1)
  expect(queue.notices()).toEqual([])
  await queue.confirm('annotation', 'range')
  await vi.waitFor(() => expect(queue.notices()).toHaveLength(1))
  expect(verify).toHaveBeenLastCalledWith(first, 'synthetic')
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenLastCalledWith({ ...last, before: first.after }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
})

it.each([
  { change: 'privacy edit', isPrivate: false, savedPrivacy: true },
  { change: 'delete', isPrivate: true, savedPrivacy: undefined },
])('drops the successor after an annotation $change and ignores late readback', async ({ isPrivate, savedPrivacy }) => {
  const { queue, execute, verify } = setup()
  const source: CalendarMoveOperation = {
    kind: 'annotation', id: 'synthetic-private-id', isPrivate, label: 'Synthetic private label', expectedUpdatedAt: null,
    before: { starts_on: '2026-12-06', ends_on: '2026-12-08' },
    after: { starts_on: '2026-12-08', ends_on: '2026-12-10' },
  }
  const readback = pendingConfirmation()
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed())
  verify.mockReturnValueOnce(readback.promise)
  await queue.submit(source, 'synthetic')
  await queue.submit({ ...source, after: { starts_on: '2026-12-09', ends_on: '2026-12-11' } }, 'synthetic')
  expect(verify).toHaveBeenCalledExactlyOnceWith(source, 'synthetic')
  expect(queue.pending()[0]).toMatchObject({ queued: true })
  expect(queue.hasUnsaved()).toBe(true)

  queue.annotationEdited(source.id, isPrivate)
  expect(queue.hasUnsaved()).toBe(true)
  queue.annotationEdited(source.id, savedPrivacy)
  expect(queue.pending()).toEqual([])
  expect(queue.hasUnsaved()).toBe(false)
  expect(queue.notices()).toEqual([expect.objectContaining({
    tone: 'status',
    message: 'Đã bỏ đích chuyển chưa gửi. Lần chuyển đã gửi trước đó vẫn có thể hoàn tất.',
    label: undefined, destination: undefined, undo: undefined,
  })])
  expect(JSON.stringify(queue.notices())).not.toContain(source.id)
  const revision = queue.getRevision()

  readback.resolve({ updatedAt: '2026-12-06T11:30:00Z', undoEligible: false })
  await readback.promise
  expect(queue.getRevision()).toBe(revision)
  expect(queue.pending()).toEqual([])
  expect(queue.hasUnsaved()).toBe(false)
  expect(execute).toHaveBeenCalledTimes(1)
})

it('revokes the old Undo when a newer move starts, and reverses only the last confirmed position', async () => {
  const { queue, execute } = setup()
  await queue.submit(task('a', '06', '07'), 'synthetic')
  const old = queue.notices()[0]
  await queue.submit(task('a', '07', '09'), 'synthetic')
  old.undo!()
  old.dismiss()
  expect(execute).toHaveBeenCalledTimes(2)
  queue.notices()[0].undo!()
  await vi.waitFor(() => expect(queue.notices()[0]?.message).toBe('Đã hoàn tác'))
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '09', '07'), expectedUpdatedAt: '2026-12-06T10:00:00Z', expectedVersion: 2, allowPublicOffline: false,
  }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
  expect(queue.notices()[0].undo).toBeUndefined()
})

it('purges the private in-session intent on lock and discards a late readback', async () => {
  const { queue, execute, verify, access, hasOutboxWork, environmentChanged } = setup()
  const first = { ...task('private', '06', '07'), isPrivate: true }
  hasOutboxWork.mockReturnValue(true)
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed(true))
  let complete: () => void = () => {}
  verify.mockImplementation(() => new Promise(resolve => { complete = () => resolve({ updatedAt: null }) }))
  await queue.submit(first, 'synthetic')
  await queue.submit({ ...task('private', '06', '09'), isPrivate: true }, 'synthetic')
  access.privateOpen = false
  environmentChanged()
  complete()
  await vi.waitFor(() => expect(queue.status('task', 'private')).toBeUndefined())
  expect(execute).toHaveBeenCalledTimes(1)
  expect(queue.notices()).toEqual([expect.objectContaining({
    message: 'Đã bỏ đích chuyển chưa gửi khi khóa riêng tư.', undo: undefined, label: undefined, destination: undefined,
  })])
  environmentChanged()
  expect(queue.notices()).toHaveLength(1)
})

it.each([true, false])('reports an uncertain private follow-up when the lease closes during saving (lock event: %s)', async (notify) => {
  const { queue, execute, access, environmentChanged } = setup()
  const first = pendingConfirmation()
  const followUp = pendingConfirmation()
  const stamp = '2026-12-06T11:30:00Z'
  execute.mockReturnValueOnce(first.promise).mockReturnValueOnce(followUp.promise)
  const moving = queue.submit({ ...task('private', '06', '07'), isPrivate: true }, 'synthetic')
  await queue.submit({ ...task('private', '07', '09'), isPrivate: true }, 'synthetic')
  first.resolve({ updatedAt: stamp, undoEligible: true })
  await moving
  expect(execute).toHaveBeenCalledTimes(2)
  expect(queue.pending()[0]).toMatchObject({ queued: false })

  access.privateOpen = false
  if (notify) environmentChanged()
  followUp.resolve({ updatedAt: '2026-12-06T11:31:00Z', undoEligible: true })
  await vi.waitFor(() => expect(queue.notices()).toEqual([expect.objectContaining({
    message: expect.stringContaining('Chưa rõ lần chuyển đã lưu hay chưa'), undo: undefined, label: undefined, destination: undefined,
  })]))
  environmentChanged()
  expect(queue.pending()).toEqual([])
  expect(queue.hasUnsaved()).toBe(false)
  expect(queue.notices()).toHaveLength(1)
})

it('cancels the queued destination when the latest choice is already in flight', async () => {
  const { queue, execute, verify } = setup()
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed())
  verify.mockRejectedValue(new CalendarMoveUnconfirmed())
  await queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '06', '09'), 'synthetic')
  await queue.submit(task('a', '07', '07'), 'synthetic')
  expect(queue.pending()[0]).toMatchObject({ destination: { due_on: '2026-12-07' }, queued: false })
  expect(queue.hasUnsaved()).toBe(true)
  verify.mockResolvedValueOnce({ updatedAt: '2026-12-06T12:00:00Z' })
  queue.check('task', 'a')
  await vi.waitFor(() => expect(queue.hasUnsaved()).toBe(false))
  expect(execute).toHaveBeenCalledTimes(1)
})

it('retains a failed follow-up for retry with the exact acknowledged predecessor revision', async () => {
  const { queue, execute } = setup()
  const stamp = '2026-12-06T12:00:00Z'
  let acknowledge!: (receipt: CalendarMoveConfirmation) => void
  execute.mockImplementationOnce(() => new Promise(resolve => { acknowledge = resolve }))
    .mockRejectedValueOnce(Error('Không lưu được cục bộ'))
  const first = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  acknowledge({ updatedAt: stamp, version: 3, undoEligible: true })
  await first
  await vi.waitFor(() => expect(queue.pending()[0]?.error).toBe('Không lưu được cục bộ'))
  expect(queue.hasUnsaved()).toBe(true)
  expect(queue.pending()[0]).toMatchObject({ blocked: true, destination: { due_on: '2026-12-09' } })
  queue.check('task', 'a')
  await vi.waitFor(() => expect(queue.hasUnsaved()).toBe(false))
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '07', '09'), expectedUpdatedAt: stamp, expectedVersion: 3,
  }, 'synthetic', expect.objectContaining({ retryUnknownAnnotation: false }))
})

it('keeps the latest destination behind confirm even when a new drag arrives after readback', async () => {
  const { queue, execute, verify } = setup()
  const result = pendingConfirmation()
  execute.mockReturnValueOnce(result.promise)
  const first = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '08'), 'synthetic')
  result.resolve({ updatedAt: '2026-12-06T11:30:00Z', version: 2, undoEligible: false })
  await first
  await queue.submit(task('a', '07', '09'), 'synthetic')
  expect(execute).toHaveBeenCalledTimes(1)
  expect(queue.pending()[0]).toMatchObject({
    confirmationSource: { due_on: '2026-12-07' }, destination: { due_on: '2026-12-09' },
  })
  verify.mockResolvedValue({ updatedAt: '2026-12-06T11:30:00Z', version: 2 })
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '07', '09'), expectedUpdatedAt: '2026-12-06T11:30:00Z', expectedVersion: 2,
  }, 'synthetic', expect.any(Object))
})

it('revokes time-bounded, private, superseded and other-principal Undo actions', async () => {
  vi.useFakeTimers()
  const { queue, execute, access, maskedTasks, versions, environmentChanged } = setup()
  for (const id of ['expired', 'edited', 'private', 'public-to-private', 'owner']) {
    await queue.submit({ ...task(id, '06', '07'), isPrivate: id === 'private', label: 'synthetic canary' }, 'synthetic')
  }
  const undo = new Map(queue.notices().map(notice => [notice.id, notice.undo!]))
  access.privateOpen = false
  maskedTasks.add('public-to-private')
  versions.set('edited', 3)
  environmentChanged()
  expect(queue.notices().map(notice => [notice.id, Boolean(notice.undo)])).toEqual([
    ['task:expired', true], ['task:edited', false], ['task:owner', true],
  ])
  for (const id of ['edited', 'private', 'public-to-private']) undo.get('task:' + id)!()
  access.principal = 'different-synthetic'
  environmentChanged()
  undo.get('task:owner')!()
  expect(queue.notices()).toEqual([])
  access.principal = 'synthetic'
  await queue.submit(task('expired', '06', '07'), 'synthetic')
  const expiringUndo = queue.notices()[0].undo!
  await vi.advanceTimersByTimeAsync(8000)
  expiringUndo()
  expect(queue.notices()).toEqual([])
  expect(execute).toHaveBeenCalledTimes(6)
  expect(queue.hasUnsaved()).toBe(false)
})

it('links only the issued schedule command while keeping drag and picker errors on their surfaces', async () => {
  const { queue, execute } = setup()
  const error = Error('Ngày mẫu bị từ chối')
  execute.mockImplementation(async (_operation, _principal, options) => {
    options.onScheduleCommand?.('exact-write')
    expect(queue.pending()[0].commandId).toBe('exact-write')
    throw error
  })
  await expect(queue.submit(task('picker', '06', '07'), 'synthetic')).rejects.toThrow(error)
  expect(queue.notices()).toEqual([])
  await queue.submit(task('drag', '06', '07'), 'synthetic', { reportToOutbox: true })
  expect(queue.notices()[0]).toMatchObject({ commandId: 'exact-write', tone: 'error', message: error.message, undo: undefined })
  expect(queue.hasUnsaved()).toBe(false)
  queue.notices()[0].dismiss()
  expect(queue.notices()).toEqual([])
})

it.each(['task', 'annotation'] as const)('keeps successive K1 extensions on both sides of a stale %s', async kind => {
  const { queue, execute, verify } = setup()
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise)
  const source = { id: 'range', is_private: false, updated_at: '2026-12-06T09:00:00Z' }
  const target = kind === 'task'
    ? { kind, item: { ...source, title: 'Task synthetic', version: 1,
      due_precision: 'date', due_on: '2026-12-13', due_at: null } as CalendarTask, grabbedDay: '2026-12-13', intent: 'extend' } as const
    : { kind, item: { ...source, label: 'Dấu synthetic', starts_on: '2026-12-13',
      ends_on: '2026-12-13' } as DayAnnotation, grabbedDay: '2026-12-13', intent: 'extend' } as const
  const drop = (day: string) => planCalendarMove(target, day)
  const firstWrite = queue.submit(drop('2026-12-10'), 'synthetic')
  await queue.submit(drop('2026-12-15'), 'synthetic')
  await queue.submit(drop('2026-12-09'), 'synthetic')
  await queue.submit(drop('2026-12-14'), 'synthetic') // Already covered by the pending successor.
  expect(queue.extensionRange(drop('2026-12-13'), 'synthetic')).toEqual({ starts_on: '2026-12-09', ends_on: '2026-12-15' })
  expect(execute).toHaveBeenCalledTimes(1)
  first.resolve({ updatedAt: '2026-12-06T10:00:00Z', version: 2, undoEligible: true })
  execute.mockResolvedValueOnce({ updatedAt: '2026-12-06T11:00:00Z', version: 3, undoEligible: true })
  await firstWrite
  await vi.waitFor(() => expect(queue.pending()).toEqual([]))
  const receipt = execute.mock.calls[1][0]
  expect(receipt).toMatchObject({
    expectedUpdatedAt: '2026-12-06T10:00:00Z',
    before: { starts_on: '2026-12-10', [kind === 'task' ? 'due_on' : 'ends_on']: '2026-12-13' },
    after: { starts_on: '2026-12-09', [kind === 'task' ? 'due_on' : 'ends_on']: '2026-12-15' },
  })
  if (receipt.kind === 'task') expect(receipt.expectedVersion).toBe(2)
  expect(queue.extensionRange(drop('2026-12-13'), 'synthetic')).toEqual({ starts_on: '2026-12-09', ends_on: '2026-12-15' })
  verify.mockResolvedValueOnce({ updatedAt: '2026-12-06T11:00:00Z', version: 3 })
  await queue.submit(drop('2026-12-14'), 'synthetic')
  expect(execute).toHaveBeenCalledTimes(2)
  await queue.submit(drop('2026-12-17'), 'synthetic')
  expect(execute.mock.calls[2][0]).toMatchObject({
    expectedUpdatedAt: '2026-12-06T11:00:00Z',
    before: { starts_on: '2026-12-09', [kind === 'task' ? 'due_on' : 'ends_on']: '2026-12-15' },
    after: { starts_on: '2026-12-09', [kind === 'task' ? 'due_on' : 'ends_on']: '2026-12-17' },
  })
})

const firstUpdate = '2026-12-07T08:00:00.000001Z'
const secondUpdate = '2026-12-07T08:00:00.000002Z'
const thirdUpdate = '2026-12-07T08:00:00.000003Z'

function extensionFixture(kind: 'task' | 'annotation') {
  const task = {
    id: 'k1-review', is_private: false, updated_at: firstUpdate, title: 'Task synthetic', version: 1,
    due_precision: 'date', due_on: '2026-12-13', due_at: null, starts_on: null,
  } as CalendarTask
  const annotation = {
    id: task.id, label: 'Dấu synthetic', is_private: false, updated_at: firstUpdate,
    starts_on: '2026-12-13', ends_on: '2026-12-13',
  } as DayAnnotation
  const target = kind === 'task' ? { kind, item: task } as const : { kind, item: annotation } as const
  const end = kind === 'task' ? 'due_on' : 'ends_on'
  function drop(day: string, newer = false) {
    const intent = { intent: 'extend', grabbedDay: '2026-12-13' } as const
    if (!newer) return planCalendarMove({ ...target, ...intent }, day)
    return target.kind === 'task'
      ? planCalendarMove({ ...target, ...intent, item: { ...task, updated_at: thirdUpdate, version: 3 } }, day)
      : planCalendarMove({ ...target, ...intent, item: { ...annotation, updated_at: thirdUpdate } }, day)
  }
  return { id: task.id, end, drop, revision2: { updatedAt: secondUpdate, version: 2, undoEligible: true } }
}

it.each(['task', 'annotation'] as const)('holds a blocked %s extension until its retained destination is handled', async kind => {
  const { queue, execute } = setup()
  const { id, end, drop, revision2 } = extensionFixture(kind)
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise).mockRejectedValueOnce(Error('Không gửi được đích nối tiếp.'))
  const predecessor = queue.submit(drop('2026-12-10'), 'synthetic')
  await queue.submit(drop('2026-12-09'), 'synthetic')
  await queue.submit(drop('2026-12-15'), 'synthetic')
  first.resolve(revision2)
  await predecessor
  await vi.waitFor(() => expect(queue.pending()[0]?.blocked).toBe(true))
  const expectedDraft = { blocked: true, destination: { starts_on: '2026-12-09', [end]: '2026-12-15' } }
  expect(queue.pending()[0]).toMatchObject(expectedDraft)
  await expect(queue.submit(drop('2026-12-16'), 'synthetic')).rejects.toThrow(/hàng đợi/i)
  expect(queue.pending()[0]).toMatchObject(expectedDraft)
  expect(execute).toHaveBeenCalledTimes(2)

  queue.dismiss(kind, id)
  await queue.submit(drop('2026-12-16'), 'synthetic')
  expect(execute.mock.calls[2][0]).toMatchObject({
    before: { starts_on: '2026-12-10', [end]: '2026-12-13' },
    after: { starts_on: '2026-12-10', [end]: '2026-12-16' },
    expectedUpdatedAt: secondUpdate,
    ...(kind === 'task' ? { expectedVersion: 2 } : {}),
  })
})

it.each(['task', 'annotation'] as const)('uses the observed newer %s revision to invalidate an older range receipt', async kind => {
  const { queue, execute, verify } = setup()
  const { id, end, drop, revision2 } = extensionFixture(kind)
  execute.mockResolvedValueOnce(revision2)
  await queue.submit(drop('2026-12-10'), 'synthetic')
  // The real item shrank back to one day in revision 3, then a delayed query shows revision 1.
  queue.observeCalendarItem(kind, { id, is_private: false, updated_at: thirdUpdate, version: 3 }, 'synthetic')
  queue.observeCalendarItem(kind, { id, is_private: false, updated_at: firstUpdate, version: 1 }, 'synthetic')
  execute.mockRejectedValueOnce(Error('Lịch đã thay đổi.'))
  await expect(queue.submit(drop('2026-12-11'), 'synthetic')).rejects.toThrow('Lịch đã thay đổi.')
  expect(verify).not.toHaveBeenCalled()
  expect(execute.mock.calls[1][0]).toMatchObject({
    before: { [end]: '2026-12-13' }, after: { starts_on: '2026-12-11', [end]: '2026-12-13' },
    expectedUpdatedAt: firstUpdate, ...(kind === 'task' ? { expectedVersion: 1 } : {}),
  })
  await queue.submit(drop('2026-12-11', true), 'synthetic')
  expect(execute.mock.calls[2][0]).toMatchObject({
    before: { [end]: '2026-12-13' }, after: { starts_on: '2026-12-11', [end]: '2026-12-13' },
    expectedUpdatedAt: thirdUpdate, ...(kind === 'task' ? { expectedVersion: 3 } : {}),
  })
})

it.each(['task', 'annotation'] as const)('verifies whether a stale %s drag outside the displayed range is really a no-op', async kind => {
  const { queue, execute, verify } = setup()
  const { end, drop, revision2 } = extensionFixture(kind)
  execute.mockResolvedValueOnce(revision2)
  await queue.submit(drop('2026-12-10'), 'synthetic')
  verify.mockResolvedValueOnce(revision2).mockRejectedValueOnce(Error('Lịch thực tế đã thu hẹp.'))
  await queue.submit(drop('2026-12-11'), 'synthetic')
  expect(execute).toHaveBeenCalledTimes(1)
  expect(verify).toHaveBeenCalledTimes(1)
  expect(verify.mock.calls[0][0]).toMatchObject({ after: { starts_on: '2026-12-10', [end]: '2026-12-13' } })
  await expect(queue.submit(drop('2026-12-12'), 'synthetic')).rejects.toThrow(/lịch/i)
  expect(execute).toHaveBeenCalledTimes(1)
})

it.each([
  ['task', 'rejects'],
  ['task', 'resolves'],
  ['annotation', 'rejects'],
  ['annotation', 'resolves'],
] as const)('keeps the latest %s Undo when a superseded covered extension read %s', async (kind, settles) => {
  const { queue, execute, verify } = setup()
  const { end, drop, revision2 } = extensionFixture(kind)
  const firstRange = { starts_on: '2026-12-10', [end]: '2026-12-13' }
  const latestRange = { ...firstRange, [end]: '2026-12-16' }
  const revision3 = { updatedAt: thirdUpdate, version: 3, undoEligible: true }
  execute.mockResolvedValueOnce(revision2).mockResolvedValueOnce(revision3)
  await queue.submit(drop('2026-12-10'), 'synthetic')
  const previousRead = pendingConfirmation()
  verify.mockReturnValueOnce(previousRead.promise)
  const covered = queue.submit(drop('2026-12-11'), 'synthetic', { reportToOutbox: true })
  expect(verify).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ after: expect.objectContaining(firstRange) }), 'synthetic')

  await queue.submit(drop('2026-12-16'), 'synthetic', { reportToOutbox: true })
  const result = {
    tone: 'success', message: 'Đã chuyển ngày',
    destination: expect.objectContaining(latestRange), undo: expect.any(Function),
  }
  expect(queue.notices()).toEqual([expect.objectContaining(result)])
  if (settles === 'rejects') previousRead.reject(Error('Lượt đọc cũ thất bại.'))
  else previousRead.resolve(revision2)
  await covered

  expect(queue.notices()).toEqual([expect.objectContaining(result)])
  expect(execute).toHaveBeenCalledTimes(2)
  queue.notices()[0].undo?.()
  expect(execute.mock.calls[2][0]).toMatchObject({
    before: latestRange, after: firstRange, expectedUpdatedAt: thirdUpdate,
    ...(kind === 'task' ? { expectedVersion: 3 } : {}),
  })
})

it.each(['task', 'annotation'] as const)('drops an old %s read after Private locks and reopens', async kind => {
  const { queue, execute, verify, access, environmentChanged } = setup()
  const { drop, revision2 } = extensionFixture(kind)
  execute.mockResolvedValueOnce(revision2)
  await queue.submit({ ...drop('2026-12-10'), isPrivate: true }, 'synthetic')
  const previousRead = pendingConfirmation()
  verify.mockReturnValueOnce(previousRead.promise)
  const covered = queue.submit({ ...drop('2026-12-11'), isPrivate: true }, 'synthetic', { reportToOutbox: true })
  expect(verify).toHaveBeenCalledTimes(1)
  access.privateOpen = false
  environmentChanged()
  access.privateOpen = true
  environmentChanged()
  previousRead.reject(Error('Lượt đọc bị chặn khi khóa.'))
  await covered
  expect(queue.notices()).toEqual([])
  expect(execute).toHaveBeenCalledTimes(1)
})
