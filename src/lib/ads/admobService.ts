import { useEffect } from 'react';
import {
  AdMob,
  AdmobConsentStatus,
  BannerAdPluginEvents,
  BannerAdPosition,
  BannerAdSize,
  MaxAdContentRating,
  type AdmobConsentInfo,
} from '@capacitor-community/admob';
import type { PluginListenerHandle } from '@capacitor/core';
import { isNativeAndroid } from '../android/capacitorBridge';

const AUTHORIZED_CREATOR_EMAIL = 'delaguila2997@gmail.com';
const GOOGLE_TEST_APP_ID_PREFIX = 'ca-app-pub-3940256099942544';
/** Official Google Android adaptive banner test unit ID (development/test mode ONLY). */
const GOOGLE_TEST_BANNER_UNIT_ID = 'ca-app-pub-3940256099942544/9214589741';
const BANNER_BOTTOM_MARGIN_PX = 68;
const AD_UNIT_PATTERN = /^ca-app-pub-\d{16}\/\d{10}$/;

export type AdMobRuntimeMode = 'disabled' | 'test' | 'production';

export interface AdEligibilityContext {
  authReady: boolean;
  firebaseEmail: string | null | undefined;
  isAdmin: boolean;
  routePath: string;
  flow: 'welcome' | 'auth' | 'app';
  activeTab: 'live' | 'turnos' | 'profile';
  pendingAccountDeletion: boolean;
  needsEmailVerification: boolean;
  needsProfileCompletion: boolean;
  needsTermsAcceptance: boolean;
}

export interface AdMobPublicState {
  mode: AdMobRuntimeMode;
  eligible: boolean;
  bannerVisible: boolean;
  bannerHeightPx: number;
  privacyOptionsRequired: boolean;
  lastError: string | null;
}

function readEnvVar(name: string): string {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, unknown> })?.env;
    if (metaEnv && typeof metaEnv[name] === 'string') {
      return String(metaEnv[name]).trim();
    }
  } catch {
    // Ignore outside Vite runtime
  }
  return '';
}

function resolveRuntimeConfig(): {
  mode: AdMobRuntimeMode;
  bannerUnitId: string | null;
  testingDevices: string[];
} {
  const rawMode = readEnvVar('VITE_ADMOB_MODE').toLowerCase();
  const rawUnitId = readEnvVar('VITE_ADMOB_BANNER_UNIT_ID');
  const testingDevices = readEnvVar('VITE_ADMOB_TESTING_DEVICES')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  if (rawMode === 'disabled') {
    return { mode: 'disabled', bannerUnitId: null, testingDevices };
  }

  if (rawMode === 'production') {
    // Fail-closed: never fall back to Google test IDs when production mode is requested.
    if (!rawUnitId || !AD_UNIT_PATTERN.test(rawUnitId)) {
      return { mode: 'disabled', bannerUnitId: null, testingDevices };
    }
    if (rawUnitId.startsWith(GOOGLE_TEST_APP_ID_PREFIX)) {
      return { mode: 'disabled', bannerUnitId: null, testingDevices };
    }
    return { mode: 'production', bannerUnitId: rawUnitId, testingDevices };
  }

  // Default safe development mode: official Google test banner ad unit only.
  return {
    mode: 'test',
    bannerUnitId: GOOGLE_TEST_BANNER_UNIT_ID,
    testingDevices,
  };
}

export function isAuthorizedOwnerEmail(email: string | null | undefined): boolean {
  return Boolean(email && email.trim().toLowerCase() === AUTHORIZED_CREATOR_EMAIL);
}

/**
 * Pure fail-closed eligibility guard.
 * Guarantees AdMob is NEVER initialized, requested, or displayed for:
 * - Non-Android platforms (web browsers)
 * - Unhydrated auth sessions (!authReady)
 * - Master account (Del Águila 2997) by role OR authorized email
 * - Private admin route (/creator)
 * - Welcome, auth, verification, completion, terms, or account-deletion screens
 */
export function evaluateAdEligibility(ctx: AdEligibilityContext): boolean {
  if (!isNativeAndroid()) return false;
  if (!ctx.authReady) return false;
  if (ctx.routePath.startsWith('/creator')) return false;
  if (ctx.isAdmin) return false;
  if (isAuthorizedOwnerEmail(ctx.firebaseEmail)) return false;
  if (ctx.flow !== 'app') return false;
  if (
    ctx.pendingAccountDeletion ||
    ctx.needsEmailVerification ||
    ctx.needsProfileCompletion ||
    ctx.needsTermsAcceptance
  ) {
    return false;
  }
  return ctx.activeTab === 'live' || ctx.activeTab === 'turnos' || ctx.activeTab === 'profile';
}

type StateListener = (state: AdMobPublicState) => void;

const runtimeConfig = resolveRuntimeConfig();
const listeners = new Set<StateListener>();
const activeSuppressors = new Set<string>();
let nativeListeners: PluginListenerHandle[] = [];

let state: AdMobPublicState = {
  mode: runtimeConfig.mode,
  eligible: false,
  bannerVisible: false,
  bannerHeightPx: 0,
  privacyOptionsRequired: false,
  lastError: null,
};

let currentEpoch = 0;
let sdkInitialized = false;
let consentChecked = false;
let consentInfo: AdmobConsentInfo | null = null;
let bannerCreated = false;
let bannerHidden = false;
let lastEligibility = false;
let operationQueue: Promise<void> = Promise.resolve();

function emitState(patch: Partial<AdMobPublicState>): void {
  state = { ...state, ...patch };
  for (const listener of listeners) {
    listener(state);
  }
}

function enqueue(task: () => Promise<void>): Promise<void> {
  const next = operationQueue.then(task, task).catch(() => {});
  operationQueue = next;
  return next;
}

async function attachBannerListeners(): Promise<void> {
  if (nativeListeners.length > 0 || !isNativeAndroid()) return;
  try {
    const handles = await Promise.all([
      AdMob.addListener(BannerAdPluginEvents.SizeChanged, (size) => {
        if (!lastEligibility || activeSuppressors.size > 0) return;
        const height = Math.max(0, Math.round(size?.height ?? 0));
        emitState({ bannerHeightPx: height, bannerVisible: height > 0 });
      }),
      AdMob.addListener(BannerAdPluginEvents.Loaded, () => {
        if (!lastEligibility || activeSuppressors.size > 0) {
          void enqueue(async () => {
            if (!lastEligibility) {
              await removeBannerInternal();
            } else if (activeSuppressors.size > 0) {
              await hideBannerInternal();
            }
          });
          return;
        }
        emitState({
          bannerVisible: true,
          bannerHeightPx: state.bannerHeightPx > 0 ? state.bannerHeightPx : 60,
          lastError: null,
        });
      }),
      AdMob.addListener(BannerAdPluginEvents.FailedToLoad, (err) => {
        emitState({
          bannerVisible: false,
          bannerHeightPx: 0,
          lastError: err?.message || 'Banner failed to load',
        });
      }),
    ]);
    nativeListeners = handles;
  } catch (err) {
    emitState({
      lastError: err instanceof Error ? err.message : 'Unable to attach AdMob listeners',
    });
  }
}

async function detachBannerListeners(): Promise<void> {
  const toRemove = nativeListeners;
  nativeListeners = [];
  for (const handle of toRemove) {
    try {
      await handle.remove();
    } catch {
      // Ignore cleanup errors
    }
  }
}

async function removeBannerInternal(): Promise<void> {
  if (bannerCreated) {
    try {
      await AdMob.removeBanner();
    } catch {
      // Ignore if native banner was already removed
    }
    bannerCreated = false;
    bannerHidden = false;
  }
  if (state.bannerVisible || state.bannerHeightPx !== 0) {
    emitState({ bannerVisible: false, bannerHeightPx: 0 });
  }
}

async function hideBannerInternal(): Promise<void> {
  if (bannerCreated && !bannerHidden) {
    try {
      await AdMob.hideBanner();
      bannerHidden = true;
    } catch {
      await removeBannerInternal();
      return;
    }
  }
  if (state.bannerVisible || state.bannerHeightPx !== 0) {
    emitState({ bannerVisible: false, bannerHeightPx: 0 });
  }
}

async function ensureConsentAndSdk(epoch: number): Promise<boolean> {
  if (!isNativeAndroid() || runtimeConfig.mode === 'disabled' || !runtimeConfig.bannerUnitId) {
    return false;
  }
  if (epoch !== currentEpoch || !lastEligibility) return false;

  if (!consentChecked) {
    try {
      let info = await AdMob.requestConsentInfo({
        // Mixed-audience safeguard: never assume all users are over the age of consent.
        tagForUnderAgeOfConsent: true,
        ...(runtimeConfig.mode === 'test' && runtimeConfig.testingDevices.length > 0
          ? { testDeviceIdentifiers: runtimeConfig.testingDevices }
          : {}),
      });

      if (epoch !== currentEpoch || !lastEligibility) return false;

      if (info.isConsentFormAvailable && info.status === AdmobConsentStatus.REQUIRED) {
        info = await AdMob.showConsentForm();
      }

      if (epoch !== currentEpoch || !lastEligibility) return false;

      consentInfo = info;
      consentChecked = true;
      emitState({
        privacyOptionsRequired: info.privacyOptionsRequirementStatus === 'REQUIRED',
      });
    } catch (err) {
      consentChecked = true;
      emitState({
        lastError: err instanceof Error ? err.message : 'Consent info check failed',
      });
      // Fail-closed on UMP failure: do not initialize or request ads without verified consent state.
      return false;
    }
  }

  if (!consentInfo?.canRequestAds) {
    return false;
  }

  if (!sdkInitialized) {
    try {
      await AdMob.initialize({
        initializeForTesting: runtimeConfig.mode === 'test',
        testingDevices:
          runtimeConfig.testingDevices.length > 0 ? runtimeConfig.testingDevices : undefined,
        // Conservative mixed-audience configuration (never claim adults-only without basis).
        maxAdContentRating: MaxAdContentRating.General,
        tagForChildDirectedTreatment: false,
        tagForUnderAgeOfConsent: true,
      });
      sdkInitialized = true;
      await attachBannerListeners();
    } catch (err) {
      emitState({
        lastError: err instanceof Error ? err.message : 'AdMob SDK initialization failed',
      });
      return false;
    }
  }

  return epoch === currentEpoch && lastEligibility;
}

async function showOrResumeBannerInternal(epoch: number): Promise<void> {
  if (epoch !== currentEpoch || !lastEligibility || activeSuppressors.size > 0) {
    return;
  }
  const ready = await ensureConsentAndSdk(epoch);
  if (!ready || !runtimeConfig.bannerUnitId || epoch !== currentEpoch || !lastEligibility) {
    return;
  }
  if (activeSuppressors.size > 0) {
    return;
  }

  if (bannerCreated) {
    if (bannerHidden) {
      try {
        await AdMob.resumeBanner();
        bannerHidden = false;
        emitState({
          bannerVisible: true,
          bannerHeightPx: state.bannerHeightPx > 0 ? state.bannerHeightPx : 60,
          lastError: null,
        });
      } catch {
        bannerCreated = false;
        bannerHidden = false;
      }
    }
    if (bannerCreated) return;
  }

  // Non-personalized ads (NPA) unless consent was explicitly obtained.
  const requestNonPersonalized = consentInfo?.status !== AdmobConsentStatus.OBTAINED;

  try {
    await AdMob.showBanner({
      adId: runtimeConfig.bannerUnitId,
      adSize: BannerAdSize.ADAPTIVE_BANNER,
      position: BannerAdPosition.BOTTOM_CENTER,
      margin: BANNER_BOTTOM_MARGIN_PX,
      isTesting: runtimeConfig.mode === 'test',
      npa: requestNonPersonalized,
    });
    if (epoch !== currentEpoch || !lastEligibility) {
      await AdMob.removeBanner().catch(() => {});
      bannerCreated = false;
      bannerHidden = false;
      emitState({ bannerVisible: false, bannerHeightPx: 0 });
      return;
    }
    bannerCreated = true;
    bannerHidden = false;
    if (activeSuppressors.size > 0) {
      await hideBannerInternal();
    }
  } catch (err) {
    bannerCreated = false;
    bannerHidden = false;
    emitState({
      bannerVisible: false,
      bannerHeightPx: 0,
      lastError: err instanceof Error ? err.message : 'Unable to show banner',
    });
  }
}

export function getAdMobState(): AdMobPublicState {
  return state;
}

export function subscribeAdMobState(listener: StateListener): () => void {
  listeners.add(listener);
  listener(state);
  return () => {
    listeners.delete(listener);
  };
}

/**
 * Synchronizes native AdMob state with the current React auth/navigation state.
 * Immediately destroys any active banner when eligibility turns false (e.g. master account sign-in or /creator).
 */
export function syncAdMobSession(ctx: AdEligibilityContext): void {
  const nextEligible =
    runtimeConfig.mode !== 'disabled' &&
    Boolean(runtimeConfig.bannerUnitId) &&
    evaluateAdEligibility(ctx);

  const epoch = ++currentEpoch;
  lastEligibility = nextEligible;
  emitState({ eligible: nextEligible });

  if (!nextEligible) {
    void enqueue(async () => {
      await removeBannerInternal();
      await detachBannerListeners();
    });
    return;
  }

  if (activeSuppressors.size > 0) {
    void enqueue(async () => {
      await hideBannerInternal();
    });
    return;
  }

  void enqueue(async () => {
    await showOrResumeBannerInternal(epoch);
  });
}

export function setAdBannerSuppressed(reason: string, suppressed: boolean): void {
  const hadSuppression = activeSuppressors.size > 0;
  if (suppressed) {
    activeSuppressors.add(reason);
  } else {
    activeSuppressors.delete(reason);
  }
  const hasSuppression = activeSuppressors.size > 0;
  if (hadSuppression === hasSuppression) return;

  const epoch = currentEpoch;
  if (hasSuppression) {
    void enqueue(async () => {
      await hideBannerInternal();
    });
  } else if (lastEligibility) {
    void enqueue(async () => {
      await showOrResumeBannerInternal(epoch);
    });
  }
}

/**
 * React hook that hides any native AdMob banner while a modal/overlay is mounted.
 */
export function useSuppressAdBanner(reason: string, active: boolean): void {
  useEffect(() => {
    if (!active) return;
    setAdBannerSuppressed(reason, true);
    return () => {
      setAdBannerSuppressed(reason, false);
    };
  }, [reason, active]);
}

/**
 * Opens Google UMP Privacy Options form so users can update ad consent at any time.
 * Safe no-op on web or when the master account / /creator is active.
 */
export async function openAdPrivacyOptionsForm(): Promise<{ ok: boolean; error?: string }> {
  if (!isNativeAndroid() || !lastEligibility || !consentChecked) {
    return { ok: false, error: 'Ad privacy options are unavailable in this session.' };
  }
  try {
    await AdMob.showPrivacyOptionsForm();
    const updated = await AdMob.requestConsentInfo({
      tagForUnderAgeOfConsent: true,
    });
    consentInfo = updated;
    emitState({
      privacyOptionsRequired: updated.privacyOptionsRequirementStatus === 'REQUIRED',
    });
    if (!updated.canRequestAds) {
      await enqueue(removeBannerInternal);
    } else if (lastEligibility && activeSuppressors.size === 0) {
      const epoch = currentEpoch;
      await enqueue(() => showOrResumeBannerInternal(epoch));
    }
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : 'Unable to open privacy options.',
    };
  }
}

/**
 * Re-applies banner visibility when Android app returns to foreground.
 */
export function handleAdMobAppResume(): void {
  if (!isNativeAndroid() || !lastEligibility || activeSuppressors.size > 0) return;
  const epoch = currentEpoch;
  void enqueue(async () => {
    await showOrResumeBannerInternal(epoch);
  });
}
