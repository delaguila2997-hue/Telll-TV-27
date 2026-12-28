import type { P2pUserPreferences } from './p2pPreferences';

export type P2pConstraintReason =
  | 'ok'
  | 'webrtc_unsupported'
  | 'save_data_enabled'
  | 'low_battery'
  | 'upload_quota_reached';

export interface DeviceRuntimeSnapshot {
  webrtcSupported: boolean;
  networkType: string;
  saveData: boolean;
  batteryLevel: number | null;
  batteryCharging: boolean | null;
  isHidden: boolean;
}

interface NavigatorWithCapabilities extends Navigator {
  connection?: {
    type?: string;
    effectiveType?: string;
    saveData?: boolean;
    addEventListener?: (type: string, cb: () => void) => void;
    removeEventListener?: (type: string, cb: () => void) => void;
  };
  getBattery?: () => Promise<{
    level: number;
    charging: boolean;
    addEventListener?: (type: string, cb: () => void) => void;
    removeEventListener?: (type: string, cb: () => void) => void;
  }>;
}

// Direct P2P is mandatory for broadcast playback on all networks (Wi-Fi and cellular).
// Only WebRTC unavailability blocks reception; battery/saveData/quota throttle optional re-seeding only.
export function evaluateP2pConstraints(params: {
  prefs: P2pUserPreferences;
  runtime: DeviceRuntimeSnapshot;
  uploadedBytesThisHour: number;
}): {
  canReceiveP2p: boolean;
  canSeedP2p: boolean;
  reason: P2pConstraintReason;
} {
  const { prefs, runtime, uploadedBytesThisHour } = params;

  if (!runtime.webrtcSupported) {
    return { canReceiveP2p: false, canSeedP2p: false, reason: 'webrtc_unsupported' };
  }
  if (runtime.saveData) {
    return { canReceiveP2p: true, canSeedP2p: false, reason: 'save_data_enabled' };
  }
  if (
    prefs.pauseOnLowBattery &&
    runtime.batteryLevel !== null &&
    runtime.batteryLevel <= 0.15 &&
    runtime.batteryCharging === false
  ) {
    return { canReceiveP2p: true, canSeedP2p: false, reason: 'low_battery' };
  }

  const hourlyShareLimitBytes = prefs.maxSharedMbPerHour * 1024 * 1024;
  if (uploadedBytesThisHour >= hourlyShareLimitBytes) {
    return { canReceiveP2p: true, canSeedP2p: false, reason: 'upload_quota_reached' };
  }

  return { canReceiveP2p: true, canSeedP2p: true, reason: 'ok' };
}

export class DeviceConstraintWatcher {
  private runtime: DeviceRuntimeSnapshot;
  private batteryManager: Awaited<ReturnType<NonNullable<NavigatorWithCapabilities['getBattery']>>> | null =
    null;
  private cleanupFns: Array<() => void> = [];

  constructor(private readonly onChange: (snapshot: DeviceRuntimeSnapshot) => void) {
    this.runtime = this.readSyncRuntime();
    this.attachListeners();
  }

  public getSnapshot(): DeviceRuntimeSnapshot {
    return { ...this.runtime };
  }

  private readSyncRuntime(): DeviceRuntimeSnapshot {
    const nav = typeof navigator !== 'undefined' ? (navigator as NavigatorWithCapabilities) : undefined;
    const conn = nav?.connection;
    const rawType = String(conn?.type || '').toLowerCase();
    const webrtcSupported =
      typeof window !== 'undefined' &&
      typeof RTCPeerConnection !== 'undefined' &&
      typeof WebSocket !== 'undefined';

    return {
      webrtcSupported,
      networkType: rawType || 'unknown',
      saveData: Boolean(conn?.saveData),
      batteryLevel: this.batteryManager ? this.batteryManager.level : null,
      batteryCharging: this.batteryManager ? this.batteryManager.charging : null,
      isHidden: typeof document !== 'undefined' ? document.visibilityState === 'hidden' : false,
    };
  }

  private refresh(): void {
    this.runtime = this.readSyncRuntime();
    this.onChange(this.getSnapshot());
  }

  private attachListeners(): void {
    if (typeof document !== 'undefined') {
      const onVis = () => this.refresh();
      document.addEventListener('visibilitychange', onVis);
      this.cleanupFns.push(() => document.removeEventListener('visibilitychange', onVis));
    }

    if (typeof navigator !== 'undefined') {
      const nav = navigator as NavigatorWithCapabilities;
      const conn = nav.connection;
      if (conn?.addEventListener) {
        const onConn = () => this.refresh();
        conn.addEventListener('change', onConn);
        this.cleanupFns.push(() => conn.removeEventListener?.('change', onConn));
      }

      if (typeof nav.getBattery === 'function') {
        void nav
          .getBattery()
          .then((bat) => {
            this.batteryManager = bat;
            const onBat = () => this.refresh();
            bat.addEventListener?.('levelchange', onBat);
            bat.addEventListener?.('chargingchange', onBat);
            this.cleanupFns.push(() => {
              bat.removeEventListener?.('levelchange', onBat);
              bat.removeEventListener?.('chargingchange', onBat);
            });
            this.refresh();
          })
          .catch(() => {});
      }
    }
  }

  public destroy(): void {
    for (const fn of this.cleanupFns) {
      try {
        fn();
      } catch {
        // Ignore listener teardown error
      }
    }
    this.cleanupFns = [];
    this.batteryManager = null;
  }
}
