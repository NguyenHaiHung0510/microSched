/// <reference lib="webworker" />

import { createHandlerBoundToURL, precacheAndRoute } from 'workbox-precaching'
import { NavigationRoute, registerRoute } from 'workbox-routing'

import { type PushNotificationPayload, showPushNotification, handleNotificationClick } from './sw-notification'

declare const self: ServiceWorkerGlobalScope

precacheAndRoute(self.__WB_MANIFEST)

registerRoute(
  new NavigationRoute(createHandlerBoundToURL('index.html'), {
    denylist: [/^\/auth\//, /^\/api\//],
  })
)

self.addEventListener('push', (event: PushEvent) => {
  let data: PushNotificationPayload = {}
  if (event.data) {
    try {
      data = (event.data.json() ?? {}) as PushNotificationPayload
    } catch {
      data = {}
    }
  }

  event.waitUntil(showPushNotification(self.registration, data, self.location.origin))
})

self.addEventListener('notificationclick', (event: NotificationEvent) => {
  event.waitUntil(handleNotificationClick(self.clients, self.registration, event.notification, self.location.origin))
})

// The client requests activation only at a draft-safe, idle boundary.
self.addEventListener('message', event => {
  if (event.data?.type === 'SKIP_WAITING') void self.skipWaiting()
})
self.addEventListener('activate', event => { event.waitUntil(self.clients.claim()) })
