import { useEffect, useState } from 'react';
import {
  getAdMobState,
  subscribeAdMobState,
  syncAdMobSession,
  type AdEligibilityContext,
  type AdMobPublicState,
} from '../../lib/ads/admobService';

interface AdBannerCoordinatorProps {
  context: AdEligibilityContext;
}

/**
 * Coordinates native Android AdMob banner lifecycle with Tell TV auth and navigation state.
 * Renders only a bottom spacer inside the WebView so adaptive banners never overlap UI controls.
 */
export function AdBannerCoordinator({ context }: AdBannerCoordinatorProps) {
  const [adState, setAdState] = useState<AdMobPublicState>(() => getAdMobState());

  useEffect(() => {
    return subscribeAdMobState(setAdState);
  }, []);

  useEffect(() => {
    syncAdMobSession(context);
  }, [
    context.authReady,
    context.firebaseEmail,
    context.isAdmin,
    context.routePath,
    context.flow,
    context.activeTab,
    context.pendingAccountDeletion,
    context.needsEmailVerification,
    context.needsProfileCompletion,
    context.needsTermsAcceptance,
  ]);

  if (!adState.eligible || !adState.bannerVisible) {
    return null;
  }

  // Reserve space above the fixed h-16 mobile bottom navigation bar using discrete Tailwind heights.
  const heightClass =
    adState.bannerHeightPx > 90
      ? 'h-[116px]'
      : adState.bannerHeightPx > 60
      ? 'h-[92px]'
      : 'h-[68px]';

  return <div aria-hidden="true" className={`lg:hidden w-full shrink-0 ${heightClass}`} />;
}
