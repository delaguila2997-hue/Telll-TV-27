import {
  DEFAULT_P2P_RESOURCE_LIMITS,
  type P2pChunkManifest,
  P2pConnectionError,
  type P2pFailureReason,
  type P2pResourceLimits,
  P2P_UNAVAILABLE_BLOCK_MESSAGE,
  type P2pVerifyStage,
  type SeedLifecycleState,
  containsRelayIceCandidate,
  decodeChunkSliceFrame,
  encodeChunkSliceFrame,
  extractIceCandidateType,
  getExpectedChunkByteLength,
  getP2pFailureDiagnostic,
  isChunkSliceFrame,
  isValidP2pManifest,
  normalizeHexSha256,
  sanitizeStunOnlyIceServers,
} from '../../shared/p2p';
import {
  DeviceConstraintWatcher,
  evaluateP2pConstraints,
  type P2pConstraintReason,
} from './deviceConstraints';
import { getP2pPreferences, type P2pUserPreferences } from './p2pPreferences';
import { fetchP2pSeedSessions } from '../api';
import { resolveWsSignalUrl } from '../runtimeConfig';
import {
  getSeedVideo,
  markSeedLifecycleState,
  purgeExpiredSeeds,
  verifyStoredSeedIntegrity,
} from './p2pSeedStore';

const DC_LABEL = 'telltv-p2p-chunks';
// Keep framed binary slices safely below the RFC 8831 16 KiB minimum SCTP maxMessageSize
const DC_SLICE_BYTES = 12 * 1024;
const MAX_BUFFERED_AMOUNT_BYTES = 512 * 1024;
const SIGNAL_PING_INTERVAL_MS = 20_000;
const SESSION_SHARED_STORAGE_KEY = 'telltv_p2p_shared_hour_v1';

export type PlayerDeliveryMode = 'p2p_direct' | 'p2p_blocked';

export interface ClientP2pTelemetry {
  mode: PlayerDeliveryMode;
  stage: P2pVerifyStage;
  constraintReason: P2pConstraintReason;
  connectedPeers: number;
  verifiedDirectPeers: number;
  roomSize: number;
  seedersCount: number;
  p2pBytesReceived: number;
  p2pBytesUploaded: number;
  chunksVerified: number;
  chunksTotal: number;
  cacheBytes: number;
  cacheCapBytes: number;
  peerFailures: number;
  corruptChunksRejected: number;
  relayCandidatesBlocked: number;
  seedDiscoveryMs?: number;
  iceConnectMs?: number;
  downloadTotalMs?: number;
  chunksRequested: number;
  chunksReceived: number;
  retriesCount: number;
  hashErrors: number;
  localSeedState?: SeedLifecycleState | 'none';
  lastChunkError?: string;
  sctpMaxMessageSize?: number;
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
  visibilityState?: string;
  failureReason?: P2pFailureReason;
  blockReason?: P2pFailureReason;
  diagnosticMessage?: string;
}

export interface PeerDataChannelLike {
  readyState: string;
  binaryType: string;
  bufferedAmount: number;
  onopen: (() => void) | null;
  onclose: (() => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  send: (data: string | ArrayBuffer | ArrayBufferView) => void;
  close: () => void;
}

export interface PeerConnectionLike {
  iceConnectionState: string;
  iceGatheringState?: string;
  connectionState?: string;
  signalingState?: string;
  sctp?: { maxMessageSize?: number } | null;
  onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null;
  oniceconnectionstatechange: (() => void) | null;
  onicegatheringstatechange?: (() => void) | null;
  onsignalingstatechange?: (() => void) | null;
  onconnectionstatechange?: (() => void) | null;
  ondatachannel: ((ev: { channel: PeerDataChannelLike }) => void) | null;
  createDataChannel: (label: string, init?: RTCDataChannelInit) => PeerDataChannelLike;
  createOffer: () => Promise<RTCSessionDescriptionInit>;
  createAnswer: () => Promise<RTCSessionDescriptionInit>;
  setLocalDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  setRemoteDescription: (desc: RTCSessionDescriptionInit) => Promise<void>;
  addIceCandidate: (cand: RTCIceCandidateInit) => Promise<void>;
  getStats: () => Promise<Iterable<[string, Record<string, unknown>]>>;
  close: () => void;
}

export interface WebSocketLike {
  readyState: number;
  onopen: (() => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: (() => void) | null;
  send: (data: string) => void;
  close: () => void;
}

interface IncomingChunkTransfer {
  requestId: string;
  videoId: string;
  idx: number;
  expectedSize: number;
  receivedBytes: number;
  buffer: Uint8Array;
  receivedIntervals: Array<[number, number]>;
  startedAtMs: number;
  timer: ReturnType<typeof setTimeout>;
  completed: boolean;
}

interface PeerSession {
  peerId: string;
  role: 'seed' | 'peer';
  canSeed: boolean;
  haveChunkCount: number;
  haveChunks: Set<number>;
  pc: PeerConnectionLike;
  dc: PeerDataChannelLike | null;
  polite: boolean;
  makingOffer: boolean;
  ignoreOffer: boolean;
  iceDirectVerified: boolean;
  pingVerified: boolean;
  remoteDescriptionSet: boolean;
  pendingIceCandidates: RTCIceCandidateInit[];
  rttMs: number;
  inFlightRequests: number;
  unresponsiveUntilMs: number;
  iceStartedAtMs: number;
  pendingPing: {
    id: string;
    sentAtMs: number;
    resolve: (ok: boolean) => void;
    timer: ReturnType<typeof setTimeout>;
  } | null;
  incomingTransfers: Map<string, IncomingChunkTransfer>;
  incomingMsgChain: Promise<void>;
  pendingBlobDecodes: number;
  sendChain: Promise<void>;
  cancelledRequestIds: Set<string>;
  badStrikeCount: number;
  lastDataReceivedAtMs: number;
  localHostCandidates: number;
  localSrflxCandidates: number;
  remoteHostCandidates: number;
  remoteSrflxCandidates: number;
  lastIceConnectionState: string;
  lastIceGatheringState: string;
  lastSignalingState: string;
  lastDcState: string;
  closingExpected?: boolean;
}

interface NeighborInfo {
  peerId: string;
  role?: 'seed' | 'peer';
  canSeed?: boolean;
  haveChunkCount?: number;
  manifestHash?: string;
}

type SignalServerMessage =
  | {
      type: 'joined';
      videoId: string;
      peerId: string;
      role?: 'seed' | 'peer';
      roomSize: number;
      seedersCount?: number;
      peers: NeighborInfo[];
      iceServers?: RTCIceServer[];
    }
  | {
      type: 'peer_joined';
      videoId: string;
      peerId: string;
      role?: 'seed' | 'peer';
      canSeed?: boolean;
      haveChunkCount?: number;
      manifestHash?: string;
      roomSize: number;
      seedersCount?: number;
    }
  | {
      type: 'peer_caps';
      videoId: string;
      peerId: string;
      role?: 'seed' | 'peer';
      canSeed?: boolean;
      haveChunkCount?: number;
      manifestHash?: string;
      seedersCount?: number;
    }
  | {
      type: 'peer_left';
      videoId: string;
      peerId: string;
      roomSize: number;
      seedersCount?: number;
    }
  | {
      type: 'signal';
      videoId: string;
      fromPeerId: string;
      data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit } | null;
    }
  | {
      type: 'room_closed';
      videoId: string;
      reason?: string;
    }
  | { type: 'pong'; ts: number }
  | { type: 'error'; code?: string; message?: string };

async function sha256Hex(buffer: ArrayBuffer | Uint8Array): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('WebCrypto SHA-256 no disponible en este dispositivo.');
  }
  let digestInput: BufferSource;
  if (buffer instanceof ArrayBuffer) {
    digestInput = buffer;
  } else if (
    buffer.buffer instanceof ArrayBuffer &&
    buffer.byteOffset === 0 &&
    buffer.byteLength === buffer.buffer.byteLength
  ) {
    digestInput = buffer.buffer;
  } else {
    const copy = new Uint8Array(buffer.byteLength);
    copy.set(buffer);
    digestInput = copy;
  }
  const digest = await crypto.subtle.digest('SHA-256', digestInput);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * Merges [start, end) into sorted disjoint intervals and returns the newly covered unique byte count.
 * Rejects overlapping/duplicate regions from inflating receivedBytes prematurely.
 */
function mergeReceivedInterval(
  intervals: Array<[number, number]>,
  start: number,
  end: number,
): number {
  if (end <= start) return 0;
  let newBytes = end - start;
  let mergedStart = start;
  let mergedEnd = end;
  const next: Array<[number, number]> = [];
  let inserted = false;

  for (const [s, e] of intervals) {
    if (e < mergedStart) {
      next.push([s, e]);
    } else if (s > mergedEnd) {
      if (!inserted) {
        next.push([mergedStart, mergedEnd]);
        inserted = true;
      }
      next.push([s, e]);
    } else {
      const overlapStart = Math.max(s, start);
      const overlapEnd = Math.min(e, end);
      if (overlapEnd > overlapStart) {
        newBytes -= overlapEnd - overlapStart;
      }
      mergedStart = Math.min(mergedStart, s);
      mergedEnd = Math.max(mergedEnd, e);
    }
  }
  if (!inserted) {
    next.push([mergedStart, mergedEnd]);
  }
  intervals.length = 0;
  for (const iv of next) intervals.push(iv);
  return Math.max(0, newBytes);
}

function readHourlySharedBytes(): number {
  if (typeof window === 'undefined') return 0;
  try {
    const raw = window.localStorage.getItem(SESSION_SHARED_STORAGE_KEY);
    if (!raw) return 0;
    const parsed = JSON.parse(raw) as { resetAtMs?: number; bytes?: number };
    if (!parsed.resetAtMs || Date.now() >= parsed.resetAtMs) {
      window.localStorage.removeItem(SESSION_SHARED_STORAGE_KEY);
      return 0;
    }
    return Math.max(0, Number(parsed.bytes || 0) || 0);
  } catch {
    return 0;
  }
}

function addHourlySharedBytes(delta: number): number {
  if (typeof window === 'undefined' || delta <= 0) return readHourlySharedBytes();
  try {
    const now = Date.now();
    const raw = window.localStorage.getItem(SESSION_SHARED_STORAGE_KEY);
    let resetAtMs = now + 60 * 60 * 1000;
    let bytes = 0;
    if (raw) {
      const parsed = JSON.parse(raw) as { resetAtMs?: number; bytes?: number };
      if (parsed.resetAtMs && now < parsed.resetAtMs) {
        resetAtMs = parsed.resetAtMs;
        bytes = Math.max(0, Number(parsed.bytes || 0) || 0);
      }
    }
    bytes += delta;
    window.localStorage.setItem(SESSION_SHARED_STORAGE_KEY, JSON.stringify({ resetAtMs, bytes }));
    return bytes;
  } catch {
    return 0;
  }
}

export interface P2pSwarmClientOptions {
  videoId: string;
  role: 'seed' | 'peer';
  manifest: P2pChunkManifest;
  signalToken: string;
  iceServers?: RTCIceServer[];
  initialChunks?: Map<number, ArrayBuffer> | ArrayBuffer[];
  limits?: Partial<P2pResourceLimits>;
  onTelemetry?: (telemetry: ClientP2pTelemetry) => void;
  onStageChange?: (stage: P2pVerifyStage) => void;
  onMidPlaybackLoss?: (
    reason: string,
    failureReason?: P2pFailureReason,
    diagnosticMessage?: string,
  ) => void;
  onSignalDisconnect?: () => void;
  createPeerConnection?: (config: RTCConfiguration) => PeerConnectionLike;
  createWebSocket?: (url: string) => WebSocketLike;
  signalUrl?: string;
}

export class P2pSwarmClient {
  private readonly videoId: string;
  private readonly role: 'seed' | 'peer';
  private readonly manifest: P2pChunkManifest;
  private readonly signalToken: string;
  private readonly limits: P2pResourceLimits;
  private readonly prefs: P2pUserPreferences;
  private readonly constraintWatcher: DeviceConstraintWatcher;

  private readonly peers = new Map<string, PeerSession>();
  private readonly bannedPeers = new Set<string>();
  private readonly chunkCache = new Map<number, ArrayBuffer>();
  private readonly inFlightChunks = new Map<number, Promise<ArrayBuffer>>();
  private readonly peerPendingRequests = new Map<
    string,
    {
      idx: number;
      peerId: string;
      startedAtMs: number;
      resolve: (buf: ArrayBuffer) => void;
      reject: (err: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();

  private ws: WebSocketLike | null = null;
  private signalPingTimer: ReturnType<typeof setInterval> | null = null;
  private peerLivenessTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectGraceTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private selfPeerId = '';
  private roomSize = 0;
  private seedersCount = 0;
  private iceServers: RTCIceServer[] = [];
  private stage: P2pVerifyStage = 'idle';

  private playbackStarted = false;
  private downloadComplete = false;
  private cacheBytes = 0;
  private p2pBytesReceived = 0;
  private p2pBytesUploaded = 0;
  private peerFailures = 0;
  private corruptChunksRejected = 0;
  private relayCandidatesBlocked = 0;
  private iceFailedCount = 0;
  private iceCheckingTimeoutCount = 0;
  private dcClosedCount = 0;
  private wsDisconnected = false;
  private neighborAttemptedCount = 0;
  private localHostCandidatesTotal = 0;
  private localSrflxCandidatesTotal = 0;
  private remoteHostCandidatesTotal = 0;
  private remoteSrflxCandidatesTotal = 0;
  private lastIceSnapshot: {
    iceStates: string[];
    iceGatheringStates: string[];
    signalingStates: string[];
    dcStates: string[];
  } | null = null;
  private lastFailureReason: P2pFailureReason | undefined;
  private lastDiagnosticMessage: string | undefined;

  private seedDiscoveryStartedAtMs = 0;
  private seedDiscoveryMs: number | undefined;
  private iceConnectMs: number | undefined;
  private downloadTotalMs: number | undefined;
  private chunksRequested = 0;
  private chunksReceived = 0;
  private retriesCount = 0;
  private hashErrors = 0;
  private localSeedState: SeedLifecycleState | 'none' = 'none';
  private lastChunkError: string | undefined;

  private uploadWindowStartMs = Date.now();
  private uploadWindowBytes = 0;
  private lastManifestStatusSentAtMs = 0;
  private chunksSinceLastManifestStatus = 0;

  private readyWaiters: Array<{
    resolve: (ok: boolean) => void;
    reject: (err: Error) => void;
  }> = [];

  constructor(private readonly options: P2pSwarmClientOptions) {
    this.videoId = options.videoId;
    this.role = options.role;
    this.manifest = options.manifest;
    this.signalToken = options.signalToken;
    this.limits = { ...DEFAULT_P2P_RESOURCE_LIMITS, ...(options.limits || {}) };
    this.prefs = getP2pPreferences();
    this.iceServers = sanitizeStunOnlyIceServers(options.iceServers || []);

    if (Array.isArray(options.initialChunks)) {
      options.initialChunks.forEach((ab, idx) => {
        if (ab && ab.byteLength > 0) {
          this.chunkCache.set(idx, ab);
          this.cacheBytes += ab.byteLength;
        }
      });
    } else if (options.initialChunks instanceof Map) {
      for (const [idx, ab] of options.initialChunks.entries()) {
        if (ab && ab.byteLength > 0) {
          this.chunkCache.set(idx, ab);
          this.cacheBytes += ab.byteLength;
        }
      }
    }

    this.constraintWatcher = new DeviceConstraintWatcher(() => {
      this.emitTelemetry();
    });
  }

  private setStage(next: P2pVerifyStage): void {
    if (this.stage === next) return;
    this.stage = next;
    this.options.onStageChange?.(next);
    this.emitTelemetry();
  }

  public getVerifiedDirectPeerCount(): number {
    let cnt = 0;
    for (const peer of this.peers.values()) {
      if (
        peer.iceDirectVerified &&
        peer.pingVerified &&
        peer.dc &&
        peer.dc.readyState === 'open'
      ) {
        cnt += 1;
      }
    }
    return cnt;
  }

  public getTelemetry(): ClientP2pTelemetry {
    const evalRes = this.getConstraintStatus();
    const verifiedDirectPeers = this.getVerifiedDirectPeerCount();
    let connectedPeers = 0;
    for (const p of this.peers.values()) {
      if (p.dc?.readyState === 'open') connectedPeers += 1;
    }
    let sctpMaxMessageSize: number | undefined;
    const iceStates: string[] = [];
    const iceGatheringStates: string[] = [];
    const signalingStates: string[] = [];
    const dcStates: string[] = [];
    for (const p of this.peers.values()) {
      const iceSt = p.pc?.iceConnectionState || p.lastIceConnectionState;
      const gathSt = p.pc?.iceGatheringState || p.lastIceGatheringState;
      const sigSt = p.pc?.signalingState || p.lastSignalingState;
      const dcSt = p.dc?.readyState || p.lastDcState;
      if (iceSt) iceStates.push(iceSt);
      if (gathSt) iceGatheringStates.push(gathSt);
      if (sigSt) signalingStates.push(sigSt);
      if (dcSt) dcStates.push(dcSt);
      const maxMsg = p.pc?.sctp?.maxMessageSize;
      if (typeof maxMsg === 'number' && Number.isFinite(maxMsg) && maxMsg > 0) {
        sctpMaxMessageSize =
          sctpMaxMessageSize === undefined ? maxMsg : Math.min(sctpMaxMessageSize, maxMsg);
      }
    }
    const effectiveIceStates =
      iceStates.length > 0 ? iceStates : this.lastIceSnapshot?.iceStates || [];
    const effectiveGatheringStates =
      iceGatheringStates.length > 0
        ? iceGatheringStates
        : this.lastIceSnapshot?.iceGatheringStates || [];
    const effectiveSignalingStates =
      signalingStates.length > 0
        ? signalingStates
        : this.lastIceSnapshot?.signalingStates || [];
    const effectiveDcStates =
      dcStates.length > 0 ? dcStates : this.lastIceSnapshot?.dcStates || [];
    const visibilityState =
      typeof document !== 'undefined' ? document.visibilityState : undefined;
    return {
      mode: this.stage === 'blocked' ? 'p2p_blocked' : 'p2p_direct',
      stage: this.stage,
      constraintReason: evalRes.reason,
      connectedPeers,
      verifiedDirectPeers,
      roomSize: this.roomSize,
      seedersCount: this.seedersCount,
      p2pBytesReceived: this.p2pBytesReceived,
      p2pBytesUploaded: this.p2pBytesUploaded,
      chunksVerified: this.chunkCache.size,
      chunksTotal: this.manifest.chunkCount,
      cacheBytes: this.cacheBytes,
      cacheCapBytes: this.limits.maxCacheBytes,
      peerFailures: this.peerFailures,
      corruptChunksRejected: this.corruptChunksRejected,
      relayCandidatesBlocked: this.relayCandidatesBlocked,
      ...(this.seedDiscoveryMs !== undefined ? { seedDiscoveryMs: this.seedDiscoveryMs } : {}),
      ...(this.iceConnectMs !== undefined ? { iceConnectMs: this.iceConnectMs } : {}),
      ...(this.downloadTotalMs !== undefined ? { downloadTotalMs: this.downloadTotalMs } : {}),
      chunksRequested: this.chunksRequested,
      chunksReceived: this.chunksReceived,
      retriesCount: this.retriesCount,
      hashErrors: this.hashErrors,
      localSeedState: this.localSeedState,
      ...(this.lastChunkError ? { lastChunkError: this.lastChunkError } : {}),
      ...(sctpMaxMessageSize !== undefined ? { sctpMaxMessageSize } : {}),
      ...(effectiveIceStates.length > 0 ? { iceStates: effectiveIceStates } : {}),
      ...(effectiveGatheringStates.length > 0
        ? { iceGatheringStates: effectiveGatheringStates }
        : {}),
      ...(effectiveSignalingStates.length > 0 ? { signalingStates: effectiveSignalingStates } : {}),
      ...(effectiveDcStates.length > 0 ? { dcStates: effectiveDcStates } : {}),
      iceCandidateCounts: {
        localHost: this.localHostCandidatesTotal,
        localSrflx: this.localSrflxCandidatesTotal,
        remoteHost: this.remoteHostCandidatesTotal,
        remoteSrflx: this.remoteSrflxCandidatesTotal,
      },
      iceFailedCount: this.iceFailedCount,
      iceCheckingTimeoutCount: this.iceCheckingTimeoutCount,
      ...(visibilityState ? { visibilityState } : {}),
      ...(this.lastFailureReason ? { failureReason: this.lastFailureReason } : {}),
      ...(this.stage === 'blocked' && this.lastFailureReason
        ? { blockReason: this.lastFailureReason }
        : {}),
      ...(this.lastDiagnosticMessage ? { diagnosticMessage: this.lastDiagnosticMessage } : {}),
    };
  }

  private recordFailure(reason: P2pFailureReason, detail?: string): P2pConnectionError {
    const diag = detail || getP2pFailureDiagnostic(reason);
    this.lastFailureReason = reason;
    this.lastDiagnosticMessage = diag;
    return new P2pConnectionError(reason, diag, P2P_UNAVAILABLE_BLOCK_MESSAGE);
  }

  private buildSafeIceSummary(): string {
    const iceStates =
      Array.from(this.peers.values())
        .map((p) => p.pc?.iceConnectionState || p.lastIceConnectionState)
        .filter(Boolean)
        .join(',') ||
      (this.lastIceSnapshot?.iceStates || []).join(',') ||
      'none';
    const gatherStates =
      Array.from(this.peers.values())
        .map((p) => p.pc?.iceGatheringState || p.lastIceGatheringState)
        .filter(Boolean)
        .join(',') ||
      (this.lastIceSnapshot?.iceGatheringStates || []).join(',') ||
      'none';
    const sigStates =
      Array.from(this.peers.values())
        .map((p) => p.pc?.signalingState || p.lastSignalingState)
        .filter(Boolean)
        .join(',') ||
      (this.lastIceSnapshot?.signalingStates || []).join(',') ||
      'none';
    return `ice=[${iceStates}] gathering=[${gatherStates}] signaling=[${sigStates}] candidates(localHost=${this.localHostCandidatesTotal},localSrflx=${this.localSrflxCandidatesTotal},remoteHost=${this.remoteHostCandidatesTotal},remoteSrflx=${this.remoteSrflxCandidatesTotal})`;
  }

  private capturePeerIceSnapshot(peer: PeerSession): void {
    const iceState = peer.pc?.iceConnectionState || peer.lastIceConnectionState || '';
    const gatherState = peer.pc?.iceGatheringState || peer.lastIceGatheringState || '';
    const sigState = peer.pc?.signalingState || peer.lastSignalingState || '';
    const dcState = peer.dc?.readyState || peer.lastDcState || '';
    peer.lastIceConnectionState = iceState;
    peer.lastIceGatheringState = gatherState;
    peer.lastSignalingState = sigState;
    peer.lastDcState = dcState;
    this.lastIceSnapshot = {
      iceStates: iceState ? [iceState] : [],
      iceGatheringStates: gatherState ? [gatherState] : [],
      signalingStates: sigState ? [sigState] : [],
      dcStates: dcState ? [dcState] : [],
    };
  }

  private diagnoseConnectFailure(): P2pConnectionError {
    if (this.wsDisconnected) {
      return this.recordFailure('ws_disconnected');
    }
    if (this.relayCandidatesBlocked > 0 && this.getVerifiedDirectPeerCount() === 0) {
      return this.recordFailure('relay_forbidden');
    }
    if (this.dcClosedCount > 0 && this.iceFailedCount === 0) {
      return this.recordFailure('datachannel_closed');
    }
    if (this.iceFailedCount > 0) {
      return this.recordFailure(
        'ice_failed',
        `${getP2pFailureDiagnostic('ice_failed')} ${this.buildSafeIceSummary()}`,
      );
    }
    if (this.roomSize <= 1 && this.neighborAttemptedCount === 0) {
      return this.recordFailure('no_peers');
    }
    if (this.seedersCount === 0) {
      return this.recordFailure('no_seeders');
    }
    if (this.neighborAttemptedCount > 0) {
      this.iceCheckingTimeoutCount += 1;
      return this.recordFailure(
        'ice_timeout_checking',
        `${getP2pFailureDiagnostic('ice_timeout_checking')} ${this.buildSafeIceSummary()}`,
      );
    }
    return this.recordFailure('no_seeders');
  }

  private diagnoseTransferFailure(): P2pConnectionError {
    if (this.wsDisconnected) {
      return this.recordFailure('ws_disconnected');
    }
    if (this.corruptChunksRejected > 0) {
      return this.recordFailure('missing_or_corrupt_chunks');
    }
    if (this.relayCandidatesBlocked > 0 && this.getVerifiedDirectPeerCount() === 0) {
      return this.recordFailure('relay_forbidden');
    }
    if (this.dcClosedCount > 0 && this.getVerifiedDirectPeerCount() === 0) {
      return this.recordFailure('datachannel_closed');
    }
    if (this.seedersCount === 0 && this.getVerifiedDirectPeerCount() === 0) {
      return this.recordFailure('no_seeders');
    }
    if (this.getVerifiedDirectPeerCount() === 0) {
      if (this.iceFailedCount > 0) {
        return this.recordFailure(
          'ice_failed',
          `${getP2pFailureDiagnostic('ice_failed')} ${this.buildSafeIceSummary()}`,
        );
      }
      const anyChecking = Array.from(this.peers.values()).some(
        (p) => (p.pc?.iceConnectionState || p.lastIceConnectionState) === 'checking',
      );
      if (anyChecking) {
        this.iceCheckingTimeoutCount += 1;
        return this.recordFailure(
          'ice_timeout_checking',
          `${getP2pFailureDiagnostic('ice_timeout_checking')} ${this.buildSafeIceSummary()}`,
        );
      }
      return this.recordFailure('datachannel_closed');
    }
    const detailSuffix = this.lastChunkError ? ` (${this.lastChunkError})` : '';
    return this.recordFailure(
      'datachannel_closed',
      `Transferencia interrumpida o agotada por tiempo de espera sin errores de integridad SHA-256.${detailSuffix}`,
    );
  }

  private hasVerifiedChunkSource(): boolean {
    for (const peer of this.peers.values()) {
      if (this.bannedPeers.has(peer.peerId)) continue;
      if (!peer.iceDirectVerified || !peer.pingVerified) continue;
      if (!peer.dc || peer.dc.readyState !== 'open') continue;
      if (peer.haveChunks.size > 0 || (peer.canSeed && peer.haveChunkCount > 0)) {
        return true;
      }
    }
    return false;
  }

  private emitTelemetry(): void {
    if (this.destroyed) return;
    this.options.onTelemetry?.(this.getTelemetry());
  }

  private getConstraintStatus() {
    const snapshot = this.constraintWatcher.getSnapshot();
    const webrtcSupported =
      snapshot.webrtcSupported || typeof this.options.createPeerConnection === 'function';
    return evaluateP2pConstraints({
      prefs: this.prefs,
      runtime: { ...snapshot, webrtcSupported },
      uploadedBytesThisHour: readHourlySharedBytes(),
    });
  }

  public markPlaybackStarted(): void {
    this.playbackStarted = true;
  }

  public isDownloadComplete(): boolean {
    return this.downloadComplete && this.hasAllChunks();
  }

  public isDisconnected(): boolean {
    return this.destroyed || this.wsDisconnected;
  }

  public hasAllChunks(): boolean {
    return this.chunkCache.size >= this.manifest.chunkCount;
  }

  public getVideoId(): string {
    return this.videoId;
  }

  public getManifestHash(): string {
    return this.manifest.manifestHash;
  }

  public getVerifiedChunkCount(): number {
    return this.chunkCache.size;
  }

  public isReadyForTransfer(): boolean {
    return !this.destroyed && (this.downloadComplete || this.hasVerifiedChunkSource());
  }

  public getVerifiedChunk(idx: number): ArrayBuffer | undefined {
    return this.chunkCache.get(idx);
  }

  public setOnMidPlaybackLoss(
    cb:
      | ((
          reason: string,
          failureReason?: P2pFailureReason,
          diagnosticMessage?: string,
        ) => void)
      | undefined,
  ): void {
    this.options.onMidPlaybackLoss = cb;
  }

  public setOnStageChange(cb: ((stage: P2pVerifyStage) => void) | undefined): void {
    this.options.onStageChange = cb;
  }

  public setOnTelemetry(cb: ((telemetry: ClientP2pTelemetry) => void) | undefined): void {
    this.options.onTelemetry = cb;
  }

  public async connectAndVerify(): Promise<void> {
    if (this.destroyed) {
      throw this.recordFailure('ws_disconnected', 'Cliente P2P detenido antes de conectar.');
    }
    if (!isValidP2pManifest(this.manifest)) {
      this.setStage('blocked');
      throw this.recordFailure('invalid_manifest');
    }

    const evalRes = this.getConstraintStatus();
    if (!evalRes.canReceiveP2p) {
      this.setStage('blocked');
      throw this.recordFailure('webrtc_unsupported');
    }

    this.lastFailureReason = undefined;
    this.lastDiagnosticMessage = undefined;
    this.iceFailedCount = 0;
    this.iceCheckingTimeoutCount = 0;
    this.dcClosedCount = 0;
    this.wsDisconnected = false;
    this.neighborAttemptedCount = 0;
    this.localHostCandidatesTotal = 0;
    this.localSrflxCandidatesTotal = 0;
    this.remoteHostCandidatesTotal = 0;
    this.remoteSrflxCandidatesTotal = 0;
    this.lastIceSnapshot = null;

    this.seedDiscoveryStartedAtMs = Date.now();
    this.localSeedState = this.role === 'seed' ? 'VERIFIED' : 'none';
    this.setStage('signaling');
    await this.openSignalingSocket();

    if (this.role === 'seed') {
      if (this.chunkCache.size < this.manifest.chunkCount) {
        this.localSeedState = 'none';
        this.setStage('blocked');
        throw this.recordFailure(
          'missing_or_corrupt_chunks',
          `Semilla incompleta (${this.chunkCache.size}/${this.manifest.chunkCount} fragmentos).`,
        );
      }
      this.localSeedState = 'AVAILABLE';
      this.seedDiscoveryMs = Math.max(0, Date.now() - this.seedDiscoveryStartedAtMs);
      this.setStage('ready');
      this.startPeerLivenessLoop();
      return;
    }

    // Viewer: require >= 1 verified direct peer (STUN/host ICE + open DataChannel + ping/pong)
    if (this.hasVerifiedChunkSource()) {
      this.seedDiscoveryMs = Math.max(0, Date.now() - this.seedDiscoveryStartedAtMs);
      this.setStage('verifying_fragments');
      this.startPeerLivenessLoop();
      return;
    }

    this.setStage('discovering_peers');
    const ok = await new Promise<boolean>((resolve, reject) => {
      const timeout = setTimeout(() => {
        resolve(this.hasVerifiedChunkSource());
      }, this.limits.peerConnectTimeoutMs);
      this.readyWaiters.push({
        resolve: (val) => {
          clearTimeout(timeout);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timeout);
          reject(err);
        },
      });
    });

    if (!ok || this.destroyed || !this.hasVerifiedChunkSource()) {
      this.setStage('blocked');
      throw this.diagnoseConnectFailure();
    }
    this.seedDiscoveryMs = Math.max(0, Date.now() - this.seedDiscoveryStartedAtMs);
    this.setStage('verifying_fragments');
    this.startPeerLivenessLoop();
  }

  public async fetchAllChunksDirect(
    onChunkVerified?: (verifiedCount: number, totalCount: number) => void,
    opts?: { verifyFullFileHash?: boolean },
  ): Promise<Blob> {
    const startedAtMs = Date.now();
    const total = this.manifest.chunkCount;
    const concurrency = Math.max(1, Math.min(this.limits.maxConcurrentChunkRequests, total));
    let nextIdx = 0;
    let firstError: unknown = null;

    const worker = async (): Promise<void> => {
      while (!this.destroyed && firstError === null) {
        const idx = nextIdx++;
        if (idx >= total) return;
        try {
          await this.fetchChunkWithRetry(idx);
          onChunkVerified?.(this.chunkCache.size, total);
        } catch (err) {
          if (firstError === null) firstError = err;
          return;
        }
      }
    };

    await Promise.all(Array.from({ length: concurrency }, () => worker()));
    if (firstError !== null) {
      throw firstError;
    }
    if (this.destroyed || this.chunkCache.size < total) {
      throw this.diagnoseTransferFailure();
    }

    const orderedBuffers: ArrayBuffer[] = [];
    let totalAccumulated = 0;
    for (let i = 0; i < total; i += 1) {
      const buf = this.chunkCache.get(i);
      const expectedLen = getExpectedChunkByteLength(this.manifest, i);
      if (!buf || buf.byteLength !== expectedLen) {
        throw this.recordFailure('missing_or_corrupt_chunks');
      }
      orderedBuffers.push(buf);
      totalAccumulated += buf.byteLength;
    }

    if (totalAccumulated !== this.manifest.totalBytes) {
      throw this.recordFailure(
        'missing_or_corrupt_chunks',
        `Tamaño reconstruido inválido (${totalAccumulated}/${this.manifest.totalBytes} B).`,
      );
    }

    // Every individual 128 KiB chunk was already SHA-256 verified against manifest.chunkHashes[]
    // upon receipt in finalizeIncomingChunk(). Skip the redundant full-file 40 MiB Uint8Array copy
    // and full-file re-hash by default to cut startup latency and peak mobile RAM in half.
    const expectedFileHash = normalizeHexSha256(this.manifest.fileHash);
    if (opts?.verifyFullFileHash && expectedFileHash) {
      const merged = new Uint8Array(totalAccumulated);
      let off = 0;
      for (const buf of orderedBuffers) {
        merged.set(new Uint8Array(buf), off);
        off += buf.byteLength;
      }
      const actualFileHash = await sha256Hex(merged);
      if (actualFileHash !== expectedFileHash) {
        this.hashErrors += 1;
        this.corruptChunksRejected += 1;
        throw this.recordFailure(
          'missing_or_corrupt_chunks',
          'El hash SHA-256 del archivo reconstruido no coincide con el manifiesto.',
        );
      }
    }

    this.clearReconnectGraceTimer();
    this.downloadComplete = true;
    this.localSeedState = 'VERIFIED';
    this.downloadTotalMs = Math.max(0, Date.now() - startedAtMs);
    this.setStage('ready');
    this.playbackStarted = true;
    return new Blob(orderedBuffers, { type: this.manifest.mimeType || 'video/mp4' });
  }

  public async fetchChunkWithRetry(idx: number): Promise<ArrayBuffer> {
    const cached = this.chunkCache.get(idx);
    if (cached) return cached;

    const existing = this.inFlightChunks.get(idx);
    if (existing) return existing;

    const promise = (async (): Promise<ArrayBuffer> => {
      const startedWaitAtMs = Date.now();
      const maxGraceMs = Math.max(400, this.limits.reconnectGraceMs);
      let attempts = 0;
      const maxAttempts = 6;
      let sawMissOrCorrupt = false;
      let noSourceSinceMs: number | null = null;

      while (attempts < maxAttempts && !this.destroyed) {
        const candidatePeers = this.pickPeersForChunk(idx);
        if (candidatePeers.length === 0) {
          // If a verified peer DOES have this chunk but all its request slots are currently saturated,
          // wait for a slot to free up without falsely entering 'reconnecting' or expiring reconnectGraceMs.
          if (this.hasEligibleChunkPeer(idx)) {
            noSourceSinceMs = null;
            if (this.stage === 'reconnecting' && !this.downloadComplete) {
              this.setStage('verifying_fragments');
            }
            await new Promise((r) => setTimeout(r, 50));
            continue;
          }
          if (noSourceSinceMs === null) {
            noSourceSinceMs = Date.now();
            if (this.stage !== 'blocked' && !this.downloadComplete) {
              this.setStage('reconnecting');
            }
          }
          if (Date.now() - noSourceSinceMs >= maxGraceMs || Date.now() - startedWaitAtMs >= maxGraceMs + this.limits.fragmentTimeoutMs * 2) {
            this.lastChunkError = `no_candidate_peer chunk#${idx}`;
            break;
          }
          await new Promise((r) => setTimeout(r, 150));
          continue;
        }
        noSourceSinceMs = null;
        if (this.stage === 'reconnecting' && !this.downloadComplete) {
          this.setStage('verifying_fragments');
        }
        attempts += 1;
        if (attempts > 1) {
          this.retriesCount += 1;
          // If the only available peer is cooling down after timeout/busy, wait briefly so its DC drains
          if (candidatePeers[0].unresponsiveUntilMs > Date.now()) {
            const backoffMs = Math.min(1_000, 200 * attempts);
            await new Promise((r) => setTimeout(r, backoffMs));
            if (this.destroyed) break;
          }
        }
        const chosen = candidatePeers[0];
        try {
          this.chunksRequested += 1;
          const buf = await this.requestChunkFromPeer(chosen, idx);
          return buf;
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err || 'unknown');
          this.lastChunkError = `chunk#${idx}: ${errMsg.slice(0, 140)}`;
          if (errMsg.includes('SHA-256')) {
            // Already counted in finalizeIncomingChunk(); avoid double-counting hashErrors.
            sawMissOrCorrupt = true;
          } else if (errMsg.includes('no tiene el fragmento')) {
            sawMissOrCorrupt = true;
            chosen.haveChunks.delete(idx);
            chosen.haveChunkCount = chosen.haveChunks.size;
          } else {
            // Temporarily cool down unresponsive peer so alternate peers are chosen immediately
            chosen.unresponsiveUntilMs = Date.now() + 1_500;
          }
          this.peerFailures += 1;
          this.emitTelemetry();
        }
      }

      const typedErr = sawMissOrCorrupt
        ? this.recordFailure('missing_or_corrupt_chunks')
        : this.diagnoseTransferFailure();
      if (!this.isDownloadComplete()) {
        this.setStage('blocked');
        this.options.onMidPlaybackLoss?.(
          P2P_UNAVAILABLE_BLOCK_MESSAGE,
          typedErr.reason,
          typedErr.diagnosticMessage,
        );
      }
      throw typedErr;
    })();

    this.inFlightChunks.set(idx, promise);
    try {
      return await promise;
    } finally {
      this.inFlightChunks.delete(idx);
    }
  }

  private peerHasChunk(peer: PeerSession, idx: number): boolean {
    return (
      peer.haveChunks.has(idx) ||
      (peer.role === 'seed' && peer.canSeed && peer.haveChunkCount >= this.manifest.chunkCount)
    );
  }

  private isPeerTransferReady(peer: PeerSession): boolean {
    if (this.destroyed || this.bannedPeers.has(peer.peerId)) return false;
    if (!peer.iceDirectVerified || !peer.pingVerified) return false;
    const iceState = String(peer.pc?.iceConnectionState || '').toLowerCase();
    if (iceState === 'failed' || iceState === 'closed' || iceState === 'disconnected') return false;
    if (!peer.dc || peer.dc.readyState !== 'open') return false;
    return true;
  }

  private hasEligibleChunkPeer(idx: number): boolean {
    for (const peer of this.peers.values()) {
      if (!this.isPeerTransferReady(peer)) continue;
      if (this.peerHasChunk(peer, idx)) return true;
    }
    return false;
  }

  private pickPeersForChunk(idx: number): PeerSession[] {
    const now = Date.now();
    const ready: PeerSession[] = [];
    const coolingDown: PeerSession[] = [];
    for (const peer of this.peers.values()) {
      if (!this.isPeerTransferReady(peer)) continue;
      if (peer.inFlightRequests >= this.limits.maxConcurrentRequestsPerPeer) continue;
      if (!this.peerHasChunk(peer, idx)) continue;
      if (peer.unresponsiveUntilMs > now) {
        coolingDown.push(peer);
      } else {
        ready.push(peer);
      }
    }
    const pool = ready.length > 0 ? ready : coolingDown;
    pool.sort((a, b) => {
      if (a.inFlightRequests !== b.inFlightRequests) {
        return a.inFlightRequests - b.inFlightRequests;
      }
      if (a.role !== b.role) return a.role === 'seed' ? -1 : 1;
      return a.rttMs - b.rttMs;
    });
    return pool;
  }

  private resetPendingRequestTimer(peer: PeerSession, reqId: string): void {
    const pending = this.peerPendingRequests.get(reqId);
    if (!pending || pending.peerId !== peer.peerId) return;
    const maxTotalMs = Math.max(this.limits.fragmentTimeoutMs * 4, 20_000);
    const remainingTotalMs = maxTotalMs - (Date.now() - pending.startedAtMs);
    if (remainingTotalMs <= 0) return;
    const nextWaitMs = Math.min(this.limits.fragmentTimeoutMs, remainingTotalMs);
    clearTimeout(pending.timer);
    pending.timer = setTimeout(() => {
      this.expirePendingRequest(peer, reqId, pending.idx);
    }, nextWaitMs);
  }

  private expirePendingRequest(peer: PeerSession, reqId: string, idx: number): void {
    const pending = this.peerPendingRequests.get(reqId);
    if (!pending || pending.peerId !== peer.peerId) return;
    this.peerPendingRequests.delete(reqId);
    clearTimeout(pending.timer);
    this.clearIncomingTransfer(peer, reqId);
    try {
      if (peer.dc && peer.dc.readyState === 'open') {
        peer.dc.send(JSON.stringify({ t: 'cancel', id: reqId, videoId: this.videoId, idx }));
      }
    } catch {
      // Ignore cancel send error on closing channel
    }
    // Single decrement happens inside pending.reject(...)
    pending.reject(new Error(`Timeout solicitando fragmento #${idx}`));
  }

  private requestChunkFromPeer(peer: PeerSession, idx: number): Promise<ArrayBuffer> {
    return new Promise((resolve, reject) => {
      if (this.destroyed || !this.peers.has(peer.peerId) || this.bannedPeers.has(peer.peerId)) {
        reject(new Error('Par no disponible para transferencia P2P'));
        return;
      }
      const iceState = String(peer.pc?.iceConnectionState || '').toLowerCase();
      if (iceState === 'failed' || iceState === 'closed' || iceState === 'disconnected') {
        reject(new Error(`Estado ICE no listo (${iceState || 'unknown'})`));
        return;
      }
      if (!peer.iceDirectVerified || !peer.pingVerified) {
        reject(new Error('Par aún no verificado para transferencia P2P directa'));
        return;
      }
      if (!peer.dc || peer.dc.readyState !== 'open') {
        reject(new Error('DataChannel cerrada'));
        return;
      }
      const reqId = `req_${idx}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      peer.inFlightRequests += 1;
      const entry = {
        idx,
        peerId: peer.peerId,
        startedAtMs: Date.now(),
        resolve: (buf: ArrayBuffer) => {
          clearTimeout(entry.timer);
          peer.inFlightRequests = Math.max(0, peer.inFlightRequests - 1);
          resolve(buf);
        },
        reject: (err: Error) => {
          clearTimeout(entry.timer);
          peer.inFlightRequests = Math.max(0, peer.inFlightRequests - 1);
          reject(err);
        },
        timer: setTimeout(() => {
          this.expirePendingRequest(peer, reqId, idx);
        }, this.limits.fragmentTimeoutMs),
      };

      this.peerPendingRequests.set(reqId, entry);

      try {
        peer.dc.send(
          JSON.stringify({
            t: 'req',
            id: reqId,
            videoId: this.videoId,
            idx,
          }),
        );
      } catch (err) {
        this.peerPendingRequests.delete(reqId);
        clearTimeout(entry.timer);
        peer.inFlightRequests = Math.max(0, peer.inFlightRequests - 1);
        reject(err instanceof Error ? err : new Error('Error enviando petición P2P'));
      }
    });
  }

  private openSignalingSocket(): Promise<void> {
    return new Promise((resolve, reject) => {
      let resolved = false;
      let disconnectNotified = false;
      const notifyDisconnect = () => {
        if (disconnectNotified || this.destroyed) return;
        disconnectNotified = true;
        this.options.onSignalDisconnect?.();
      };
      const wsUrl = this.options.signalUrl || resolveWsSignalUrl('/api/p2p/signal');

      const ws: WebSocketLike = this.options.createWebSocket
        ? this.options.createWebSocket(wsUrl)
        : (new WebSocket(wsUrl) as unknown as WebSocketLike);
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!resolved) {
          resolved = true;
          this.wsDisconnected = true;
          reject(this.recordFailure('ws_disconnected', 'Tiempo de espera agotado conectando al WebSocket de señalización.'));
        }
      }, this.limits.peerConnectTimeoutMs);

      ws.onopen = () => {
        if (this.destroyed) return;
        this.sendSignal({
          type: 'join',
          videoId: this.videoId,
          role: this.role,
          signalToken: this.signalToken,
          canSeed: this.role === 'seed' || this.chunkCache.size > 0,
          haveChunkCount: this.chunkCache.size,
          manifestHash: this.manifest.manifestHash,
        });
      };

      ws.onmessage = (ev) => {
        if (this.destroyed) return;
        let msg: SignalServerMessage;
        try {
          msg = JSON.parse(String(ev.data)) as SignalServerMessage;
        } catch {
          return;
        }

        if (msg.type === 'error') {
          if (msg.code === 'UNAUTHORIZED_PEER' || msg.code === 'INVALID_VIDEO_ID') {
            clearTimeout(connectTimeout);
            const errObj = this.recordFailure('invalid_manifest', msg.message || undefined);
            if (!resolved) {
              resolved = true;
              reject(errObj);
            }
            this.setStage('blocked');
            return;
          }
          if (msg.code === 'TURN_RELAY_FORBIDDEN') {
            this.relayCandidatesBlocked += 1;
            this.emitTelemetry();
          }
          return;
        }

        if (msg.type === 'joined') {
          clearTimeout(connectTimeout);
          this.selfPeerId = msg.peerId;
          this.roomSize = msg.roomSize;
          this.seedersCount = Number(msg.seedersCount || 0);
          if (Array.isArray(msg.iceServers) && msg.iceServers.length > 0) {
            this.iceServers = sanitizeStunOnlyIceServers(msg.iceServers);
          }

          if (!this.signalPingTimer) {
            this.signalPingTimer = setInterval(() => {
              this.sendSignal({ type: 'ping' });
            }, SIGNAL_PING_INTERVAL_MS);
          }

          for (const neighbor of msg.peers || []) {
            this.maybeConnectNeighbor(neighbor);
          }
          this.emitTelemetry();
          if (!resolved) {
            resolved = true;
            resolve();
          }
          return;
        }

        if (msg.type === 'peer_joined') {
          this.roomSize = msg.roomSize;
          if (typeof msg.seedersCount === 'number') this.seedersCount = msg.seedersCount;
          this.maybeConnectNeighbor({
            peerId: msg.peerId,
            role: msg.role,
            canSeed: msg.canSeed,
            haveChunkCount: msg.haveChunkCount,
            manifestHash: msg.manifestHash,
          });
          this.emitTelemetry();
          return;
        }

        if (msg.type === 'peer_caps') {
          if (typeof msg.seedersCount === 'number') this.seedersCount = msg.seedersCount;
          const existing = this.peers.get(msg.peerId);
          if (existing) {
            if (msg.manifestHash && msg.manifestHash !== this.manifest.manifestHash) {
              return;
            }
            if (msg.role) existing.role = msg.role;
            if (typeof msg.canSeed === 'boolean') existing.canSeed = msg.canSeed;
            if (typeof msg.haveChunkCount === 'number') {
              existing.haveChunkCount = Math.max(0, msg.haveChunkCount);
              if (existing.haveChunkCount === 0 || !existing.canSeed) {
                existing.haveChunks.clear();
              } else if (
                existing.role === 'seed' &&
                existing.canSeed &&
                existing.haveChunkCount >= this.manifest.chunkCount &&
                existing.haveChunks.size === 0
              ) {
                for (let i = 0; i < this.manifest.chunkCount; i += 1) {
                  existing.haveChunks.add(i);
                }
              }
            }
            void this.maybeCompletePeerVerification(existing);
          }
          this.emitTelemetry();
          return;
        }

        if (msg.type === 'peer_left') {
          this.roomSize = msg.roomSize;
          if (typeof msg.seedersCount === 'number') this.seedersCount = msg.seedersCount;
          this.teardownPeer(msg.peerId);
          this.handlePeerCountChange();
          return;
        }

        if (msg.type === 'room_closed') {
          if (this.role === 'peer' && !this.isDownloadComplete()) {
            const errObj = this.recordFailure('no_seeders', 'La sala P2P se cerró porque el turno terminó o no hay fuente activa.');
            this.setStage('blocked');
            this.options.onMidPlaybackLoss?.(
              P2P_UNAVAILABLE_BLOCK_MESSAGE,
              errObj.reason,
              errObj.diagnosticMessage,
            );
          } else if (this.role === 'seed') {
            this.wsDisconnected = true;
            notifyDisconnect();
          }
          return;
        }

        if (msg.type === 'signal' && msg.data) {
          void this.handleIncomingSignal(msg.fromPeerId, msg.data);
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimeout);
        this.wsDisconnected = true;
        const errObj = this.recordFailure('ws_disconnected', 'Error de conexión en WebSocket de señalización P2P.');
        if (!resolved) {
          resolved = true;
          reject(errObj);
        } else {
          notifyDisconnect();
        }
        const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
        for (const w of waiters) w.reject(errObj);
      };

      ws.onclose = () => {
        clearTimeout(connectTimeout);
        this.wsDisconnected = true;
        if (this.signalPingTimer) {
          clearInterval(this.signalPingTimer);
          this.signalPingTimer = null;
        }
        const errObj = this.recordFailure('ws_disconnected', 'WebSocket de señalización P2P cerrado inesperadamente.');
        if (!resolved) {
          resolved = true;
          reject(errObj);
        } else {
          notifyDisconnect();
        }
        const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
        for (const w of waiters) w.reject(errObj);
      };
    });
  }

  private sendSignal(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== 1) return;
    try {
      this.ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket
    }
  }

  private maybeConnectNeighbor(neighbor: NeighborInfo): void {
    if (!neighbor.peerId || neighbor.peerId === this.selfPeerId) return;
    if (this.bannedPeers.has(neighbor.peerId)) return;
    if (neighbor.manifestHash && neighbor.manifestHash !== this.manifest.manifestHash) {
      return;
    }
    const existing = this.peers.get(neighbor.peerId);
    if (existing) {
      // Merge seed capabilities if an incoming WebRTC signal created the session before peer_joined arrived
      if (neighbor.role === 'seed') existing.role = 'seed';
      if (typeof neighbor.canSeed === 'boolean') existing.canSeed = neighbor.canSeed;
      if (typeof neighbor.haveChunkCount === 'number') {
        existing.haveChunkCount = Math.max(existing.haveChunkCount, neighbor.haveChunkCount);
      }
      if (
        existing.role === 'seed' &&
        existing.canSeed &&
        existing.haveChunkCount >= this.manifest.chunkCount &&
        existing.haveChunks.size === 0
      ) {
        for (let i = 0; i < this.manifest.chunkCount; i += 1) {
          existing.haveChunks.add(i);
        }
      }
      void this.maybeCompletePeerVerification(existing);
      return;
    }
    if (this.peers.size >= this.limits.maxPeerConnections) return;

    const initiator = this.selfPeerId < neighbor.peerId;
    this.neighborAttemptedCount += 1;
    const session = this.createPeerSession(neighbor, !initiator);
    if (initiator) {
      void this.initiateOffer(session);
    }
  }

  private createPeerSession(neighbor: NeighborInfo, polite: boolean): PeerSession {
    const config: RTCConfiguration = {
      iceServers: this.iceServers,
      iceTransportPolicy: 'all', // Never 'relay'; STUN + host direct only
    };
    const pc: PeerConnectionLike = this.options.createPeerConnection
      ? this.options.createPeerConnection(config)
      : (new RTCPeerConnection(config) as unknown as PeerConnectionLike);

    const session: PeerSession = {
      peerId: neighbor.peerId,
      role: neighbor.role === 'seed' ? 'seed' : 'peer',
      canSeed: Boolean(neighbor.canSeed),
      haveChunkCount: Number(neighbor.haveChunkCount || 0),
      haveChunks: new Set<number>(),
      pc,
      dc: null,
      polite,
      makingOffer: false,
      ignoreOffer: false,
      iceDirectVerified: false,
      pingVerified: false,
      remoteDescriptionSet: false,
      pendingIceCandidates: [],
      rttMs: 999,
      inFlightRequests: 0,
      unresponsiveUntilMs: 0,
      iceStartedAtMs: Date.now(),
      pendingPing: null,
      incomingTransfers: new Map<string, IncomingChunkTransfer>(),
      incomingMsgChain: Promise.resolve(),
      pendingBlobDecodes: 0,
      sendChain: Promise.resolve(),
      cancelledRequestIds: new Set<string>(),
      badStrikeCount: 0,
      lastDataReceivedAtMs: Date.now(),
      localHostCandidates: 0,
      localSrflxCandidates: 0,
      remoteHostCandidates: 0,
      remoteSrflxCandidates: 0,
      lastIceConnectionState: String(pc.iceConnectionState || ''),
      lastIceGatheringState: String(pc.iceGatheringState || ''),
      lastSignalingState: String(pc.signalingState || ''),
      lastDcState: '',
    };

    if (session.role === 'seed' && session.canSeed && session.haveChunkCount >= this.manifest.chunkCount) {
      for (let i = 0; i < this.manifest.chunkCount; i += 1) {
        session.haveChunks.add(i);
      }
    }

    pc.onicecandidate = (ev) => {
      if (!ev.candidate || this.destroyed) return;
      const candLine = String(ev.candidate.candidate || '');
      const candType = extractIceCandidateType(candLine);
      if (candType === 'relay') {
        // Strictly block any TURN relay candidate from leaving client
        this.relayCandidatesBlocked += 1;
        this.emitTelemetry();
        return;
      }
      if (candType === 'host') {
        session.localHostCandidates += 1;
        this.localHostCandidatesTotal += 1;
      } else if (candType === 'srflx') {
        session.localSrflxCandidates += 1;
        this.localSrflxCandidatesTotal += 1;
      }
      this.capturePeerIceSnapshot(session);
      this.sendSignal({
        type: 'signal',
        targetPeerId: session.peerId,
        data: { candidate: ev.candidate },
      });
    };

    pc.onicegatheringstatechange = () => {
      session.lastIceGatheringState = String(pc.iceGatheringState || '');
      this.capturePeerIceSnapshot(session);
      this.emitTelemetry();
    };

    pc.onsignalingstatechange = () => {
      session.lastSignalingState = String(pc.signalingState || '');
      this.capturePeerIceSnapshot(session);
      this.emitTelemetry();
    };

    pc.oniceconnectionstatechange = () => {
      const st = pc.iceConnectionState;
      session.lastIceConnectionState = String(st || '');
      this.capturePeerIceSnapshot(session);
      if (st === 'connected' || st === 'completed') {
        void this.verifyPeerDirectIce(session);
      } else if (st === 'failed' || st === 'closed') {
        if (st === 'failed' && !session.closingExpected && !this.destroyed) {
          this.iceFailedCount += 1;
        }
        this.teardownPeer(session.peerId);
        this.handlePeerCountChange();
      } else {
        this.emitTelemetry();
      }
    };

    pc.ondatachannel = (ev) => {
      this.bindDataChannel(session, ev.channel);
    };

    this.peers.set(session.peerId, session);
    return session;
  }

  private async initiateOffer(session: PeerSession): Promise<void> {
    try {
      this.setStage('negotiating_webrtc');
      const dc = session.pc.createDataChannel(DC_LABEL, { ordered: true });
      this.bindDataChannel(session, dc);
      session.makingOffer = true;
      const offer = await session.pc.createOffer();
      if (offer.sdp && containsRelayIceCandidate(offer.sdp)) {
        this.relayCandidatesBlocked += 1;
        this.banPeer(session.peerId, 'SDP contiene candidato relay/TURN');
        return;
      }
      await session.pc.setLocalDescription(offer);
      this.sendSignal({
        type: 'signal',
        targetPeerId: session.peerId,
        data: { sdp: offer },
      });
    } catch {
      this.teardownPeer(session.peerId);
    } finally {
      session.makingOffer = false;
    }
  }

  private async handleIncomingSignal(
    fromPeerId: string,
    data: { sdp?: RTCSessionDescriptionInit; candidate?: RTCIceCandidateInit },
  ): Promise<void> {
    if (this.bannedPeers.has(fromPeerId)) return;
    let session = this.peers.get(fromPeerId);
    if (!session) {
      if (this.peers.size >= this.limits.maxPeerConnections) return;
      const polite = this.selfPeerId >= fromPeerId;
      session = this.createPeerSession({ peerId: fromPeerId }, polite);
    }

    try {
      if (data.sdp) {
        if (data.sdp.sdp && containsRelayIceCandidate(data.sdp.sdp)) {
          this.relayCandidatesBlocked += 1;
          this.banPeer(fromPeerId, 'SDP remoto contiene candidato relay/TURN');
          return;
        }
        const offerCollision = Boolean(
          data.sdp.type === 'offer' &&
            (session.makingOffer || session.pc.signalingState === 'have-local-offer'),
        );
        session.ignoreOffer = !session.polite && offerCollision;
        if (session.ignoreOffer) return;

        await session.pc.setRemoteDescription(data.sdp);
        session.remoteDescriptionSet = true;
        if (session.pendingIceCandidates.length > 0) {
          const queued = session.pendingIceCandidates.splice(0, session.pendingIceCandidates.length);
          for (const queuedCand of queued) {
            try {
              await session.pc.addIceCandidate(queuedCand);
            } catch {
              // Ignore stale ICE candidate after description swap
            }
          }
        }
        if (data.sdp.type === 'offer') {
          this.setStage('negotiating_webrtc');
          const answer = await session.pc.createAnswer();
          if (answer.sdp && containsRelayIceCandidate(answer.sdp)) {
            this.relayCandidatesBlocked += 1;
            this.banPeer(fromPeerId, 'Respuesta local contiene relay/TURN');
            return;
          }
          await session.pc.setLocalDescription(answer);
          this.sendSignal({
            type: 'signal',
            targetPeerId: fromPeerId,
            data: { sdp: answer },
          });
        }
      } else if (data.candidate) {
        const candType = extractIceCandidateType(data.candidate.candidate);
        if (candType === 'relay') {
          this.relayCandidatesBlocked += 1;
          this.banPeer(fromPeerId, 'Candidato ICE relay/TURN bloqueado');
          return;
        }
        if (candType === 'host') {
          session.remoteHostCandidates += 1;
          this.remoteHostCandidatesTotal += 1;
        } else if (candType === 'srflx') {
          session.remoteSrflxCandidates += 1;
          this.remoteSrflxCandidatesTotal += 1;
        }
        this.capturePeerIceSnapshot(session);
        if (!session.ignoreOffer) {
          if (!session.remoteDescriptionSet) {
            if (session.pendingIceCandidates.length < 64) {
              session.pendingIceCandidates.push(data.candidate);
            }
          } else {
            await session.pc.addIceCandidate(data.candidate);
          }
        }
      }
    } catch {
      this.peerFailures += 1;
      this.emitTelemetry();
    }
  }

  private async verifyPeerDirectIce(session: PeerSession): Promise<boolean> {
    if (this.destroyed || !this.peers.has(session.peerId)) return false;
    this.setStage('verifying_ice_direct');
    try {
      const stats = await session.pc.getStats();
      const entries = new Map<string, Record<string, unknown>>();
      for (const [id, report] of stats) {
        entries.set(id, report);
      }

      let selectedPair: Record<string, unknown> | null = null;
      // Prefer spec-standard transport.selectedCandidatePairId first
      for (const report of entries.values()) {
        if (report.type === 'transport' && typeof report.selectedCandidatePairId === 'string') {
          const foundPair = entries.get(report.selectedCandidatePairId);
          if (foundPair && foundPair.type === 'candidate-pair') {
            selectedPair = foundPair;
            break;
          }
        }
      }
      if (!selectedPair) {
        for (const report of entries.values()) {
          if (
            report.type === 'candidate-pair' &&
            ((report.nominated === true && report.state === 'succeeded') ||
              report.selected === true ||
              report.state === 'succeeded')
          ) {
            selectedPair = report;
            if (
              (report.nominated === true && report.state === 'succeeded') ||
              report.selected === true
            ) {
              break;
            }
          }
        }
      }

      if (!selectedPair) return false;
      const localCand = entries.get(String(selectedPair.localCandidateId || ''));
      const remoteCand = entries.get(String(selectedPair.remoteCandidateId || ''));
      const localType = String(localCand?.candidateType || '').toLowerCase();
      const remoteType = String(remoteCand?.candidateType || '').toLowerCase();
      const allowedDirect = new Set(['host', 'srflx', 'prflx']);

      if (localType === 'relay' || remoteType === 'relay') {
        this.relayCandidatesBlocked += 1;
        this.banPeer(session.peerId, 'Ruta ICE relay detectada');
        return false;
      }
      if (!allowedDirect.has(localType) || !allowedDirect.has(remoteType)) {
        return false;
      }

      session.iceDirectVerified = true;
      if (this.iceConnectMs === undefined && session.iceStartedAtMs > 0) {
        this.iceConnectMs = Math.max(0, Date.now() - session.iceStartedAtMs);
      }
      await this.maybeCompletePeerVerification(session);
      return true;
    } catch {
      return false;
    }
  }

  private bindDataChannel(session: PeerSession, dc: PeerDataChannelLike): void {
    session.dc = dc;
    session.lastDcState = String(dc.readyState || '');
    dc.binaryType = 'arraybuffer';

    const onOpen = () => {
      session.lastDcState = 'open';
      this.capturePeerIceSnapshot(session);
      this.setStage('opening_datachannel');
      this.sendHaveMap(session);
      void this.verifyPeerDirectAndPing(session);
      this.emitTelemetry();
    };

    if (dc.readyState === 'open') {
      onOpen();
    } else {
      dc.onopen = onOpen;
    }

    dc.onclose = () => {
      session.lastDcState = 'closed';
      this.capturePeerIceSnapshot(session);
      if (!session.closingExpected && !this.destroyed) {
        this.dcClosedCount += 1;
      }
      this.teardownPeer(session.peerId);
      this.handlePeerCountChange();
    };

    dc.onerror = () => {
      session.lastDcState = String(dc.readyState || 'error');
      this.capturePeerIceSnapshot(session);
      if (!session.closingExpected && !this.destroyed) {
        this.dcClosedCount += 1;
        this.peerFailures += 1;
      }
      this.teardownPeer(session.peerId);
      this.handlePeerCountChange();
    };

    dc.onmessage = (ev) => {
      this.handleDataChannelMessage(session, ev.data);
    };
  }

  private async verifyPeerDirectAndPing(session: PeerSession): Promise<void> {
    if (!session.iceDirectVerified) {
      const deadline = Date.now() + this.limits.iceVerifyTimeoutMs;
      while (!session.iceDirectVerified && Date.now() < deadline && !this.destroyed && this.peers.has(session.peerId)) {
        const ok = await this.verifyPeerDirectIce(session);
        if (ok) break;
        await new Promise((r) => setTimeout(r, 120));
      }
    }
    if (!session.iceDirectVerified || this.destroyed || !this.peers.has(session.peerId)) {
      this.teardownPeer(session.peerId);
      return;
    }

    this.setStage('pinging_peer');
    const pingOk = await this.sendPingToPeer(session);
    if (!pingOk || this.destroyed || !this.peers.has(session.peerId)) {
      this.teardownPeer(session.peerId);
      return;
    }
    session.pingVerified = true;
    await this.maybeCompletePeerVerification(session);
  }

  private async maybeCompletePeerVerification(session: PeerSession): Promise<void> {
    if (session.iceDirectVerified && session.pingVerified && session.dc?.readyState === 'open') {
      this.clearReconnectGraceTimer();
      if (this.stage === 'reconnecting' && !this.downloadComplete) {
        this.setStage('verifying_fragments');
      }
      this.emitTelemetry();
      if (this.hasVerifiedChunkSource() && this.readyWaiters.length > 0) {
        const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
        for (const w of waiters) w.resolve(true);
      }
    }
  }

  private sendPingToPeer(session: PeerSession): Promise<boolean> {
    return new Promise((resolve) => {
      if (!session.dc || session.dc.readyState !== 'open') {
        resolve(false);
        return;
      }
      if (session.pendingPing) {
        // Avoid clobbering an in-flight verification or liveness ping on the same ordered channel
        resolve(true);
        return;
      }
      const id = `p_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
      const sentAtMs = Date.now();
      const timer = setTimeout(() => {
        if (session.pendingPing?.id === id) {
          session.pendingPing = null;
          // If valid bytes arrived from this peer after the ping was queued behind video slices,
          // treat the ordered DataChannel as alive rather than tearing down a healthy seeder.
          if (session.lastDataReceivedAtMs > sentAtMs) {
            resolve(true);
            return;
          }
          resolve(false);
        }
      }, this.limits.pingTimeoutMs);
      session.pendingPing = { id, sentAtMs, resolve, timer };
      try {
        session.dc.send(JSON.stringify({ t: 'ping', id, videoId: this.videoId }));
      } catch {
        clearTimeout(timer);
        session.pendingPing = null;
        resolve(false);
      }
    });
  }

  private startPeerLivenessLoop(): void {
    if (this.peerLivenessTimer) return;
    this.peerLivenessTimer = setInterval(() => {
      if (this.destroyed || this.role === 'seed') return;
      const nowMs = Date.now();
      for (const peer of Array.from(this.peers.values())) {
        if (!peer.dc || peer.dc.readyState !== 'open') continue;
        // Skip probing while this peer is actively streaming slices on the ordered channel
        if (peer.pendingPing) continue;
        if (
          peer.incomingTransfers.size > 0 &&
          nowMs - peer.lastDataReceivedAtMs < this.limits.fragmentTimeoutMs
        ) {
          continue;
        }
        if (nowMs - peer.lastDataReceivedAtMs < this.limits.pingIntervalMs) {
          continue;
        }
        void this.sendPingToPeer(peer).then((alive) => {
          if (!alive && !this.destroyed) {
            this.peerFailures += 1;
            this.teardownPeer(peer.peerId);
            this.handlePeerCountChange();
          }
        });
      }
    }, this.limits.pingIntervalMs);
  }

  private clearReconnectGraceTimer(): void {
    if (this.reconnectGraceTimer) {
      clearTimeout(this.reconnectGraceTimer);
      this.reconnectGraceTimer = null;
    }
  }

  private handlePeerCountChange(): void {
    this.emitTelemetry();
    if (this.role !== 'peer' || this.destroyed) return;

    // B) Complete and SHA-256 verified video MUST continue playing locally even if all peers disconnect.
    if (this.isDownloadComplete()) {
      this.clearReconnectGraceTimer();
      return;
    }

    const hasSource = this.hasVerifiedChunkSource();
    if (hasSource) {
      this.clearReconnectGraceTimer();
      if (this.stage === 'reconnecting') {
        this.setStage('verifying_fragments');
      }
      return;
    }

    // A) Incomplete download: preserve verified chunks and retry during bounded reconnectGraceMs.
    if (
      this.playbackStarted ||
      this.stage === 'verifying_fragments' ||
      this.stage === 'reconnecting'
    ) {
      if (this.stage !== 'blocked') {
        this.setStage('reconnecting');
      }
      if (!this.reconnectGraceTimer) {
        this.reconnectGraceTimer = setTimeout(() => {
          this.reconnectGraceTimer = null;
          if (this.destroyed || this.isDownloadComplete() || this.hasVerifiedChunkSource()) {
            return;
          }
          const errObj = this.diagnoseTransferFailure();
          this.setStage('blocked');
          this.options.onMidPlaybackLoss?.(
            P2P_UNAVAILABLE_BLOCK_MESSAGE,
            errObj.reason,
            errObj.diagnosticMessage,
          );
        }, this.limits.reconnectGraceMs);
      }
    }
  }

  private sendHaveMap(session: PeerSession): void {
    if (!session.dc || session.dc.readyState !== 'open') return;
    if (this.chunkCache.size === 0) return;
    const keys = Array.from(this.chunkCache.keys());
    const batchSize = 512;
    try {
      for (let i = 0; i < keys.length; i += batchSize) {
        session.dc.send(
          JSON.stringify({
            t: 'have_map',
            videoId: this.videoId,
            manifestHash: this.manifest.manifestHash,
            have: keys.slice(i, i + batchSize),
            ...(i > 0 ? { append: true } : {}),
          }),
        );
      }
    } catch {
      // Ignore send failure
    }
  }

  private broadcastHaveChunk(idx: number): void {
    const payload = JSON.stringify({
      t: 'have_one',
      videoId: this.videoId,
      manifestHash: this.manifest.manifestHash,
      idx,
    });
    for (const peer of this.peers.values()) {
      if (peer.dc?.readyState === 'open') {
        try {
          peer.dc.send(payload);
        } catch {
          // Ignore send failure
        }
      }
    }
    this.chunksSinceLastManifestStatus += 1;
    const nowMs = Date.now();
    const isComplete = this.chunkCache.size >= this.manifest.chunkCount;
    if (
      isComplete ||
      this.chunksSinceLastManifestStatus >= 5 ||
      nowMs - this.lastManifestStatusSentAtMs >= 2_000
    ) {
      this.chunksSinceLastManifestStatus = 0;
      this.lastManifestStatusSentAtMs = nowMs;
      this.sendSignal({
        type: 'manifest_status',
        canSeed: true,
        haveChunkCount: this.chunkCache.size,
        manifestHash: this.manifest.manifestHash,
      });
    }
  }

  private clearIncomingTransfer(session: PeerSession, reqId: string): void {
    const tr = session.incomingTransfers.get(reqId);
    if (!tr) return;
    clearTimeout(tr.timer);
    session.incomingTransfers.delete(reqId);
  }

  private handleDataChannelMessage(session: PeerSession, rawData: unknown): void {
    if (this.destroyed) return;
    session.lastDataReceivedAtMs = Date.now();
    const isBlob = typeof Blob !== 'undefined' && rawData instanceof Blob;
    if (isBlob || session.pendingBlobDecodes > 0) {
      if (isBlob) session.pendingBlobDecodes += 1;
      session.incomingMsgChain = session.incomingMsgChain
        .then(async () => {
          if (this.destroyed || !this.peers.has(session.peerId)) return;
          if (isBlob) {
            try {
              const ab = await rawData.arrayBuffer();
              if (!this.destroyed && this.peers.has(session.peerId)) {
                this.processDataChannelMessage(session, ab);
              }
            } finally {
              session.pendingBlobDecodes = Math.max(0, session.pendingBlobDecodes - 1);
            }
          } else {
            this.processDataChannelMessage(session, rawData);
          }
        })
        .catch(() => {
          if (isBlob) {
            session.pendingBlobDecodes = Math.max(0, session.pendingBlobDecodes - 1);
          }
        });
      return;
    }
    this.processDataChannelMessage(session, rawData);
  }

  private processDataChannelMessage(session: PeerSession, rawData: unknown): void {
    if (this.destroyed) return;
    session.lastDataReceivedAtMs = Date.now();
    if (typeof rawData === 'string') {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(rawData) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.t === 'ping') {
        try {
          session.dc?.send(
            JSON.stringify({ t: 'pong', id: msg.id, videoId: this.videoId }),
          );
        } catch {
          // Ignore pong send failure
        }
        return;
      }

      if (msg.t === 'pong') {
        if (session.pendingPing && session.pendingPing.id === msg.id) {
          clearTimeout(session.pendingPing.timer);
          session.rttMs = Math.max(1, Date.now() - session.pendingPing.sentAtMs);
          const fn = session.pendingPing.resolve;
          session.pendingPing = null;
          fn(true);
        }
        return;
      }

      if (msg.t === 'have_map') {
        if (msg.videoId !== this.videoId || msg.manifestHash !== this.manifest.manifestHash) {
          return;
        }
        if (Array.isArray(msg.have)) {
          if (msg.append !== true) {
            session.haveChunks.clear();
          }
          for (const rawIdx of msg.have) {
            const idx = Number(rawIdx);
            if (Number.isInteger(idx) && idx >= 0 && idx < this.manifest.chunkCount) {
              session.haveChunks.add(idx);
            }
          }
          session.haveChunkCount = session.haveChunks.size;
          void this.maybeCompletePeerVerification(session);
        }
        return;
      }

      if (msg.t === 'have_one') {
        if (msg.videoId !== this.videoId || msg.manifestHash !== this.manifest.manifestHash) {
          return;
        }
        const idx = Number(msg.idx);
        if (Number.isInteger(idx) && idx >= 0 && idx < this.manifest.chunkCount) {
          session.haveChunks.add(idx);
          session.haveChunkCount = session.haveChunks.size;
          void this.maybeCompletePeerVerification(session);
        }
        return;
      }

      if (msg.t === 'have_lost') {
        if (msg.videoId !== this.videoId || msg.manifestHash !== this.manifest.manifestHash) {
          return;
        }
        const idx = Number(msg.idx);
        if (Number.isInteger(idx) && idx >= 0 && idx < this.manifest.chunkCount) {
          session.haveChunks.delete(idx);
          session.haveChunkCount = session.haveChunks.size;
          this.handlePeerCountChange();
        }
        return;
      }

      if (msg.t === 'req') {
        const reqId = String(msg.id || '');
        if (reqId) {
          session.cancelledRequestIds.delete(reqId);
        }
        // Serialize chunk slice writes per peer so concurrent requests do not interleave and stall the ordered channel
        session.sendChain = session.sendChain
          .then(() => this.handleIncomingChunkRequest(session, msg))
          .catch(() => {});
        return;
      }

      if (msg.t === 'cancel') {
        const reqId = String(msg.id || '');
        if (reqId) {
          session.cancelledRequestIds.add(reqId);
          if (session.cancelledRequestIds.size > 256) {
            const oldest = session.cancelledRequestIds.values().next().value;
            if (oldest) session.cancelledRequestIds.delete(oldest);
          }
        }
        return;
      }

      if (msg.t === 'chunk_meta') {
        const reqId = String(msg.id || '');
        const idx = Number(msg.idx);
        const size = Number(msg.size || 0);
        if (
          msg.videoId !== this.videoId ||
          !reqId ||
          !Number.isInteger(idx) ||
          idx < 0 ||
          idx >= this.manifest.chunkCount
        ) {
          this.banPeer(session.peerId, 'Metadatos de fragmento inválidos o de otro video');
          return;
        }
        const pending = this.peerPendingRequests.get(reqId);
        // Reject unknown, stale, wrong-peer, or mismatched-index chunk responses cleanly.
        if (!pending || pending.peerId !== session.peerId || pending.idx !== idx) {
          return;
        }
        // Reject duplicate meta for an already active transfer or cached chunk.
        if (session.incomingTransfers.has(reqId) || this.chunkCache.has(idx)) {
          return;
        }
        const expectedSize = getExpectedChunkByteLength(this.manifest, idx);
        if (expectedSize <= 0 || size !== expectedSize) {
          this.peerPendingRequests.delete(reqId);
          pending.reject(
            new Error(`Tamaño inesperado en fragmento #${idx} (${size}/${expectedSize} B)`),
          );
          return;
        }
        this.resetPendingRequestTimer(session, reqId);
        const timer = setTimeout(() => {
          this.clearIncomingTransfer(session, reqId);
        }, this.limits.fragmentTimeoutMs);
        session.incomingTransfers.set(reqId, {
          requestId: reqId,
          videoId: this.videoId,
          idx,
          expectedSize,
          receivedBytes: 0,
          buffer: new Uint8Array(expectedSize),
          receivedIntervals: [],
          startedAtMs: Date.now(),
          timer,
          completed: false,
        });
        return;
      }

      if (msg.t === 'miss') {
        const reqId = String(msg.id || '');
        const pending = this.peerPendingRequests.get(reqId);
        if (pending && pending.peerId === session.peerId) {
          this.peerPendingRequests.delete(reqId);
          this.clearIncomingTransfer(session, reqId);
          session.haveChunks.delete(pending.idx);
          session.haveChunkCount = session.haveChunks.size;
          pending.reject(new Error('Par no tiene el fragmento'));
        }
        return;
      }

      if (msg.t === 'busy') {
        const reqId = String(msg.id || '');
        const pending = this.peerPendingRequests.get(reqId);
        if (pending && pending.peerId === session.peerId) {
          this.peerPendingRequests.delete(reqId);
          this.clearIncomingTransfer(session, reqId);
          pending.reject(new Error('Par ocupado temporalmente'));
        }
        return;
      }
      return;
    }

    // Binary slice: prefer unambiguous TTVP header keyed by requestId
    let bytes: Uint8Array;
    if (rawData instanceof ArrayBuffer) {
      bytes = new Uint8Array(rawData);
    } else if (ArrayBuffer.isView(rawData)) {
      bytes = new Uint8Array(rawData.buffer, rawData.byteOffset, rawData.byteLength);
    } else {
      return;
    }

    if (isChunkSliceFrame(bytes)) {
      const frame = decodeChunkSliceFrame(bytes);
      if (!frame) return;
      const transfer = session.incomingTransfers.get(frame.requestId);
      if (!transfer || transfer.completed) return;
      if (frame.idx !== transfer.idx || frame.expectedSize !== transfer.expectedSize) {
        this.clearIncomingTransfer(session, transfer.requestId);
        const pending = this.peerPendingRequests.get(transfer.requestId);
        if (pending && pending.peerId === session.peerId) {
          this.peerPendingRequests.delete(transfer.requestId);
          pending.reject(new Error(`Encabezado inconsistente en fragmento #${transfer.idx}`));
        }
        return;
      }
      const sliceLen = frame.payload.byteLength;
      if (sliceLen <= 0 || frame.offset + sliceLen > transfer.expectedSize) {
        this.clearIncomingTransfer(session, transfer.requestId);
        const pending = this.peerPendingRequests.get(transfer.requestId);
        if (pending && pending.peerId === session.peerId) {
          this.peerPendingRequests.delete(transfer.requestId);
          pending.reject(new Error(`Desbordamiento de tamaño en fragmento #${transfer.idx}`));
        }
        return;
      }
      // Track exact disjoint byte coverage so overlapping/duplicate slices never double-count
      const addedBytes = mergeReceivedInterval(
        transfer.receivedIntervals,
        frame.offset,
        frame.offset + sliceLen,
      );
      if (addedBytes <= 0) return;
      transfer.buffer.set(frame.payload, frame.offset);
      transfer.receivedBytes += addedBytes;
      // Reset inactivity timers whenever unique valid bytes arrive
      clearTimeout(transfer.timer);
      transfer.timer = setTimeout(() => {
        this.clearIncomingTransfer(session, transfer.requestId);
      }, this.limits.fragmentTimeoutMs);
      this.resetPendingRequestTimer(session, transfer.requestId);
      if (transfer.receivedBytes === transfer.expectedSize) {
        transfer.completed = true;
        this.clearIncomingTransfer(session, transfer.requestId);
        void this.finalizeIncomingChunk(session, transfer);
      }
      return;
    }

    // Fallback for unframed legacy slices: ONLY allowed if strictly 1 transfer is active.
    if (session.incomingTransfers.size !== 1) return;
    const onlyTransfer = session.incomingTransfers.values().next().value;
    if (!onlyTransfer || onlyTransfer.completed) return;
    const writeOffset = onlyTransfer.receivedBytes;
    if (bytes.byteLength <= 0 || writeOffset + bytes.byteLength > onlyTransfer.expectedSize) {
      this.clearIncomingTransfer(session, onlyTransfer.requestId);
      const pending = this.peerPendingRequests.get(onlyTransfer.requestId);
      if (pending && pending.peerId === session.peerId) {
        this.peerPendingRequests.delete(onlyTransfer.requestId);
        pending.reject(new Error(`Tamaño inesperado en fragmento #${onlyTransfer.idx}`));
      }
      return;
    }
    const addedBytes = mergeReceivedInterval(
      onlyTransfer.receivedIntervals,
      writeOffset,
      writeOffset + bytes.byteLength,
    );
    if (addedBytes <= 0) return;
    onlyTransfer.buffer.set(bytes, writeOffset);
    onlyTransfer.receivedBytes += addedBytes;
    clearTimeout(onlyTransfer.timer);
    onlyTransfer.timer = setTimeout(() => {
      this.clearIncomingTransfer(session, onlyTransfer.requestId);
    }, this.limits.fragmentTimeoutMs);
    this.resetPendingRequestTimer(session, onlyTransfer.requestId);
    if (onlyTransfer.receivedBytes === onlyTransfer.expectedSize) {
      onlyTransfer.completed = true;
      this.clearIncomingTransfer(session, onlyTransfer.requestId);
      void this.finalizeIncomingChunk(session, onlyTransfer);
    }
  }

  private async finalizeIncomingChunk(
    session: PeerSession,
    transfer: IncomingChunkTransfer,
  ): Promise<void> {
    const pending = this.peerPendingRequests.get(transfer.requestId);
    if (!pending || pending.peerId !== session.peerId) {
      return;
    }
    const merged = transfer.buffer;

    try {
      const expectedHash = normalizeHexSha256(this.manifest.chunkHashes[transfer.idx]);
      const actualHash = await sha256Hex(merged);
      if (!expectedHash || actualHash !== expectedHash) {
        this.corruptChunksRejected += 1;
        this.hashErrors += 1;
        this.banPeer(session.peerId, `Hash SHA-256 inválido en fragmento #${transfer.idx}`);
        if (this.peerPendingRequests.get(transfer.requestId)?.peerId === session.peerId) {
          this.peerPendingRequests.delete(transfer.requestId);
          pending.reject(new Error('Integridad SHA-256 fallida'));
        }
        return;
      }

      const buf =
        merged.byteOffset === 0 && merged.byteLength === merged.buffer.byteLength
          ? (merged.buffer as ArrayBuffer)
          : (merged.buffer.slice(merged.byteOffset, merged.byteOffset + merged.byteLength) as ArrayBuffer);
      if (!this.chunkCache.has(transfer.idx)) {
        this.chunkCache.set(transfer.idx, buf);
        this.cacheBytes += buf.byteLength;
        this.p2pBytesReceived += buf.byteLength;
        this.chunksReceived += 1;
        this.broadcastHaveChunk(transfer.idx);
      }
      this.emitTelemetry();

      if (this.peerPendingRequests.get(transfer.requestId)?.peerId === session.peerId) {
        this.peerPendingRequests.delete(transfer.requestId);
        pending.resolve(buf);
      }
    } catch (err) {
      if (this.peerPendingRequests.get(transfer.requestId)?.peerId === session.peerId) {
        this.peerPendingRequests.delete(transfer.requestId);
        pending.reject(err instanceof Error ? err : new Error('Error verificando fragmento'));
      }
    }
  }

  private async handleIncomingChunkRequest(
    session: PeerSession,
    msg: Record<string, unknown>,
  ): Promise<void> {
    if (!session.dc || session.dc.readyState !== 'open') return;
    const reqId = String(msg.id || '');
    const idx = Number(msg.idx);
    if (
      !reqId ||
      msg.videoId !== this.videoId ||
      !Number.isInteger(idx) ||
      idx < 0 ||
      idx >= this.manifest.chunkCount
    ) {
      return;
    }

    const evalRes = this.getConstraintStatus();
    const cached = this.chunkCache.get(idx);
    if (!cached || (this.role !== 'seed' && !evalRes.canSeedP2p)) {
      if (!cached) {
        const lostPayload = JSON.stringify({
          t: 'have_lost',
          videoId: this.videoId,
          manifestHash: this.manifest.manifestHash,
          idx,
        });
        try {
          session.dc.send(lostPayload);
        } catch {
          // Ignore send failure
        }
      }
      try {
        session.dc.send(JSON.stringify({ t: 'miss', id: reqId, videoId: this.videoId, idx }));
      } catch {
        // Ignore send failure
      }
      return;
    }

    // Upload rate limiter (sliding 1s window)
    const now = Date.now();
    const elapsedMs = now - this.uploadWindowStartMs;
    if (elapsedMs >= 1000) {
      this.uploadWindowStartMs = now;
      this.uploadWindowBytes = 0;
    } else if (this.uploadWindowBytes + cached.byteLength > this.limits.maxUploadBytesPerSecond) {
      const waitMs = Math.min(150, Math.max(25, 1000 - elapsedMs));
      await new Promise((r) => setTimeout(r, waitMs));
      const afterMs = Date.now();
      if (afterMs - this.uploadWindowStartMs >= 1000) {
        this.uploadWindowStartMs = afterMs;
        this.uploadWindowBytes = 0;
      }
    }

    if (this.destroyed || !session.dc || session.dc.readyState !== 'open') return;
    if (session.cancelledRequestIds.delete(reqId)) return;

    try {
      session.dc.send(
        JSON.stringify({
          t: 'chunk_meta',
          id: reqId,
          videoId: this.videoId,
          idx,
          size: cached.byteLength,
        }),
      );
      const view = new Uint8Array(cached);
      const negotiatedMaxMsg = Number(session.pc.sctp?.maxMessageSize || 0);
      const sliceBytes =
        Number.isFinite(negotiatedMaxMsg) && negotiatedMaxMsg >= 2048
          ? Math.max(1024, Math.min(DC_SLICE_BYTES, Math.floor(negotiatedMaxMsg - 256)))
          : DC_SLICE_BYTES;
      const maxBufferWaitMs = 10_000;
      for (let off = 0; off < view.byteLength; off += sliceBytes) {
        if (this.destroyed || !session.dc || session.dc.readyState !== 'open') return;
        if (session.cancelledRequestIds.delete(reqId)) return;
        const waitStartMs = Date.now();
        while (session.dc.bufferedAmount > MAX_BUFFERED_AMOUNT_BYTES) {
          if (session.cancelledRequestIds.delete(reqId)) return;
          if (Date.now() - waitStartMs >= maxBufferWaitMs) {
            throw new Error(`Backpressure excedido enviando fragmento #${idx}`);
          }
          await new Promise((r) => setTimeout(r, 25));
          if (this.destroyed || !session.dc || session.dc.readyState !== 'open') return;
        }
        const slice = view.subarray(off, Math.min(view.byteLength, off + sliceBytes));
        const frame = encodeChunkSliceFrame({
          requestId: reqId,
          idx,
          offset: off,
          expectedSize: cached.byteLength,
          payload: slice,
        });
        session.dc.send(frame);
      }
      this.uploadWindowBytes += cached.byteLength;
      this.p2pBytesUploaded += cached.byteLength;
      addHourlySharedBytes(cached.byteLength);
      this.emitTelemetry();
    } catch (err) {
      console.warn('[TELLTV-P2P-SEND]', {
        videoId: this.videoId,
        idx,
        reqId,
        dcReadyState: session.dc?.readyState,
        bufferedAmount: session.dc?.bufferedAmount,
        sctpMaxMessageSize: session.pc?.sctp?.maxMessageSize,
        error: err instanceof Error ? err.message : String(err || 'send_failed'),
      });
      try {
        if (!this.destroyed && session.dc && session.dc.readyState === 'open') {
          session.dc.send(JSON.stringify({ t: 'busy', id: reqId, videoId: this.videoId, idx }));
        }
      } catch {
        // Ignore send failure on closing DataChannel
      }
    }
  }

  private banPeer(peerId: string, _reason: string): void {
    this.bannedPeers.add(peerId);
    this.peerFailures += 1;
    this.teardownPeer(peerId);
    this.handlePeerCountChange();
  }

  private teardownPeer(peerId: string): void {
    const peer = this.peers.get(peerId);
    if (!peer) return;
    this.capturePeerIceSnapshot(peer);
    peer.closingExpected = true;
    this.peers.delete(peerId);
    for (const tr of peer.incomingTransfers.values()) {
      clearTimeout(tr.timer);
    }
    peer.incomingTransfers.clear();
    peer.cancelledRequestIds.clear();
    if (peer.pendingPing) {
      clearTimeout(peer.pendingPing.timer);
      peer.pendingPing.resolve(false);
      peer.pendingPing = null;
    }
    for (const [reqId, pending] of this.peerPendingRequests.entries()) {
      if (pending.peerId === peerId) {
        this.peerPendingRequests.delete(reqId);
        clearTimeout(pending.timer);
        pending.reject(new Error('Par desconectado'));
      }
    }
    try {
      peer.dc?.close();
    } catch {
      // Ignore DC close error
    }
    try {
      peer.pc.close();
    } catch {
      // Ignore PC close error
    }
  }

  public destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;

    if (this.signalPingTimer) {
      clearInterval(this.signalPingTimer);
      this.signalPingTimer = null;
    }
    if (this.peerLivenessTimer) {
      clearInterval(this.peerLivenessTimer);
      this.peerLivenessTimer = null;
    }
    this.clearReconnectGraceTimer();

    const waiters = this.readyWaiters.splice(0, this.readyWaiters.length);
    for (const w of waiters) w.resolve(false);

    for (const peerId of Array.from(this.peers.keys())) {
      this.teardownPeer(peerId);
    }

    this.sendSignal({ type: 'leave', videoId: this.videoId });
    try {
      this.ws?.close();
    } catch {
      // Ignore WS close error
    }
    this.ws = null;

    this.chunkCache.clear();
    this.cacheBytes = 0;
    this.constraintWatcher.destroy();
  }
}

export class P2pBackgroundSeeder {
  private readonly activeSeeds = new Map<string, { endEpochMs: number; client: P2pSwarmClient }>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private syncing = false;
  private resyncQueued = false;
  private stopped = false;

  constructor(private readonly getIsAuthenticated: () => boolean) {}

  private scheduleReconnect(delayMs = 1500): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (!this.stopped) {
        void this.syncNow();
      }
    }, delayMs);
  }

  public start(): void {
    if (this.stopped) return;
    void this.syncNow();
    if (!this.pollTimer) {
      this.pollTimer = setInterval(() => {
        void this.syncNow();
      }, 20_000);
    }
  }

  public async syncNow(): Promise<void> {
    if (this.stopped || !this.getIsAuthenticated()) return;
    if (typeof WebSocket === 'undefined' || typeof RTCPeerConnection === 'undefined') return;
    if (this.syncing) {
      this.resyncQueued = true;
      return;
    }
    this.syncing = true;
    try {
      const nowMs = Date.now();
      await purgeExpiredSeeds(nowMs);

      for (const [vidId, entry] of this.activeSeeds.entries()) {
        if (entry.endEpochMs > 0 && entry.endEpochMs + 5_000 <= nowMs) {
          entry.client.destroy();
          this.activeSeeds.delete(vidId);
          void markSeedLifecycleState(vidId, 'EXPIRED');
        } else if (entry.client.isDisconnected()) {
          entry.client.destroy();
          this.activeSeeds.delete(vidId);
        }
      }

      const res = await fetchP2pSeedSessions().catch(() => null);
      if (!res?.sessions) return;

      const wantedIds = new Set(res.sessions.map((s) => s.videoId));
      for (const [vidId, entry] of this.activeSeeds.entries()) {
        if (!wantedIds.has(vidId)) {
          entry.client.destroy();
          this.activeSeeds.delete(vidId);
        }
      }

      for (const session of res.sessions) {
        if (this.stopped || this.activeSeeds.has(session.videoId)) continue;
        if (!isValidP2pManifest(session.p2pManifest)) continue;
        const stored = await getSeedVideo(session.videoId);
        const integrity = await verifyStoredSeedIntegrity(stored, session.p2pManifest, true);
        if (!integrity.valid || !stored) {
          continue;
        }

        const client = new P2pSwarmClient({
          videoId: session.videoId,
          role: 'seed',
          manifest: session.p2pManifest,
          signalToken: session.p2pSignalToken,
          iceServers: res.iceServers,
          initialChunks: stored.chunks,
          onSignalDisconnect: () => {
            if (this.activeSeeds.get(session.videoId)?.client === client) {
              this.activeSeeds.delete(session.videoId);
              client.destroy();
              this.scheduleReconnect(1500);
            }
          },
        });
        this.activeSeeds.set(session.videoId, {
          endEpochMs: session.endEpochMs,
          client,
        });
        void client
          .connectAndVerify()
          .then(() => {
            if (this.activeSeeds.get(session.videoId)?.client === client) {
              void markSeedLifecycleState(session.videoId, 'AVAILABLE');
            }
          })
          .catch(() => {
            if (this.activeSeeds.get(session.videoId)?.client === client) {
              client.destroy();
              this.activeSeeds.delete(session.videoId);
              // Keep valid local seed intact; retry shortly after transient signaling error.
              this.scheduleReconnect(2500);
            }
          });
      }
    } finally {
      this.syncing = false;
      if (this.resyncQueued && !this.stopped) {
        this.resyncQueued = false;
        void this.syncNow();
      }
    }
  }

  public getActiveSeedVideoIds(): string[] {
    return Array.from(this.activeSeeds.keys());
  }

  public stop(): void {
    this.stopped = true;
    this.resyncQueued = false;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    for (const entry of this.activeSeeds.values()) {
      entry.client.destroy();
    }
    this.activeSeeds.clear();
  }
}
