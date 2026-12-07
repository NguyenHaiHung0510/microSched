import type { Page } from '@playwright/test'
import { test, expect } from './fixtures/tasks'

function measure(page: Page) {
  return page.evaluate(() => {
    function box(element: Element | null | undefined) {
      if (!element) return null
      const { x, y, width, height } = element.getBoundingClientRect()
      return { x, y, width, height }
    }
    const scroll = document.querySelector('[data-testid="calendar-scroll-container"]')!
    const scrollBox = scroll.getBoundingClientRect()
    const anchor = [...scroll.querySelectorAll<HTMLElement>('[data-testid="calendar-day-cell"]')]
      .find(day => day.getBoundingClientRect().bottom > scrollBox.top + 1)
    return {
      viewport: [innerWidth, innerHeight],
      header: box(document.querySelector('[data-testid="app-header"]')),
      actions: box(document.querySelector('[data-testid="app-header-actions"]')),
      trigger: box(document.querySelector('[data-testid="outbox-trigger"]')),
      scroll: box(scroll), scrollTop: scroll.scrollTop, anchor: anchor?.dataset.day, anchorBox: box(anchor),
      pageScroll: window.scrollY,
      recoveryInFlow: !!scroll.closest('#app-domain-panel')?.querySelector('[data-testid="calendar-move-recovery"]'),
      toast: document.querySelector('[data-sonner-toast]')?.textContent ?? null,
    }
  })
}

test('keeps the header and calendar anchor still across a delayed rejected drag', async ({ page, taskApi, isMobile }, info) => {
  test.skip(isMobile, 'Native drag is desktop-only')
  const month = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Ho_Chi_Minh', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date()).slice(0, 7)
  const task = taskApi.tasks[0]
  const fromDay = month + '-11', toDay = month + '-12'
  Object.assign(task, { title: 'Việc mẫu đo điểm neo', due_precision: 'date', due_on: fromDay, due_at: null })
  taskApi.tasks = [task]
  let release!: () => void
  const held = new Promise<void>(resolve => { release = resolve })
  let sends = 0
  await page.route('**/api/calendar/**', route => route.fulfill({ json: { items: [] } }))
  await page.route('**/api/tasks/*/schedule', async route => {
    sends++
    await held
    return route.fulfill({ status: 422, json: { detail: 'Lịch mẫu bị từ chối.' } })
  })
  const cell = (date: string) => page.locator(`[data-testid="calendar-day-cell"][data-day="${date}"]`)
  const chip = cell(fromDay).getByTestId('calendar-task-title')
  await page.goto('/')
  await page.getByRole('tab', { name: 'Lịch', exact: true }).click()
  await cell(toDay).scrollIntoViewIfNeeded()
  await chip.scrollIntoViewIfNeeded()
  await expect(chip).toBeVisible()
  const trigger = page.getByTestId('outbox-trigger')
  const dot = page.getByTestId('outbox-indicator')
  const panel = page.getByTestId('outbox-panel')
  try {
    await expect(trigger).toBeVisible()
    await expect(dot).toHaveCount(0)
    const before = await measure(page)
    expect(before.trigger).toMatchObject({ width: 44, height: 44 })
    expect(before.anchor).toBeDefined()
    await page.screenshot({ path: info.outputPath('01-empty.png') })
    await chip.dragTo(cell(toDay))
    await expect.poll(() => sends).toBe(1)
    await expect(dot).toBeVisible()
    await expect(panel).toBeHidden()
    const pending = await measure(page)
    await page.screenshot({ path: info.outputPath('02-pending.png') })
    expect(pending).toEqual(before)
    release()
    await expect(chip).toBeVisible()
    await expect(panel).toBeHidden()
    await expect(dot).toBeVisible()
    const rejected = await measure(page)
    await page.screenshot({ path: info.outputPath('03-rejected.png') })
    expect(rejected).toEqual(before)
    expect(task.due_on).toBe(fromDay)
    await trigger.click()
    await expect(panel.getByTestId('outbox-row')).toHaveCount(1)
    await expect(panel.getByTestId('calendar-move-result')).toHaveCount(0)
    await expect(panel.getByRole('button', { name: 'Hoàn tác', exact: true })).toHaveCount(0)
    await page.screenshot({ path: info.outputPath('04-rejected-outbox.png') })
    await panel.getByRole('button', { name: 'Bỏ thay đổi', exact: true }).click()
    await page.getByRole('alertdialog').or(page.getByRole('dialog', { name: 'Bỏ thay đổi chưa được áp dụng?' }))
      .getByRole('button', { name: 'Bỏ thay đổi', exact: true }).click()
    await expect(dot).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    const empty = await measure(page)
    expect(empty).toEqual(before)
    expect(sends).toBe(1)
    const measurements = { before, pending, rejected, empty }
    console.info('CALREM_LAYOUT', JSON.stringify(measurements))
    await info.attach('calrem-layout', { body: JSON.stringify(measurements, null, 2), contentType: 'application/json' })
  } finally {
    release()
  }
})
