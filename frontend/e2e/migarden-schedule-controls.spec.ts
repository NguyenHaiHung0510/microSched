import { expect, test, type Page } from '@playwright/test'
import type { Block, Config, ConfigView, Reservation, ScheduleAuthoring, ScheduleEdit } from '../src/features/migarden/api'

const day = '2098-02-02'
const base: Config = {
  config_ref: 'fixture-v1', zone_id: 'zone-a', binding_ref: 'zone-a-v1',
  policy: { manual_duration_seconds: 900, max_session_seconds: 1800, max_window_seconds: 7200, window_seconds: 10800 },
  schedule: {
    enabled: true, effective_from: '2026-11-17T00:00:00Z', effective_until: null, duration_seconds: 45,
    recurrence: { kind: 'daily', at_local_time: '07:00' },
  },
}
const allowed = (): ScheduleAuthoring => ({
  blocks: true, reservations: true, blocks_released: true, reservations_released: true,
  expires_at: new Date(Date.now() + 45_000).toISOString(), reason: null,
})

async function schedulePage(page: Page, initial = base) {
  let desired = initial, applied = initial, capability = allowed()
  let revision = 0, blockId = 0, reservationId = 0
  const edits: ScheduleEdit[] = []
  const stamp = () => new Date().toISOString()
  const view = (): ConfigView => ({
    desired, applied, desired_saved_at: stamp(), applied_confirmed_at: stamp(),
    application_status: desired.config_ref === applied.config_ref ? 'applied' : 'pending', reason: null,
    applied_opportunities: [],
    reservation_outcomes: [],
  })
  await page.route('**/api/**', async route => {
    const request = route.request()
    const path = new URL(request.url()).pathname
    if (path === '/api/me') return route.fulfill({ json: {
      email: 'local-schedule@example.test', signed_in_at: stamp(), expires_at: '2099-01-01T00:00:00Z',
      private_until: null, private_locked_until: null, pin_is_set: true, pin_is_bootstrap: false,
      mimi_available: false, migarden_available: true,
    } })
    if (path === '/api/migarden/config' && request.method() === 'PUT') {
      const form = request.postDataJSON() as { schedule_controls: ScheduleEdit; expected_config_ref: string }
      if (form.expected_config_ref !== desired.config_ref) return route.fulfill({ status: 409, json: { detail: 'config_conflict' } })
      const edit = form.schedule_controls
      edits.push(edit)
      const current = desired.schedule_controls
      const blocks: Block[] = []
      const block_labels = { ...desired.block_labels }
      for (const entry of edit.blocks ?? []) {
        const { label, ...block } = entry
        const block_id = block.block_id ?? ++blockId
        blocks.push({ ...block, block_id })
        block_labels[block_id] = label
      }
      const reservations: Reservation[] = (edit.reservations ?? current?.reservations ?? []).map(entry =>
        ({ ...entry, reservation_id: entry.reservation_id ?? ++reservationId }))
      const schedule = { ...desired.schedule }
      if (edit.move_legacy_once && schedule.recurrence.kind === 'once') {
        reservations.push({ reservation_id: ++reservationId, at: schedule.recurrence.at, duration_seconds: schedule.duration_seconds })
        schedule.enabled = false
      }
      desired = { ...desired, config_ref: 'fixture-' + ++revision, schedule, block_labels,
        schedule_controls: { version: 'schedule-controls-v1', timezone: 'Asia/Saigon', blocks: edit.blocks ? blocks : current?.blocks ?? [], reservations } }
      return route.fulfill({ json: view() })
    }
    if (path === '/api/migarden/state') return route.fulfill({ json: {
      zone_id: 'zone-a', binding_ref: 'zone-a-v1', server_time: stamp(), connection: 'fresh',
      last_seen_at: stamp(), snapshot_received_at: stamp(),
      snapshot: { observed_at: stamp(), time_quality: 'synced', output: 'off', active_session: null,
        applied_config_ref: applied.config_ref, ready: true, blocked_reason: null },
      config: view(), schedule_authoring: capability, start_block_reason: null,
      stop_available: true, start_request: null, stop_request: null,
    } })
    if (path === '/api/readyz') return route.fulfill({ json: { status: 'ok', db: 'up', outbox_protocols: [1] } })
    return route.fulfill({ json: { items: [], next_cursor: null } })
  })
  await page.goto('/migarden?tab=config')
  await expect(page.getByRole('heading', { name: 'Khoảng chặn', exact: true })).toBeVisible()
  return {
    edits,
    acknowledge() { applied = desired },
    offline() { capability = { ...allowed(), blocks: false, reservations: false, expires_at: null, reason: 'schedule_capability_unavailable' } },
    drift() { desired = { ...desired, config_ref: 'fixture-drift-' + ++revision } },
  }
}

test('schedule B supports overnight and all-day windows, pending labels and device offline', async ({ page }) => {
  const fixture = await schedulePage(page)
  const add = page.getByRole('button', { name: 'Thêm khoảng' })
  const dialog = page.getByRole('dialog')
  const reason = 'Bảo trì 💧 ' + 'x'.repeat(70)
  await add.click()
  await dialog.getByLabel('Tên hoặc lý do').fill(reason)
  await dialog.getByRole('combobox', { name: 'Khi nào' }).click()
  await page.getByRole('option', { name: 'Hằng tuần' }).click()
  await dialog.getByRole('button', { name: 'T2', exact: true }).click()
  await dialog.getByRole('button', { name: 'CN', exact: true }).click()
  await expect(dialog.getByText('Kết thúc vào ngày hôm sau.')).toBeVisible()
  await dialog.getByRole('button', { name: 'Lưu thay đổi' }).click()
  await expect(dialog).toHaveCount(0)
  expect(fixture.edits[0].blocks).toEqual([{ label: reason, kind: 'weekly', days_of_week: [1, 7], start_local_time: '22:00', duration_minutes: 480 }])
  await expect(page.getByText('T2, CN · 22:00 → 06:00 hôm sau')).toBeVisible()
  fixture.acknowledge()
  await expect(page.getByText('ESP32 đã áp dụng', { exact: true })).toBeVisible()

  await add.click()
  await dialog.getByLabel('Tên hoặc lý do').fill('Cả ngày')
  await dialog.getByRole('combobox', { name: 'Khi nào' }).click()
  await page.getByRole('option', { name: 'Hằng tuần' }).click()
  await dialog.getByRole('button', { name: 'T4', exact: true }).click()
  await dialog.getByRole('checkbox', { name: 'Trọn ngày' }).check()
  await dialog.getByRole('button', { name: 'Lưu thay đổi' }).click()
  await expect(page.getByText('T4 · Trọn ngày')).toBeVisible()

  fixture.offline()
  await expect(add).toBeDisabled()
  await expect(page.getByText(reason)).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Lịch định kỳ', exact: true })).toBeVisible()
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(page.viewportSize()!.width)
})

test('reservation editor rejects a duplicate, retains a draft on CAS drift, then cancels one entry', async ({ page }) => {
  const fixture = await schedulePage(page)
  const add = page.getByRole('button', { name: 'Thêm lượt' })
  const dialog = page.getByRole('dialog')
  const time = () => dialog.getByLabel('Ngày và giờ tưới')
  const save = () => dialog.getByRole('button', { name: 'Lưu thay đổi' })
  await add.click()
  await time().fill(day + 'T08:30')
  await save().click()
  await expect(dialog).toHaveCount(0)
  expect(fixture.edits[0].reservations?.[0].at).toBe(day + 'T01:30:00.000Z')

  await add.click()
  await time().fill(day + 'T08:30')
  await save().click()
  await expect(dialog.getByRole('alert')).toContainText('Trùng với lượt đặt trước')
  expect(fixture.edits).toHaveLength(1)
  await time().fill(day + 'T08:31')
  fixture.drift()
  await expect(save()).toBeDisabled()
  await expect(time()).toHaveValue(day + 'T08:31')
  await dialog.getByRole('button', { name: 'Đóng' }).click()
  await expect(dialog).toHaveCount(0)

  fixture.acknowledge()
  await page.getByRole('button', { name: /Sửa hoặc hủy lượt/ }).click()
  await dialog.getByRole('button', { name: 'Hủy lượt', exact: true }).click()
  await dialog.getByRole('button', { name: 'Xác nhận hủy', exact: true }).click()
  await expect(page.getByText('Đã lưu hủy · ESP32 vẫn giữ lượt này')).toBeVisible()
  expect(fixture.edits[1].reservations).toEqual([])
})

test('a future one-time legacy schedule offers an explicit single conversion', async ({ page }) => {
  const fixture = await schedulePage(page, { ...base, schedule: { ...base.schedule,
    recurrence: { kind: 'once', at: day + 'T01:30:00Z' },
  } })
  await expect(page.getByRole('button', { name: 'Thêm lượt' })).toBeDisabled()
  await page.getByRole('button', { name: 'Chuyển lượt Một lần', exact: true }).click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText(/Lịch Một lần sẽ tắt/)).toBeVisible()
  await dialog.getByRole('button', { name: 'Lưu thay đổi' }).click()
  await expect(dialog).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Chuyển lượt Một lần', exact: true })).toHaveCount(0)
  expect(fixture.edits).toEqual([{ move_legacy_once: true }])
})
