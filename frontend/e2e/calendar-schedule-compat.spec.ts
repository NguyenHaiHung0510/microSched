import type { Page } from '@playwright/test'
import { expect, test, type FixtureTask } from './fixtures/tasks'
import { canonical, hash, type Command } from '../src/outbox/protocol'

const LOCK = 'microsched-outbox-flush'
const STORE = 'microsched-outbox-v1'
const UNSUPPORTED = 'Định dạng/toàn vẹn chưa được hỗ trợ'

async function heldSchedule(task: FixtureTask, index: number, destination: string, changes: Partial<Command> = {}): Promise<Command> {
  const id = `019a0e2e-0000-7000-8380-${String(index).padStart(12, '0')}`
  const principal = await hash('qa@example.test')
  const aggregate = 'task:' + task.id
  const payload = canonical({
    due_precision: 'date', due_on: destination, due_at: null,
    expected_schedule: {
      due_precision: task.due_precision, due_on: task.due_on, due_at: task.due_at,
      updated_at: task.updated_at, is_private: task.is_private,
    },
  })
  const immutable = { version: 1 as const, id, principal, kind: 'task.schedule' as const,
    entity: task.id, parent: task.id, aggregate, payload }
  return {
    ...immutable, digest: await hash(payload), envelope_digest: await hash(canonical(immutable)),
    byte_length: new TextEncoder().encode(payload).length, operation_id: 100 + index,
    predecessor: null, dependency: null, created_at: new Date().toISOString(), expires_at: Date.now() + 3_600_000,
    requires_private: task.is_private, state: 'held', attempted: true, attempt: 2, next_due: 0, reason: UNSUPPORTED,
    ...changes,
  }
}

async function rows(page: Page): Promise<Command[]> {
  return page.evaluate(store => new Promise<Command[]>((resolve, reject) => {
    const open = indexedDB.open(store)
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const read = db.transaction('rows').objectStore('rows').getAll()
      read.onsuccess = () => { db.close(); resolve(read.result) }
      read.onerror = () => { db.close(); reject(read.error) }
    }
  }), STORE)
}

function holdInLegacyTab(page: Page, data: Command[]) {
  return page.evaluate(({ data, store, lockName }) => navigator.locks.request(lockName, async () => {
    await new Promise<void>((resolve, reject) => {
      const open = indexedDB.open(store)
      open.onerror = () => reject(open.error)
      open.onsuccess = () => {
        const db = open.result
        const tx = db.transaction('rows', 'readwrite')
        for (const row of data) tx.objectStore('rows').put(row)
        tx.oncomplete = () => { db.close(); resolve() }
        tx.onerror = () => { db.close(); reject(tx.error) }
      }
    })
    const channel = new BroadcastChannel(store)
    channel.postMessage({ type: 'rows' })
    channel.close()
  }), { data, store: STORE, lockName: LOCK })
}

test('claims only compatible legacy holds in place and preserves guarded transport', async ({ page, taskApi }) => {
  taskApi.privateUntil = null
  const [supported, olderServer, malformed, expired, locked, unrelated] = taskApi.tasks.filter(task => !task.is_private).slice(0, 6)
  const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
  const destination = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10)
  const tasks = [supported, olderServer, malformed, expired, locked, unrelated]
  for (const task of tasks) Object.assign(task, { status: 'open', due_precision: 'date', due_on: today, due_at: null })
  locked.is_private = true
  taskApi.tasks = tasks
  const good = await heldSchedule(supported, 1, destination)
  const legacy404 = await heldSchedule(olderServer, 2, destination)
  const damaged = await heldSchedule(malformed, 3, destination, { digest: '0'.repeat(64) })
  const stale = await heldSchedule(expired, 4, destination, { expires_at: Date.now() - 100 })
  const privateHold = await heldSchedule(locked, 5, destination)
  const otherReason = await heldSchedule(unrelated, 6, destination, { reason: 'Thiếu lệnh tiền nhiệm; cần kiểm tra' })
  const requests: Array<{ id: string; state?: string; attempt?: number; operationId?: number; lockHeld: boolean }> = []

  const old = await page.context().newPage()
  try {
    await old.route('**/calendar-legacy-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Legacy tab fixture</title>' }))
    await old.goto('/calendar-legacy-fixture')
    await page.route('**/api/tasks/*/schedule', async route => {
      const taskId = new URL(route.request().url()).pathname.split('/')[3]
      const sending = (await rows(page)).find(row => row.entity === taskId)
      const lockHeld = await old.evaluate(lockName =>
        navigator.locks.request(lockName, { ifAvailable: true }, lock => lock === null), LOCK)
      requests.push({ id: sending?.id ?? '', state: sending?.state, attempt: sending?.attempt,
        operationId: sending?.operation_id, lockHeld })
      expect(route.request().postDataJSON()).toHaveProperty('expected_schedule.updated_at')
      if (taskId === olderServer.id) return route.fulfill({ status: 404, json: { detail: 'Not Found' } })
      return route.fallback()
    })
    await page.route('**/api/calendar/**', route => route.fulfill({ json: { items: [] } }))
    await page.goto('/')
    await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
    await expect(page.locator(`[data-task-id="${supported.id}"]`).first()).toBeVisible()

    // Model the exact row state written by the old decoder while it still owns
    // the shared lock. The new bundle must acquire the lock before changing it.
    await holdInLegacyTab(old, [good, legacy404, damaged, stale, privateHold, otherReason])

    await expect.poll(() => supported.due_on).toBe(destination)
    await expect.poll(() => requests.length).toBe(2)
    expect(requests).toEqual([good, legacy404].map(row => ({
      id: row.id, operationId: row.operation_id, state: 'sending', attempt: row.attempt + 1, lockHeld: true,
    })))
    await expect.poll(async () => (await rows(page)).find(row => row.id === legacy404.id)?.state).toBe('held')
    const retained = await rows(page)
    expect(retained.find(row => row.id === good.id)).toBeUndefined()
    expect(retained.find(row => row.id === legacy404.id)).toMatchObject({
      id: legacy404.id, digest: legacy404.digest, payload: legacy404.payload, attempt: legacy404.attempt + 1,
    })
    expect(retained.filter(row => row.id !== legacy404.id)).toEqual([damaged, stale, privateHold, otherReason])

    taskApi.privateUntil = new Date(Date.now() + 300_000).toISOString()
    await page.reload()
    await expect(page.getByTestId('private-lock-now')).toBeVisible()
    await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
    const later = new Date(Date.parse(destination) + 86_400_000).toISOString().slice(0, 10)
    const publicAfterUnlock = await heldSchedule(supported, 7, later)
    await holdInLegacyTab(old, [publicAfterUnlock])
    await expect.poll(() => supported.due_on).toBe(later)
    expect(requests.map(request => request.id)).toEqual([good.id, legacy404.id, publicAfterUnlock.id])
    expect((await rows(page)).find(row => row.id === privateHold.id)).toEqual(privateHold)
    for (const task of tasks) expect(taskApi.count('PATCH', '/api/tasks/' + task.id)).toBe(0)
  } finally {
    await old.close()
  }
})
