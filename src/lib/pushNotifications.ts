import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { PushNotifications } from '@capacitor/push-notifications';
import {
  deleteToken,
  getMessaging,
  getToken,
  isSupported as isWebMessagingSupported,
  onMessage,
  type Messaging,
} from 'firebase/messaging';
import { firebaseApp } from './firebase';
import { registerFcmPushToken, unregisterFcmPushToken } from './api';

export type FcmPushRegistrationStatus =
  | 'registered'
  | 'denied'
  | 'missing_vapid'
  | 'unsupported'
  | 'error';

export interface FcmPushEnableResult {
  status: FcmPushRegistrationStatus;
  platform: 'web' | 'android' | 'ios';
  token?: string;
  serverConfigured?: boolean;
  detail?: string;
}

interface CreatorStatusPlugin {
  show(): Promise<{ visible: boolean }>;
}

const CreatorStatus = registerPlugin<CreatorStatusPlugin>('CreatorStatus');

export async function showCreatorPersistentNotification(): Promise<boolean> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android') return false;
  try {
    const result = await CreatorStatus.show();
    return result.visible === true;
  } catch {
    return false;
  }
}

const LOCAL_TOKEN_STORAGE_KEY = 'telltv_fcm_device_token_v1';
const ANDROID_CHANNEL_ID = 'telltv_upload_ready';
const WEB_SW_PATH = '/firebase-messaging-sw.js';

let cachedWebMessaging: Messaging | null = null;
let webForegroundUnsubscribe: (() => void) | null = null;
let nativeTokenListener: PluginListenerHandle | null = null;
let nativeErrorListener: PluginListenerHandle | null = null;
let nativeForegroundListener: PluginListenerHandle | null = null;
let channelEnsured = false;

function readStoredToken(): string | null {
  if (typeof window === 'undefined') return null;
  try {
    const val = window.localStorage.getItem(LOCAL_TOKEN_STORAGE_KEY);
    return val && val.trim().length >= 20 ? val.trim() : null;
  } catch {
    return null;
  }
}

function saveStoredToken(token: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    if (token && token.trim().length >= 20) {
      window.localStorage.setItem(LOCAL_TOKEN_STORAGE_KEY, token.trim());
    } else {
      window.localStorage.removeItem(LOCAL_TOKEN_STORAGE_KEY);
    }
  } catch {
    // Ignore storage quota issues
  }
}

function getNativePlatform(): 'android' | 'ios' {
  return Capacitor.getPlatform() === 'ios' ? 'ios' : 'android';
}

function getConfiguredVapidKey(): string {
  const env = import.meta.env as Record<string, string | undefined>;
  return String(env.VITE_FIREBASE_VAPID_KEY || '').trim();
}

export function extractReservationIdFromNotificationData(
  data: Record<string, unknown> | undefined | null,
): string | null {
  if (!data || typeof data !== 'object') return null;
  if (typeof data.reservationId === 'string' && data.reservationId.trim()) {
    return data.reservationId.trim();
  }
  if (typeof data.url === 'string' && data.url.trim()) {
    try {
      const parsed = new URL(data.url, window.location.origin);
      const uploadParam = parsed.searchParams.get('upload');
      if (uploadParam && uploadParam.trim()) return uploadParam.trim();
    } catch {
      // Ignore malformed URL
    }
  }
  return null;
}

async function ensureAndroidNotificationChannel(): Promise<void> {
  if (!Capacitor.isNativePlatform() || Capacitor.getPlatform() !== 'android' || channelEnsured) {
    return;
  }
  try {
    await PushNotifications.createChannel({
      id: ANDROID_CHANNEL_ID,
      name: 'Turnos habilitados',
      description: 'Avisos cuando tu turno ya está listo para subir tu video a Tell TV.',
      importance: 5,
      visibility: 1,
      vibration: true,
    });
    channelEnsured = true;
  } catch {
    // Non-fatal: Android falls back to default channel if createChannel fails
  }
}

async function getOrInitWebMessaging(): Promise<Messaging | null> {
  if (typeof window === 'undefined') return null;
  try {
    const supported = await isWebMessagingSupported();
    if (!supported) return null;
    if (!cachedWebMessaging) {
      cachedWebMessaging = getMessaging(firebaseApp);
    }
    return cachedWebMessaging;
  } catch {
    return null;
  }
}

async function ensureWebMessagingServiceWorker(): Promise<ServiceWorkerRegistration | null> {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return null;
  try {
    const existing = await navigator.serviceWorker.getRegistration(WEB_SW_PATH);
    if (existing) return existing;
    return await navigator.serviceWorker.register(WEB_SW_PATH, { scope: '/' });
  } catch {
    return null;
  }
}

function attachWebForegroundHandler(messaging: Messaging): void {
  if (webForegroundUnsubscribe) return;
  webForegroundUnsubscribe = onMessage(messaging, (payload) => {
    const reservationId = extractReservationIdFromNotificationData(
      payload.data as Record<string, unknown> | undefined,
    );
    window.dispatchEvent(
      new CustomEvent('telltv:push-received', {
        detail: {
          reservationId,
          title: payload.notification?.title || payload.data?.title || 'Tell TV',
          body: payload.notification?.body || payload.data?.body || '',
        },
      }),
    );
  });
}

async function registerNativePush(requestPermission: boolean): Promise<FcmPushEnableResult> {
  const platform = getNativePlatform();
  try {
    await ensureAndroidNotificationChannel();
    let perm = await PushNotifications.checkPermissions();
    if (perm.receive === 'prompt' || perm.receive === 'prompt-with-rationale') {
      if (!requestPermission) {
        return { status: 'denied', platform, detail: 'permission_prompt' };
      }
      perm = await PushNotifications.requestPermissions();
    }
    if (perm.receive !== 'granted') {
      return { status: 'denied', platform, detail: perm.receive };
    }

    if (!nativeTokenListener) {
      nativeTokenListener = await PushNotifications.addListener('registration', async (tokenObj) => {
        const nextToken = tokenObj?.value?.trim();
        if (!nextToken || nextToken.length < 20) return;
        const prevToken = readStoredToken();
        try {
          if (prevToken && prevToken !== nextToken) {
            await unregisterFcmPushToken({ token: prevToken }).catch(() => {});
          }
          await registerFcmPushToken({ token: nextToken, platform });
          saveStoredToken(nextToken);
        } catch {
          // Will retry on next app open / bell refresh
        }
      });
    }
    if (!nativeErrorListener) {
      nativeErrorListener = await PushNotifications.addListener('registrationError', () => {
        // Handled via promise timeout fallback when actively enabling
      });
    }
    if (!nativeForegroundListener) {
      nativeForegroundListener = await PushNotifications.addListener(
        'pushNotificationReceived',
        (notification) => {
          const reservationId = extractReservationIdFromNotificationData(
            notification.data as Record<string, unknown> | undefined,
          );
          window.dispatchEvent(
            new CustomEvent('telltv:push-received', {
              detail: {
                reservationId,
                title: notification.title || 'Tell TV',
                body: notification.body || '',
              },
            }),
          );
        },
      );
    }

    const tokenPromise = new Promise<string>((resolve, reject) => {
      let settled = false;
      let tmpReg: PluginListenerHandle | null = null;
      let tmpErr: PluginListenerHandle | null = null;
      const timer = window.setTimeout(() => {
        if (settled) return;
        settled = true;
        void tmpReg?.remove();
        void tmpErr?.remove();
        reject(new Error('native_fcm_registration_timeout'));
      }, 10_000);

      void PushNotifications.addListener('registration', (t) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        void tmpReg?.remove();
        void tmpErr?.remove();
        resolve(t.value);
      }).then((h) => {
        tmpReg = h;
      });

      void PushNotifications.addListener('registrationError', (err) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        void tmpReg?.remove();
        void tmpErr?.remove();
        reject(new Error(typeof err?.error === 'string' ? err.error : 'registration_error'));
      }).then((h) => {
        tmpErr = h;
      });
    });

    await PushNotifications.register();
    const token = (await tokenPromise).trim();
    const prevToken = readStoredToken();
    if (prevToken && prevToken !== token) {
      await unregisterFcmPushToken({ token: prevToken }).catch(() => {});
    }
    const serverRes = await registerFcmPushToken({ token, platform });
    saveStoredToken(token);
    return {
      status: 'registered',
      platform,
      token,
      serverConfigured: serverRes.serverConfigured,
    };
  } catch (err) {
    return {
      status: 'error',
      platform,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function registerWebPush(requestPermission: boolean): Promise<FcmPushEnableResult> {
  if (typeof window === 'undefined' || !('Notification' in window) || !('serviceWorker' in navigator)) {
    return { status: 'unsupported', platform: 'web' };
  }

  let permission = Notification.permission;
  if (permission === 'default' && requestPermission) {
    permission = await Notification.requestPermission();
  }
  if (permission !== 'granted') {
    return { status: 'denied', platform: 'web', detail: permission };
  }

  const vapidKey = getConfiguredVapidKey();
  if (!vapidKey) {
    return { status: 'missing_vapid', platform: 'web' };
  }

  const messaging = await getOrInitWebMessaging();
  if (!messaging) {
    return { status: 'unsupported', platform: 'web' };
  }

  try {
    const swReg = await ensureWebMessagingServiceWorker();
    if (!swReg) {
      return { status: 'error', platform: 'web', detail: 'sw_register_failed' };
    }

    const token = (
      await getToken(messaging, {
        vapidKey,
        serviceWorkerRegistration: swReg,
      })
    )?.trim();
    if (!token) {
      return { status: 'error', platform: 'web', detail: 'empty_fcm_token' };
    }

    const prevToken = readStoredToken();
    if (prevToken && prevToken !== token) {
      await unregisterFcmPushToken({ token: prevToken }).catch(() => {});
    }
    const serverRes = await registerFcmPushToken({ token, platform: 'web' });
    saveStoredToken(token);
    attachWebForegroundHandler(messaging);

    return {
      status: 'registered',
      platform: 'web',
      token,
      serverConfigured: serverRes.serverConfigured,
    };
  } catch (err) {
    return {
      status: 'error',
      platform: 'web',
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export async function enableAndRegisterFcmPush(): Promise<FcmPushEnableResult> {
  if (Capacitor.isNativePlatform()) {
    return registerNativePush(true);
  }
  return registerWebPush(true);
}

export async function refreshFcmTokenIfEnabled(): Promise<FcmPushEnableResult | null> {
  if (Capacitor.isNativePlatform()) {
    return registerNativePush(false);
  }
  if (typeof window === 'undefined' || !('Notification' in window) || Notification.permission !== 'granted') {
    return null;
  }
  return registerWebPush(false);
}

export async function unregisterFcmPush(): Promise<void> {
  const storedToken = readStoredToken();
  saveStoredToken(null);

  if (storedToken) {
    await unregisterFcmPushToken({ token: storedToken }).catch(() => {});
  } else {
    await unregisterFcmPushToken({ all: true }).catch(() => {});
  }

  if (Capacitor.isNativePlatform()) {
    try {
      await PushNotifications.unregister();
    } catch {
      // Ignore unregister errors on older devices
    }
    return;
  }

  if (cachedWebMessaging) {
    try {
      await deleteToken(cachedWebMessaging);
    } catch {
      // Ignore deleteToken errors
    }
  }
}

export function attachPushDeepLinkListeners(
  onOpenTurnosUpload: (reservationId: string | null, notificationType?: string) => void,
): () => void {
  const cleanups: Array<() => void> = [];

  if (typeof window !== 'undefined' && 'serviceWorker' in navigator) {
    const onSwMessage = (event: MessageEvent) => {
      if (event.data?.type !== 'TELLTV_NOTIFICATION_CLICKED') return;
      const reservationId = extractReservationIdFromNotificationData(
        event.data as Record<string, unknown>,
      );
      onOpenTurnosUpload(reservationId, typeof event.data?.notificationType === 'string' ? event.data.notificationType : undefined);
    };
    navigator.serviceWorker.addEventListener('message', onSwMessage);
    cleanups.push(() => navigator.serviceWorker.removeEventListener('message', onSwMessage));
  }

  if (Capacitor.isNativePlatform()) {
    let active = true;
    let handle: PluginListenerHandle | null = null;
    void PushNotifications.addListener('pushNotificationActionPerformed', (action) => {
      if (!active) return;
      const reservationId = extractReservationIdFromNotificationData(
        action.notification?.data as Record<string, unknown> | undefined,
      );
      onOpenTurnosUpload(reservationId, typeof action.notification?.data?.type === 'string' ? action.notification.data.type : undefined);
    })
      .then((h) => {
        if (active) {
          handle = h;
        } else {
          void h.remove();
        }
      })
      .catch(() => {});

    cleanups.push(() => {
      active = false;
      void handle?.remove();
    });
  }

  return () => {
    for (const cleanup of cleanups) {
      cleanup();
    }
  };
}
