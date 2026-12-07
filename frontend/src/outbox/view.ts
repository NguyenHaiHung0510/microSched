import { useMemo, useSyncExternalStore } from 'react'
import { getSnapshot, subscribe, visibleCommands, unlocked, known, maskedTaskIds } from './core'
import { projectTasks, projectEntries } from './projection'
import type { Fields } from './protocol'
export function useOutbox() { return useSyncExternalStore(subscribe,getSnapshot,getSnapshot) }
export function useTaskProjection<T>(baseline:T[],status='all'):T[] {
  const state = useOutbox()
  return useMemo(() => {
    const commands=visibleCommands(state)
    const merged = new Map<string, Fields>()
    for (const value of baseline) {
      const row = value as Fields
      const id = String(row.id)
      const canonical = known('task',id)
      merged.set(id, typeof canonical?.version==='number' &&
        (typeof row.version!=='number' || canonical.version>row.version) ? canonical : row)
    }
    for (const row of commands) {
      if (row.kind!=='task.restore' && row.kind!=='task.update') continue
      const canonical = known('task',row.entity)
      if (canonical && !merged.has(row.entity)) merged.set(row.entity,canonical)
    }
    const masked = maskedTaskIds()
    return projectTasks([...merged.values()],commands,status).filter(row => row.is_private ? unlocked() : !masked.has(String(row.id))) as T[]
  }, [baseline, status, state])
}
export function useEntryProjection<T>(baseline:T[],url:string):T[] {
  useOutbox()
  const commands=visibleCommands()
  const restored=commands.filter(r => r.kind==='entry.restore').map(r => known('entry',r.entity)).filter(Boolean) as T[]
  return projectEntries([...new Map([...baseline,...restored].map(r => [(r as {id:string}).id,r])).values()],commands,url).filter(row => unlocked() || known('tracker',String((row as {tracker_id:string}).tracker_id))?.is_private===false)
}

export function useDerivedPending():boolean {
  const state=useOutbox()
  return state.rows.some(r => r.principal===state.context.principal&&r.kind.startsWith('entry.'))||state.reconciling.some(a => a.startsWith('tracker:'))
}
