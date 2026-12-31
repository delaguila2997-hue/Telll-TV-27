import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  ExternalLink,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  Tv,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { apiRequest } from '../../lib/api';
import { resolveApiUrl } from '../../lib/runtimeConfig';
import {
  getAdMobState,
  openAdPrivacyOptionsForm,
  subscribeAdMobState,
} from '../../lib/ads/admobService';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { TELLTV_LOGO_SRC } from '../TellTvLogo';
import { isNativeAndroid, startMasterBubble, updateMasterBubble, stopMasterBubble } from '../../lib/android/capacitorBridge';
import { BallDropWaitingBackground } from './BallDropWaitingBackground';
import { P2P_UNAVAILABLE_BLOCK_MESSAGE } from '../../shared/p2p';
import { TRANSLATIONS } from '../../shared/i18n';
import {
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
  type BroadcastClockState,
} from '../../shared/schedule';
import type {
  ReservationItem,
  VideoItem,
  VideoLikesSummary,
} from '../../types/telltv';

interface LiveScheduleResponse {
  clock: BroadcastClockState;
  ownerOnly?: boolean;
  currentReservation: ReservationItem | null;
  currentVideo: VideoItem | null;
  likes?: VideoLikesSummary | null;
  muxEnabled?: boolean;
}

interface LiveBroadcastViewProps {
  onOpenPublicProfile: (uid: string) => void;
  onNavigateToTurnos: () => void;
}

function formatMMSS(totalSeconds: number): string {
  const s = Math.max(0, Math.ceil(totalSeconds));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

export function LiveBroadcastView({
  onOpenPublicProfile,
  onNavigateToTurnos,
}: LiveBroadcastViewProps) {
  const { t } = useLanguage();
  const { authReady, firebaseUser, isAdmin } = useAuth();
  const [privacyOptionsRequired, setPrivacyOptionsRequired] = useState(
    () => getAdMobState().privacyOptionsRequired,
  );

  useEffect(() => {
    return subscribeAdMobState((next) => {
      setPrivacyOptionsRequired(next.privacyOptionsRequired);
    });
  }, []);

  if (!authReady) {
    return (
      <div
        data-tour="live-stage"
        className="w-full min-h-[calc(100dvh-128px)] flex items-center justify-center px-4 py-12"
      >
        <div className="flex flex-col items-center gap-3 text-center">
          <div className="w-8 h-8 rounded-full border-2 border-zinc-800 border-t-red-500 animate-spin" />
          <p className="text-xs font-mono text-zinc-400">{t.broadcast.syncingSignal}</p>
        </div>
      </div>
    );
  }

  if (!firebaseUser || !isAdmin) {
    return (
      <div
        data-tour="live-stage"
        className="w-full min-h-[calc(100dvh-128px)] flex items-center justify-center px-4 py-10 pb-24 lg:pb-12"
      >
        <section
          aria-label={t.broadcast.ownerOnlyAria}
          className="relative w-full max-w-lg rounded-3xl border border-zinc-800 bg-zinc-950/90 p-7 sm:p-10 text-center space-y-6 overflow-hidden shadow-2xl"
        >
          <div
            aria-hidden="true"
            className="pointer-events-none absolute -top-24 left-1/2 -translate-x-1/2 w-72 h-72 rounded-full bg-red-600/15 blur-3xl"
          />

          <div className="relative flex flex-col items-center gap-4">
            <img
              src={TELLTV_LOGO_SRC}
              alt="Tell TV"
              className="h-9 w-auto object-contain opacity-95"
            />
            <div className="w-16 h-16 rounded-2xl bg-red-600/15 border border-red-500/35 flex items-center justify-center text-red-400 shadow-inner">
              <Tv className="w-8 h-8" />
            </div>
            <p className="text-[11px] font-mono font-semibold tracking-[0.2em] uppercase text-red-400">
              {t.broadcast.ownerOnlyBadge}
            </p>
          </div>

          <div className="relative space-y-2.5">
            <h1 className="text-2xl sm:text-3xl font-display font-bold text-white leading-tight">
              {t.broadcast.ownerOnlyTitle}
            </h1>
            <p className="text-sm sm:text-base text-zinc-300 leading-relaxed max-w-md mx-auto">
              {t.broadcast.ownerOnlySubtitle}
            </p>
          </div>

          <div className="relative pt-2 flex flex-col sm:flex-row items-center justify-center gap-3">
            <a
              href="https://www.tiktok.com/@telltv6?_r=1&_t=ZS-9CaPOSVO2ic"
              target="_blank"
              rel="noopener noreferrer"
              className="w-full sm:w-auto min-h-[46px] px-6 rounded-xl bg-red-600 hover:bg-red-500 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors shadow-lg shadow-red-950/40"
            >
              <ExternalLink className="w-4 h-4" />
              <span>{t.broadcast.goToTikTokLive}</span>
            </a>
            <button
              type="button"
              onClick={onNavigateToTurnos}
              className="w-full sm:w-auto min-h-[46px] px-6 rounded-xl border border-zinc-700 bg-zinc-900/90 hover:bg-zinc-800 text-white text-sm font-semibold inline-flex items-center justify-center gap-2 transition-colors"
            >
              <CalendarClock className="w-4 h-4" />
              <span>{t.broadcast.viewAvailableSlots}</span>
            </button>
          </div>
          {privacyOptionsRequired && (
            <div className="relative pt-1">
              <button
                type="button"
                onClick={() => void openAdPrivacyOptionsForm()}
                className="text-xs text-zinc-400 hover:text-zinc-200 underline underline-offset-4 transition-colors"
              >
                {t.settings.adPrivacyOptionsBtn}
              </button>
            </div>
          )}
        </section>
      </div>
    );
  }

  return (
    <OwnerPrivateBroadcastView
      onOpenPublicProfile={onOpenPublicProfile}
      onNavigateToTurnos={onNavigateToTurnos}
    />
  );
}

function OwnerPrivateBroadcastView({
  onOpenPublicProfile,
  onNavigateToTurnos,
}: LiveBroadcastViewProps) {
  const { t } = useLanguage();
  const { firebaseUser, isAdmin } = useAuth();
  const isBubbleMaster = Boolean(isNativeAndroid() && firebaseUser?.emailVerified && firebaseUser.email?.trim().toLowerCase() === 'delaguila2997@gmail.com');
  const [bubbleActive, setBubbleActive] = useState(false);
  const [liveData, setLiveData] = useState<LiveScheduleResponse | null>(null);
  const [clockOffsetMs, setClockOffsetMs] = useState(0);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [fetchError, setFetchError] = useState<string | null>(null);

  const playerContainerRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [muted, setMuted] = useState(true);
  const [videoBuffering, setVideoBuffering] = useState(false);
  const [videoError, setVideoError] = useState<string | null>(null);
  const [videoEndedEarly, setVideoEndedEarly] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const [retryingSignal, setRetryingSignal] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [failedAvatarUrl, setFailedAvatarUrl] = useState<string | null>(null);
  const lastSegmentKeyRef = useRef<string>('');

  const activeVideoIdRef = useRef<string>('');
  const initialSeekVideoIdRef = useRef<string>('');
  const lastSyncSeekAtRef = useRef<number>(0);
  const lastAutoResumeAtRef = useRef<number>(0);
  const currentOffsetRef = useRef<number>(0);
  const directRetryCountRef = useRef<number>(0);
  const retryTimerRef = useRef<number | null>(null);
  const [p2pStage, setP2pStage] = useState<'idle' | 'ready'>('idle');

  const syncWithServer = useCallback(async () => {
    try {
      const t0 = Date.now();
      const data = await apiRequest<LiveScheduleResponse>('/api/schedule/now', {
        requireAuth: Boolean(firebaseUser),
      });
      const t1 = Date.now();
      const roundTripHalf = (t1 - t0) / 2;
      setClockOffsetMs(data.clock.serverTimeMs - (t1 - roundTripHalf));
      setLiveData(data);
      setFetchError(null);
    } catch (err) {
      setFetchError(err instanceof Error ? err.message : t.broadcast.syncErrorFallback);
    }
  }, [firebaseUser, t.broadcast.syncErrorFallback]);

  useEffect(() => {
    void syncWithServer();
    const interval = window.setInterval(() => {
      void syncWithServer();
    }, 30_000);
    const onOnline = () => void syncWithServer();
    window.addEventListener('online', onOnline);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('online', onOnline);
    };
  }, [syncWithServer]);

  useEffect(() => {
    const tick = window.setInterval(() => {
      setNowMs(Date.now() + clockOffsetMs);
    }, 250);
    return () => window.clearInterval(tick);
  }, [clockOffsetMs]);

  const liveClock = liveData?.clock || null;
  const isTransition = liveClock?.phase === 'transition';
  const remainingSeconds = useMemo(() => {
    if (!liveClock) return 0;
    if (liveClock.phase === 'transition') {
      const elapsedSinceFetch = (nowMs - liveClock.serverTimeMs) / 1000;
      return Math.max(0, liveClock.transitionRemainingSeconds - elapsedSinceFetch);
    }
    if (!liveClock.currentSlot) return 0;
    return Math.max(0, (liveClock.currentSlot.endEpochMs - nowMs) / 1000);
  }, [liveClock, nowMs]);

  const currentOffsetSeconds = useMemo(() => {
    if (!liveClock || !liveClock.currentSlot) return 0;
    return Math.max(0, (nowMs - liveClock.currentSlot.startEpochMs) / 1000);
  }, [liveClock, nowMs]);

  useEffect(() => {
    if (!bubbleActive || !isBubbleMaster) return;
    const publish = () => {
      const slot = liveClock?.currentSegmentNumber
        ? `Turno #${String(liveClock.currentSegmentNumber).padStart(3, '0')}`
        : 'Sincronizando turno';
      void updateMasterBubble({ slot, remaining: formatMMSS(remainingSeconds), ready: Boolean(liveData?.currentVideo) });
    };
    publish();
    const timer = window.setInterval(publish, 1000);
    return () => window.clearInterval(timer);
  }, [bubbleActive, isBubbleMaster, liveClock?.currentSegmentNumber, remainingSeconds, liveData?.currentVideo]);

  useEffect(() => {
    if (!isBubbleMaster && bubbleActive) {
      setBubbleActive(false);
      void stopMasterBubble();
    }
  }, [isBubbleMaster, bubbleActive]);

  const activeVideo = liveData?.currentVideo || null;
  const activeVideoId = activeVideo?.videoId || '';
  activeVideoIdRef.current = activeVideoId;
  const activeVideoDuration = activeVideo?.durationSeconds || 0;
  const activePlaybackUrl = activeVideo?.playbackUrl || '';
  const activePlaybackUrlRef = useRef(activePlaybackUrl);
  activePlaybackUrlRef.current = activePlaybackUrl;
  const lastBoundarySyncKeyRef = useRef('');
  const boundarySyncTimerRef = useRef<number | null>(null);

  const activeSegmentKey = liveClock
    ? `${liveClock.cycleId}_${liveClock.currentSegmentNumber}_${activeVideoId || 'none'}`
    : '';

  useEffect(() => {
    return () => {
      if (boundarySyncTimerRef.current !== null) {
        window.clearTimeout(boundarySyncTimerRef.current);
        boundarySyncTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!liveClock || remainingSeconds > 0.15) return;
    if (lastBoundarySyncKeyRef.current === activeSegmentKey) return;
    lastBoundarySyncKeyRef.current = activeSegmentKey;
    const jitterMs = 150 + Math.floor(Math.random() * 650);
    if (boundarySyncTimerRef.current !== null) {
      window.clearTimeout(boundarySyncTimerRef.current);
    }
    boundarySyncTimerRef.current = window.setTimeout(() => {
      boundarySyncTimerRef.current = null;
      void syncWithServer();
    }, jitterMs);
  }, [activeSegmentKey, liveClock, remainingSeconds, syncWithServer]);

  currentOffsetRef.current = currentOffsetSeconds;

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !activeVideoId || videoEndedEarly || isTransition) {
      setP2pStage('idle');
      setVideoBuffering(false);
      return;
    }

    if (!activePlaybackUrl) {
      setP2pStage('idle');
      setVideoBuffering(false);
      setVideoError(P2P_UNAVAILABLE_BLOCK_MESSAGE);
      return;
    }

    const directUrl = resolveApiUrl(activePlaybackUrl);
    setVideoError(null);
    setP2pStage('ready');
    setVideoBuffering(true);
    el.src = directUrl;
    el.load();
    void el.play().catch(() => {});

    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      try {
        el.pause();
      } catch {
        // Ignore pause error on teardown
      }
      try {
        el.removeAttribute('src');
        el.load();
      } catch {
        // Ignore reset error on teardown
      }
    };
  }, [
    activePlaybackUrl,
    activeSegmentKey,
    activeVideoId,
    isTransition,
    retryNonce,
    videoEndedEarly,
  ]);

  useEffect(() => {
    return () => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (activeSegmentKey !== lastSegmentKeyRef.current) {
      lastSegmentKeyRef.current = activeSegmentKey;
      initialSeekVideoIdRef.current = '';
      lastSyncSeekAtRef.current = 0;
      lastAutoResumeAtRef.current = 0;
      directRetryCountRef.current = 0;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setRetryNonce(0);
      setRetryingSignal(false);
      setVideoEndedEarly(false);
      setVideoError(null);
      setP2pStage(activePlaybackUrl ? 'ready' : 'idle');
      setVideoBuffering(Boolean(activePlaybackUrl));
    }
  }, [activePlaybackUrl, activeSegmentKey]);

  const triggerSignalRetry = useCallback(
    async (isManual: boolean) => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (isManual) {
        directRetryCountRef.current = 0;
      }
      initialSeekVideoIdRef.current = '';
      setVideoError(null);
      setVideoBuffering(true);
      setRetryingSignal(true);
      try {
        await syncWithServer();
      } finally {
        setRetryNonce((n) => n + 1);
        setRetryingSignal(false);
      }
    },
    [syncWithServer],
  );

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !activeVideoId || activeVideoDuration <= 0) return;

    if (currentOffsetSeconds >= activeVideoDuration) {
      setVideoEndedEarly(true);
      el.pause();
      return;
    }

    if (
      initialSeekVideoIdRef.current !== activeVideoId ||
      el.seeking ||
      el.readyState < 2
    ) {
      return;
    }

    const now = Date.now();
    if (now - lastSyncSeekAtRef.current < 10000) return;

    const drift = Math.abs(el.currentTime - currentOffsetSeconds);
    if (drift > 6.0 && Number.isFinite(currentOffsetSeconds)) {
      lastSyncSeekAtRef.current = now;
      try {
        el.currentTime = Math.max(0, Math.min(activeVideoDuration - 0.2, currentOffsetSeconds));
      } catch {
        // Wait for loadedmetadata
      }
    }
  }, [activeVideoId, activeVideoDuration, currentOffsetSeconds]);

  useEffect(() => {
    const onFsChange = () => {
      setIsFullscreen(Boolean(document.fullscreenElement));
    };
    document.addEventListener('fullscreenchange', onFsChange);
    return () => document.removeEventListener('fullscreenchange', onFsChange);
  }, []);

  const toggleFullscreen = async () => {
    const target = playerContainerRef.current;
    if (!target) return;
    try {
      if (!document.fullscreenElement) {
        await target.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      // Browser restriction
    }
  };

  const currentResv = liveData?.currentReservation || null;
  const displayAvatarUrl = currentResv?.photoUrl || activeVideo?.photoUrl || '';
  const displayUsername = currentResv?.username || activeVideo?.username || '';
  const displayOwnerId = currentResv?.ownerId || activeVideo?.ownerId || '';
  const displayVideoTitle = activeVideo?.title || currentResv?.videoTitle || '';
  const activeBlockMessage = videoError;
  const showBlackFiller = !isTransition && (!activeVideo || videoEndedEarly || Boolean(activeBlockMessage));
  const showWaitingSimulation = !isTransition && !activeVideo && !activeBlockMessage;

  // Original, gentle major-key ambient melody. Generated locally; no
  // downloaded track or third-party recording. It only exists on the empty
  // waiting screen and is disposed as soon as a video/transition appears.
  useEffect(() => {
    if (!showWaitingSimulation) return;

    const AudioContextClass = window.AudioContext;
    if (!AudioContextClass) return;

    let audioContext: AudioContext | null = null;
    let masterGain: GainNode | null = null;
    let noteTimer: number | null = null;
    let noteIndex = 0;
    let disposed = false;
    // A calm, consonant C-major / pentatonic phrase in a soft upper register.
    const melody = [523.25, 659.25, 783.99, 659.25, 587.33, 659.25, 880, 783.99, 659.25, 587.33, 523.25, 587.33];

    const playNote = () => {
      if (!audioContext || !masterGain) return;
      const now = audioContext.currentTime;
      const frequency = melody[noteIndex % melody.length];
      const voice = audioContext.createOscillator();
      const envelope = audioContext.createGain();
      const tone = audioContext.createBiquadFilter();
      voice.type = 'sine';
      voice.frequency.setValueAtTime(frequency, now);
      tone.type = 'lowpass';
      tone.frequency.setValueAtTime(1500, now);
      envelope.gain.setValueAtTime(0.0001, now);
      envelope.gain.exponentialRampToValueAtTime(0.018, now + 0.08);
      envelope.gain.exponentialRampToValueAtTime(0.0001, now + 1.9);
      voice.connect(tone);
      tone.connect(envelope);
      envelope.connect(masterGain);
      voice.start(now);
      voice.stop(now + 2.0);
      voice.onended = () => {
        voice.disconnect();
        tone.disconnect();
        envelope.disconnect();
      };
      noteIndex += 1;
    };

    const startAmbient = async () => {
      if (disposed || audioContext) return;
      try {
        audioContext = new AudioContextClass();
        masterGain = audioContext.createGain();
        masterGain.gain.value = 0.16;
        masterGain.connect(audioContext.destination);
        if (audioContext.state === 'suspended') await audioContext.resume();
        if (disposed) return;
        playNote();
        noteTimer = window.setInterval(playNote, 1450);
      } catch {
        void audioContext?.close();
        audioContext = null;
        masterGain = null;
      }
    };

    const resumeAfterGesture = () => {
      void startAmbient();
      if (audioContext?.state === 'suspended') void audioContext.resume().catch(() => {});
    };
    document.addEventListener('pointerdown', resumeAfterGesture);
    document.addEventListener('keydown', resumeAfterGesture);
    void startAmbient();

    return () => {
      disposed = true;
      document.removeEventListener('pointerdown', resumeAfterGesture);
      document.removeEventListener('keydown', resumeAfterGesture);
      if (noteTimer !== null) window.clearInterval(noteTimer);
      void audioContext?.close();
    };
  }, [showWaitingSimulation]);

  return (
    <div className="w-full max-w-6xl mx-auto lg:px-6 lg:py-4 grid grid-cols-1 lg:grid-cols-12 gap-0 lg:gap-6 items-start">
      {/* PRIMARY VERTICAL 9:16 BROADCAST STAGE */}
      <div className="lg:col-span-5 xl:col-span-5 flex flex-col items-center w-full">
        <div
          ref={playerContainerRef}
          data-tour="live-stage"
          className="relative w-full max-w-[430px] h-[calc(100dvh-64px)] lg:h-[calc(100dvh-104px)] lg:max-h-[820px] bg-black lg:rounded-3xl overflow-hidden border-0 lg:border lg:border-zinc-800 flex items-center justify-center"
        >
          {activeVideo && !videoEndedEarly && !isTransition && (
            <video
              ref={videoRef}
              key={`${activeVideo.videoId}_${retryNonce}`}
              preload="auto"
              autoPlay
              playsInline
              muted={muted}
              controlsList="nodownload noplaybackrate"
              disablePictureInPicture
              disableRemotePlayback
              onContextMenu={(e) => e.preventDefault()}
              className={`w-full h-full object-contain bg-black select-none ${
                activeBlockMessage ? 'opacity-0 pointer-events-none' : ''
              }`}
              onLoadedMetadata={() => {
                const el = videoRef.current;
                if (!el) return;
                const targetOffset = currentOffsetRef.current;
                if (targetOffset >= activeVideo.durationSeconds) {
                  setVideoEndedEarly(true);
                  setVideoBuffering(false);
                  return;
                }
                if (el.readyState >= 3) {
                  setVideoBuffering(false);
                }
                if (initialSeekVideoIdRef.current !== activeVideo.videoId) {
                  initialSeekVideoIdRef.current = activeVideo.videoId;
                  lastSyncSeekAtRef.current = Date.now();
                  if (
                    targetOffset > 1.5 &&
                    Number.isFinite(targetOffset) &&
                    Math.abs(el.currentTime - targetOffset) > 2.5
                  ) {
                    try {
                      el.currentTime = Math.max(0, Math.min(activeVideo.durationSeconds - 0.2, targetOffset));
                    } catch {
                      // Ignore seek error before ready
                    }
                  }
                  void el.play().catch(() => {});
                }
              }}
              onWaiting={() => {
                const el = videoRef.current;
                if (!el || el.ended || videoEndedEarly || isTransition || activeBlockMessage) return;
                setVideoBuffering(true);
              }}
              onPlaying={() => {
                directRetryCountRef.current = 0;
                setP2pStage('ready');
                setVideoBuffering(false);
                setVideoError(null);
              }}
              onCanPlay={() => {
                setP2pStage('ready');
                setVideoBuffering(false);
                const el = videoRef.current;
                if (!el || currentOffsetRef.current >= activeVideo.durationSeconds) return;
                if (el.paused && !videoEndedEarly && !isTransition && !activeBlockMessage) {
                  void el.play().catch(() => {});
                }
              }}
              onCanPlayThrough={() => {
                directRetryCountRef.current = 0;
                setP2pStage('ready');
                setVideoBuffering(false);
              }}
              onPause={() => {
                const el = videoRef.current;
                if (!el || el.ended || videoEndedEarly || isTransition || p2pStage !== 'ready' || activeBlockMessage) return;
                if (currentOffsetRef.current >= activeVideo.durationSeconds) return;
                const now = Date.now();
                if (now - lastAutoResumeAtRef.current < 1500) return;
                lastAutoResumeAtRef.current = now;
                if (el.readyState >= 2) {
                  void el.play().catch(() => {});
                }
              }}
              onEnded={() => {
                setVideoBuffering(false);
                setVideoEndedEarly(true);
              }}
              onError={(e) => {
                const el = e.currentTarget;
                if (activePlaybackUrlRef.current && directRetryCountRef.current < 1) {
                  directRetryCountRef.current += 1;
                  const base = resolveApiUrl(activePlaybackUrlRef.current);
                  const retryUrl = `${base}${base.includes('?') ? '&' : '?'}r=${directRetryCountRef.current}`;
                  try {
                    setVideoBuffering(true);
                    el.src = retryUrl;
                    el.load();
                    void el.play().catch(() => {});
                    return;
                  } catch {
                    // Fall through to error state
                  }
                }
                console.error('[TELLTV-PLAYBACK-DIRECT]', {
                  videoId: activeVideo?.videoId,
                  mimeType: activeVideo?.mimeType,
                  mediaErrorCode: el.error?.code,
                  mediaErrorMessage: el.error?.message,
                  readyState: el.readyState,
                  networkState: el.networkState,
                });
                setVideoBuffering(false);
                setVideoError(P2P_UNAVAILABLE_BLOCK_MESSAGE);
              }}
            />
          )}

          {/* Pure Black Screen when slot is empty, video ended early, P2P blocked, or in transition */}
          {(isTransition || showBlackFiller) && (
            <div className={`absolute inset-0 ${showWaitingSimulation ? "bg-transparent" : "bg-black"} flex flex-col items-center justify-center p-5 sm:p-8 text-center overflow-y-auto`}>
              {showWaitingSimulation && <BallDropWaitingBackground />}
              {showWaitingSimulation && <div aria-hidden="true" className="absolute inset-0 z-0 bg-black/25 pointer-events-none" />}
              <div className="relative z-10 w-full flex flex-col items-center justify-center pointer-events-none">
              {isTransition ? (
                <div className="w-full max-w-sm flex flex-col items-center justify-center gap-6 py-8 px-4 text-center">
                  <img
                    src="/assets/aistudio/file_00000000df38821293e0bc26c516de92_7e169ac4_7e169ac4.png"
                    alt="Tell TV"
                    draggable={false}
                    className="w-60 sm:w-72 h-auto object-contain select-none mix-blend-screen bg-transparent"
                  />
                  <div className="space-y-2">
                    <h2 className="text-lg sm:text-xl font-display font-bold text-white leading-snug">
                      {t.broadcast.dailyCloseTitle}
                    </h2>
                    <p className="text-xs text-zinc-400">{t.broadcast.dailyCloseDesc}</p>
                    <p className="text-3xl sm:text-4xl font-mono font-bold text-red-400 tabular-nums pt-2">
                      {formatMMSS(remainingSeconds)}
                    </p>
                  </div>
                </div>
              ) : activeBlockMessage ? (
                <div className="space-y-3.5 max-w-xs px-2">
                  <AlertTriangle className="w-8 h-8 text-amber-400 mx-auto" />
                  <p className="text-sm text-zinc-100 leading-relaxed font-medium">
                    {activeBlockMessage}
                  </p>
                  <button
                    type="button"
                    disabled={retryingSignal}
                    onClick={() => void triggerSignalRetry(true)}
                    className="min-h-[44px] px-5 rounded-xl bg-red-600 hover:bg-red-500 disabled:opacity-60 text-white text-xs font-semibold inline-flex items-center justify-center gap-2"
                  >
                    <RefreshCw className={`w-4 h-4 ${retryingSignal ? 'animate-spin' : ''}`} />
                    <span>{t.common.retry}</span>
                  </button>
                </div>
              ) : (
                <div className="space-y-2.5 max-w-xs w-full pt-10 pb-16">
                  <p className="text-xs font-mono text-zinc-500">
                    {activeVideo
                      ? t.broadcast.contentCompletedWaiting
                      : t.broadcast.availableBroadcastSlot}
                  </p>
                  <p className="text-base font-display font-semibold text-white">
                    {liveClock
                      ? `${t.broadcast.slotLabel} #${String(liveClock.currentSegmentNumber).padStart(3, '0')} / ${TOTAL_DAILY_SEGMENTS}`
                      : t.broadcast.syncingSignal}
                  </p>
                  {[TRANSLATIONS.en.broadcast, TRANSLATIONS.es.broadcast].map((langDict, blockIdx) => (
                    <div
                      key={blockIdx}
                      className="rounded-2xl border border-zinc-800/90 bg-zinc-950/90 p-3 text-left space-y-1.5"
                    >
                      <p className="text-[11px] font-mono font-semibold uppercase tracking-wider text-red-400">
                        {langDict.emptySlotStepsTitle}
                      </p>
                      <ol className="space-y-1 text-xs text-zinc-200 leading-snug">
                        {[
                          langDict.emptySlotStep1,
                          langDict.emptySlotStep2,
                          langDict.emptySlotStep3,
                          langDict.emptySlotStep4,
                        ].map((stepText, idx) => (
                          <li key={idx} className="flex items-start gap-2">
                            <span className="w-4 h-4 rounded-full bg-red-600/20 border border-red-500/40 text-red-300 text-[10px] font-mono font-bold flex items-center justify-center shrink-0 mt-0.5">
                              {idx + 1}
                            </span>
                            <span>{stepText}</span>
                          </li>
                        ))}
                      </ol>
                    </div>
                  ))}
                </div>
              )}
              </div>
            </div>
          )}

          {activeVideo && activePlaybackUrl && !videoEndedEarly && !isTransition && !activeBlockMessage && videoBuffering && (
            <div className="absolute inset-0 bg-black/75 flex items-center justify-center pointer-events-none px-6 text-center">
              <div className="flex flex-col items-center gap-2.5">
                <div className="w-8 h-8 rounded-full border-2 border-zinc-700 border-t-red-500 animate-spin" />
                <span className="text-xs font-semibold text-zinc-100">
                  {t.broadcast.loadingStream}
                </span>
              </div>
            </div>
          )}

          {/* TOP OVERLAY SCRIM */}
          <div className="absolute top-0 inset-x-0 bg-gradient-to-b from-black/60 via-black/25 to-transparent px-3.5 pt-3 pb-4 pt-safe flex flex-col gap-2 pointer-events-none z-20 [text-shadow:0_1px_3px_rgba(0,0,0,0.95)]">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0 pointer-events-auto">
                {displayUsername ? (
                  <button
                    type="button"
                    onClick={() => {
                      if (displayOwnerId) onOpenPublicProfile(displayOwnerId);
                    }}
                    className="flex items-center gap-2 min-h-[40px] text-left group min-w-0"
                  >
                    {displayAvatarUrl && failedAvatarUrl !== displayAvatarUrl ? (
                      <img
                        src={displayAvatarUrl}
                        alt={displayUsername}
                        referrerPolicy="no-referrer"
                        onError={() => setFailedAvatarUrl(displayAvatarUrl || null)}
                        className="w-9 h-9 rounded-full object-cover border border-white/40 shrink-0"
                      />
                    ) : (
                      <div className="w-9 h-9 rounded-full bg-black/35 border border-white/35 flex items-center justify-center text-xs font-bold text-white shrink-0">
                        {displayUsername.slice(0, 2).toUpperCase()}
                      </div>
                    )}
                    <div className="min-w-0">
                      <p className="text-sm font-semibold text-white truncate group-hover:underline">
                        @{displayUsername}
                      </p>
                      <p className="text-[11px] text-white/85 truncate">
                        {displayVideoTitle || `${t.broadcast.slotLabel} · ${t.common.minutes1Short}`}
                      </p>
                    </div>
                  </button>
                ) : (
                  <div className="min-h-[40px] flex flex-col justify-center">
                    <p className="text-xs font-semibold text-white inline-flex items-center gap-1.5">
                      <Lock className="w-3.5 h-3.5 text-red-400" />
                      <span>{t.broadcast.privateOwnerBadge}</span>
                    </p>
                    <p className="text-[11px] text-white/85">{t.broadcast.globalSignalSubtitle}</p>
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0 pointer-events-auto">
                <div className="text-right shrink-0 pl-0.5">
                  <p className="text-xs font-mono font-semibold text-white tabular-nums">
                    {liveClock?.phase === 'live'
                      ? `${t.broadcast.slotLabel} #${String(liveClock.currentSegmentNumber).padStart(3, '0')}`
                      : t.broadcast.closingLabel}
                  </p>
                  <p className="text-sm font-mono font-bold text-red-400 tabular-nums">
                    {formatMMSS(remainingSeconds)}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* PERMANENT BROADCAST CORNER WATERMARK */}
          <div
            aria-hidden="true"
            className="absolute bottom-16 right-3 z-10 pointer-events-none select-none"
          >
            <img
              src={TELLTV_LOGO_SRC}
              alt=""
              draggable={false}
              className="h-5 sm:h-6 w-auto opacity-35 object-contain bg-transparent"
            />
          </div>

          {/* BOTTOM SCRIM */}
          <div className="absolute bottom-0 inset-x-0 bg-gradient-to-t from-black/85 via-black/45 to-transparent p-4 flex items-end justify-between gap-3 z-10">
            <div className="min-w-0 flex-1">
              {isAdmin && (
                <p className="text-xs text-zinc-300 truncate">
                  {liveClock
                    ? `${t.broadcast.slotLabel} ${liveClock.currentSegmentNumber}/${TOTAL_DAILY_BLOCKS} · ${
                        liveClock.currentSlot?.startTimeGtLabel || '12:03:00'
                      }`
                    : t.broadcast.syncingSignal}
                </p>
              )}
              {activeVideo && (
                <p className="text-sm font-semibold text-white truncate mt-0.5">{activeVideo.title}</p>
              )}
            </div>

            <div className="flex items-center gap-1.5 shrink-0">
              <button
                type="button"
                aria-label={muted ? t.broadcast.unmuteAudio : t.broadcast.muteAudio}
                onClick={() => setMuted((m) => !m)}
                className="min-h-[44px] min-w-[44px] rounded-full bg-black/50 hover:bg-black/75 text-white flex items-center justify-center backdrop-blur-sm"
              >
                {muted ? <VolumeX className="w-4 h-4" /> : <Volume2 className="w-4 h-4" />}
              </button>

              {isBubbleMaster && (
                <button
                  type="button"
                  aria-label="Minimizar Tell TV en burbuja"
                  onClick={async () => {
                    try {
                      const result = await startMasterBubble({
                        slot: liveClock?.currentSegmentNumber ? `Turno #${String(liveClock.currentSegmentNumber).padStart(3, '0')}` : 'Sincronizando turno',
                        remaining: formatMMSS(remainingSeconds),
                        instructions: 'INSTRUCCIONES: Mantén Tell TV en la burbuja. Para acceder, elige una de estas dos opciones: 1) Descargar la aplicación. 2) Ingresar a Tell TV desde la web. Cuando haya un video listo, toca la burbuja para volver a Tell TV.',
                      });
                      if (result === 'permission-required') {
                        window.alert('Activa “Mostrar sobre otras aplicaciones” para Tell TV. Después vuelve a Tell TV y pulsa “Burbuja” otra vez.');
                      } else {
                        setBubbleActive(true);
                      }
                    } catch {
                      window.alert('No se pudo iniciar la burbuja. Revisa el permiso de ventanas flotantes de Android.');
                    }
                  }}
                  className="min-h-[44px] min-w-[44px] rounded-full bg-black/50 hover:bg-black/75 text-white text-xs font-semibold px-2"
                >
                  Burbuja
                </button>
              )}
              <button
                type="button"
                data-tour="live-fullscreen-btn"
                aria-label={isFullscreen ? t.broadcast.exitFullscreen : t.broadcast.enterFullscreen}
                onClick={toggleFullscreen}
                className="min-h-[44px] min-w-[44px] rounded-full bg-black/50 hover:bg-black/75 text-white flex items-center justify-center backdrop-blur-sm"
              >
                {isFullscreen ? <Minimize2 className="w-4 h-4" /> : <Maximize2 className="w-4 h-4" />}
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* COMPLEMENTARY OWNER-ONLY PANEL: VIDEO DETAILS + UPLOADER PHOTO + CYCLE INFO */}
      <div className="lg:col-span-7 xl:col-span-7 px-4 py-5 lg:p-0 space-y-5 pb-24 lg:pb-8">
        {fetchError && (
          <div className="rounded-xl border border-amber-500/40 bg-amber-950/30 p-3 text-xs text-amber-200 flex items-center justify-between gap-3">
            <span>{fetchError}</span>
            <button type="button" onClick={() => void syncWithServer()} className="underline shrink-0">
              {t.common.retry}
            </button>
          </div>
        )}

        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 space-y-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-xs font-mono font-semibold text-red-400 inline-flex items-center gap-1.5 uppercase tracking-wider">
              <Lock className="w-3.5 h-3.5" />
              <span>{t.broadcast.privateOwnerBadge}</span>
            </span>
            <span className="text-xs font-mono text-zinc-400 tabular-nums">
              {liveClock
                ? `${t.broadcast.slotLabel} #${String(liveClock.currentSegmentNumber).padStart(3, '0')} / ${TOTAL_DAILY_SEGMENTS}`
                : t.broadcast.syncingSignal}
            </span>
          </div>

          {displayUsername || displayVideoTitle ? (
            <div className="flex items-center gap-3.5 pt-1">
              {displayAvatarUrl && failedAvatarUrl !== displayAvatarUrl ? (
                <img
                  src={displayAvatarUrl}
                  alt={displayUsername || displayVideoTitle}
                  referrerPolicy="no-referrer"
                  onError={() => setFailedAvatarUrl(displayAvatarUrl || null)}
                  className="w-12 h-12 rounded-full object-cover border border-zinc-700 shrink-0"
                />
              ) : (
                <div className="w-12 h-12 rounded-full bg-zinc-800 border border-zinc-700 flex items-center justify-center text-sm font-bold text-white shrink-0">
                  {(displayUsername || 'TT').slice(0, 2).toUpperCase()}
                </div>
              )}
              <div className="min-w-0 flex-1 space-y-0.5">
                <p className="text-base font-display font-bold text-white truncate">
                  {displayVideoTitle || t.broadcast.availableBroadcastSlot}
                </p>
                {displayUsername && (
                  <button
                    type="button"
                    onClick={() => {
                      if (displayOwnerId) onOpenPublicProfile(displayOwnerId);
                    }}
                    className="text-xs text-zinc-400 hover:text-white hover:underline truncate block"
                  >
                    @{displayUsername}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <p className="text-xs text-zinc-400">{t.broadcast.availableBroadcastSlot}</p>
          )}
        </section>

        <section className="rounded-2xl border border-zinc-800 bg-zinc-900/60 p-4 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <h2 className="text-base font-display font-bold text-white">
              {t.broadcast.synchronizedSignalTitle}
            </h2>
            <p className="text-xs text-zinc-400">
              {TOTAL_DAILY_SEGMENTS} {t.broadcast.synchronizedSignalDesc}
            </p>
          </div>
          <button
            type="button"
            onClick={onNavigateToTurnos}
            className="min-h-[44px] px-4 rounded-xl bg-red-600 hover:bg-red-500 text-xs font-semibold text-white whitespace-nowrap shrink-0"
          >
            {t.broadcast.viewAvailableSlots}
          </button>
        </section>
      </div>
    </div>
  );
}
