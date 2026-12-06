import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { importErrorMessage } from '@/calendar-ui'
import {
  assertCalendarMoveAccess, executeCalendarMove, planCalendarMove, reconcileCalendarMove,
  taskMoveHasOutboxWork, type CalendarMoveTarget,
} from '@/calendar-move'
import { createCalendarMoveQueue } from '@/calendar-move-queue'
import { getSnapshot, subscribe, unlocked } from '@/outbox/core'
import { reminderKey } from '@/reminder-ui'

const queues = new WeakMap<QueryClient, ReturnType<typeof createCalendarMoveQueue>>()

function queueFor(client: QueryClient) {
  const existing = queues.get(client)
  if (existing) return existing
  const queue = createCalendarMoveQueue({
    access: () => ({ principal: getSnapshot().context.principal, privateOpen: unlocked() }),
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
    saved: undo => {
      if (!undo) { toast('Đã xác minh ngày đã lưu'); return }
      const toastId = toast('Đã chuyển ngày', {
        duration: 8000,
        action: { label: 'Hoàn tác', onClick: undo.run },
        onDismiss: undo.release,
        onAutoClose: undo.release,
      })
      return () => { toast.dismiss(toastId) }
    },
    unconfirmed: awaitingOutbox => {
      toast(awaitingOutbox
        ? 'Lần chuyển ngày đang chờ đồng bộ và xác minh.'
        : 'Chưa xác minh được lần chuyển ngày. Xem trạng thái tại mục trên lịch.')
    },
    failed: error => { toast.error(importErrorMessage(error)) },
    watch: callback => {
      const unsubscribe = subscribe(callback)
      window.addEventListener('microsched:visibility', callback)
      window.addEventListener('online', callback)
      return () => {
        unsubscribe()
        window.removeEventListener('microsched:visibility', callback)
        window.removeEventListener('online', callback)
      }
    },
  })
  queues.set(client, queue)
  return queue
}

export function useCalendarMove() {
  const queue = queueFor(useQueryClient())
  useSyncExternalStore(queue.subscribe, queue.getRevision, () => 0)
  return {
    status: queue.status,
    check: queue.check,
    async move(target: CalendarMoveTarget, day: string, { allowPublicOffline = false } = {}) {
      if (target.grabbedDay === day) return
      const principal = assertCalendarMoveAccess(target.item.is_private, undefined, allowPublicOffline)
      const operation = planCalendarMove(target, day)
      await queue.submit(operation.kind === 'task' && allowPublicOffline
        ? { ...operation, allowPublicOffline: true }
        : operation, principal)
    },
  }
}
