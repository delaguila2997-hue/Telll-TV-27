import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CalendarClock,
  ExternalLink,
  Heart,
  Lock,
  Maximize2,
  Minimize2,
  RefreshCw,
  Trophy,
  Tv,
  Volume2,
  VolumeX,
} from 'lucide-react';
import { apiRequest, fetchDailyRankings } from '../../lib/api';
import { resolveApiUrl } from '../../lib/runtimeConfig';
import { useAuth } from '../../context/AuthContext';
import { useLanguage } from '../../context/LanguageContext';
import { TELLTV_LOGO_SRC } from '../TellTvLogo';
import {
  attachTellTvDirectP2pPlayer,
  type AttachDirectP2pPlayerController,
  type PlaybackDiagnosticEvent,
} from '../../lib/p2p/hlsP2pPlayer';
import { P2pSwarmClient } from '../../lib/p2p/p2pSwarmClient';
import { getSeedVideo, verifyStoredSeedIntegrity } from '../../lib/p2p/p2pSeedStore';
import {
  P2P_UNAVAILABLE_BLOCK_MESSAGE,
  isValidP2pManifest,
  type P2pChunkManifest,
  type P2pFailureReason,
  type P2pVerifyStage,
} from '../../shared/p2p';
import { TRANSLATIONS, type TranslationDictionary } from '../../shared/i18n';
import {
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
  type BroadcastClockState,
} from '../../shared/schedule';
import type {
  DailyWinnerRanking,
  ReservationItem,
  VideoItem,
  VideoLikesSummary,
} from '../../types/telltv';

interface NextVideoPrefetch {
  videoId: string;
  cycleId: string;
  segmentNumber: number;
  startEpochMs: number;
  endEpochMs: number;
  durationSeconds: number;
  mimeType: string;
  p2pManifest: P2pChunkManifest;
  p2pSignalToken: string;
  muxPlaybackUrl?: string;
}

interface LiveScheduleResponse {
  clock: BroadcastClockState;
  ownerOnly?: boolean;
  currentReservation: ReservationItem | null;
  currentVideo: VideoItem | null;
  nextVideo?: NextVideoPrefetch | null;
  likes?: VideoLikesSummary | null;
  dailyPodium?: DailyWinnerRanking | null;
  p2pIceServers?: RTCIceServer[];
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

function getVerifyStageText(
  stage: P2pVerifyStage,
  tr: TranslationDictionary['broadcast'],
): string {
  switch (stage) {
    case 'discovering_peers':
      return tr.p2pStageDiscovering;
    case 'negotiating_webrtc':
      return tr.p2pStageNegotiating;
    case 'verifying_ice_direct':
      return tr.p2pStageIceDirect;
    case 'opening_datachannel':
      return tr.p2pStageOpeningChannel;
    case 'pinging_peer':
      return tr.p2pStagePinging;
    case 'verifying_fragments':
      return tr.p2pStageDownloading;
    case 'signaling':
    default:
      return tr.p2pStageSignaling;
  }
}

export function LiveBroadcastView({
  onOpenPublicProfile,
  onNavigateToTurnos,
}: LiveBroadcastViewProps) {
  const { t } = useLanguage();
  const { authReady, firebaseUser, isAdmin } = useAuth();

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

  const [transitionRanking, setTransitionRanking] = useState<DailyWinnerRanking | null>(null);
  const activeVideoIdRef = useRef<string>('');
  const initialSeekVideoIdRef = useRef<string>('');
  const lastSyncSeekAtRef = useRef<number>(0);
  const lastAutoResumeAtRef = useRef<number>(0);
  const currentOffsetRef = useRef<number>(0);
  const autoRetryCountRef = useRef<number>(0);
  const retryTimerRef = useRef<number | null>(null);
  const playerControllerRef = useRef<AttachDirectP2pPlayerController | null>(null);
  const prefetchRef = useRef<{
    videoId: string;
    manifestHash: string;
    swarm: P2pSwarmClient;
    promise: Promise<Blob | null>;
  } | null>(null);
  const [p2pStage, setP2pStage] = useState<P2pVerifyStage>('idle');
  const [p2pBlockedMessage, setP2pBlockedMessage] = useState<string | null>(null);
  const [p2pBlockedReason, setP2pBlockedReason] = useState<P2pFailureReason | null>(null);

  const reportPlaybackDiagnostic = useCallback(
    (evt: PlaybackDiagnosticEvent, slotId?: string) => {
      try {
        void fetch(resolveApiUrl('/api/p2p/diagnostics'), {
          method: 'POST',
          keepalive: true,
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...evt, slotId }),
        }).catch(() => {});
      } catch {
        // Never interrupt playback for diagnostics
      }
    },
    [],
  );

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
      if (data.dailyPodium) {
        setTransitionRanking(data.dailyPodium);
      }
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

  const activeVideo = liveData?.currentVideo || null;
  const activeVideoId = activeVideo?.videoId || '';
  activeVideoIdRef.current = activeVideoId;
  const activeVideoDuration = activeVideo?.durationSeconds || 0;
  const activeManifest = activeVideo?.p2pManifest;
  const activeManifestHash = activeManifest?.manifestHash || '';
  const activeSignalToken = activeVideo?.p2pSignalToken;
  const activePlaybackUrl = activeVideo?.playbackUrl || '';
  const activePlaybackUrlRef = useRef(activePlaybackUrl);
  activePlaybackUrlRef.current = activePlaybackUrl;
  const activeMuxPlaybackUrl = activeVideo?.muxPlaybackUrl || '';
  const activeMuxPlaybackUrlRef = useRef(activeMuxPlaybackUrl);
  activeMuxPlaybackUrlRef.current = activeMuxPlaybackUrl;
  const nextVideo = liveData?.nextVideo || null;
  const activeIceServers = liveData?.p2pIceServers;
  const activeIceServersKey = useMemo(
    () => (activeIceServers ? JSON.stringify(activeIceServers) : ''),
    [activeIceServers],
  );
  const activeManifestRef = useRef(activeManifest);
  activeManifestRef.current = activeManifest;
  const activeIceServersRef = useRef(activeIceServers);
  activeIceServersRef.current = activeIceServers;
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
      if (prefetchRef.current) {
        prefetchRef.current.swarm.destroy();
        prefetchRef.current = null;
      }
    };
  }, []);

  // Anticipatory prefetch: warm up nextVideo up to 20s before the turn clock hits 0
  useEffect(() => {
    if (!nextVideo || isTransition) {
      return;
    }
    const isHidden = typeof document !== 'undefined' && document.visibilityState === 'hidden';
    if (isHidden) return;
    if (remainingSeconds > 20) return;
    if (
      !nextVideo.videoId ||
      !nextVideo.p2pSignalToken ||
      !isValidP2pManifest(nextVideo.p2pManifest)
    ) {
      return;
    }
    const existing = prefetchRef.current;
    if (
      existing &&
      existing.videoId === nextVideo.videoId &&
      existing.manifestHash === nextVideo.p2pManifest.manifestHash &&
      !existing.swarm.isDisconnected()
    ) {
      return;
    }
    if (existing) {
      existing.swarm.destroy();
      prefetchRef.current = null;
    }
    const warmSwarm = new P2pSwarmClient({
      videoId: nextVideo.videoId,
      role: 'peer',
      manifest: nextVideo.p2pManifest,
      signalToken: nextVideo.p2pSignalToken,
      iceServers: activeIceServersRef.current,
    });
    const warmPromise = (async (): Promise<Blob | null> => {
      try {
        await warmSwarm.connectAndVerify();
        if (warmSwarm.isDisconnected()) return null;
        return await warmSwarm.fetchAllChunksDirect();
      } catch {
        return null;
      }
    })();
    prefetchRef.current = {
      videoId: nextVideo.videoId,
      manifestHash: nextVideo.p2pManifest.manifestHash,
      swarm: warmSwarm,
      promise: warmPromise,
    };
  }, [activeIceServersKey, isTransition, nextVideo, remainingSeconds]);

  useEffect(() => {
    if (!liveClock || remainingSeconds > 0.15) return;
    if (lastBoundarySyncKeyRef.current === activeSegmentKey) return;
    lastBoundarySyncKeyRef.current = activeSegmentKey;
    const hasPrefetchReady = Boolean(
      nextVideo &&
        prefetchRef.current &&
        prefetchRef.current.videoId === nextVideo.videoId,
    );
    // Zero artificial delay when nextVideo is already prefetched; bounded small jitter for cold sync.
    const jitterMs = hasPrefetchReady ? 0 : 150 + Math.floor(Math.random() * 650);
    if (boundarySyncTimerRef.current !== null) {
      window.clearTimeout(boundarySyncTimerRef.current);
    }
    boundarySyncTimerRef.current = window.setTimeout(() => {
      boundarySyncTimerRef.current = null;
      void syncWithServer();
    }, jitterMs);
  }, [activeSegmentKey, liveClock, nextVideo, remainingSeconds, syncWithServer]);

  currentOffsetRef.current = currentOffsetSeconds;

  useEffect(() => {
    const el = videoRef.current;
    if (!el || !activeVideoId || videoEndedEarly || isTransition) {
      setP2pStage('idle');
      setP2pBlockedMessage(null);
      setP2pBlockedReason(null);
      return;
    }

    let cancelled = false;
    setP2pBlockedMessage(null);
    setP2pBlockedReason(null);
    setP2pStage('signaling');
    setVideoBuffering(true);

    const mountPlayer = (localSeedChunks: ArrayBuffer[] | null) => {
      if (cancelled) return;
      // Consume matching prefetched swarm seamlessly (zero duplicate signaling / WebRTC / chunk fetches)
      let prewarmedSwarm: P2pSwarmClient | null = null;
      let prewarmedPromise: Promise<Blob | null> | null = null;
      if (
        !localSeedChunks &&
        prefetchRef.current &&
        prefetchRef.current.videoId === activeVideoId &&
        prefetchRef.current.manifestHash === activeManifestHash &&
        !prefetchRef.current.swarm.isDisconnected()
      ) {
        prewarmedSwarm = prefetchRef.current.swarm;
        prewarmedPromise = prefetchRef.current.promise;
        prefetchRef.current = null;
      }

      const controller = attachTellTvDirectP2pPlayer({
        videoEl: el,
        videoId: activeVideoId,
        manifest: activeManifestRef.current ?? undefined,
        signalToken: activeSignalToken,
        iceServers: activeIceServersRef.current,
        initialStartOffsetSeconds: currentOffsetRef.current,
        fallbackPlaybackUrl: activePlaybackUrlRef.current || undefined,
        muxPlaybackUrl: activeMuxPlaybackUrlRef.current || undefined,
        prewarmedSwarm,
        prewarmedPromise,
        localSeedChunks,
        p2pAttemptTimeoutMs: 4500,
        onStageChange: (nextStage) => {
          setP2pStage(nextStage);
        },
        onReadyToPlay: () => {
          setP2pBlockedMessage(null);
          setP2pBlockedReason(null);
          setVideoError(null);
          setVideoBuffering(false);
          void el.play().catch(() => {});
        },
        onDiagnostic: (diagEvt) => {
          reportPlaybackDiagnostic(diagEvt, activeSegmentKey || undefined);
        },
        onBlocked: (msg, reason, diagnosticMessage) => {
          const isTransient =
            reason === 'no_peers' || reason === 'no_seeders' || reason === 'ws_disconnected';
          if (isTransient && autoRetryCountRef.current < 2) {
            autoRetryCountRef.current += 1;
            setP2pBlockedMessage(null);
            setP2pBlockedReason(null);
            setP2pStage('discovering_peers');
            setVideoBuffering(true);
            if (retryTimerRef.current !== null) {
              window.clearTimeout(retryTimerRef.current);
            }
            retryTimerRef.current = window.setTimeout(() => {
              retryTimerRef.current = null;
              setRetryNonce((n) => n + 1);
            }, 2000);
            return;
          }
          setVideoBuffering(false);
          setP2pStage('blocked');
          setP2pBlockedMessage(msg || P2P_UNAVAILABLE_BLOCK_MESSAGE);
          setP2pBlockedReason(reason || null);
          if (reason || diagnosticMessage) {
            console.error('[TELLTV-PLAYBACK]', {
              reason,
              detail: diagnosticMessage,
              telemetry: controller.getTelemetry(),
            });
          }
        },
      });
      playerControllerRef.current = controller;
    };

    // Fast-path: check if this device already holds the verified seed in IndexedDB
    const currentManifest = activeManifestRef.current;
    if (currentManifest && isValidP2pManifest(currentManifest)) {
      void (async () => {
        let verifiedLocalChunks: ArrayBuffer[] | null = null;
        try {
          const stored = await getSeedVideo(activeVideoId);
          if (stored && stored.chunks.length === currentManifest.chunkCount) {
            const check = await verifyStoredSeedIntegrity(stored, currentManifest, false);
            if (check.valid) {
              verifiedLocalChunks = stored.chunks;
            }
          }
        } catch {
          verifiedLocalChunks = null;
        }
        mountPlayer(verifiedLocalChunks);
      })();
    } else {
      mountPlayer(null);
    }

    return () => {
      cancelled = true;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (playerControllerRef.current) {
        playerControllerRef.current.destroy();
        playerControllerRef.current = null;
      }
    };
  }, [
    activeIceServersKey,
    activeManifestHash,
    activeSegmentKey,
    activeSignalToken,
    activeVideoId,
    isTransition,
    retryNonce,
    videoEndedEarly,
  ]);

  useEffect(() => {
    if (liveClock?.phase !== 'transition' || !liveClock.previousCycleId) return;
    if (transitionRanking && transitionRanking.cycleId === liveClock.previousCycleId) return;
    let cancelled = false;
    void fetchDailyRankings(liveClock.previousCycleId)
      .then((res) => {
        if (!cancelled && res.ranking) {
          setTransitionRanking(res.ranking);
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [liveClock?.phase, liveClock?.previousCycleId, transitionRanking]);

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
      autoRetryCountRef.current = 0;
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      setRetryNonce(0);
      setRetryingSignal(false);
      setVideoEndedEarly(false);
      setVideoError(null);
      setP2pBlockedMessage(null);
      setP2pStage(activeVideoId ? 'signaling' : 'idle');
      setVideoBuffering(Boolean(activeVideoId));
    }
  }, [activeSegmentKey, activeVideoId]);

  const triggerSignalRetry = useCallback(
    async (isManual: boolean) => {
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
        retryTimerRef.current = null;
      }
      if (isManual) {
        autoRetryCountRef.current = 0;
      }
      initialSeekVideoIdRef.current = '';
      setVideoError(null);
      setP2pBlockedMessage(null);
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
  const activeBlockMessage = p2pBlockedMessage || videoError;
  const showBlackFiller = !isTransition && (!activeVideo || videoEndedEarly || Boolean(activeBlockMessage));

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
                  return;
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
              onWaiting={() => setVideoBuffering(true)}
              onPlaying={() => {
                autoRetryCountRef.current = 0;
                setVideoBuffering(false);
                setVideoError(null);
              }}
              onCanPlay={() => {
                setVideoBuffering(false);
                const el = videoRef.current;
                if (!el || currentOffsetRef.current >= activeVideo.durationSeconds) return;
                if (el.paused && p2pStage === 'ready' && !activeBlockMessage) {
                  void el.play().catch(() => {});
                }
              }}
              onCanPlayThrough={() => {
                autoRetryCountRef.current = 0;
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
              onEnded={() => setVideoEndedEarly(true)}
              onError={(e) => {
                if (p2pStage !== 'ready') return;
                if (activePlaybackUrlRef.current) return;
                const el = e.currentTarget;
                console.error('[TELLTV-PLAYBACK-DECODE]', {
                  videoId: activeVideo?.videoId,
                  mimeType: activeVideo?.mimeType,
                  mediaErrorCode: el.error?.code,
                  mediaErrorMessage: el.error?.message,
                  readyState: el.readyState,
                  networkState: el.networkState,
                });
                setVideoBuffering(false);
                setP2pBlockedMessage(P2P_UNAVAILABLE_BLOCK_MESSAGE);
              }}
            />
          )}

          {/* Pure Black Screen when slot is empty, video ended early, P2P blocked, or in transition */}
          {(isTransition || showBlackFiller) && (
            <div className="absolute inset-0 bg-black flex flex-col items-center justify-center p-5 sm:p-8 text-center overflow-y-auto">
              {isTransition ? (
                <div className="w-full max-w-sm space-y-4 py-8">
                  <div className="space-y-1.5">
                    <p className="text-[11px] font-mono text-red-400 tracking-wider">{t.broadcast.cycleTransitionBadge}</p>
                    <h2 className="text-lg sm:text-xl font-display font-bold text-white">
                      {t.broadcast.dailyCloseTitle}
                    </h2>
                    <p className="text-xs text-zinc-400">{t.broadcast.dailyCloseDesc}</p>
                    <p className="text-2xl sm:text-3xl font-mono font-bold text-white tabular-nums pt-1">
                      {formatMMSS(remainingSeconds)}
                    </p>
                  </div>

                  {/* Daily Top-3 Winners Podium */}
                  <div className="rounded-2xl border border-zinc-800 bg-zinc-950/90 p-3.5 text-left space-y-2.5">
                    <div className="flex items-center justify-between gap-2 border-b border-zinc-800 pb-2">
                      <div className="flex items-center gap-2">
                        <Trophy className="w-4 h-4 text-amber-400 shrink-0" />
                        <div>
                          <p className="text-xs font-display font-bold text-white">
                            {t.broadcast.podiumTitle}
                          </p>
                          <p className="text-[10px] text-zinc-400">{t.broadcast.podiumSubtitle}</p>
                        </div>
                      </div>
                      {transitionRanking?.cycleId && (
                        <span className="text-[10px] font-mono text-zinc-500 shrink-0">
                          {transitionRanking.cycleId}
                        </span>
                      )}
                    </div>

                    {transitionRanking && transitionRanking.podium.length > 0 ? (
                      <div className="space-y-2">
                        {transitionRanking.podium.map((entry) => {
                          const medalStyle =
                            entry.medal === 'gold'
                              ? 'border-amber-400/50 bg-amber-500/15 text-amber-300'
                              : entry.medal === 'silver'
                              ? 'border-zinc-300/40 bg-zinc-400/15 text-zinc-200'
                              : 'border-orange-500/40 bg-orange-500/15 text-orange-300';
                          const rankLabel =
                            entry.rank === 1
                              ? t.broadcast.rank1Label
                              : entry.rank === 2
                              ? t.broadcast.rank2Label
                              : t.broadcast.rank3Label;

                          return (
                            <button
                              key={entry.ownerId}
                              type="button"
                              onClick={() => onOpenPublicProfile(entry.ownerId)}
                              className={`w-full rounded-xl border p-2.5 flex items-center justify-between gap-2.5 text-left transition-colors hover:brightness-110 ${medalStyle}`}
                            >
                              <div className="flex items-center gap-2.5 min-w-0">
                                <span className="w-6 h-6 rounded-full bg-black/50 border border-current flex items-center justify-center text-xs font-mono font-bold shrink-0">
                                  {entry.rank}
                                </span>
                                {entry.photoUrl ? (
                                  <img
                                    src={entry.photoUrl}
                                    alt={entry.username}
                                    referrerPolicy="no-referrer"
                                    className="w-8 h-8 rounded-full object-cover border border-white/25 shrink-0"
                                  />
                                ) : (
                                  <div className="w-8 h-8 rounded-full bg-zinc-900 border border-white/20 flex items-center justify-center text-[10px] font-bold text-white shrink-0">
                                    {entry.username.slice(0, 2).toUpperCase()}
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <p className="text-[10px] font-mono uppercase tracking-wider opacity-90">
                                    {rankLabel}
                                  </p>
                                  <p className="text-xs font-semibold text-white truncate">
                                    @{entry.username}
                                  </p>
                                </div>
                              </div>
                              <div className="text-right shrink-0">
                                <p className="text-sm font-mono font-bold text-white tabular-nums inline-flex items-center gap-1">
                                  <Heart className="w-3.5 h-3.5 fill-red-500 text-red-500" />
                                  <span>{entry.totalLikes}</span>
                                </p>
                                <p className="text-[10px] text-zinc-400">
                                  {t.broadcast.podiumLikesLabel}
                                </p>
                              </div>
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <p className="text-xs text-zinc-400 text-center py-3">
                        {t.broadcast.podiumEmpty}
                      </p>
                    )}
                  </div>
                </div>
              ) : activeBlockMessage ? (
                <div
                  data-p2p-failure-reason={p2pBlockedReason || undefined}
                  className="space-y-3.5 max-w-xs px-2"
                >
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
          )}

          {activeVideo && !videoEndedEarly && !isTransition && !activeBlockMessage && (videoBuffering || p2pStage !== 'ready') && (
            <div className="absolute inset-0 bg-black/75 flex items-center justify-center pointer-events-none px-6 text-center">
              <div className="flex flex-col items-center gap-2.5">
                <div className="w-8 h-8 rounded-full border-2 border-zinc-700 border-t-red-500 animate-spin" />
                {(() => {
                  const primaryText = p2pStage !== 'ready' ? t.broadcast.p2pVerifyingTitle : t.broadcast.loadingStream;
                  const secondaryText = p2pStage !== 'ready' ? getVerifyStageText(p2pStage, t.broadcast) : '';
                  return (
                    <>
                      <span className="text-xs font-semibold text-zinc-100">
                        {primaryText}
                      </span>
                      {secondaryText && secondaryText !== primaryText && (
                        <span className="text-[11px] font-mono text-zinc-400">
                          {secondaryText}
                        </span>
                      )}
                    </>
                  );
                })()}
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
