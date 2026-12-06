import { expect, it, vi } from 'vitest'
import { CalendarMoveUnconfirmed, type CalendarMoveConfirmation, type CalendarMoveOperation } from './calendar-move'
import { createCalendarMoveQueue } from './calendar-move-queue'

function task(id: string, before: string, after: string): CalendarMoveOperation {
  return {
    kind: 'task', id, isPrivate: false,
    before: { due_precision: 'date', due_on: `2026-12-${before}`, due_at: null },
    after: { due_precision: 'date', due_on: `2026-12-${after}`, due_at: null },
  }
}

function setup() {
  const access = { principal: 'synthetic', privateOpen: true }
  let environmentChanged = () => {}
  const execute = vi.fn<(_operation: CalendarMoveOperation, _principal: string) => Promise<CalendarMoveConfirmation | undefined>>()
    .mockResolvedValue({ updatedAt: null })
  const verify = vi.fn<(_operation: CalendarMoveOperation, _principal: string) => Promise<string | null>>().mockResolvedValue(null)
  const saved = vi.fn<(_undo?: { run: () => void; release: () => void }) => void>()
  const hasOutboxWork = vi.fn(() => false)
  const failed = vi.fn()
  const queue = createCalendarMoveQueue({
    access: () => access, execute, reconcile: verify, saved, hasOutboxWork, failed,
    refresh: vi.fn(), unconfirmed: vi.fn(),
    watch: callback => {
      environmentChanged = callback
      return () => { environmentChanged = () => {} }
    },
  })
  return { queue, execute, verify, saved, hasOutboxWork, failed, access, environmentChanged: () => environmentChanged() }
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
  verify.mockResolvedValueOnce(null)
  environmentChanged()
  await vi.waitFor(() => expect(saved).toHaveBeenCalledTimes(2))
  expect(execute.mock.calls.map(([op]) => op)).toEqual([first, other, task('a', '07', '09')])
  expect(queue.status('task', 'a')).toBeUndefined()
})

it('checks each unknown annotation without reissuing it or admitting a newer move too early', async () => {
  const { queue, execute, verify, saved } = setup()
  const first: CalendarMoveOperation = {
    kind: 'annotation', id: 'range', isPrivate: false,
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
  expect(execute).toHaveBeenLastCalledWith({ ...task('a', '09', '07'), expectedUpdatedAt: null, allowPublicOffline: false }, 'synthetic')
  expect(saved).toHaveBeenLastCalledWith()
})

it('drops an unsent private move on lock while retaining the submitted position for authorized readback', async () => {
  const { queue, execute, verify, saved, access, hasOutboxWork, environmentChanged } = setup()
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
})
