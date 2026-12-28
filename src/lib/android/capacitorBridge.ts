import { Capacitor } from '@capacitor/core';
import { App } from '@capacitor/app';

export function isNativeAndroid(): boolean {
  try {
    return Capacitor.isNativePlatform() && Capacitor.getPlatform() === 'android';
  } catch {
    return false;
  }
}

/**
 * Registers hardware Android back button and app lifecycle listeners safely.
 * No-op on standard desktop/mobile browsers so web behavior is completely unchanged.
 */
export function registerAndroidLifecycleHandlers(params: {
  onBackButton?: () => boolean;
  onResume?: () => void;
}): () => void {
  if (!isNativeAndroid()) {
    return () => {};
  }

  let active = true;
  const removers: Array<() => Promise<void>> = [];

  void App.addListener('backButton', ({ canGoBack }) => {
    if (!active) return;
    if (params.onBackButton?.()) return;
    if (canGoBack) {
      window.history.back();
      return;
    }
    void App.minimizeApp().catch(() => {});
  })
    .then((handle) => {
      if (active) removers.push(() => handle.remove());
      else void handle.remove();
    })
    .catch(() => {});

  void App.addListener('appStateChange', ({ isActive }) => {
    if (!active || !isActive) return;
    params.onResume?.();
  })
    .then((handle) => {
      if (active) removers.push(() => handle.remove());
      else void handle.remove();
    })
    .catch(() => {});

  return () => {
    active = false;
    for (const remove of removers) {
      void remove().catch(() => {});
    }
  };
}
