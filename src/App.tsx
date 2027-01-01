import { useEffect, useState } from 'react';
import { CalendarClock, Shield, Tv, User } from 'lucide-react';
import { AuthProvider, useAuth } from './context/AuthContext';
import { LanguageProvider, useLanguage } from './context/LanguageContext';
import { ErrorBoundary } from './components/ErrorBoundary';
import { TellTvLogo } from './components/TellTvLogo';
import { SplashAndWelcome } from './components/auth/SplashAndWelcome';
import { AuthModalViews, type AuthViewMode } from './components/auth/AuthModalViews';
import { LiveBroadcastView } from './components/broadcast/LiveBroadcastView';
import { TurnosView } from './components/turnos/TurnosView';
import { ProfileView } from './components/profile/ProfileView';
import { CreatorApp } from './components/creator/CreatorApp';
import { OnboardingTutorial } from './components/tutorial/OnboardingTutorial';
import { P2pBackgroundSeeder } from './lib/p2p/p2pSwarmClient';
import { registerAndroidLifecycleHandlers } from './lib/android/capacitorBridge';
import { attachPushDeepLinkListeners } from './lib/pushNotifications';
import { AdBannerCoordinator } from './components/ads/AdBannerCoordinator';
import {
  handleAdMobAppResume,
  syncAdMobSession,
  type AdEligibilityContext,
} from './lib/ads/admobService';

type TellTvTab = 'live' | 'turnos' | 'profile';
type PublicFlow = 'welcome' | 'auth' | 'app';

function TellTvShell() {
  const { t } = useLanguage();
  const {
    authReady,
    firebaseUser,
    publicProfile,
    isAdmin,
    pendingAccountDeletion,
    needsEmailVerification,
    needsProfileCompletion,
    needsTermsAcceptance,
  } = useAuth();

  const [routePath, setRoutePath] = useState(() => window.location.pathname);
  const [flow, setFlow] = useState<PublicFlow>('welcome');
  const [authMode, setAuthMode] = useState<AuthViewMode>('login');
  const [activeTab, setActiveTab] = useState<TellTvTab>(() => {
    const params = new URLSearchParams(window.location.search);
    const tab = params.get('tab');
    if (tab === 'turnos' || tab === 'profile' || tab === 'live') {
      return tab;
    }
    return 'live';
  });
  const [uploadTargetReservationId, setUploadTargetReservationId] = useState<string | null>(() => {
    const params = new URLSearchParams(window.location.search);
    const upload = params.get('upload');
    return upload && upload.trim() ? upload.trim() : null;
  });
  const [visitorUid, setVisitorUid] = useState<string | null>(null);
  const [authGateBypassed, setAuthGateBypassed] = useState(false);
  const [splashDoneOnce, setSplashDoneOnce] = useState(false);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    if (params.has('tab') || params.has('checkout') || params.has('upload')) {
      window.history.replaceState({}, '', window.location.pathname || '/');
    }
  }, []);

  useEffect(() => {
    return attachPushDeepLinkListeners((reservationId, notificationType) => {
      if (reservationId) {
        setUploadTargetReservationId(reservationId);
      }
      setActiveTab(notificationType === 'creator_video_queued' ? 'live' : 'turnos');
      if (window.location.pathname.startsWith('/creator')) {
        window.history.pushState({}, '', '/');
        setRoutePath('/');
      }
    });
  }, []);

  useEffect(() => {
    const onPopState = () => setRoutePath(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    return registerAndroidLifecycleHandlers({
      onBackButton: () => {
        if (routePath.startsWith('/creator')) {
          window.history.pushState({}, '', '/');
          setRoutePath('/');
          return true;
        }
        if (activeTab !== 'live') {
          setActiveTab('live');
          return true;
        }
        return false;
      },
      onResume: () => {
        window.dispatchEvent(new Event('telltv:p2p-seed-updated'));
        handleAdMobAppResume();
      },
    });
  }, [activeTab, routePath]);

  useEffect(() => {
    if (!firebaseUser) {
      setAuthGateBypassed(false);
    }
  }, [firebaseUser]);

  const canRunAppBackground = Boolean(
    authReady &&
      firebaseUser &&
      publicProfile &&
      flow === 'app' &&
      !pendingAccountDeletion &&
      !needsEmailVerification &&
      !needsProfileCompletion &&
      !needsTermsAcceptance,
  );

  // Strictly decouple P2P from login/profile/access flows: start only after the user is inside the app
  useEffect(() => {
    if (!canRunAppBackground) return;
    let active = true;
    let seeder: P2pBackgroundSeeder | null = null;
    const onSeedUpdated = () => {
      if (seeder) void seeder.syncNow();
    };
    const startTimer = setTimeout(() => {
      if (!active) return;
      seeder = new P2pBackgroundSeeder(() => active && canRunAppBackground);
      seeder.start();
      window.addEventListener('telltv:p2p-seed-updated', onSeedUpdated);
    }, 1500);
    return () => {
      active = false;
      clearTimeout(startTimer);
      window.removeEventListener('telltv:p2p-seed-updated', onSeedUpdated);
      seeder?.stop();
    };
  }, [canRunAppBackground]);

  const navigatePath = (path: string) => {
    window.history.pushState({}, '', path);
    setRoutePath(path);
  };

  useEffect(() => {
    if (!authReady || !firebaseUser) return;
    if (pendingAccountDeletion) {
      setAuthMode('complete_deletion');
      setFlow('auth');
      return;
    }
    if (authGateBypassed) return;
    if (needsEmailVerification) {
      setAuthMode('verify_email');
      setFlow('auth');
    } else if (needsProfileCompletion) {
      setAuthMode('complete_profile');
      setFlow('auth');
    } else if (needsTermsAcceptance) {
      setAuthMode('accept_terms');
      setFlow('auth');
    } else if (publicProfile && flow !== 'app') {
      setFlow('app');
    }
  }, [
    authGateBypassed,
    authReady,
    firebaseUser,
    flow,
    pendingAccountDeletion,
    needsEmailVerification,
    needsProfileCompletion,
    needsTermsAcceptance,
    publicProfile,
  ]);

  const adContext: AdEligibilityContext = {
    authReady,
    firebaseEmail: firebaseUser?.email,
    isAdmin,
    routePath,
    flow,
    activeTab,
    pendingAccountDeletion: Boolean(pendingAccountDeletion),
    needsEmailVerification: Boolean(needsEmailVerification),
    needsProfileCompletion: Boolean(needsProfileCompletion),
    needsTermsAcceptance: Boolean(needsTermsAcceptance),
  };

  // Run before /creator and !authReady returns so switching accounts/routes immediately destroys any active banner.
  useEffect(() => {
    syncAdMobSession(adContext);
  }, [
    adContext.authReady,
    adContext.firebaseEmail,
    adContext.isAdmin,
    adContext.routePath,
    adContext.flow,
    adContext.activeTab,
    adContext.pendingAccountDeletion,
    adContext.needsEmailVerification,
    adContext.needsProfileCompletion,
    adContext.needsTermsAcceptance,
  ]);

  if (routePath.startsWith('/creator')) {
    return <CreatorApp onOpenPublicApp={() => navigatePath('/')} />;
  }

  if (!authReady) {
    return (
      <div className="min-h-dvh bg-[#09090B] flex items-center justify-center">
        <TellTvLogo size="md" variant="dark" />
      </div>
    );
  }

  if (flow === 'welcome' && !firebaseUser) {
    return (
      <SplashAndWelcome
        skipSplash={splashDoneOnce}
        onSelectCreate={() => {
          setSplashDoneOnce(true);
          setAuthMode('register');
          setFlow('auth');
        }}
        onSelectLogin={() => {
          setSplashDoneOnce(true);
          setAuthMode('login');
          setFlow('auth');
        }}
        onEnterBroadcast={() => {
          setSplashDoneOnce(true);
          setFlow('app');
          setActiveTab('live');
        }}
      />
    );
  }

  if (flow === 'auth') {
    return (
      <AuthModalViews
        mode={authMode}
        onChangeMode={(nextMode) => {
          setAuthGateBypassed(false);
          setAuthMode(nextMode);
        }}
        onBackToWelcome={() => {
          setSplashDoneOnce(true);
          if (firebaseUser) {
            setAuthGateBypassed(true);
            setFlow('app');
          } else {
            setAuthGateBypassed(false);
            setFlow('welcome');
          }
        }}
        onForceWelcome={() => {
          setSplashDoneOnce(true);
          setAuthGateBypassed(false);
          setFlow('welcome');
        }}
        onAuthenticated={() => {
          setAuthGateBypassed(false);
          setFlow('app');
          setActiveTab('live');
        }}
      />
    );
  }

  const openCreatorProfile = (uid: string) => {
    setVisitorUid(uid);
    setActiveTab('profile');
  };

  const openRequireLogin = () => {
    setAuthMode('login');
    setFlow('auth');
  };

  return (
    <div className="min-h-dvh bg-[#09090B] text-zinc-100 flex flex-col">
      {/* Desktop Top Bar */}
      <header className="hidden lg:flex items-center justify-between gap-8 px-6 h-16 border-b border-zinc-800/80 bg-[#09090B]/95 backdrop-blur-md sticky top-0 z-30">
        <button
          type="button"
          onClick={() => {
            setVisitorUid(null);
            setActiveTab('live');
          }}
          className="whitespace-nowrap shrink-0"
        >
          <TellTvLogo size="sm" variant="dark" />
        </button>

        <nav className="flex items-center gap-6 text-sm font-medium text-zinc-400">
          {[
            { id: 'live', label: t.nav.live },
            { id: 'turnos', label: t.nav.slots },
            { id: 'profile', label: t.nav.profile },
          ].map((nav) => (
            <button
              key={nav.id}
              type="button"
              data-tour={`nav-${nav.id}`}
              onClick={() => {
                if (nav.id === 'profile') setVisitorUid(null);
                setActiveTab(nav.id as TellTvTab);
              }}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-white ${
                activeTab === nav.id ? 'text-white underline underline-offset-8 decoration-red-500' : ''
              }`}
            >
              {nav.label}
            </button>
          ))}
        </nav>

        <div className="flex items-center gap-3 shrink-0">
          {isAdmin && (
            <button
              type="button"
              onClick={() => navigatePath('/creator')}
              className="px-3.5 py-2 text-xs font-semibold text-zinc-200 border border-zinc-700 rounded-xl hover:bg-zinc-900 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5"
            >
              <Shield className="w-3.5 h-3.5 text-red-500" />
              <span>{t.nav.creatorConsole}</span>
            </button>
          )}
          {!firebaseUser ? (
            <button
              type="button"
              onClick={openRequireLogin}
              className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded-xl whitespace-nowrap shrink-0"
            >
              {t.common.signIn}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => setActiveTab('turnos')}
              className="px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-500 rounded-xl whitespace-nowrap shrink-0"
            >
              {t.nav.reserveSlot}
            </button>
          )}
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1">
        {activeTab === 'live' && (
          <LiveBroadcastView
            onOpenPublicProfile={openCreatorProfile}
            onNavigateToTurnos={() => setActiveTab('turnos')}
          />
        )}
        {activeTab === 'turnos' && (
          <TurnosView
            onRequireLogin={openRequireLogin}
            uploadTargetReservationId={uploadTargetReservationId}
            onConsumeUploadTarget={() => setUploadTargetReservationId(null)}
          />
        )}
        {activeTab === 'profile' && (
          <div className="space-y-2">
            {isAdmin && !visitorUid && (
              <div className="lg:hidden max-w-lg mx-auto px-4 pt-3">
                <button
                  type="button"
                  onClick={() => navigatePath('/creator')}
                  className="w-full min-h-[42px] rounded-xl bg-zinc-900 border border-zinc-700 text-xs font-semibold text-white inline-flex items-center justify-center gap-2"
                >
                  <Shield className="w-4 h-4 text-red-500" />
                  <span>{t.nav.openCreatorMobile}</span>
                </button>
              </div>
            )}
            <ProfileView
              targetUid={visitorUid}
              onBackFromVisitor={
                visitorUid
                  ? () => {
                      setVisitorUid(null);
                      setActiveTab('live');
                    }
                  : undefined
              }
              onRequireLogin={openRequireLogin}
            />
          </div>
        )}
      </main>

      <AdBannerCoordinator context={adContext} />

      {/* Mobile Fixed Bottom Thumb Navigation Bar */}
      <nav className="lg:hidden fixed bottom-0 left-0 right-0 z-40 bg-[#09090B]/95 backdrop-blur-md border-t border-zinc-800 pb-safe">
        <div className="grid grid-cols-3 h-16 items-center max-w-md mx-auto">
          {[
            { id: 'live', label: t.nav.live, icon: Tv },
            { id: 'turnos', label: t.nav.slots, icon: CalendarClock },
            { id: 'profile', label: t.nav.profile, icon: User },
          ].map((tab) => {
            const Icon = tab.icon;
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                data-tour={`nav-${tab.id}`}
                onClick={() => {
                  if (tab.id === 'profile') setVisitorUid(null);
                  setActiveTab(tab.id as TellTvTab);
                }}
                className={`min-h-[44px] flex flex-col items-center justify-center gap-0.5 transition-colors ${
                  active ? 'text-red-500' : 'text-zinc-400 hover:text-white'
                }`}
              >
                <Icon className="w-5 h-5" />
                <span className="text-[10px] font-semibold tracking-tight">{tab.label}</span>
              </button>
            );
          })}
        </div>
      </nav>

      <OnboardingTutorial
        activeTab={activeTab}
        onSwitchTab={(tab) => {
          if (tab === 'profile') setVisitorUid(null);
          setActiveTab(tab);
        }}
        canRun={canRunAppBackground}
      />
    </div>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <LanguageProvider>
        <AuthProvider>
          <TellTvShell />
        </AuthProvider>
      </LanguageProvider>
    </ErrorBoundary>
  );
}
