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

import { registerPlugin } from '@capacitor/core';

interface MasterBubblePlugin {
  hasOverlayPermission(): Promise<{ granted: boolean }>;
  openOverlaySettings(): Promise<void>;
  startBubble(options: { slot: string; remaining: string; instructions: string; link: string }): Promise<void>;
  updateBubble(options: { slot: string; remaining: string; ready: boolean }): Promise<void>;
  stopBubble(): Promise<void>;
}

const MasterBubble = registerPlugin<MasterBubblePlugin>('MasterBubble');

export async function startMasterBubble(options: {
  slot: string; remaining: string; instructions: string; link: string;
}): Promise<'started' | 'permission-required'> {
  if (!isNativeAndroid()) throw new Error('Android app required');
  const permission = await MasterBubble.hasOverlayPermission();
  if (!permission.granted) {
    await MasterBubble.openOverlaySettings();
    return 'permission-required';
  }
  await MasterBubble.startBubble(options);
  return 'started';
}

export async function updateMasterBubble(options: {
  slot: string; remaining: string; ready: boolean;
}): Promise<void> {
  if (isNativeAndroid()) await MasterBubble.updateBubble(options);
}

export async function stopMasterBubble(): Promise<void> {
  if (isNativeAndroid()) await MasterBubble.stopBubble();
}
