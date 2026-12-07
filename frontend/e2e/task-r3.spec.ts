import { expect, test } from './fixtures/tasks'
import type { Page } from '@playwright/test'
import { uuidv7 } from '../src/lib/uuidv7'
import { canonical, hash, type Command } from '../src/outbox/protocol'

const day = new Date(Date.now() + 7 * 3600000).toISOString().slice(0,10)
const next = (offset: number) => new Date(Date.parse(day+'T00:00:00Z')+offset*86_400_000).toISOString().slice(0,10)

test('lost outcome ACK retries the same operation and reopening retains the Task', async ({ page, taskApi, isMobile }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {
    title: 'Task R3 synthetic', status: 'open', starts_on: day,
    due_precision: 'date', due_on: next(2), due_at: null,
    items: [{ id:'019a0e2e-0000-7000-8002-000000001003', content:'Mục đã làm', position:0, is_completed:true }],
  })
  taskApi.loseNextTaskTransitionAck = true
  await page.goto('/')
  await page.getByRole('tab',{name:'Task',exact:true}).click()
  await page.getByTestId('task-title').click()
  const detail = page.getByTestId('task-detail-dialog')
  await detail.getByRole('button',{name:'Kết thúc với kết quả khác…'}).click()
  const choices = detail.getByRole('group',{name:'Kết quả kết thúc task'})
  const buttons = choices.getByRole('button')
  await expect(buttons).toHaveText([
    'Không thực hiện', 'Hoàn thành một phần', 'Kết quả chưa đạt',
  ])
  const save = detail.getByRole('button',{name:'Lưu kết quả'})
  for (const button of await buttons.all()) await expect(button).toBeInViewport({ ratio: 0.95 })
  await expect(save).toBeInViewport({ ratio: 0.95 })
  await expect(save).toBeDisabled()
  const partial = choices.getByRole('button',{name:'Hoàn thành một phần'})
  if (isMobile) await partial.tap()
  else await partial.click()
  await expect(partial).toHaveAttribute('aria-pressed','true')
  await expect(save).toBeEnabled()
  expect(taskApi.taskTransitionAttempts).toHaveLength(0)
  expect(task.status).toBe('open')
  await save.click()
  await expect.poll(() => taskApi.taskTransitionAttempts.length).toBeGreaterThanOrEqual(2)
  expect(taskApi.taskTransitionAttempts[0]).toMatchObject({target:'partial',expected_version:1})
  expect(taskApi.taskTransitionAttempts[1]).toEqual(taskApi.taskTransitionAttempts[0])
  expect(task.version).toBe(2)
  expect(task.status).toBe('partial')
  await expect(page.getByText('Đã lưu kết quả',{exact:true})).toBeVisible()
  await page.getByTestId('filter-closed').click()
  await page.getByTestId('task-title').click()
  await expect(detail.getByText('Mục đã làm',{exact:true})).toBeVisible()
  await expect(detail.getByText('Mở lại task để sửa checklist hoặc xoá task.')).toBeVisible()
  await expect(detail.getByRole('checkbox')).toHaveCount(0)
  await expect(detail.getByTestId('task-item-add-submit')).toHaveCount(0)
  await expect(detail.getByRole('button',{name:'Xoá',exact:true})).toHaveCount(0)
  await page.getByRole('button',{name:'Mở lại task'}).click()
  await expect.poll(() => task.status).toBe('open')
  expect(task.items[0].is_completed).toBe(true)
  expect(task.starts_on).toBe(day)
  expect(task.due_on).toBe(next(2))
  await expect(detail).toBeHidden()
  await page.getByTestId('filter-open').click()
  await page.getByTestId('task-title').click()
  await expect(detail.getByRole('checkbox',{name:'Đánh dấu Mục đã làm hoàn thành'})).toBeChecked()
  await expect(detail.getByTestId('task-item-add-submit')).toBeVisible()
  await expect(detail.getByRole('button',{name:'Xoá',exact:true})).toBeVisible()
})

test('Calendar shows other outcomes by default and lets the owner hide them', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {title:'Task còn một phần',status:'partial',starts_on:day,due_precision:'date',due_on:next(2)})
  await page.route('**/api/calendar/**', route => route.fulfill({json:{items:[]}}))
  await page.goto('/')
  await page.getByRole('tab',{name:'Lịch',exact:true}).click()
  const toggle = page.getByTestId('calendar-show-task-outcomes')
  await expect(toggle).toHaveAttribute('aria-pressed','true')
  await page.getByTestId('calendar-mode-toggle-agenda').click()
  await expect(page.getByTestId('calendar-agenda-task-card')).toHaveCount(1)
  await toggle.click()
  await expect(page.getByTestId('calendar-agenda-task-card')).toHaveCount(0)
  await toggle.click()
  await page.getByTestId('calendar-mode-toggle-grid').click()
  await expect(page.getByTestId('calendar-task-range').first()).toBeVisible()
})

const cell = (page: Page, date: string) => page.locator(`[data-testid="calendar-day-cell"][data-day="${date}"]`)

async function openCalendar(page: Page) {
  await page.route('**/api/calendar/**', route => route.fulfill({json:{items:[]}}))
  await page.goto('/')
  await page.getByRole('tab',{name:'Lịch',exact:true}).click()
}

async function openAgendaEditor(page: Page, title: string) {
  await openCalendar(page)
  await page.getByTestId('calendar-mode-toggle-agenda').click()
  await page.getByTestId('calendar-agenda-task-title').filter({hasText:title}).click()
  return page.getByRole('dialog',{name:'Sửa · '+title})
}

async function selectDateAction(page: Page, action: string, isMobile: boolean) {
  const opener = page.getByRole('button', { name: 'Thao tác lịch', exact: true })
  if (isMobile) await opener.tap()
  else await opener.click()
  const actions = page.getByRole(isMobile ? 'dialog' : 'menu', { name: 'Thao tác lịch', exact: true })
  const command = actions.getByRole(isMobile ? 'button' : 'menuitem', { name: action, exact: true })
  if (isMobile) await command.tap()
  else await command.click()
  await expect(actions).toBeHidden()
}

test('Calendar CT-A confirms an outcome separately and keeps the form draft', async ({ page, taskApi }, testInfo) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, { title: 'Rà cấu hình gateway', status: 'open',
    starts_on: day, due_precision: 'date', due_on: next(2), due_at: null })
  const editor = await openAgendaEditor(page, task.title)
  const body = editor.getByLabel('Nội dung')
  const trigger = editor.getByRole('button', { name: 'Kết quả khác', exact: true })
  const dialog = page.getByRole('dialog', { name: 'Chọn kết quả' })
  const group = dialog.getByRole('radiogroup')
  const save = dialog.getByRole('button', { name: 'Lưu kết quả' })
  await body.fill('Nội dung đang sửa')
  await trigger.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeVisible()
  await expect(group.getByRole('radio')).toHaveText(['Không làm', 'Một phần', 'Chưa đạt'])
  await expect(save).toBeDisabled()
  await group.getByRole('radio', { name: 'Không làm' }).focus()
  await page.keyboard.press('Space')
  await page.keyboard.down('ArrowDown')
  try {
    const partial = group.getByRole('radio', { name: 'Một phần' })
    await expect(partial).toBeFocused()
    await expect(partial).toBeChecked()
  } finally {
    await page.keyboard.up('ArrowDown')
  }
  await expect(save).toBeInViewport()
  await page.screenshot({ path: testInfo.outputPath('ct-a-outcome.png') })
  await page.keyboard.press('Escape')
  await expect(dialog).toBeHidden()
  await expect(trigger).toBeFocused()
  expect(taskApi.taskTransitionAttempts).toHaveLength(0)

  await trigger.click()
  await group.getByRole('radio', { name: 'Một phần' }).click()
  await save.click()
  await expect(dialog).toBeHidden()
  await expect(editor.getByText('Hoàn thành một phần', { exact: true })).toBeVisible()
  await expect(body).toHaveValue('Nội dung đang sửa')
  expect(taskApi.taskTransitionAttempts).toEqual([
    expect.objectContaining({ target: 'partial', expected_version: 1 }),
  ])
  expect(taskApi.count('PATCH', '/api/tasks/' + task.id)).toBe(0)

  await editor.getByRole('button', { name: 'Mở lại', exact: true }).click()
  await expect(editor.getByRole('button', { name: 'Hoàn thành', exact: true })).toBeVisible()
  await expect(body).toHaveValue('Nội dung đang sửa')
  expect(taskApi.taskTransitionAttempts[1]).toMatchObject({ target: 'open', expected_version: 2 })
  await editor.getByRole('button', { name: 'Hoàn thành', exact: true }).click()
  await expect(editor.getByRole('button', { name: 'Mở lại', exact: true })).toBeVisible()
  expect(taskApi.taskTransitionAttempts[2]).toMatchObject({ target: 'completed', expected_version: 3 })
})

test('Calendar CT-A retains inline Outbox feedback when an outcome is rejected', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, { title: 'Kết quả cần xác nhận', status: 'open',
    starts_on: null, due_precision: 'date', due_on: day, due_at: null })
  const editor = await openAgendaEditor(page, task.title)
  await editor.getByLabel('Nội dung').fill('Giữ ghi chú khi bị từ chối')
  const trigger = editor.getByRole('button', { name: 'Kết quả khác', exact: true })
  await trigger.click()
  const dialog = page.getByRole('dialog', { name: 'Chọn kết quả' })
  task.version += 1
  await dialog.getByRole('radio', { name: 'Chưa đạt' }).click()
  await dialog.getByRole('button', { name: 'Lưu kết quả' }).click()
  await expect(dialog).toBeHidden()
  await expect(editor.getByRole('button', { name: 'Bỏ yêu cầu' })).toBeVisible()
  await expect(trigger).toBeDisabled()
  await expect(editor.getByRole('button', { name: 'Hoàn thành', exact: true })).toBeDisabled()
  await expect(editor.getByLabel('Nội dung')).toHaveValue('Giữ ghi chú khi bị từ chối')
  await editor.getByRole('button', { name: 'Bỏ yêu cầu' }).click()
  await expect(trigger).toBeEnabled()
  expect(task.status).toBe('open')
  expect(taskApi.count('PATCH', '/api/tasks/' + task.id)).toBe(0)
})

function taskPatch(page: Page, id: string) {
  return page.waitForRequest(request => request.method() === 'PATCH' &&
    new URL(request.url()).pathname === '/api/tasks/' + id)
}

async function lockFromOtherTab(page: Page) {
  const peer = await page.context().newPage()
  try {
    await peer.route('**/r3-lock-fixture', route => route.fulfill({
      contentType:'text/html',body:'<!doctype html><title>Cross-tab private lock</title>',
    }))
    await peer.goto('/r3-lock-fixture')
    await peer.evaluate(() => {
      const channel = new BroadcastChannel('microsched-outbox-v1')
      channel.postMessage({type:'lock',pending:false})
      channel.close()
    })
  } finally {
    await peer.close()
  }
}

test('an open public metadata draft leaves newer Task privacy and schedule intact', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {title:'Task đổi riêng tư',status:'open',is_private:false,
    starts_on:null,due_precision:'date',due_on:day,due_at:null})
  const editor = await openAgendaEditor(page,task.title)
  await editor.getByLabel('Nội dung').fill('Ghi chú từ bản nháp cũ')
  Object.assign(task, {is_private:true,due_on:next(1),version:2})
  const request = taskPatch(page,task.id)
  await editor.getByRole('button',{name:'Lưu thay đổi',exact:true}).click()
  expect((await request).postDataJSON()).toEqual({body_md:'Ghi chú từ bản nháp cũ'})
  await expect.poll(() => task.body_md).toBe('Ghi chú từ bản nháp cũ')
  expect([task.is_private,task.due_on]).toEqual([true,next(1)])
})

test('a stale explicit privacy edit uses its original version and keeps the draft after a conflict', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {title:'Task không công khai lại',status:'partial',is_private:true,
    starts_on:day,due_precision:'date',due_on:next(1),due_at:null})
  const editor = await openAgendaEditor(page,task.title)
  const body = editor.getByLabel('Nội dung')
  const privacy = editor.getByRole('checkbox',{name:'Riêng tư'})
  const save = editor.getByRole('button',{name:'Lưu thay đổi',exact:true})
  await body.fill('Giữ nội dung mới')
  await privacy.click()
  await expect(privacy).not.toBeChecked()
  Object.assign(task,{due_on:next(2),version:2})
  const denied = taskPatch(page,task.id)
  await save.click()
  expect((await denied).postDataJSON()).toEqual({
    is_private:false,expected_version:1,body_md:'Giữ nội dung mới',
  })
  await expect(editor.getByRole('alert')).toContainText('Task đã thay đổi')
  await expect(body).toHaveValue('Giữ nội dung mới')
  expect(task.is_private).toBe(true)

  await editor.getByRole('button',{name:'Bỏ lượt gửi và tải lại task'}).click()
  await expect(privacy).toBeChecked()
  await expect(body).toHaveValue('Giữ nội dung mới')
  const reapplied = taskPatch(page,task.id)
  await save.click()
  expect((await reapplied).postDataJSON()).toEqual({expected_version:2,body_md:'Giữ nội dung mới'})
  await expect(editor).toBeHidden()
  expect([task.is_private,task.due_on,task.body_md]).toEqual([true,next(2),'Giữ nội dung mới'])
})

test('a public Calendar editor keeps its draft through another tab locking Private', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task,{title:'Task công khai đang soạn',status:'open',is_private:false,
    starts_on:null,due_precision:'date',due_on:day,due_at:null})
  const editor = await openAgendaEditor(page,task.title)
  const title = editor.getByLabel('Tiêu đề')
  const body = editor.getByLabel('Nội dung')
  await title.fill('Tên đang nhập')
  await body.fill('Nội dung đang nhập')
  const locked = page.evaluate(() => new Promise<void>(resolve =>
    window.addEventListener('microsched:visibility',() => resolve(),{once:true})))
  taskApi.privateUntil = null
  await lockFromOtherTab(page)
  await locked
  await expect(title).toHaveValue('Tên đang nhập')
  await expect(body).toHaveValue('Nội dung đang nhập')
  const request = taskPatch(page,task.id)
  await editor.getByRole('button',{name:'Lưu thay đổi',exact:true}).click()
  expect((await request).postDataJSON()).toEqual({title:'Tên đang nhập',body_md:'Nội dung đang nhập'})
})

test('locking Private clears a tentatively private Calendar draft and its open picker', async ({ page, taskApi, isMobile }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task,{title:'Task dự định riêng tư',status:'open',is_private:false,
    starts_on:null,due_precision:'date',due_on:day,due_at:null})
  const editor = await openAgendaEditor(page,task.title)
  await editor.getByLabel('Nội dung').fill('Nội dung nháp cần xoá khi khoá')
  await editor.getByRole('checkbox',{name:'Riêng tư'}).click()
  await selectDateAction(page, 'Chỉnh ngày kết thúc', isMobile)
  const picker = page.getByTestId('calendar-move-dialog')
  await expect(picker).toBeVisible()
  taskApi.privateUntil = null
  await lockFromOtherTab(page)
  await expect(editor).toHaveCount(0)
  await expect(picker).toHaveCount(0)
  expect(taskApi.count('PATCH','/api/tasks/'+task.id)).toBe(0)
  expect(taskApi.taskScheduleAttempts).toHaveLength(0)
})

for (const lostAck of [false,true]) {
  test(`closed Task metadata survives a picker move with ${lostAck ? 'readback only' : 'an exact write ACK'}`, async ({ page, taskApi, isMobile }) => {
    const task = taskApi.tasks[0]
    taskApi.tasks = [task]
    Object.assign(task,{title:'Task đã đóng đang sửa',status:'partial',is_private:false,
      starts_on:day,due_precision:'date',due_on:next(1),due_at:null})
    const editor = await openAgendaEditor(page,task.title)
    const body = editor.getByLabel('Nội dung')
    await body.fill('Giữ nội dung sau picker')
    taskApi.loseNextTaskScheduleAck = lostAck
    await selectDateAction(page, 'Chỉnh ngày kết thúc', isMobile)
    const picker = page.getByTestId('calendar-move-dialog')
    await picker.getByLabel('Ngày mới').fill(next(2))
    await picker.getByRole('button',{name:'Chỉnh ngày kết thúc',exact:true}).click()
    await expect(picker).toBeHidden()
    // The picker can close while a lost ACK is still being reconciled. Wait
    // for the in-session move guard to clear before editing the next revision.
    await expect.poll(() => page.evaluate(() =>
      window.dispatchEvent(new Event('beforeunload', { cancelable: true })),
    )).toBe(true)
    await expect(page.getByTestId('outbox-indicator')).toBeVisible()
    await expect(page.getByTestId('outbox-panel')).toBeHidden()
    await expect(page.locator('[data-sonner-toast]')).toHaveCount(0)
    await expect(body).toHaveValue('Giữ nội dung sau picker')
    const save = editor.getByRole('button',{name:'Lưu thay đổi',exact:true})
    if (lostAck) {
      await save.click()
      await expect(editor.getByRole('alert')).toContainText('Bản nháp vẫn được giữ')
      expect(taskApi.count('PATCH','/api/tasks/'+task.id)).toBe(0)
      await editor.getByRole('button',{name:'Tải lại task và giữ nội dung'}).click()
      await expect(editor.getByRole('alert')).toBeHidden()
      await expect(body).toHaveValue('Giữ nội dung sau picker')
    }
    const request = taskPatch(page,task.id)
    await save.click()
    expect((await request).postDataJSON()).toEqual({body_md:'Giữ nội dung sau picker',expected_version:2})
    await expect(editor).toBeHidden()
    expect([task.status,task.starts_on,task.due_on,task.body_md,task.version])
      .toEqual(['partial',day,next(2),'Giữ nội dung sau picker',3])
    await page.getByTestId('outbox-trigger').click()
    const panel = page.getByTestId('outbox-panel')
    await expect(panel.getByText(lostAck ? 'Đã xác minh ngày đã lưu' : 'Đã chuyển ngày',{exact:true})).toBeVisible()
    await expect(panel.getByRole('button',{name:'Hoàn tác',exact:true})).toHaveCount(0)
  })
}

for (const surface of ['Calendar', 'DayDetail'] as const) {
  test(`keeps the ${surface} TaskForm draft through move, resize and copy pickers`, async ({ page, taskApi, isMobile }) => {
    const task = taskApi.tasks[0]
    taskApi.tasks = [task]
    Object.assign(task, {
      title: 'Task cần giữ nội dung', status: 'open', starts_on: null, due_precision: 'date', due_on: day, due_at: null,
      items: [{ id:'019a0e2e-0000-7000-8002-000000001003', content:'Mục đã lưu', position:0, is_completed:true }],
    })
    await openCalendar(page)
    if (surface === 'Calendar') {
      await page.getByTestId('calendar-mode-toggle-agenda').click()
      await page.getByTestId('calendar-agenda-task-title').click()
    } else {
      await cell(page, day).getByTestId('calendar-day-open').click({ position:{x:8,y:8} })
      await page.getByTestId('calendar-day-task-edit-trigger').click()
    }
    const editor = page.getByRole('dialog',{name:'Sửa · Task cần giữ nội dung'})
    const title = editor.getByLabel('Tiêu đề')
    const body = editor.getByLabel('Nội dung')
    await title.fill('Tiêu đề đang nhập')
    await body.fill('Ghi chú chưa lưu')
    await editor.getByTestId('task-item-add-input').fill('Checklist đang nhập')
    const picker = page.getByTestId('calendar-move-dialog')
    const opener = editor.getByRole('button',{name:'Thao tác lịch',exact:true})
    for (const name of ['Chuyển ngày','Chỉnh ngày bắt đầu','Chỉnh ngày kết thúc','Nhân bản sang ngày…']) {
      await selectDateAction(page, name, isMobile)
      await expect(picker).toBeVisible()
      await picker.getByLabel('Ngày mới').fill(next(name === 'Chỉnh ngày bắt đầu' ? -1 : 2))
      await picker.getByRole('button',{name:'Huỷ',exact:true}).click()
      await expect(picker).toBeHidden()
      await expect(opener).toBeFocused()
      await expect(title).toHaveValue('Tiêu đề đang nhập')
      await expect(body).toHaveValue('Ghi chú chưa lưu')
      await expect(editor.getByTestId('task-item-add-input')).toHaveValue('Checklist đang nhập')
    }
    expect(taskApi.taskScheduleAttempts).toHaveLength(0)
    expect(taskApi.count('POST','/api/tasks')).toBe(0)
    expect(task.title).toBe('Task cần giữ nội dung')

    await selectDateAction(page, 'Chỉnh ngày kết thúc', isMobile)
    await picker.getByLabel('Ngày mới').fill(next(2))
    await picker.getByRole('button',{name:'Chỉnh ngày kết thúc',exact:true}).click()
    await expect(picker).toBeHidden()
    await expect.poll(() => [task.starts_on,task.due_on]).toEqual([day,next(2)])
    await expect(title).toHaveValue('Tiêu đề đang nhập')
    await editor.getByRole('button',{name:'Lưu thay đổi',exact:true}).click()
    await expect.poll(() => task.body_md).toBe('Ghi chú chưa lưu')
    expect([task.starts_on,task.due_on,task.items[0].content,task.items[0].is_completed])
      .toEqual([day,next(2),'Mục đã lưu',true])
  })
}

test('a lost range resize ACK reuses the exact CAS and confirms canonical dates without Undo', async ({ page, taskApi, isMobile }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  const end = next(2) + 'T00:00:05.123456+07:00'
  Object.assign(task, {
    title: 'Khoảng mất ACK', status: 'open', starts_on: day, due_precision: 'datetime', due_on: null, due_at: end,
  })
  const stamp = task.updated_at
  taskApi.loseNextTaskScheduleAck = true
  await openCalendar(page)
  await page.getByTestId('calendar-mode-toggle-agenda').click()
  await page.getByTestId('calendar-agenda-task-title').click()
  await selectDateAction(page, 'Chỉnh ngày bắt đầu', isMobile)
  const picker = page.getByTestId('calendar-move-dialog')
  await picker.getByLabel('Ngày mới').fill(next(1))
  await picker.getByRole('button',{name:'Chỉnh ngày bắt đầu',exact:true}).click()
  await expect.poll(() => taskApi.taskScheduleAttempts.length).toBe(2)
  expect(taskApi.taskScheduleAttempts[0]).toMatchObject({
    starts_on:next(1),due_precision:'datetime',expected_version:1,
    expected_schedule:{starts_on:day,due_at:end,updated_at:stamp,is_private:false},
  })
  expect(taskApi.taskScheduleAttempts[1]).toEqual(taskApi.taskScheduleAttempts[0])
  await expect(picker).toBeHidden()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await page.getByTestId('outbox-trigger').click()
  const panel = page.getByTestId('outbox-panel')
  await expect(panel.getByText('Đã xác minh ngày đã lưu',{exact:true})).toBeVisible()
  expect([task.starts_on,task.due_at,task.version]).toEqual([next(1),end,2])
  expect(taskApi.count('GET','/api/tasks/' + task.id)).toBeGreaterThan(0)
  await expect(panel.getByRole('button',{name:'Hoàn tác',exact:true})).toHaveCount(0)
})

test('a supported tab recovers a valid R2 schedule held by an older outbox bundle', async ({ page, taskApi }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task,{title:'Task phiên bản cũ',status:'open',starts_on:null,due_precision:'date',due_on:day,due_at:null})
  await openCalendar(page)
  await page.getByTestId('calendar-mode-toggle-agenda').click()
  await expect(page.getByTestId('calendar-agenda-task-title')).toHaveText(task.title)
  const payload = canonical({
    due_precision:'date',due_on:next(2),due_at:null,
    expected_schedule:{due_precision:'date',due_on:day,due_at:null,is_private:false,updated_at:task.updated_at},
  })
  const envelope = {
    version:1,id:uuidv7(),principal:await hash('qa@example.test'),kind:'task.schedule',
    entity:task.id,parent:task.id,aggregate:'task:'+task.id,payload,
  } as const
  const held: Command = {
    ...envelope, parent:task.id, digest:await hash(payload), envelope_digest:await hash(canonical(envelope)),
    byte_length:new TextEncoder().encode(payload).length, created_at:new Date().toISOString(),
    expires_at:Date.now()+60_000, predecessor:null,dependency:null, requires_private:false,
    state:'held',attempted:false,attempt:0,next_due:0,reason:'Định dạng/toàn vẹn chưa được hỗ trợ',
  }
  await page.evaluate(row => new Promise<void>((resolve,reject) => {
    const open = indexedDB.open('microsched-outbox-v1')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const tx = db.transaction('rows','readwrite')
      tx.onerror = () => { db.close(); reject(tx.error) }
      tx.oncomplete = () => {
        db.close()
        const oldTab = new BroadcastChannel('microsched-outbox-v1')
        oldTab.postMessage({type:'rows'})
        oldTab.close()
        resolve()
      }
      tx.objectStore('rows').add(row)
    }
  }), held)
  await expect.poll(() => task.due_on).toBe(next(2))
  expect(task.version).toBe(2)
  expect(taskApi.taskScheduleAttempts).toEqual([JSON.parse(payload)])
  await expect(page.getByRole('button',{name:'Hoàn tác',exact:true})).toHaveCount(0)
})

test('Ctrl pressed after native dragstart copies a cross-day band without changing its source', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Desktop native drag; mobile uses the in-dialog copy picker')
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {
    title:'Khoảng để nhân bản', body_md:'Nội dung gốc', status:'open', pinned:true,
    starts_on:day, due_precision:'date', due_on:next(2), due_at:null,
    items:[{id:'019a0e2e-0000-7000-8002-000000001003',content:'Giữ mục này',position:0,is_completed:true}],
  })
  const before = structuredClone(task)
  await openCalendar(page)
  const body = page.locator('[data-week-key]').filter({has:cell(page,next(1))})
    .locator(`[data-testid="calendar-task-range"][data-task-id="${task.id}"]`).getByTestId('calendar-task-range-body')
  const destination = cell(page,next(4))
  await destination.scrollIntoViewIfNeeded()
  await body.scrollIntoViewIfNeeded()
  const box = (await body.boundingBox())!
  const middle = (await cell(page,next(1)).boundingBox())!
  const drop = (await destination.boundingBox())!
  const grab = Math.max(box.x + 4,Math.min(box.x + box.width - 4,middle.x + middle.width / 2))
  const y = box.y + box.height / 2
  await body.evaluate(node => {
    node.addEventListener('dragstart', event => node.setAttribute('data-drag-ctrl',String((event as DragEvent).ctrlKey)), {once:true})
  })
  await page.mouse.move(grab,y)
  await page.mouse.down()
  await page.mouse.move(grab + 8,y + 8,{steps:4})
  await expect(body).toHaveAttribute('data-drag-ctrl','false')
  await page.keyboard.down('Control')
  try {
    await page.mouse.move(drop.x + drop.width / 2,drop.y + 12,{steps:10})
    await page.mouse.move(drop.x + drop.width / 2,drop.y + 14)
    await page.mouse.up()
  } finally {
    await page.keyboard.up('Control')
  }
  await expect.poll(() => taskApi.tasks.length).toBe(2)
  expect(task).toEqual(before)
  const copy = taskApi.tasks.find(row => row.id !== task.id)!
  expect(copy).toMatchObject({
    title:task.title,body_md:task.body_md,status:'open',starts_on:next(3),due_on:next(5),pinned:true,
    items:[{content:'Giữ mục này',is_completed:false,position:0}],
  })
  expect(copy.items[0].id).not.toBe(task.items[0].id)
  expect(taskApi.taskScheduleAttempts).toHaveLength(0)
  expect(taskApi.count('POST','/api/tasks')).toBe(1)
  await page.getByTestId('outbox-trigger').click()
  const panel = page.getByTestId('outbox-panel')
  await expect(panel.getByText('Đã nhân bản task',{exact:true})).toBeVisible()
  await expect(panel.getByRole('button',{name:'Hoàn tác',exact:true})).toHaveCount(0)
})

test('one desktop K1 grip grows a timed Task on both sides without changing its clock', async ({ page, taskApi, isMobile }) => {
  test.skip(isMobile, 'Mobile uses the in-dialog endpoint controls')
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  const end = next(2)+'T00:00:05.123456+07:00'
  Object.assign(task,{title:'Hai đầu khoảng',status:'open',starts_on:null,due_precision:'datetime',due_on:null,due_at:end})
  await openCalendar(page)
  const band = page.locator(`[data-testid="calendar-task-range"][data-task-id="${task.id}"]`)
  const oneDay = page.locator('[data-testid="calendar-day-chip-task"][data-task-id="' + task.id + '"]')
  const grip = band.getByTestId('calendar-range-grip')
  await expect(oneDay.getByTestId('calendar-range-grip')).toHaveAccessibleName('Chỉnh khoảng ngày · ' + task.title)
  await oneDay.getByTestId('calendar-range-grip').dragTo(cell(page,next(-1)))
  await expect.poll(() => task.starts_on).toBe(next(-1))
  expect(task.due_at).toBe(end)
  await page.getByTestId('outbox-trigger').click()
  const panel = page.getByTestId('outbox-panel')
  await expect(panel.getByRole('button',{name:'Hoàn tác',exact:true})).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()

  await expect(grip).toHaveCount(1)
  await grip.dragTo(cell(page,next(3)))
  await expect.poll(() => task.version).toBe(3)
  expect(task.starts_on).toBe(next(-1))
  expect(task.due_at).toBe(next(2)+'T17:00:05.123456Z')
  expect(taskApi.taskScheduleAttempts.map(body => body.expected_version)).toEqual([1,2])
  expect(taskApi.tasks).toHaveLength(1)
})

test('K1 Task picker works by touch or keyboard and shortens to one timed day with one write', async ({ page, taskApi, isMobile }) => {
  const task = taskApi.tasks[0]
  taskApi.tasks = [task]
  Object.assign(task, {
    title: 'Task hẹn giờ synthetic', status: 'open', starts_on: day,
    due_precision: 'datetime', due_on: null, due_at: next(2) + 'T08:01:12.123456+07:00',
  })
  await openCalendar(page)
  const grip = page.getByRole('button', { name: 'Chỉnh khoảng ngày · ' + task.title })
  if (isMobile) await grip.tap()
  else await grip.press('Enter')
  const picker = page.getByTestId('calendar-move-dialog')
  await expect(picker.getByLabel('Ngày bắt đầu')).toHaveValue(day)
  await expect(picker.getByLabel('Ngày kết thúc')).toHaveValue(next(2))
  await picker.getByLabel('Ngày bắt đầu').fill(next(1))
  await picker.getByLabel('Ngày kết thúc').fill(next(1))
  await picker.getByRole('button', { name: 'Lưu khoảng ngày' }).click()
  await expect(picker).toBeHidden()
  await expect.poll(() => task.version).toBe(2)
  expect(task).toMatchObject({ starts_on: null, due_precision: 'datetime', due_on: null, due_at: next(1) + 'T01:01:12.123456Z' })
  expect(taskApi.taskScheduleAttempts).toHaveLength(1)
  expect(taskApi.taskScheduleAttempts[0]).toMatchObject({ expected_version: 1 })
  await expect(cell(page, next(1)).getByTestId('calendar-range-grip')).toBeVisible()
})

function contrastRatio(first: number[], second: number[]) {
  const luminance = (color: number[]) => color.map(channel => {
    const s = channel / 255
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
  }).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0)
  const [dark, light] = [luminance(first), luminance(second)].sort((a, b) => a - b)
  return (light + 0.05) / (dark + 0.05)
}

test('K1 grid gives alternate outcomes a full tint, distinct icons and room for the title', async ({ page, taskApi, isMobile }, testInfo) => {
  const template = taskApi.tasks[0]
  const monday = (8 - new Date(day + 'T00:00:00Z').getUTCDay()) % 7
  const outcomes = [
    ['skipped', 'Không thực hiện', 'circle-minus', 'Việc bỏ qua'],
    ['partial', 'Hoàn thành một phần', 'contrast', 'Việc làm một phần'],
    ['unsatisfactory', 'Kết quả chưa đạt', 'circle-alert', 'Việc chưa đạt'],
  ] as const
  const tasks = outcomes.flatMap(([status, label, icon, title], index) => [false, true].map(band => ({
    task: {
      ...template, id: uuidv7(), status, title: title + ' · ' + 'ChuỗiDài'.repeat(10),
      is_private: band && status === 'unsatisfactory',
      starts_on: band ? next(monday + index * 2) : null,
      due_on: next(monday + index * 2 + (band && status === 'unsatisfactory' ? 3 : 1)),
      due_precision: 'date' as const, due_at: null,
    }, label, icon, band,
  })))
  taskApi.tasks = tasks.map(({ task }) => task)
  await openCalendar(page)
  const filter = page.getByTestId('calendar-show-task-outcomes')
  await expect(filter).toHaveAttribute('aria-pressed', 'true')
  const appearances = []
  for (const { task, label, icon, band } of tasks) {
    const tile = page.locator('[data-task-id="' + task.id + '"]')
      .and(page.getByTestId(band ? 'calendar-task-range' : 'calendar-day-chip-task'))
    const mark = tile.first().getByRole('img', { name: label, exact: true })
    const title = tile.first().getByRole('button', { name: 'Mở chi tiết ' + task.title })
    await expect(title).toBeVisible()
    await expect(mark).toBeVisible()
    await expect(mark).toHaveText('')
    await expect(tile.getByTestId('calendar-range-grip')).toHaveCount(1)
    await expect(tile.getByRole('checkbox')).toHaveCount(0)

    const appearance = await tile.first().evaluate(root => {
      const marker = root.querySelector<HTMLElement>('[data-task-outcome]')!
      const title = root.querySelector<HTMLElement>('[data-testid="calendar-task-title"], [data-testid="calendar-task-range-body"]')!
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = 1
      const paint = canvas.getContext('2d')!
      const color = (value: string) => {
        paint.clearRect(0, 0, 1, 1)
        paint.fillStyle = value
        paint.fillRect(0, 0, 1, 1)
        return Array.from(paint.getImageData(0, 0, 1, 1).data)
      }
      const style = getComputedStyle(root)
      return {
        background: color(style.backgroundColor),
        text: color(getComputedStyle(title).color),
        icon: color(getComputedStyle(marker).color),
        markerBackground: color(getComputedStyle(marker).backgroundColor),
        titleWidth: title.getBoundingClientRect().width,
        tileWidth: root.getBoundingClientRect().width,
        iconInRightHalf: marker.getBoundingClientRect().x >= root.getBoundingClientRect().x + root.getBoundingClientRect().width / 2 - 2,
        privateBorderWidth: style.borderInlineStartWidth,
        privateBorder: color(style.borderInlineStartColor),
        privateAccent: color(getComputedStyle(root).getPropertyValue('--primary')),
      }
    })
    appearances.push({ status: task.status, band, ...appearance })
    expect(appearance.background[3]).toBe(255)
    expect(appearance.markerBackground[3]).toBe(0)
    expect(appearance.titleWidth).toBeGreaterThanOrEqual(12)
    if (isMobile && !band) expect(appearance.titleWidth / appearance.tileWidth).toBeGreaterThanOrEqual(0.85)
    expect(appearance.iconInRightHalf).toBe(true)
    expect(contrastRatio(appearance.text.slice(0, 3), appearance.background.slice(0, 3))).toBeGreaterThanOrEqual(4.5)
    expect(contrastRatio(appearance.icon.slice(0, 3), appearance.background.slice(0, 3))).toBeGreaterThanOrEqual(3)

    const shape = mark.locator('svg.lucide-' + icon)
    await expect(shape).toHaveCount(1)
    if (task.status === 'partial') await expect(shape.locator('path')).not.toHaveCSS('fill', 'none')
    if (task.is_private) {
      expect(appearance.privateBorderWidth).toBe('2px')
      expect(appearance.privateBorder).toEqual(appearance.privateAccent)
      await expect(tile.first().locator('svg.lucide-lock-keyhole')).toBeVisible()
      await expect(tile.and(page.locator('[data-start-continues="true"]')).first()).toBeVisible()
    }
  }
  const backgroundOf = (status: string, band: boolean) => appearances.find(value => value.status === status && value.band === band)!.background
  for (const [status] of outcomes) expect(backgroundOf(status, true)).toEqual(backgroundOf(status, false))
  const [slate, amber, plum] = outcomes.map(([status]) => backgroundOf(status, false))
  expect(new Set([slate.join(), amber.join(), plum.join()]).size).toBe(3)
  expect(slate[2]).toBeGreaterThan(slate[0])
  expect(amber[0]).toBeGreaterThan(amber[1])
  expect(amber[1]).toBeGreaterThan(amber[2])
  expect(plum[0]).toBeGreaterThan(plum[2])
  expect(plum[2]).toBeGreaterThan(plum[1])
  await testInfo.attach('k1-outcome-tints-and-title-widths', { body: JSON.stringify(appearances, null, 2), contentType: 'application/json' })
  await cell(page, next(monday + 3)).scrollIntoViewIfNeeded()
  await page.screenshot({ path: testInfo.outputPath('k1-outcome-tints.png'), scale: 'css' })

  await filter.click()
  await expect(page.getByTestId('calendar-task-outcome')).toHaveCount(0)
  expect(taskApi.taskScheduleAttempts).toHaveLength(0)
  expect(taskApi.taskTransitionAttempts).toHaveLength(0)
})
