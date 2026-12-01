import { useState } from 'react'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { durationSeconds, intervalMinutes, MAX_INTERVAL_MINUTES, timeUnits, type TimeUnit, type TimeValue } from './timeInput'

export function TimeField({ id, label, value, onChange, disabled, interval = false, maxSeconds = 10_800 }: {
  id: string
  label: string
  value: TimeValue
  onChange: (value: TimeValue) => void
  disabled?: boolean
  interval?: boolean
  maxSeconds?: number
}) {
  const [unit, setUnit] = useState<TimeUnit>('minutes')
  const options = interval ? ['minutes', 'hours', 'days'] as const : ['minutes', 'seconds'] as const
  const scale = timeUnits[unit].seconds / (interval ? 60 : 1)
  const baseValue = interval ? intervalMinutes(value) : durationSeconds(value)
  const amount = unit === value.unit || value.amount === '' ? value.amount :
    String(baseValue !== null ? baseValue / scale : Number(value.amount) * timeUnits[value.unit].seconds / timeUnits[unit].seconds)

  return <div className="grid min-w-0 gap-1">
    <label htmlFor={id} className="text-sm font-semibold">{label}</label>
    <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-2">
      <Input id={id} type="number" value={amount} required disabled={disabled}
        min={(interval ? 1 : 15) / scale} max={(interval ? MAX_INTERVAL_MINUTES : maxSeconds) / scale}
        step={interval ? (unit === 'minutes' ? 1 : 'any') : 15 / scale}
        className="min-h-11 min-w-0 text-base" onChange={event => onChange({ amount: event.target.value, unit })} />
      <Select value={unit} disabled={disabled} onValueChange={selected => setUnit(selected as TimeUnit)}>
        <SelectTrigger size="lg" className="min-w-24 text-base" aria-label={'Đơn vị ' + label.toLowerCase()}><SelectValue /></SelectTrigger>
        <SelectContent>{options.map(option => <SelectItem key={option} value={option} className="min-h-11">{timeUnits[option].label}</SelectItem>)}</SelectContent>
      </Select>
    </div>
  </div>
}
