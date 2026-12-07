import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'

import { CalendarWeek } from './CalendarWeek'
import { columnAtPointer, layoutWeekRanges } from './calendar-ranges'
import { annotationsByDay, monthWeeks, type CalendarTask, type DayAnnotation } from './calendar-scroll'
import { tasksByOccupiedDay } from './calendar-task-ranges'

const rangeGrip = { start: () => true, open: () => {} }
const week = monthWeeks(2026, 11).find(row => row.days.includes('2026-11-28'))!
const monthBoundaryWeek = monthWeeks(2026, 12)[0]
const annotation = (id: string, starts_on: string, ends_on: string): DayAnnotation => ({
  id, starts_on, ends_on, label: id, color: 'teal', is_private: false, note_md: null, created_at: null, updated_at: null,
})

describe('calendar week bands', () => {
  it('lays out each item once per rendered week and marks both month and week continuation', () => {
    const span = annotation('Xuyên tháng', '2026-11-28', '2026-12-08')
    expect(layoutWeekRanges(week.days, '2026-11', [span], 2).segments).toEqual([{
      item: span, lane: 0, firstColumn: 5, lastColumn: 6, continuesBefore: false, continuesAfter: true,
    }])
    const monday = monthWeeks(2026, 11).find(row => row.days[0] === '2026-11-30')!
    expect(layoutWeekRanges(monday.days, '2026-11', [span], 2).segments).toMatchObject([{
      firstColumn: 0, lastColumn: 0, continuesBefore: true, continuesAfter: true,
    }])
    expect(layoutWeekRanges(monthBoundaryWeek.days, '2026-12', [span], 2).segments).toMatchObject([{
      firstColumn: 1, lastColumn: 6, continuesBefore: true, continuesAfter: true,
    }])
  })

  it('keeps deterministic lanes across source ordering, with per-day overflow', () => {
    const first = annotation('a', '2026-11-27', '2026-12-02')
    const second = annotation('b', '2026-11-30', '2026-12-02')
    const third = annotation('c', '2026-12-01', '2026-12-02')
    const single = annotation('d', '2026-12-03', '2026-12-03')
    const input = [first, second, third, single]
    const december = layoutWeekRanges(monthBoundaryWeek.days, '2026-12', input, 2)
    const november = layoutWeekRanges(monthBoundaryWeek.days, '2026-11', input, 2)
    expect(december).toEqual(layoutWeekRanges(monthBoundaryWeek.days, '2026-12', [...input].reverse(), 2))
    expect(december.segments.map(({ item, lane }) => [item.id, lane])).toEqual([['a', 0], ['b', 1], ['d', 0]])
    expect(november.segments.map(({ item, lane }) => [item.id, lane])).toEqual([['a', 0], ['b', 1]])
    expect([...december.overflow]).toEqual([['2026-12-01', 1], ['2026-12-02', 1]])
    expect(annotationsByDay([first], { from: '2026-12-01', to: '2026-12-01' }).size).toBe(1)
  })

  it('renders one spanning button and a separate keyboard-accessible overflow control', () => {
    const items = [
      annotation('Hai ngày', '2026-12-01', '2026-12-02'),
      annotation('Cuối tuần', '2026-12-01', '2026-12-06'),
      annotation('Nằm trong chi tiết', '2026-12-01', '2026-12-01'),
    ]
    const html = renderToStaticMarkup(<CalendarWeek week={monthBoundaryWeek} month="2026-12" today="2026-12-01"
      isDesktop={false} eventsByDay={new Map()} tasksByDay={new Map()} annotationsByDay={annotationsByDay(items)}
      previewDisabled sourceColorOf={() => null} onSelect={() => {}} rangeGrip={rangeGrip} onOpenTask={() => {}} />)
    expect(html.match(/data-testid="calendar-day-annotation"/g)).toHaveLength(2)
    expect(html).toMatch(/data-first-day="2026-12-01" data-last-day="2026-12-02"/)
    expect(html).toMatch(/data-testid="calendar-annotation-overflow" aria-label="Xem thêm 1 dấu ngày/)
    expect(html).not.toContain('Nằm trong chi tiết')
    expect(columnAtPointer(175, { left: 100, width: 150 }, 3)).toBe(1)
  })
  it('renders a grip only on the first Task and annotation segments with an accessible icon-only outcome', () => {
    const task = { id:'task',title:'Việc hai ngày',status:'partial',due_precision:'date',
      starts_on:'2026-12-01',due_on:'2026-12-02',due_at:null,is_private:false,
      pinned:false,body_md:null,priority:null,items:[],created_at:null,updated_at:null } satisfies CalendarTask
    const html = renderToStaticMarkup(<CalendarWeek week={monthBoundaryWeek} month="2026-12" today="2026-12-01"
      isDesktop eventsByDay={new Map()} tasksByDay={tasksByOccupiedDay([task],{from:'2026-12-01',to:'2026-12-06'})}
      annotationsByDay={annotationsByDay([annotation('Dấu ngày','2026-12-01','2026-12-02')])}
      previewDisabled sourceColorOf={() => null} onSelect={() => {}} rangeGrip={rangeGrip}
      onOpenTask={() => {}} />)
    expect(html.match(/data-testid="calendar-task-range"/g)).toHaveLength(1)
    expect(html.match(/data-testid="calendar-range-grip"/g)).toHaveLength(2)
    expect(html.match(/lucide-arrow-left-right/g)).toHaveLength(2)
    expect(html).toContain('aria-label="Hoàn thành một phần"')
    expect(html).toContain('Hoàn thành một phần')
    expect(html).not.toContain('data-testid="calendar-day-chip-task"')
  })
})
