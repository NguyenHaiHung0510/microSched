import {
  afterCalendarMove,
  calendarScheduleDates,
  rebaseCalendarExtension,
  sameCalendarDestination,
  CalendarMoveUnconfirmed,
  isSameCalendarPosition,
  reverseCalendarMove,
  type CalendarMoveConfirmation,
  type CalendarMoveExecution,
  type CalendarMoveOperation,
  type CalendarMoveRevision,
} from '@/calendar-move'
import { importErrorMessage } from '@/calendar-ui'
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
  reportToOutbox: boolean
  commandId?: string
  error?: string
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

type Access = {
  principal: string
  privateOpen: boolean
  maskedTasks?: ReadonlySet<string>
  taskVersion?: (id: string) => unknown
}
type Notice = {
  principal: string
  operation?: CalendarMoveOperation
  tone: 'success' | 'error' | 'status'
  message: string
  commandId?: string
  confirmed?: CalendarMoveConfirmation
  expiresAt?: number
  timer?: ReturnType<typeof setTimeout>
}
type SubmitOptions = { isUndo?: boolean; keepDraft?: boolean; reportToOutbox?: boolean }
type PrivateDraftNotice = 'unsent' | 'uncertain'
type Dependencies = {
  access: () => Access
  execute: (operation: CalendarMoveOperation, principal: string, options: CalendarMoveExecution) => Promise<CalendarMoveConfirmation>
  reconcile: (operation: CalendarMoveOperation, principal: string) => Promise<CalendarMoveRevision>
  hasOutboxWork: (id: string) => boolean
  refresh: (kind: CalendarMoveKind) => void
  watch: (callback: () => void) => () => void
}

const SUCCESS_DURATION = 8000

function key(kind: CalendarMoveKind, id: string) {
  return `${kind}:${id}`
}

function withRevision(operation: CalendarMoveOperation, revision: CalendarMoveRevision): CalendarMoveOperation {
  return operation.kind === 'task'
    ? { ...operation, expectedUpdatedAt: revision.updatedAt, expectedVersion: revision.version }
    : { ...operation, expectedUpdatedAt: revision.updatedAt }
}

function privateClosed(operation: CalendarMoveOperation, access: Access): boolean {
  return !access.privateOpen && (operation.isPrivate ||
    operation.kind === 'task' && Boolean(access.maskedTasks?.has(operation.id)))
}

function noticeIsVisible(notice: Notice, access: Access): boolean {
  if (notice.principal !== access.principal || (notice.expiresAt !== undefined && Date.now() >= notice.expiresAt)) return false
  return !notice.operation || !privateClosed(notice.operation, access)
}

function undoIsCurrent(notice: Notice, access: Access): boolean {
  const { confirmed, operation } = notice
  if (!operation || !confirmed) return false
  if (operation.kind === 'task' && confirmed.version !== undefined) {
    const current = access.taskVersion?.(operation.id)
    if (typeof current === 'number' && current > confirmed.version) return false
  }
  return true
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
  const notices = new Map<string, Notice>()
  // Preserve the latest exact write receipts during list revalidation, with a fixed bound.
  const acknowledgedExtensions = new Map<string, AcknowledgedExtension>()
  const coveredExtensionReads = new Map<string, AcknowledgedExtension>()
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
  let revision = 0

  function publish() {
    revision += 1
    if (lanes.size || notices.size || acknowledgedExtensions.size || coveredExtensionReads.size) {
      stopWatching ??= dependencies.watch(environmentChanged)
    } else if (stopWatching) {
      stopWatching()
      stopWatching = undefined
    }
    for (const listener of listeners) listener()
  }

  function removeNotice(id: string) {
    clearTimeout(notices.get(id)?.timer)
    notices.delete(id)
  }

  function dismissNotice(id: string, notice: Notice) {
    if (notices.get(id) !== notice) return
    removeNotice(id)
    publish()
  }

  function setNotice(id: string, notice: Notice) {
    removeNotice(id)
    if (notice.tone === 'success') {
      notice.expiresAt = Date.now() + SUCCESS_DURATION
      notice.timer = setTimeout(() => dismissNotice(id, notice), SUCCESS_DURATION)
    }
    notices.set(id, notice)
  }

  function environmentChanged() {
    const access = dependencies.access()
    let changed = false
    let privateNotice: PrivateDraftNotice | undefined
    for (const [id, read] of coveredExtensionReads) {
      if (read.principal !== access.principal || privateClosed(read.operation, access))
        changed = coveredExtensionReads.delete(id) || changed
    }
    for (const [id, entry] of acknowledgedExtensions) {
      const knownVersion = entry.operation.kind === 'task' ? access.taskVersion?.(entry.operation.id) : undefined
      if (entry.principal !== access.principal || privateClosed(entry.operation, access) ||
        typeof knownVersion === 'number' && newerRevision('task', { updatedAt: null, version: knownVersion }, entry.revision))
        changed = acknowledgedExtensions.delete(id) || changed
    }
    for (const [id, notice] of notices) {
      if (!noticeIsVisible(notice, access)) {
        removeNotice(id)
        changed = true
      } else if (notice.confirmed && !undoIsCurrent(notice, access)) {
        notice.confirmed = undefined
        changed = true
      }
    }
    for (const [id, lane] of lanes) {
      if (lane.principal !== access.principal) {
        lanes.delete(id)
        changed = true
      } else if (privateClosed(lane.operation, access)) {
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
    if (privateNotice) setNotice('privacy', {
      principal: access.principal, tone: 'status',
      message: privateNotice === 'uncertain'
        ? 'Chưa rõ lần chuyển đã lưu hay chưa. Kiểm tra lại sau khi mở khóa riêng tư.'
        : 'Đã bỏ đích chuyển chưa gửi khi khóa riêng tư.',
    })
    if (changed) publish()
  }

  function canFinish(id: string, lane: Lane): boolean {
    if (lanes.get(id) !== lane) return false
    const access = dependencies.access()
    if (access.principal === lane.principal && !privateClosed(lane.operation, access)) return true
    environmentChanged()
    return false
  }

  function showSaved(id: string, lane: Lane, confirmed?: CalendarMoveConfirmation, acknowledgedUndo = false) {
    const { operation, principal } = lane
    const message = confirmed ? 'Đã chuyển ngày'
      : acknowledgedUndo ? 'Đã hoàn tác'
      : operation.kind === 'task' && operation.copyId ? 'Đã nhân bản task'
      : 'Đã xác minh ngày đã lưu'
    setNotice(id, { principal, operation, tone: 'success', message, confirmed })
  }

  function reportFailure(error: unknown, principal: string, operation?: CalendarMoveOperation, commandId?: string) {
    const access = dependencies.access()
    if (!principal || principal !== access.principal || operation && privateClosed(operation, access)) return
    const id = operation ? key(operation.kind, operation.id) : 'failure'
    const message = error instanceof Error ? importErrorMessage(error) : 'Không thể chuyển ngày. Kiểm tra lại lịch.'
    const lane = lanes.get(id)
    if (lane) lane.error = message
    else setNotice(id, { principal, operation, tone: 'error', message, commandId })
    publish()
  }

  function undo(id: string, notice: Notice) {
    if (notices.get(id) !== notice || !notice.operation || !notice.confirmed) return
    const access = dependencies.access()
    if (!noticeIsVisible(notice, access)) {
      dismissNotice(id, notice)
      return
    }
    if (!undoIsCurrent(notice, access)) {
      environmentChanged()
      return
    }
    removeNotice(id)
    void submit(reverseCalendarMove(notice.operation, notice.confirmed), notice.principal, {
      isUndo: true, reportToOutbox: true,
    })
  }

  async function run(id: string, lane: Lane, {
    checking = false, retryUnknownAnnotation = false, reportToOutbox = lane.reportToOutbox,
  } = {}) {
    const operation = lane.operation
    let result: CalendarMoveConfirmation
    try {
      result = checking
        ? { ...await dependencies.reconcile(operation, lane.principal), undoEligible: false }
        : await dependencies.execute(operation, lane.principal, {
          retryUnknownAnnotation,
          onScheduleCommand: commandId => {
            if (lanes.get(id) !== lane) return
            lane.commandId = commandId
            publish()
          },
        })
    } catch (error) {
      if (!canFinish(id, lane)) return
      if (error instanceof CalendarMoveUnconfirmed) {
        lane.phase = 'unknown'
        lane.waitForOutbox = error.waitForOutbox
        if (!checking) dependencies.refresh(operation.kind)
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
      const problem = lane.queued
        ? Error('Lần chuyển trước bị gián đoạn. Ngày chuyển tiếp chưa được gửi.', { cause: error })
        : error
      if (reportToOutbox) {
        reportFailure(problem, lane.principal, operation, lane.commandId)
        return
      }
      publish()
      throw problem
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
      void submit(withRevision(lane.queued, result), lane.principal, { keepDraft: true, reportToOutbox: true })
    } else {
      showSaved(id, lane, lane.allowUndo && writeAcknowledged ? result : undefined, !lane.allowUndo && writeAcknowledged)
      publish()
    }
    return result
  }

  function observeCalendarItem(kind: CalendarMoveKind, item: CalendarMoveObservation, principal: string) {
    const access = dependencies.access()
    if (!principal || principal !== access.principal) return
    const id = key(kind, item.id)
    const read = coveredExtensionReads.get(id)
    const visibilityChanged = read && read.operation.isPrivate !== item.is_private
    if (visibilityChanged) coveredExtensionReads.delete(id)
    const observed = { updatedAt: item.updated_at ?? null, version: item.version }
    const lane = lanes.get(id)
    if (lane?.principal === principal && !privateClosed(lane.operation, access) &&
      (!lane.newestCanonical || newerRevision(kind, observed, lane.newestCanonical)))
      lane.newestCanonical = observed
    const receipt = acknowledgedExtensions.get(id)
    const invalidatedReceipt = receipt?.principal === principal &&
      (item.is_private !== receipt.operation.isPrivate || newerRevision(kind, observed, receipt.revision))
    if (invalidatedReceipt) acknowledgedExtensions.delete(id)
    if (invalidatedReceipt || visibilityChanged) publish()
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

  async function verifyCoveredExtension(
    id: string, receipt: AcknowledgedExtension, request: CalendarMoveOperation, reportToOutbox: boolean,
  ) {
    // The read belongs to this drop, even if the calendar fetch removes its receipt.
    const read = { ...receipt }
    coveredExtensionReads.set(id, read)
    let current: CalendarMoveRevision | undefined
    try {
      current = await dependencies.reconcile(receipt.operation, receipt.principal)
    } catch { /* The saved range needs a fresh read before it can explain this drop. */ }

    if (coveredExtensionReads.get(id) !== read) return
    coveredExtensionReads.delete(id)
    const access = dependencies.access()
    if (access.principal !== receipt.principal || privateClosed(receipt.operation, access)) {
      environmentChanged()
      return
    }
    const sameReceipt = acknowledgedExtensions.get(id) === receipt
    if (sameReceipt && current &&
      (receipt.operation.kind !== 'task' || current.version === receipt.revision.version) &&
      sameTaskInstant(current.updatedAt, receipt.revision.updatedAt)) return
    if (sameReceipt) acknowledgedExtensions.delete(id)
    const error = Error('Chưa xác minh được lịch hiện tại. Kiểm tra lại mục trước khi kéo tiếp.')
    if (reportToOutbox) reportFailure(error, receipt.principal, request)
    else publish()
    dependencies.refresh(receipt.operation.kind)
    if (!reportToOutbox) throw error
  }

  function extensionRange(operation: CalendarMoveOperation, principal: string) {
    const access = dependencies.access()
    if (access.principal !== principal || privateClosed(operation, access)) return null
    const { operation: rebased } = rebaseAcknowledgedExtension(operation, principal)
    const active = lanes.get(key(operation.kind, operation.id))
    if (active && active.principal === principal && !privateClosed(active.operation, access) && active.phase !== 'blocked') {
      try {
        // Use the same predecessor check as submit. A different revision must still pass CAS.
        afterCalendarMove(active.operation, rebased, active.queued)
        return calendarScheduleDates(active.queued?.extension ? active.queued.after : active.operation.after)
      } catch { /* The observed item will need to pass the ordinary schedule guard. */ }
    }
    return calendarScheduleDates(rebased.before)
  }

  async function submit(operation: CalendarMoveOperation, principal: string, options: SubmitOptions = {}) {
    try {
      return await submitMove(operation, principal, options)
    } catch (error) {
      if (!options.reportToOutbox) throw error
      reportFailure(error, principal, operation)
    }
  }

  async function submitMove(
    request: CalendarMoveOperation, principal: string, {
      isUndo = false, keepDraft = false, reportToOutbox = false,
    }: SubmitOptions,
  ): Promise<CalendarMoveConfirmation | undefined> {
    const access = dependencies.access()
    if (access.principal !== principal || privateClosed(request, access))
      throw Error('Phiên hoặc quyền riêng tư đã đổi. Mở lại mục trước khi chuyển.')
    const { operation, receipt } = rebaseAcknowledgedExtension(request, principal)
    const id = key(operation.kind, operation.id)
    const active = lanes.get(id)
    if (active?.phase === 'blocked' && operation.extension)
      throw Error('Mục có khoảng ngày chưa gửi. Xử lý đích đang giữ trong Hàng đợi trước khi kéo tiếp.')
    if (active && active.phase !== 'blocked') {
      if (isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
      if (operation.kind === 'task' && active.operation.kind === 'task' &&
        (operation.copyId || active.operation.copyId))
        throw Error('Task còn một lần chuyển hoặc nhân bản đang chờ xác minh.')
      const latest = afterCalendarMove(active.operation, operation, active.queued)
      if (operation.extension && sameCalendarDestination(latest, active.queued ?? active.operation)) return
      active.queued = isSameCalendarPosition(latest) ? undefined : latest
      active.error = undefined
      if (active.phase === 'confirm' && !active.queued) {
        lanes.delete(id)
        showSaved(id, active)
      }
      publish()
      check(operation.kind, operation.id)
      return
    }
    if (active && isUndo) throw Error('Mục đang có lần chuyển khác. Mở lại mục để chọn ngày.')
    if (isSameCalendarPosition(operation)) {
      if (receipt && !isSameCalendarPosition(request)) await verifyCoveredExtension(id, receipt, request, reportToOutbox)
      if (active && !operation.extension) { lanes.delete(id); publish() }
      return
    }
    coveredExtensionReads.delete(id)
    removeNotice(id)
    const lane: Lane = { operation, principal, phase: 'saving', waitForOutbox: false, allowUndo: !isUndo, reportToOutbox,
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
    if (lane.principal !== access.principal || privateClosed(lane.operation, access)) return
    const retryWrite = lane.phase === 'blocked' && lane.retryWrite && !lane.queued
    const retryAnnotation = retry && lane.phase === 'unknown' && kind === 'annotation' && !lane.queued
    if (retryAnnotation) lane.keepDraft = true
    lane.phase = retryWrite ? 'saving' : 'checking'
    lane.error = undefined
    publish()
    void run(id, lane, { checking: !retryWrite && !retryAnnotation, retryUnknownAnnotation: retryAnnotation, reportToOutbox: true })
  }

  async function confirm(kind: CalendarMoveKind, itemId: string) {
    const id = key(kind, itemId)
    const lane = lanes.get(id)
    const draft = lane?.queued
    if (lane?.phase !== 'confirm' || !draft) return
    const access = dependencies.access()
    if (lane.principal !== access.principal || privateClosed(lane.operation, access)) return
    lane.phase = 'checking'
    lane.error = undefined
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
      reportFailure(error, lane.principal, lane.operation)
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
      reportFailure(Error('Lịch hoặc phiên bản đã đổi. Kiểm tra rồi xác nhận đích lần nữa.'), lane.principal, lane.operation)
      return
    }
    lanes.delete(id)
    await submit(withRevision(draft, current), lane.principal, { keepDraft: true, reportToOutbox: true })
  }

  function status(kind: CalendarMoveKind, id: string): CalendarMoveStatus | undefined {
    const lane = lanes.get(key(kind, id))
    const access = dependencies.access()
    if (!lane || lane.principal !== access.principal || privateClosed(lane.operation, access)) return
    return describeLane(lane)
  }

  function describeLane(lane: Lane): CalendarMoveStatus {
    if (lane.phase === 'blocked')
      return { message: lane.retryWrite ? 'Đích chuyển chưa gửi.' : 'Đích chuyển chưa gửi. Mở mục để chọn lại ngày.', canCheck: !lane.queued }
    if (lane.phase === 'confirm')
      return { message: 'Lần trước thiếu xác nhận lưu. Cần xác nhận trước khi gửi đích tiếp theo.', canCheck: false }
    if (lane.phase === 'unknown') {
      const waiting = lane.waitForOutbox ? 'Chờ đồng bộ và xác minh' : 'Chờ xác minh'
      return { message: lane.queued ? `${waiting} · có ngày chuyển tiếp chưa gửi` : waiting, canCheck: true }
    }
    const copying = lane.operation.kind === 'task' && lane.operation.copyId
    const message = lane.queued ? 'Ngày chuyển tiếp chưa gửi'
      : copying ? 'Đang xác minh lần nhân bản…' : 'Đang xác minh lần chuyển ngày…'
    return { message, canCheck: false }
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

  function annotationEdited(itemId: string, isPrivate: boolean | undefined) {
    const id = key('annotation', itemId)
    const lane = lanes.get(id)
    const hadNotice = notices.has(id)
    const hadRead = coveredExtensionReads.delete(id)
    const hadReceipt = acknowledgedExtensions.delete(id)
    if (hadNotice) removeNotice(id)
    const visibilityChanged = lane && lane.operation.isPrivate !== isPrivate
    if (visibilityChanged) {
      lanes.delete(id)
      const droppedDestination = lane.queued || (lane.phase === 'blocked' && lane.keepDraft)
      const message = droppedDestination
        ? 'Đã bỏ đích chuyển chưa gửi.'
        : 'Đã dừng theo dõi lần chuyển ngày.'
      setNotice('annotation-changed', {
        principal: lane.principal,
        tone: 'status',
        message: lane.phase === 'blocked' ? message : `${message} Lần chuyển đã gửi trước đó vẫn có thể hoàn tất.`,
      })
    }
    if (hadNotice || hadRead || hadReceipt || visibilityChanged) publish()
  }

  return {
    submit,
    extensionRange,
    observeCalendarItem,
    check,
    confirm,
    status,
    dismiss,
    annotationEdited,
    hasUnsaved: () => lanes.size > 0,
    pending() {
      const access = dependencies.access()
      return [...lanes.values()].filter(lane => lane.principal === access.principal && !privateClosed(lane.operation, access))
        .map(lane => ({
          kind: lane.operation.kind, id: lane.operation.id, label: lane.operation.label,
          commandId: lane.commandId,
          copyId: lane.operation.kind === 'task' ? lane.operation.copyId : undefined,
          destination: (lane.queued ?? lane.operation).after,
          status: describeLane(lane), queued: Boolean(lane.queued), error: lane.error,
          dismissible: lane.phase === 'blocked' || lane.phase === 'unknown' || Boolean(lane.queued),
          blocked: lane.phase === 'blocked', retryWrite: lane.phase === 'blocked' && lane.retryWrite,
          retryAnnotation: lane.phase === 'unknown' && !lane.queued && lane.operation.kind === 'annotation',
          confirmationSource: lane.phase === 'confirm' ? lane.operation.after : undefined,
        }))
    },
    notices() {
      const access = dependencies.access()
      return [...notices].filter(([, notice]) => noticeIsVisible(notice, access))
        .map(([id, notice]) => ({
          id, tone: notice.tone, message: notice.message,
          commandId: notice.commandId,
          copyId: notice.operation?.kind === 'task' ? notice.operation.copyId : undefined,
          label: notice.operation?.label, destination: notice.operation?.after,
          undo: undoIsCurrent(notice, access) ? () => undo(id, notice) : undefined,
          dismiss: () => dismissNotice(id, notice),
        }))
    },
    reportFailure,
    getRevision: () => revision,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    },
  }
}
