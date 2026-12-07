import {
  afterCalendarMove,
  CalendarMoveUnconfirmed,
  isSameCalendarPosition,
  reverseCalendarMove,
  type CalendarMoveConfirmation,
  type CalendarMoveExecution,
  type CalendarMoveOperation,
  type CalendarMoveRevision,
} from '@/calendar-move'
import { importErrorMessage } from '@/calendar-ui'
import { sameTaskInstant } from '@/task-ui'

export type CalendarMoveKind = CalendarMoveOperation['kind']
export type CalendarMoveStatus = { message: string; canCheck: boolean }

type Lane = {
  operation: CalendarMoveOperation
  principal: string
  phase: 'saving' | 'unknown' | 'checking' | 'confirm' | 'blocked'
  queued?: CalendarMoveOperation
  observedRevision?: CalendarMoveRevision
  retryWrite?: boolean
  keepDraft: boolean
  waitForOutbox: boolean
  allowUndo: boolean
  reportToOutbox: boolean
  commandId?: string
  error?: string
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

export function createCalendarMoveQueue(dependencies: Dependencies) {
  const lanes = new Map<string, Lane>()
  const notices = new Map<string, Notice>()
  const listeners = new Set<() => void>()
  let stopWatching: (() => void) | undefined
  let revision = 0

  function publish() {
    revision += 1
    if (lanes.size || notices.size) {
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

  async function submit(operation: CalendarMoveOperation, principal: string, options: SubmitOptions = {}) {
    try {
      return await submitMove(operation, principal, options)
    } catch (error) {
      if (!options.reportToOutbox) throw error
      reportFailure(error, principal, operation)
    }
  }

  async function submitMove(
    operation: CalendarMoveOperation, principal: string, {
      isUndo = false, keepDraft = false, reportToOutbox = false,
    }: SubmitOptions,
  ): Promise<CalendarMoveConfirmation | undefined> {
    const access = dependencies.access()
    if (access.principal !== principal || privateClosed(operation, access))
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
      if (active) { lanes.delete(id); publish() }
      return
    }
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
    if (hadNotice || visibilityChanged) publish()
  }

  return {
    submit,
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
