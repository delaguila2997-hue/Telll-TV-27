import {
  P2P_UNAVAILABLE_BLOCK_MESSAGE,
  type P2pChunkManifest,
  P2pConnectionError,
  type P2pFailureReason,
  type P2pVerifyStage,
  getP2pFailureDiagnostic,
  isValidP2pManifest,
} from '../../shared/p2p';
import { P2pSwarmClient, type ClientP2pTelemetry } from './p2pSwarmClient';

export interface AttachDirectP2pPlayerController {
  getTelemetry: () => ClientP2pTelemetry;
  destroy: () => void;
}

export type PlaybackActiveDeliveryMode = 'p2p_direct' | 'local_seed' | 'mux_hls' | 'http_fallback' | 'blocked';

export interface PlaybackDiagnosticEvent {
  videoId: string;
  stage: P2pVerifyStage;
  reason?: P2pFailureReason;
  elapsedMs: number;
  discoveryMs?: number;
  iceConnectMs?: number;
  downloadTotalMs?: number;
  retries: number;
  hashErrors: number;
  recoveryResult: 'ok' | 'switched_mux' | 'switched_http' | 'failed';
  deliverySource: PlaybackActiveDeliveryMode;
  prefetched: boolean;
  localSeedUsed: boolean;
  roomSize: number;
  seedersCount: number;
  chunksVerified: number;
  chunksTotal: number;
  iceStates?: string[];
  iceGatheringStates?: string[];
  signalingStates?: string[];
  dcStates?: string[];
  iceCandidateCounts?: {
    localHost: number;
    localSrflx: number;
    remoteHost: number;
    remoteSrflx: number;
  };
  iceFailedCount?: number;
  iceCheckingTimeoutCount?: number;
}

export function attachTellTvDirectP2pPlayer(params: {
  videoEl: HTMLVideoElement;
  videoId: string;
  manifest?: P2pChunkManifest;
  signalToken?: string;
  iceServers?: RTCIceServer[];
  initialStartOffsetSeconds?: number;
  fallbackPlaybackUrl?: string;
  muxPlaybackUrl?: string;
  prewarmedSwarm?: P2pSwarmClient | null;
  prewarmedPromise?: Promise<Blob | null> | null;
  localSeedChunks?: ArrayBuffer[] | null;
  p2pAttemptTimeoutMs?: number;
  onDeliveryModeChange?: (mode: PlaybackActiveDeliveryMode) => void;
  onTelemetry?: (telemetry: ClientP2pTelemetry) => void;
  onStageChange?: (stage: P2pVerifyStage) => void;
  onReadyToPlay?: () => void;
  onDiagnostic?: (event: PlaybackDiagnosticEvent) => void;
  onBlocked: (
    message: string,
    reason?: P2pFailureReason,
    diagnosticMessage?: string,
  ) => void;
}): AttachDirectP2pPlayerController {
  const {
    videoEl,
    videoId,
    manifest,
    signalToken,
    iceServers,
    initialStartOffsetSeconds = 0,
    fallbackPlaybackUrl,
    muxPlaybackUrl,
    prewarmedSwarm,
    prewarmedPromise,
    localSeedChunks,
    p2pAttemptTimeoutMs = 4500,
    onDeliveryModeChange,
    onTelemetry,
    onStageChange,
    onReadyToPlay,
    onDiagnostic,
    onBlocked,
  } = params;

  const startedAtMs = Date.now();
  const hasAnyFallback = Boolean(fallbackPlaybackUrl || muxPlaybackUrl);
  let destroyed = false;
  let activeObjectUrl: string | null = null;
  let swarm: P2pSwarmClient | null = null;
  let hlsInstance: { destroy: () => void } | null = null;
  let lastTelemetrySnapshot: ClientP2pTelemetry | null = null;
  let fallbackActive = false;
  let activeDeliveryMode: PlaybackActiveDeliveryMode = 'p2p_direct';
  let p2pCompleted = false;
  let p2pTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
  let httpRetryCount = 0;
  let pendingSeekListener: (() => void) | null = null;
  const usedPrefetch = Boolean(prewarmedSwarm);
  const usedLocalSeed = Boolean(localSeedChunks && localSeedChunks.length > 0);

  const emitDiagnostic = (
    recoveryResult: PlaybackDiagnosticEvent['recoveryResult'],
    deliverySource: PlaybackActiveDeliveryMode,
    reason?: P2pFailureReason,
  ) => {
    if (!onDiagnostic) return;
    const t = swarm ? swarm.getTelemetry() : lastTelemetrySnapshot;
    onDiagnostic({
      videoId,
      stage: t?.stage || (deliverySource === 'blocked' ? 'blocked' : 'ready'),
      reason,
      elapsedMs: Math.max(0, Date.now() - startedAtMs),
      discoveryMs: t?.seedDiscoveryMs,
      iceConnectMs: t?.iceConnectMs,
      downloadTotalMs: t?.downloadTotalMs,
      retries: t?.retriesCount || 0,
      hashErrors: t?.hashErrors || 0,
      recoveryResult,
      deliverySource,
      prefetched: usedPrefetch,
      localSeedUsed: usedLocalSeed,
      roomSize: t?.roomSize ?? (deliverySource === 'local_seed' ? 1 : 0),
      seedersCount: t?.seedersCount ?? (deliverySource === 'local_seed' ? 1 : 0),
      chunksVerified: t?.chunksVerified ?? (deliverySource === 'local_seed' ? localSeedChunks?.length || 0 : 0),
      chunksTotal: t?.chunksTotal || manifest?.chunkCount || 0,
      ...(t?.iceStates ? { iceStates: t.iceStates } : {}),
      ...(t?.iceGatheringStates ? { iceGatheringStates: t.iceGatheringStates } : {}),
      ...(t?.signalingStates ? { signalingStates: t.signalingStates } : {}),
      ...(t?.dcStates ? { dcStates: t.dcStates } : {}),
      ...(t?.iceCandidateCounts ? { iceCandidateCounts: t.iceCandidateCounts } : {}),
      ...(t?.iceFailedCount !== undefined ? { iceFailedCount: t.iceFailedCount } : {}),
      ...(t?.iceCheckingTimeoutCount !== undefined
        ? { iceCheckingTimeoutCount: t.iceCheckingTimeoutCount }
        : {}),
    });
  };

  const clearPendingSeekListener = () => {
    if (pendingSeekListener) {
      videoEl.removeEventListener('loadedmetadata', pendingSeekListener);
      pendingSeekListener = null;
    }
  };

  const attachPendingSeekListener = (offset: number) => {
    clearPendingSeekListener();
    pendingSeekListener = () => {
      pendingSeekListener = null;
      seekAndPlay(offset);
    };
    videoEl.addEventListener('loadedmetadata', pendingSeekListener, { once: true });
  };

  const clearP2pTimer = () => {
    if (p2pTimeoutTimer) {
      clearTimeout(p2pTimeoutTimer);
      p2pTimeoutTimer = null;
    }
  };

  const destroyHls = () => {
    if (hlsInstance) {
      try {
        hlsInstance.destroy();
      } catch {
        // Ignore hls.js destroy error
      }
      hlsInstance = null;
    }
  };

  const destroySwarmCleanly = (reason?: P2pFailureReason) => {
    if (!swarm) return;
    const snap = swarm.getTelemetry();
    lastTelemetrySnapshot = {
      ...snap,
      ...(reason ? { failureReason: reason, blockReason: reason } : {}),
    };
    try {
      swarm.destroy();
    } catch {
      // Ignore swarm destroy error
    }
    swarm = null;
  };

  const revokeMediaImmediately = () => {
    destroyHls();
    try {
      videoEl.pause();
    } catch {
      // Ignore pause error
    }
    try {
      videoEl.removeAttribute('src');
      videoEl.load();
    } catch {
      // Ignore reset error
    }
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {
        // Ignore revoke error
      }
      activeObjectUrl = null;
    }
  };

  const seekAndPlay = (overrideOffset?: number) => {
    if (destroyed) return;
    const desired =
      typeof overrideOffset === 'number' && Number.isFinite(overrideOffset)
        ? overrideOffset
        : initialStartOffsetSeconds;
    if (desired > 0.35 && Number.isFinite(videoEl.duration)) {
      const target = Math.min(Math.max(0, desired), Math.max(0, videoEl.duration - 0.5));
      if (target > 0.25) {
        try {
          videoEl.currentTime = target;
        } catch {
          // Ignore seek error
        }
      }
    }
    void videoEl.play().catch(() => {});
  };

  const onLoadedMetadata = () => {
    seekAndPlay();
  };
  videoEl.addEventListener('loadedmetadata', onLoadedMetadata, { once: true });

  const onVideoError = () => {
    if (destroyed || !fallbackActive) return;
    if (activeDeliveryMode === 'http_fallback' && fallbackPlaybackUrl && httpRetryCount < 1) {
      httpRetryCount += 1;
      const resumeOffset = Number.isFinite(videoEl.currentTime) ? videoEl.currentTime : initialStartOffsetSeconds;
      const retryUrl = `${fallbackPlaybackUrl}${fallbackPlaybackUrl.includes('?') ? '&' : '?'}r=${httpRetryCount}`;
      try {
        videoEl.src = retryUrl;
        attachPendingSeekListener(resumeOffset);
        void videoEl.play().catch(() => {});
        return;
      } catch {
        // Fall through to block handler
      }
    }
    failAndBlock(P2P_UNAVAILABLE_BLOCK_MESSAGE);
  };
  videoEl.addEventListener('error', onVideoError);

  const activateMuxHlsFallback = async (reason?: P2pFailureReason): Promise<boolean> => {
    if (destroyed || fallbackActive || !muxPlaybackUrl) return false;
    fallbackActive = true;
    activeDeliveryMode = 'mux_hls';
    clearP2pTimer();
    const resumeOffset =
      Number.isFinite(videoEl.currentTime) && videoEl.currentTime > 0.5
        ? videoEl.currentTime
        : initialStartOffsetSeconds;
    // STRICT single-download guarantee: tear down P2P completely BEFORE requesting Mux HLS.
    destroySwarmCleanly(reason);
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {
        // Ignore revoke error
      }
      activeObjectUrl = null;
    }
    onDeliveryModeChange?.('mux_hls');

    try {
      const canPlayNative =
        typeof videoEl.canPlayType === 'function' &&
        (videoEl.canPlayType('application/vnd.apple.mpegurl') === 'probably' ||
          videoEl.canPlayType('application/vnd.apple.mpegurl') === 'maybe');
      if (canPlayNative) {
        attachPendingSeekListener(resumeOffset);
        videoEl.src = muxPlaybackUrl;
        onStageChange?.('ready');
        onReadyToPlay?.();
        emitDiagnostic('switched_mux', 'mux_hls', reason);
        return true;
      }

      const hlsMod = await import('hls.js');
      const Hls = hlsMod.default;
      if (destroyed) return false;
      if (!Hls || !Hls.isSupported()) {
        fallbackActive = false;
        return false;
      }
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        maxBufferLength: 20,
      });
      hlsInstance = hls;
      hls.loadSource(muxPlaybackUrl);
      hls.attachMedia(videoEl);
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        if (destroyed) return;
        onStageChange?.('ready');
        onReadyToPlay?.();
        seekAndPlay(resumeOffset);
        emitDiagnostic('switched_mux', 'mux_hls', reason);
      });
      hls.on(Hls.Events.ERROR, (_evt, data) => {
        if (destroyed) return;
        if (data?.fatal) {
          destroyHls();
          fallbackActive = false;
          failAndBlock(P2P_UNAVAILABLE_BLOCK_MESSAGE, reason);
        }
      });
      return true;
    } catch {
      destroyHls();
      fallbackActive = false;
      return false;
    }
  };

  const activateHttpFallback = (reason?: P2pFailureReason) => {
    if (destroyed || fallbackActive || !fallbackPlaybackUrl) return false;
    fallbackActive = true;
    activeDeliveryMode = 'http_fallback';
    clearP2pTimer();
    const resumeOffset =
      Number.isFinite(videoEl.currentTime) && videoEl.currentTime > 0.5
        ? videoEl.currentTime
        : initialStartOffsetSeconds;
    destroySwarmCleanly(reason);
    if (activeObjectUrl) {
      try {
        URL.revokeObjectURL(activeObjectUrl);
      } catch {
        // Ignore revoke error
      }
      activeObjectUrl = null;
    }
    onDeliveryModeChange?.('http_fallback');
    attachPendingSeekListener(resumeOffset);
    videoEl.src = fallbackPlaybackUrl;
    onStageChange?.('ready');
    onReadyToPlay?.();
    if (videoEl.readyState >= 1) {
      seekAndPlay(resumeOffset);
    }
    emitDiagnostic('switched_http', 'http_fallback', reason);
    return true;
  };

  const triggerAvailableFallback = async (reason?: P2pFailureReason): Promise<boolean> => {
    if (destroyed || fallbackActive) return false;
    if (muxPlaybackUrl) {
      const ok = await activateMuxHlsFallback(reason);
      if (ok) return true;
    }
    if (fallbackPlaybackUrl) {
      return activateHttpFallback(reason);
    }
    return false;
  };

  const failAndBlock = (
    msg = P2P_UNAVAILABLE_BLOCK_MESSAGE,
    reason?: P2pFailureReason,
    diagnosticMessage?: string,
  ) => {
    if (destroyed) return;
    if (!fallbackActive && hasAnyFallback) {
      void triggerAvailableFallback(reason).then((switched) => {
        if (!switched && !destroyed) {
          finalizeBlock(msg, reason, diagnosticMessage);
        }
      });
      return;
    }
    finalizeBlock(msg, reason, diagnosticMessage);
  };

  const finalizeBlock = (
    msg = P2P_UNAVAILABLE_BLOCK_MESSAGE,
    reason?: P2pFailureReason,
    diagnosticMessage?: string,
  ) => {
    if (destroyed) return;
    const resolvedDiag =
      diagnosticMessage || (reason ? getP2pFailureDiagnostic(reason) : undefined);
    if (swarm) {
      const snap = swarm.getTelemetry();
      lastTelemetrySnapshot = {
        ...snap,
        mode: 'p2p_blocked',
        stage: 'blocked',
        ...(reason ? { failureReason: reason, blockReason: reason } : {}),
        ...(resolvedDiag ? { diagnosticMessage: resolvedDiag } : {}),
      };
    }
    activeDeliveryMode = 'blocked';
    emitDiagnostic('failed', 'blocked', reason);
    destroyed = true;
    clearP2pTimer();
    clearPendingSeekListener();
    videoEl.removeEventListener('loadedmetadata', onLoadedMetadata);
    videoEl.removeEventListener('error', onVideoError);
    revokeMediaImmediately();
    destroySwarmCleanly(reason);
    onDeliveryModeChange?.('blocked');
    onStageChange?.('blocked');
    onBlocked(msg, reason, resolvedDiag);
  };

  // FAST-PATH 1: Verified local seed on this device (0 ms network wait, zero hairpin WebRTC self-transfer).
  if (localSeedChunks && localSeedChunks.length > 0 && manifest && isValidP2pManifest(manifest)) {
    queueMicrotask(() => {
      if (destroyed) return;
      try {
        const blob = new Blob(localSeedChunks, { type: manifest.mimeType || 'video/mp4' });
        p2pCompleted = true;
        activeDeliveryMode = 'local_seed';
        activeObjectUrl = URL.createObjectURL(blob);
        videoEl.src = activeObjectUrl;
        onDeliveryModeChange?.('local_seed');
        onStageChange?.('ready');
        onReadyToPlay?.();
        emitDiagnostic('ok', 'local_seed');
        if (videoEl.readyState >= 1) {
          seekAndPlay();
        }
      } catch {
        finalizeBlock(P2P_UNAVAILABLE_BLOCK_MESSAGE, 'missing_or_corrupt_chunks');
      }
    });
    return {
      getTelemetry: () => ({
        mode: 'p2p_direct',
        stage: 'ready',
        constraintReason: 'ok',
        connectedPeers: 0,
        verifiedDirectPeers: 0,
        roomSize: 1,
        seedersCount: 1,
        p2pBytesReceived: 0,
        p2pBytesUploaded: 0,
        chunksVerified: localSeedChunks.length,
        chunksTotal: manifest.chunkCount,
        cacheBytes: manifest.totalBytes,
        cacheCapBytes: manifest.totalBytes,
        peerFailures: 0,
        corruptChunksRejected: 0,
        relayCandidatesBlocked: 0,
        chunksRequested: 0,
        chunksReceived: 0,
        retriesCount: 0,
        hashErrors: 0,
        localSeedState: 'AVAILABLE',
        downloadTotalMs: 0,
      }),
      destroy: () => {
        if (destroyed) return;
        destroyed = true;
        clearP2pTimer();
        clearPendingSeekListener();
        videoEl.removeEventListener('loadedmetadata', onLoadedMetadata);
        videoEl.removeEventListener('error', onVideoError);
        revokeMediaImmediately();
      },
    };
  }

  if (!manifest || !isValidP2pManifest(manifest) || !signalToken) {
    queueMicrotask(() => {
      if (destroyed) return;
      if (hasAnyFallback) {
        void triggerAvailableFallback('invalid_manifest').then((switched) => {
          if (!switched && !destroyed) {
            finalizeBlock(
              P2P_UNAVAILABLE_BLOCK_MESSAGE,
              'invalid_manifest',
              getP2pFailureDiagnostic('invalid_manifest'),
            );
          }
        });
        return;
      }
      finalizeBlock(
        P2P_UNAVAILABLE_BLOCK_MESSAGE,
        'invalid_manifest',
        getP2pFailureDiagnostic('invalid_manifest'),
      );
    });
    return {
      getTelemetry: () => ({
        mode: 'p2p_blocked',
        stage: fallbackActive ? 'ready' : 'blocked',
        constraintReason: 'ok',
        connectedPeers: 0,
        verifiedDirectPeers: 0,
        roomSize: 0,
        seedersCount: 0,
        p2pBytesReceived: 0,
        p2pBytesUploaded: 0,
        chunksVerified: 0,
        chunksTotal: 0,
        cacheBytes: 0,
        cacheCapBytes: 0,
        peerFailures: 0,
        corruptChunksRejected: 0,
        relayCandidatesBlocked: 0,
        chunksRequested: 0,
        chunksReceived: 0,
        retriesCount: 0,
        hashErrors: 0,
        localSeedState: 'none',
        failureReason: 'invalid_manifest',
        diagnosticMessage: getP2pFailureDiagnostic('invalid_manifest'),
      }),
      destroy: () => {
        destroyed = true;
        clearP2pTimer();
        clearPendingSeekListener();
        videoEl.removeEventListener('loadedmetadata', onLoadedMetadata);
        videoEl.removeEventListener('error', onVideoError);
        revokeMediaImmediately();
      },
    };
  }

  // FAST-PATH 2: Reuse prewarmed swarm from anticipatory prefetch when videoId & manifest match.
  if (
    prewarmedSwarm &&
    prewarmedSwarm.getVideoId() === videoId &&
    prewarmedSwarm.getManifestHash() === manifest.manifestHash &&
    !prewarmedSwarm.isDisconnected()
  ) {
    swarm = prewarmedSwarm;
    swarm.setOnTelemetry(onTelemetry);
    swarm.setOnStageChange((nextStage) => {
      if (!fallbackActive) onStageChange?.(nextStage);
    });
    swarm.setOnMidPlaybackLoss((reasonMsg, failureReason, diagnosticMessage) => {
      if (p2pCompleted || swarm?.isDownloadComplete()) return;
      failAndBlock(reasonMsg, failureReason, diagnosticMessage);
    });
  } else {
    swarm = new P2pSwarmClient({
      videoId,
      role: 'peer',
      manifest,
      signalToken,
      iceServers,
      onTelemetry,
      onStageChange: (nextStage) => {
        if (!fallbackActive) onStageChange?.(nextStage);
      },
      onMidPlaybackLoss: (reasonMsg, failureReason, diagnosticMessage) => {
        if (p2pCompleted || swarm?.isDownloadComplete()) {
          return;
        }
        failAndBlock(reasonMsg, failureReason, diagnosticMessage);
      },
    });
  }

  if (hasAnyFallback && p2pAttemptTimeoutMs > 0) {
    p2pTimeoutTimer = setTimeout(() => {
      if (!destroyed && !p2pCompleted && !fallbackActive) {
        void triggerAvailableFallback('no_seeders');
      }
    }, p2pAttemptTimeoutMs);
  }

  void (async () => {
    try {
      let blob: Blob | null = null;
      if (usedPrefetch && prewarmedPromise && swarm === prewarmedSwarm) {
        blob = await prewarmedPromise.catch(() => null);
      }
      if (!blob) {
        if (!swarm!.isReadyForTransfer()) {
          await swarm!.connectAndVerify();
        }
        if (destroyed || fallbackActive) return;
        blob = await swarm!.fetchAllChunksDirect();
      }
      if (destroyed || fallbackActive || !blob) return;

      p2pCompleted = true;
      activeDeliveryMode = 'p2p_direct';
      clearP2pTimer();
      activeObjectUrl = URL.createObjectURL(blob);
      videoEl.src = activeObjectUrl;
      swarm!.markPlaybackStarted();
      onDeliveryModeChange?.('p2p_direct');
      onStageChange?.('ready');
      onReadyToPlay?.();
      emitDiagnostic('ok', 'p2p_direct');
      if (videoEl.readyState >= 1) {
        seekAndPlay();
      }
    } catch (err) {
      if (destroyed || fallbackActive) return;
      if (err instanceof P2pConnectionError) {
        failAndBlock(err.message, err.reason, err.diagnosticMessage);
      } else {
        failAndBlock(P2P_UNAVAILABLE_BLOCK_MESSAGE);
      }
    }
  })();

  return {
    getTelemetry: () =>
      swarm
        ? swarm.getTelemetry()
        : lastTelemetrySnapshot ?? {
            mode: 'p2p_blocked',
            stage: fallbackActive ? 'ready' : 'blocked',
            constraintReason: 'ok',
            connectedPeers: 0,
            verifiedDirectPeers: 0,
            roomSize: 0,
            seedersCount: 0,
            p2pBytesReceived: 0,
            p2pBytesUploaded: 0,
            chunksVerified: 0,
            chunksTotal: manifest.chunkCount,
            cacheBytes: 0,
            cacheCapBytes: 0,
            peerFailures: 0,
            corruptChunksRejected: 0,
            relayCandidatesBlocked: 0,
            chunksRequested: 0,
            chunksReceived: 0,
            retriesCount: 0,
            hashErrors: 0,
            localSeedState: 'none',
          },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      clearP2pTimer();
      clearPendingSeekListener();
      videoEl.removeEventListener('loadedmetadata', onLoadedMetadata);
      videoEl.removeEventListener('error', onVideoError);
      revokeMediaImmediately();
      destroySwarmCleanly();
    },
  };
}
