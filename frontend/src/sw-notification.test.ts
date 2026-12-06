import { describe, expect, it, vi } from 'vitest'

import { handleNotificationClick, showPushNotification, safeNotificationTarget, openNotificationTarget } from './sw-notification'
import { notificationTargetMessage, privateTrackerNotificationTitle, trackerNotificationTarget } from './notification-target'

const origin = 'https://app.example'
const dispatchTarget = '/trackers?reminders=history&dispatch=opaque_dispatch'
const batchTarget = '/trackers?reminders=history&batch=opaque_batch'

function windowClient(path: string, visibilityState = 'hidden', focused = false) {
  const url = origin + path
  return {
    url, visibilityState, focused,
    // focus() returns a fresh WindowClient with the browser's post-focus state.
    focus: vi.fn().mockResolvedValue({ url, visibilityState: 'visible', focused: true }),
    navigate: vi.fn().mockResolvedValue({}),
    postMessage: vi.fn((_data: object, [reply]: MessagePort[]) => {
      reply.postMessage('accepted')
      reply.close()
    }),
  }
}

describe('service-worker notification delivery', () => {
  it('passes the opaque batch tag to showNotification', async () => {
    const showNotification = vi.fn().mockResolvedValue(undefined)
    const opaqueTag = 'msb-5b4fd43a367fe3f13fcedc1a'

    await showPushNotification(
      { showNotification } as Pick<ServiceWorkerRegistration, 'showNotification'>,
      {
        title: "Hi, it's microSched 🌸",
        body: 'Bạn có 2 thông báo từ app',
        url: '/trackers',
        tag: opaqueTag,
      },
      origin,
    )

    expect(showNotification).toHaveBeenCalledOnce()
    expect(showNotification).toHaveBeenCalledWith(
      "Hi, it's microSched 🌸",
      expect.objectContaining({ tag: opaqueTag, data: { url: '/trackers' } }),
    )
  })

  it('keeps only the known app locator in persisted notification data', async () => {
    const showNotification = vi.fn()
    await showPushNotification({ showNotification }, { url: dispatchTarget + '&title=private' }, origin)
    expect(showNotification).toHaveBeenCalledWith(privateTrackerNotificationTitle, expect.objectContaining({ data: { url: '/' } }))
  })

  it.each([dispatchTarget, batchTarget])('keeps the private payload generic for %s', async url => {
    const showNotification = vi.fn()
    await showPushNotification({ showNotification }, { title: 'synthetic sensitive title', body: 'synthetic sensitive copy', url }, origin)
    expect(showNotification).toHaveBeenCalledWith(privateTrackerNotificationTitle, expect.objectContaining({
      body: 'Có một lời nhắc bạn đã đặt. Mở microSched để xem.', data: { url },
    }))
  })
})

describe('notification click read-only route boundary', () => {
  it.each([
    'https://other.example/mimi?attention=opaque', '//other.example/', '/api/mimi/receipts/x/undo-preview',
    '/mimi?attention=x&confirm=true', '/mimi?attention=x&attention=y', '/unknown', '/%6dimi?attention=x',
    '/mimi?attention=bad%20value', 'javascript:alert(1)', '/auth/logout', '/?dispatch=one',
    batchTarget + '&dispatch=other', dispatchTarget + '&dispatch=other', batchTarget + '#details',
    '/reminder-confirm?dispatch=one&confirm=true', '/subscription?highlight=one&title=private',
  ])('rejects unsafe target %s without navigation', async (target) => {
    const clients = { matchAll: vi.fn(), openWindow: vi.fn() }
    expect(safeNotificationTarget(target, 'https://app.example')).toBeNull()
    await openNotificationTarget(clients, target, 'https://app.example')
    expect(clients.matchAll).not.toHaveBeenCalled(); expect(clients.openWindow).not.toHaveBeenCalled()
  })
  it.each([
    '/', '/trackers', '/mimi?attention=opaque_123', '/subscription?highlight=opaque',
    '/?reminders=1&reminder=opaque', '/reminder-confirm?dispatch=opaque',
    '/?reminders=history&dispatch=prior_r1', dispatchTarget, batchTarget,
  ])('preserves the app route %s', target => {
    expect(safeNotificationTarget(origin + target, origin)).toBe(target)
  })

  it('parses exact tracker locators and routes ambiguous old links to general History', () => {
    expect(trackerNotificationTarget(dispatchTarget, origin)).toEqual({ kind: 'dispatch', id: 'opaque_dispatch', legacy: false })
    expect(trackerNotificationTarget(batchTarget, origin)).toEqual({ kind: 'batch', id: 'opaque_batch' })
    expect(trackerNotificationTarget('/reminder-confirm?dispatch=old', origin)).toEqual({ kind: 'dispatch', id: 'old', legacy: true })
    expect(trackerNotificationTarget('/reminder-confirm', origin)).toEqual({ kind: 'unavailable' })
    expect(trackerNotificationTarget('/trackers', origin)).toBeNull()
  })

  it('focuses an eligible visible tab before handing off the exact target, leaving other tabs alone', async () => {
    const auth = windowClient('/auth/login', 'visible', true)
    const hidden = windowClient('/trackers')
    const visible = windowClient('/tasks', 'visible')
    const clients = { matchAll: vi.fn().mockResolvedValue([auth, hidden, visible]), openWindow: vi.fn() }
    expect(await openNotificationTarget(clients, batchTarget, origin)).toBe('opened')
    expect(visible.focus).toHaveBeenCalledBefore(visible.postMessage)
    expect(visible.postMessage).toHaveBeenCalledWith({
      type: notificationTargetMessage, target: batchTarget, expiresAt: expect.any(Number),
    }, [expect.any(MessagePort)])
    expect(hidden.focus).not.toHaveBeenCalled()
    expect(auth.focus).not.toHaveBeenCalled()
    expect(visible.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it.each(['rejected', 'unfocused'] as const)('returns retry after a background handoff when focus is %s', async result => {
    const tab = windowClient('/trackers', 'visible')
    if (result === 'rejected') tab.focus.mockRejectedValue(new Error('focus denied'))
    else tab.focus.mockResolvedValue({ url: tab.url, visibilityState: 'visible', focused: false })
    const clients = { matchAll: vi.fn().mockResolvedValue([tab]), openWindow: vi.fn() }
    expect(await openNotificationTarget(clients, dispatchTarget, origin)).toBe('retry')
    expect(tab.focus).toHaveBeenCalledBefore(tab.postMessage)
    expect(tab.postMessage).toHaveBeenCalledWith({
      type: notificationTargetMessage, target: dispatchTarget, expiresAt: expect.any(Number),
    }, [expect.any(MessagePort)])
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it('reissues a generic retry after a background ACK and consumes it once the tab gains focus', async () => {
    const tab = windowClient('/trackers')
    tab.focus.mockRejectedValueOnce(new Error('focus denied'))
    const clients = { matchAll: vi.fn().mockResolvedValue([tab]), openWindow: vi.fn() }
    const original = { data: { url: batchTarget, copy: 'synthetic private copy' }, tag: 'opaque-tag', close: vi.fn() }
    const showNotification = vi.fn().mockResolvedValue(undefined)
    await handleNotificationClick(clients, { showNotification }, original, origin)
    expect(showNotification).toHaveBeenCalledExactlyOnceWith(privateTrackerNotificationTitle, {
      body: 'Chưa mở được lời nhắc. Bấm để thử lại.',
      icon: '/microsched.svg',
      tag: original.tag,
      data: { url: batchTarget },
    })
    expect(original.close).not.toHaveBeenCalled()

    const retry = { data: { url: batchTarget }, tag: original.tag, close: vi.fn() }
    await handleNotificationClick(clients, { showNotification }, retry, origin)
    expect(tab.postMessage.mock.calls.map(([message]) => message)).toEqual([
      expect.objectContaining({ type: notificationTargetMessage, target: batchTarget }),
      expect.objectContaining({ type: notificationTargetMessage, target: batchTarget }),
    ])
    expect(retry.close).toHaveBeenCalledOnce()
    expect(showNotification).toHaveBeenCalledOnce()
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it('keeps a new window click retryable when the browser opens it in the background', async () => {
    const clients = {
      matchAll: vi.fn().mockResolvedValue([]),
      openWindow: vi.fn().mockResolvedValue({ url: origin + batchTarget, focused: false }),
    }
    expect(await openNotificationTarget(clients, batchTarget, origin)).toBe('retry')
    expect(clients.openWindow).toHaveBeenCalledWith(batchTarget)
  })

  it('tries the next app tab if the first one cannot receive the signal', async () => {
    const visible = windowClient('/', 'visible')
    visible.postMessage.mockImplementation(() => { throw new Error('closed') })
    const hidden = windowClient('/trackers')
    const clients = { matchAll: vi.fn().mockResolvedValue([visible, hidden]), openWindow: vi.fn() }
    expect(await openNotificationTarget(clients, dispatchTarget, origin)).toBe('opened')
    expect(visible.postMessage).toHaveBeenCalledBefore(hidden.focus)
    expect(hidden.focus).toHaveBeenCalledBefore(hidden.postMessage)
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it('opens a validated target when there are no app tabs and closes the clicked notification', async () => {
    const foreign = { ...windowClient('/'), url: 'https://other.example/' }
    const clients = {
      matchAll: vi.fn().mockResolvedValue([foreign]),
      openWindow: vi.fn().mockResolvedValue({ url: origin + batchTarget, focused: true }),
    }
    const notification = { data: { url: batchTarget }, tag: '', close: vi.fn() }
    const showNotification = vi.fn()
    await handleNotificationClick(clients, { showNotification }, notification, origin)
    expect(clients.openWindow).toHaveBeenCalledWith(batchTarget)
    expect(clients.openWindow).toHaveBeenCalledBefore(notification.close)
    expect(foreign.focus).not.toHaveBeenCalled()
    expect(showNotification).not.toHaveBeenCalled()
  })

  it('leaves an unrecognized same-origin window alone and keeps the click available', async () => {
    const tab = windowClient('/unrecognized')
    const clients = { matchAll: vi.fn().mockResolvedValue([tab]), openWindow: vi.fn() }
    expect(await openNotificationTarget(clients, batchTarget, origin)).toBe('retry')
    expect(tab.focus).not.toHaveBeenCalled()
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it('reissues a generic notice when an existing tab times out, even if opening a window would fail', async () => {
    const tab = windowClient('/')
    tab.postMessage.mockImplementation((_data, [port]) => port.close())
    const clients = { matchAll: vi.fn().mockResolvedValue([tab]), openWindow: vi.fn().mockRejectedValue(new Error('denied')) }
    const notification = { data: { url: dispatchTarget, copy: 'synthetic private copy' }, tag: 'opaque-tag', close: vi.fn() }
    const showNotification = vi.fn().mockResolvedValue(undefined)
    await handleNotificationClick(clients, { showNotification }, notification, origin)
    expect(tab.focus).toHaveBeenCalledBefore(tab.postMessage)
    expect(showNotification).toHaveBeenCalledWith(privateTrackerNotificationTitle, expect.objectContaining({
      body: 'Chưa mở được lời nhắc. Bấm để thử lại.', tag: 'opaque-tag', data: { url: dispatchTarget },
    }))
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
    expect(notification.close).not.toHaveBeenCalled()
  })

  it('retains a click when a current app defers navigation at its draft boundary', async () => {
    const tab = windowClient('/')
    tab.postMessage.mockImplementation((_data, [port]) => { port.postMessage('deferred'); port.close() })
    const clients = { matchAll: vi.fn().mockResolvedValue([tab]), openWindow: vi.fn() }
    const url = '/subscription?highlight=synthetic'
    const notification = { data: { url }, tag: '', close: vi.fn() }
    const showNotification = vi.fn().mockResolvedValue(undefined)
    await handleNotificationClick(clients, { showNotification }, notification, origin)
    expect(showNotification).toHaveBeenCalledBefore(notification.close)
    expect(showNotification).toHaveBeenCalledWith(privateTrackerNotificationTitle, expect.objectContaining({ data: { url } }))
    expect(tab.navigate).not.toHaveBeenCalled()
    expect(clients.openWindow).not.toHaveBeenCalled()
  })

  it.each(['null', 'reject', 'unknown clients'] as const)('reissues for a %s open outcome', async kind => {
    const matchAll = vi.fn()
    const openWindow = vi.fn()
    if (kind === 'unknown clients') matchAll.mockRejectedValue(new Error('enumeration failed'))
    else matchAll.mockResolvedValue([])
    if (kind === 'null') openWindow.mockResolvedValue(null)
    if (kind === 'reject') openWindow.mockRejectedValue(new Error('activation unavailable'))
    const showNotification = vi.fn().mockResolvedValue(undefined)
    const notification = { data: { url: batchTarget }, tag: '', close: vi.fn() }
    await handleNotificationClick({ matchAll, openWindow }, { showNotification }, notification, origin)
    if (kind === 'unknown clients') expect(openWindow).not.toHaveBeenCalled()
    else expect(openWindow).toHaveBeenCalledWith(batchTarget)
    expect(showNotification).toHaveBeenCalledWith(privateTrackerNotificationTitle, expect.objectContaining({ data: { url: batchTarget } }))
    expect(showNotification).toHaveBeenCalledBefore(notification.close)
  })

  it('leaves the original notification alone if the OS also refuses redisplay', async () => {
    const clients = { matchAll: vi.fn().mockResolvedValue([]), openWindow: vi.fn().mockResolvedValue(null) }
    const showNotification = vi.fn().mockRejectedValue(new Error('display blocked'))
    const notification = { data: { url: batchTarget }, tag: '', close: vi.fn() }
    await handleNotificationClick(clients, { showNotification }, notification, origin)
    expect(showNotification).toHaveBeenCalledOnce()
    expect(notification.close).not.toHaveBeenCalled()
  })
})
