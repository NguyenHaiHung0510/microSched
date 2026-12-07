import { isTaskOutcome, sameTaskSchedule } from '@/task-ui'
import type { Command, Fields } from './protocol'

export const unsupportedCommandReason = 'Định dạng/toàn vẹn chưa được hỗ trợ'

export function needsTaskContract(row: Pick<Command, 'kind' | 'payload'>): boolean {
  if (row.kind === 'task.transition') return true
  if (row.kind !== 'task.update' && row.kind !== 'task.create' && row.kind !== 'task.schedule') return false
  try {
    const body = JSON.parse(row.payload) as Fields
    return 'starts_on' in body || 'expected_version' in body || row.kind === 'task.create' && ('pinned' in body || 'copy_from' in body)
  } catch { return false }
}

export function taskContractAck(row: Command, body: Fields, response: unknown): boolean {
  if (!needsTaskContract(row)) return true
  if (response === null || typeof response !== 'object') return false
  const task = response as Fields
  if (task.id !== row.entity || typeof task.version !== 'number' || !Number.isSafeInteger(task.version)) return false
  if (row.kind === 'task.transition') {
    return task.status === body.target && task.status_transition_required === true &&
      task.version > Number(body.expected_version)
  }
  if (row.kind === 'task.schedule') {
    return task.version > Number(body.expected_version) &&
      typeof task.updated_at === 'string' && taskScheduleReached(row, body, task)
  }
  if (typeof task.status_transition_required !== 'boolean') return false
  // A create replay acknowledges the original UUID even if a later edit changed its fields.
  if (row.kind === 'task.create') return true
  if (typeof body.expected_version === 'number' && task.version < body.expected_version) return false
  if (row.kind === 'task.update' && ['title','body_md','priority','is_private'].some(
    field => field in body && task[field] !== body[field],
  )) return false
  return !('starts_on' in body) || task.starts_on === body.starts_on
}

export function taskScheduleReached(row: Pick<Command, 'entity'>, body: Fields, canonical: Fields): boolean {
  return canonical.id === row.entity &&
    canonical.is_private === (body.expected_schedule as Fields).is_private &&
    sameTaskSchedule(canonical, body)
}

const conflicts: Record<string, string> = {
  TASK_TRANSITION_REQUIRED: 'Trạng thái đã đổi. Đối chiếu task trước khi thực hiện lại.',
  TASK_OPERATION_CONFLICT: 'Mã thao tác đã được dùng. Tải lại task để đối chiếu.',
  TASK_VERSION_CONFLICT: 'Task đã thay đổi. Tải lại để đối chiếu trước thao tác mới.',
  TASK_VERSION_REQUIRED: 'Mở task hiện tại để tải phiên bản trước khi sửa.',
  TASK_RANGE_START_REQUIRED: 'Mở task và kiểm tra cả hai đầu khoảng ngày.',
  TASK_OUTCOMES_DISABLED: 'Kết quả khác đang tắt trên máy chủ.',
  TASK_REMINDER_SENDING: 'Lời nhắc đang gửi. Kiểm tra lời nhắc trước khi đóng task.',
}
export function taskConflictMessage(code: string | null): string | undefined {
  return code === null ? undefined : conflicts[code]
}

export function projectsLegacyStatus(task: Fields): boolean {
  return task.status_transition_required !== true && !isTaskOutcome(task.status)
}

export function duplicateSource(row: Pick<Command, 'kind' | 'payload'>): string | undefined {
  if (row.kind !== 'task.create') return undefined
  try {
    const value = (JSON.parse(row.payload) as Fields).copy_from
    return typeof value === 'string' ? value : undefined
  } catch { return undefined }
}
