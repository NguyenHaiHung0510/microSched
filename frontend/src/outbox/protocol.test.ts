import { describe,it,expect } from 'vitest'
import { canonical,decode,hash,retryDelay,route,validatePayload,type Command } from './protocol'
import { projectTasks,projectEntries } from './projection'
import { duplicateSource, needsTaskContract, taskContractAck } from './task-contract'
const task='019a0000-0000-7000-8000-000000000001', child='019a0000-0000-7000-8000-000000000002'
const tracker='019a0000-0000-7000-8000-000000000003', entry='019a0000-0000-7000-8000-000000000004'
async function command(kind:Command['kind'],entity=task,parent=task,body:Record<string,unknown>={}):Promise<Command>{
 const payload=canonical(body)
 const row = {version:1,id:'019a0000-0000-7000-8000-000000000005',principal:'verified',kind,entity,parent,aggregate:kind.startsWith('entry.')?'tracker:'+parent:'task:'+parent,
  predecessor:null,dependency:null,created_at:'2026-10-23T01:00:00Z',expires_at:Date.now()+10000,payload,digest:await hash(payload),
  byte_length:new TextEncoder().encode(payload).length,requires_private:false,state:'pending',attempted:false,attempt:0,next_due:0,reason:''} as Command
 row.envelope_digest=await hash(canonical({version:row.version,id:row.id,principal:row.principal,kind:row.kind,entity:row.entity,parent:row.parent,aggregate:row.aggregate,payload:row.payload}))
 return row
}
describe('V1 typed protocol',()=>{
 it('retains exact Unicode and canonical bytes',async()=>{
  const row=await command('task.create',task,task,{id:task,title:'Đọc sách',items:['Một'],item_ids:[child],is_private:false})
  expect((await decode(row)).title).toBe('Đọc sách')
  await expect(decode({...row,payload:row.payload+' '})).rejects.toThrow()
  await expect(decode({...row,version:2 as 1})).rejects.toThrow()
 })
 it('rejects route injection, malformed/unknown fields and child identity drift',()=>{
  expect(()=>route({kind:'task.update',entity:'../../admin',parent:task})).toThrow()
  expect(()=>validatePayload('task.update',task,task,{url:'/evil'})).toThrow()
  expect(()=>validatePayload('task.create',task,task,{id:task,title:'x',items:['one'],item_ids:[]})).toThrow()
  expect(route({kind:'task_item.update',entity:child,parent:task})).toEqual({path:'/api/tasks/'+task+'/items/'+child,method:'PATCH'})
 })
 it('honors RetryAfter beyond local cap and HTTP dates',()=>{
  expect(retryDelay(99,'120',0)).toBe(120000)
  expect(retryDelay(1,new Date(90000).toUTCString(),0)).toBe(90000)
  expect(retryDelay(2,null)).toBe(2000)
 })
 it('binds the persisted transition ID and version to its exact retry', async () => {
  const operation = '019a0000-0000-7000-8000-000000000005'
  const payload = { operation_id: operation, target: 'partial', expected_version: 8 }
  const row = await command('task.transition',task,task,payload)
  expect(await decode({ ...row, state: 'unknown', attempted: true })).toEqual(payload)
  expect(route(row)).toEqual({ path: '/api/tasks/' + task + '/transition', method: 'POST' })
  expect(needsTaskContract(row)).toBe(true)
  expect(needsTaskContract(await command('task.update',task,task,{ status: 'completed' }))).toBe(false)
  await expect(decode(await command('task.transition',task,task,{ ...payload, operation_id: child }))).rejects.toThrow('identity')
  const ack = { id: task, status: 'partial', version: 9, status_transition_required: true }
  expect(taskContractAck(row,payload,ack)).toBe(true)
  expect(taskContractAck(row,payload,{ ...ack, status: 'completed' })).toBe(false)
  expect(taskContractAck(row,payload,{ ...ack, version: 8 })).toBe(false)
  expect(taskContractAck(row,payload,{ ...ack, status_transition_required: undefined })).toBe(false)
 })
})
describe('pure canonical plus pending projection',()=>{
 it('keeps the saved outcome through old status requests and a lost reopen ACK', async () => {
  const baseline = [{ id: task, status: 'partial', version: 8, status_transition_required: true, title: 'Original' }]
  const old = await command('task.update',task,task,{ status: 'completed', title: 'Old write' })
  const reopen = await command('task.transition',task,task,{
    operation_id: '019a0000-0000-7000-8000-000000000005', target: 'open', expected_version: 8,
  })
  const commands = [old, { ...reopen, state: 'unknown' as const }]
  expect(projectTasks(baseline,commands,'closed')[0]).toMatchObject(baseline[0])
  expect(projectTasks(baseline,commands,'open')).toEqual([])
  expect(projectTasks(baseline,commands,'completed')).toEqual([])
  const opened = [{ ...baseline[0], status: 'open', version: 9 }]
  expect(projectTasks(opened,commands,'open')[0]).toMatchObject(opened[0])
 })
 it('keeps closed Task and checklist data through versionless writes', async () => {
  const baseline = [{
    id: task, status: 'partial', version: 8, title: 'Original',
    items: [{ id: child, content: 'Original item', is_completed: true, position: 0 }],
  }]
  const append = await command('task_item.create',entry,task,{ id: entry, content: 'Old append', position: 1 })
  const patch = await command('task_item.update',child,task,{ is_completed: false })
  const removeItem = await command('task_item.delete',child,task)
  const removeTask = await command('task.delete',task,task)
  const oldEdit = await command('task.update',task,task,{ title: 'Old edit' })
  const commands = [append,patch,removeItem,removeTask,oldEdit]
  expect(projectTasks(baseline,commands)).toEqual(baseline)
  expect(projectTasks(baseline,commands.map(row => ({ ...row, state: 'rejected' })))).toEqual(baseline)
  const currentEdit = await command('task.update',task,task,{ title: 'Current edit', expected_version: 8 })
  expect(projectTasks(baseline,[currentEdit])[0]).toMatchObject({
    ...baseline[0], title: 'Current edit',
  })
  for (const status of ['open','completed']) {
    const ordinary = [{ ...baseline[0], status }]
    expect(projectTasks(ordinary,[patch])[0].items[0].is_completed).toBe(false)
    expect(projectTasks(ordinary,[removeTask])).toEqual([])
  }
 })
 it('projects an independent range copy once and drops local copy provenance', async () => {
  const payload = {
    id: child, title: 'Range', status: 'open', starts_on: '2026-10-30', due_precision: 'date',
    due_on: '2026-11-04', due_at: null, pinned: true, is_private: false, copy_from: task,
    items: ['one'], item_ids: [entry],
  }
  const row = await command('task.create',child,child,payload)
  expect(duplicateSource(row)).toBe(task)
  expect(needsTaskContract(row)).toBe(true)
  const source = { id: task, status: 'skipped', starts_on: '2026-10-25' }
  const projection = projectTasks<Record<string, unknown>>([source],[row])
  expect(projection).toHaveLength(2)
  expect(projection[0]).toMatchObject(source)
  expect(projection[1]).toMatchObject({
    id: child, status: 'open', starts_on: '2026-10-30', pinned: true,
    items: [{ id: entry, content: 'one', is_completed: false }],
  })
  expect(projection[1]).not.toHaveProperty('copy_from')
  expect(projectTasks([source, projection[1]],[row])).toHaveLength(2)
 })
 it('keeps canonical dates on conflicts and rejects an old end-only resize in projection', async () => {
  const before = [{ id: task, version: 5, status: 'open', starts_on: '2026-10-30', due_on: '2026-11-04' }]
  const old = await command('task.update',task,task,{ due_on: '2026-11-05' })
  const stale = await command('task.update',task,task,{ starts_on: '2026-10-31', expected_version: 4 })
  const edit = await command('task.update',task,task,{ starts_on: '2026-10-31', expected_version: 5 })
  expect(projectTasks(before,[old,stale])[0]).toMatchObject(before[0])
  expect(projectTasks(before,[{ ...edit, state: 'rejected' }])[0]).toMatchObject(before[0])
  const projected = projectTasks(before,[edit])[0]
  expect(projected.starts_on).toBe('2026-10-31')
  expect(projected).not.toHaveProperty('expected_version')
 })
 it('preserves the conditional move across encoding and projection without leaking metadata into a Task',async()=>{
  const before={due_precision:'date',due_on:'2026-12-06',due_at:null}
  const payload={...before,due_on:'2026-12-07',expected_schedule:{
    ...before,is_private:false,updated_at:'2026-12-06T09:30:45.123456Z',
  }}
  const row=await command('task.schedule',task,task,payload)
  expect(await decode(row)).toEqual(payload)
  expect(route(row)).toEqual({path:'/api/tasks/'+task+'/schedule',method:'PATCH'})
  expect(()=>validatePayload('task.schedule',task,task,{...before})).toThrow()
  expect(()=>validatePayload('task.schedule',task,task,{...payload,due_on:'2026-02-31'})).toThrow()
  expect(()=>validatePayload('task.schedule',task,task,{...payload,expected_schedule:{
    ...payload.expected_schedule,updated_at:'2026-02-29T09:30:00Z',
  }})).toThrow()
  const baseline=[{id:task,...before,is_private:false,updated_at:payload.expected_schedule.updated_at}]
  expect(projectTasks(baseline,[row])).toEqual([{...baseline[0],starts_on:null,due_on:'2026-12-07',items:[]}])
  expect(projectTasks(baseline,[{...row,state:'rejected'}])).toEqual([{...baseline[0],items:[]}])
 })
 it('binds both Task range endpoints and version to one schedule command', async () => {
  const baseline = {
    id: task, status: 'partial', version: 5, due_precision: 'datetime',
    starts_on: '2026-12-06', due_on: null, due_at: '2026-12-07T17:00:05.123456Z',
    updated_at: '2026-12-06T09:30:45.123456Z', is_private: false,
  }
  const { due_precision, starts_on, due_on, due_at, updated_at, is_private } = baseline
  const payload = {
    due_precision, starts_on: '2026-12-07', due_on, due_at, expected_version: 5,
    expected_schedule: { due_precision, starts_on, due_on, due_at, updated_at, is_private },
  }
  const row = await command('task.schedule',task,task,payload)
  expect(await decode({ ...row, state: 'unknown', attempted: true })).toEqual(payload)
  expect(needsTaskContract(row)).toBe(true)
  expect(projectTasks([baseline],[row])[0]).toMatchObject({ starts_on: '2026-12-07', version: 5 })
  expect(projectTasks([{ ...baseline, version: 6 }],[row])[0].starts_on).toBe(starts_on)
  expect(projectTasks([{ ...baseline, updated_at: '2026-12-06T09:30:45.123455Z' }],[row])[0].starts_on).toBe(starts_on)
  const incomplete: Partial<typeof payload.expected_schedule> = { ...payload.expected_schedule }
  delete incomplete.starts_on
  expect(() => validatePayload('task.schedule',task,task,{ ...payload, expected_schedule: incomplete })).toThrow()
  const ack = { ...baseline, starts_on: payload.starts_on, version: 6 }
  expect(taskContractAck(row,payload,ack)).toBe(true)
  expect(taskContractAck(row,payload,{ ...ack, starts_on })).toBe(false)
  expect(taskContractAck(row,payload,{ ...ack, version: 5 })).toBe(false)
 })
 it('projects initial children and absolute edits, status and date without mutating baseline',async()=>{
  const create=await command('task.create',task,task,{id:task,title:'A',items:['one'],item_ids:[child],is_private:false})
  const edit=await command('task_item.update',child,task,{content:'two',is_completed:true})
  const moved=await command('task.update',task,task,{due_precision:'date',due_on:'2026-10-24',due_at:null,status:'completed'})
  const baseline:Record<string,unknown>[]=[]
  const result=projectTasks(baseline,[create,edit,moved],'completed')
  expect(result).toHaveLength(1)
  expect(result[0].items).toEqual([expect.objectContaining({id:child,content:'two',is_completed:true})])
  expect(result[0].due_on).toBe('2026-10-24')
  expect(projectTasks(baseline,[create,moved],'open')).toEqual([])
  expect(baseline).toEqual([])
 })
 it('does not double append an Entry already returned before ACK and keeps original time',async()=>{
  const original='2026-10-20T02:10:00Z'
  const create=await command('entry.create',entry,tracker,{id:entry,tracker_id:tracker,occurred_at:original,quantity:2})
  const baseline=[{id:entry,tracker_id:tracker,occurred_at:original,quantity:2}]
  expect(projectEntries(baseline,[create],'/api/tracker/entries')).toEqual(baseline.map(row=>expect.objectContaining(row)))
  expect(projectEntries(baseline,[create],'/api/tracker/entries?from=2026-10-21T00:00:00Z')).toEqual([])
 })
 it('applies updates after create/poll and delete without poisoning canonical objects',async()=>{
  const baseline=[{id:entry,tracker_id:tracker,occurred_at:'2026-10-20T00:00:00Z',quantity:2}]
  const update=await command('entry.update',entry,tracker,{quantity:3})
  const remove=await command('entry.delete',entry,tracker)
  expect(projectEntries(baseline,[update],'/api/tracker/entries')[0].quantity).toBe(3)
  expect(projectEntries(baseline,[update,remove],'/api/tracker/entries')).toEqual([])
  expect(baseline[0].quantity).toBe(2)
 })
})
