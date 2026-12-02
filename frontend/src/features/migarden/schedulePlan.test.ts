import { describe, expect, it } from 'vitest'
import type { Config, ConfigView, ScheduleAuthoring } from './api'
import { explainReason } from './presentation'
import { blockDescription, canAuthorSchedule, hasReservationCollision, reservationStatus, weeklyEnd, weeklyLength } from './schedulePlan'

describe('Khu A schedule controls', () => {
  it('round-trips overnight, all-day and multi-day weekly windows in human units', () => {
    const window = { kind: 'weekly', start_local_time: '22:00', days_of_week: [1, 7], duration_minutes: 480 } as const
    const overnight = { ...window, days_of_week: [...window.days_of_week] }
    expect(weeklyLength('22:00', '06:00', 'auto')).toBe(480)
    expect(weeklyEnd(overnight)).toEqual({ clock: '06:00', day: 1 })
    expect(blockDescription(overnight)).toBe('T2, CN · 22:00 → 06:00 hôm sau')
    expect(blockDescription({ ...overnight, start_local_time: '00:00', duration_minutes: 1440 })).toBe('T2, CN · Trọn ngày')
    expect(weeklyLength('22:00', '06:00', '2')).toBe(1920)
    expect(() => weeklyLength('22:00', '22:00', 'auto')).toThrow('Trọn ngày')
    expect(() => weeklyLength('06:00', '22:00', '7')).toThrow('7 ngày')
  })

  it('checks reservation minutes across different UTC representations', () => {
    const entries = [{ at: '2026-12-07T01:00:00Z', duration_seconds: 45 }]
    expect(hasReservationCollision(entries, '2026-12-07T01:00:00.000Z')).toBe(true)
    expect(hasReservationCollision(entries, '2026-12-07T01:01:00Z')).toBe(false)
  })

  it('closes authoring on expiry or offline', () => {
    const at = Date.parse('2026-12-07T01:00:00Z')
    const caps: ScheduleAuthoring = {
      blocks: true, reservations: true, blocks_released: true, reservations_released: true,
      expires_at: new Date(at).toISOString(), reason: null,
    }
    expect(canAuthorSchedule(caps, at - 1, true)).toBe(true)
    expect(canAuthorSchedule(caps, at, true)).toBe(false)
    expect(canAuthorSchedule(caps, at - 1, false)).toBe(false)
    expect(canAuthorSchedule(undefined, at - 1, true)).toBe(false)
  })

  it('shows the old applied reservation until matching time and duration, and matches receipts by minute', () => {
    const old = { reservation_id: 17, at: '2026-12-07T01:00:00Z', duration_seconds: 45 }
    const changed = { ...old, at: '2026-12-07T02:00:00Z', duration_seconds: 60 }
    const applied = { schedule_controls: { reservations: [old] } } as Config
    const config = {
      applied, reservation_outcomes: [{ reservation_id: 17, scheduled_at: old.at, result: 'skipped', reason: 'BUSY' }],
    } as ConfigView
    const before = Date.parse('2026-12-07T00:00:00Z')
    expect(reservationStatus(config, changed, before)).toEqual({
      installed: old, exact: false, outcome: undefined, past: false,
    })
    expect(reservationStatus(config, old, before).outcome?.reason).toBe('BUSY')
  })

  it('uses only the supplied immutable block attribution in reason text', () => {
    const block = { config_ref: 'applied-1', block_id: 4, label: 'Lý do cũ 💧' }
    expect(explainReason('BLOCK_WINDOW_ACTIVE', block)).toBe('Khoảng chặn · Lý do cũ 💧')
    expect(explainReason('BLOCK_WINDOW_ACTIVE')).toBe('Đang trong khoảng chặn tưới.')
  })
})
