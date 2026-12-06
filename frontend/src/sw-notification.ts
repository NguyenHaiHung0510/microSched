import {
  notificationTargetMessage,
  privateTrackerNotificationBody,
  privateTrackerNotificationTitle,
  safeNotificationTarget,
  trackerNotificationTarget,
} from './notification-target'

export { safeNotificationTarget } from './notification-target'

export type PushNotificationPayload = {
  title?: string
  body?: string
  url?: string
  tag?: string
}

type NotificationRegistration = Pick<ServiceWorkerRegistration, 'showNotification'>

export async function showPushNotification(
  registration: NotificationRegistration,
  data: PushNotificationPayload,
  origin: string,
) {
  const validated = safeNotificationTarget(data.url, origin)
  const url = validated ?? '/'
  const trackerTarget = trackerNotificationTarget(url, origin)
  const privateTarget = trackerTarget?.kind === 'batch' ||
    (trackerTarget?.kind === 'dispatch' && !trackerTarget.legacy)
  const generic = privateTarget || (data.url !== undefined && !validated)
  const title = generic ? privateTrackerNotificationTitle : data.title ?? 'microSched'
  const body = generic ? privateTrackerNotificationBody : data.body ?? 'Bạn có một lời nhắc.'

  await registration.showNotification(title, {
    body,
    icon: '/microsched.svg',
    tag: data.tag,
    data: { url },
  })
}

const appPaths = new Set(['/', '/home', '/home/', '/tasks', '/trackers', '/mimi', '/migarden', '/subscription', '/reminder-confirm'])

function windowPath(client: NotificationWindow, origin: string) {
  try {
    const url = new URL(client.url)
    return url.origin === origin ? url.pathname : null
  } catch {
    return null
  }
}

function sendToApp(client: NotificationWindow, target: string): Promise<'accepted' | 'deferred' | 'unclaimed'> {
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel()
    const finish = (result: 'accepted' | 'deferred' | 'unclaimed') => {
      clearTimeout(timeout)
      port1.close()
      resolve(result)
    }
    const timeoutMs = 350
    const expiresAt = Date.now() + timeoutMs
    const timeout = setTimeout(() => finish('unclaimed'), timeoutMs)
    port1.onmessage = event => finish(event.data === 'accepted' ? 'accepted'
      : event.data === 'deferred' ? 'deferred' : 'unclaimed')
    try {
      client.postMessage({ type: notificationTargetMessage, target, expiresAt }, [port2])
    } catch {
      port2.close()
      finish('unclaimed')
    }
  })
}

export async function openNotificationTarget(
  clients: NotificationClients,
  value: unknown,
  origin: string,
): Promise<'opened' | 'retry' | 'invalid'> {
  const target = safeNotificationTarget(value, origin)
  if (!target) return 'invalid'
  const windows = await clients.matchAll({ type: 'window', includeUncontrolled: true }).catch(() => null)
  if (!windows) return 'retry'
  const ownWindows = windows.flatMap(client => {
    const path = windowPath(client, origin)
    return path === null ? [] : [{ client, path }]
  })
  const priority = (client: NotificationWindow) => client.focused ? 2 : client.visibilityState === 'visible' ? 1 : 0
  const eligible = ownWindows.filter(({ path }) => appPaths.has(path)).map(({ client }) => client)
    .sort((a, b) => priority(b) - priority(a))
  for (const client of eligible) {
    // The returned WindowClient reports focus after the browser handles the request.
    const focusedWindow = await client.focus().catch(() => null)
    const delivered = await sendToApp(client, target)
    // Prepare a background tab too, but keep the notification available for a retry.
    if (delivered === 'accepted') return focusedWindow?.focused === true ? 'opened' : 'retry'
    if (delivered === 'deferred') return 'retry'
  }
  // Some installed browsers reuse an existing app window for openWindow.
  // Unclaimed windows can still own live drafts.
  if (ownWindows.length) return 'retry'
  try {
    const opened = await clients.openWindow(target)
    if (opened?.focused === true) return 'opened'
  } catch {
    // Some browser modes refuse a new window or return null.
  }
  return 'retry'
}

/** Keep a click available when no window can safely accept it. */
export async function handleNotificationClick(
  clients: NotificationClients,
  registration: NotificationRegistration,
  notification: Pick<Notification, 'data' | 'tag' | 'close'>,
  origin: string,
) {
  const value = notification.data?.url ?? '/'
  const target = safeNotificationTarget(value, origin)
  if (!target) {
    notification.close()
    return
  }
  const result = await openNotificationTarget(clients, target, origin)
  if (result === 'opened') {
    notification.close()
    return
  }
  // Keep the original until a generic replacement is actually available.
  try {
    await registration.showNotification(privateTrackerNotificationTitle, {
      body: 'Chưa mở được lời nhắc. Bấm để thử lại.',
      icon: '/microsched.svg',
      tag: notification.tag || undefined,
      data: { url: target },
    })
    // The browser replaces a tagged notification itself.
    if (!notification.tag) notification.close()
  } catch {
    // If the OS refuses redisplay, do not dismiss an original it retained.
  }
}

type NotificationWindow = Pick<WindowClient, 'url' | 'focus' | 'focused' | 'visibilityState' | 'postMessage'>
type NotificationClients = {
  matchAll(options: { type: 'window'; includeUncontrolled: boolean }): Promise<ReadonlyArray<NotificationWindow>>
  openWindow(url: string): Promise<Pick<WindowClient, 'focused'> | null>
}
