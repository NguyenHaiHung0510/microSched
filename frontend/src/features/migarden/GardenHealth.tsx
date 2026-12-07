import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronDown, CircuitBoard } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { garden, gardenOptions, gardenKey, type GardenState, type Health } from './api'
import { defaultHistoryFilters } from './historyQuery'
import { gardenServerNow } from './liveReading'
import { instantLabel, uptimeLabel } from './presentation'

function trustedSampleAt({ received_at, sample }: Health) {
  const at = sample.sampled_at
  if (!at || sample.time_quality === 'unknown') return null
  // Match the five-second lead allowed by the device wire contract.
  return Date.parse(at) <= Date.parse(received_at) + 5000 ? at : null
}

function sampleTimeLabel(health: Health) {
  const at = trustedSampleAt(health)
  return at ? instantLabel(at) : 'Chưa rõ'
}

export function GardenHealth({ state, dataAt, now }: { state: GardenState; dataAt: number; now: number }) {
  const [details, setDetails] = useState(false)
  const [open, setOpen] = useState(false)
  const [cursors, setCursors] = useState<string[]>([])
  const dates = defaultHistoryFilters()
  const params = new URLSearchParams({ from_day: dates.from_day, to_day: dates.to_day, limit: '12' })
  if (cursors.length) params.set('cursor', cursors.at(-1)!)
  const history = useQuery({ queryKey: gardenKey('health', params.toString()), queryFn: ({ signal }) => garden.health(params, signal), enabled: details && open, ...gardenOptions })
  const health = state.health

  const sample = health?.sample
  const sampledAt = health && trustedSampleAt(health)
  const serverNow = gardenServerNow(state, dataAt, now)
  const sampleAge = Math.max(0, Math.floor((serverNow - (sampledAt ? Date.parse(sampledAt) : NaN)) / 60_000))
  const ageLabel = sampleAge >= 60 ? `${Math.floor(sampleAge / 60)} giờ ${sampleAge % 60} phút` : `${sampleAge} phút`
  const uptime = sample?.uptime_seconds ?? 0
  const reset = sample?.reset_reason
  return <Card size="sm" className="min-w-0" data-testid="garden-health">
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex items-center gap-3">
        <CircuitBoard className="size-5 shrink-0 text-primary" aria-hidden="true" />
        <div>
          <h3 className="text-base font-extrabold">Thiết bị ESP32</h3>
          <p className="text-sm text-muted-foreground">{sample ? <>Uptime lúc lấy mẫu · <strong>{uptimeLabel(uptime)}</strong>{sample.evidence_gaps > 0 && ` · ${sample.evidence_gaps} dấu thiếu`}</> : 'Chưa có dữ liệu sức khỏe'}</p>
        </div>
      </div>
      <Button type="button" variant="ghost" className="min-h-11 px-1.5 text-primary" aria-expanded={details} aria-controls="garden-device-details"
        onClick={() => setDetails(!details)}>Chi tiết thiết bị<ChevronDown aria-hidden="true" /></Button>
    </CardHeader>
    {details && <CardContent id="garden-device-details" className="space-y-3 border-t border-border pt-3 text-sm">
      <h4 className="font-extrabold">Chẩn đoán</h4>
      <p>Mẫu đầu ra gần nhất: {state.snapshot_received_at
        ? <time dateTime={state.snapshot_received_at}>{instantLabel(state.snapshot_received_at)}</time> : 'Chưa có'}</p>
      <p>Báo cáo xác thực cuối: {state.last_seen_at ? instantLabel(state.last_seen_at) : 'Chưa có'}</p>
      {sample && health ? <>
        <p>Tuổi mẫu · {Number.isFinite(sampleAge) ? `${ageLabel} trước` : 'Chưa rõ'}</p>
        <p>Server nhận mẫu {instantLabel(health.received_at)}</p>
        <dl className="grid min-w-0 grid-cols-2 gap-3">
          {Object.entries({
            Build: sample.build_id,
            'Uptime lúc lấy mẫu': `${Math.floor(uptime / 86_400)} ngày ${Math.floor(uptime % 86_400 / 3600)} giờ ${Math.floor(uptime % 3600 / 60)} phút (${uptime} giây)`,
            'Lý do khởi động': reset === 1 ? 'Bật nguồn' : 'Chưa rõ lý do',
            'Mã lý do reset': reset ?? 'Chưa rõ',
            'Heap trống / thấp nhất': `${sample.free_heap} / ${sample.minimum_heap} byte`,
            'Kết nối / đồng bộ': `${sample.wifi_phase} / ${sample.sync_status}`,
            'Báo cáo chờ / dấu thiếu': `${sample.pending_reports} / ${sample.evidence_gaps}`,
          }).map(([key, value]) => <div key={key} className="min-w-0 border-b border-border pb-1"><dt className="text-muted-foreground">{key}</dt><dd className="break-words">{value}</dd></div>)}
        </dl>
        <p>Giờ lấy mẫu trên bo: {sampledAt ? instantLabel(sampledAt) : 'Chưa rõ'}</p>
      </> : <p>Chưa có dữ liệu sức khỏe. Firmware cũ vẫn dùng chức năng hiện có.</p>}
      <p className="text-muted-foreground">Mẫu thưa có thể bỏ sót sự cố. Khoảng thiếu quan sát chưa xác định nguyên nhân; health không xác nhận đầu ra hay cho phép mở van.</p>
      <Button type="button" variant="outline" className="min-h-11" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Ẩn chi tiết sức khỏe' : 'Xem 7 ngày sức khỏe'}</Button>
      {open && <section aria-label="Lịch sử sức khỏe" className="space-y-2">
        {history.isPending && <p role="status">Đang tải mẫu và mốc boot…</p>}
        {history.isError && <p role="alert">Chưa đọc được lịch sử sức khỏe.</p>}
        <ul className="space-y-2">{history.data?.items.map(item => <li key={item.sample_id} className="rounded-lg border border-border p-2">Server nhận {instantLabel(item.received_at)}<br />Uptime {item.sample.uptime_seconds} giây · Chờ {item.sample.pending_reports} báo cáo<br />Giờ bo: {sampleTimeLabel(item)}</li>)}</ul>
        <p className="font-bold">Mốc server thấy boot (có thể thiếu lý do reset)</p>
        <ul>{history.data?.boots.map(boot => <li key={boot.boot_id}>{instantLabel(boot.first_seen_at)} · Boot {boot.boot_id.slice(0, 8)}</li>)}</ul>
        <div className="flex flex-wrap gap-2"><Button variant="outline" className="min-h-11" disabled={!cursors.length} onClick={() => setCursors(old => old.slice(0, -1))}>Mẫu mới hơn</Button><Button variant="outline" className="min-h-11" disabled={!history.data?.next_cursor} onClick={() => setCursors(old => [...old, history.data!.next_cursor!])}>Mẫu cũ hơn</Button></div>
      </section>}
    </CardContent>}
  </Card>
}
