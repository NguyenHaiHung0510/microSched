import { useRef, useState, type FormEvent } from 'react'
import { useIsMutating, useMutation, useQueryClient } from '@tanstack/react-query'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardHeader } from '@/components/ui/card'
import { Checkbox } from '@/components/ui/checkbox'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { garden, gardenConfigMutation, gardenKey, type Block, type BlockEdit, type Bundle, type ConfigView, type Reservation, type ScheduleAuthoring, type ScheduleEdit } from './api'
import { duration, errorText, explainReason, fromLocal, instantLabel, localInput, statusLabels } from './presentation'
import { blockDescription, hasReservationCollision, reservationStatus, sameMinute, scheduleLimit, weekdays, weeklyEnd, weeklyLength } from './schedulePlan'
import { TimeField } from './TimeField'
import { durationSeconds, minuteValue, type TimeValue } from './timeInput'

type BlockForm = {
  blockKind: 'once' | 'weekly'
  label: string
  start: string
  end: string
  days: number[]
  startClock: string
  endClock: string
  endDay: string
  allDay: boolean
}
type Editor =
  | { kind: 'block'; ref: string; id?: number; value: BlockForm }
  | { kind: 'reservation'; ref: string; id?: number; at: string; time: TimeValue }
  | { kind: 'move'; ref: string }

function CalendarInput({ id, label, value, change, mode, disabled }: {
  id: string; label: string; value: string; change: (value: string) => void; mode: 'time' | 'datetime-local'; disabled: boolean
}) {
  return <label htmlFor={id} className="grid min-w-0 gap-1 text-sm font-semibold">
    {label}
    <Input id={id} type={mode} value={value} disabled={disabled} required
      className="min-h-11 w-full min-w-0 text-base" onChange={event => change(event.target.value)} />
  </label>
}

function restoreValidation(form: HTMLFormElement) {
  requestAnimationFrame(() => form.querySelector<HTMLElement>('[role="alert"]')?.focus())
}

function blockForm(block: Block | undefined, label: string, now: number): BlockForm {
  const end = block?.kind === 'weekly' ? weeklyEnd(block) : null
  return {
    blockKind: block?.kind ?? 'once', label,
    start: localInput(block?.kind === 'once' ? block.start_at : new Date(now).toISOString()),
    end: localInput(block?.kind === 'once' ? block.end_at : new Date(now + 3_600_000).toISOString()),
    days: block?.kind === 'weekly' ? block.days_of_week : [],
    startClock: block?.kind === 'weekly' ? block.start_local_time : '22:00',
    endClock: end?.clock ?? '06:00',
    endDay: end ? String(end.day) : 'auto',
    allDay: block?.kind === 'weekly' && block.start_local_time === '00:00' && block.duration_minutes === 1440,
  }
}

function blockEdit(form: BlockForm, block_id?: number): BlockEdit {
  const label = form.label.trim()
  if (!label || [...label].length > 160 || /[\p{Cc}\p{Cs}\p{Zl}\p{Zp}]/u.test(label)) {
    throw new Error('Nhập tên hoặc lý do khoảng chặn, từ 1 đến 160 ký tự trên một dòng.')
  }
  if (form.blockKind === 'once') {
    const start_at = fromLocal(form.start), end_at = fromLocal(form.end)
    if (end_at <= start_at) throw new Error('Giờ kết thúc phải sau giờ bắt đầu.')
    return { kind: 'once', block_id, label, start_at, end_at }
  }
  if (!form.days.length) throw new Error('Chọn ít nhất một thứ trong tuần.')
  return {
    kind: 'weekly', block_id, label, days_of_week: form.days,
    start_local_time: form.allDay ? '00:00' : form.startClock,
    duration_minutes: form.allDay ? 1440 : weeklyLength(form.startClock, form.endClock, form.endDay),
  }
}

function BlockFields({ value, change, disabled }: { value: BlockForm; change: (form: BlockForm) => void; disabled: boolean }) {
  const update = (patch: Partial<BlockForm>) => change({ ...value, ...patch })
  return <div className="space-y-3">
    <label htmlFor="garden-block-name" className="grid gap-1 text-sm font-semibold">Tên hoặc lý do
      <Input id="garden-block-name" className="min-h-11 text-base" value={value.label} maxLength={320}
        required disabled={disabled} onChange={event => update({ label: event.target.value })} />
    </label>
    <div className="grid gap-1 text-sm font-semibold">
      <label htmlFor="garden-block-kind">Khi nào</label>
      <Select value={value.blockKind} disabled={disabled} onValueChange={kind => update({ blockKind: kind as BlockForm['blockKind'] })}>
        <SelectTrigger id="garden-block-kind" size="lg" className="w-full text-base"><SelectValue /></SelectTrigger>
        <SelectContent><SelectItem value="once">Một lần</SelectItem><SelectItem value="weekly">Hằng tuần</SelectItem></SelectContent>
      </Select>
    </div>
    {value.blockKind === 'once' ? <div className="grid gap-3 sm:grid-cols-2">
      <CalendarInput id="garden-block-start" label="Bắt đầu" mode="datetime-local" value={value.start} change={start => update({ start })} disabled={disabled} />
      <CalendarInput id="garden-block-end" label="Kết thúc" mode="datetime-local" value={value.end} change={end => update({ end })} disabled={disabled} />
    </div> : <>
      <fieldset className="space-y-1">
        <legend>Thứ bắt đầu</legend>
        <div className="flex flex-wrap gap-2">{weekdays.map((label, i) => {
          const day = i + 1, selected = value.days.includes(day)
          return <Button key={day} type="button" variant={selected ? 'selected' : 'outline'} className="min-h-11 min-w-11"
            aria-pressed={selected} disabled={disabled}
            onClick={() => update({ days: selected ? value.days.filter(v => v !== day) : [...value.days, day].sort() })}>{label}</Button>
        })}</div>
      </fieldset>
      <div className="flex min-h-11 items-center gap-3">
        <Checkbox id="garden-block-all-day" className="size-6" checked={value.allDay} disabled={disabled}
          onCheckedChange={checked => update({ allDay: checked === true })} />
        <label htmlFor="garden-block-all-day" className="cursor-pointer py-2 text-sm font-semibold">Trọn ngày</label>
      </div>
      {!value.allDay && <>
        <div className="grid gap-3 sm:grid-cols-2">
          <CalendarInput id="garden-block-start-clock" label="Giờ bắt đầu" mode="time" value={value.startClock} change={startClock => update({ startClock })} disabled={disabled} />
          <CalendarInput id="garden-block-end-clock" label="Giờ kết thúc" mode="time" value={value.endClock} change={endClock => update({ endClock })} disabled={disabled} />
        </div>
        <div className="grid gap-1 text-sm font-semibold">
          <label htmlFor="garden-block-end-day">Ngày kết thúc</label>
          <Select value={value.endDay} disabled={disabled} onValueChange={endDay => update({ endDay })}>
            <SelectTrigger id="garden-block-end-day" size="lg" className="w-full text-base"><SelectValue /></SelectTrigger>
            <SelectContent>
              <SelectItem value="auto">Theo giờ đã chọn</SelectItem>
              <SelectItem value="0">Cùng ngày</SelectItem>
              <SelectItem value="1">Ngày hôm sau</SelectItem>
              {[2, 3, 4, 5, 6, 7].map(day => <SelectItem key={day} value={String(day)}>Sau {day} ngày</SelectItem>)}
            </SelectContent>
          </Select>
        </div>
        {value.endDay === 'auto' && value.endClock < value.startClock && <p className="text-sm text-muted-foreground">Kết thúc vào ngày hôm sau.</p>}
      </>}
    </>}
  </div>
}

export function ScheduleControlsPanel({ config, authoring, available, now, serverNow, onSaved }: {
  config: ConfigView; authoring: ScheduleAuthoring | undefined; available: boolean; now: number
  serverNow: () => number; onSaved: (config: ConfigView) => Promise<void>
}) {
  const [editor, setEditor] = useState<Editor | null>(null)
  const [removing, setRemoving] = useState(false)
  const [validation, setValidation] = useState('')
  const heading = useRef<HTMLHeadingElement>(null)
  const opener = useRef<HTMLButtonElement | null>(null)
  const saving = useRef(false)
  const cache = useQueryClient()
  const pending = useIsMutating({ mutationKey: gardenConfigMutation }) > 0
  const write = useMutation({
    mutationKey: gardenConfigMutation,
    mutationFn: ({ base, ref, edit }: { base: Bundle; ref: string; edit: ScheduleEdit }) => garden.save(base, ref, edit),
    networkMode: 'always', retry: false,
    onMutate: () => cache.cancelQueries({ queryKey: gardenKey('state'), exact: true }),
    onSuccess: async result => { await onSaved(result); setEditor(null) },
    onSettled: () => { saving.current = false },
  })
  const saved = config.desired, applied = config.applied
  const blocks = saved?.schedule_controls?.blocks ?? []
  const reservations = [...(saved?.schedule_controls?.reservations ?? [])].sort((a, b) => Date.parse(a.at) - Date.parse(b.at))
  const installedBlocks = applied?.schedule_controls?.blocks ?? []
  const removedBlocks = installedBlocks.filter(block => !blocks.some(entry => entry.block_id === block.block_id))
  const removedReservations = (applied?.schedule_controls?.reservations ?? []).filter(item => !reservations.some(entry => item.reservation_id === entry.reservation_id))
  const blocksVisible = authoring?.blocks_released || saved?.schedule_controls || applied?.schedule_controls
  const queueVisible = authoring?.reservations_released || reservations.length > 0 || removedReservations.length > 0
  const canBlocks = Boolean(saved && available && authoring?.blocks && !pending)
  const canQueue = Boolean(saved && available && authoring?.reservations && !pending)
  const old = saved?.schedule.recurrence
  const oldOnce = old?.kind === 'once' && saved?.schedule.enabled ? old : null
  const mayMove = Boolean(oldOnce && Date.parse(oldOnce.at) > now && reservations.length < scheduleLimit)
  const conflict = editor && editor.ref !== saved?.config_ref
  const canEdit = editor?.kind === 'block' ? canBlocks : canQueue
  const disabled = !canEdit || Boolean(conflict)
  const max = saved?.policy.max_session_seconds ?? 0
  const original = editor?.kind === 'reservation' && reservations.find(entry => entry.reservation_id === editor.id)
  const originalStatus = original ? reservationStatus(config, original, now) : null
  const settled = Boolean(originalStatus?.past || originalStatus?.outcome)

  function open(value: Editor, button: HTMLButtonElement) {
    opener.current = button
    setValidation('')
    setRemoving(false)
    write.reset()
    setEditor(value)
  }
  function changeEditor(value: Editor) {
    setEditor(value)
    setValidation('')
    write.reset()
  }
  function editBlock(button: HTMLButtonElement, block?: Block) {
    if (!saved) return
    open({ kind: 'block', ref: saved.config_ref, id: block?.block_id,
      value: blockForm(block, block ? saved.block_labels?.[block.block_id] ?? '' : '', serverNow()) }, button)
  }
  function editReservation(button: HTMLButtonElement, entry?: Reservation) {
    if (!saved) return
    const at = entry?.at ?? new Date(serverNow() + 60_000).toISOString()
    open({ kind: 'reservation', ref: saved.config_ref, id: entry?.reservation_id,
      at: localInput(at), time: minuteValue((entry?.duration_seconds ?? saved.schedule.duration_seconds) / 60) }, button)
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!editor || !saved || disabled || settled && !removing || saving.current || cache.isMutating({ mutationKey: gardenConfigMutation })) return
    const at = serverNow()
    if (!authoring?.expires_at || Date.parse(authoring.expires_at) <= at) {
      setValidation('Chờ báo cáo mới từ ESP32 trước khi lưu.')
      restoreValidation(event.currentTarget)
      return
    }
    try {
      let edit: ScheduleEdit
      if (editor.kind === 'block') {
        const entries: BlockEdit[] = blocks.filter(item => item.block_id !== editor.id)
          .map(item => ({ ...item, label: saved.block_labels?.[item.block_id] ?? 'Khoảng chặn' }))
        if (!removing) entries.push(blockEdit(editor.value, editor.id))
        edit = { blocks: entries }
      } else if (editor.kind === 'reservation') {
        const entries: ScheduleEdit['reservations'] = reservations.filter(item => item.reservation_id !== editor.id)
        if (!removing) {
          const requested = fromLocal(editor.at), seconds = durationSeconds(editor.time, max)
          if (Date.parse(requested) <= at) throw new Error('Chọn ngày giờ trong tương lai.')
          if (seconds === null) throw new Error('Chọn thời lượng hợp lệ theo bước 15 giây.')
          if (hasReservationCollision(entries, requested)) {
            throw new Error('Trùng với lượt đặt trước lúc ' + instantLabel(requested) + '.')
          }
          entries.push({ at: requested, duration_seconds: seconds, reservation_id: editor.id })
        }
        edit = { reservations: entries }
      } else {
        edit = { move_legacy_once: true }
      }
      saving.current = true
      setValidation('')
      write.mutate({ base: { policy: saved.policy, schedule: saved.schedule }, ref: editor.ref, edit })
    } catch (error) {
      setValidation(error instanceof Error ? error.message : 'Kiểm tra lại các trường.')
      restoreValidation(event.currentTarget)
    }
  }
  if (!blocksVisible && !queueVisible) return null
  const gateText = !available && authoring?.expires_at ? 'Chờ báo cáo mới từ ESP32 để chỉnh sửa.'
    : explainReason(authoring?.reason)
  const existing = editor?.kind !== 'move' && Boolean(editor?.id)
  return <div className="min-w-0 space-y-4" data-update-dirty={editor && !pending ? 'true' : undefined}>
    {queueVisible && <Card className="min-w-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="text-lg font-extrabold">Đặt trước</h3>
        {authoring?.reservations_released && <Button type="button" className="min-h-11"
          disabled={!canQueue || !!oldOnce || reservations.length >= scheduleLimit}
          onClick={event => editReservation(event.currentTarget)}>Thêm lượt</Button>}
      </CardHeader>
      <CardContent className="space-y-3">
        {!canQueue && !pending && gateText && <p className="text-sm text-muted-foreground">{gateText}</p>}
        {oldOnce && authoring?.reservations_released && <div className="space-y-2 rounded-lg bg-accent p-3 text-sm">
          <p>{mayMove ? 'Giữ lịch Một lần hoặc chuyển mốc này sang Đặt trước.' : 'Đổi sang lịch định kỳ hoặc tạm dừng lịch Một lần để thêm lượt mới.'}</p>
          {mayMove && saved && <Button type="button" variant="outline" className="min-h-11" disabled={!canQueue}
            onClick={event => open({ kind: 'move', ref: saved.config_ref }, event.currentTarget)}>Chuyển lượt Một lần</Button>}
        </div>}
        {!reservations.length && !removedReservations.length && <p className="text-sm text-muted-foreground">Chưa có lượt đặt trước.</p>}
        <ul className="divide-y divide-border">
          {reservations.map(entry => {
            const { installed, exact, outcome, past } = reservationStatus(config, entry, now)
            const forecast = config.reservation_previews?.find(item => item.reservation_id === entry.reservation_id && sameMinute(item.at, entry.at))
            return <li key={entry.reservation_id} className="flex flex-wrap items-start justify-between gap-2 py-2">
              <div className="min-w-0 text-sm">
                <p className="font-bold"><time dateTime={entry.at}>{instantLabel(entry.at)}</time> · {duration(entry.duration_seconds)}</p>
                {outcome ? <p>{statusLabels[outcome.result ?? ''] ?? 'Đã nhận kết quả'} · Xem Lịch sử</p>
                  : past ? <p>Đã qua giờ · Chờ hoặc xem báo cáo trong Lịch sử</p>
                    : <p>{exact ? 'ESP32 đã áp dụng' : 'Đã lưu · Chờ ESP32 áp dụng'}</p>}
                {installed && !exact && <p className="text-muted-foreground">ESP32 còn giữ mốc {instantLabel(installed.at)} · {duration(installed.duration_seconds)}</p>}
                {!outcome && forecast?.reason && <p className="break-words text-warn">{forecast.block ? 'Dự kiến bị chặn · ' : 'Dự kiến bỏ qua · '}{explainReason(forecast.reason, forecast.block)}</p>}
              </div>
              {authoring?.reservations_released && <Button type="button" size="sm" variant="outline" className="min-h-11"
                aria-label={'Sửa hoặc hủy lượt ' + instantLabel(entry.at)} disabled={!canQueue}
                onClick={event => editReservation(event.currentTarget, entry)}>{past || outcome ? 'Xem hoặc bỏ' : 'Sửa'}</Button>}
            </li>
          })}
          {removedReservations.map(entry => <li key={entry.reservation_id} className="py-2 text-sm">
            <p className="font-bold">{instantLabel(entry.at)} · {duration(entry.duration_seconds)}</p>
            <p>Đã lưu hủy · ESP32 vẫn giữ lượt này</p>
          </li>)}
        </ul>
      </CardContent>
    </Card>}
    {blocksVisible && <Card className="min-w-0">
      <CardHeader className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={queueVisible ? undefined : heading} tabIndex={-1} className="text-lg font-extrabold">Khoảng chặn</h3>
        {authoring?.blocks_released && <Button type="button" variant="outline" className="min-h-11" disabled={!canBlocks || blocks.length >= scheduleLimit}
          onClick={event => editBlock(event.currentTarget)}>Thêm khoảng</Button>}
      </CardHeader>
      <CardContent className="space-y-3">
        <p className="text-sm text-muted-foreground">Khi áp dụng, chặn mọi lần bắt đầu tưới và dừng lượt đang chạy ở đầu khoảng.</p>
        {!canBlocks && !pending && gateText && <p className="text-sm text-muted-foreground">{gateText}</p>}
        {!blocks.length && !removedBlocks.length && <p className="text-sm text-muted-foreground">Chưa có khoảng chặn.</p>}
        <ul className="divide-y divide-border">
          {blocks.map(block => {
            const label = saved?.block_labels?.[block.block_id] ?? 'Khoảng chặn'
            const oldBlock = installedBlocks.find(entry => entry.block_id === block.block_id)
            const installedLabel = oldBlock && applied?.block_labels?.[oldBlock.block_id]
            const exact = oldBlock && blockDescription(oldBlock) === blockDescription(block) && label === installedLabel
            return <li key={block.block_id} className="flex flex-wrap items-start justify-between gap-2 py-2">
              <div className="min-w-0 break-words text-sm">
                <p className="font-bold">{label}</p><p>{blockDescription(block)}</p>
                <p className="text-muted-foreground">{exact ? 'ESP32 đã áp dụng' : 'Đã lưu · Chờ ESP32 áp dụng'}</p>
                {oldBlock && !exact && <p>ESP32 còn áp dụng {installedLabel} · {blockDescription(oldBlock)}</p>}
              </div>
              {authoring?.blocks_released && <Button type="button" size="sm" variant="outline" className="min-h-11"
                aria-label={'Sửa khoảng ' + label} disabled={!canBlocks} onClick={event => editBlock(event.currentTarget, block)}>Sửa</Button>}
            </li>
          })}
          {removedBlocks.map(block => <li key={block.block_id} className="break-words py-2 text-sm">
            <p className="font-bold">{applied?.block_labels?.[block.block_id]} · {blockDescription(block)}</p>
            <p>Đã lưu xóa · ESP32 vẫn áp dụng khoảng này</p>
          </li>)}
        </ul>
      </CardContent>
    </Card>}
    <Dialog open={editor !== null} onOpenChange={open => { if (!open && !pending) setEditor(null) }}>
      <DialogContent showCloseButton={false} className="max-h-[85dvh] overflow-y-auto" onCloseAutoFocus={event => {
        event.preventDefault()
        if (opener.current?.isConnected && !opener.current.disabled) opener.current.focus()
        else heading.current?.focus()
      }}>
        {editor && <form className="space-y-4" onSubmit={submit}>
          <DialogHeader>
            <DialogTitle>{editor.kind === 'move' ? 'Chuyển lượt Một lần' : (settled ? 'Xem ' : existing ? 'Sửa ' : 'Thêm ') + (editor.kind === 'block' ? 'khoảng chặn' : 'lượt đặt trước')}</DialogTitle>
            <DialogDescription>Giờ Hà Nội. Thay đổi có hiệu lực khi ESP32 xác nhận bản đã lưu.</DialogDescription>
          </DialogHeader>
          {removing ? <p>{editor.kind === 'block' ? 'Xóa khoảng này khỏi cấu hình.' : 'Bỏ lượt này khỏi cấu hình.'}</p>
            : editor.kind === 'block' ? <BlockFields value={editor.value} change={value => changeEditor({ ...editor, value })} disabled={disabled} />
              : editor.kind === 'reservation' ? <>
                <CalendarInput id="garden-reservation-at" label="Ngày và giờ tưới" mode="datetime-local" value={editor.at}
                  change={at => changeEditor({ ...editor, at })} disabled={disabled || settled} />
                <TimeField id="garden-reservation-duration" label="Thời lượng tưới" value={editor.time} maxSeconds={max}
                  onChange={time => changeEditor({ ...editor, time })} disabled={disabled || settled} />
              </> : oldOnce && <p>Chuyển {instantLabel(oldOnce.at)} · {duration(saved!.schedule.duration_seconds)} thành một lượt đặt trước. Lịch Một lần sẽ tắt trong cùng bản lưu.</p>}
          {(conflict || validation || write.isError || !canEdit && !pending) && <p role="alert" tabIndex={-1} className="break-words rounded-lg bg-warn-bg p-3 text-sm">
            {conflict ? explainReason('config_conflict') : validation || (write.isError ? errorText(write.error, 'Chưa xác nhận lưu. Kiểm tra bản đã lưu rồi thử lại.') : gateText)}
          </p>}
          <DialogFooter className="gap-2">
            {existing && !removing && <Button type="button" variant="outline" className="min-h-11" disabled={disabled}
              onClick={() => { setRemoving(true); setValidation(''); write.reset() }}>{editor.kind === 'block' ? 'Xóa khoảng' : 'Hủy lượt'}</Button>}
            <Button type="button" variant="ghost" className="min-h-11" disabled={pending} onClick={() => {
              if (removing) setRemoving(false)
              else setEditor(null)
            }}>{removing ? 'Quay lại' : 'Đóng'}</Button>
            <Button type="submit" variant={removing ? 'destructive' : 'default'} className="min-h-11" disabled={disabled || settled && !removing}>
              {pending ? 'Đang lưu…' : removing ? (editor.kind === 'block' ? 'Xác nhận xóa' : 'Xác nhận hủy') : 'Lưu thay đổi'}
            </Button>
          </DialogFooter>
        </form>}
      </DialogContent>
    </Dialog>
  </div>
}
