/* Minder PWA Service Worker — iOS Web Push & Cold-Launch Deep Linking */

self.addEventListener('install', (event) => {
  event.waitUntil(self.skipWaiting());
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  if (event.data) {
    try {
      payload = event.data.json();
    } catch {
      try {
        payload = { body: event.data.text() };
      } catch {
        payload = {};
      }
    }
  }

  const taskId = typeof payload.task_id === 'string' && payload.task_id ? payload.task_id : 'nudge';
  const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'Minder';
  const body =
    typeof payload.body === 'string' && payload.body.trim()
      ? payload.body.trim()
      : 'You have a reminder waiting.';
  const badgeCount =
    typeof payload.badge_count === 'number' && Number.isFinite(payload.badge_count)
      ? Math.max(0, Math.floor(payload.badge_count))
      : 1;
  const url =
    typeof payload.url === 'string' && payload.url.trim()
      ? payload.url.trim()
      : `/?nudge=${encodeURIComponent(taskId)}`;

  // iOS Safari revokes Web Push permission if a push event completes without
  // displaying a visible notification, so showNotification MUST always run.
  const notifyPromise = self.registration.showNotification(title, {
    body,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    tag: `minder-${taskId}`,
    renotify: true,
    data: {
      taskId,
      url,
    },
  });

  const badgePromise = (async () => {
    try {
      if (self.navigator && typeof self.navigator.setAppBadge === 'function') {
        if (badgeCount > 0) {
          await self.navigator.setAppBadge(badgeCount);
        } else if (typeof self.navigator.clearAppBadge === 'function') {
          await self.navigator.clearAppBadge();
        }
      }
    } catch {
      // App Badging API is optional and may fail silently on unsupported platforms.
    }
  })();

  const foregroundNotifyPromise = (async () => {
    try {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });
      const origin = self.location.origin;
      for (const client of windowClients) {
        if (
          client.url &&
          client.url.startsWith(origin) &&
          client.visibilityState === 'visible'
        ) {
          client.postMessage({
            type: 'PUSH_RECEIVED',
            taskId,
            title,
            body,
          });
        }
      }
    } catch {
      // Optional foreground banner relay; OS notification still fires.
    }
  })();

  event.waitUntil(Promise.all([notifyPromise, badgePromise, foregroundNotifyPromise]));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();

  const data = event.notification && event.notification.data ? event.notification.data : {};
  const taskId = typeof data.taskId === 'string' ? data.taskId : '';
  const targetUrl = typeof data.url === 'string' && data.url ? data.url : '/';

  event.waitUntil(
    (async () => {
      const windowClients = await self.clients.matchAll({
        type: 'window',
        includeUncontrolled: true,
      });

      const origin = self.location.origin;
      for (const client of windowClients) {
        if (client.url && client.url.startsWith(origin)) {
          try {
            if ('focus' in client) {
              await client.focus();
            }
          } catch {
            // Focus can fail in some mobile browsers; still postMessage.
          }
          if (taskId) {
            client.postMessage({ type: 'OPEN_NUDGE', taskId });
          }
          return;
        }
      }

      if (self.clients.openWindow) {
        await self.clients.openWindow(targetUrl);
      }
    })(),
  );
});
