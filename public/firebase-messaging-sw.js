/* Tell TV Firebase Cloud Messaging (Web Push) Background Service Worker */

function sanitizeSameOriginPath(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return '/?tab=turnos';
  }
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    return trimmed;
  }
  try {
    const parsed = new URL(trimmed, self.location.origin);
    if (parsed.origin === self.location.origin) {
      return `${parsed.pathname}${parsed.search}${parsed.hash}` || '/?tab=turnos';
    }
  } catch {
    // Fallback below
  }
  return '/?tab=turnos';
}

self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('push', (event) => {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    const text = event.data ? event.data.text() : '';
    payload = { notification: { body: text } };
  }

  const notif = (payload && typeof payload.notification === 'object' && payload.notification) || {};
  const data = (payload && typeof payload.data === 'object' && payload.data) || {};
  const fcmOptions =
    (payload && typeof payload.fcmOptions === 'object' && payload.fcmOptions) || {};

  const reservationId = typeof data.reservationId === 'string' ? data.reservationId.trim() : '';
  const title =
    (typeof notif.title === 'string' && notif.title.trim()) ||
    (typeof data.title === 'string' && data.title.trim()) ||
    'Tell TV';
  const body =
    (typeof notif.body === 'string' && notif.body.trim()) ||
    (typeof data.body === 'string' && data.body.trim()) ||
    'Tu turno ya está habilitado para subir tu video.';
  const tag =
    (typeof data.tag === 'string' && data.tag.trim()) ||
    (reservationId ? `telltv_turn_${reservationId}` : 'telltv-upload-ready');
  const rawTargetUrl =
    (typeof data.url === 'string' && data.url.trim()) ||
    (typeof fcmOptions.link === 'string' && fcmOptions.link.trim()) ||
    (reservationId ? `/?tab=turnos&upload=${encodeURIComponent(reservationId)}` : '/?tab=turnos');
  const targetUrl = sanitizeSameOriginPath(rawTargetUrl);
  const icon =
    (typeof notif.icon === 'string' && notif.icon.trim()) ||
    '/assets/telltv-logo-transparent.png';

  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon,
      badge: '/assets/telltv-logo-transparent.png',
      tag,
      renotify: false,
      requireInteraction: true,
      data: {
        url: targetUrl,
        reservationId,
        type: typeof data.type === 'string' ? data.type : 'upload_authorized',
      },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const reservationId = typeof data.reservationId === 'string' ? data.reservationId.trim() : '';
  const targetUrl = sanitizeSameOriginPath(
    typeof data.url === 'string' && data.url.trim()
      ? data.url
      : reservationId
        ? `/?tab=turnos&upload=${encodeURIComponent(reservationId)}`
        : '/?tab=turnos',
  );

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ('focus' in client) {
          client.postMessage({
            type: 'TELLTV_NOTIFICATION_CLICKED',
            reservationId,
            notificationType: typeof data.type === 'string' ? data.type : 'upload_authorized',
            url: targetUrl,
          });
          if ('navigate' in client) {
            return client
              .navigate(targetUrl)
              .catch(() => client)
              .then((c) => (c && 'focus' in c ? c.focus() : client.focus()));
          }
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
