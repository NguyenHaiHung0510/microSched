const opaque = (value: string | null): value is string =>
  value !== null && /^[A-Za-z0-9_-]{1,100}$/.test(value)

export type TrackerNotificationTarget =
  | { kind: 'dispatch'; id: string; legacy: boolean }
  | { kind: 'batch'; id: string }
  | { kind: 'unavailable' }

export const notificationTargetMessage = 'microsched:notification-target'
export const privateTrackerNotificationTitle = 'Nhắc nhở microSched'
export const privateTrackerNotificationBody = 'Có một lời nhắc bạn đã đặt. Mở microSched để xem.'

/** Only the query contracts emitted by the app's push producers are accepted. */
export function safeNotificationTarget(value: unknown, origin: string): string | null {
  if (typeof value !== 'string' || !value || value.startsWith('//') || value.includes('\\') ||
      [...value].some(char => char.charCodeAt(0) <= 32 || char.charCodeAt(0) === 127)) return null
  try {
    const url = new URL(value, origin)
    if (url.origin !== origin || url.username || url.password || url.hash) return null
    const search = url.searchParams
    const keys = [...search.keys()]
    if (new Set(keys).size !== keys.length) return null
    const only = (...allowed: string[]) => keys.every(key => allowed.includes(key))
    const optional = (key: string) => !search.has(key) || opaque(search.get(key))
    const trackerHistory = search.get('reminders') === 'history' && only('reminders', 'dispatch', 'batch') &&
      keys.length === 2 && (opaque(search.get('dispatch')) || opaque(search.get('batch')))
    let valid = false
    switch (url.pathname) {
      case '/': {
        const reminders = search.get('reminders')
        valid = keys.length === 0 ||
          (reminders === '1' && only('reminders', 'reminder') && optional('reminder')) || trackerHistory
        break
      }
      case '/reminder-confirm':
        valid = only('dispatch') && optional('dispatch')
        break
      case '/mimi':
        valid = only('attention') && opaque(search.get('attention'))
        break
      case '/subscription':
        valid = only('highlight') && optional('highlight')
        break
      case '/trackers':
        valid = keys.length === 0 || trackerHistory
        break
    }
    return valid ? url.pathname + url.search : null
  } catch {
    return null
  }
}

export function trackerNotificationTarget(location: string, origin: string): TrackerNotificationTarget | null {
  const [path, rawSearch] = location.split('?', 2)
  const search = new URLSearchParams(rawSearch)
  const legacy = path === '/reminder-confirm'
  if (!legacy && (!(path === '/' || path === '/trackers') || search.get('reminders') !== 'history')) return null
  if (!safeNotificationTarget(location, origin)) return { kind: 'unavailable' }
  const dispatch = search.get('dispatch')
  if (dispatch) return { kind: 'dispatch', id: dispatch, legacy }
  const batch = search.get('batch')
  return batch ? { kind: 'batch', id: batch } : { kind: 'unavailable' }
}
