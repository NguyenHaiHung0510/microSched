import { addVietnamDays } from '@/calendar-ui'
import { dedupeById, type CalendarTask } from '@/calendar-scroll'
import { compareTaskScheduleKey, taskDateRange } from '@/task-ui'

type Days = { from: string; to: string }

/** Calendar fetches overlap. Expand each task only inside the requested civil-day window. */
export function tasksByOccupiedDay(tasks: CalendarTask[], days: Days): Map<string, CalendarTask[]> {
  const groups = new Map<string, CalendarTask[]>()
  for (const task of dedupeById(tasks)) {
    const range = taskDateRange(task)
    if (!range) continue
    const first = range.starts_on < days.from ? days.from : range.starts_on
    const last = range.ends_on > days.to ? days.to : range.ends_on
    for (let day = first; day <= last; day = addVietnamDays(day, 1)) {
      const group = groups.get(day)
      if (group) group.push(task)
      else groups.set(day, [task])
    }
  }
  for (const group of groups.values()) group.sort((a,b) => compareTaskScheduleKey(a,b))
  return groups
}

export type TaskRange = {
  id: string
  starts_on: string
  ends_on: string
  task: CalendarTask
}

export function calendarTaskRanges(tasks: CalendarTask[]): TaskRange[] {
  const result: TaskRange[] = []
  for (const task of dedupeById(tasks)) {
    const range = taskDateRange(task)
    if (!range || range.starts_on === range.ends_on) continue
    result.push({ id: task.id, ...range, task })
  }
  return result
}
