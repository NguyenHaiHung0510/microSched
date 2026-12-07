import { ApiError } from '@/api'
import { gardenServerNow, OUTPUT_FRESH_MS } from './liveReading'
import type { BlockLabel, Command, GardenState, HistoryItem, Source, Schedule, WateringPurpose } from './api'

export function intervalLabel(minutes: number) {
  if (minutes % 1440 === 0) return `${minutes / 1440} ngày`
  if (minutes % 60 === 0) return `${minutes / 60} giờ`
  return `${minutes} phút`
}

export function scheduleLabel(schedule: Schedule) {
  const r = schedule.recurrence
  const when = r.kind === 'daily' ? `Hằng ngày · ${r.at_local_time}`
    : r.kind === 'weekly' ? `Thứ ISO ${r.days_of_week.join(', ')} · ${r.at_local_time}`
      : r.kind === 'once' ? `Một lần · ${instantLabel(r.at)}` : `Mỗi ${intervalLabel(r.interval_minutes)} từ ${instantLabel(r.anchor_at)}`
  return `${schedule.enabled ? when : 'Tạm dừng'} · ${duration(schedule.duration_seconds)}`
}

export const sources: Record<Source, string> = {
  schedule: 'Theo lịch', remote: 'Từ web', local_button: 'Tại nút', reservation: 'Đặt trước',
}
export const manualOutputLabel = 'Bật đầu ra · Tự do'
export const wateringPurposeLabels = {
  free: 'Tưới tự do',
  plant: 'Tưới cây',
} satisfies Record<WateringPurpose, string>
export const isManualSource = (source: Source | null) => source === 'remote' || source === 'local_button'

const tz = 'Asia/Ho_Chi_Minh'
const shortDate = new Intl.DateTimeFormat('vi-VN', { timeZone: tz, day: '2-digit', month: '2-digit' })
const shortTime = new Intl.DateTimeFormat('vi-VN', { timeZone: tz, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const localYear = new Intl.DateTimeFormat('vi-VN', { timeZone: tz, year: 'numeric' })
const wallClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
})
export const dateLabel = (at: string) => shortDate.formatToParts(new Date(at))
  .filter(part => part.type === 'day' || part.type === 'month').map(part => part.value).join('/')
export const timeLabel = (at: string) => shortTime.format(new Date(at))
export const instantLabel = (at: string) => dateLabel(at) + ' · ' + timeLabel(at)
export function blockEndLabel(at: string, now: number) {
  const year = localYear.format(new Date(at))
  const day = dateLabel(at) + (year === localYear.format(now) ? '' : '/' + year)
  return timeLabel(at) + ' · ' + day
}
export const dayLabel = (day: string) => day.slice(8, 10) + '/' + day.slice(5, 7)
export const duration = (seconds: number) =>
  [Math.floor(seconds / 60) ? Math.floor(seconds / 60) + ' phút' : '',
    seconds % 60 || !seconds ? seconds % 60 + ' giây' : ''].filter(Boolean).join(' ')
export function uptimeLabel(seconds: number) {
  if (seconds < 60) return 'Dưới 1 phút'
  if (seconds < 3600) return `${Math.floor(seconds / 60)} phút`
  if (seconds < 86_400) return `${Math.floor(seconds / 3600)} giờ`
  return `${Math.floor(seconds / 86_400)} ngày`
}
export const stopwatch = (seconds: number) =>
  [Math.floor(seconds / 60), seconds % 60].map(unit => String(unit).padStart(2, '0')).join(':')
export const localInput = (at: string) => {
  const parts = Object.fromEntries(wallClock.formatToParts(new Date(at)).map(part => [part.type, part.value]))
  return parts.year + '-' + parts.month + '-' + parts.day + 'T' + parts.hour + ':' + parts.minute
}
export function fromLocal(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(value)) throw new Error('Chọn giờ Hà Nội đến phút.')
  const at = new Date(value + ':00+07:00')
  if (!Number.isFinite(at.getTime()) || localInput(at.toISOString()) !== value) throw new Error('Ngày hoặc giờ không hợp lệ.')
  return at.toISOString()
}

export function displayedSession(state: GardenState, received: number, now: number, online: boolean) {
  const session = state.snapshot?.active_session
  const serverNow = gardenServerNow(state, received, now)
  const snapshotAge = state.snapshot_received_at ? serverNow - Date.parse(state.snapshot_received_at) : Infinity
  const observedAge = state.snapshot?.observed_at ? serverNow - Date.parse(state.snapshot.observed_at) : Infinity
  const fresh = online && state.connection === 'fresh' && snapshotAge >= 0 && snapshotAge < OUTPUT_FRESH_MS
  const live = fresh && Boolean(session) && state.snapshot?.output === 'on' &&
    state.snapshot.time_quality !== 'unknown' && observedAge <= 45_000
  const reported = session?.elapsed_seconds ?? 0
  const elapsed = live && session
    ? Math.max(reported, Math.min(session.duration_seconds, reported + Math.floor(Math.max(0, observedAge) / 1000)))
    : reported
  return { fresh, live, elapsed }
}

export function freshButtonState(state: GardenState, serverNow: number) {
  const buttons = state.button_state
  const snapshot = state.snapshot
  if (!buttons || !snapshot || state.connection !== 'fresh' || snapshot.time_quality === 'unknown' ||
    typeof buttons.green_pressed !== 'boolean' || typeof buttons.red_pressed !== 'boolean' ||
    buttons.snapshot_received_at !== state.snapshot_received_at || buttons.observed_at !== snapshot.observed_at) return null
  const received = Date.parse(buttons.snapshot_received_at)
  const observed = Date.parse(buttons.observed_at)
  return received <= serverNow && observed <= serverNow + 5000 &&
    serverNow - Math.min(received, observed) < OUTPUT_FRESH_MS ? buttons : null
}

const reasonLabels: Record<string, string> = {
  controller_not_provisioned: 'Chưa kết nối Controller với Khu A.',
  controller_revoked: 'Kết nối Controller đã bị thu hồi.',
  controller_boot_unknown: 'Chưa có lần kết nối để xác định Controller nhận lệnh.',
  device_waiting: 'Đang chờ báo cáo đầu tiên từ Controller.',
  device_stale: 'Báo cáo quá cũ. Đợi Controller đồng bộ để tưới từ web.',
  busy: 'Controller đang xử lý một lượt tưới.',
  unresolved_execution: 'Chưa rõ kết quả lượt trước. Chờ báo cáo và kiểm tra tại tủ.',
  output_unknown: 'Chưa rõ trạng thái đầu ra.',
  clock_or_observation_untrusted: 'Giờ hoặc báo cáo của Controller chưa đủ tin cậy.',
  controller_not_ready: 'Controller chưa sẵn sàng. Kiểm tra tại tủ.',
  config_unconfirmed: 'Chưa xác nhận cấu hình Controller đang dùng.',
  start_pending: 'Đang chuyển yêu cầu tưới. Theo dõi kết quả trước khi gửi tiếp.',
  stop_pending: 'Yêu cầu Dừng chưa được xác nhận xử lý. Tiếp tục đối soát với Controller.',
  controller_boot_unconfirmed: 'Có báo cáo từ lần khởi động chưa xác lập. Chưa cho phép START từ web.',
  reports_need_reconciliation: 'Báo cáo cần đối soát; tạm chặn tưới từ web. Dừng vẫn được phép.',
  config_conflict: 'Cấu hình đã thay đổi ở nơi khác. Bản nhập vẫn còn; kiểm tra bản mới rồi lưu lại.',
  preview_missing: 'Bản xem trước không còn hiệu lực. Hãy xem trước lại.',
  preview_expired: 'Bản xem trước đã hết hạn. Hãy xem trước lại.',
  preview_context_changed: 'Controller hoặc cấu hình đã thay đổi. Hãy xem trước lại.',
  preview_purpose_mismatch: 'Mục đích không khớp với bản xem trước. Hãy kiểm tra yêu cầu.',
  duration_exceeds_applied_limit: 'Thời lượng vượt giới hạn mỗi lượt đã áp dụng.',
  schedule_rollout_disabled: 'Chưa mở chỉnh sửa phần này.',
  schedule_capability_unavailable: 'Chờ ESP32 đồng bộ với hỗ trợ lịch mới để chỉnh sửa.',
  schedule_build_unconfirmed: 'Bản firmware hiện tại chưa được xác nhận để chỉnh sửa lịch mới.',
  schedule_config_drift: 'Bản đã lưu và bản ESP32 đang giữ cần đối soát trước khi sửa.',
  block_changed: 'Khoảng chặn đã thay đổi. Mở lại bản mới để sửa.',
  block_capacity: 'Đã đạt giới hạn khoảng chặn.',
  reservation_changed: 'Lượt đặt trước đã thay đổi. Mở lại bản mới để sửa.',
  reservation_elapsed: 'Giờ này đã qua hoặc ESP32 đã xét. Chọn một mốc mới.',
  reservation_duplicate: 'Đã có lượt đặt trước vào phút này.',
  reservation_capacity: 'Chỉ lưu tối đa 16 lượt đặt trước.',
  reservation_id_exhausted: 'ESP32 đã dùng hết mã lượt đặt trước.',
  reservation_recurring_required: 'Chuyển lịch Một lần hoặc tạm dừng lịch đó trước khi thêm lượt đặt trước.',
  reservation_exceeds_limit: 'Có lượt đặt trước vượt mức tối đa mỗi lượt. Sửa thời lượng của lượt đó trước.',
  legacy_once_unavailable: 'Lượt Một lần này không còn đủ điều kiện để chuyển.',
  legacy_once_already_moved: 'Lượt Một lần ở phút này đã được chuyển sang đặt trước.',
  legacy_once_choose_migration: 'Chọn có chuyển lượt Một lần còn hạn trước khi lưu cùng hàng đợi.',
  BLOCK_WINDOW_ACTIVE: 'Đang trong khoảng chặn tưới.',
  RECURRING_PRIORITY: 'Lịch định kỳ được ưu tiên ở phút này.',
  BUSY: 'Đầu ra đang bận.',
  MISSED_BOUNDARY: 'Đã lỡ mốc đặt lịch.',
  CLOCK_JUMP: 'Giờ thiết bị thay đổi qua mốc đã đặt.',
  TIME_UNKNOWN: 'ESP32 chưa có giờ đủ tin cậy.',
  SCHEDULE_DOWNGRADE: 'ESP32 đang giữ khoảng chặn hoặc lượt đặt trước đã áp dụng.',
  INVALID_CONFIG: 'ESP32 từ chối cấu hình. Kiểm tra các mốc, thời lượng và các lượt đã qua.',
  migarden_invalid_payload: 'Kiểm tra ngày giờ, thời lượng và giới hạn rồi thử lại.',
  canceled_by_stop: 'Lệnh Dừng đã hủy yêu cầu chưa được cấp quyền.',
  expired_before_grant: 'Hết hạn trước khi cấp quyền tưới.',
  grant_outcome_unknown: 'Đã cấp quyền, chưa có báo cáo kết quả. Kiểm tra tại tủ.',
  stop_outcome_unconfirmed: 'Chưa xác nhận Controller đã nhận lệnh Dừng.',
  context_changed: 'Bối cảnh Controller đã đổi; yêu cầu cũ không được cấp quyền.',
  new_boot_reported_off: 'Controller đã khởi động lại và báo đầu ra tắt; chưa xác nhận lệnh Dừng cũ.',
  close_requested: 'Controller đã yêu cầu tắt đầu ra.',
  already_off: 'Controller báo đầu ra đã tắt.',
  REBOOT_INTERRUPTED: 'Lượt tưới bị ngắt khi Controller khởi động lại; chưa rõ thời lượng thực tế.',
  REBOOT_INTERRUPTED_RECOVERED: 'Đã đối soát lượt bị ngắt sau khởi động lại. Lượt cũ không chạy lại; thời lượng thực tế vẫn chưa rõ.',
}
export function explainReason(code: string | null | undefined, block?: BlockLabel | null): string | null {
  if (code === 'BLOCK_WINDOW_ACTIVE' && block?.label) return 'Khoảng chặn · ' + block.label
  return code ? (reasonLabels[code] ?? code) : null
}
export function errorText(error: unknown, fallback: string): string {
  if (error instanceof ApiError) {
    const detail = (error.body as { detail?: string | { code?: string; block?: BlockLabel } } | null)?.detail
    const code = typeof detail === 'string' ? detail : detail?.code
    if (code && reasonLabels[code]) return explainReason(code, typeof detail === 'object' ? detail.block : null)!
    if (error.status === 503) return 'Chưa kết nối được dữ liệu. Thử lại khi dịch vụ sẵn sàng.'
  }
  return fallback
}
export const statusLabels: Record<string, string> = {
  pending: 'Chờ Controller nhận',
  received: 'Controller đã nhận bản lệnh',
  granted: 'Đã cấp quyền · Chưa xác nhận chạy',
  started: 'Có báo cáo đã bắt đầu',
  rejected: 'Bị từ chối',
  canceled: 'Đã hủy trước cấp quyền',
  expired: 'Hết hạn trước cấp quyền',
  unknown: 'Chưa rõ kết quả',
  completed: 'Đã kết thúc',
  stopped: 'Đã dừng theo báo cáo',
  fault: 'Lỗi khi tưới',
  stop_requested: 'Đã gửi yêu cầu Dừng',
  stop_received: 'Controller đã nhận yêu cầu Dừng',
  stop_confirmed: 'Controller đã xử lý Dừng',
  stop_stale: 'Lệnh Dừng thuộc lần khởi động cũ',
  stop_unconfirmed: 'Chưa xác nhận Dừng',
  skipped: 'Bỏ qua cơ hội lịch',
  close_requested: 'Đã yêu cầu tắt đầu ra',
  already_off: 'Đầu ra đã tắt theo báo cáo',
  unconfirmed: 'Chưa xác nhận Dừng',
  recovered: 'Đã đối soát sau khởi động lại',
}
export function reconcileRecent(items: HistoryItem[], current: (Command | null)[]): HistoryItem[] {
  return items.map(item => {
    if (item.kind !== 'remote_start' && item.kind !== 'remote_stop') return item
    const command = current.find(value => value?.request_id === item.request_id)
    return command ? {
      ...item, result: command.status, reason: command.reason,
      purpose: command.purpose ?? item.purpose, block: command.block ?? item.block,
    } : item
  })
}
export function historyLabel(item: HistoryItem): string {
  const configLabels: Record<string, string> = { schedule_saved: 'Đã lưu lịch', schedule_changed: 'Đã đổi lịch', schedule_paused: 'Đã lưu tạm dừng', schedule_resumed: 'Đã lưu bật lại lịch', config_applied: 'ESP xác nhận áp dụng lịch', config_rejected: 'ESP từ chối bản lịch' }
  if (configLabels[item.kind]) return configLabels[item.kind]
  if (item.kind === 'recovered') return 'Phục hồi sau khởi động lại'
  if (item.kind === 'remote_stop' || item.kind === 'stop_processed') return 'Dừng tưới'
  if (item.kind === 'session_started' || item.kind === 'remote_start') return 'Bắt đầu tưới'
  if (item.kind === 'session_ended') return 'Kết quả lượt tưới'
  if (item.kind === 'occurrence_decided') return item.source === 'reservation' ? 'Lượt đặt trước' : 'Cơ hội lịch'
  return 'Yêu cầu bị từ chối'
}

export function activityLabel(item: HistoryItem): string {
  if (item.kind === 'remote_start') return item.purpose
    ? 'Yêu cầu · ' + wateringPurposeLabels[item.purpose] : 'Yêu cầu bật đầu ra'
  if (['session', 'session_started', 'session_ended'].includes(item.kind)) {
    if (item.purpose === 'plant') return wateringPurposeLabels.plant
    if (isManualSource(item.source)) return manualOutputLabel
  }
  return item.kind === 'session' ? 'Lượt đầu ra' : historyLabel(item)
}
