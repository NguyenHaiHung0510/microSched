import type { Page } from '@playwright/test'
import { notificationTargetMessage } from '../../src/notification-target'

export function signalNotification(page: Page, target: string, lifetimeMs = 350) {
  return page.evaluate(({ target, type, lifetimeMs }) => new Promise<string>(resolve => {
    const channel = new MessageChannel()
    const timeout = window.setTimeout(() => {
      channel.port1.close()
      resolve('unclaimed')
    }, 500)
    channel.port1.onmessage = event => {
      window.clearTimeout(timeout)
      channel.port1.close()
      resolve(event.data)
    }
    navigator.serviceWorker.dispatchEvent(new MessageEvent('message', {
      origin: window.location.origin,
      data: { type, target, expiresAt: Date.now() + lifetimeMs },
      ports: [channel.port2],
    }))
  }), { target, type: notificationTargetMessage, lifetimeMs })
}
