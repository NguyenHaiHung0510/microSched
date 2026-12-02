import type { BlockWindow, ConfigView, Reservation, ReservationEdit, ScheduleAuthoring } from './api'
import { instantLabel } from './presentation'

export const scheduleLimit = 16
export const weekdays = ['T2', 'T3', 'T4', 'T5', 'T6', 'T7', 'CN']
const dayMinutes = 1440

const parseTime = (clock: string) => {
  if (!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(clock)) throw new Error('Chọn giờ bắt đầu và giờ kết thúc.')
  const [hour, minute] = clock.split(':').map(Number)
  return hour * 60 + minute
}
const timeOfDay = (minutes: number) => [Math.floor(minutes / 60), minutes % 60].map(value => String(value).padStart(2, '0')).join(':')

export function weeklyLength(start: string, end: string, endDay: string) {
  const difference = parseTime(end) - parseTime(start)
  if (endDay === 'auto' && difference === 0) throw new Error('Chọn giờ khác nhau hoặc chọn Trọn ngày.')
  const extra = endDay === 'auto' ? (difference < 0 ? 1 : 0) : Number(endDay)
  const length = difference + extra * dayMinutes
  if (!Number.isInteger(length) || length < 1 || length > 7 * dayMinutes) {
    throw new Error('Khoảng hằng tuần phải dài từ 1 phút đến 7 ngày.')
  }
  return length
}

export function weeklyEnd(block: Extract<BlockWindow, { kind: 'weekly' }>) {
  const end = parseTime(block.start_local_time) + block.duration_minutes
  return { clock: timeOfDay(end % dayMinutes), day: Math.floor(end / dayMinutes) }
}

export function blockDescription(block: BlockWindow) {
  if (block.kind === 'once') return instantLabel(block.start_at) + ' → ' + instantLabel(block.end_at)
  const days = block.days_of_week.map(day => weekdays[day - 1]).join(', ')
  if (block.duration_minutes === dayMinutes && block.start_local_time === '00:00') return days + ' · Trọn ngày'
  const end = weeklyEnd(block)
  const finish = end.day === 1 ? ' hôm sau' : end.day > 1 ? ' sau ' + end.day + ' ngày' : ''
  return days + ' · ' + block.start_local_time + ' → ' + end.clock + finish
}

export const sameMinute = (a: string, b: string) => Date.parse(a) === Date.parse(b)

export function hasReservationCollision(entries: ReservationEdit[], at: string) {
  return entries.some(entry => sameMinute(entry.at, at))
}

export function canAuthorSchedule(authoring: ScheduleAuthoring | undefined, now: number, connected: boolean) {
  return Boolean(connected && authoring?.expires_at && Date.parse(authoring.expires_at) > now)
}

export function reservationStatus(config: ConfigView, entry: Reservation, now: number) {
  const outcome = config.reservation_outcomes?.find(item => item.reservation_id === entry.reservation_id && sameMinute(item.scheduled_at, entry.at))
  const installed = config.applied?.schedule_controls?.reservations.find(item => item.reservation_id === entry.reservation_id)
  const exact = installed && sameMinute(installed.at, entry.at) && installed.duration_seconds === entry.duration_seconds
  const past = Date.parse(entry.at) <= now
  return { installed, exact, outcome, past }
}
