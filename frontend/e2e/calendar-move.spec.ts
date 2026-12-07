import type { Locator, Page } from '@playwright/test'
import { expect, test } from './fixtures/tasks'

const day = new Date(Date.now() + 7 * 3600000).toISOString().slice(0, 10)
const addDays = (value: string, delta: number) => new Date(Date.parse(value + 'T00:00:00Z') + delta * 86400000).toISOString().slice(0, 10)
const range = { id: '019a0e2e-0000-7000-8001-000000000099', starts_on: day.slice(0, 8) + '26', ends_on: day.slice(0, 8) + '28',
  label: 'Dấu khoảng synthetic', note_md: null as string | null, color: 'rose', is_private: false, created_at: null, updated_at: null }

function holdResponse() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

async function calendar(page: Page, annotation = range) {
  const state = {
    annotation: { ...annotation } as Omit<typeof range, 'updated_at'> & { updated_at: string | null },
    writes: 0, rejectNext: false, loseNext: false,
    beforeWrite: undefined as Promise<void> | undefined,
  }
  await page.route('**/api/calendar/**', async route => {
    const request = route.request(), path = new URL(request.url()).pathname
    if (path === '/api/calendar/sources') return route.fulfill({ json: { items: [] } })
    if (path === '/api/calendar/events') return route.fulfill({ json: { items: [] } })
    if (path === '/api/calendar/annotations' && request.method() === 'GET') {
      const { searchParams } = new URL(request.url())
      const items = state.annotation.starts_on <= searchParams.get('to')! && state.annotation.ends_on >= searchParams.get('from')!
        ? [state.annotation] : []
      return route.fulfill({ json: { items } })
    }
    if (path === '/api/calendar/annotations/' + range.id + '/schedule' && request.method() === 'PATCH') {
      state.writes++
      await state.beforeWrite
      if (state.loseNext) { state.loseNext = false; return route.abort('failed') }
      if (state.rejectNext) { state.rejectNext = false; return route.fulfill({ status: 422, json: { detail: 'Ngày chưa hợp lệ trong phép thử.' } }) }
      const { expected_schedule: expected, starts_on, ends_on, ...otherFields } = request.postDataJSON()
      if (Object.keys(otherFields).length) return route.fulfill({ status: 422, json: { detail: 'Chỉ gửi ngày và điều kiện lịch.' } })
      if (!expected || ['starts_on', 'ends_on', 'is_private', 'updated_at'].some(key =>
        expected[key] !== state.annotation[key as keyof typeof state.annotation])) {
        return route.fulfill({ status: 409, json: { detail: 'Dấu ngày đã thay đổi.' },
          headers: { 'X-MicroSched-Error-Code': 'CALENDAR_SCHEDULE_CONFLICT' } })
      }
      state.annotation = { ...state.annotation, starts_on, ends_on, updated_at: new Date(Date.now() + state.writes).toISOString() }
      return route.fulfill({ json: state.annotation })
    }
    return route.fallback()
  })
  await page.goto('/')
  await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
  return state
}
const cell = (page: Page, value: string) => page.locator(`[data-testid="calendar-day-cell"][data-day="${value}"]`)

test('tap and keyboard move datetime Task and undo the full schedule', async ({ page, taskApi }, testInfo) => {
  const task = taskApi.tasks.find(item => !item.is_private)!
  const overdue = taskApi.tasks.find(item => !item.is_private && item.id !== task.id && item.status === 'open')!
  const peer = taskApi.tasks.find(item => !item.is_private && item.id !== task.id && item.id !== overdue.id && item.status === 'open')!
  const longTitle = 'Việc có giờ synthetic ' + 'LongUnbrokenTask0123456789'.repeat(6)
  Object.assign(overdue, { title: 'Việc quá hạn synthetic ' + 'LongOverdueTask0123456789'.repeat(5), due_precision: 'date', due_on: addDays(day, -1), due_at: null })
  Object.assign(peer, { title: 'Việc ngắn synthetic', due_precision: 'date', due_on: day, due_at: null })
  taskApi.tasks = [task, peer, overdue]
  Object.assign(task, { title: longTitle, due_precision: 'datetime', due_on: null, due_at: day + 'T23:30:45.123+07:00' })
  const original = task.due_at!
  await calendar(page)
  await cell(page, day).getByTestId('calendar-day-number').click()
  const dayDetail = page.getByTestId('calendar-day-dialog')
  await expect(dayDetail.getByTestId('calendar-day-task')).toHaveCount(2)
  await expect(dayDetail.getByTestId('calendar-day-overdue-task')).toHaveCount(1)
  // Measure before focus/click/scrollIntoView can conceal horizontal overflow.
  const geometry = await dayDetail.evaluate(dialog => {
    const d = dialog.getBoundingClientRect(), style = getComputedStyle(dialog)
    const left = d.left + dialog.clientLeft + Number.parseFloat(style.paddingLeft)
    const right = d.left + dialog.clientLeft + dialog.clientWidth - Number.parseFloat(style.paddingRight)
    const rows = [...dialog.querySelectorAll('[data-testid="calendar-day-task"], [data-testid="calendar-day-overdue-task"]')]
    return { viewport: innerWidth, dialog: { left: d.left, right: d.right, scrollWidth: dialog.scrollWidth, clientWidth: dialog.clientWidth, scrollLeft: dialog.scrollLeft },
      nodes: rows.flatMap(row => [row, ...row.querySelectorAll('button')]).map(node => {
        const box = node.getBoundingClientRect()
        return { testId: node.getAttribute('data-testid'), left: box.left, right: box.right,
          fits: box.left >= Math.max(0, left) - 1 && box.right <= Math.min(innerWidth, right) + 1 }
      }) }
  })
  console.info('DAYDETAIL_INITIAL_GEOMETRY', JSON.stringify(geometry))
  await testInfo.attach('day-detail-initial-geometry', { body: JSON.stringify(geometry, null, 2), contentType: 'application/json' })
  await page.screenshot({ path: testInfo.outputPath('day-detail-before-focus.png') })
  expect(geometry.dialog.left).toBeGreaterThanOrEqual(0)
  expect(geometry.dialog.right).toBeLessThanOrEqual(geometry.viewport)
  expect(geometry.dialog.scrollLeft).toBe(0)
  expect(geometry.dialog.scrollWidth).toBeLessThanOrEqual(geometry.dialog.clientWidth + 1)
  expect(geometry.nodes.every(node => node.fits)).toBe(true)
  await expect(dayDetail.getByTestId('calendar-day-task-edit-trigger').filter({ hasText: longTitle })).toHaveText(longTitle)
  await expect(dayDetail.getByTestId('calendar-day-overdue-task-edit-trigger')).toContainText(overdue.title)
  const move = dayDetail.locator('[data-testid="calendar-day-task"][data-task-id="' + task.id + '"]').getByTestId('calendar-task-move')
  await expect(move).toHaveAccessibleName('Chuyển ngày ' + longTitle)
  await expect(move).toHaveText('')
  await expect(move.locator('svg.lucide-calendar')).toHaveCount(1)
  const target = await move.boundingBox()
  expect(target!.width).toBeGreaterThanOrEqual(44)
  expect(target!.height).toBeGreaterThanOrEqual(44)
  await move.focus()
  await expect(move).toBeFocused()
  await expect(page.getByTestId('calendar-day-overdue-task-reschedule')).toBeVisible()
  await page.screenshot({ path: testInfo.outputPath('day-detail-due-overdue-icon.png') })
  await move.click()
  await expect(page.getByRole('dialog')).toHaveCount(1)
  const dialog = page.getByTestId('calendar-move-dialog')
  const patchesBeforeCancel = taskApi.count('PATCH', '/api/tasks/' + task.id + '/schedule')
  await dialog.getByRole('button', { name: 'Huỷ', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(taskApi.count('PATCH', '/api/tasks/' + task.id + '/schedule')).toBe(patchesBeforeCancel)
  expect(task.due_at).toBe(original)
  await cell(page, day).getByTestId('calendar-day-number').click()
  await move.click()
  await expect(dialog).toBeVisible()
  await dialog.getByLabel('Ngày mới').fill(addDays(day, 3))
  await dialog.getByLabel('Ngày mới').press('Enter')
  await expect(dialog).toBeHidden()
  await expect.poll(() => Date.parse(task.due_at!)).toBe(Date.parse(addDays(day, 3) + 'T23:30:45.123+07:00'))
  expect(task.due_precision).toBe('datetime'); expect(task.due_on).toBeNull()
  await page.getByRole('button', { name: 'Hoàn tác', exact: true }).click()
  await expect.poll(() => Date.parse(task.due_at!)).toBe(Date.parse(original))
  expect(task.due_precision).toBe('datetime'); expect(task.due_on).toBeNull()
})

test('desktop Task drag retains datetime instead of flattening it to a date', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Mobile uses the tap/keyboard Chuyển ngày alternative')
  const task = taskApi.tasks.find(item => !item.is_private)!
  taskApi.tasks = [task]
  Object.assign(task, { due_precision: 'datetime', due_on: null, due_at: day + 'T09:30:12.345+07:00' })
  await calendar(page)
  const chip = page.locator(`[data-testid="calendar-day-chip-task"][data-task-id="${task.id}"]`)
  const body = chip.getByTestId('calendar-task-title')
  await expect(chip.locator('svg.lucide-grip-vertical')).toHaveCount(0)
  await body.click()
  await expect(page.getByTestId('calendar-day-dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('calendar-day-dialog')).toBeHidden()
  await body.dragTo(cell(page, addDays(day, 2)))
  await expect(page.getByTestId('calendar-day-dialog')).toBeHidden()
  await expect.poll(() => Date.parse(task.due_at!)).toBe(Date.parse(addDays(day, 2) + 'T09:30:12.345+07:00'))
  expect(task.due_precision).toBe('datetime'); expect(task.due_on).toBeNull()
})

test('middle-day range move keeps duration, canceled/empty input sends no request and rejected write keeps retry draft', async ({ page, taskApi }) => {
  taskApi.tasks = []
  const state = await calendar(page)
  const middle = day.slice(0, 8) + '27'
  const last = new Date(Date.UTC(Number(day.slice(0, 4)), Number(day.slice(5, 7)), 0)).toISOString().slice(0, 10)
  async function open() {
    await cell(page, middle).getByTestId('calendar-day-open').click({ position: { x: 8, y: 8 } })
    await page.getByTestId('calendar-annotation-move').click()
    await expect(page.getByRole('dialog')).toHaveCount(1)
  }
  await open()
  let dialog = page.getByTestId('calendar-move-dialog')
  await dialog.getByLabel('Chuyển ngày đã chọn tới').fill('')
  await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
  expect(state.writes).toBe(0)
  await dialog.getByRole('button', { name: 'Huỷ', exact: true }).click()
  await expect(cell(page, middle).getByTestId('calendar-day-open')).toBeFocused()
  expect(state.annotation).toEqual(range)
  await open(); dialog = page.getByTestId('calendar-move-dialog')
  await dialog.getByLabel('Chuyển ngày đã chọn tới').fill(last)
  await expect(dialog.getByTestId('calendar-move-preview')).toContainText('3 ngày')
  state.rejectNext = true
  const send = holdResponse()
  state.beforeWrite = send.promise
  await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
  try {
    await expect(dialog.getByRole('button', { name: 'Huỷ', exact: true })).toBeDisabled()
    await expect(dialog.getByRole('button', { name: 'Đóng', exact: true })).toHaveCount(0)
    await expect(dialog.getByRole('status')).toBeFocused()
    await page.keyboard.press('Escape')
    await page.mouse.click(5, 5)
    await expect(dialog).toBeVisible()
  } finally {
    send.resolve()
  }
  await expect(dialog.getByTestId('calendar-move-error')).toContainText('Ngày chưa hợp lệ')
  await expect(dialog.getByLabel('Chuyển ngày đã chọn tới')).toHaveValue(last)
  expect(state.annotation).toEqual(range)
  await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
  await expect(dialog).toBeHidden()
  expect(state.annotation.starts_on).toBe(addDays(last, -1))
  expect(state.annotation.ends_on).toBe(addDays(last, 1))
  expect(state.writes).toBe(2)
  await page.getByRole('button', { name: 'Hoàn tác', exact: true }).click()
  await expect.poll(() => state.annotation.starts_on).toBe(range.starts_on)
  expect(state.annotation.ends_on).toBe(range.ends_on)
})

test('toast close and swipe dismiss without Undo or covering Mimi', async ({ page, taskApi, isMobile }) => {
  taskApi.tasks = []
  const signedIn = new Date().toISOString()
  await page.route('**/api/me', route => route.fulfill({ json: {
    email: 'qa@example.test', signed_in_at: signedIn, expires_at: new Date(Date.now() + 3_600_000).toISOString(),
    private_until: null, private_locked_until: null, pin_is_set: true, pin_is_bootstrap: false, mimi_available: true,
  } }))
  const state = await calendar(page)
  const middle = day.slice(0, 8) + '27'
  await cell(page, middle).getByTestId('calendar-day-open').click({ position: { x: 8, y: 8 } })
  await page.getByTestId('calendar-annotation-move').click()
  const dialog = page.getByTestId('calendar-move-dialog')
  await dialog.getByLabel('Chuyển ngày đã chọn tới').fill(middle.slice(0, 8) + '25')
  await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
  await expect(dialog).toBeHidden()
  const notice = page.locator('[data-sonner-toast]').filter({ hasText: 'Đã chuyển ngày' })
  await expect(notice.getByRole('button', { name: 'Hoàn tác' })).toBeVisible()
  const mimi = page.getByTestId('mimi-quick-access')
  await expect(mimi).toBeVisible()
  const [toastBox, mimiBox] = await Promise.all([notice.boundingBox(), mimi.boundingBox()])
  expect(toastBox!.x + toastBox!.width <= mimiBox!.x || toastBox!.y + toastBox!.height <= mimiBox!.y).toBe(true)
  await notice.getByRole('button', { name: 'Đóng thông báo' }).click()
  await expect(notice).toHaveCount(0)
  expect(state.writes).toBe(1)
  expect(state.annotation.starts_on).toBe(middle.slice(0, 8) + '24')

  await cell(page, middle.slice(0, 8) + '25').getByTestId('calendar-day-open').click({ position: { x: 8, y: 8 } })
  await page.getByTestId('calendar-annotation-move').click()
  await dialog.getByLabel('Chuyển ngày đã chọn tới').fill(middle)
  await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
  await expect(dialog).toBeHidden()
  await expect(notice.getByRole('button', { name: 'Hoàn tác' })).toBeVisible()
  const box = (await notice.boundingBox())!
  const x = Math.round(box.x + 20), y = Math.round(box.y + box.height / 2)
  if (isMobile) {
    const touch = await page.context().newCDPSession(page)
    await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] })
    for (const dx of [12, 30, 60, 90]) {
      await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: x + dx, y }] })
    }
    await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
    await touch.detach()
  } else {
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 90, y, { steps: 8 })
    await page.mouse.up()
  }
  await expect(notice).toHaveCount(0)
  expect(state.writes).toBe(2)
  expect(state.annotation.starts_on).toBe(range.starts_on)
})

test('keeps an unsent follow-up across navigation and requires approval when readback has no write ACK', async ({ page, taskApi }) => {
  taskApi.tasks = []
  const state = await calendar(page)
  const middle = day.slice(0, 8) + '27'
  const submit = async (destination: string) => {
    await cell(page, middle).getByTestId('calendar-day-open').click({ position: { x: 8, y: 8 } })
    await page.getByTestId('calendar-annotation-move').click()
    const dialog = page.getByTestId('calendar-move-dialog')
    await dialog.getByLabel('Chuyển ngày đã chọn tới').fill(destination)
    await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  state.loseNext = true
  await submit(day.slice(0, 8) + '23')
  await submit(day.slice(0, 8) + '25')
  const recovery = page.getByTestId('calendar-move-recovery')
  await expect(recovery).toContainText('có ngày chuyển tiếp chưa gửi')
  expect(state.writes).toBe(1)
  expect(await page.evaluate(() => window.dispatchEvent(new Event('beforeunload', { cancelable: true })))).toBe(false)
  await page.getByRole('tab', { name: 'Task', exact: true }).click()
  const leave = page.getByTestId('leave-draft-confirm')
  await expect(leave).toBeVisible()
  await expect(leave).toContainText('Lượt chuyển ngày đang chờ được giữ khi đổi màn hình')
  await leave.getByRole('button', { name: 'Rời màn hình', exact: true }).click()
  await expect(recovery).toHaveCount(0)
  await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
  // A separate writer reached the first destination. The read agrees on dates
  // but Calendar has no receipt for the request that lost its response.
  state.annotation = { ...state.annotation, starts_on: day.slice(0, 8) + '22',
    ends_on: day.slice(0, 8) + '24', updated_at: new Date().toISOString() }
  await recovery.getByRole('button', { name: 'Thử lại lần chuyển' }).click()
  const confirm = recovery.getByRole('button', { name: 'Xác nhận gửi đích' })
  await expect(confirm).toBeVisible()
  await expect(recovery).toContainText('Ngày đã đọc lại')
  expect(state.writes).toBe(1)
  await expect(page.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
  await confirm.click()
  await expect.poll(() => state.annotation.starts_on).toBe(day.slice(0, 8) + '24')
  await expect(recovery).toHaveCount(0)
  expect(state.writes).toBe(2)
})

test('Task ALREADY_CURRENT requires a new choice before dispatching the queued destination', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Uses desktop drag while the first request is in flight')
  const task = taskApi.tasks.find(item => !item.is_private)!
  Object.assign(task, { due_precision: 'date', due_on: day, due_at: null })
  taskApi.tasks = [task]
  const firstDay = addDays(day, 1), lastDay = addDays(day, 3)
  const pending = holdResponse()
  let writes = 0
  await page.route(`**/api/tasks/${task.id}/schedule`, async route => {
    writes++
    if (writes !== 1) return route.fallback()
    await pending.promise
    Object.assign(task, { due_on: firstDay, updated_at: new Date().toISOString() })
    return route.fulfill({
      status: 409, json: { detail: 'Lịch đã thay đổi.' },
      headers: { 'X-MicroSched-Error-Code': 'CALENDAR_SCHEDULE_ALREADY_CURRENT' },
    })
  })
  await calendar(page)
  const chip = (date: string) => cell(page, date).getByTestId('calendar-task-title')
  try {
    await chip(day).dragTo(cell(page, firstDay))
    await expect.poll(() => writes).toBe(1)
    await chip(firstDay).dragTo(cell(page, lastDay))
    const recovery = page.getByTestId('calendar-move-recovery')
    await expect(recovery).toContainText('Ngày chuyển tiếp chưa gửi')
    pending.resolve()
    const approve = recovery.getByRole('button', { name: 'Xác nhận gửi đích' })
    await expect(approve).toBeVisible()
    expect(writes).toBe(1)
    expect(task.due_on).toBe(firstDay)
    await expect(page.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
    await approve.click()
    await expect.poll(() => task.due_on).toBe(lastDay)
    expect(writes).toBe(2)
  } finally {
    pending.resolve()
  }
})

test('private lock removes an unsent destination and shows only the generic notice', async ({ page, taskApi }) => {
  taskApi.tasks = []
  const label = 'Dấu riêng tư synthetic canary'
  const state = await calendar(page, { ...range, label, is_private: true })
  const middle = day.slice(0, 8) + '27'
  const submit = async (destination: string) => {
    await cell(page, middle).getByTestId('calendar-day-open').click({ position: { x: 8, y: 8 } })
    await page.getByTestId('calendar-annotation-move').click()
    const dialog = page.getByTestId('calendar-move-dialog')
    await dialog.getByLabel('Chuyển ngày đã chọn tới').fill(destination)
    await dialog.getByRole('button', { name: 'Chuyển ngày', exact: true }).click()
    await expect(dialog).toBeHidden()
  }
  state.loseNext = true
  await submit(day.slice(0, 8) + '23')
  await submit(day.slice(0, 8) + '25')
  const recovery = page.getByTestId('calendar-move-recovery')
  await expect(recovery).toContainText(label)
  await page.getByTestId('private-lock-now').evaluate(button => (button as HTMLButtonElement).click())
  await expect(recovery).toHaveCount(0)
  await expect(page.getByText(label, { exact: true })).toHaveCount(0)
  await expect(page.locator('[data-sonner-toast] [data-title]').filter({ hasText: 'Đã bỏ đích chuyển chưa gửi' }))
    .toHaveText('Đã bỏ đích chuyển chưa gửi khi khóa riêng tư.')
  expect(state.writes).toBe(1)
})

async function startGripDrag(page: Page, grip: Locator, target: Locator) {
  await target.scrollIntoViewIfNeeded()
  await grip.scrollIntoViewIfNeeded()
  const source = (await grip.boundingBox())!
  const destination = (await target.boundingBox())!
  const x = destination.x + destination.width / 2
  const y = destination.y + 13
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2)
  await page.mouse.down()
  await page.mouse.move(source.x + source.width / 2 + 7, source.y + source.height / 2, { steps: 4 })
  await page.mouse.move(x, y, { steps: 10 })
  await page.mouse.move(x, y + 2)
}

test('K1 previews exact dates across months and preserves both annotation extensions while the first write is pending', async ({ page, taskApi, isMobile }, testInfo) => {
  test.skip(isMobile, 'Mobile uses the range picker')
  taskApi.tasks = []
  const date = day.slice(0, 8) + '01'
  const early = addDays(date, -2)
  const late = addDays(date, 3)
  const item = { ...range, starts_on: date, ends_on: date, note_md: 'Ghi chú synthetic' }
  const state = await calendar(page, item)
  const grip = page.locator('[data-annotation-range-id="' + item.id + '"]').getByTestId('calendar-range-grip')
  await expect(grip).toHaveCount(1)
  await expect(grip.locator('svg.lucide-arrow-left-right')).toHaveCount(1)
  const unlockWrite = holdResponse()
  state.beforeWrite = unlockWrite.promise

  const initialHeight = (await cell(page, date).boundingBox())!.height
  await page.keyboard.down('Control')
  try {
    await startGripDrag(page, grip, cell(page, early))
    await expect(cell(page, early)).toHaveAttribute('data-calendar-drop-target', 'true')
    await expect(cell(page, early)).toHaveAttribute('data-calendar-range-preview', 'extension')
    await expect(cell(page, addDays(date, -1))).toHaveAttribute('data-calendar-range-preview', 'extension')
    await expect(cell(page, date)).toHaveAttribute('data-calendar-range-preview', 'original')
    await expect(cell(page, addDays(date, 1))).not.toHaveAttribute('data-calendar-range-preview')
    expect((await cell(page, date).boundingBox())!.height).toBe(initialHeight)
    await page.screenshot({ path: testInfo.outputPath('k1-preview-across-month.png') })
    await page.mouse.up()
    await expect.poll(() => state.writes).toBe(1)
    expect(state.annotation.starts_on).toBe(date)
    await startGripDrag(page, grip, cell(page, late))
    await expect(cell(page, early)).toHaveAttribute('data-calendar-range-preview', 'original')
    await expect(cell(page, late)).toHaveAttribute('data-calendar-drop-target', 'true')
    await page.mouse.up()
    expect(state.writes).toBe(1)
  } finally {
    await page.mouse.up()
    await page.keyboard.up('Control')
    unlockWrite.resolve()
  }

  await expect.poll(() => state.writes).toBe(2)
  await expect.poll(() => state.annotation).toMatchObject({ ...item, starts_on: early, ends_on: late, updated_at: expect.any(String) })
  await expect(grip).toHaveCount(1)
  await expect(page.getByTestId('calendar-day-annotation').filter({ hasText: item.label }).first()).toHaveAttribute('data-first-day', early)
  await expect(page.locator('[data-calendar-range-preview]')).toHaveCount(0)

  await startGripDrag(page, grip, cell(page, date))
  await expect(cell(page, date)).toHaveAttribute('data-calendar-drop-target', 'true')
  await page.mouse.up()
  expect(state.writes).toBe(2)
  await startGripDrag(page, grip, cell(page, addDays(date, -3)))
  await page.keyboard.press('Escape')
  await page.mouse.up()
  await expect(page.locator('[data-calendar-range-preview]')).toHaveCount(0)
  expect(state.writes).toBe(2)
  await expect(page.getByTestId('calendar-move-dialog')).toHaveCount(0)

  await startGripDrag(page, grip, cell(page, date))
  await page.mouse.move(24, 40, { steps: 8 })
  await page.mouse.up()
  await expect(page.locator('[data-calendar-range-preview]')).toHaveCount(0)
  expect(state.writes).toBe(2)
})

test('K1 annotation picker shortens a range and the direct action stays reachable from the body', async ({ page, taskApi, isMobile }, testInfo) => {
  taskApi.tasks = []
  const item = { ...range, starts_on: day, ends_on: addDays(day, 2), note_md: 'Ghi chú chọn ngày synthetic' }
  const state = await calendar(page, item)
  const grip = page.locator('[data-annotation-range-id="' + item.id + '"]').getByTestId('calendar-range-grip')
  await expect(grip).toHaveAccessibleName('Chỉnh khoảng ngày · ' + item.label)
  if (isMobile) await grip.tap()
  else await grip.press('Enter')
  const picker = page.getByTestId('calendar-move-dialog')
  await expect(picker.getByRole('heading', { name: 'Chỉnh khoảng ngày' })).toBeVisible()
  const save = picker.getByRole('button', { name: 'Lưu khoảng ngày' })
  await expect(save).toBeDisabled()
  await picker.getByLabel('Ngày kết thúc').fill(addDays(day, -1))
  await expect(save).toBeDisabled()
  await expect(picker.getByRole('alert')).toContainText('Ngày bắt đầu')
  await picker.getByLabel('Ngày kết thúc').fill(day)
  if (isMobile) await page.screenshot({ path: testInfo.outputPath('k1-mobile-date-picker.png') })
  await save.click()
  await expect(picker).toBeHidden()
  expect(state.writes).toBe(1)
  expect(state.annotation).toMatchObject({ ...item, ends_on: day, updated_at: expect.any(String) })

  await page.locator('[data-testid="calendar-day-annotation"][data-first-day="' + day + '"]').click()
  const detail = page.getByTestId('calendar-day-dialog')
  await expect(detail.getByTestId('calendar-annotation-detail')).toContainText(item.label)
  await detail.getByTestId('calendar-annotation-range').click()
  await expect(picker.getByLabel('Ngày bắt đầu')).toHaveValue(day)
  await expect(picker.getByLabel('Ngày kết thúc')).toHaveValue(day)
  await picker.getByRole('button', { name: 'Huỷ', exact: true }).click()
  await expect(picker).toBeHidden()
  expect(state.writes).toBe(1)
})

test('K1 cancels private drag preview on lock without sending a schedule write', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Desktop native drag')
  taskApi.tasks = []
  const item = { ...range, starts_on: day, ends_on: day, is_private: true }
  const state = await calendar(page, item)
  const grip = page.locator('[data-annotation-range-id="' + item.id + '"]').getByTestId('calendar-range-grip')
  await startGripDrag(page, grip, cell(page, addDays(day, 1)))
  await expect(cell(page, day)).toHaveAttribute('data-calendar-range-preview', 'original')
  await page.getByTestId('private-lock-now').evaluate(button => (button as HTMLButtonElement).click())
  await expect(grip).toHaveCount(0)
  await expect(page.locator('[data-calendar-range-preview]')).toHaveCount(0)
  await page.mouse.up()
  expect(state.writes).toBe(0)
})

test('K1 autoscrolls the calendar and drops on the cell under the pointer after scrolling', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Desktop native drag')
  taskApi.tasks = []
  const item = { ...range, starts_on: day, ends_on: day }
  const state = await calendar(page, item)
  const scroll = page.getByTestId('calendar-scroll-container')
  const grip = page.locator('[data-annotation-range-id="' + item.id + '"]').getByTestId('calendar-range-grip')
  await startGripDrag(page, grip, cell(page, day))
  try {
    const scrollBox = (await scroll.boundingBox())!
    const viewport = page.viewportSize()!
    const bottom = Math.min(scrollBox.y + scrollBox.height, viewport.height)
    const x = scrollBox.x + scrollBox.width * 0.36
    const initialScroll = await scroll.evaluate(element => element.scrollTop)
    await page.mouse.move(x, bottom - 9, { steps: 6 })
    await page.mouse.move(x + 1, bottom - 9)
    await expect.poll(() => scroll.evaluate(element => element.scrollTop)).toBeGreaterThan(initialScroll + 100)
    const middleY = Math.round((scrollBox.y + bottom) / 2)
    await page.mouse.move(x, middleY)
    await page.mouse.move(x + 1, middleY)
    // Scrolling can stop with a month label at the viewport midpoint. Use an actual visible date there.
    const target = await scroll.evaluate((element, { x, origin }) => {
      const rect = element.getBoundingClientRect()
      const bottom = Math.min(rect.bottom, innerHeight)
      const centerY = (rect.top + bottom) / 2
      const targets = Array.from(element.querySelectorAll<HTMLElement>('[data-testid="calendar-day-cell"]'))
        .flatMap(cell => {
          const box = cell.getBoundingClientRect()
          const day = cell.dataset.day
          const y = box.top + box.height / 2
          return day && day > origin && box.left <= x && x < box.right && rect.top + 48 < y && y < bottom - 48
            ? [{ day, y }] : []
        })
      return targets.sort((a, b) => Math.abs(a.y - centerY) - Math.abs(b.y - centerY))[0]
    }, { x, origin: day })
    expect(target).toBeTruthy()
    await page.mouse.move(x, target.y, { steps: 6 })
    await page.mouse.move(x + 1, target.y)
    const date = await page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-day]')?.getAttribute('data-day'), { x: x + 1, y: target.y })
    expect(date).toBe(target.day)
    await expect(cell(page, target.day)).toHaveAttribute('data-calendar-drop-target', 'true')
    await expect(cell(page, target.day)).toHaveAttribute('data-calendar-range-preview', 'extension')
    await page.mouse.up()
    await expect.poll(() => state.annotation.ends_on).toBe(date)
    expect(state.annotation.starts_on).toBe(day)
    expect(state.writes).toBe(1)
  } finally {
    await page.mouse.up()
  }
})
