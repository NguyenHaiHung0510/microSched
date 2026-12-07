import { describe, expect, it } from 'vitest'
import type { Command, GardenState, HistoryItem } from './api'
import { blockEndLabel, displayedSession, freshButtonState, fromLocal, localInput, reconcileRecent, uptimeLabel } from './presentation'
import { durationSeconds, intervalMinutes, MAX_INTERVAL_MINUTES } from './timeInput'

describe('N01 display boundaries', () => {
  it('projects the latest matching command into recent history while a fetch is in flight', () => {
    const item = { kind: 'remote_start', request_id: 'same', result: 'pending', reason: null } as HistoryItem
    const command = { request_id: 'same', status: 'started', reason: null } as Command
    expect(reconcileRecent([item], [command])[0].result).toBe('started')
    expect(reconcileRecent([item], [{ ...command, request_id: 'other' }])[0].result).toBe('pending')
    expect(item.result).toBe('pending')
  })

  it('round-trips civil Hanoi input independent of browser timezone', () => {
    expect(fromLocal('2026-11-18T07:00')).toBe('2026-11-18T00:00:00.000Z')
    expect(localInput('2026-11-18T00:00:00.000Z')).toBe('2026-11-18T07:00')
    expect(() => fromLocal('2026-02-30T07:00')).toThrow()
  })

  it('advances only from a fresh active observation and never turns elapsed into completion', () => {
    const state = {
      snapshot_received_at: '2026-11-18T00:00:05Z',
      server_time: '2026-11-18T00:00:06Z',
      connection: 'fresh',
      snapshot: {
        observed_at: '2026-11-18T00:00:04Z', time_quality: 'synced', output: 'on',
        active_session: { elapsed_seconds: 7, duration_seconds: 15 },
      },
    } as GardenState
    expect(displayedSession(state, 1_000, 3_000, true)).toEqual({ fresh: true, live: true, elapsed: 11 })
    expect(displayedSession(state, 1_000, 14_999, true)).toEqual({ fresh: true, live: true, elapsed: 15 })
    expect(displayedSession(state, 1_000, 15_000, true)).toEqual({ fresh: false, live: false, elapsed: 7 })
    expect(displayedSession(state, 1_000, 3_000, false)).toEqual({ fresh: false, live: false, elapsed: 7 })
  })
})

describe('miGarden human time units', () => {
  it('validates the same exact duration and bounds in seconds and minutes', () => {
    expect(durationSeconds({ amount: '0.25', unit: 'minutes' })).toBe(15)
    expect(durationSeconds({ amount: '15', unit: 'seconds' })).toBe(15)
    expect(durationSeconds({ amount: '16', unit: 'seconds' })).toBeNull()
    expect(durationSeconds({ amount: '30', unit: 'seconds' }, 15)).toBeNull()
    expect(durationSeconds({ amount: '180', unit: 'minutes' })).toBe(10_800)
    expect(durationSeconds({ amount: '180.25', unit: 'minutes' })).toBeNull()
  })

  it('round-trips whole wire minutes through hours and days without rounding invalid entries', () => {
    for (const minutes of [1, 90, 1_440, MAX_INTERVAL_MINUTES]) {
      expect(intervalMinutes({ amount: String(minutes / 60), unit: 'hours' })).toBe(minutes)
      expect(intervalMinutes({ amount: String(minutes / 1440), unit: 'days' })).toBe(minutes)
    }
    expect(intervalMinutes({ amount: '1.01', unit: 'hours' })).toBeNull()
    expect(intervalMinutes({ amount: '1.5', unit: 'minutes' })).toBeNull()
    expect(intervalMinutes({ amount: String(MAX_INTERVAL_MINUTES + 1), unit: 'minutes' })).toBeNull()
  })

  it.each([[59, 'Dưới 1 phút'], [60, '1 phút'], [3599, '59 phút'], [3600, '1 giờ'], [86_399, '23 giờ'], [86_400, '1 ngày'], [710_040, '8 ngày']])(
    'floors %d seconds of uptime to %s', (seconds, label) => expect(uptimeLabel(seconds)).toBe(label),
  )
})

describe('FB02 display evidence', () => {
  it('uses a fixed Hanoi day/month and adds the year only across a local-year boundary', () => {
    const end = '2026-12-31T17:20:00Z'
    expect(blockEndLabel(end, Date.parse('2026-12-31T16:59:00Z'))).toBe('00:20 · 01/01/2027')
    expect(blockEndLabel(end, Date.parse('2026-12-31T17:00:00Z'))).toBe('00:20 · 01/01')
  })

  it('requires the matching snapshot and stops showing buttons at the earlier sample deadline', () => {
    const observed_at = '2026-12-07T00:00:00Z'
    const snapshot_received_at = '2026-12-07T00:00:04Z'
    const button_state = { green_pressed: false, red_pressed: true, observed_at, snapshot_received_at }
    const state = { connection: 'fresh', snapshot: { observed_at, time_quality: 'holdover' },
      snapshot_received_at, button_state } as GardenState
    const sampleTime = Date.parse(observed_at)
    expect(freshButtonState(state, sampleTime + 14_999)).toEqual(button_state)
    expect(freshButtonState(state, sampleTime + 15_000)).toBeNull()
    expect(freshButtonState({ ...state, snapshot_received_at: observed_at }, sampleTime + 4000)).toBeNull()
    expect(freshButtonState({ ...state, button_state: undefined }, sampleTime + 4000)).toBeNull()
  })
})
