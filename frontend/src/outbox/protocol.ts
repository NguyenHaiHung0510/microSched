/** V1 persists typed intent, never a request URL or credentials. */
import { isTaskOutcome, scheduleDay } from '@/task-ui'

export const KINDS = ['task.create','task.update','task.schedule','task.delete','task.restore','task.transition',
  'task_item.create','task_item.update','task_item.delete',
  'entry.create','entry.update','entry.delete','entry.restore'] as const
export type Kind = typeof KINDS[number]
export type Fields = Record<string, unknown>
export type Command = {
  version: 1; id: string; operation_id?: number; principal: string; kind: Kind
  entity: string; parent: string; aggregate: string; predecessor: string | null
  dependency: string | null; created_at: string; expires_at: number
  payload: string; digest: string; envelope_digest: string; invalid?: boolean; byte_length: number; requires_private: boolean
  state: 'pending' | 'sending' | 'unknown' | 'rejected' | 'held'
  attempted: boolean; attempt: number; next_due: number; transport_until?: number; reason: string
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
export function validId(value: unknown): value is string { return typeof value === 'string' && uuid.test(value) }
export function canonical(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('Invalid number')
    if (value === undefined) throw new Error('Undefined command field')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']'
  return '{' + Object.keys(value).sort().map(k => JSON.stringify(k) + ':' + canonical((value as Fields)[k])).join(',') + '}'
}
export async function hash(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, '0')).join('')
}
const fields: Record<Kind, readonly string[]> = {
  'task.create': ['id','title','body_md','status','priority','due_precision','starts_on','due_on','due_at','is_private','pinned','items','item_ids','copy_from'],
  'task.update': ['title','body_md','status','priority','due_precision','starts_on','due_on','due_at','is_private','pinned','expected_version'],
  'task.schedule': ['due_precision','starts_on','due_on','due_at','expected_schedule','expected_version'],
  'task.delete': [], 'task.restore': [],
  'task.transition': ['target','expected_version','operation_id'],
  'task_item.create': ['id','content','position'],
  'task_item.update': ['content','is_completed','position'], 'task_item.delete': [],
  'entry.create': ['id','tracker_id','occurred_at','quantity','amount','list_amount','note_md','funding_entry_id'],
  'entry.update': ['occurred_at','quantity','amount','list_amount','note_md','funding_entry_id'],
  'entry.delete': [], 'entry.restore': [],
}

function isSchedule(fields: Fields): boolean {
  const day = fields.due_on
  const time = fields.due_at
  const start = fields.starts_on
  if (start !== undefined && start !== null && !isCivilDay(start))
    return false
  switch (fields.due_precision) {
    case 'none': return start == null && day === null && time === null
    case 'date': return isCivilDay(day) && time === null && (start == null || start <= day)
    case 'datetime': return day === null && isOffsetInstant(time) &&
      (start == null || start <= (scheduleDay({ due_precision:'datetime', due_on:null, due_at:time }) ?? ''))
    default: return false
  }
}

function isCivilDay(value: unknown): value is string {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) && !value.startsWith('0000-') &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value
}

function isOffsetInstant(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const shape = /^(\d{4}-\d{2}-\d{2})T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,6})?)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i
  return shape.test(value) && isCivilDay(value.slice(0, 10)) && Number.isFinite(Date.parse(value))
}

function scheduleHasPrecondition(body: Fields): boolean {
  const expected = body.expected_schedule
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false
  const fields = expected as Fields
  const ranged = 'starts_on' in body || 'starts_on' in fields || 'expected_version' in body
  return (!ranged || 'starts_on' in body && 'starts_on' in fields && 'expected_version' in body) &&
    Object.keys(fields).length === (ranged ? 6 : 5) && typeof fields.is_private === 'boolean' &&
    (fields.updated_at === null || isOffsetInstant(fields.updated_at)) && isSchedule(fields) && isSchedule(body)
}
export function validatePayload(kind: Kind, entity: string, parent: string, payload: Fields): void {
  if (!KINDS.includes(kind) || !validId(entity) || !validId(parent)) throw new Error('Lệnh không được hỗ trợ')
  if (!payload || Array.isArray(payload) || Object.keys(payload).some(k => !fields[kind].includes(k))) throw new Error('Trường lệnh không hợp lệ')
  if (kind.startsWith('task.') && entity !== parent) throw new Error('Task aggregate identity mismatch')
  if (kind === 'task.schedule' && !scheduleHasPrecondition(payload))
    throw new Error('Thiếu ngày và phiên bản kỳ vọng của Task')
  if (kind.endsWith('.create') && payload.id !== entity) throw new Error('Client identity mismatch')
  if (kind === 'entry.create' && payload.tracker_id !== parent) throw new Error('Tracker identity mismatch')
  if ('funding_entry_id' in payload && payload.funding_entry_id !== null && !validId(payload.funding_entry_id)) throw new Error('Nguồn thu không hợp lệ')
  if ('expected_version' in payload &&
    (typeof payload.expected_version !== 'number' || !Number.isSafeInteger(payload.expected_version) || payload.expected_version < 1))
    throw new Error('Thiếu phiên bản task hợp lệ')
  if ('starts_on' in payload && payload.starts_on !== null &&
    (typeof payload.starts_on !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(payload.starts_on))) throw new Error('Ngày bắt đầu không hợp lệ')
  if ('status' in payload && payload.status !== 'open' && payload.status !== 'completed') throw new Error('Dùng thao tác kết thúc task')
  if (kind === 'task.transition' && (!validId(payload.operation_id) || !('expected_version' in payload) ||
    (payload.target !== 'open' && payload.target !== 'completed' && !isTaskOutcome(payload.target)))) throw new Error('Thao tác trạng thái không hợp lệ')
  if (kind === 'task.create') {
    if (typeof payload.title !== 'string' || !payload.title.trim()) throw new Error('Thiếu tên task')
    const items = payload.items as unknown[], ids = payload.item_ids as unknown[]
    if (!Array.isArray(items) || !Array.isArray(ids) || items.length !== ids.length ||
      ids.some(id => !validId(id)) || new Set(ids).size !== ids.length ||
      items.some(item => typeof item !== 'string' || !item.trim())) throw new Error('Checklist identity mismatch')
    if ('copy_from' in payload && (!validId(payload.copy_from) || payload.copy_from===entity ||
      payload.status!=='open')) throw new Error('Task gốc không hợp lệ')
  }
  if (kind === 'task_item.create' && (typeof payload.content !== 'string' || !payload.content.trim())) throw new Error('Thiếu nội dung')
  if (kind === 'entry.create' && (typeof payload.occurred_at !== 'string' || !Number.isFinite(Date.parse(payload.occurred_at)))) throw new Error('Thiếu giờ ghi gốc')
}
export async function decode(row: Command): Promise<Fields> {
  if (row.version !== 1 || !validId(row.id) || !row.principal || !KINDS.includes(row.kind)) throw new Error('Định dạng chưa được hỗ trợ')
  const body: unknown = JSON.parse(row.payload)
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Invalid payload')
  validatePayload(row.kind, row.entity, row.parent, body as Fields)
  if (row.kind === 'task.transition' && (body as Fields).operation_id !== row.id) throw new Error('Task transition identity mismatch')
  if (row.aggregate !== (row.kind.startsWith('entry.') ? 'tracker:' + row.parent : 'task:' + row.parent) ||
    canonical(body) !== row.payload || new TextEncoder().encode(row.payload).length !== row.byte_length ||
    await hash(row.payload) !== row.digest ||
    await hash(canonical({version:row.version,id:row.id,principal:row.principal,kind:row.kind,entity:row.entity,parent:row.parent,aggregate:row.aggregate,payload:row.payload})) !== row.envelope_digest) throw new Error('Lệnh cần kiểm tra tính toàn vẹn')
  return body as Fields
}
export function route(row: Pick<Command, 'kind'|'entity'|'parent'>): { path: string; method: string } {
  if (!KINDS.includes(row.kind) || !validId(row.entity) || !validId(row.parent)) throw new Error('Invalid typed route')
  const {kind,entity,parent} = row
  if (kind === 'task.transition') return { path: '/api/tasks/' + entity + '/transition', method: 'POST' }
  if (kind === 'task.schedule') return { path: '/api/tasks/' + entity + '/schedule', method: 'PATCH' }
  if (kind.startsWith('task_item.')) return {
    path: '/api/tasks/' + parent + '/items' + (kind === 'task_item.create' ? '' : '/' + entity),
    method: kind === 'task_item.create' ? 'POST' : kind === 'task_item.update' ? 'PATCH' : 'DELETE',
  }
  const base = kind.startsWith('entry.') ? '/api/tracker/entries' : '/api/tasks'
  const action = kind.split('.')[1]
  return {path: base + (action === 'create' ? '' : '/' + entity) + (action === 'restore' ? '/restore' : ''),
    method: action === 'create' || action === 'restore' ? 'POST' : action === 'update' ? 'PATCH' : 'DELETE'}
}
export function retryDelay(attempt: number, header: string | null, now = Date.now()): number {
  const parsed = header === null ? NaN : Number(header)
  const server = header === null ? 0 : Number.isFinite(parsed) ? parsed * 1000 : Date.parse(header) - now
  return Math.max(Math.min(30_000, 1000 * 2 ** Math.min(Math.max(attempt - 1, 0), 5)), Number.isFinite(server) ? server : 0)
}
export const TOMBSTONES: Partial<Record<Kind,string>> = {
  'task.delete':'TASK_ALREADY_DELETED', 'task_item.delete':'TASK_ITEM_ALREADY_DELETED', 'entry.delete':'ENTRY_ALREADY_DELETED',
}
