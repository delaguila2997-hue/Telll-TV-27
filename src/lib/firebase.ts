import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  initializeAppCheck,
  ReCaptchaV3Provider,
  getToken as getAppCheckToken,
  type AppCheck,
} from 'firebase/app-check';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';
import { getStorage } from 'firebase/storage';
import firebaseConfig from '../../firebase-applet-config.json';

const app = getApps().length ? getApp() : initializeApp(firebaseConfig);

const configuredDbId = (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId;

function initFirestoreOnce(): Firestore {
  const settings = { experimentalAutoDetectLongPolling: true };
  try {
    return configuredDbId && configuredDbId !== '(default)'
      ? initializeFirestore(app, settings, configuredDbId)
      : initializeFirestore(app, settings);
  } catch {
    return configuredDbId && configuredDbId !== '(default)'
      ? getFirestore(app, configuredDbId)
      : getFirestore(app);
  }
}

function initAppCheckOnce(): AppCheck | null {
  if (typeof window === 'undefined') return null;
  const env = import.meta.env as Record<string, string | undefined>;
  const siteKey = String(
    env.VITE_FIREBASE_APP_CHECK_SITE_KEY || env.VITE_RECAPTCHA_SITE_KEY || '',
  ).trim();
  if (!siteKey || siteKey === 'MY_RECAPTCHA_SITE_KEY') {
    return null;
  }

  try {
    const debugToken = String(env.VITE_FIREBASE_APP_CHECK_DEBUG_TOKEN || '').trim();
    if (debugToken) {
      (self as unknown as Record<string, unknown>).FIREBASE_APPCHECK_DEBUG_TOKEN =
        debugToken === 'true' ? true : debugToken;
    }
    return initializeAppCheck(app, {
      provider: new ReCaptchaV3Provider(siteKey),
      isTokenAutoRefreshEnabled: true,
    });
  } catch {
    return null;
  }
}

export const firebaseApp = app;
export const db = initFirestoreOnce();
export const auth = getAuth(app);
export const storage = getStorage(app);
export const appCheck = initAppCheckOnce();
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function getAppCheckTokenHeader(): Promise<string | null> {
  if (!appCheck) return null;
  try {
    const res = await getAppCheckToken(appCheck, false);
    return res?.token || null;
  } catch {
    return null;
  }
}

export interface FirebaseConnectionResult {
  ok: boolean;
  projectId: string;
  storageBucket: string;
  appCheckConfigured: boolean;
  appCheckTokenReady: boolean;
  reason?: string;
}

export async function testConnection(): Promise<FirebaseConnectionResult> {
  const baseInfo = {
    projectId: firebaseConfig.projectId,
    storageBucket: firebaseConfig.storageBucket || '',
    appCheckConfigured: Boolean(appCheck),
    appCheckTokenReady: false,
  };

  try {
    await auth.authStateReady();
    if (appCheck) {
      const token = await getAppCheckTokenHeader();
      baseInfo.appCheckTokenReady = Boolean(token);
    }
    await getDocFromServer(doc(db, 'test', 'connection'));
    return { ...baseInfo, ok: true };
  } catch (error) {
    const code = (error as { code?: string })?.code || '';
    const msg = error instanceof Error ? error.message : String(error);
    if (msg.includes('the client is offline') || msg.includes('Failed to fetch')) {
      console.error('Firebase Firestore connection check: client offline or network blocked.', msg);
      return { ...baseInfo, ok: false, reason: 'offline_or_network' };
    }
    if (code === 'permission-denied' || msg.includes('Missing or insufficient permissions')) {
      return { ...baseInfo, ok: true, reason: 'reachable_rules_protected' };
    }
    return { ...baseInfo, ok: false, reason: code || msg };
  }
}

// Note: testConnection() is kept exported for explicit diagnostics and is not invoked eagerly on import.
