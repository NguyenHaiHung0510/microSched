import {
  afterCalendarMove,
  CalendarMoveUnconfirmed,
  isSameCalendarPosition,
  reverseCalendarMove,
  type CalendarMoveConfirmation,
  type CalendarMoveOperation,
  type CalendarMoveRevision,
} from '@/calendar-move'

export type CalendarMoveKind = CalendarMoveOperation['kind']
export type CalendarMoveStatus = { message: string; canCheck: boolean }

type Lane = {
  operation: CalendarMoveOperation
  principal: string
  phase: 'saving' | 'unknown' | 'checking' | 'blocked'
  queued?: CalendarMoveOperation
  retryWrite?: boolean
  keepDraft: boolean
  waitForOutbox: boolean
  allowUndo: boolean
}

type Undo = { run: () => void; release: () => void }
type Dependencies = {
  access: () => { principal: string; privateOpen: boolean }
  execute: (operation: CalendarMoveOperation, principal: string, retryUnknownAnnotation?: boolean) => Promise<CalendarMoveConfirmation>
  reconcile: (operation: CalendarMoveOperation, principal: string) => Promise<CalendarMoveRevision>
  hasOutboxWork: (id: string) => boolean
  refresh: (kind: CalendarMoveKind) => void
  saved: (undo?: Undo, copied?: boolean) => (() => void) | void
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
        lanes.delete(id)
        changed = true
      } else if (lane.phase === 'unknown' && lane.waitForOutbox &&
        lane.operation.kind === 'task' && !dependencies.hasOutboxWork(lane.operation.copyId ?? lane.operation.id)) {
        check(lane.operation.kind, lane.operation.id)
      }
    }
    if (changed) publish()
  }

  function showSaved(id: string, lane: Lane, confirmed?: CalendarMoveConfirmation) {
    if (!confirmed) {
      if (lane.operation.kind === 'task' && lane.operation.copyId) dependencies.saved(undefined, true)
      else dependencies.saved()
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
        void submit(reverseCalendarMove(lane.operation, confirmed), ticket.principal, true).catch(dependencies.failed)
      },
    })
    if (dismiss) ticket.dismiss = dismiss
  }

  async function run(id: string, lane: Lane, checking = false, retryUnknownAnnotation = false) {
    const operation = lane.operation
    let result: CalendarMoveConfirmation
    try {
      result = checking
        ? { ...await dependencies.reconcile(operation, lane.principal), undoEligible: false }
        : retryUnknownAnnotation
          ? await dependencies.execute(operation, lane.principal, true)
          : await dependencies.execute(operation, lane.principal)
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
      if (lane.queued || lane.keepDraft) {
        lane.phase = 'blocked'
        lane.retryWrite = !checking && lane.keepDraft && !lane.queued
      } else {
        lanes.delete(id)
      }
      dependencies.refresh(operation.kind)
      publish()
      if (lane.queued) throw Error('Lần chuyển trước bị gián đoạn. Ngày chuyển tiếp chưa được gửi.', { cause: error })
      throw error
    }

    if (lanes.get(id) !== lane) return
    const access = dependencies.access()
    if (access.principal !== lane.principal || operation.isPrivate && !access.privateOpen) {
      lanes.delete(id)
      publish()
      return
    }

    dependencies.refresh(operation.kind)
    if (lane.queued && !result.undoEligible) {
      // Matching dates alone do not prove our write created the revision that
      // the queued successor would depend on.
      lane.phase = 'blocked'
      lane.retryWrite = false
      showSaved(id, lane)
      publish()
      return
    }
    lanes.delete(id)
    if (lane.queued) {
      const next = { ...lane.queued, expectedUpdatedAt: result.updatedAt }
      if (next.kind === 'task') next.expectedVersion = result.version
      void submit(next, lane.principal, false, true).catch(dependencies.failed)
    } else {
      showSaved(id, lane, lane.allowUndo && result.undoEligible ? result : undefined)
      publish()
    }
  }

  async function submit(operation: CalendarMoveOperation, principal: string, isUndo = false, keepDraft = false): Promise<void> {
    const access = dependencies.access()
    if (access.principal !== principal || operation.isPrivate && !access.privateOpen)
      throw Error('Phiên hoặc quyền riêng tư đã đổi. Mở lại mục trước khi chuyển.')
    const id = key(operation.kind, operation.id)
    const active = lanes.get(id)
    if (active && active.phase !== 'blocked') {
      if (isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
      if (operation.kind === 'task' && active.operation.kind === 'task' &&
        (operation.copyId || active.operation.copyId))
        throw Error('Task còn một lần chuyển hoặc nhân bản đang chờ xác minh.')
      const latest = afterCalendarMove(active.operation, operation)
      active.queued = isSameCalendarPosition(latest) ? undefined : latest
      publish()
      check(operation.kind, operation.id)
      return
    }
    if (active && isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
    if (isSameCalendarPosition(operation)) {
      if (active) { lanes.delete(id); publish() }
      return
    }
    const previousUndo = undoTickets.get(id)
    undoTickets.delete(id)
    previousUndo?.dismiss?.()
    const lane: Lane = { operation, principal, phase: 'saving', waitForOutbox: false, allowUndo: !isUndo,
      keepDraft: keepDraft || Boolean(active) }
    lanes.set(id, lane)
    publish()
    await run(id, lane)
  }

  function check(kind: CalendarMoveKind, itemId: string, retry = false) {
    const id = key(kind, itemId)
    const lane = lanes.get(id)
    if (!lane || (lane.phase !== 'unknown' && lane.phase !== 'blocked')) return
    if (lane.phase === 'blocked' && lane.queued) return
    const access = dependencies.access()
    if (lane.principal !== access.principal || lane.operation.isPrivate && !access.privateOpen) return
    const retryWrite = lane.phase === 'blocked' && lane.retryWrite && !lane.queued
    const retryAnnotation = retry && lane.phase === 'unknown' && kind === 'annotation'
    if (retryAnnotation) lane.keepDraft = true
    lane.phase = retryWrite ? 'saving' : 'checking'
    publish()
    void run(id, lane, !retryWrite && !retryAnnotation, retryAnnotation).catch(dependencies.failed)
  }

  function status(kind: CalendarMoveKind, id: string): CalendarMoveStatus | undefined {
    const lane = lanes.get(key(kind, id))
    if (!lane) return
    if (lane.phase === 'blocked')
      return { message: 'Đích chuyển chưa gửi. Mở mục để chọn lại ngày.', canCheck: !lane.queued }
    if (lane.phase === 'unknown') {
      const waiting = lane.waitForOutbox ? 'Chờ đồng bộ và xác minh' : 'Chờ xác minh'
      return { message: lane.queued ? `${waiting} · có ngày chuyển tiếp chưa gửi` : waiting, canCheck: true }
    }
    return { message: lane.queued ? 'Ngày chuyển tiếp chưa gửi' : 'Đang xác minh lần chuyển ngày…', canCheck: false }
  }

  function dismiss(kind: CalendarMoveKind, itemId: string) {
    const id = key(kind, itemId)
    const lane = lanes.get(id)
    if (!lane) return
    if (lane.queued && lane.phase !== 'blocked') delete lane.queued
    else if (lane.phase === 'unknown' || lane.phase === 'blocked') lanes.delete(id)
    else return
    publish()
  }

  return {
    submit,
    check,
    status,
    dismiss,
    hasUnsaved: () => lanes.size > 0,
    pending() {
      const { principal, privateOpen } = dependencies.access()
      return [...lanes.values()].filter(lane => lane.principal === principal && (!lane.operation.isPrivate || privateOpen))
        .map(lane => ({
          kind: lane.operation.kind, id: lane.operation.id, label: lane.operation.label,
          destination: (lane.queued ?? lane.operation).after,
          status: status(lane.operation.kind, lane.operation.id)!, queued: Boolean(lane.queued),
          dismissible: lane.phase === 'blocked' || lane.phase === 'unknown' || Boolean(lane.queued),
          blocked: lane.phase === 'blocked', retryAnnotation: lane.phase === 'unknown' && lane.operation.kind === 'annotation',
        }))
    },
    getRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
