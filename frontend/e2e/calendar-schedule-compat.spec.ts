import type { Page, Route } from '@playwright/test'
import { expect, fixturePrivatePin, test, type FixtureTask } from './fixtures/tasks'
import { canonical, hash, type Command } from '../src/outbox/protocol'

const LOCK = 'microsched-outbox-flush'
const STORE = 'microsched-outbox-v1'
const UNSUPPORTED = 'Định dạng/toàn vẹn chưa được hỗ trợ'

async function heldSchedule(task: FixtureTask, index: number, destination: string, changes: Partial<Command> = {}, start?: string): Promise<Command> {
  const id = `019a0e2e-0000-7000-8380-${String(index).padStart(12, '0')}`
  const principal = await hash('qa@example.test')
  const aggregate = 'task:' + task.id
  const payload = canonical({
    due_precision: 'date', due_on: destination, due_at: null,
    ...(start === undefined ? {} : { starts_on: start, expected_version: task.version }),
    expected_schedule: {
      due_precision: task.due_precision, due_on: task.due_on, due_at: task.due_at,
      updated_at: task.updated_at, is_private: task.is_private,
      ...(start === undefined ? {} : { starts_on: task.starts_on }),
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

test('private legacy schedule retries only the selected hold under the current unlock and preserves unidentified ACK', async ({ page, taskApi }) => {
  taskApi.privateUntil = null
  const [selected, peer, malformed] = taskApi.tasks.filter(task => !task.is_private).slice(0, 3)
  const today = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10)
  const destination = new Date(Date.parse(today) + 86_400_000).toISOString().slice(0, 10)
  const tasks = [selected, peer, malformed]
  for (const task of tasks) Object.assign(task, { status: 'open', is_private: true, due_precision: 'date', due_on: today, due_at: null })
  taskApi.tasks = tasks
  const selectedHold = await heldSchedule(selected, 1, destination, { attempted: false, attempt: 0 })
  const peerHold = await heldSchedule(peer, 2, destination)
  const damaged = await heldSchedule(malformed, 3, destination, { envelope_digest: '0'.repeat(64) })
  const patchPaths: string[] = []
  const old = await page.context().newPage()

  try {
    await old.route('**/calendar-legacy-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Legacy tab fixture</title>' }))
    await old.goto('/calendar-legacy-fixture')
    await page.route('**/api/calendar/**', route => route.fulfill({ json: { items: [] } }))
    await page.route('**/api/tasks/*/schedule', async route => {
      const path = new URL(route.request().url()).pathname
      patchPaths.push(path)
      const hold = [selectedHold, peerHold].find(row => path === '/api/tasks/' + row.entity + '/schedule')
      expect(hold).toBeDefined()
      if (!hold) return route.abort()
      const sends = patchPaths.filter(candidate => candidate === path).length
      expect(route.request().postData()).toBe(hold.payload)
      expect(route.request().headers()['x-microsched-outbox-principal']).toBe(hold.principal)
      expect(route.request().headers()['x-microsched-outbox-protocol']).toBe('1')
      expect(await old.evaluate(lockName => navigator.locks.request(lockName, { ifAvailable: true }, lock => lock === null), LOCK)).toBe(true)
      expect((await rows(page)).find(row => row.id === hold.id)).toMatchObject({
        state: 'held', attempt: hold.attempt + sends, attempted: true, operation_id: hold.operation_id,
        payload: hold.payload, requires_private: true,
      })
      if (hold === peerHold) {
        if (sends === 1) return route.fulfill({ status: 404, json: { detail: 'Not Found' } })
        return route.fallback()
      }
      if (sends === 1) {
        selected.due_on = destination
        selected.updated_at = new Date().toISOString()
        return route.abort('failed')
      }
      return route.fulfill({
        status: 409, json: { detail: 'Lịch đã ở ngày đã chọn.' },
        headers: { 'X-MicroSched-Error-Code': 'CALENDAR_SCHEDULE_ALREADY_CURRENT' },
      })
    })
    await page.goto('/')
    await expect(page.getByTestId('private-unlock-open')).toBeVisible()
    await page.waitForFunction(async name => (await indexedDB.databases()).some(db => db.name === name), STORE)
    await holdInLegacyTab(old, [selectedHold, peerHold, damaged])
    const trigger = page.getByTestId('outbox-trigger')
    const panel = page.getByTestId('outbox-panel')
    const retries = panel.getByTestId('outbox-private-schedule-retry')
    await trigger.click()
    await expect(panel.getByTestId('outbox-row')).toHaveCount(3)
    await expect(retries).toHaveCount(0)
    await expect(panel.getByText(selected.title)).toHaveCount(0)
    await page.keyboard.press('Escape')

    await page.getByTestId('private-unlock-open').click()
    await page.getByTestId('private-pin-input').fill(fixturePrivatePin)
    await page.getByTestId('private-unlock-submit').click()
    await expect(page.getByTestId('private-lock-now')).toBeVisible()
    await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
    await expect(page.locator(`[data-task-id="${selected.id}"]`).first()).toBeVisible()
    await trigger.click()
    await expect(retries).toHaveCount(2)
    expect(await rows(page)).toEqual([selectedHold, peerHold, damaged])
    expect(patchPaths).toEqual([])

    const selectedRetry = panel.getByTestId('outbox-row').filter({ hasText: selected.title })
      .getByTestId('outbox-private-schedule-retry')
    const legacyLock = old.evaluate(lockName => navigator.locks.request(lockName, () => new Promise<void>(resolve => {
      document.documentElement.dataset.legacyLocked = 'true'
      window.addEventListener('release-legacy-lock', () => resolve(), { once: true })
    })), LOCK)
    await old.waitForFunction(() => document.documentElement.dataset.legacyLocked === 'true')
    try {
      await selectedRetry.click()
      await expect(selectedRetry).toHaveText('Đang thử gửi…')
      await page.getByTestId('private-lock-now').evaluate(button => (button as HTMLButtonElement).click())
      await expect(retries).toHaveCount(0)
      await expect(panel.getByText(selected.title)).toHaveCount(0)
    } finally {
      await old.evaluate(() => window.dispatchEvent(new Event('release-legacy-lock')))
      await legacyLock
    }
    await expect(panel.getByText('Chưa xác minh được lượt thử gửi. Kiểm tra kết nối và quyền riêng tư rồi thử lại.')).toBeVisible()
    expect(await rows(page)).toEqual([selectedHold, peerHold, damaged])
    expect(patchPaths).toEqual([])

    await page.keyboard.press('Escape')
    await page.getByTestId('private-unlock-open').click()
    await page.getByTestId('private-pin-input').fill(fixturePrivatePin)
    await page.getByTestId('private-unlock-submit').click()
    await expect(page.getByTestId('private-lock-now')).toBeVisible()
    await expect(page.locator(`[data-task-id="${selected.id}"]`).first()).toBeVisible()
    await trigger.click()
    await selectedRetry.click()
    await expect(panel.getByText('Chưa xác minh được lượt thử gửi. Kiểm tra kết nối và quyền riêng tư rồi thử lại.')).toBeVisible()
    await expect.poll(() => patchPaths.length).toBe(1)
    const afterUnknown = (await rows(page)).find(row => row.id === selectedHold.id)!
    expect(afterUnknown).toMatchObject({ state: 'held', attempted: true, attempt: 1, payload: selectedHold.payload })
    await page.waitForFunction(due => Date.now() >= due, afterUnknown.next_due)
    expect(patchPaths.length).toBe(1)
    await selectedRetry.click()
    await expect(panel.getByText('Lịch hiện tại đã khớp. Lần gửi trước vẫn chưa được xác minh.')).toBeVisible()
    await expect(page.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
    expect(await rows(page)).toEqual([peerHold, damaged])
    expect(patchPaths).toEqual(Array(2).fill('/api/tasks/' + selected.id + '/schedule'))
    expect(selected.due_on).toBe(destination)

    const peerRetry = panel.getByTestId('outbox-row').filter({ hasText: peer.title })
      .getByTestId('outbox-private-schedule-retry')
    await peerRetry.click()
    await expect(panel.getByText('Chưa xác minh được lượt thử gửi. Kiểm tra kết nối và quyền riêng tư rồi thử lại.')).toBeVisible()
    const afterUnsupported = (await rows(page)).find(row => row.id === peerHold.id)!
    expect(afterUnsupported).toMatchObject({ state: 'held', attempt: peerHold.attempt + 1, payload: peerHold.payload })
    expect(peer.due_on).toBe(today)
    await page.waitForFunction(due => Date.now() >= due, afterUnsupported.next_due)
    await peerRetry.click()
    await expect.poll(() => peer.due_on).toBe(destination)
    await expect.poll(() => rows(page)).toEqual([damaged])
    expect(patchPaths).toEqual([selected, selected, peer, peer].map(task => '/api/tasks/' + task.id + '/schedule'))
    await expect(page.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
    for (const task of tasks) expect(taskApi.count('PATCH', '/api/tasks/' + task.id)).toBe(0)
  } finally {
    await old.close()
  }
})

test('private v2 schedule requires capability and an attributed ACK to clear the exact held tuple', async ({ page, taskApi }) => {
  const task = taskApi.tasks.find(row => !row.is_private)!
  const now = Date.now()
  const day = (offset: number) => new Date(now + 7 * 3_600_000 + offset * 86_400_000).toISOString().slice(0, 10)
  Object.assign(task, {
    status: 'open', is_private: true, due_precision: 'date', starts_on: day(0), due_on: day(1), due_at: null,
    version: 7, updated_at: new Date(now - 1000).toISOString(),
  })
  taskApi.tasks = [task]
  const held = await heldSchedule(task, 1, day(3), { attempted: false, attempt: 0 }, day(2))
  const olderSession = (route: Route) => route.fulfill({ json: {
    email: 'qa@example.test', signed_in_at: new Date(now).toISOString(),
    expires_at: new Date(now + 30 * 60_000).toISOString(), private_until: taskApi.privateUntil, pin_is_set: true,
  } })
  const old = await page.context().newPage()
  let writes = 0

  try {
    await old.route('**/calendar-legacy-fixture', route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Legacy tab fixture</title>' }))
    await old.goto('/calendar-legacy-fixture')
    await page.route('**/api/me', olderSession)
    await page.route('**/api/tasks/*/schedule', async route => {
      writes++
      expect(route.request().postData()).toBe(held.payload)
      expect(route.request().headers()['x-microsched-outbox-principal']).toBe(held.principal)
      expect(route.request().headers()['x-microsched-outbox-protocol']).toBe('2')
      expect(await old.evaluate(lockName => navigator.locks.request(lockName, { ifAvailable: true }, lock => !lock), LOCK)).toBe(true)
      expect((await rows(page))[0]).toMatchObject({
        id: held.id, state: 'held', operation_id: held.operation_id, attempt: writes, payload: held.payload,
      })
      if (writes === 1) {
        // A matching range and a newer stamp do not acknowledge a versioned write without its new version.
        return route.fulfill({ json: { ...task, starts_on: day(2), due_on: day(3), updated_at: new Date().toISOString() } })
      }
      return route.fallback()
    })
    const trigger = page.getByTestId('outbox-trigger')
    const panel = page.getByTestId('outbox-panel')
    const retry = panel.getByTestId('outbox-private-schedule-retry')

    await page.goto('/')
    await expect(page.getByTestId('private-lock-now')).toBeVisible()
    await page.waitForFunction(async name => (await indexedDB.databases()).some(db => db.name === name), STORE)
    await holdInLegacyTab(old, [held])
    await trigger.click()
    await expect(panel.getByTestId('outbox-row')).toHaveCount(1)
    await expect(retry).toHaveCount(0)
    expect(writes).toBe(0)

    await page.unroute('**/api/me', olderSession)
    await page.reload()
    await expect(page.getByTestId('private-lock-now')).toBeVisible()
    await trigger.click()
    await expect(retry).toBeVisible()
    expect(await rows(page)).toEqual([held])
    expect(writes).toBe(0)
    await retry.click()
    await expect(panel.getByText('Chưa xác minh được lượt thử gửi. Kiểm tra kết nối và quyền riêng tư rồi thử lại.')).toBeVisible()
    const afterUnknown = (await rows(page))[0]
    expect(afterUnknown).toMatchObject({ id: held.id, state: 'held', attempt: 1, payload: held.payload })
    expect(task).toMatchObject({ starts_on: day(0), due_on: day(1), version: 7 })
    await page.waitForFunction(due => Date.now() >= due, afterUnknown.next_due)
    expect(writes).toBe(1)
    await retry.click()
    await expect.poll(() => rows(page)).toEqual([])
    expect(task).toMatchObject({ starts_on: day(2), due_on: day(3), version: 8 })
    expect(writes).toBe(2)
    await expect(page.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
  } finally {
    await old.close()
  }
})
