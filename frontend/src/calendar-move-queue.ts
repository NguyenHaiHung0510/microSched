import {
  afterCalendarMove,
  CalendarMoveUnconfirmed,
  isSameCalendarPosition,
  reverseCalendarMove,
  type CalendarMoveConfirmation,
  type CalendarMoveOperation,
} from '@/calendar-move'

export type CalendarMoveKind = CalendarMoveOperation['kind']
export type CalendarMoveStatus = { message: string; canCheck: boolean }

type Lane = {
  operation: CalendarMoveOperation
  principal: string
  phase: 'saving' | 'unknown' | 'checking'
  queued?: CalendarMoveOperation
  waitForOutbox: boolean
  allowUndo: boolean
}

type Undo = { run: () => void; release: () => void }
type Dependencies = {
  access: () => { principal: string; privateOpen: boolean }
  execute: (operation: CalendarMoveOperation, principal: string) => Promise<CalendarMoveConfirmation | undefined>
  reconcile: (operation: CalendarMoveOperation, principal: string) => Promise<string | null>
  hasOutboxWork: (id: string) => boolean
  refresh: (kind: CalendarMoveKind) => void
  saved: (undo?: Undo) => (() => void) | void
  unconfirmed: (awaitingOutbox: boolean) => void
  failed: (error: unknown) => void
  watch: (callback: () => void) => () => void
}

function key(kind: CalendarMoveKind, id: string) {
  return `${kind}:${id}`
}

export function createCalendarMoveQueue(dependencies: Dependencies) {
  const lanes = new Map<string, Lane>()
  const undoTickets = new Map<string, { isPrivate: boolean; principal: string; dismiss?: () => void }>()
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
  let revision = 0

  function publish() {
    revision += 1
    if (lanes.size || undoTickets.size) {
      stopWatching ??= dependencies.watch(environmentChanged)
    } else if (stopWatching) {
      stopWatching()
      stopWatching = undefined
    }
    for (const listener of listeners) listener()
  }

  function environmentChanged() {
    const access = dependencies.access()
    let changed = false
    for (const [id, ticket] of undoTickets) {
      if (ticket.principal !== access.principal || ticket.isPrivate && !access.privateOpen) {
        undoTickets.delete(id)
        ticket.dismiss?.()
        changed = true
      }
    }
    for (const [id, lane] of lanes) {
      if (lane.principal !== access.principal) {
        lanes.delete(id)
        changed = true
      } else if (lane.operation.isPrivate && !access.privateOpen) {
        // Keep the already-submitted intent as an in-memory interlock. Drop any
        // unsent private draft and revoke Undo across the lock.
        changed ||= Boolean(lane.queued)
        delete lane.queued
        lane.allowUndo = false
      } else if (lane.phase === 'unknown' && lane.waitForOutbox &&
        lane.operation.kind === 'task' && !dependencies.hasOutboxWork(lane.operation.id)) {
        check(lane.operation.kind, lane.operation.id)
      }
    }
    if (changed) publish()
  }

  function showSaved(id: string, lane: Lane, confirmed?: CalendarMoveConfirmation) {
    if (!confirmed) {
      dependencies.saved()
      return
    }
    const ticket: { isPrivate: boolean; principal: string; dismiss?: () => void } = {
      isPrivate: lane.operation.isPrivate, principal: lane.principal,
    }
    undoTickets.set(id, ticket)
    const release = () => {
      if (undoTickets.get(id) !== ticket) return
      undoTickets.delete(id)
      publish()
    }
    const dismiss = dependencies.saved({
      release,
      run: () => {
        if (undoTickets.get(id) !== ticket) {
          dependencies.failed(Error('Mục đã thay đổi. Lần chuyển này không còn có thể hoàn tác.'))
          return
        }
        release()
        void submit(reverseCalendarMove(lane.operation, confirmed.updatedAt), ticket.principal, true).catch(dependencies.failed)
      },
    })
    if (dismiss) ticket.dismiss = dismiss
  }

  async function run(id: string, lane: Lane, checking = false) {
    const operation = lane.operation
    let confirmedWrite: CalendarMoveConfirmation | undefined
    try {
      if (checking) await dependencies.reconcile(operation, lane.principal)
      else confirmedWrite = await dependencies.execute(operation, lane.principal)
    } catch (error) {
      if (lanes.get(id) !== lane) return
      if (error instanceof CalendarMoveUnconfirmed) {
        lane.phase = 'unknown'
        lane.waitForOutbox = error.waitForOutbox
        if (!checking) {
          dependencies.refresh(operation.kind)
          if (!operation.isPrivate || dependencies.access().privateOpen) dependencies.unconfirmed(error.waitForOutbox)
        }
        publish()
        // The outbox can settle between a failed wait and installation of the interlock.
        if (lane.waitForOutbox) environmentChanged()
        return
      }
      lanes.delete(id)
      publish()
      if (lane.queued) throw Error('Lần chuyển trước bị gián đoạn. Ngày chuyển tiếp chưa được gửi.', { cause: error })
      throw error
    }

    if (lanes.get(id) !== lane) return
    lanes.delete(id)
    const access = dependencies.access()
    if (access.principal !== lane.principal || operation.isPrivate && !access.privateOpen) {
      publish()
      return
    }

    dependencies.refresh(operation.kind)
    if (lane.queued && !isSameCalendarPosition(lane.queued)) {
      void submit(lane.queued, lane.principal).catch(dependencies.failed)
    } else {
      showSaved(id, lane, lane.allowUndo ? confirmedWrite : undefined)
      publish()
    }
  }

  async function submit(operation: CalendarMoveOperation, principal: string, isUndo = false): Promise<void> {
    const access = dependencies.access()
    if (access.principal !== principal || operation.isPrivate && !access.privateOpen)
      throw Error('Phiên hoặc quyền riêng tư đã đổi. Mở lại mục trước khi chuyển.')
    if (isSameCalendarPosition(operation)) return
    const id = key(operation.kind, operation.id)
    const active = lanes.get(id)
    if (active) {
      if (isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
      active.queued = afterCalendarMove(active.operation, operation)
      publish()
      check(operation.kind, operation.id)
      return
    }
    const previousUndo = undoTickets.get(id)
    undoTickets.delete(id)
    previousUndo?.dismiss?.()
    const lane: Lane = { operation, principal, phase: 'saving', waitForOutbox: false, allowUndo: !isUndo }
    lanes.set(id, lane)
    publish()
    await run(id, lane)
  }

  function check(kind: CalendarMoveKind, itemId: string) {
    const id = key(kind, itemId)
    const lane = lanes.get(id)
    if (lane?.phase !== 'unknown') return
    const access = dependencies.access()
    if (lane.principal !== access.principal || lane.operation.isPrivate && !access.privateOpen) return
    lane.phase = 'checking'
    publish()
    void run(id, lane, true).catch(dependencies.failed)
  }

  return {
    submit,
    check,
    getRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
    status(kind: CalendarMoveKind, id: string): CalendarMoveStatus | undefined {
      const lane = lanes.get(key(kind, id))
      if (!lane) return
      if (lane.phase === 'unknown') {
        const waiting = lane.waitForOutbox ? 'Chờ đồng bộ và xác minh' : 'Chờ xác minh'
        return { message: lane.queued ? `${waiting} · có ngày chuyển tiếp` : waiting, canCheck: true }
      }
      return { message: lane.queued ? 'Đã nhận ngày chuyển tiếp' : 'Đang xác minh lần chuyển ngày…', canCheck: false }
    },
  }
}
