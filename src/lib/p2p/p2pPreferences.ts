export interface P2pUserPreferences {
  enabled: boolean;
  wifiOnly: boolean;
  pauseOnLowBattery: boolean;
  pauseInBackground: boolean;
  maxCacheMb: number;
  maxSharedMbPerHour: number;
}

export const DEFAULT_P2P_PREFERENCES: P2pUserPreferences = {
  enabled: true,
  wifiOnly: false,
  pauseOnLowBattery: true,
  pauseInBackground: false,
  maxCacheMb: 48,
  maxSharedMbPerHour: 300,
};

export function getP2pPreferences(): P2pUserPreferences {
  return { ...DEFAULT_P2P_PREFERENCES };
}

export function subscribeP2pPreferences(_listener: (prefs: P2pUserPreferences) => void): () => void {
  return () => {};
}
