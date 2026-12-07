import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  isSameCalendarPosition, planCalendarMove, resizeTaskSchedule, shiftedAnnotation,
  shiftedTaskSchedule, taskSchedule, validMoveDay,
} from './calendar-move'
import { calendarTaskRanges, tasksByOccupiedDay } from './calendar-task-ranges'
import { layoutWeekRanges } from './calendar-ranges'
import type { CalendarTask, DayAnnotation } from './calendar-scroll'

vi.mock('@/outbox/core', () => ({ barrier: vi.fn(), getSnapshot: vi.fn(), subscribe: vi.fn(), unlocked: vi.fn() }))
vi.mock('@/outbox/adapters', () => ({ taskRequest: vi.fn() }))
vi.mock('@/api', () => ({ apiRequest: vi.fn() }))
afterEach(() => vi.restoreAllMocks())

describe('calendar move temporal shape', () => {
  it('keeps date-only shape and the full previous snapshot for undo', () => {
    const before = { due_precision: 'date' as const, due_on: '2026-10-26', due_at: null }
    expect(shiftedTaskSchedule(before, '2026-11-01')).toEqual({ ...before, due_on: '2026-11-01' })
    expect(taskSchedule(before)).toEqual(before)
  })
  it('shifts the VN day and preserves clock including seconds and milliseconds', () => {
    const before = { due_precision: 'datetime' as const, due_on: null, due_at: '2026-10-26T23:30:45.123+07:00' }
    const after = shiftedTaskSchedule(before, '2026-11-01')
    expect(after.due_precision).toBe('datetime')
    expect(after.due_on).toBeNull()
    expect(Date.parse(after.due_at!)).toBe(Date.parse('2026-11-01T23:30:45.123+07:00'))
    expect(taskSchedule(before).due_at).toBe(before.due_at)
    expect(shiftedTaskSchedule({ ...before, due_at: '2026-10-26T23:30:45.123456+07:00' }, '2026-11-01').due_at)
      .toBe('2026-11-01T16:30:45.123456Z')
  })
  it('moves a middle-grabbed range across a month without changing inclusive duration', () => {
    expect(shiftedAnnotation({ starts_on: '2026-10-26', ends_on: '2026-10-28' }, '2026-10-27', '2026-10-31'))
      .toEqual({ starts_on: '2026-10-30', ends_on: '2026-11-01' })
    expect(shiftedAnnotation({ starts_on: '2026-10-26', ends_on: '2026-10-26' }, '2026-10-26', '2026-11-01'))
      .toEqual({ starts_on: '2026-11-01', ends_on: '2026-11-01' })
  })
  it('rejects malformed dates and grabs outside the range before mutation', () => {
    expect(validMoveDay('2026-02-30')).toBe(false)
    expect(validMoveDay('')).toBe(false)
    expect(() => shiftedTaskSchedule({ due_precision: 'none', due_on: null, due_at: null }, '')).toThrow()
    expect(() => shiftedAnnotation({ starts_on: '2026-10-26', ends_on: '2026-10-28' }, '2026-10-29', '2026-11-01')).toThrow()
  })
  it('shifts a Task grabbed in the middle and keeps its actual local end precision', () => {
    const original = {
      due_precision: 'datetime' as const, starts_on: '2026-10-28',
      due_on: null, due_at: '2026-10-31T17:00:12.123456Z',
    }
    expect(shiftedTaskSchedule(original,'2026-11-03','2026-10-30')).toEqual({
      ...original, starts_on: '2026-11-01', due_at: '2026-11-04T17:00:12.123456Z',
    })
    expect(resizeTaskSchedule(original,'start','2026-10-27')).toEqual({ ...original, starts_on: '2026-10-27' })
    expect(() => resizeTaskSchedule(original,'start','2026-11-02')).toThrow('trước hoặc cùng ngày')
    expect(resizeTaskSchedule(original,'end','2026-10-28').starts_on).toBeNull()
  })
  it('gives a one-day Task two independent resize directions', () => {
    const oneDay = { due_precision: 'date' as const, due_on: '2026-11-01', due_at: null }
    expect(resizeTaskSchedule(oneDay,'start','2026-10-30')).toEqual({ ...oneDay, starts_on: '2026-10-30' })
    expect(resizeTaskSchedule(oneDay,'end','2026-11-03')).toEqual({ ...oneDay, starts_on: '2026-11-01', due_on: '2026-11-03' })
  })
  it('extends either side of a timed one-day Task and skips in-range changes', () => {
    const item = {
      id: 'timed', title: 'Task synthetic', version: 1, is_private: false,
      due_precision: 'datetime', due_on: null, due_at: '2026-12-12T17:00:05.123456Z',
    } as CalendarTask
    const target = { kind: 'task', item, grabbedDay: '2026-12-13', intent: 'extend' } as const
    expect(planCalendarMove(target, '2026-12-10')).toMatchObject({
      after: { due_precision: 'datetime', due_on: null, due_at: item.due_at, starts_on: '2026-12-10' },
      expectedVersion: 1, id: item.id,
    })
    expect(planCalendarMove(target, '2026-12-15').after).toEqual({
      due_precision: 'datetime', due_on: null, due_at: '2026-12-14T17:00:05.123456Z', starts_on: '2026-12-13',
    })
    expect(isSameCalendarPosition(planCalendarMove(target, '2026-12-13'))).toBe(true)
    expect(() => planCalendarMove(target, '2026-02-30')).toThrow('Chọn ngày hợp lệ.')
  })

  it('sets both explicit dates together, including shortening to one day', () => {
    const item = {
      id: 'timed', title: 'Task synthetic', is_private: false,
      due_precision: 'datetime', due_on: null, due_at: '2026-12-15T10:12:05.123456Z', starts_on: '2026-12-10',
    } as CalendarTask
    const target = { kind: 'task', item, grabbedDay: '2026-12-10', intent: 'range' } as const
    expect(planCalendarMove(target, { starts_on: '2026-12-13', ends_on: '2026-12-13' }).after).toEqual({
      due_precision: 'datetime', due_on: null, due_at: '2026-12-13T10:12:05.123456Z', starts_on: null,
    })
    expect(() => planCalendarMove(target, { starts_on: '2026-12-14', ends_on: '2026-12-13' })).toThrow('trước hoặc cùng')
  })

  it('projects only the allowed dates from an annotation range picker submission', () => {
    const item = {
      id: 'annotation', label: 'Dấu ngày synthetic', color: 'rose', note_md: 'Ghi chú synthetic',
      is_private: true, starts_on: '2026-12-10', ends_on: '2026-12-15', created_at: null, updated_at: null,
    } satisfies DayAnnotation
    const target = { kind: 'annotation', item, grabbedDay: item.starts_on, intent: 'range' } as const
    const operation = planCalendarMove(target, { ...item, ends_on: '2026-12-13' })
    expect(operation.after).toEqual({ starts_on: '2026-12-10', ends_on: '2026-12-13' })
  })

  it('groups overlap once per requested day and clips week/month lanes', () => {
    const task = { id: 'a', starts_on: '2026-10-31', due_precision: 'date', due_on: '2026-11-04' } as CalendarTask
    const second = { ...task, id: 'b', starts_on: '2026-11-02' }
    const grouped = tasksByOccupiedDay([task, task],{from:'2026-11-01',to:'2026-11-03'})
    expect([...grouped]).toEqual([['2026-11-01',[task]],['2026-11-02',[task]],['2026-11-03',[task]]])
    const boundary = ['2026-10-26','2026-10-27','2026-10-28','2026-10-29','2026-10-30','2026-10-31','2026-11-01']
    expect(layoutWeekRanges(boundary,'2026-11',calendarTaskRanges([task]),2).segments[0]).toMatchObject({
      firstColumn:6,lastColumn:6,continuesBefore:true,continuesAfter:true,
    })
    const next = ['2026-11-02','2026-11-03','2026-11-04','2026-11-05','2026-11-06','2026-11-07','2026-11-08']
    expect(layoutWeekRanges(next,'2026-11',calendarTaskRanges([task,second]),2).segments.map(band => band.lane)).toEqual([0,1])
  })
})
