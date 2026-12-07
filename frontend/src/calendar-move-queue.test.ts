import { expect, it, vi } from 'vitest'
import { CalendarMoveUnconfirmed, type CalendarMoveConfirmation, type CalendarMoveOperation } from './calendar-move'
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
  const promise = new Promise<CalendarMoveConfirmation>(done => { resolve = done })
  return { promise, resolve }
}

function setup() {
  const access = { principal: 'synthetic', privateOpen: true }
  let environmentChanged = () => {}
  const execute = vi.fn<(_operation: CalendarMoveOperation, _principal: string) => Promise<CalendarMoveConfirmation>>()
    .mockResolvedValue({ updatedAt: '2026-12-06T10:00:00Z', undoEligible: true })
  const verify = vi.fn<(_operation: CalendarMoveOperation, _principal: string) => Promise<string | null>>().mockResolvedValue(null)
  const saved = vi.fn<(_undo?: { run: () => void; release: () => void }) => void>()
  const hasOutboxWork = vi.fn(() => false)
  const failed = vi.fn()
  const privateDraftDropped = vi.fn()
  const queue = createCalendarMoveQueue({
    access: () => access, execute, reconcile: verify, saved, hasOutboxWork, failed,
    refresh: vi.fn(), unconfirmed: vi.fn(), privateDraftDropped,
    watch: callback => {
      environmentChanged = callback
      return () => { environmentChanged = () => {} }
    },
  })
  return { queue, execute, verify, saved, hasOutboxWork, failed, access, privateDraftDropped,
    environmentChanged: () => environmentChanged() }
}

it('accepts a different item during an unknown ACK and coalesces the same item until its existing outbox settles', async () => {
  const { queue, execute, verify, saved, hasOutboxWork, environmentChanged } = setup()
  hasOutboxWork.mockReturnValue(true)
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed(true))
  verify.mockRejectedValue(new CalendarMoveUnconfirmed(true))
  const first = task('a', '06', '07')
  await queue.submit(first, 'synthetic')
  await queue.submit(task('a', '06', '08'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  expect(queue.status('task', 'a')).toMatchObject({ canCheck: true, message: expect.stringContaining('ngày chuyển tiếp') })
  expect(saved).not.toHaveBeenCalled()

  const other = task('b', '06', '10')
  await queue.submit(other, 'synthetic')
  expect(execute.mock.calls.map(([op]) => op)).toEqual([first, other])
  expect(saved).toHaveBeenCalledTimes(1)

  hasOutboxWork.mockReturnValue(false)
  verify.mockResolvedValue(null)
  environmentChanged()
  await vi.waitFor(() => expect(queue.pending()[0].confirmationSource).toMatchObject({ due_on: '2026-12-07' }))
  expect(execute).toHaveBeenCalledTimes(2)
  await queue.confirm('task', 'a')
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  expect(execute.mock.calls.map(([op]) => op)).toEqual([first, other, task('a', '07', '09')])
  expect(queue.status('task', 'a')).toBeUndefined()
})

it('does not send 7→9 or offer Undo when another writer made 6→7 already current', async () => {
  const { queue, execute, saved, verify } = setup()
  const revision = '2026-12-06T12:00:00Z'
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise)
  const moving = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  first.resolve({ updatedAt: revision, undoEligible: false })
  await moving
  expect(execute).toHaveBeenCalledTimes(1)
  expect(saved.mock.calls.every(([undo]) => undo === undefined)).toBe(true)
  expect(queue.pending()[0]).toMatchObject({
    destination: { due_on: '2026-12-09' }, confirmationSource: { due_on: '2026-12-07' },
  })
  const newerRevision = '2026-12-06T12:01:00Z'
  verify.mockResolvedValue(newerRevision)
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenCalledTimes(1)
  await queue.confirm('task', 'a')
  expect(execute).toHaveBeenLastCalledWith({ ...task('a', '07', '09'), expectedUpdatedAt: newerRevision }, 'synthetic')
})

it('automatically sends the latest queued destination after the predecessor receives an exact write ACK', async () => {
  const { queue, execute, saved, verify } = setup()
  const stamp = '2026-12-06T11:30:00Z'
  const first = pendingConfirmation()
  execute.mockReturnValueOnce(first.promise)
  const moving = queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '08'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  first.resolve({ updatedAt: stamp, undoEligible: true })
  await moving
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
  expect(execute).toHaveBeenCalledTimes(2)
  expect(execute).toHaveBeenLastCalledWith({ ...task('a', '07', '09'), expectedUpdatedAt: stamp }, 'synthetic')
  expect(verify).not.toHaveBeenCalled()
})

it('checks each unknown annotation without reissuing it or admitting a newer move too early', async () => {
  const { queue, execute, verify, saved } = setup()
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
  expect(saved).not.toHaveBeenCalled()
  expect(execute).toHaveBeenCalledTimes(1)
  queue.check('annotation', 'range')
  await vi.waitFor(() => expect(queue.pending()[0].confirmationSource).toEqual(first.after))
  expect(execute).toHaveBeenCalledTimes(1)
  expect(saved).not.toHaveBeenCalled()
  await queue.confirm('annotation', 'range')
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(1))
  expect(verify).toHaveBeenLastCalledWith(first, 'synthetic')
  expect(execute).toHaveBeenLastCalledWith({ ...last, before: first.after }, 'synthetic')
})

it('revokes the old Undo when a newer move starts, and reverses only the last confirmed position', async () => {
  const { queue, execute, saved, failed } = setup()
  await queue.submit(task('a', '06', '07'), 'synthetic')
  const oldUndo = saved.mock.calls[0][0]!
  await queue.submit(task('a', '07', '09'), 'synthetic')
  oldUndo.run()
  expect(failed).toHaveBeenCalledTimes(1)
  expect(execute).toHaveBeenCalledTimes(2)
  saved.mock.calls[1][0]!.run()
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(3))
  expect(execute).toHaveBeenLastCalledWith({
    ...task('a', '09', '07'), expectedUpdatedAt: '2026-12-06T10:00:00Z', allowPublicOffline: false,
  }, 'synthetic')
  expect(saved).toHaveBeenLastCalledWith()
})

it('purges the private in-session intent on lock and discards a late readback', async () => {
  const { queue, execute, verify, saved, access, hasOutboxWork, privateDraftDropped, environmentChanged } = setup()
  const first = { ...task('private', '06', '07'), isPrivate: true }
  hasOutboxWork.mockReturnValue(true)
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed(true))
  let complete: () => void = () => {}
  verify.mockImplementation(() => new Promise<null>(resolve => { complete = () => resolve(null) }))
  await queue.submit(first, 'synthetic')
  await queue.submit({ ...task('private', '06', '09'), isPrivate: true }, 'synthetic')
  access.privateOpen = false
  environmentChanged()
  complete()
  await vi.waitFor(() => expect(queue.status('task', 'private')).toBeUndefined())
  expect(execute).toHaveBeenCalledTimes(1)
  expect(saved).not.toHaveBeenCalled()
  expect(privateDraftDropped.mock.calls).toEqual([['unsent']])
  environmentChanged()
  expect(privateDraftDropped).toHaveBeenCalledTimes(1)
})

it.each([true, false])('reports an uncertain private follow-up when the lease closes during saving (lock event: %s)', async (notify) => {
  const { queue, execute, saved, failed, access, privateDraftDropped, environmentChanged } = setup()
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
  await vi.waitFor(() => expect(privateDraftDropped.mock.calls).toEqual([['uncertain']]))
  environmentChanged()
  expect(queue.pending()).toEqual([])
  expect(queue.hasUnsaved()).toBe(false)
  expect(saved).not.toHaveBeenCalled()
  expect(failed).not.toHaveBeenCalled()
  expect(privateDraftDropped).toHaveBeenCalledTimes(1)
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
  verify.mockResolvedValueOnce('2026-12-06T12:00:00Z')
  queue.check('task', 'a')
  await vi.waitFor(() => expect(queue.hasUnsaved()).toBe(false))
  expect(execute).toHaveBeenCalledTimes(1)
})

it('retains a failed follow-up for retry and uses only the checked predecessor revision', async () => {
  const { queue, execute, verify, failed } = setup()
  const stamp = '2026-12-06T12:00:00Z'
  execute.mockRejectedValueOnce(new CalendarMoveUnconfirmed())
    .mockRejectedValueOnce(Error('Không lưu được cục bộ'))
  verify.mockResolvedValue(stamp)
  await queue.submit(task('a', '06', '07'), 'synthetic')
  await queue.submit(task('a', '07', '09'), 'synthetic')
  await vi.waitFor(() => expect(queue.pending()[0].confirmationSource).toMatchObject({ due_on: '2026-12-07' }))
  await queue.confirm('task', 'a')
  await vi.waitFor(() => expect(failed).toHaveBeenCalled())
  expect(queue.hasUnsaved()).toBe(true)
  expect(queue.pending()[0]).toMatchObject({ blocked: true, destination: { due_on: '2026-12-09' } })
  queue.check('task', 'a')
  await vi.waitFor(() => expect(queue.hasUnsaved()).toBe(false))
  expect(execute).toHaveBeenLastCalledWith({ ...task('a', '07', '09'), expectedUpdatedAt: stamp }, 'synthetic')
})
