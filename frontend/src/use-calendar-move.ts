import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import {
  assertCalendarMoveAccess, executeCalendarMove, planCalendarMove, reconcileCalendarMove,
  taskDuplicateHasOutboxWork, taskMoveHasOutboxWork, type CalendarMoveDestination, type CalendarMoveTarget,
} from '@/calendar-move'
import { createCalendarMoveQueue } from '@/calendar-move-queue'
import { registerInSessionDraft } from '@/draft-baselines'
import { getSnapshot, known, maskedTaskIds, subscribe, unlocked } from '@/outbox/core'
import { reminderKey } from '@/reminder-ui'
import { uuidv7 } from '@/lib/uuidv7'

const queues = new WeakMap<QueryClient, ReturnType<typeof createCalendarMoveQueue>>()

function queueFor(client: QueryClient) {
  const existing = queues.get(client)
  if (existing) return existing
  const queue = createCalendarMoveQueue({
    access: () => {
      const privateOpen = unlocked()
      const snapshot = getSnapshot()
      return {
        principal: snapshot.authRequired ? '' : snapshot.context.principal,
        privateOpen,
        maskedTasks: privateOpen ? undefined : maskedTaskIds(),
        taskVersion: id => known('task', id)?.version,
      }
    },
    execute: executeCalendarMove,
    reconcile: reconcileCalendarMove,
    hasOutboxWork: taskMoveHasOutboxWork,
    refresh: kind => {
      if (kind === 'annotation') void client.invalidateQueries({ queryKey: ['calendar', 'annotations'] })
      else {
        void client.invalidateQueries({ queryKey: ['calendar', 'tasks'] })
        void client.invalidateQueries({ queryKey: ['tasks'] })
      }
      void client.invalidateQueries({ queryKey: reminderKey })
    },
    watch: callback => {
      const unsubscribe = subscribe(callback)
      const unsubscribeQueries = client.getQueryCache().subscribe(event => {
        const family = event.query.queryKey[0]
        if (event.type === 'updated' && event.action.type === 'success' &&
          (family === 'tasks' || family === 'calendar' && event.query.queryKey[1] === 'tasks')) callback()
      })
      const annotationEdited = (event: Event) => {
        const { path, body } = (event as CustomEvent<{ path: string; body?: { is_private?: boolean } }>).detail
        const id = /^\/api\/calendar\/annotations\/([0-9a-f-]+)$/.exec(path)?.[1]
        if (id) queue.annotationEdited(id, body?.is_private)
      }
      window.addEventListener('microsched:visibility', callback)
      window.addEventListener('microsched:api', annotationEdited)
      window.addEventListener('online', callback)
      return () => {
        unsubscribe()
        unsubscribeQueries()
        window.removeEventListener('microsched:visibility', callback)
        window.removeEventListener('microsched:api', annotationEdited)
        window.removeEventListener('online', callback)
      }
    },
  })
  let releaseDraft: (() => void) | undefined
  queue.subscribe(() => {
    if (queue.hasUnsaved()) {
      releaseDraft ??= registerInSessionDraft()
    } else {
      releaseDraft?.()
      releaseDraft = undefined
    }
  })
  queues.set(client, queue)
  return queue
}

export function useCalendarMove() {
  const queue = queueFor(useQueryClient())
  useSyncExternalStore(queue.subscribe, queue.getRevision, () => 0)
  return {
    status(kind: CalendarMoveTarget['kind'], id: string) {
      return queue.status(kind,id) ?? (kind==='task' && taskDuplicateHasOutboxWork(id)
        ? { message: 'Bản sao đang chờ đồng bộ', canCheck: false } : undefined)
    },
    check: queue.check,
    confirm: queue.confirm,
    dismiss: queue.dismiss,
    pending: queue.pending(),
    observeCalendarItem: queue.observeCalendarItem,
    notices: queue.notices(),
    reportFailure(error: Error) {
      queue.reportFailure(error, getSnapshot().context.principal)
    },
    extensionRange(target: CalendarMoveTarget) {
      const operation = planCalendarMove({ ...target, intent: 'extend' }, target.grabbedDay)
      return queue.extensionRange(operation, getSnapshot().context.principal)
    },
    async move(target: CalendarMoveTarget, destination: CalendarMoveDestination, { allowPublicOffline = false, reportToOutbox = false } = {}) {
      let principal: string
      let operation: ReturnType<typeof planCalendarMove>
      try {
        principal = assertCalendarMoveAccess(target.item.is_private, undefined, allowPublicOffline)
        const copyId = target.kind === 'task' && target.intent === 'copy' ? uuidv7() : undefined
        operation = planCalendarMove(target, destination, copyId)
      } catch (error) {
        if (!reportToOutbox) throw error
        if (target.intent === 'extend') {
          queue.reportFailure(Error('Không thể kéo giãn khoảng ngày. Kiểm tra kết nối và quyền hiện tại.'), getSnapshot().context.principal)
          return
        }
        queue.reportFailure(error, getSnapshot().context.principal)
        return
      }
      if (operation.kind === 'task' && allowPublicOffline) operation = { ...operation, allowPublicOffline: true }
      return queue.submit(operation, principal, { reportToOutbox })
    },
  }
}
