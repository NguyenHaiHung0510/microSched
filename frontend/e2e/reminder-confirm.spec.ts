import { expect, test as trackerTest } from './fixtures/tracker'
import { fixturePrivatePin } from './fixtures/tasks'
import { signalNotification } from './fixtures/notification'
import type { HistoryRow } from '../src/reminder-history'

const eventDispatch = '019aa000-0000-7000-8000-000000000001'
const quantityDispatch = '019aa000-0000-7000-8000-000000000002'
const publicDispatch = '019aa000-0000-7000-8000-000000000003'
const unrelatedDispatch = '019aa000-0000-7000-8000-000000000004'
const emptyDispatch = '019aa000-0000-7000-8000-000000000005'
const batch = '019aa000-0000-7000-8000-000000000006'
const eventTracker = '019a0e2e-0000-7000-8003-000000000001'
const quantityTracker = '019a0e2e-0000-7000-8003-000000000003'
const privateTitle = 'Riêng tư mô phỏng · cùng tên'
const privateBody = 'Nội dung chỉ xem khi mở khóa'

function occurrence(id: string, action: HistoryRow['tracker_entry_action']): HistoryRow {
  return {
    origin: 'tracker_dispatch', source_kind: 'tracker', occurrence_ref: { origin: 'tracker_dispatch', id },
    source_ref: { kind: 'tracker', id: action === 'enter_amount' ? quantityTracker : eventTracker },
    occurrence_at: '2026-11-01T01:30:00Z', occurrence_on: '2026-11-01',
    time_precision: 'instant', time_basis: 'batch_schedule', status: 'sent',
    title: privateTitle, body: privateBody, handled_at: null, is_private: true,
    can_open: true, can_handle: true, tracker_entry_action: action,
  }
}

type ConfirmState = {
  bodies: Array<Record<string, unknown>>
  dispatches: string[]
  reads: string[]
  entries: Map<string, string>
  loseNextAck: boolean
}

const test = trackerTest.extend<{ reminderApi: ConfirmState }>({
  reminderApi: [async ({ page, taskApi }, use) => {
    const state: ConfirmState = { bodies: [], dispatches: [], reads: [], entries: new Map(), loseNextAck: false }
    const event = () => occurrence(eventDispatch, state.entries.has(eventDispatch) ? 'recorded' : 'confirm')
    const quantity = occurrence(quantityDispatch, 'enter_amount')
    await page.route('**/api/reminder-history**', async route => {
      const url = new URL(route.request().url())
      if (route.request().method() !== 'GET') throw new Error('Unexpected History write')
      if (url.pathname === '/api/reminder-history') {
        return route.fulfill({ json: {
          items: taskApi.privateUntil ? [occurrence(unrelatedDispatch, undefined)] : [],
          next_cursor: null, has_more: false, private_notice: null,
        } })
      }
      const id = url.pathname.split('/').at(-1)!
      state.reads.push(id)
      const legacy = url.searchParams.get('legacy') === 'true' && id === publicDispatch
      const items = !taskApi.privateUntil || legacy ? []
        : id === batch ? [event(), quantity] : id === eventDispatch ? [event()] : []
      return route.fulfill({ json: { legacy_confirm: legacy, items } })
    })
    await page.route('**/api/reminder-dispatch/*/confirm', async route => {
      const id = new URL(route.request().url()).pathname.split('/')[3]
      const body = JSON.parse(route.request().postData() ?? '{}')
      state.dispatches.push(id)
      state.bodies.push(body)
      if (id !== publicDispatch && (!taskApi.privateUntil || body.explicit_confirmation !== 'history')) {
        await route.fulfill({ status: 404, json: { detail: 'Reminder dispatch not found' } })
        return
      }
      const prior = state.entries.get(id)
      if (!prior) state.entries.set(id, body.entry_id)
      if (state.loseNextAck) {
        state.loseNextAck = false
        await route.abort('failed')
        return
      }
      await route.fulfill({ json: { confirmed_entry_id: prior ?? body.entry_id, created: !prior } })
    })
    await use(state)
  }, { auto: true }],
})

const highlighted = '[data-from-notification="true"]'

test('legacy private link reads after PIN and after reload, then records explicitly once', async ({
  page, taskApi, reminderApi,
}) => {
  taskApi.privateUntil = null
  await page.goto('/reminder-confirm?dispatch=' + eventDispatch)
  const input = page.getByTestId('private-pin-input')
  const unlock = page.getByTestId('private-unlock-submit')
  const preview = page.locator(highlighted)
  await expect(input).toBeVisible()
  await expect(page.getByText(privateTitle)).toHaveCount(0)
  await expect(page.getByText(privateBody)).toHaveCount(0)
  expect(reminderApi.bodies).toEqual([])

  await input.fill('123456' === fixturePrivatePin ? '123457' : '123456')
  await unlock.click()
  await expect(page.getByText(/Sai PIN/).first()).toBeVisible()
  expect(reminderApi.bodies).toEqual([])

  await input.fill(fixturePrivatePin)
  await unlock.click()
  await expect(preview).toHaveAttribute('data-occurrence', 'tracker_dispatch:' + eventDispatch)
  await expect(preview).toContainText(privateTitle)
  await expect(preview).toContainText(privateBody)
  expect(reminderApi.bodies).toEqual([])

  await page.reload()
  await expect(preview.getByRole('button', { name: 'Ghi nhận', exact: true })).toBeVisible()
  expect(reminderApi.bodies).toEqual([])
  await preview.getByRole('button', { name: 'Ghi nhận', exact: true }).click()
  await expect(preview.getByText('Đã ghi nhận', { exact: true })).toBeVisible()
  expect(reminderApi.dispatches).toEqual([eventDispatch])
  expect(reminderApi.bodies[0]).toMatchObject({ explicit_confirmation: 'history' })
  expect(reminderApi.entries.size).toBe(1)
  await expect(preview.getByRole('button', { name: 'Đánh dấu đã xử lý' })).toBeVisible()

  await page.reload()
  await expect(preview.getByText('Đã ghi nhận', { exact: true })).toBeVisible()
  await page.getByTestId('private-lock-now').evaluate((button: HTMLButtonElement) => button.click())
  await expect(preview).toHaveCount(0)
  await expect(page.getByText(privateBody)).toHaveCount(0)
  expect(reminderApi.bodies).toHaveLength(1)
})

test('private batch highlights just the exact occurrences and opens the quantity form without writing', async ({
  page, trackerApi, reminderApi,
}) => {
  trackerApi.trackers = trackerApi.trackers.map(row => row.id === quantityTracker
    ? { ...row, name: 'Tracker số lượng mô phỏng', is_private: true }
    : row)
  await page.goto('/trackers?reminders=history&batch=' + batch)
  const previews = page.locator(highlighted)
  await expect(previews).toHaveCount(2)
  expect(await previews.evaluateAll(rows => rows.map(row => row.getAttribute('data-occurrence')))).toEqual([
    'tracker_dispatch:' + eventDispatch, 'tracker_dispatch:' + quantityDispatch,
  ])
  await expect(previews.first()).toBeInViewport()
  await expect(page.locator('[data-occurrence="tracker_dispatch:' + unrelatedDispatch + '"]'))
    .toHaveAttribute('data-testid', 'history-row')
  await expect(page.locator('[data-occurrence="tracker_dispatch:' + unrelatedDispatch + '"]'))
    .not.toHaveAttribute('data-from-notification', 'true')
  await expect(previews.nth(1).getByTestId('history-record-entry')).toHaveCount(0)
  expect(reminderApi.bodies).toEqual([])

  await previews.nth(1).getByRole('button', { name: 'Mở tracker' }).click()
  await expect(page).toHaveURL(/\/trackers$/)
  const form = page.getByTestId('tracker-notification-capture')
  await expect(form.getByRole('heading', { name: /Tracker số lượng mô phỏng/ })).toBeVisible()
  await expect(form.getByTestId('tracker-amount-input')).toHaveAttribute('data-tracker-id', quantityTracker)
  expect(trackerApi.count('POST', '/api/tracker/entries')).toBe(0)
  expect(reminderApi.bodies).toEqual([])
})

test('a lost private confirmation reply stays on the occurrence without automatic retry', async ({
  page, reminderApi,
}) => {
  reminderApi.loseNextAck = true
  await page.goto('/trackers?reminders=history&dispatch=' + eventDispatch)
  const preview = page.locator(highlighted)
  const record = preview.getByRole('button', { name: 'Ghi nhận', exact: true })
  await record.click()
  await expect(preview.getByText(/Chưa xác nhận được kết quả/)).toBeVisible()
  expect(reminderApi.bodies).toHaveLength(1)
  await record.click()
  await expect(preview.getByText('Đã ghi nhận', { exact: true })).toBeVisible()
  expect(reminderApi.bodies).toHaveLength(2)
  expect(reminderApi.bodies[1]).toEqual(reminderApi.bodies[0])
  expect(reminderApi.entries.size).toBe(1)
})

test('off-filter notification rows remain separate from both bulk selection modes', async ({ page, taskApi }) => {
  const taskRow = {
    ...occurrence(unrelatedDispatch, undefined),
    origin: 'one_shot', source_kind: 'task',
    occurrence_ref: { origin: 'one_shot', id: unrelatedDispatch },
    source_ref: { kind: 'task', id: taskApi.tasks[0].id },
    title: 'Task trong kết quả lọc', is_private: false,
  }
  await page.route(url => url.pathname === '/api/reminder-history', route => {
    const source = new URL(route.request().url()).searchParams.get('source')
    const items = source === 'task' ? [taskRow] : [occurrence(eventDispatch, undefined), taskRow]
    return route.fulfill({ json: { items, next_cursor: null, has_more: false, private_notice: null } })
  })
  const prepares: Array<Record<string, unknown>> = []
  await page.route('**/api/reminder-history/handled-batches/prepare', route => {
    const payload = route.request().postDataJSON()
    prepares.push(payload)
    return route.fulfill({ json: {
      id: payload.batch_id, selected_count: 1,
      cutoff: '2026-11-01T00:00:00Z', expires_at: '2099-11-01T00:00:00Z',
      filter: { ...payload.filter, selected_refs: payload.selected_refs }, scope_visible: true, result: null,
    } })
  })
  await page.goto('/trackers?reminders=history&dispatch=' + eventDispatch)
  const area = page.getByRole('region', { name: 'Lời nhắc từ thông báo' })
  const eventRow = page.locator(highlighted)
  await expect(eventRow).toHaveCount(1)
  await expect(area).toHaveCount(0)
  await page.getByRole('combobox', { name: 'Nguồn lịch sử' }).click()
  await page.getByRole('option', { name: 'Task', exact: true }).click()
  await expect(area.locator(highlighted)).toContainText(privateTitle)
  await expect(eventRow).toHaveCount(1)

  await page.getByTestId('history-selection-toggle').click()
  await expect(area.getByRole('checkbox')).toHaveCount(0)
  await page.getByRole('checkbox', { name: 'Chọn Task trong kết quả lọc' }).click()
  await page.getByRole('button', { name: 'Xử lý 1 đã chọn' }).click()
  const confirm = page.getByTestId('history-bulk-confirm')
  await expect(confirm).toBeVisible()
  expect(prepares[0]).toMatchObject({
    filter: { source: 'task' }, selected_refs: [taskRow.occurrence_ref],
  })
  await confirm.getByRole('button', { name: 'Huỷ', exact: true }).click()
  await page.getByTestId('history-prepare-all').click()
  await expect(confirm).toBeVisible()
  expect(prepares[1]).toMatchObject({ filter: { source: 'task' } })
  expect(prepares[1]).not.toHaveProperty('selected_refs')
})

test('public eligible legacy confirmation retains automatic recording and stable retry', async ({
  page, reminderApi, taskApi,
}) => {
  taskApi.privateUntil = null
  reminderApi.loseNextAck = true
  await page.goto('/reminder-confirm?dispatch=' + publicDispatch)
  const retry = page.getByTestId('reminder-confirm-retry')
  await expect(retry).toBeVisible()
  expect((await retry.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  await expect(page.getByTestId('private-pin-input')).toHaveCount(0)
  await retry.click()
  await expect(page).toHaveURL(/\/$/)
  expect(reminderApi.dispatches).toEqual([publicDispatch, publicDispatch])
  expect(reminderApi.bodies[0]).toEqual(reminderApi.bodies[1])
  expect(reminderApi.bodies[0]).not.toHaveProperty('explicit_confirmation')
  expect(reminderApi.entries.size).toBe(1)
})

test('missing and stale links open History without selecting by title or time', async ({ page, reminderApi }) => {
  await page.goto('/reminder-confirm')
  await expect(page.getByTestId('reminder-history')).toBeVisible()
  await expect(page.getByText('Không còn tìm thấy lời nhắc từ thông báo này.')).toBeVisible()
  expect(reminderApi.reads).toEqual([])
  await page.goto('/?reminders=history&dispatch=' + emptyDispatch)
  await expect(page.getByText('Không còn tìm thấy lời nhắc từ thông báo này.')).toBeVisible()
  await expect(page.locator(highlighted)).toHaveCount(0)
  expect(reminderApi.bodies).toEqual([])
})

test('guest login retains a relative locator without accessing History or confirming', async ({
  page, taskApi, reminderApi,
}) => {
  taskApi.sessionStatus = 401
  const path = '/reminder-confirm?dispatch=' + eventDispatch
  await page.goto(path)
  await expect(page.getByTestId('login-link')).toHaveAttribute('href', '/auth/login?return_to=' + encodeURIComponent(path))
  const retry = '/trackers?reminders=history&batch=' + batch
  expect(await signalNotification(page, retry)).toBe('accepted')
  await expect(page.getByTestId('login-link')).toHaveAttribute('href', '/auth/login?return_to=' + encodeURIComponent(retry))
  expect(reminderApi.reads).toEqual([])
  expect(reminderApi.bodies).toEqual([])
})

test('an app signal opens private History over the current draft without changing the URL', async ({ page, reminderApi }) => {
  await page.goto('/')
  const draft = page.getByTestId('quick-add-input')
  await draft.fill('Nội dung mô phỏng đang nhập')
  const path = '/trackers?reminders=history&dispatch=' + eventDispatch
  expect(await signalNotification(page, path, -1)).toBe('deferred')
  expect(reminderApi.reads).toEqual([])
  const reply = await signalNotification(page, path)
  expect(reply).toBe('accepted')
  await expect(page.locator(highlighted)).toHaveCount(1)
  await expect(page).toHaveURL(/\/$/)
  await page.keyboard.press('Escape')
  await expect(draft).toHaveValue('Nội dung mô phỏng đang nhập')
  expect(reminderApi.bodies).toEqual([])
})

test('a focused tab that discovers an expired login keeps the opaque notification return path', async ({
  page, taskApi, reminderApi,
}) => {
  await page.goto('/')
  await expect(page.getByTestId('quick-add-input')).toBeVisible()
  taskApi.sessionStatus = 401
  await page.route('**/api/reminder-history/tracker-notification/**', route =>
    route.fulfill({ status: 401, json: { detail: 'Not authenticated' } }))
  const path = '/trackers?reminders=history&dispatch=' + eventDispatch
  expect(await signalNotification(page, path)).toBe('accepted')
  await expect(page.getByTestId('login-link')).toHaveAttribute('href', '/auth/login?return_to=' + encodeURIComponent(path))
  expect(reminderApi.bodies).toEqual([])
})
