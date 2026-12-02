import { expect, test, type Page, type Route } from '@playwright/test'

async function fixture(page: Page, confirmed = false, sampledAt?: string, upcoming = false) {
  let browserAt = Date.now()
  const stamp = () => new Date(browserAt).toISOString()
  const old = { config_ref: 'synthetic-old-on', zone_id: 'zone-a', binding_ref: 'zone-a-v1', policy: { manual_duration_seconds: 900, max_session_seconds: 1800, max_window_seconds: 7200, window_seconds: 10800 }, schedule: { enabled: true, effective_from: '2026-11-01T00:00:00Z', effective_until: null, duration_seconds: 60, recurrence: { kind: 'daily', at_local_time: '17:20' } } }
  const saved = { ...old, config_ref: 'synthetic-new-off', schedule: { ...old.schedule, enabled: upcoming } }
  const paused = { status: 'paused', config_ref: saved.config_ref, next_at: null, day: null, duration_seconds: null, day_total_seconds: null }
  const on = { status: 'scheduled', config_ref: old.config_ref, next_at: '2099-11-22T10:20:00Z', day: '2099-11-22', duration_seconds: 60, day_total_seconds: 60 }
  const planned = upcoming ? { ...on, config_ref: saved.config_ref, next_at: '2026-12-02T00:40:00Z', day: '2026-12-02', duration_seconds: 30, day_total_seconds: 30 } : paused
  const projection = { saved: planned, last_confirmed: confirmed ? planned : on, application_status: confirmed ? 'applied' : 'pending', possible_previous_run: !confirmed }
  const config = () => ({ desired: saved, applied: confirmed ? saved : old, desired_saved_at: stamp(), applied_confirmed_at: stamp(), application_status: projection.application_status, reason: null, schedule_projection: projection })
  const calls: string[] = []
  let hold = false
  let pending: Route | undefined
  const state = () => ({ zone_id: 'zone-a', binding_ref: 'zone-a-v1', server_time: stamp(), connection: 'fresh', last_seen_at: stamp(), snapshot_received_at: stamp(), snapshot: { observed_at: stamp(), time_quality: 'synced', output: 'off', active_session: null, applied_config_ref: confirmed ? saved.config_ref : old.config_ref, ready: true, blocked_reason: null }, config: config(), start_block_reason: confirmed ? null : 'config_not_applied', stop_available: true, start_request: null, stop_request: null, next_schedule: confirmed ? planned : on, health: sampledAt ? { sample_id: 'synthetic-sample', received_at: stamp(), sample: { build_id: 'synthetic-release', boot_id: 'boot-demo', sampled_at: sampledAt, time_quality: 'synced', uptime_seconds: 710040, reset_reason: 1, free_heap: 180000, minimum_heap: 150000, wifi_phase: 'CONNECTED', sync_status: 'OK', pending_reports: 0, evidence_gaps: 0 } } : null })
  await page.route('**/api/**', async route => {
    browserAt = await page.evaluate(() => Date.now())
    const url = new URL(route.request().url()), path = url.pathname
    calls.push(path + url.search)
    if (path === '/api/me') return route.fulfill({ json: { email: 'synthetic@example.test', signed_in_at: stamp(), expires_at: '2099-01-01T00:00:00Z', private_until: null, private_locked_until: null, pin_is_set: true, pin_is_bootstrap: false, mimi_available: true, migarden_available: true } })
    if (path === '/api/migarden/state') { if (hold) { pending = route; return }; return route.fulfill({ json: state() }) }
    if (path === '/api/migarden/daily') return route.fulfill({ json: { days: [], forecast: on, schedule_projection: projection } })
    if (path === '/api/migarden/history') return route.fulfill({ json: { items: [{ id: 'v:synthetic-new-off', kind: 'schedule_paused', source: null, result: null, reason: null, occurred_at: stamp(), received_at: null, time_quality: 'server', config_ref: saved.config_ref, config_known: true, session_id: null, request_id: null, duration_seconds: null, planned_duration_seconds: null, scheduled_at: null, started_at: null, ended_at: null, evidence: [] }], next_cursor: null, coverage: 'partial', totals: null } })
    if (path === '/api/migarden/config/versions') return route.fulfill({ json: { items: [{ config_ref: saved.config_ref, saved_at: stamp(), bundle: saved, is_saved: true }, { config_ref: old.config_ref, saved_at: '2026-11-21T10:00:00Z', bundle: old, is_last_confirmed: true }], next_cursor: null } })
    if (path.startsWith('/api/migarden/config/versions/')) {
      const ref = decodeURIComponent(path.split('/').at(-1)!)
      return route.fulfill({ json: { config_ref: ref, saved_at: stamp(), bundle: ref === saved.config_ref ? saved : old, previous_ref: ref === saved.config_ref ? old.config_ref : null, previous_bundle: ref === saved.config_ref ? old : null, schedule_changed: true, last_confirmed_ref: old.config_ref, evidence: [] } })
    }
    if (path === '/api/migarden/health') return route.fulfill({ json: { items: [], boots: [], next_cursor: null } })
    if (path === '/api/readyz') return route.fulfill({ json: { status: 'ok', db: 'up', outbox_protocols: [1] } })
    return route.fulfill({ json: { items: [], next_cursor: null } })
  })
  return { calls, hold: () => { hold = true }, release: async () => { hold = false; await pending?.fulfill({ json: state() }); pending = undefined } }
}

test('N04 A opens exact immutable version, seven days, OFF pending and unchanged five shortcuts', async ({ page }, info) => {
  const cell = await fixture(page)
  await page.goto('/migarden')
  await expect(page.getByTestId('garden-health')).toContainText('Chưa có dữ liệu sức khỏe')
  await expect(page.getByTestId('garden-next-schedule').getByText('Đã lưu tạm dừng · Chờ ESP xác nhận', { exact: true })).toBeVisible()
  await expect(page.getByText(/Có thể vẫn tưới/)).toBeVisible()
  await page.getByRole('button', { name: 'Cấu hình', exact: true }).click()
  await page.getByRole('button', { name: 'Xem bản đã lưu', exact: true }).click()
  await expect(page).toHaveURL(/tab=history&version=synthetic-new-off/)
  const versions = page.getByTestId('garden-versions')
  await expect(versions.getByRole('heading', { name: 'Bản synthetic-new-off', exact: true })).toBeVisible()
  await expect(versions).toContainText('Chưa có báo cáo áp dụng/từ chối')
  const history = cell.calls.find(call => call.includes('/history?view=sessions'))!
  const params = new URL('http://synthetic.test' + history).searchParams
  expect((Date.parse(params.get('to_day')!) - Date.parse(params.get('from_day')!)) / 86_400_000).toBe(6)
  expect(params.get('category')).toBe('all')
  const shortcuts = page.getByRole('tablist', { name: 'Chọn nội dung' })
  await expect(shortcuts.getByRole('tab')).toHaveCount(info.project.name === 'mobile' ? 5 : 6)
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
  await page.screenshot({ path: info.outputPath('n04-history.png'), fullPage: true })
})

test('D190 overview keeps the agenda, device details and 7/30-day output evidence actionable', async ({ page }, info) => {
  const cell = await fixture(page, true, new Date(Date.now() - 180_000).toISOString(), true)
  cell.hold()
  const recent = {
    id: 'synthetic-terminal', kind: 'session_ended', source: 'remote', result: 'completed',
    reason: 'DEADLINE', occurred_at: '2026-12-01T00:40:30Z', received_at: '2026-12-01T00:40:31Z', time_quality: 'synced',
    session_id: 'synthetic-session', request_id: null, config_ref: 'synthetic-new-off', config_known: true,
    duration_seconds: 30, planned_duration_seconds: 30, scheduled_at: null,
  }
  await page.route('**/api/migarden/history?limit=4', route => route.fulfill({
    json: { items: [recent, { ...recent, id: 'synthetic-scheduled', source: 'schedule', duration_seconds: 15 }], next_cursor: null, coverage: 'partial' },
  }))
  await page.route(/\/api\/migarden\/daily\?days=(7|30)$/, route => {
    const count = Number(new URL(route.request().url()).searchParams.get('days'))
    const days = Array.from({ length: count }, (_, index) => ({
      day: new Date(Date.UTC(2026, 11, index - count + 2)).toISOString().slice(0, 10),
      coverage: index % 4 === 0 ? 'unknown' : 'partial',
      schedule_seconds: index % 4 === 0 ? null : 30 * (index % 10 + 1), remote_seconds: index % 4 === 0 ? null : 30, local_button_seconds: null,
      plant_seconds: index === 1 ? 60 : null,
    }))
    return route.fulfill({
      json: { days, forecast: { status: 'scheduled', config_ref: 'synthetic-new-off', next_at: '2026-12-02T00:40:00Z', day: '2026-12-02', duration_seconds: 30, day_total_seconds: 30 } },
    })
  })
  await page.goto('/migarden')
  const next = page.getByTestId('garden-next-schedule')
  const chart = page.getByTestId('migarden-chart')
  const health = page.getByTestId('garden-health')
  const activity = page.getByTestId('garden-recent').getByRole('button', { name: /Bật đầu ra · Tự do/ })
  const chartTitle = chart.getByRole('heading', { name: 'Thời gian đầu ra theo ngày' })
  await expect(chartTitle).toBeVisible()
  await expect(chart.getByLabel('Biểu đồ 7 ngày theo giờ Hà Nội')).toBeVisible()
  await expect(next).toHaveCount(0)
  await expect.poll(() => cell.calls.filter(call => call === '/api/migarden/state').length).toBe(1)
  await cell.release()
  await expect(next).toContainText('07:40')
  await expect(next).toContainText('30 giây')
  await expect(activity).toBeVisible()
  await expect(health).toContainText('8 ngày')
  await expect(chartTitle).toBeVisible()
  const orderedCards = page.locator('[data-testid="garden-next-schedule"], [data-testid="garden-recent"], [data-testid="migarden-chart"], [data-testid="garden-health"]')
  expect(await orderedCards.evaluateAll(cards => cards.map(card => card.getAttribute('data-testid'))))
    .toEqual(['garden-next-schedule', 'garden-recent', 'migarden-chart', 'garden-health'])
  await expect(chart.getByRole('button', { name: '7 ngày', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await expect(chart.getByRole('button', { name: /Thiếu dữ liệu/ })).toHaveCount(2)
  await expect(chart.getByRole('definition')).toHaveText(['13 phút 30 giây', '1 phút'])
  const widths = await page.evaluate(() => ({ viewport: innerWidth, document: document.documentElement.scrollWidth }))
  expect(widths.document).toBeLessThanOrEqual(widths.viewport)
  await info.attach('overview-widths', { body: JSON.stringify(widths), contentType: 'application/json' })
  await page.screenshot({ path: info.outputPath('tong-quan.png'), fullPage: true })

  await activity.click()
  const details = page.getByRole('dialog', { name: 'Bật đầu ra · Tự do' })
  await expect(details).toContainText('Kết quả lượt tưới')
  await expect(details).toContainText('Từ web')
  await expect(details.getByRole('definition').filter({ hasText: 'Chưa ghi nhận' })).toBeVisible()
  await expect(details.getByRole('button', { name: 'Xem phiên bản' })).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(activity).toBeFocused()
  await health.getByRole('button', { name: 'Chi tiết thiết bị' }).click()
  await expect(health.getByText('Bật nguồn', { exact: true })).toBeVisible()
  await expect(health.getByText('1', { exact: true })).toBeVisible()
  await expect(health).toContainText('8 ngày 5 giờ 14 phút (710040 giây)')

  await chart.getByRole('button', { name: '30 ngày', exact: true }).click()
  await expect(chart.getByLabel('Biểu đồ 30 ngày theo giờ Hà Nội')).toBeVisible()
  await chart.getByRole('button', { name: 'Xem số liệu theo ngày' }).click()
  const table = chart.getByRole('table', { name: /Số liệu đầu ra theo ngày/ })
  await expect(table.getByRole('row')).toHaveCount(32)
  await expect(table.getByText('Thiếu dữ liệu', { exact: true })).toHaveCount(8)
  await expect(table.getByText('Dự kiến · 30 giây')).toBeVisible()
  await expect(table.getByRole('columnheader', { name: 'Tưới cây', exact: true })).toBeVisible()
  await expect(table.locator('td:last-child').getByText('1 phút', { exact: true })).toHaveCount(1)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(widths.viewport)
  await next.getByRole('button', { name: 'Mở lịch' }).click()
  await expect(page.getByRole('heading', { name: 'Lịch tưới', exact: true })).toBeVisible()
})

test('N03 visible idle quiets all read timers, closed Mimi list stays quiet, restore revalidates before START', async ({ page }) => {
  await page.clock.install()
  const cell = await fixture(page, true)
  await page.goto('/migarden')
  await expect(page.getByRole('button', { name: 'Tưới ngay', exact: true })).toBeEnabled()
  await page.clock.fastForward(301_000)
  await page.waitForTimeout(20)
  await expect(page.getByTestId('app-live-status')).toHaveText('Web · Tạm dừng cập nhật')
  const settled = cell.calls.length
  await page.clock.fastForward(350_000)
  await page.waitForTimeout(20)
  expect(cell.calls.length).toBe(settled)
  expect(cell.calls.filter(call => call.includes('/mimi/conversations'))).toHaveLength(0)
  cell.hold()
  await page.getByRole('heading', { name: 'miGarden', exact: true }).click()
  await expect(page.getByRole('button', { name: 'Tưới ngay', exact: true })).toBeDisabled()
  await expect.poll(() => cell.calls.length).toBeGreaterThan(settled)
  await cell.release()
  await expect(page.getByRole('button', { name: 'Tưới ngay', exact: true })).toBeEnabled()
})


test('N04 shows how old an ESP sample is separately from when the server received it', async ({ page }) => {
  await fixture(page, true, new Date(Date.now() - 180 * 60_000).toISOString())
  await page.goto('/migarden')
  const health = page.getByTestId('garden-health')
  await health.getByRole('button', { name: 'Chi tiết thiết bị' }).click()
  await expect(health).toContainText('Server nhận mẫu')
  await expect(health).toContainText(/Tuổi mẫu.*(?:180 phút|3 giờ)/)
})


test('A228 matching background GET preserves the accepted output label and START', async ({ page }) => {
  await page.clock.install()
  const cell = await fixture(page, true)
  await page.goto('/migarden')
  const title = page.getByTestId('garden-now').locator('p').first()
  await expect(page.getByRole('button', { name: 'Tưới ngay', exact: true })).toBeEnabled()
  const accepted = await title.innerText()
  const before = cell.calls.filter(call => call === '/api/migarden/state').length
  cell.hold()
  await page.clock.runFor(1000)
  await expect.poll(() => cell.calls.filter(call => call === '/api/migarden/state').length).toBeGreaterThan(before)
  await expect.soft(title).toHaveText(accepted)
  await expect(page.getByRole('button', { name: 'Tưới ngay', exact: true })).toBeEnabled()
  await cell.release()
})
