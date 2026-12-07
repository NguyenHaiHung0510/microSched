import { useState } from 'react'
import { Button } from '@/components/ui/button'
import type { ConfigView, OverviewOpportunities, OverviewOpportunity, RecurringDay } from './api'
import { blockEndLabel, dateLabel, duration, explainReason, instantLabel, timeLabel } from './presentation'

function SlotTime({ item, perRun = false }: { item: OverviewOpportunity; perRun?: boolean }) {
  return <div className="flex flex-wrap items-baseline justify-between gap-x-2">
    <time dateTime={item.at} className="font-bold tabular-nums">{instantLabel(item.at)}</time>
    <span>{duration(item.duration_seconds)}{perRun && '/lượt'}</span>
  </div>
}

function SlotReason({ item, now }: { item: OverviewOpportunity; now: number }) {
  if (!item.reason) return null
  return <p className="break-words font-semibold">
    {item.reason === 'BLOCK_WINDOW_ACTIVE'
      ? <>Dự kiến bị chặn{item.block_ends_at && <> · Đến <time dateTime={item.block_ends_at}>{blockEndLabel(item.block_ends_at, now)}</time></>}</>
      : <>Dự kiến bỏ qua · {explainReason(item.reason, item.block)}</>}
  </p>
}

export function UpcomingGroups({ upcoming, config, fresh, now }: {
  upcoming: OverviewOpportunities; config: ConfigView; fresh: boolean; now: number;
}) {
  const { recurring, reservations } = upcoming
  const empty = !recurring.length && !reservations.length
  return <>
    {config.application_status === 'pending' && <div role="status" className="rounded-lg bg-warn-bg p-2 text-sm">
      <strong>Đã lưu · Chờ ESP32</strong>
      <p>{config.applied ? 'Lượt dự kiến theo bản ESP32 đã xác nhận.' : 'Chưa có lịch được ESP32 xác nhận.'}</p>
    </div>}
    {config.application_status === 'rejected' && <div role="status" className="rounded-lg bg-warn-bg p-2 text-sm">
      <strong>ESP báo chưa áp dụng được bản đã lưu</strong>
      {config.reason && <p className="break-words">{explainReason(config.reason)}</p>}
    </div>}
    {empty ? <p className="text-sm text-muted-foreground">Chưa có lượt sắp tới</p> :
      <div className="grid gap-3 sm:grid-cols-2 sm:divide-x sm:divide-border">
        <section aria-label="Lịch định kỳ" className="min-w-0 sm:pr-3">
          <h4 className="font-extrabold">Lịch định kỳ</h4>
          {!recurring.length && <p className="mt-1 text-sm text-muted-foreground">Không có lượt trong 3 ngày tới</p>}
          <ul className="divide-y divide-border">{recurring.map(({ first, count, blocked_count }) =>
            <li key={first.at} className="py-1.5 text-sm">
              <SlotTime item={first} perRun />
              {count > 1 && <p className="text-muted-foreground">
                {count} lượt{blocked_count > 0 && <span className="font-semibold text-foreground"> · {blocked_count} dự kiến bị chặn</span>}
              </p>}
              {count === 1 && <SlotReason item={first} now={now} />}
            </li>
          )}</ul>
        </section>
        <section aria-label="Đặt trước" className="min-w-0">
          <h4 className="font-extrabold">Đặt trước</h4>
          {!reservations.length && <p className="mt-1 text-sm text-muted-foreground">Chưa có lượt đặt trước</p>}
          <ul className="divide-y divide-border">{reservations.map(item =>
            <li key={item.reservation_id} className="py-1.5 text-sm">
              <SlotTime item={item} />
              <SlotReason item={item} now={now} />
            </li>
          )}</ul>
        </section>
      </div>}
    {!fresh && !empty && <p className="text-sm text-muted-foreground">Dự kiến theo bản cuối đã xác nhận. Đang chờ báo cáo mới từ ESP32.</p>}
  </>
}

const timesPerPage = 24

function RecurringTimes({ day, interval }: { day: RecurringDay; interval: number }) {
  const [page, setPage] = useState(0)
  const start = page * timesPerPage
  const finish = Math.min(start + timesPerPage, day.count)
  const first = Date.parse(day.first.at)
  return <>
    <ul className="mb-2 grid grid-cols-[repeat(auto-fit,minmax(min(8.5rem,100%),1fr))] gap-x-3 gap-y-1 text-sm">
      {Array.from({ length: finish - start }, (_, offset) => {
        const index = start + offset
        const at = new Date(first + index * interval * 60_000).toISOString()
        const blocked = day.blocked_ranges?.some(([begin, end]) => begin <= index && index < end)
        return <li key={at}><time dateTime={at} className="font-semibold tabular-nums">{timeLabel(at)}</time>
          {blocked && <span className="block font-semibold">Dự kiến bị chặn</span>}</li>
      })}
    </ul>
    {day.count > timesPerPage && <div className="flex flex-wrap items-center gap-2">
      <Button type="button" size="sm" className="min-h-11" variant="outline" disabled={page === 0} onClick={() => setPage(page - 1)}>Giờ trước</Button>
      <span className="text-sm">{start + 1}–{finish} / {day.count}</span>
      <Button type="button" size="sm" className="min-h-11" variant="outline" disabled={finish === day.count} onClick={() => setPage(page + 1)}>Giờ sau</Button>
    </div>}
  </>
}

export function AppliedRecurringTimes({ config }: { config: ConfigView }) {
  const recurrence = config.applied?.schedule.recurrence
  const days = config.overview_opportunities?.recurring.filter(day => day.count > 1)
  if (recurrence?.kind !== 'interval' || !days?.length) return null
  return <section aria-label="Giờ dự kiến theo lịch đã áp dụng" className="mb-3 rounded-xl border border-border bg-card px-3 py-2">
    <h3 className="font-extrabold">Giờ dự kiến theo lịch đã áp dụng</h3>
    {days.map(day => <details key={day.first.at}>
      <summary className="min-h-11 cursor-pointer rounded-sm py-2.5 focus-visible:outline-2 focus-visible:outline-ring">
        {dateLabel(day.first.at)} · {day.count} lượt
      </summary>
      <RecurringTimes key={`${day.first.at}:${day.count}`} day={day} interval={recurrence.interval_minutes} />
    </details>)}
  </section>
}
