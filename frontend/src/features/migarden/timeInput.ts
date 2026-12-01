export const timeUnits = {
  minutes: { label: 'Phút', seconds: 60 },
  seconds: { label: 'Giây', seconds: 1 },
  hours: { label: 'Giờ', seconds: 3_600 },
  days: { label: 'Ngày', seconds: 86_400 },
}

export type TimeUnit = keyof typeof timeUnits
export type TimeValue = { amount: string; unit: TimeUnit }

export const minuteValue = (minutes: number): TimeValue => ({ amount: String(minutes), unit: 'minutes' })

function wholeUnits(value: TimeValue, basis: 'seconds' | 'minutes') {
  const amount = Number(value.amount)
  const scale = timeUnits[value.unit].seconds / timeUnits[basis].seconds
  const whole = Math.round(amount * scale)
  // A converted hour/day value may have a repeating decimal. Accept the exact
  // representation of a whole minute without rounding other entries to it.
  return amount === whole / scale ? whole : NaN
}

export function durationSeconds(value: TimeValue, max = 10_800) {
  const seconds = wholeUnits(value, 'seconds')
  return seconds >= 15 && seconds <= max && seconds % 15 === 0 ? seconds : null
}

export const MAX_INTERVAL_MINUTES = 2_147_483_647

export function intervalMinutes(value: TimeValue) {
  const minutes = wholeUnits(value, 'minutes')
  return minutes >= 1 && minutes <= MAX_INTERVAL_MINUTES ? minutes : null
}
