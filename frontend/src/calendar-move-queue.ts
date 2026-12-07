import {
  afterCalendarMove,
  CalendarMoveUnconfirmed,
  calendarScheduleDates,
  isSameCalendarPosition,
  rebaseCalendarExtension,
  reverseCalendarMove,
  sameCalendarDestination,
  type CalendarMoveConfirmation,
  type CalendarMoveOperation,
  type CalendarMoveRevision,
} from '@/calendar-move'
import { sameTaskInstant, subMilliseconds } from '@/task-ui'

export type CalendarMoveKind = CalendarMoveOperation['kind']
export type CalendarMoveStatus = { message: string; canCheck: boolean }

type Lane = {
  operation: CalendarMoveOperation
  principal: string
  phase: 'saving' | 'unknown' | 'checking' | 'confirm' | 'blocked'
  queued?: CalendarMoveOperation
  observedRevision?: CalendarMoveRevision
  newestCanonical?: CalendarMoveRevision
  retryWrite?: boolean
  keepDraft: boolean
  waitForOutbox: boolean
  allowUndo: boolean
}

type CalendarMoveObservation = {
  id: string
  is_private: boolean
  updated_at?: string | null
  version?: number
}

const ACKNOWLEDGED_EXTENSION_LIMIT = 64

type AcknowledgedExtension = {
  operation: CalendarMoveOperation
  principal: string
  revision: CalendarMoveRevision
}

type Undo = { run: () => void; release: () => void }
type PrivateDraftNotice = 'unsent' | 'uncertain'
type Dependencies = {
  access: () => { principal: string; privateOpen: boolean }
  execute: (operation: CalendarMoveOperation, principal: string, retryUnknownAnnotation?: boolean) => Promise<CalendarMoveConfirmation>
  reconcile: (operation: CalendarMoveOperation, principal: string) => Promise<CalendarMoveRevision>
  hasOutboxWork: (id: string) => boolean
  refresh: (kind: CalendarMoveKind) => void
  saved: (undo?: Undo, copied?: boolean) => (() => void) | void
  unconfirmed: (awaitingOutbox: boolean) => void
  privateDraftDropped: (notice: PrivateDraftNotice) => void
  failed: (error: unknown) => void
  watch: (callback: () => void) => () => void
}

function key(kind: CalendarMoveKind, id: string) {
  return `${kind}:${id}`
}

function withRevision(operation: CalendarMoveOperation, revision: CalendarMoveRevision): CalendarMoveOperation {
  return operation.kind === 'task'
    ? { ...operation, expectedUpdatedAt: revision.updatedAt, expectedVersion: revision.version }
    : { ...operation, expectedUpdatedAt: revision.updatedAt }
}

function newerRevision(kind: CalendarMoveKind, current: CalendarMoveRevision, previous: CalendarMoveRevision): boolean {
  if (kind === 'task')
    return current.version !== undefined && previous.version !== undefined && current.version > previous.version
  if (!current.updatedAt) return false
  if (!previous.updatedAt) return true
  const delta = Date.parse(current.updatedAt) - Date.parse(previous.updatedAt)
  return delta > 0 || delta === 0 && subMilliseconds(current.updatedAt) > subMilliseconds(previous.updatedAt)
}

export function createCalendarMoveQueue(dependencies: Dependencies) {
  const lanes = new Map<string, Lane>()
  // A list query may still show the pre-ACK range. Keep only the latest attributed write for each item.
  const acknowledgedExtensions = new Map<string, AcknowledgedExtension>()
  const undoTickets = new Map<string, { isPrivate: boolean; principal: string; dismiss?: () => void }>()
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
  let revision = 0

  function publish() {
    revision += 1
    if (lanes.size || undoTickets.size || acknowledgedExtensions.size) {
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
    let privateNotice: PrivateDraftNotice | undefined
    for (const [id, entry] of acknowledgedExtensions) {
      if (entry.principal !== access.principal || entry.operation.isPrivate && !access.privateOpen)
        changed = acknowledgedExtensions.delete(id) || changed
    }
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
        if (lane.keepDraft && (lane.phase === 'saving' || lane.phase === 'checking' || lane.phase === 'unknown')) {
          privateNotice = 'uncertain'
        } else if (lane.queued || (lane.phase === 'blocked' && lane.keepDraft)) {
          privateNotice ??= 'unsent'
        }
        lanes.delete(id)
        changed = true
      } else if (lane.phase === 'unknown' && lane.waitForOutbox &&
        lane.operation.kind === 'task' && !dependencies.hasOutboxWork(lane.operation.copyId ?? lane.operation.id)) {
        check(lane.operation.kind, lane.operation.id)
      }
    }
    if (changed) publish()
    if (privateNotice) dependencies.privateDraftDropped(privateNotice)
  }

  function canFinish(id: string, lane: Lane): boolean {
    if (lanes.get(id) !== lane) return false
    const access = dependencies.access()
    if (access.principal === lane.principal && (!lane.operation.isPrivate || access.privateOpen)) return true
    environmentChanged()
    return false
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
      if (!canFinish(id, lane)) return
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

    if (!canFinish(id, lane)) return

    dependencies.refresh(operation.kind)
    const writeAcknowledged = result.undoEligible && result.updatedAt !== null
    acknowledgedExtensions.delete(id)
    if (writeAcknowledged && operation.extension &&
      !(lane.newestCanonical && newerRevision(operation.kind, lane.newestCanonical, result))) {
      acknowledgedExtensions.set(id, { operation: { ...operation, label: undefined }, principal: lane.principal, revision: result })
      if (acknowledgedExtensions.size > ACKNOWLEDGED_EXTENSION_LIMIT) {
        const oldest = acknowledgedExtensions.keys().next().value
        if (oldest !== undefined) acknowledgedExtensions.delete(oldest)
      }
    }
    if (lane.queued && !writeAcknowledged) {
      lane.observedRevision = result
      lane.phase = 'confirm'
      publish()
      return
    }
    lanes.delete(id)
    if (lane.queued && !isSameCalendarPosition(lane.queued)) {
      void submit(withRevision(lane.queued, result), lane.principal, false, true).catch(dependencies.failed)
    } else {
      showSaved(id, lane, lane.allowUndo && writeAcknowledged ? result : undefined)
      publish()
    }
    return result
  }

  function observeCalendarItem(kind: CalendarMoveKind, item: CalendarMoveObservation, principal: string) {
    const access = dependencies.access()
    if (!principal || principal !== access.principal || item.is_private && !access.privateOpen) return
    const id = key(kind, item.id)
    const observed = { updatedAt: item.updated_at ?? null, version: item.version }
    const lane = lanes.get(id)
    if (lane?.principal === principal && (!lane.newestCanonical || newerRevision(kind, observed, lane.newestCanonical)))
      lane.newestCanonical = observed
    const receipt = acknowledgedExtensions.get(id)
    if (receipt?.principal === principal &&
      (item.is_private !== receipt.operation.isPrivate || newerRevision(kind, observed, receipt.revision))) {
      acknowledgedExtensions.delete(id)
      publish()
    }
  }

  function rebaseAcknowledgedExtension(operation: CalendarMoveOperation, principal: string) {
    const receipt = acknowledgedExtensions.get(key(operation.kind, operation.id))
    const observedRevision = { updatedAt: operation.expectedUpdatedAt,
      version: operation.kind === 'task' ? operation.expectedVersion : undefined }
    if (!operation.extension || !receipt || receipt.principal !== principal ||
      receipt.operation.isPrivate !== operation.isPrivate ||
      !newerRevision(operation.kind, receipt.revision, observedRevision)) return { operation }
    const observed = calendarScheduleDates(operation.before)
    const acknowledged = calendarScheduleDates(receipt.operation.after)
    if (!observed || !acknowledged ||
      observed.starts_on < acknowledged.starts_on || observed.ends_on > acknowledged.ends_on) return { operation }
    return { operation: withRevision(rebaseCalendarExtension(operation, receipt.operation.after), receipt.revision), receipt }
  }

  async function verifyCoveredExtension(id: string, receipt: AcknowledgedExtension) {
    try {
      const current = await dependencies.reconcile(receipt.operation, receipt.principal)
      const access = dependencies.access()
      if (acknowledgedExtensions.get(id) === receipt && access.principal === receipt.principal &&
        (!receipt.operation.isPrivate || access.privateOpen) &&
        (receipt.operation.kind !== 'task' || current.version === receipt.revision.version) &&
        sameTaskInstant(current.updatedAt, receipt.revision.updatedAt)) return
    } catch { /* The saved range needs a fresh read before it can explain this drop. */ }
    if (acknowledgedExtensions.get(id) === receipt) {
      acknowledgedExtensions.delete(id)
      publish()
    }
    dependencies.refresh(receipt.operation.kind)
    throw Error('Chưa xác minh được lịch hiện tại. Kiểm tra lại mục trước khi kéo tiếp.')
  }

  function extensionRange(operation: CalendarMoveOperation, principal: string) {
    const access = dependencies.access()
    if (access.principal !== principal || operation.isPrivate && !access.privateOpen) return null
    const { operation: rebased } = rebaseAcknowledgedExtension(operation, principal)
    const active = lanes.get(key(operation.kind, operation.id))
    if (active && active.principal === principal && active.phase !== 'blocked') {
      try {
        // Use the same predecessor check as submit. A different revision must still pass CAS.
        afterCalendarMove(active.operation, rebased, active.queued)
        return calendarScheduleDates(active.queued?.extension ? active.queued.after : active.operation.after)
      } catch { /* The observed item will need to pass the ordinary schedule guard. */ }
    }
    return calendarScheduleDates(rebased.before)
  }

  async function submit(request: CalendarMoveOperation, principal: string, isUndo = false, keepDraft = false): Promise<CalendarMoveConfirmation | undefined> {
    const { operation, receipt } = rebaseAcknowledgedExtension(request, principal)
    const access = dependencies.access()
    if (access.principal !== principal || operation.isPrivate && !access.privateOpen)
      throw Error('Phiên hoặc quyền riêng tư đã đổi. Mở lại mục trước khi chuyển.')
    const id = key(operation.kind, operation.id)
    const active = lanes.get(id)
    if (active?.phase === 'blocked' && operation.extension)
      throw Error('Mục có khoảng ngày chưa gửi. Xử lý đích đang giữ trong Hàng đợi trước khi kéo tiếp.')
    if (active && active.phase !== 'blocked' && (active.phase !== 'confirm' || operation.extension)) {
      if (isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
      if (operation.kind === 'task' && active.operation.kind === 'task' &&
        (operation.copyId || active.operation.copyId))
        throw Error('Task còn một lần chuyển hoặc nhân bản đang chờ xác minh.')
      const latest = afterCalendarMove(active.operation, operation, active.queued)
      if (operation.extension && sameCalendarDestination(latest, active.queued ?? active.operation)) return
      active.queued = isSameCalendarPosition(latest) ? undefined : latest
      publish()
      check(operation.kind, operation.id)
      return
    }
    if (active && isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
    if (isSameCalendarPosition(operation)) {
      if (receipt && !isSameCalendarPosition(request)) await verifyCoveredExtension(id, receipt)
      if (active && !operation.extension) { lanes.delete(id); publish() }
      return
    }
    const previousUndo = undoTickets.get(id)
    undoTickets.delete(id)
    previousUndo?.dismiss?.()
    const lane: Lane = { operation, principal, phase: 'saving', waitForOutbox: false, allowUndo: !isUndo,
      keepDraft: keepDraft || Boolean(active) }
    lanes.set(id, lane)
    publish()
    return run(id, lane)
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

  async function confirm(kind: CalendarMoveKind, itemId: string) {
    const id = key(kind, itemId)
    const lane = lanes.get(id)
    const draft = lane?.queued
    if (lane?.phase !== 'confirm' || !draft) return
    const access = dependencies.access()
    if (lane.principal !== access.principal || lane.operation.isPrivate && !access.privateOpen) return
    lane.phase = 'checking'
    publish()
    let current: CalendarMoveRevision
    try {
      current = await dependencies.reconcile(lane.operation, lane.principal)
      if (draft.kind === 'task' && !current.version)
        throw Error('Chưa xác minh được phiên bản Task. Mở lại Task trước khi chuyển.')
    } catch (error) {
      if (!canFinish(id, lane)) return
      if (!lane.queued) lanes.delete(id)
      else lane.phase = 'confirm'
      publish()
      dependencies.failed(error)
      return
    }
    if (!canFinish(id, lane)) return
    if (!lane.queued) {
      lanes.delete(id)
      publish()
      return
    }
    // Clicking authorizes only the shown successor against the observed version.
    // A newer version or a replacement made during the read needs a fresh choice.
    if (lane.queued !== draft || lane.observedRevision?.version !== current.version ||
      !sameTaskInstant(lane.observedRevision?.updatedAt, current.updatedAt)) {
      lane.observedRevision = current
      lane.phase = 'confirm'
      publish()
      dependencies.failed(Error('Lịch hoặc phiên bản đã đổi. Kiểm tra rồi xác nhận đích lần nữa.'))
      return
    }
    lanes.delete(id)
    await submit(withRevision(draft, current), lane.principal, false, true).catch(dependencies.failed)
  }

  function status(kind: CalendarMoveKind, id: string): CalendarMoveStatus | undefined {
    const lane = lanes.get(key(kind, id))
    if (!lane) return
    if (lane.phase === 'blocked')
      return { message: 'Đích chuyển chưa gửi. Mở mục để chọn lại ngày.', canCheck: !lane.queued }
    if (lane.phase === 'confirm')
      return { message: 'Lần trước thiếu xác nhận lưu. Cần xác nhận trước khi gửi đích tiếp theo.', canCheck: false }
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
    if (lane.phase === 'confirm') lanes.delete(id)
    else if (lane.queued && lane.phase !== 'blocked') delete lane.queued
    else if (lane.phase === 'unknown' || lane.phase === 'blocked') lanes.delete(id)
    else return
    publish()
  }

  return {
    submit,
    extensionRange,
    observeCalendarItem,
    check,
    confirm,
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
          confirmationSource: lane.phase === 'confirm' ? lane.operation.after : undefined,
        }))
    },
    getRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
