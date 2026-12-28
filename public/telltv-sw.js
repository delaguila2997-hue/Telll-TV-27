/* Tell TV Upload Queue Notification Service Worker */

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('message', (event) => {
  const payload = event.data;
  if (!payload || payload.type !== 'TELLTV_SHOW_NOTIFICATION') return;

  const title = typeof payload.title === 'string' && payload.title.trim()
    ? payload.title.trim()
    : 'Tell TV';
  const body = typeof payload.body === 'string' && payload.body.trim()
    ? payload.body.trim()
    : 'Tu turno ya está habilitado para subir tu video.';
  const tag = typeof payload.tag === 'string' && payload.tag.trim()
    ? payload.tag.trim()
    : 'telltv-upload-ready';
  const url = typeof payload.url === 'string' && payload.url.trim()
    ? payload.url.trim()
    : '/';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: false,
      data: { url, reservationId: payload.reservationId || '' },
    }),
  );
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    const text = event.data ? event.data.text() : '';
    payload = { body: text };
  }

  const title = payload.title || '¡Ya puedes subir tu video a Tell TV!';
  const body =
    payload.body ||
    'Tu turno ya está habilitado. Ingresa a Tell TV y completa la subida de tu video.';
  const tag = payload.tag || 'telltv-upload-ready';
  const url = payload.url || '/';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      tag,
      renotify: false,
      data: { url, reservationId: payload.reservationId || '' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client) {
          client.postMessage({
            type: 'TELLTV_NOTIFICATION_CLICKED',
            reservationId:
              (event.notification.data && event.notification.data.reservationId) || '',
          });
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    }),
  );
});
