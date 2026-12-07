import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { onlineManager, useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { CalendarDays, Droplet, RefreshCw, Square, TriangleAlert } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { navigate, queryParams } from '@/lib/route'
import { cn } from '@/lib/utils'
import { garden, gardenKey, useGardenState, type ButtonState, type Command, type Forecast, type Preview, type WateringPurpose } from './api'
import { PrimaryLiveStatus } from '@/LiveStatus'
import { Configuration, ConfigStatus } from './Configuration'
import { GardenHistory, GardenRecent } from './GardenHistory'
import { useGardenTimeline } from './historyQuery'
import { WaterChart } from './WaterChart'
import { ScheduleTrace } from './ScheduleTrace'
import { GardenVersions } from './GardenVersions'
import { GardenHealth } from './GardenHealth'
import { AppliedRecurringTimes, UpcomingGroups } from './UpcomingGroups'
import type { ConfigView } from './api'
import { blockEndLabel, dateLabel, displayedSession, duration, errorText, explainReason, freshButtonState, instantLabel, isManualSource, manualOutputLabel, sources, statusLabels, stopwatch, timeLabel, wateringPurposeLabels } from './presentation'
import { useHumanActive, useHumanInputAt } from '@/human-activity'
import { gardenServerNow, OUTPUT_FRESH_MS, patchGardenState, refreshGarden, type GardenReading } from './liveReading'
import { TimeField } from './TimeField'
import { durationSeconds, minuteValue } from './timeInput'
import { ScheduleControlsPanel } from './ScheduleControlsPanel'
import { canAuthorSchedule } from './schedulePlan'
import './garden.css'

function NextSchedule({ next, fresh, config, now, onNavigate }: {
  next: Forecast; fresh: boolean; config: ConfigView; now: number; onNavigate: () => void;
}) {
  return <Card data-testid="garden-next-schedule" className="min-w-0">
    <CardHeader className="flex flex-wrap items-center justify-between gap-2">
      <h3 className="text-xl font-extrabold">Lượt sắp tới</h3>
      <Button type="button" variant="ghost" className="min-h-11 text-primary" onClick={onNavigate}>Mở lịch</Button>
    </CardHeader>
    <CardContent className="space-y-2">
      {config.overview_opportunities
        ? <UpcomingGroups upcoming={config.overview_opportunities} config={config} fresh={fresh} now={now} />
        : <LegacySchedule next={next} config={config} fresh={fresh} />}
    </CardContent>
  </Card>
}

function LegacySchedule({ next, fresh, config }: { next: Forecast; fresh: boolean; config: ConfigView }) {
  if (config.applied_opportunities) return <>
      <ScheduleTrace config={config} />
      {config.applied_opportunities.length > 0 ? <ul className="divide-y divide-border">
        {config.applied_opportunities.map(item => <li key={item.reservation_id ?? item.at} className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2 py-2 text-sm sm:gap-3">
          <time dateTime={item.at} className="font-extrabold tabular-nums">{timeLabel(item.at)}</time>
          <div className="min-w-0 break-words">
            <p className="font-bold">{item.source === 'reservation' ? 'Đặt trước' : 'Lịch định kỳ'}</p>
            <p className="text-muted-foreground">{dateLabel(item.at)}</p>
            {item.reason && <p className="font-semibold text-warn">{item.block ? 'Dự kiến bị chặn · ' : 'Dự kiến bỏ qua · '}{explainReason(item.reason, item.block)}</p>}
          </div>
          <span className="text-right">{duration(item.duration_seconds)}</span>
        </li>)}
      </ul> : <p>{config.applied ? 'Chưa có lượt sắp tới.' : 'Chưa có lịch được ESP32 xác nhận.'}</p>}
      <p className="text-sm text-muted-foreground">{fresh ? 'Dự kiến theo bản ESP32 xác nhận. Tới giờ, thiết bị kiểm tra điều kiện tại tủ.' : 'Dự kiến theo bản cuối đã xác nhận. Trạng thái hiện tại của ESP32 chưa rõ.'}</p>
  </>
  const projection = config.schedule_projection
  const possible = projection?.possible_previous_run
  next = projection ? (possible ? projection.last_confirmed : projection.saved) : next
  const empty = {
    no_applied_config: 'Chưa có lịch được ESP32 xác nhận.',
    paused: 'Lịch đã áp dụng đang tạm dừng.',
    no_future_occurrence: 'Không còn lượt sắp tới trong khoảng hiệu lực.',
    scheduled: '',
  }[next.status]
  return <>
      <ScheduleTrace config={config} />
      {next.next_at && next.duration_seconds !== null
        ? <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 rounded-lg bg-accent p-3">
          <div className="flex min-w-0 items-center gap-3">
            <CalendarDays className="size-5 shrink-0 text-primary" aria-hidden="true" />
            <div>
              <time className="text-2xl font-extrabold tabular-nums" dateTime={next.next_at}>{timeLabel(next.next_at)} <span className="text-sm font-semibold">{dateLabel(next.next_at)}</span></time>
              <p className="text-sm">{possible ? 'Có thể vẫn tưới · Theo bản ESP xác nhận gần nhất' : 'Theo lịch'}</p>
            </div>
          </div>
          <strong className="shrink-0 text-sm">{duration(next.duration_seconds)}</strong>
        </div>
        : <p>{empty}</p>}
      {next.next_at && <p className="text-sm text-muted-foreground">
        {fresh ? 'Dự kiến theo lịch đã áp dụng. Tới giờ, Controller vẫn xét giới hạn.'
          : 'Dự kiến theo bản cuối cùng đã xác nhận; trạng thái hiện tại của Controller chưa rõ.'}
      </p>}
  </>
}

function RequestStatus({ kind, command, sending, compact }: {
  kind: Command['kind']; command: Command | null; sending: boolean; compact: boolean;
}) {
  if (!sending && (!command || compact && ['started', 'completed', 'stopped', 'stop_confirmed'].includes(command.status))) return null
  const status = command?.status
  const label = kind === 'start' && status === 'pending' ? 'Đã gửi · Đang chờ thiết bị'
    : status === 'stop_requested' || status === 'stop_received' ? 'Chờ thiết bị dừng'
      : status && (statusLabels[status] ?? status)
  return <div className="min-w-0" data-testid={`garden-${kind}-status`}
    data-status={sending ? 'sending' : command?.status} data-request-id={sending ? undefined : command?.request_id}>
    {sending ? <p className="font-bold">{kind === 'start' ? 'Đang gửi yêu cầu…' : 'Đang gửi Dừng…'}</p> : command && <>
      <span className="font-bold">{kind === 'start' ? 'Yêu cầu bật đầu ra' : 'Yêu cầu Dừng'} · </span>
      {label}
      {command.reason && <span className="break-words text-muted-foreground"> · {explainReason(command.reason, command.block)}</span>}
    </>}
  </div>
}

function PhysicalButtons({ sample }: { sample: ButtonState | null }) {
  return <dl aria-label="Nút tại tủ" className="mt-2 flex flex-col gap-x-5 gap-y-1 text-sm sm:flex-row sm:flex-wrap">
    {[
      { name: 'Nút xanh', dot: 'bg-ok', pressed: sample?.green_pressed },
      { name: 'Nút đỏ', dot: 'bg-bad', pressed: sample?.red_pressed },
    ].map(({ name, dot, pressed }) => <div key={name} className="flex flex-wrap items-baseline gap-x-1.5">
      <dt className="inline-flex items-center gap-2 font-semibold">
        <span aria-hidden="true" className={cn('size-2 shrink-0 rounded-full', dot)} />{name}
      </dt>
      <dd><span aria-hidden="true">{' · '}</span>{pressed === undefined ? 'Chưa có dữ liệu' : pressed ? 'Đang nhấn' : 'Đang nhả'}</dd>
    </div>)}
  </dl>
}

const confirmKey = gardenKey('confirm-start')
const stopKey = gardenKey('stop')

function OverviewStatus({ state, dataAt, now, online, connected, refresh }: {
  state: GardenReading; dataAt: number; now: number; online: boolean; connected: boolean; refresh: () => void;
}) {
  const client = useQueryClient()
  const stateKey = gardenKey('state')
  const human = useHumanActive()
  const opener = useRef<HTMLButtonElement>(null)
  const outputLabel = useRef<HTMLParagraphElement>(null)
  const [open, setOpen] = useState(false)
  const [startDuration, setStartDuration] = useState(() => minuteValue(0))
  const [purpose, setPurpose] = useState<WateringPurpose>('free')
  const [preview, setPreview] = useState<{ record: Preview; localExpires: number } | null>(null)
  const [formError, setFormError] = useState('')
  const [startNotice, setStartNotice] = useState('')
  const [stopNotice, setStopNotice] = useState('')
  const device = state.snapshot
  const active = device?.active_session
  const display = displayedSession(state, dataAt, now, true)
  const freshSnapshot = display.fresh && connected && human
  const live = display.live && freshSnapshot
  const output = freshSnapshot ? device?.output ?? 'unknown' : 'unknown'
  const freshOutput = output !== 'unknown'
  const serverNow = gardenServerNow(state, dataAt, now)
  const buttons = freshSnapshot ? freshButtonState(state, serverNow) : null
  const max = state.config.applied?.policy.max_session_seconds ?? 0
  const sendingStart = useIsMutating({ mutationKey: confirmKey }) > 0
  const sendingStop = useIsMutating({ mutationKey: stopKey }) > 0
  const queuedStart = ['pending', 'received', 'granted'].includes(state.start_request?.status ?? '')
  const queuedStop = ['stop_requested', 'stop_received', 'stop_unconfirmed'].includes(state.stop_request?.status ?? '')
  const canStart = connected && human && display.fresh && device?.output === 'off' && !active &&
    state.start_block_reason === null && Boolean(max) && !sendingStart && !sendingStop && !queuedStart && !queuedStop
  const canStop = online && state.stop_available && !sendingStop
  const applyCommand = (key: 'start_request' | 'stop_request', data: Command) => patchGardenState(client, stateKey, { [key]: data })
  const getPreview = useMutation({
    mutationFn: garden.preview, retry: false, networkMode: 'always',
    onMutate: () => Date.now(),
    onSuccess: (record, input, at) => {
      if (record.purpose !== input.purpose) {
        setFormError('Chưa nhận được bản xem trước đúng mục đích. Hãy thử lại.')
        return
      }
      setPreview({ record, localExpires: Math.min((at ?? Date.now()) + 45_000, Date.now() + Math.max(0, Date.parse(record.expires_at) - gardenServerNow(state, dataAt, Date.now()))) })
    },
    onError: error => { setFormError(errorText(error, 'Không lấy được bản xem trước. Kiểm tra kết nối và thử lại.')); refresh() },
  })
  const confirm = useMutation({
    mutationKey: confirmKey, mutationFn: garden.confirm, retry: false, networkMode: 'always',
    onSuccess: async data => { await applyCommand('start_request', data); setOpen(false); setStartNotice('') },
    onError: error => {
      const detail = 'Chưa xác nhận kết quả gửi. Xem trạng thái trước khi gửi yêu cầu mới.'
      setFormError(errorText(error, detail))
      setStartNotice(errorText(error, detail))
      refresh()
    },
  })
  const stop = useMutation({
    mutationKey: stopKey, mutationFn: garden.stop, retry: false, networkMode: 'always',
    onSuccess: async data => { setStopNotice(''); setStartNotice(''); await applyCommand('stop_request', data) },
    onError: error => {
      setStopNotice(errorText(error, 'Chưa xác nhận gửi được Dừng. Kiểm tra tại tủ nếu cần dừng ngay.'))
      refresh()
    },
  })
  const manual = active && isManualSource(active.trigger_source)
  const plant = state.active_session_purpose === 'plant'
  const headlineOutput = display.fresh && connected ? device?.output : 'unknown'
  const headline = headlineOutput === 'off' ? 'Đầu ra tắt'
    : headlineOutput === 'on' ? (live && (!manual || plant) ? 'Đang tưới' : 'Đầu ra bật') : 'Đầu ra chưa rõ'
  const confirmed = state.confirmedOutput
  const stopButton = <Button type="button" variant="destructive" className="min-h-11" disabled={!canStop}
    onClick={() => {
      if (client.isMutating({ mutationKey: stopKey })) return
      setOpen(false)
      setStopNotice('')
      stop.mutate()
    }}>
    <Square aria-hidden="true" /> {sendingStop ? 'Đang gửi Dừng…' : 'Dừng tưới'}
  </Button>
  const blocking = state.start_block_reason === 'BLOCK_WINDOW_ACTIVE' ||
    freshSnapshot && (Boolean(state.active_block) || device?.blocked_reason === 'BLOCK_WINDOW_ACTIVE')
  const blockEnd = freshSnapshot && state.active_block_ends_at && Date.parse(state.active_block_ends_at) > serverNow
    ? state.active_block_ends_at : null
  const blockMessage = blockEnd
    ? <>Chặn tưới đến <time dateTime={blockEnd}>{blockEndLabel(blockEnd, serverNow)}</time></>
    : 'Đang chặn tưới'
  const generalReason = state.start_block_reason !== 'BLOCK_WINDOW_ACTIVE' ? explainReason(state.start_block_reason) : null
  const deviceReason = device?.blocked_reason && device.blocked_reason !== 'BLOCK_WINDOW_ACTIVE' &&
    !device.ready && device.blocked_reason !== state.start_block_reason ? explainReason(device.blocked_reason) : null
  const compact = freshOutput && !sendingStart && !sendingStop && !queuedStart && !queuedStop && !startNotice && !stopNotice
  const showLastConfirmed = !freshOutput || (device?.output === 'off' && (sendingStart || queuedStart))
  return <>
    <div className={cn('rounded-xl border px-3 py-2.5 sm:px-4', live ? 'border-primary/25 bg-accent' : 'border-border bg-card')}
      data-testid="garden-now">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5">
            <p ref={outputLabel} tabIndex={-1} data-testid="garden-output" data-output={output} data-received-at={state.snapshot_received_at ?? undefined}
              className="flex items-center gap-2 text-lg font-extrabold">
              {freshOutput ? <Droplet aria-hidden="true" className="size-5 shrink-0 text-primary" />
                : <TriangleAlert aria-hidden="true" className="size-5 shrink-0 text-warn" />}
              {headline}
            </p>
            {freshOutput && <span data-testid="garden-device-live" lang="en" className="text-sm font-bold text-ok sm:border-l sm:border-border sm:pl-4">live and fresh</span>}
          </div>
          {active && <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
            {manual && <span className="text-sm font-bold">{plant ? wateringPurposeLabels.plant : manualOutputLabel}</span>}
            <span className="text-sm">{sources[active.trigger_source]}</span>
            {active.started_at && <span className="text-sm">Bắt đầu {timeLabel(active.started_at)}</span>}
            <span>{live ? 'Đã chạy ' : 'Lần cuối đã báo '}
              <strong className="text-lg tabular-nums text-primary" data-testid="garden-elapsed">
                {stopwatch(live ? display.elapsed : active.elapsed_seconds)} / {stopwatch(active.duration_seconds)}
              </strong>
            </span>
          </div>}
          {!online && <p className="mt-1 inline-block rounded-md bg-warn-bg px-2 py-1 text-sm font-bold">Web mất kết nối</p>}
          {online && blocking && <p className="mt-1 inline-block rounded-md bg-warn-bg px-2 py-1 text-sm font-bold" data-testid="garden-active-block">{blockMessage}</p>}
          <PhysicalButtons sample={buttons} />
        </div>
        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto [&>button]:flex-1 sm:[&>button]:flex-initial">
          <Button ref={opener} type="button" className="min-h-11" disabled={!canStart || getPreview.isPending} onClick={() => {
            getPreview.reset(); confirm.reset(); setPreview(null); setFormError('')
            setPurpose('free')
            setStartDuration(minuteValue(Math.min(state.config.applied?.policy.manual_duration_seconds ?? 900, max) / 60))
            setOpen(true)
          }}>Tưới ngay</Button>
          {stopButton}
        </div>
      </div>
      <div className="mt-2 space-y-1 text-sm empty:hidden">
        {!compact && !showLastConfirmed && state.snapshot_received_at && <p className="text-muted-foreground">
          Thiết bị báo lúc <time dateTime={state.snapshot_received_at}>{instantLabel(state.snapshot_received_at)}</time>
        </p>}
        {showLastConfirmed && <p data-testid="garden-last-confirmed"
          data-output={confirmed?.output ?? 'unknown'} data-received-at={confirmed?.receivedAt}>
          {confirmed ? <>Lần cuối xác nhận · {confirmed.output === 'on' ? 'Đầu ra bật' : 'Đầu ra tắt'} · <time dateTime={confirmed.receivedAt}>{instantLabel(confirmed.receivedAt)}</time></> : 'Chưa có xác nhận đầu ra'}
        </p>}
        {online && !canStart && !live && generalReason && <p className="break-words">{generalReason}</p>}
        {online && human && !display.fresh && !generalReason && !blocking && <p>Chờ báo cáo mới trước khi tưới từ web.</p>}
        {deviceReason && <p className="break-words">{deviceReason}</p>}
        <div role="status" className="space-y-1 empty:hidden">
          <RequestStatus kind="stop" command={state.stop_request} sending={sendingStop} compact={compact} />
          {!freshOutput && state.stop_request?.status === 'stop_unconfirmed' && <p className="font-bold">Kiểm tra tại tủ</p>}
          <RequestStatus kind="start" command={state.start_request} sending={sendingStart} compact={compact} />
        </div>
        {startNotice && <p role="alert">{startNotice}</p>}
        {stopNotice && <p role="alert">{stopNotice}</p>}
      </div>
    </div>
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent className="max-h-[85dvh] overflow-y-auto"
        onCloseAutoFocus={event => {
          event.preventDefault()
          if (opener.current && !opener.current.disabled) opener.current.focus()
          else outputLabel.current?.focus()
        }}>
        <DialogHeader><DialogTitle>{preview ? 'Xác nhận tưới Khu A' : 'Tưới ngay · Khu A'}</DialogTitle>
          <DialogDescription>{preview
            ? 'Controller sẽ kiểm tra lại điều kiện tại tủ trước khi bắt đầu.'
            : 'Chọn mục đích và thời lượng. Xem trước chưa bật đầu ra.'}</DialogDescription>
        </DialogHeader>
        {preview ? <>
          <dl className="grid grid-cols-2 gap-2 rounded-lg bg-background p-3">
            <dt>Mục đích</dt><dd className="font-bold">{wateringPurposeLabels[preview.record.purpose]}</dd>
            <dt>Thời lượng</dt><dd className="font-bold">{duration(preview.record.duration_seconds)}</dd>
            <dt>Còn thời gian xác nhận</dt><dd>{Math.ceil(Math.max(0, preview.localExpires - now) / 1000)} giây</dd>
          </dl>
          {now >= preview.localExpires && <p role="status">Bản xem trước đã hết hạn. Hãy xem trước lại.</p>}
          {!display.fresh && <p role="status">Cần báo cáo mới để xác nhận tưới.</p>}
          {online && blocking && <p role="status" className="break-words">{blockMessage}</p>}
          {sendingStart && <p role="status" className="font-bold">Đang gửi yêu cầu…</p>}
          <DialogFooter>
            {(sendingStart || confirm.isError) && stopButton}
            <Button type="button" variant="outline" onClick={() => { setPreview(null); setFormError('') }} disabled={sendingStart}>
              Sửa yêu cầu
            </Button>
            <Button type="button" disabled={!canStart || now >= preview.localExpires}
              onClick={() => {
                if (!canStart || client.isMutating({ mutationKey: confirmKey }) || Date.now() >= preview.localExpires ||
                  !displayedSession(state, dataAt, Date.now(), connected).fresh) return
                setFormError('')
                confirm.mutate({ preview_id: preview.record.preview_id, expected_purpose: preview.record.purpose })
              }}>
              {sendingStart ? 'Đang gửi…' : 'Xác nhận tưới'}
            </Button>
          </DialogFooter>
        </> : <form className="space-y-3" onSubmit={event => {
          event.preventDefault()
          if (!canStart || getPreview.isPending || !displayedSession(state, dataAt, Date.now(), connected).fresh) return
          const seconds = durationSeconds(startDuration, max)
          if (seconds === null) { setFormError('Chọn thời lượng hợp lệ, theo bước 15 giây.'); return }
          setFormError(''); getPreview.mutate({ duration_seconds: seconds, purpose })
        }}>
          <fieldset className="grid grid-cols-2 gap-2">
            <legend className="mb-1 text-sm font-semibold">Mục đích</legend>
            {(['free', 'plant'] as const).map(option => <Button key={option} type="button"
              variant={purpose === option ? 'selected' : 'outline'} aria-pressed={purpose === option}
              className="min-h-11" disabled={getPreview.isPending}
              onClick={() => setPurpose(option)}>{wateringPurposeLabels[option]}</Button>)}
          </fieldset>
          <TimeField id="garden-start-duration" label="Thời lượng tưới" maxSeconds={max} value={startDuration} onChange={setStartDuration} disabled={getPreview.isPending} />
          <p className="text-sm text-muted-foreground">Theo bước 15 giây. Tối đa {duration(max)} mỗi lượt theo bản đã áp dụng.</p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Hủy</Button>
            <Button type="submit" disabled={!canStart || getPreview.isPending}>{getPreview.isPending ? 'Đang kiểm tra…' : 'Xem trước'}</Button>
          </DialogFooter>
        </form>}
        {formError && <p role="alert" className="rounded-lg bg-bad-bg p-3 text-sm text-bad">{formError}</p>}
      </DialogContent>
    </Dialog>
  </>
}

const gardenTabs = [
  { id: 'overview', label: 'Tổng quan', target: '/migarden' },
  { id: 'history', label: 'Lịch sử', target: '/migarden?tab=history' },
  { id: 'config', label: 'Cấu hình', target: '/migarden?tab=config' },
] as const

export function MiGardenScreen({ location, leave, configVersion }: {
  location: string; leave: (action: () => void) => void; configVersion: number;
}) {
  const route = queryParams(location)
  const configuration = route.get('tab') === 'config'
  const history = !configuration && (route.get('tab') === 'history' || !route.has('tab') && route.get('history') === '1')
  const current = configuration ? 'config' : history ? 'history' : 'overview'
  const go = (target: string) => leave(() => navigate(target))
  const openVersion = (ref: string) => go('/migarden?tab=history&version=' + encodeURIComponent(ref))
  const [tick, setNow] = useState(() => Date.now())
  const [refreshing, setRefreshing] = useState(false)
  const active = useHumanActive()
  const inputAt = useHumanInputAt()
  const now = active ? Math.max(tick, inputAt) : tick
  const stateKey = gardenKey('state')
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline())
  const state = useGardenState(!history)
  const timeline = useGardenTimeline(history)
  const cache = useQueryClient()
  const data = state.data
  const authoring = data?.schedule_authoring
  useEffect(() => {
    if (configuration || history || !active) return
    const id = window.setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
    return () => window.clearInterval(id)
  }, [configuration, history, active])
  useEffect(() => {
    if (configuration || history || !active || !data?.snapshot_received_at) return
    const serverNow = gardenServerNow(data, state.dataUpdatedAt, Date.now())
    const receipt = Date.parse(data.snapshot_received_at)
    const buttons = freshButtonState(data, serverNow)
    const expiries = [receipt + OUTPUT_FRESH_MS]
    if (buttons && Date.parse(buttons.observed_at) < receipt) expiries.push(Date.parse(buttons.observed_at) + OUTPUT_FRESH_MS)
    const timers = expiries.filter(expiry => expiry > serverNow)
      .map(expiry => window.setTimeout(() => setNow(Date.now()), expiry - serverNow))
    return () => { timers.forEach(timer => window.clearTimeout(timer)) }
  }, [configuration, history, active, data, state.dataUpdatedAt])
  useEffect(() => {
    if (!configuration || !active || !data || !authoring?.expires_at) return
    const remaining = Date.parse(authoring.expires_at) - gardenServerNow(data, state.dataUpdatedAt, Date.now())
    if (remaining <= 0) return
    const timer = window.setTimeout(() => setNow(Date.now()), remaining)
    return () => window.clearTimeout(timer)
  }, [configuration, active, data, authoring?.expires_at, state.dataUpdatedAt])
  const connected = online && !state.isError
  const fresh = data && active && displayedSession(data, state.dataUpdatedAt, now, connected).fresh
  const serverNow = () => data ? gardenServerNow(data, state.dataUpdatedAt, Date.now()) : Date.now()
  const planNow = data ? gardenServerNow(data, state.dataUpdatedAt, now) : now
  const extended = Boolean(authoring?.blocks_released || data?.config.applied_opportunities)
  const refresh = () => { void refreshGarden(cache) }
  return <section aria-labelledby="migarden-title" data-testid="migarden-screen" className="space-y-4">
    <header className="flex flex-wrap items-start justify-between gap-3">
      <div className="flex min-w-0 flex-wrap items-start gap-x-6 gap-y-3">
        <div><h2 id="migarden-title" className="text-3xl font-extrabold tracking-tight">miGarden</h2>
          <p className="text-base text-muted-foreground">Khu A</p></div>
        <nav className="flex flex-wrap gap-2" aria-label="Mục trong miGarden">
          {gardenTabs.map(tab => <Button key={tab.id} type="button"
            variant={current === tab.id ? 'selected' : 'outline'} aria-current={current === tab.id ? 'page' : undefined}
            className="min-h-11" onClick={() => { if (current !== tab.id) go(tab.target) }}>{tab.id === 'config' && extended ? 'Lịch tưới' : tab.label}</Button>)}
        </nav>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <PrimaryLiveStatus query={history ? timeline.query : state} hideLive={current === 'overview'} />
        {configuration && data && <ConfigStatus config={data.config} />}
        <Button type="button" variant="ghost" className="min-h-11" onClick={() => {
          setRefreshing(true)
          void refreshGarden(cache).finally(() => setRefreshing(false))
        }}
          disabled={refreshing || !online || (history ? timeline.badRange || timeline.query.isFetching : state.isFetching)}>
          <RefreshCw aria-hidden="true" /> {refreshing ? 'Đang cập nhật…' : 'Cập nhật'}
        </Button>
      </div>
    </header>
    {!history && state.isPending && <p role="status">Đang tải trạng thái Khu A…</p>}
    {!history && state.isError && <p role="alert" className="rounded-lg bg-warn-bg p-3">
      Không đọc được trạng thái mới. {data ? 'Đang hiển thị báo cáo cuối đã nhận.' : 'Dùng Cập nhật để thử lại.'}
    </p>}
    {!history && !data && (current === 'overview' && state.isError
      ? <div className="rounded-xl border border-border bg-card px-3 py-2.5 sm:px-4" data-testid="garden-now">
        <p className="flex items-center gap-2 text-lg font-extrabold" data-testid="garden-output" data-output="unknown">
          <TriangleAlert aria-hidden="true" className="size-5 shrink-0 text-warn" /> Đầu ra chưa rõ
        </p>
        <PhysicalButtons sample={null} />
      </div>
      : <p>Chưa có xác nhận đầu ra</p>)}
    {data && <div hidden={!configuration}>
      {configuration && data.config.desired && <div className="mb-3 space-y-2"><ScheduleTrace config={data.config} /><Button variant="outline" onClick={() => openVersion(data.config.desired!.config_ref)}>Xem bản đã lưu</Button>{data.config.applied && <Button variant="ghost" onClick={() => openVersion(data.config.applied!.config_ref)}>Xem bản ESP xác nhận gần nhất</Button>}</div>}
      {configuration && <AppliedRecurringTimes config={data.config} />}
      <div className={extended ? 'grid min-w-0 items-start gap-4 lg:grid-cols-2' : 'contents'}>
        <Configuration key={configVersion} config={data.config} connected={connected} compact={extended} onSaved={config => patchGardenState(cache, stateKey, { config })} />
        {extended && configuration && <ScheduleControlsPanel config={data.config} authoring={authoring}
          available={canAuthorSchedule(authoring, planNow, active && connected)} now={planNow} serverNow={serverNow}
          onSaved={config => patchGardenState(cache, stateKey, { config })} />}
      </div>
    </div>}
    {current === 'overview' && <>
      {data && <>
        <OverviewStatus state={data} dataAt={state.dataUpdatedAt} now={now} online={online} connected={connected} refresh={refresh} />
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
          <NextSchedule next={data.next_schedule} fresh={!!fresh} config={data.config} now={planNow} onNavigate={() => go('/migarden?tab=config')} />
          <GardenRecent currentRequests={[data.start_request, data.stop_request]} onNavigate={() => go('/migarden?tab=history')} onVersion={openVersion} />
        </div>
      </>}
      <WaterChart />
      {data && <GardenHealth state={data} dataAt={state.dataUpdatedAt} now={now} />}
    </>}
    {history && <div className="grid min-w-0 items-start gap-4 xl:grid-cols-[minmax(0,1.35fr)_minmax(0,1fr)]"><GardenHistory timeline={timeline} onVersion={openVersion} /><GardenVersions selected={route.get('version')} onSelect={openVersion} /></div>}
  </section>
}
