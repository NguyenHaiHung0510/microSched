import { type QueryClient, useQueryClient } from '@tanstack/react-query'
import { useSyncExternalStore } from 'react'
import { toast } from 'sonner'
import { importErrorMessage } from '@/calendar-ui'
import {
  assertCalendarMoveAccess, executeCalendarMove, planCalendarMove, reconcileCalendarMove,
  taskDuplicateHasOutboxWork, taskMoveHasOutboxWork, type CalendarMoveDestination, type CalendarMoveTarget,
} from '@/calendar-move'
import { createCalendarMoveQueue } from '@/calendar-move-queue'
import { registerInSessionDraft } from '@/draft-baselines'
import { getSnapshot, subscribe, unlocked } from '@/outbox/core'
import { reminderKey } from '@/reminder-ui'
import { uuidv7 } from '@/lib/uuidv7'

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
    saved: (undo, copied) => {
      if (!undo) { toast(copied ? 'Đã nhân bản task' : 'Đã xác minh ngày đã lưu'); return }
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
    privateDraftDropped: notice => {
      toast(notice === 'uncertain'
        ? 'Chưa rõ lần chuyển đã lưu hay chưa. Kiểm tra lại sau khi mở khóa riêng tư.'
        : 'Đã bỏ đích chuyển chưa gửi khi khóa riêng tư.')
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
    observeCalendarItem: queue.observeCalendarItem,
    pending: queue.pending(),
    extensionRange(target: CalendarMoveTarget) {
      const operation = planCalendarMove({ ...target, intent: 'extend' }, target.grabbedDay)
      return queue.extensionRange(operation, getSnapshot().context.principal)
    },
    async move(target: CalendarMoveTarget, destination: CalendarMoveDestination, { allowPublicOffline = false } = {}) {
      const principal = assertCalendarMoveAccess(target.item.is_private, undefined, allowPublicOffline)
      const copyId = target.kind === 'task' && target.intent === 'copy' ? uuidv7() : undefined
      const operation = planCalendarMove(target, destination, copyId)
      return queue.submit(operation.kind === 'task' && allowPublicOffline
        ? { ...operation, allowPublicOffline: true }
        : operation, principal)
    },
  }
}
