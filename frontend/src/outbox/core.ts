import type { QueryClient } from '@tanstack/react-query'
import { ApiError, apiRequest, UnauthenticatedError } from '@/api'
import { uuidv7 } from '@/lib/uuidv7'
import { byOrder, db, removeAndSplice, semanticTree } from './store'
import { canonical, decode, hash, KINDS, retryDelay, route, TOMBSTONES, validatePayload, type Command, type Fields, type Kind } from './protocol'
import { offlineBootstrap, purgePublicCache, restorePublicQueries, saveBootstrap } from './public-cache'
import type { BootstrapSession } from './types'
import { maskPrivateQueries } from './private-visibility'
import { purgeMimiSession } from '../mimi-session-boundary'
import { fundingReference, needsFunding, withoutFunding } from './funding'
import { isTaskTitleSuggestionsQuery, TITLE_SUGGESTIONS_KEY } from '@/task-title-suggestions'
import { duplicateSource, needsTaskContract, taskConflictMessage, taskContractAck, taskScheduleReached, unsupportedCommandReason } from './task-contract'
import { isTaskOutcome, sameTaskInstant, taskReadPath } from '@/task-ui'

type Context = {principal:string;verified:boolean;expires:number;privateUntil:number;taskContractVersion?:number;taskOutcomesEnabled?:boolean}
export type Snapshot = {rows:Command[];context:Context;error:string;capability:string;reconciling:string[];revision:number;admitting:number;authRequired:boolean}
let context:Context = {principal:'',verified:false,expires:0,privateUntil:0}
let snapshot:Snapshot = {rows:[],context,error:'',capability:'Đang kiểm tra',reconciling:[],revision:0,admitting:0,authRequired:false}
let client:QueryClient | undefined, timer:ReturnType<typeof setTimeout> | undefined, privateTimer:ReturnType<typeof setTimeout> | undefined
let authHeld = false
let authEpoch = 0, privateEpoch = 0, lockRequested = false
let capabilityAttempt = 0
let generation = 0, checkedGeneration = -1, capable = false, started = false, running = false
let legacy = false, channel:BroadcastChannel | undefined
let fundingCapable = false
const listeners = new Set<() => void>()
const confirmed = new Map<string,Fields>()
const privateTaskVersions = new Map<string,number>()
const cancelled = new Map<string,Command[]>()
let admitting = 0
const reconciling = new Map<string,Command[]>()
const calendarScheduleAcks = new Map<string, (updatedAt: string, version: number) => void>()
const taskEditAcks = new Map<string, (row: Fields) => void>()
const flushLockName = 'microsched-outbox-flush'
export const getSnapshot = () => snapshot
export const subscribe = (fn:() => void) => { listeners.add(fn); return () => listeners.delete(fn) }
export const unlocked = () => context.privateUntil > Date.now()
function publish(patch:Partial<Snapshot> = {}) {
  snapshot = {...snapshot,...patch,context:{...context},reconciling:[...reconciling.keys()],revision:snapshot.revision+1}
  for (const fn of listeners) fn()
}
async function refresh() {
  try {
    const raw = (await db.rows.toArray()).sort(byOrder)
    if(raw.some(row => !row.principal))legacy=true
    const rows = await Promise.all(raw.map(async row => {
      try { await decode(row); return row }
      catch { return {...row,kind:KINDS.includes(row.kind)?row.kind:'task.update',payload:'{}',
        requires_private:true,invalid:true,state:'held',reason:'Định dạng/toàn vẹn cần kiểm tra'} as Command }
    }))
    publish({rows,error:''})
  }
  catch { publish({error:'Chưa đọc được bộ nhớ cục bộ. Chưa lưu; giữ nguyên nội dung.'}) }
}
async function changed() { await refresh(); channel?.postMessage({type:'rows'}); wake() }

function remember(value:unknown) {
  if (Array.isArray(value)) { for (const row of value) remember(row); return }
  if (!value || typeof value !== 'object') return
  const row = value as Fields
  if (typeof row.id === 'string') {
    const task = 'due_precision' in row && Array.isArray(row.items)
    const tracker = 'input_mode' in row && 'is_private' in row
    const entry = 'tracker_id' in row && 'occurred_at' in row
    if (task || tracker || entry) {
      const hidden = row.is_private === true || entry && confirmed.get('tracker:'+row.tracker_id)?.is_private !== false
      const key = (task?'task:':tracker?'tracker:':'entry:')+row.id
      const previous = confirmed.get(key)
      const lastPrivateVersion = privateTaskVersions.get(row.id)
      if (task) {
        if (typeof previous?.version === 'number' &&
          (typeof row.version !== 'number' || row.version < previous.version)) return
        if (lastPrivateVersion !== undefined &&
          (typeof row.version !== 'number' || row.version < lastPrivateVersion ||
            row.is_private === false && row.version === lastPrivateVersion)) return
        if (row.is_private === true && typeof row.version === 'number') privateTaskVersions.set(row.id,row.version)
        if (row.is_private === false && lastPrivateVersion !== undefined) privateTaskVersions.delete(row.id)
      }
      if (!hidden || unlocked()) confirmed.set(key,row)
      else if (task) confirmed.delete(key)
      if (task && Array.isArray(row.items) && (!hidden || unlocked()))
        for (const child of row.items as Fields[]) confirmed.set('item:'+child.id,{...child,task_id:row.id})
    }
  }
  if (Array.isArray(row.items)) for (const item of row.items) remember(item)
}
export function cancelledParent(id:string):string|undefined { return cancelled.get(id)?.[0]?.parent }
export function known(type:'task'|'tracker'|'entry'|'item',id:string):Fields | undefined {
  return confirmed.get(type+':'+id)
}
export function maskedTaskIds(): Set<string> {
  const masked = new Set(privateTaskVersions.keys())
  if (unlocked()) return masked
  for (const row of snapshot.rows)
    if (row.principal===context.principal && row.kind==='task.update' && row.state!=='rejected' && !row.invalid &&
      (JSON.parse(row.payload) as Fields).is_private===true) masked.add(row.entity)
  return masked
}
export function effectivePrivate(row:Pick<Command,'kind'|'parent'|'requires_private'> & Partial<Pick<Command,'payload'>>):boolean {
  const parent = known(row.kind.startsWith('entry.')?'tracker':'task',row.parent)
  const pendingParent = snapshot.rows.find(r => r.kind==='task.create' && r.entity===row.parent && r.principal===context.principal)
  const ref = row.payload ? fundingReference({...row,payload:row.payload}) : null
  const source = ref ? known('entry',ref) : undefined
  const sourceCreate = ref ? snapshot.rows.find(r => r.kind==='entry.create' && r.entity===ref && r.principal===context.principal) : undefined
  const sourceParent = known('tracker',String(source?.tracker_id??sourceCreate?.parent??''))
  return row.requires_private || Boolean(ref && sourceParent?.is_private !== false) || (parent ? parent.is_private !== false : row.kind==='task.create' ? false : !pendingParent)
}

function isCompatibleTaskHold(row: Command, owner: string, now: number): boolean {
  return (row.kind === 'task.schedule' || needsTaskContract(row)) && row.version === 1 && row.principal === owner &&
    row.state === 'held' && row.reason === unsupportedCommandReason && !row.invalid &&
    Number.isSafeInteger(row.operation_id) && row.operation_id! > 0 &&
    Number.isSafeInteger(row.attempt) && row.attempt >= 0 && row.attempt < Number.MAX_SAFE_INTEGER &&
    typeof row.attempted === 'boolean' && typeof row.requires_private === 'boolean' &&
    Number.isFinite(row.expires_at) && row.expires_at > now &&
    Number.isFinite(row.next_due) && (row.transport_until === undefined || Number.isFinite(row.transport_until))
}

function recoverableTaskHold(row: Command, owner: string, now: number): boolean {
  return isCompatibleTaskHold(row, owner, now) && !row.requires_private &&
    (row.kind === 'task.create' || known('task', row.parent)?.is_private === false)
}

function unchangedHeldCommand(current: Command, checked: Command): boolean {
  const fields = [
    'operation_id', 'version', 'id', 'kind', 'principal', 'entity', 'parent', 'aggregate',
    'payload', 'digest', 'envelope_digest', 'byte_length', 'predecessor', 'dependency', 'created_at',
    'expires_at', 'requires_private', 'attempt', 'attempted', 'next_due', 'transport_until',
  ] as const
  return fields.every(field => current[field] === checked[field])
}

function canSendRecoveredTask(row: Command, owner: string): boolean {
  const now = Date.now()
  return navigator.onLine && context.verified && context.principal === owner && context.expires > now &&
    (!needsTaskContract(row) || context.taskContractVersion === 2) &&
    recoverableTaskHold(row, owner, now)
}

function hasTaskHoldToSend(): boolean {
  const now = Date.now()
  return snapshot.rows.some(row => recoverableTaskHold(row, context.principal, now) &&
    row.next_due <= now && (row.transport_until ?? 0) <= now)
}

function isPrivateScheduleHold(row: Command, owner: string, now: number): boolean {
  return row.kind === 'task.schedule' && isCompatibleTaskHold(row, owner, now) && row.requires_private &&
    row.predecessor === null && row.dependency === null
}

function canUsePrivateOutbox(owner: string): boolean {
  return !!owner && context.principal === owner && context.verified && context.expires > Date.now() &&
    !authHeld && !lockRequested && unlocked() && navigator.onLine && !!navigator.locks && !legacy
}

export function canRetryPrivateSchedule(row: Command): boolean {
  // The published snapshot marks rows that failed decoding as invalid.
  return canUsePrivateOutbox(context.principal) && isPrivateScheduleHold(row, context.principal, Date.now()) &&
    (!needsTaskContract(row) || context.taskContractVersion === 2) &&
    (JSON.parse(row.payload) as { expected_schedule: Fields }).expected_schedule.is_private === true
}

function scheduleReadPath(row: Command): string {
  const path = '/api/tasks/' + row.entity
  return needsTaskContract(row) ? taskReadPath(path) : path
}

export async function loadPrivateScheduleTargets(): Promise<void> {
  const owner = context.principal, epoch = privateEpoch
  const missing = snapshot.rows.filter(row => canRetryPrivateSchedule(row) && !known('task', row.parent))
  await Promise.allSettled([...new Set(missing.map(scheduleReadPath))]
    .map(path => apiRequest(path, { cache: 'no-store' })))
  if (missing.length && privateEpoch === epoch && canUsePrivateOutbox(owner)) publish()
}
export function visibleCommands(state = snapshot):Command[] {
  return [...state.rows,...[...reconciling.values()].flat()].filter(row =>
    !row.invalid && row.state!=='held' && row.principal === state.context.principal && (!effectivePrivate(row) || unlocked()))
}
export function lockLocal(broadcast = true) {
  privateEpoch++
  context.privateUntil = 0
  for (const [id,rows] of cancelled) if (rows.some(r => r.requires_private)) cancelled.delete(id)
  for (const [key,row] of confirmed) if (row.is_private !== false &&
    (!key.startsWith('entry:') || confirmed.get('tracker:'+row.tracker_id)?.is_private !== false)) confirmed.delete(key)
  for (const [key,row] of confirmed) if (key.startsWith('entry:')) confirmed.set(key,withoutFunding(row))
  for (const [aggregate,rows] of reconciling) if (rows.some(effectivePrivate)) reconciling.delete(aggregate)
  if (client) maskPrivateQueries(client,maskedTaskIds())
  window.dispatchEvent(new Event('microsched:visibility'))
  void purgePublicCache(true).catch(() => {})
  if (broadcast) channel?.postMessage({type:'lock',pending:lockRequested})
  publish()
}
export async function bindSession(session:BootstrapSession, expectedEpoch = authEpoch, expectedPrivateEpoch = privateEpoch):Promise<void> {
  const previous = context.principal, wasVerified = context.verified
  const principal = session.offline_bootstrap ? session.principal! : await hash(session.email.trim().toLowerCase())
  if(expectedEpoch !== authEpoch) throw new UnauthenticatedError('Session generation changed')
  if(previous && previous!==principal) {
    if (client) purgeMimiSession(client)
    authEpoch++; expectedEpoch++
    channel?.postMessage({type:'principal',principal})
  }
  if (!session.offline_bootstrap) await saveBootstrap(session,() => expectedEpoch===authEpoch).catch(() => {})
  if(expectedEpoch !== authEpoch) throw new UnauthenticatedError('Session generation changed')
  if (previous && previous !== principal) {
    confirmed.clear(); privateTaskVersions.clear(); cancelled.clear(); reconciling.clear()
    client?.removeQueries({predicate:q => q.queryKey[0]!=='session'})
  }
  context = {principal,verified:!session.offline_bootstrap,expires:Date.parse(session.expires_at),
    privateUntil:session.offline_bootstrap || lockRequested || expectedPrivateEpoch!==privateEpoch?0:Date.parse(session.private_until??'')||0,
    taskContractVersion:session.task_contract_version,taskOutcomesEnabled:session.task_outcomes_enabled}
  if(context.verified)authHeld=false
  if(!unlocked())context.privateUntil=0
  clearTimeout(privateTimer)
  if (unlocked()) privateTimer = setTimeout(() => lockLocal(),Math.max(0,context.privateUntil-Date.now()))
  if(previous!==principal || !wasVerified && context.verified){ checkedGeneration=-1;capable=false }
  publish({authRequired:!context.verified && authHeld});wake()
}
export async function sessionRequest():Promise<BootstrapSession> {
  const epoch = authEpoch, visibility = privateEpoch
  try {
    const session = await apiRequest<BootstrapSession>('/api/me')
    await bindSession(session,epoch,visibility)
    return {...session,private_until:unlocked()?new Date(context.privateUntil).toISOString():null}
  } catch (error) {
    if (error instanceof UnauthenticatedError) {
      if (client) purgeMimiSession(client)
      context.verified = false; lockLocal(); await purgePublicCache().catch(() => {}); throw error
    }
    if (error instanceof ApiError) throw error
    const fallback = await offlineBootstrap().catch(() => null)
    if (!fallback || epoch!==authEpoch) throw error
    await bindSession(fallback,epoch)
    return fallback
  }
}
export async function logoutBoundary() {
  if (client) purgeMimiSession(client)
  authEpoch++;authHeld=true
  context = {principal:'',verified:false,expires:0,privateUntil:0}
  confirmed.clear();privateTaskVersions.clear();cancelled.clear();reconciling.clear();lockLocal();publish({authRequired:true});await purgePublicCache().catch(() => {})
}
async function inspectLegacy():Promise<boolean> {
  const names = await indexedDB.databases()
  return names.some(d => /outbox/i.test(d.name??'') && d.name !== db.name)
}
export async function startOutbox(queryClient:QueryClient):Promise<void> {
  if (started) return
  started = true; client = queryClient
  try {
    legacy = await inspectLegacy()
    await db.open()
    const bootstrap = await offlineBootstrap()
    if (bootstrap) await bindSession(bootstrap)
    await restorePublicQueries(client)
    for (const q of client.getQueryCache().getAll()) remember(q.state.data)
    client.getQueryCache().subscribe(event => {
      if (event.type === 'updated' && event.action.type === 'success') remember(event.query.state.data)
    })
    if ('BroadcastChannel' in window) {
      channel = new BroadcastChannel('microsched-outbox-v1')
      channel.onmessage = event => {
        if (event.data?.type === 'principal' && event.data.principal!==context.principal) {
          if (client) purgeMimiSession(client)
          authEpoch++;generation++;capable=false;context.verified=false;authHeld=true
          lockLocal(false);confirmed.clear();privateTaskVersions.clear();cancelled.clear()
          client?.removeQueries({predicate:q => q.queryKey[0]!=='session'})
          void client?.invalidateQueries({queryKey:['session']})
          publish({capability:'Phiên đã đổi; cần xác minh',authRequired:true})
        } else if (event.data?.type === 'lock') { lockRequested=event.data.pending===true;lockLocal(false) }
        else void refresh().then(wake)
      }
    }
    window.addEventListener('microsched:api',event => {
      const {path,body} = (event as CustomEvent<{path:string;body:unknown}>).detail
      if(path==='/api/tracker/trackers' && body && typeof body==='object' && 'items' in body && Array.isArray(body.items)) {
        const ids=new Set(body.items.map((row:Fields) => String(row.id)))
        for(const [key,row] of confirmed)
          if(key.startsWith('tracker:') && !ids.has(String(row.id)) || key.startsWith('entry:') && !ids.has(String(row.tracker_id))) confirmed.delete(key)
      }
      if (path.startsWith('/api/tasks') || path.startsWith('/api/tracker/')) remember(body)
      if (path.startsWith('/api/tasks') && hasTaskHoldToSend()) wake()
      if (path === '/api/private/lock') { lockRequested=false;lockLocal() }
      if (path === '/api/private/unlock') { lockRequested=false;privateEpoch++;checkedGeneration=-1; wake() }
    })
    window.addEventListener('microsched:auth-lost',() => { if (client) purgeMimiSession(client);authEpoch++;authHeld=true;context.verified=false;capable=false;lockLocal();void purgePublicCache().catch(() => {});publish({capability:'Cần đăng nhập lại',authRequired:true}) })
    window.addEventListener('microsched:private-lock',event => {
      if ((event as CustomEvent<{requested?:boolean}>).detail?.requested) lockRequested=true
      lockLocal()
    })
    window.addEventListener('offline',() => { generation++; capable=false; context.verified=false; publish({capability:'Chờ kết nối'}) })
    window.addEventListener('online',() => { generation++; wake() })
    window.addEventListener('focus',() => { if(context.privateUntil && !unlocked())lockLocal();wake() })
    window.addEventListener('pageshow',() => wake())
    document.addEventListener('visibilitychange',() => { if (!document.hidden) wake() })
    await refresh()
    publish({capability:legacy?'Có dữ liệu hàng đợi cũ cần kiểm tra':'Đang kiểm tra'})
  } catch { publish({error:'Bộ nhớ cục bộ chưa sẵn sàng. Giữ nội dung; chưa gửi thay thế qua mạng.'}) }
}
function createdEntities(row:Command):string[] {
  if (!row.kind.endsWith('.create')) return []
  const body = JSON.parse(row.payload) as Fields
  return [row.entity,...(row.kind==='task.create'?body.item_ids as string[]:[])]
}
export async function admitCalendarTaskSchedule(
  taskId: string, body: Fields, acknowledged: (updatedAt: string, version: number) => void,
  onCommand?: (id: string) => void,
): Promise<() => void> {
  const id = uuidv7()
  onCommand?.(id)
  calendarScheduleAcks.set(id, acknowledged)
  const release = () => { calendarScheduleAcks.delete(id) }
  try {
    await admit('task.schedule', taskId, taskId, body, id)
    return release
  } catch (error) {
    release()
    throw error
  }
}

export class RejectedTaskEdit extends ApiError {
  readonly commandId: string

  constructor(commandId: string, message: string) {
    super(409, message)
    this.commandId = commandId
  }
}

/** Keep the editor draft until this versioned PATCH has a write acknowledgement. */
export async function admitVersionedTaskEdit(taskId: string, body: Fields): Promise<Fields> {
  const owner = context.principal
  const id = uuidv7()
  let acknowledgement: Fields | undefined
  taskEditAcks.set(id, row => { acknowledgement = row })
  try {
    const command = await admit('task.update', taskId, taskId, body, id)
    return await new Promise<Fields>((resolve, reject) => {
      const waiting = () => new ApiError(0, 'Thay đổi đang được giữ trong hàng đợi. Bản nháp vẫn mở để bạn kiểm tra.')
      const finish = (error?: Error) => {
        clearTimeout(timer)
        unsubscribe()
        window.removeEventListener('offline', check)
        if (error) reject(error)
        else resolve(acknowledgement!)
      }
      const check = () => {
        if (context.principal !== owner || command.requires_private && !unlocked()) {
          finish(new ApiError(0, 'Phiên hoặc quyền riêng tư đã đổi.'))
          return
        }
        if (acknowledgement) { finish(); return }
        const row = snapshot.rows.find(row => row.id === id && row.principal === owner)
        if (row?.state === 'rejected') finish(new RejectedTaskEdit(id, row.reason))
        else if (!navigator.onLine || !row || row.state === 'held' || row.state === 'unknown') finish(waiting())
      }
      const timer = setTimeout(() => finish(waiting()), 20000)
      const unsubscribe = subscribe(check)
      window.addEventListener('offline', check)
      check()
    })
  } finally {
    taskEditAcks.delete(id)
  }
}

export async function admit(
  kind:Kind,entity:string,parent:string,body:Fields,
  id = kind==='task.transition' ? String(body.operation_id) : uuidv7(),
):Promise<Command> {
  admitting++;publish({admitting})
  try { return await admitIntent(kind,entity,parent,body,id) }
  catch(error) { throw error instanceof ApiError ? error : new ApiError(0,error instanceof Error&&error.name==='Error'?error.message:'Chưa lưu được vào bộ nhớ cục bộ. Nội dung vẫn được giữ; hãy thử lại.') }
  finally { admitting--;publish({admitting}) }
}
async function admitIntent(kind:Kind,entity:string,parent:string,body:Fields,id:string):Promise<Command> {
  if (authHeld || !context.principal || !Number.isFinite(context.expires) || context.expires<=Date.now()) throw new Error('Cần phiên đăng nhập đã xác minh; nội dung chưa lưu.')
  if (legacy) throw new Error('Hàng đợi cũ đang giữ. Giữ nội dung để kiểm tra; chưa lưu lệnh mới.')
  const owner = context.principal
  validatePayload(kind,entity,parent,body)
  const payload = canonical(body), digest = await hash(payload)
  const aggregate = kind.startsWith('entry.')?'tracker:'+parent:'task:'+parent
  const envelope_digest=await hash(canonical({version:1,id,principal:owner,kind,entity,parent,aggregate,payload}))
  let admitted:Command | undefined
  try {
    await db.transaction('rw',db.rows,async () => {
      if (context.principal!==owner) throw new Error('Phiên đã đổi')
      const all = (await db.rows.where('principal').equals(owner).toArray()).sort(byOrder)
      const related = all.filter(row => row.aggregate===aggregate)
      if (typeof body.copy_from==='string' && all.some(row => duplicateSource(row)===body.copy_from))
        throw new Error('Bản sao của task này còn chờ đồng bộ. Kiểm tra hàng đợi trước khi nhân bản tiếp.')
      if ((kind==='task.transition' && (related.length || reconciling.has(aggregate))) ||
        related.some(row => row.kind==='task.transition' || kind==='task.update' && 'status' in body &&
          row.kind==='task.update' && 'status' in JSON.parse(row.payload)))
        throw new Error('Task còn thay đổi đang chờ. Kiểm tra trước khi thực hiện tiếp.')
      const root = all.find(r => r.kind.endsWith('.create') && createdEntities(r).includes(entity))
      const undoTarget = kind.endsWith('.delete') ? root : kind.endsWith('.restore')
        ? [...all].reverse().find(r => r.entity===entity && r.kind.endsWith('.delete')) : undefined
      const current = known(kind.startsWith('entry.')?'tracker':'task',parent)
      const fundingId = typeof body.funding_entry_id === 'string' ? body.funding_entry_id : null
      const fundingCreator = fundingId ? all.find(r => r.kind==='entry.create' && r.entity===fundingId) : undefined
      const source = fundingId ? known('entry',fundingId) : undefined
      const sourceTracker = fundingId ? known('tracker',String(source?.tracker_id??fundingCreator?.parent??'')) : undefined
      if (fundingId && (!sourceTracker || sourceTracker.direction!=='in' || !source && !fundingCreator)) throw new Error('Chưa xác minh nguồn thu. Giữ nội dung và kết nối để chọn lại.')
      if (kind==='entry.delete' && all.some(r => fundingReference(r)===entity)) throw new Error('Khoản chi đang chờ còn gắn nguồn này. Đợi lưu hoặc bỏ liên kết trước khi xoá nguồn thu.')
      const remembered = kind.endsWith('.restore') ? cancelled.get(entity) : undefined
      const privateSchedule = kind === 'task.schedule' && (body.expected_schedule as Fields).is_private === true
      const requiresPrivate = remembered?.some(r => r.requires_private) ?? (Boolean(fundingId && sourceTracker?.is_private !== false) || privateSchedule || body.is_private === true || (kind==='task.create' ? false : current?.is_private !== false &&
        !all.some(r => r.kind==='task.create' && r.entity===parent && !r.requires_private)) ||
        all.some(r => r.aggregate===aggregate && r.requires_private))
      if (requiresPrivate && !unlocked()) throw new Error('Cần mở khoá riêng tư; nội dung chưa lưu.')
      if (requiresPrivate && (!navigator.onLine || !context.verified))
        throw new Error('Cần kết nối và phiên đã xác minh để lưu thay đổi riêng tư; nội dung chưa lưu.')

      if (remembered) {
        const remapped = new Map(remembered.map(r => [r.id,r.id]))
        let predecessor = [...all].reverse().find(r => r.aggregate===aggregate)?.id??null
        for (const original of remembered.sort(byOrder)) {
          const restored:Command = {...original,id:remapped.get(original.id)!,operation_id:undefined,
            expires_at:context.expires,predecessor,dependency:original.dependency?remapped.get(original.dependency)??null:null,
            state:'pending',attempted:false,attempt:0,next_due:0,reason:''}
          restored.operation_id = await db.rows.add(restored)
          predecessor = restored.id
          admitted ??= restored
        }
        cancelled.delete(entity)
        return
      }
      if (undoTarget) {
        const tree = semanticTree(undoTarget,all)
        if (tree.every(r => !r.attempted)) {
          await removeAndSplice(tree)
          if (undoTarget.kind.endsWith('.create')) cancelled.set(entity,tree)
          admitted = {...undoTarget,kind,state:'pending'}
          return
        }
      }
      const predecessor = [...all].reverse().find(r => r.aggregate===aggregate)?.id??null
      const creator = root ?? all.find(r => r.kind==='task.create' && r.entity===parent)
      if (creator && fundingCreator && creator.id!==fundingCreator.id && creator.dependency!==fundingCreator.id)
        throw new Error('Đợi bản ghi đang tạo được lưu rồi chọn nguồn thu mới. Nội dung vẫn được giữ.')
      admitted = {version:1,id,principal:owner,kind,entity,parent,aggregate,predecessor,
        dependency:creator?.id??fundingCreator?.id??null,created_at:new Date().toISOString(),expires_at:context.expires,
        payload,digest,envelope_digest,byte_length:new TextEncoder().encode(payload).length,requires_private:requiresPrivate,
        state:'pending',attempted:false,attempt:0,next_due:Math.max(0,...all.map(r => r.transport_until??0)),reason:''}
      admitted.operation_id = await db.rows.add(admitted)
    })
  } catch (error) {
    publish({error:'Chưa lưu. Giữ nội dung và kiểm tra bộ nhớ/phiên.'})
    throw error
  }
  await changed()
  return admitted!
}
export async function discardRejected(id:string):Promise<void> {
  await db.transaction('rw',db.rows,async () => {
    const all = await db.rows.toArray(), root = all.find(r => r.id===id && r.principal===context.principal)
    if (!root || root.state!=='rejected') throw new Error('Không bỏ lệnh chưa rõ kết quả')
    await removeAndSplice(semanticTree(root,all))
  })
  await changed()
}
export async function barrier(aggregate:string):Promise<void> {
  const rows = await db.rows.where('aggregate').equals(aggregate).toArray()
  if (rows.some(r => r.principal===context.principal) || reconciling.has(aggregate))
    throw new Error('Đối tượng còn thay đổi đang chờ. Kết nối và đợi cập nhật trước thao tác này.')
}
async function capability():Promise<boolean> {
  if (checkedGeneration === generation) return capable
  checkedGeneration = generation; capable = false; fundingCapable = false
  const epoch = authEpoch, visibility = privateEpoch
  try {
    const session = await apiRequest<BootstrapSession>('/api/me')
    await bindSession(session,epoch,visibility)
    const ready = await apiRequest<{outbox_protocols?:number[];db:string;entry_funding_version?:number}>('/api/readyz')
    if(ready.db!=='up')throw new Error('Database not ready')
    checkedGeneration=generation
    capabilityAttempt=0
    capable = ready.db==='up' && ready.outbox_protocols?.includes(1)===true
    fundingCapable = ready.entry_funding_version===1
    publish({capability:capable?'Sẵn sàng':'Máy chủ chưa hỗ trợ V1; đang giữ'})
  } catch (error) {
    if(error instanceof UnauthenticatedError || error instanceof ApiError && error.status===401) {
      context.verified=false;capable=false;checkedGeneration=generation
      publish({capability:'Cần đăng nhập lại; đang giữ'})
      return false
    }
    checkedGeneration=-1
    const until=Date.now()+retryDelay(++capabilityAttempt,error instanceof ApiError?error.headers.get('Retry-After'):null)
    await db.transaction('rw',db.rows,async () => {
      for(const row of await db.rows.where('principal').equals(context.principal).toArray())
        await db.rows.update(row.operation_id!,{next_due:Math.max(until,row.next_due),transport_until:until})
    })
    schedule(until)
    publish({capability:'Chưa xác minh kết nối/phiên; đang giữ'})
  }
  return capable
}
function schedule(at:number) {
  clearTimeout(timer)
  if (Number.isFinite(at)) timer=setTimeout(wake,Math.max(50,at-Date.now()))
}
export function wake() { queueMicrotask(() => { void flush() }) }
export async function retry() {
  generation++
  await db.transaction('rw',db.rows,async () => {
    for (const row of await db.rows.where('principal').equals(context.principal).toArray())
      if (row.state!=='rejected' && row.state!=='held') await db.rows.update(row.operation_id!,{next_due:Math.max(0,row.transport_until??0)})
  })
  await changed()
}
async function hold(row:Command,reason:string,state:Command['state']='held') {
  await db.rows.update(row.operation_id!,{state,reason})
}

function sendCommand(row: Command, body: Fields): Promise<unknown> {
  const target = route(row)
  const taskV2 = needsTaskContract(row)
  const path = row.kind === 'task.create' && taskV2 ? taskReadPath(target.path) : target.path
  const wire = { ...body }
  delete wire.copy_from
  return apiRequest(path, {
    method: target.method,
    headers: { 'X-MicroSched-Outbox-Principal': row.principal, 'X-MicroSched-Outbox-Protocol': taskV2 ? '2' : '1' },
    ...(Object.keys(body).length ? { body: 'copy_from' in body ? canonical(wire) : row.payload } : {}),
  })
}

type PrivateScheduleRetry = 'saved' | 'already-current' | 'conflict' | 'unconfirmed'

export async function retryPrivateSchedule(selected: Command): Promise<PrivateScheduleRetry> {
  const owner = selected.principal
  const epoch = privateEpoch, sessionEpoch = authEpoch, lease = context.privateUntil
  const taskV2 = needsTaskContract(selected)
  const canSend = () => canUsePrivateOutbox(owner) && privateEpoch === epoch && authEpoch === sessionEpoch &&
    lease > Date.now() && selected.expires_at > Date.now() && (!taskV2 || context.taskContractVersion === 2)
  if (!canSend() || !isPrivateScheduleHold(selected, owner, Date.now())) return 'unconfirmed'

  return navigator.locks.request(flushLockName, { signal: AbortSignal.timeout(20_000) }, async () => {
    if (!canSend()) return 'unconfirmed'
    const row = await db.rows.get(selected.operation_id!)
    if (!row || !isPrivateScheduleHold(row, owner, Date.now()) || !unchangedHeldCommand(row, selected)) return 'unconfirmed'
    const body = await decode(row).catch(() => undefined)
    if (!body || (body.expected_schedule as Fields).is_private !== true || !canSend() || !await capability()) return 'unconfirmed'

    const attempted = { ...row, attempted: true, attempt: row.attempt + 1 }
    const claimed = await db.transaction('rw', db.rows, async () => {
      const current = await db.rows.get(row.operation_id!)
      const all = await db.rows.where('principal').equals(owner).toArray()
      const now = Date.now()
      if (!current || !canSend() || !capable || !isPrivateScheduleHold(current, owner, now) ||
        !unchangedHeldCommand(current, row) || current.next_due > now ||
        all.some(other => (other.transport_until ?? 0) > now ||
          other.aggregate === row.aggregate && byOrder(other, row) < 0)) return false
      // Preserve the held state on disk. An interrupted retry still requires a new explicit action.
      await db.rows.update(row.operation_id!, { attempted: true, attempt: attempted.attempt })
      return true
    })
    if (!claimed) return 'unconfirmed'
    const isAttempt = (current: Command | undefined) => !!current &&
      current.state === 'held' && current.reason === unsupportedCommandReason && unchangedHeldCommand(current, attempted)
    if (!canSend() || !capable) {
      await db.transaction('rw', db.rows, async () => {
        if (isAttempt(await db.rows.get(row.operation_id!)))
          await db.rows.update(row.operation_id!, { attempted: row.attempted, attempt: row.attempt })
      })
      await changed()
      return 'unconfirmed'
    }

    let response: unknown
    let outcome: PrivateScheduleRetry = 'unconfirmed'
    let retryAfter: string | null = null
    try {
      response = await sendCommand(row, body)
      const result = response as Fields | null
      const updatedAt = result?.updated_at
      if (result && typeof result === 'object' && (!taskV2 || 'starts_on' in result) &&
        taskContractAck(row, body, result) && taskScheduleReached(row, body, result) &&
        typeof updatedAt === 'string' && Number.isFinite(Date.parse(updatedAt)) &&
        !sameTaskInstant(updatedAt, (body.expected_schedule as Fields).updated_at))
        outcome = 'saved'
    } catch (error) {
      if (error instanceof ApiError) {
        retryAfter = error.headers.get('Retry-After')
        const code = error.headers.get('X-MicroSched-Error-Code')
        if (taskV2 && code === 'OUTBOX_PROTOCOL_UNSUPPORTED' && canSend()) checkedGeneration = -1
        if (error.status === 409 && canSend() && (code === 'CALENDAR_SCHEDULE_ALREADY_CURRENT' ||
          code === 'CALENDAR_SCHEDULE_CONFLICT' || taskConflictMessage(code))) {
          const current = await apiRequest<Fields>(scheduleReadPath(row), { cache: 'no-store' }).catch(() => undefined)
          if (current?.id === row.entity && typeof current.is_private === 'boolean' &&
            typeof current.due_precision === 'string' && 'due_on' in current && 'due_at' in current &&
            (!taskV2 || 'starts_on' in current && Number.isSafeInteger(current.version)) && canSend()) {
            response = current
            outcome = taskScheduleReached(row, body, current) ? 'already-current' : 'conflict'
          }
        }
      }
    }
    await db.transaction('rw', db.rows, async () => {
      if (!isAttempt(await db.rows.get(row.operation_id!))) {
        outcome = 'unconfirmed'
        return
      }
      if (!canSend()) outcome = 'unconfirmed'
      if (outcome === 'saved' || outcome === 'already-current') await removeAndSplice([row])
      else if (outcome === 'conflict')
        await hold(row, 'Task đã thay đổi. Bỏ lệnh xung đột rồi mở lại Task để chọn ngày.', 'rejected')
      else await db.rows.update(row.operation_id!, { next_due: Date.now() + retryDelay(attempted.attempt, retryAfter) })
    })
    await changed()
    if (!canSend()) return 'unconfirmed'
    if (outcome === 'saved' || outcome === 'already-current') void reconcile(row, response, owner, true)
    if (outcome === 'conflict')
      void client?.invalidateQueries({ predicate: query => ['tasks', 'calendar'].includes(String(query.queryKey[0])) })
    return outcome
  })
}

async function reconcile(row:Command,response:unknown,owner:string,privateAllowed:boolean) {
  if (context.principal!==owner || effectivePrivate(row) && (!privateAllowed || !unlocked())) return
  remember(response)
  const hasCanonicalTask = row.kind.startsWith('task.') && Boolean(response && typeof response==='object' &&
    'due_precision' in response && 'items' in response && 'version' in response)
  if (hasCanonicalTask) reconciling.delete(row.aggregate)
  else {
    const prior = reconciling.get(row.aggregate)??[]
    reconciling.set(row.aggregate,[...new Map([...prior,row].map(r => [r.id,r])).values()])
  }
  publish()
  // No speculative canonical cache merge: projection remains in RAM until a fresh response.
  const prefix = row.kind.startsWith('entry.')?'tracker':'tasks'
  // Suggestions must become stale immediately (a title may now be Private), but
  // optional source failures/timeouts cannot hold an acknowledged Task barrier.
  if (prefix==='tasks' && client) {
    const suggestions = {queryKey:TITLE_SUGGESTIONS_KEY}
    // Invalidation alone reuses an initial in-flight fetch without cached data.
    // Cancel synchronously so its pre-ACK result cannot make Private titles fresh.
    void client.cancelQueries(suggestions)
    void client.invalidateQueries(suggestions)
    void client.invalidateQueries({queryKey:['reminders']})
  }
  const required = (q:{queryKey:readonly unknown[]}) =>
    (q.queryKey[0]===prefix || prefix==='tasks' && q.queryKey[0]==='calendar') &&
    !isTaskTitleSuggestionsQuery(q.queryKey)
  const active = client?.getQueryCache().findAll({predicate:q => required(q) && q.isActive()})
  await client?.invalidateQueries({predicate:required})
  if (context.principal===owner && (prefix==='tasks' && Boolean(response) ||
    !active?.length || active.every(q => q.state.status==='success' && !q.state.isInvalidated))) {
    reconciling.delete(row.aggregate);publish()
  }
}
export async function flush():Promise<void> {
  if (running || !navigator.onLine || !snapshot.rows.length || legacy || !context.principal) return
  if (!navigator.locks) { publish({capability:'Trình duyệt chưa hỗ trợ đồng bộ an toàn; đang giữ'}); return }
  running = true
  try {
    // A legacy tab may broadcast its hold before releasing the flush lock.
    // Queue for that same lock when repair is ready instead of losing the wake.
    await navigator.locks.request(flushLockName,{ifAvailable:!hasTaskHoldToSend()},async lock => {
      if (!lock) return
      const current = await db.rows.where('principal').equals(context.principal).toArray()
      if(!current.length)return
      const notBefore=Math.max(0,...current.map(r => r.transport_until??0))
      if(notBefore>Date.now()){schedule(notBefore);return}
      if(!await capability())return
      const checkedHolds = new Set<string>()
      while (navigator.onLine && context.verified && capable) {
        const owner = context.principal
        const all = (await db.rows.toArray()).sort(byOrder)
        const dangling = all.filter(r => r.principal===owner && (r.predecessor && !all.some(p => p.id===r.predecessor) || r.dependency && !all.some(p => p.id===r.dependency)))
        for (const broken of dangling) await hold(broken,'Thiếu lệnh tiền nhiệm; cần kiểm tra')
        const ids = new Set(all.map(r => r.id))
        const now = Date.now()
        const canRecover = (row: Command) => !checkedHolds.has(row.id) && row.state === 'held' &&
          recoverableTaskHold(row, owner, now)
        const row = all.find(r => r.principal===owner && r.state!=='rejected' && (r.state!=='held' || canRecover(r)) &&
          (!needsFunding(r) || fundingCapable) &&
          (!needsTaskContract(r) || context.taskContractVersion===2) &&
          (!r.predecessor || !ids.has(r.predecessor)) && (!r.dependency || !ids.has(r.dependency)) &&
          r.next_due<=now && (!effectivePrivate(r) || unlocked()))
        if (!row) {
          if (!fundingCapable && all.some(needsFunding)) publish({capability:'Máy chủ chưa hỗ trợ nguồn thu; đang giữ khoản chi. Thử đồng bộ lại sau khi cập nhật.'})
          if (context.taskContractVersion!==2 && all.some(r => r.principal===owner && needsTaskContract(r))) publish({capability:'Máy chủ chưa hỗ trợ khoảng ngày và kết quả Task. Thay đổi đang được giữ.'})
          const due = all.filter(r => r.principal===owner && r.next_due>now && r.state!=='rejected' &&
            (r.state!=='held' || canRecover(r))).map(r => r.next_due)
          if (due.length) schedule(Math.min(...due))
          break
        }
        const recovered = row.state === 'held'
        if (recovered) checkedHolds.add(row.id)
        let body:Fields
        try { body=await decode(row) } catch {
          if (!recovered) { await hold(row,unsupportedCommandReason); await changed() }
          continue
        }
        if (recovered && (body.is_private === true ||
          row.kind === 'task.schedule' && (body.expected_schedule as Fields).is_private !== false ||
          !canSendRecoveredTask(row, owner))) continue
        if (row.expires_at<=Date.now()) {
          if (!recovered) { await hold(row,'Lệnh hết hạn; cần đối chiếu, không tự xoá'); await changed() }
          continue
        }
        const claim = await db.transaction('rw',db.rows,async () => {
          const current = await db.rows.get(row.operation_id!)
          if (!current || current.id!==row.id || current.state==='rejected') return false
          if (recovered ? !unchangedHeldCommand(current, row) ||
            !canSendRecoveredTask(current, owner) : current.state==='held') return false
          // Claim the held envelope directly. No intermediate pending state for an old tab to re-hold.
          await db.rows.update(row.operation_id!,{state:'sending',attempted:true,attempt:current.attempt+1})
          return true
        })
        if (!claim) continue
        await refresh()
        if (recovered && !canSendRecoveredTask(row, owner)) {
          await db.transaction('rw',db.rows,async () => {
            const current = await db.rows.get(row.operation_id!)
            if (current?.state === 'sending' &&
              unchangedHeldCommand(current, { ...row, attempted: true, attempt: row.attempt+1 })) {
              await db.rows.update(row.operation_id!,{state:'held',attempted:row.attempted,attempt:row.attempt})
            }
          })
          await changed()
          continue
        }
        try {
          const sentVisibility = privateEpoch
          let response: unknown
          let writeAck = true
          try {
            response = await sendCommand(row, body)
          } catch (error) {
            if (row.kind!=='task.schedule' || !(error instanceof ApiError) || error.status!==409 ||
              error.headers.get('X-MicroSched-Error-Code')==='OUTBOX_PROTOCOL_UNSUPPORTED') throw error
            // The prior PATCH may have committed without an ACK. Compare the
            // current schedule, and never attribute this read to our write.
            const requireReadAccess = () => {
              if (context.principal!==owner || !context.verified || sentVisibility!==privateEpoch ||
                effectivePrivate(row) && !unlocked())
                throw new ApiError(0,'Chưa xác minh được lịch hiện tại')
            }
            requireReadAccess()
            let current: Fields
            try {
              current = await apiRequest<Fields>(taskReadPath('/api/tasks/' + row.entity), { cache:'no-store' })
            } catch (readError) {
              if (readError instanceof ApiError && readError.status===404)
                throw new ApiError(0,'Chưa xác minh được lịch hiện tại')
              throw readError
            }
            requireReadAccess()
            if (!current || current.id!==row.entity || typeof current.is_private!=='boolean' ||
              typeof current.due_precision!=='string') throw new ApiError(0,'Chưa xác minh được lịch hiện tại')
            if (!taskScheduleReached(row,body,current)) {
              await hold(row,'Lịch hiện tại khác ngày đã chọn. Kiểm tra Task trước khi chuyển lại.', 'rejected')
              void client?.invalidateQueries({ predicate:q => ['tasks','calendar','reminders'].includes(String(q.queryKey[0])) })
              await changed()
              continue
            }
            response = current
            writeAck = false
          }
          if (writeAck && !taskContractAck(row,body,response)) throw new Error('Máy chủ chưa xác nhận đủ thay đổi Task.')
          const sameVisibility = sentVisibility===privateEpoch
          const privateAllowed = sentVisibility===privateEpoch && unlocked()
          const privateTask = effectivePrivate(row) || Boolean(response && typeof response==='object' &&
            'is_private' in response && response.is_private===true)
          if (context.principal===owner && privateTask && !privateAllowed && row.kind.startsWith('task.')
            && response && typeof response==='object' && 'is_private' in response && response.is_private===true
            && 'version' in response && typeof response.version==='number') {
            const prior = privateTaskVersions.get(row.entity) ?? 0
            privateTaskVersions.set(row.entity,Math.max(prior,response.version))
            confirmed.delete('task:'+row.entity)
            if (client && !unlocked()) maskPrivateQueries(client,maskedTaskIds())
          }
          // Set reconciling before durable ACK removes the visible pending effect.
          if (context.principal===owner && sameVisibility && (!privateTask || privateAllowed)) {
            remember(response)
            if (row.kind!=='task.transition') reconciling.set(row.aggregate,[...(reconciling.get(row.aggregate)??[]),row])
            publish()
          }
          await db.transaction('rw',db.rows,async () => { await removeAndSplice([row]) })
          if (row.kind==='task.transition' && context.principal===owner &&
            (!privateTask || privateAllowed && sentVisibility===privateEpoch && unlocked()) && isTaskOutcome(body.target))
            window.dispatchEvent(new Event('microsched:task-outcome-ack'))
          if (writeAck && row.kind==='task.schedule' && context.principal===owner &&
            sentVisibility===privateEpoch && (!privateTask || privateAllowed && unlocked())) {
            const result = response as { id?: unknown; updated_at?: unknown; version?:unknown } | null
            if (result?.id===row.entity && typeof result.updated_at==='string' && typeof result.version==='number')
              calendarScheduleAcks.get(row.id)?.(result.updated_at,result.version)
          }
          if (row.kind==='task.update' && context.principal===owner &&
            sentVisibility===privateEpoch && (!privateTask || privateAllowed && unlocked()) &&
            typeof body.expected_version==='number') taskEditAcks.get(row.id)?.(response as Fields)
          await changed()
          if (!privateTask || privateAllowed) void reconcile(row,sameVisibility ? response : undefined,owner,privateAllowed)
        } catch (error) {
          if (error instanceof ApiError && error.status===404 && TOMBSTONES[row.kind] &&
              error.headers.get('X-MicroSched-Error-Code')===TOMBSTONES[row.kind]) {
            await db.transaction('rw',db.rows,async () => { await removeAndSplice([row]) })
            await changed();void reconcile(row,undefined,owner,unlocked());continue
          }
          if (error instanceof UnauthenticatedError || error instanceof ApiError && error.status===401) {
            context.verified=false; capable=false;await hold(row,'Cần đăng nhập lại','unknown');lockLocal();break
          }
          if (error instanceof ApiError && error.headers.get('X-MicroSched-Error-Code')==='PRIVATE_UNLOCK_REQUIRED') {
            lockLocal();await db.rows.update(row.operation_id!,{state:'unknown',requires_private:true,reason:'Cần mở khoá'});continue
          }
          if (error instanceof ApiError && [404,409].includes(error.status)) {
            if (needsTaskContract(row) && error.headers.get('X-MicroSched-Error-Code')==='OUTBOX_PROTOCOL_UNSUPPORTED') {
              context.taskContractVersion=undefined; checkedGeneration=-1
              const until=Date.now()+retryDelay(row.attempt+1,null)
              await db.rows.update(row.operation_id!,{state:'unknown',next_due:until,reason:'Đang chờ máy chủ hỗ trợ Task mới'})
              await refresh();schedule(until);break
            }
            const reason = row.kind.startsWith('task.') ? taskConflictMessage(error.headers.get('X-MicroSched-Error-Code')) : undefined
            if (reason) {
              await hold(row,reason,'rejected')
              void client?.invalidateQueries({predicate:q => ['tasks','calendar','reminders'].includes(String(q.queryKey[0]))})
              await changed()
              continue
            }
            await hold(row,'Cần đối chiếu nguồn; chưa rõ kết quả');await db.rows.update(row.operation_id!,{requires_private:true});await changed();continue
          }
          if (error instanceof ApiError && [400,422].includes(error.status)) {
            await hold(row,'Nội dung cần kiểm tra','rejected');await changed();continue
          }
          const delay=retryDelay(row.attempt+1,error instanceof ApiError?error.headers.get('Retry-After'):null)
          const until=Date.now()+delay
          await db.transaction('rw',db.rows,async () => {
            await db.rows.update(row.operation_id!,{state:'unknown',attempted:true,attempt:row.attempt+1,next_due:until,reason:'Đang xác minh lần gửi trước'})
            // Shared transport failures pace all aggregates; local admission remains independent.
            if (!(error instanceof ApiError) || error.status===429 || error.status===503)
              for (const other of await db.rows.where('principal').equals(owner).toArray())
                if (other.state!=='rejected' && other.state!=='held') await db.rows.update(other.operation_id!,{next_due:Math.max(until,other.next_due),transport_until:until})
          })
          await changed();schedule(until)
        }
      }
    })
  } catch { publish({error:'Chưa xác minh được lưu/ACK cục bộ. Giữ lệnh để phục hồi.'}) }
  finally { running=false;await refresh() }
}
