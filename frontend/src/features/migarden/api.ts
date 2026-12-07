import { apiRequest } from '@/api'
import { useEffect } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { gardenPresenceHeaders, listenGardenActivity } from './presence'
import { humanActive, useHumanActive } from '@/human-activity'
import { acceptGardenReading, invalidateGardenDependencies, type GardenReading } from './liveReading'

export type Source = 'schedule' | 'remote' | 'local_button' | 'reservation'
export type WateringPurpose = 'free' | 'plant'
export type Recurrence =
  | { kind: 'once'; at: string }
  | { kind: 'daily'; at_local_time: string }
  | { kind: 'weekly'; at_local_time: string; days_of_week: number[] }
  | { kind: 'interval'; anchor_at: string; interval_minutes: number }
export type Policy = {
  manual_duration_seconds: number
  max_session_seconds: number
  max_window_seconds: number
  window_seconds: 10800
}
export type Schedule = {
  enabled: boolean
  effective_from: string
  effective_until: string | null
  duration_seconds: number
  recurrence: Recurrence
}
export type BlockWindow =
  | { kind: 'once'; start_at: string; end_at: string }
  | { kind: 'weekly'; days_of_week: number[]; start_local_time: string; duration_minutes: number }
export type Block = BlockWindow & { block_id: number }
export type BlockEdit = BlockWindow & { block_id?: number; label: string }
export type Reservation = { reservation_id: number; at: string; duration_seconds: number }
export type ReservationEdit = Omit<Reservation, 'reservation_id'> & { reservation_id?: number }
export type ReservationRef = { reservation_id: number; scheduled_at: string }
export type BlockLabel = { config_ref: string; block_id: number; label: string | null }
export type ScheduleEdit = {
  blocks?: BlockEdit[]
  reservations?: ReservationEdit[]
  move_legacy_once?: boolean
}
export type ScheduleControls = {
  version: 'schedule-controls-v1'; timezone: 'Asia/Saigon'; blocks: Block[]; reservations: Reservation[]
}
export type ScheduleAuthoring = {
  blocks: boolean; reservations: boolean; blocks_released: boolean; reservations_released: boolean
  expires_at: string | null; reason: string | null
}
export type Opportunity = {
  at: string; config_ref: string; source: 'schedule' | 'reservation'; duration_seconds: number
  reservation_id: number | null; reason: string | null; block: BlockLabel | null
}
export type OverviewOpportunity = Opportunity & { block_ends_at?: string }
export type RecurringDay = {
  first: OverviewOpportunity; count: number; blocked_count: number; blocked_ranges?: [number, number][]
}
export type OverviewOpportunities = {
  recurring: RecurringDay[]
  reservations: OverviewOpportunity[]
}
export type Bundle = { policy: Policy; schedule: Schedule }
export type Config = Bundle & {
  zone_id: string; binding_ref: string; config_ref: string
  schedule_controls?: ScheduleControls
  block_labels?: Record<number, string>
}
export type ConfigView = {
  desired: Config | null
  desired_saved_at: string | null
  applied: Config | null
  applied_confirmed_at: string | null
  application_status: 'not_saved' | 'pending' | 'applied' | 'rejected'
  reason: string | null
  schedule_projection?: ScheduleProjection
  applied_opportunities?: Opportunity[]
  overview_opportunities?: OverviewOpportunities
  reservation_previews?: Opportunity[]
  reservation_outcomes?: (ReservationRef & { result: string | null; reason: string | null })[]
}
export type ScheduleProjection = { saved: Forecast; last_confirmed: Forecast; application_status: ConfigView['application_status']; possible_previous_run: boolean }
export type Health = { sample_id: string; received_at: string; sample: { build_id: string; boot_id: string; sampled_at: string | null; time_quality: string; uptime_seconds: number; reset_reason: number | null; free_heap: number; minimum_heap: number; wifi_phase: string; sync_status: string; pending_reports: number; evidence_gaps: number } }
export type Version = { config_ref: string; saved_at: string; bundle: Config; is_saved?: boolean; is_last_confirmed?: boolean }
export type VersionDetail = Version & { previous_ref: string | null; previous_bundle: Config | null; schedule_changed: boolean; last_confirmed_ref: string | null; evidence: { event_id: string; kind: string; boot_id: string; sequence: number; applied_at: string | null; occurred_at: string | null; received_at: string; time_quality: string; reason: string | null }[] }
export type Session = {
  session_id: string
  request_id: string | null
  trigger_source: Source
  started_at: string | null
  duration_seconds: number
  elapsed_seconds: number
  config_ref: string
}
export type Command = {
  request_id: string
  kind: 'start' | 'stop'
  status: string
  reason: string | null
  confirmed_at: string
  expires_at: string | null
  duration_seconds: number | null
  config_ref: string | null
  purpose?: WateringPurpose | null
  block?: BlockLabel
}
export type Forecast = {
  status: 'no_applied_config' | 'paused' | 'no_future_occurrence' | 'scheduled'
  config_ref: string | null
  next_at: string | null
  day: string | null
  duration_seconds: number | null
  day_total_seconds: number | null
}
export type ButtonState = {
  green_pressed: boolean; red_pressed: boolean; observed_at: string; snapshot_received_at: string
}
export type GardenState = {
  zone_id: string
  binding_ref: string
  server_time: string
  connection: 'unconfigured' | 'waiting' | 'fresh' | 'stale'
  last_seen_at: string | null
  snapshot_received_at: string | null
  active_session_purpose?: WateringPurpose | null
  snapshot: {
    observed_at: string | null
    time_quality: 'synced' | 'holdover' | 'unknown'
    output: 'on' | 'off' | 'unknown'
    active_session: Session | null
    applied_config_ref: string | null
    ready: boolean
    blocked_reason: string | null
  } | null
  config: ConfigView
  start_block_reason: string | null
  stop_available: boolean
  start_request: Command | null
  stop_request: Command | null
  next_schedule: Forecast
  health?: Health | null
  schedule_authoring?: ScheduleAuthoring
  active_block?: BlockLabel
  active_block_ends_at?: string
  button_state?: ButtonState
}
export type Preview = {
  preview_id: string
  duration_seconds: number
  purpose: WateringPurpose
  expires_at: string
  context: { zone_id: string; binding_ref: string; config_ref: string; boot_id: string; control_epoch: number }
}
export type HistoryItem = {
  id: string
  kind: string
  source: Source | null
  purpose?: WateringPurpose | null
  result: string | null
  reason: string | null
  occurred_at: string | null
  received_at: string | null
  time_quality: string | null
  session_id: string | null
  request_id: string | null
  config_ref: string | null
  config_known: boolean
  duration_seconds: number | null
  planned_duration_seconds: number | null
  scheduled_at: string | null
  block?: BlockLabel
  reservation?: ReservationRef
}
export type HistoryView = { items: HistoryItem[]; next_cursor: string | null; coverage: 'partial' }
export type TimelineItem = HistoryItem & {
  started_at: string | null
  ended_at: string | null
  evidence: HistoryItem[]
}
export type HistoryTimeline = {
  items: TimelineItem[]
  next_cursor: string | null
  coverage: 'partial'
  totals: { recorded_seconds: number | null; schedule_seconds: number | null; remote_seconds: number | null; local_button_seconds: number | null; reservation_seconds?: number } | null
}
export type DailyPoint = {
  day: string
  schedule_seconds: number | null
  remote_seconds: number | null
  local_button_seconds: number | null
  plant_seconds?: number | null
  coverage: 'unknown' | 'partial'
}
export type DailyView = {
  days: DailyPoint[]; forecast: Forecast; schedule_projection?: ScheduleProjection; schedule_controls_applied?: boolean
}

const root = '/api/migarden'
export const gardenConfigMutation = ['migarden', 'save-config'] as const
function read<T>(path: string, signal?: AbortSignal) {
  return apiRequest<T>(root + path, { signal, cache: 'no-store' })
}
function mutate<T>(path: string, body: object, method = 'POST') {
  return apiRequest<T>(root + path, {
    method, body: JSON.stringify(body), headers: { 'X-MiGarden-CSRF': '1' }, cache: 'no-store',
  })
}
export const garden = {
  save: (bundle: Bundle, expected_config_ref: string | null, schedule_controls?: ScheduleEdit) =>
    mutate<ConfigView>('/config', { ...bundle, expected_config_ref, schedule_controls }, 'PUT'),
  preview: (input: { duration_seconds: number; purpose: WateringPurpose }) =>
    mutate<Preview>('/start/preview', input),
  confirm: (input: { preview_id: string; expected_purpose: WateringPurpose }) =>
    mutate<Command>('/start/confirm', input),
  stop: () => mutate<Command>('/stop', {}),
  state: (signal?: AbortSignal) => apiRequest<GardenState>(root + '/state', {
    signal, cache: 'no-store',
    headers: gardenPresenceHeaders(),
  }),
  daily: (days: 7 | 30, signal?: AbortSignal) => read<DailyView>('/daily?days=' + days, signal),
  history: (params: URLSearchParams, signal?: AbortSignal) =>
    read<HistoryView>('/history?' + params.toString(), signal),
  timeline: (params: URLSearchParams, signal?: AbortSignal) =>
    read<HistoryTimeline>('/history?' + params.toString(), signal),
  versions: (params: URLSearchParams, signal?: AbortSignal) => read<{ items: Version[]; next_cursor: string | null }>('/config/versions?' + params, signal),
  version: (ref: string, signal?: AbortSignal) => read<VersionDetail>('/config/versions/' + encodeURIComponent(ref), signal),
  health: (params: URLSearchParams, signal?: AbortSignal) => read<{ items: Health[]; boots: { boot_id: string; first_seen_at: string }[]; next_cursor: string | null }>('/health?' + params, signal),
}
export const gardenOptions = { retry: false, staleTime: 0, gcTime: 0, refetchIntervalInBackground: false }
export function gardenKey(family: string, ...parts: unknown[]) {
  return ['migarden', family, ...parts] as const
}
export function gardenStateInterval(data: GardenState | undefined, status: string, visible: boolean) {
  if (!visible || !humanActive()) return false
  if (status === 'error' || data?.connection === 'unconfigured') return 30_000
  return 1_000
}
export function useGardenState(controlPage = true) {
  useEffect(listenGardenActivity, [])
  const active = useHumanActive()
  const client = useQueryClient()
  const key = gardenKey('state')
  return useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const state = await garden.state(signal)
      signal.throwIfAborted()
      const previous = client.getQueryData<GardenReading>(key)
      const next = acceptGardenReading(previous, state, Date.now())
      invalidateGardenDependencies(client, previous, next)
      return next
    },
    ...gardenOptions,
    enabled: active,
    refetchInterval: query => controlPage
      ? gardenStateInterval(query.state.data, query.state.status, active)
      : active ? 30_000 : false,
  })
}
