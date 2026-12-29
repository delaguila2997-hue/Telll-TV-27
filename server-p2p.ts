import crypto from 'node:crypto';
import type { IncomingMessage, Server as HttpServer } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import {
  containsRelayIceCandidate,
  extractIceCandidateType,
  sanitizeStunOnlyIceServers,
} from './src/shared/p2p';

export interface P2pIceServerEntry {
  urls: string | string[];
}

const DEFAULT_PUBLIC_STUN_URLS: string[] = [
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
  'stun:stun.cloudflare.com:3478',
];

export function getP2pIceServers(): {
  iceServers: P2pIceServerEntry[];
  usesPublicBestEffortStun: boolean;
  turnConfigured: false;
} {
  const customJson = String(process.env.P2P_ICE_SERVERS_JSON || '').trim();
  if (customJson) {
    try {
      const parsed = JSON.parse(customJson) as unknown;
      if (Array.isArray(parsed)) {
        // Strictly strip any TURN / TURNS servers: only STUN is permitted.
        const stunOnly = sanitizeStunOnlyIceServers(parsed);
        return {
          iceServers: stunOnly,
          usesPublicBestEffortStun: false,
          turnConfigured: false,
        };
      }
    } catch {
      // Fall through to default STUN config
    }
  }

  if (process.env.P2P_DISABLE_PUBLIC_STUN === 'true') {
    return {
      iceServers: [],
      usesPublicBestEffortStun: false,
      turnConfigured: false,
    };
  }

  const stunUrlRaw = String(process.env.P2P_STUN_URL || '').trim();
  if (stunUrlRaw) {
    const rawList = stunUrlRaw
      .split(/[\s,;]+/)
      .map((u) => u.trim())
      .filter(Boolean);
    const stunOnly = sanitizeStunOnlyIceServers([{ urls: rawList }]);
    return {
      iceServers: stunOnly,
      usesPublicBestEffortStun: stunOnly.length > 0,
      turnConfigured: false,
    };
  }

  return {
    iceServers: [{ urls: [...DEFAULT_PUBLIC_STUN_URLS] }],
    usesPublicBestEffortStun: true,
    turnConfigured: false,
  };
}

export interface P2pMetricsSnapshot {
  startedAt: string;
  updatedAt: string;
  originHttpBytesServed: number;
  originHlsSegmentsServed: number;
  originMp4StreamsServed: number;
  clientOriginBytes: number;
  p2pBytesReceived: number;
  p2pBytesUploaded: number;
  segmentsFromOrigin: number;
  segmentsFromP2p: number;
  p2pOffloadPercent: number;
  peerConnectionsOpened: number;
  peerFailures: number;
  reconnects: number;
  playbackErrors: number;
  clientReportsCount: number;
  activeRooms: number;
  activePeers: number;
  activeSeeders: number;
  signalingConnectionsTotal: number;
  signalingMessagesRelayed: number;
  rejectedRelaySignals: number;
  rejectedUnauthorizedJoins: number;
}

export class P2pMetricsTracker {
  private startedAt = new Date().toISOString();
  private updatedAt = this.startedAt;
  private originHttpBytesServed = 0;
  private originHlsSegmentsServed = 0;
  private originMp4StreamsServed = 0;
  private clientOriginBytes = 0;
  private p2pBytesReceived = 0;
  private p2pBytesUploaded = 0;
  private segmentsFromOrigin = 0;
  private segmentsFromP2p = 0;
  private peerConnectionsOpened = 0;
  private peerFailures = 0;
  private reconnects = 0;
  private playbackErrors = 0;
  private clientReportsCount = 0;

  public reset(): void {
    const nowIso = new Date().toISOString();
    this.startedAt = nowIso;
    this.updatedAt = nowIso;
    this.originHttpBytesServed = 0;
    this.originHlsSegmentsServed = 0;
    this.originMp4StreamsServed = 0;
    this.clientOriginBytes = 0;
    this.p2pBytesReceived = 0;
    this.p2pBytesUploaded = 0;
    this.segmentsFromOrigin = 0;
    this.segmentsFromP2p = 0;
    this.peerConnectionsOpened = 0;
    this.peerFailures = 0;
    this.reconnects = 0;
    this.playbackErrors = 0;
    this.clientReportsCount = 0;
  }

  public recordOriginHlsBytes(bytes: number, isSegment: boolean): void {
    const safe = Math.max(0, Math.floor(Number.isFinite(bytes) ? bytes : 0));
    if (safe <= 0) return;
    this.originHttpBytesServed += safe;
    if (isSegment) this.originHlsSegmentsServed += 1;
    this.updatedAt = new Date().toISOString();
  }

  public recordOriginMp4Bytes(bytes: number): void {
    const safe = Math.max(0, Math.floor(Number.isFinite(bytes) ? bytes : 0));
    if (safe <= 0) return;
    this.originHttpBytesServed += safe;
    this.originMp4StreamsServed += 1;
    this.updatedAt = new Date().toISOString();
  }

  public recordClientReport(report: {
    originBytesDelta?: number;
    p2pBytesReceivedDelta?: number;
    p2pBytesUploadedDelta?: number;
    segmentsFromOriginDelta?: number;
    segmentsFromP2pDelta?: number;
    peerConnectionsOpenedDelta?: number;
    peerFailuresDelta?: number;
    reconnectsDelta?: number;
    playbackErrorsDelta?: number;
  }): void {
    const clampBytes = (v: unknown) =>
      Math.min(250 * 1024 * 1024, Math.max(0, Math.floor(Number(v || 0) || 0)));
    const clampCount = (v: unknown) =>
      Math.min(5000, Math.max(0, Math.floor(Number(v || 0) || 0)));

    this.clientOriginBytes += clampBytes(report.originBytesDelta);
    this.p2pBytesReceived += clampBytes(report.p2pBytesReceivedDelta);
    this.p2pBytesUploaded += clampBytes(report.p2pBytesUploadedDelta);
    this.segmentsFromOrigin += clampCount(report.segmentsFromOriginDelta);
    this.segmentsFromP2p += clampCount(report.segmentsFromP2pDelta);
    this.peerConnectionsOpened += clampCount(report.peerConnectionsOpenedDelta);
    this.peerFailures += clampCount(report.peerFailuresDelta);
    this.reconnects += clampCount(report.reconnectsDelta);
    this.playbackErrors += clampCount(report.playbackErrorsDelta);
    this.clientReportsCount += 1;
    this.updatedAt = new Date().toISOString();
  }

  public getSnapshot(signalingStats: {
    activeRooms: number;
    activePeers: number;
    activeSeeders: number;
    signalingConnectionsTotal: number;
    signalingMessagesRelayed: number;
    rejectedRelaySignals: number;
    rejectedUnauthorizedJoins: number;
  }): P2pMetricsSnapshot {
    const denom = this.p2pBytesReceived + (this.clientOriginBytes || this.originHttpBytesServed);
    const p2pOffloadPercent =
      denom > 0 ? Math.round((this.p2pBytesReceived / denom) * 1000) / 10 : 0;

    return {
      startedAt: this.startedAt,
      updatedAt: this.updatedAt,
      originHttpBytesServed: this.originHttpBytesServed,
      originHlsSegmentsServed: this.originHlsSegmentsServed,
      originMp4StreamsServed: this.originMp4StreamsServed,
      clientOriginBytes: this.clientOriginBytes,
      p2pBytesReceived: this.p2pBytesReceived,
      p2pBytesUploaded: this.p2pBytesUploaded,
      segmentsFromOrigin: this.segmentsFromOrigin,
      segmentsFromP2p: this.segmentsFromP2p,
      p2pOffloadPercent,
      peerConnectionsOpened: this.peerConnectionsOpened,
      peerFailures: this.peerFailures,
      reconnects: this.reconnects,
      playbackErrors: this.playbackErrors,
      clientReportsCount: this.clientReportsCount,
      activeRooms: signalingStats.activeRooms,
      activePeers: signalingStats.activePeers,
      activeSeeders: signalingStats.activeSeeders,
      signalingConnectionsTotal: signalingStats.signalingConnectionsTotal,
      signalingMessagesRelayed: signalingStats.signalingMessagesRelayed,
      rejectedRelaySignals: signalingStats.rejectedRelaySignals,
      rejectedUnauthorizedJoins: signalingStats.rejectedUnauthorizedJoins,
    };
  }
}

export interface RoomPeer {
  peerId: string;
  videoId: string;
  role: 'seed' | 'peer';
  canSeed: boolean;
  haveChunkCount: number;
  manifestHash: string;
  joinedAtMs: number;
  lastSeenMs: number;
  signalWindowStartMs: number;
  signalWindowCount: number;
  knownNeighbors: Set<string>;
  ws: WebSocket;
}

export interface PublicNeighborDescriptor {
  peerId: string;
  role: 'seed' | 'peer';
  canSeed: boolean;
  haveChunkCount: number;
  manifestHash: string;
}

export type VerifySignalJoinFn = (params: {
  videoId: string;
  signalToken: string;
  requestedRole: 'seed' | 'peer';
}) => Promise<{
  authorized: boolean;
  role?: 'seed' | 'peer';
  reason?: string;
}>;

const MAX_SIGNALING_PAYLOAD_BYTES = 24 * 1024;
const MAX_PEERS_PER_ROOM = Math.max(
  100,
  Math.min(100_000, Number(process.env.P2P_MAX_PEERS_PER_ROOM || 5000) || 5000),
);
const MAX_NEIGHBORS_RETURNED = 12;
const MAX_DIRECT_SEED_NEIGHBORS = 6;
const PEER_STALE_TIMEOUT_MS = 65_000;
const SIGNAL_RATE_WINDOW_MS = 10_000;
const SIGNAL_RATE_MAX_MSGS = 120;
const UPGRADE_RATE_WINDOW_MS = 10_000;
const UPGRADE_RATE_MAX_PER_IP = 20;

function sanitizeRoomVideoId(raw: unknown): string {
  return String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .slice(0, 128);
}

function sanitizeManifestHash(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}

export class P2pSignalingCoordinator {
  public readonly wss: WebSocketServer;
  private readonly rooms = new Map<string, Map<string, RoomPeer>>();
  private readonly attachedServers = new WeakSet<HttpServer>();
  private readonly pruneTimer: ReturnType<typeof setInterval>;
  private readonly upgradeIpWindows = new Map<string, { windowStartMs: number; count: number }>();
  private signalingConnectionsTotal = 0;
  private signalingMessagesRelayed = 0;
  private rejectedRelaySignals = 0;
  private rejectedUnauthorizedJoins = 0;

  constructor(
    private readonly options: {
      path?: string;
      verifySignalJoin?: VerifySignalJoinFn;
    } = {},
  ) {
    this.wss = new WebSocketServer({
      noServer: true,
      maxPayload: MAX_SIGNALING_PAYLOAD_BYTES,
    });

    this.wss.on('connection', (ws) => {
      this.handleConnection(ws);
    });

    this.pruneTimer = setInterval(() => {
      this.pruneStalePeers();
    }, 20_000);
    this.pruneTimer.unref?.();
  }

  public get signalPath(): string {
    return this.options.path || '/api/p2p/signal';
  }

  public attachToHttpServer(httpServer: HttpServer): void {
    if (this.attachedServers.has(httpServer)) return;
    this.attachedServers.add(httpServer);

    httpServer.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
      try {
        const parsed = new URL(req.url || '/', 'http://localhost');
        if (parsed.pathname !== this.signalPath) {
          return;
        }
        const forwardedFor = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
        const ipKey = (forwardedFor || req.socket.remoteAddress || 'unknown').slice(0, 64);
        const now = Date.now();
        const bucket = this.upgradeIpWindows.get(ipKey);
        if (!bucket || now - bucket.windowStartMs > UPGRADE_RATE_WINDOW_MS) {
          this.upgradeIpWindows.set(ipKey, { windowStartMs: now, count: 1 });
        } else {
          bucket.count += 1;
          if (bucket.count > UPGRADE_RATE_MAX_PER_IP) {
            socket.write('HTTP/1.1 429 Too Many Requests\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
        }
        this.wss.handleUpgrade(req, socket, head, (ws) => {
          this.wss.emit('connection', ws, req);
        });
      } catch {
        try {
          socket.destroy();
        } catch {
          // Ignore destroy failure
        }
      }
    });
  }

  private sendJson(ws: WebSocket, payload: Record<string, unknown>): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(payload));
    } catch {
      // Ignore closed socket race
    }
  }

  private logSignal(action: string, fields: Record<string, unknown> = {}): void {
    console.info(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: 'telltv_p2p_signal',
        action,
        ...fields,
      }),
    );
  }

  private isContentSeeder(peer: RoomPeer): boolean {
    return peer.canSeed && (peer.role === 'seed' || peer.haveChunkCount > 0);
  }

  private countContentSeeders(room: Map<string, RoomPeer> | undefined): number {
    if (!room) return 0;
    let cnt = 0;
    for (const p of room.values()) {
      if (p.ws.readyState === WebSocket.OPEN && this.isContentSeeder(p)) {
        cnt += 1;
      }
    }
    return cnt;
  }

  private handleConnection(ws: WebSocket): void {
    this.signalingConnectionsTotal += 1;
    let currentPeer: RoomPeer | null = null;
    let joinSeq = 0;

    const detachCurrentPeer = () => {
      if (!currentPeer) return;
      const room = this.rooms.get(currentPeer.videoId);
      if (room) {
        room.delete(currentPeer.peerId);
        const seedersCount = this.countContentSeeders(room);
        this.logSignal('peer_left', {
          videoId: currentPeer.videoId,
          peerId: currentPeer.peerId,
          role: currentPeer.role,
          reason: 'disconnect',
          roomSize: room.size,
          seedersCount,
        });
        for (const neighborId of currentPeer.knownNeighbors) {
          const other = room.get(neighborId);
          if (!other) continue;
          other.knownNeighbors.delete(currentPeer.peerId);
          this.sendJson(other.ws, {
            type: 'peer_left',
            videoId: currentPeer.videoId,
            peerId: currentPeer.peerId,
            roomSize: room.size,
            seedersCount,
          });
        }
        currentPeer.knownNeighbors.clear();
        if (room.size === 0) {
          this.rooms.delete(currentPeer.videoId);
        }
      }
      currentPeer = null;
    };

    ws.on('message', (rawData) => {
      let msg: Record<string, unknown>;
      try {
        const text = typeof rawData === 'string' ? rawData : rawData.toString('utf8');
        if (text.length > MAX_SIGNALING_PAYLOAD_BYTES) {
          this.sendJson(ws, { type: 'error', code: 'PAYLOAD_TOO_LARGE', message: 'Mensaje de señalización excede límite.' });
          return;
        }
        const parsed = JSON.parse(text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
        msg = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      const type = String(msg.type || '').trim();
      if (type === 'ping') {
        if (currentPeer) currentPeer.lastSeenMs = Date.now();
        this.sendJson(ws, { type: 'pong', ts: Date.now() });
        return;
      }

      if (type === 'join') {
        const mySeq = ++joinSeq;
        void (async () => {
          const videoId = sanitizeRoomVideoId(msg.videoId);
          if (!videoId) {
            this.sendJson(ws, { type: 'error', code: 'INVALID_VIDEO_ID', message: 'videoId inválido.' });
            return;
          }

          const requestedRole: 'seed' | 'peer' = msg.role === 'seed' ? 'seed' : 'peer';
          const signalToken = String(msg.signalToken || '').trim();

          let effectiveRole: 'seed' | 'peer' = requestedRole;
          if (this.options.verifySignalJoin) {
            const authCheck = await this.options.verifySignalJoin({
              videoId,
              signalToken,
              requestedRole,
            });
            if (ws.readyState !== WebSocket.OPEN || mySeq !== joinSeq) return;
            if (!authCheck.authorized) {
              this.rejectedUnauthorizedJoins += 1;
              this.logSignal('unauthorized', {
                videoId,
                requestedRole,
                reason: String(authCheck.reason || 'unauthorized').slice(0, 80),
              });
              this.sendJson(ws, {
                type: 'error',
                code: 'UNAUTHORIZED_PEER',
                message: authCheck.reason || 'Par no autorizado para unirse a la sala P2P.',
              });
              return;
            }
            if (authCheck.role === 'seed' || authCheck.role === 'peer') {
              effectiveRole = authCheck.role;
            }
          }

          const haveChunkCount = Math.max(0, Math.min(20_000, Math.floor(Number(msg.haveChunkCount || 0) || 0)));
          const manifestHash = sanitizeManifestHash(msg.manifestHash);
          const canSeed =
            effectiveRole === 'seed'
              ? msg.canSeed !== false && haveChunkCount > 0
              : Boolean(msg.canSeed !== false && haveChunkCount > 0);

          if (currentPeer && currentPeer.videoId === videoId) {
            currentPeer.role = effectiveRole;
            currentPeer.canSeed = canSeed;
            currentPeer.haveChunkCount = haveChunkCount;
            if (manifestHash) currentPeer.manifestHash = manifestHash;
            currentPeer.lastSeenMs = Date.now();
            const existingRoom = this.rooms.get(videoId);
            const peersForJoiner = this.pickNeighborPeers(existingRoom, currentPeer.peerId);
            const seedersCount = this.countContentSeeders(existingRoom);
            if (existingRoom) {
              for (const n of peersForJoiner) {
                currentPeer.knownNeighbors.add(n.peerId);
                existingRoom.get(n.peerId)?.knownNeighbors.add(currentPeer.peerId);
              }
              for (const neighborId of currentPeer.knownNeighbors) {
                const other = existingRoom.get(neighborId);
                if (!other || other.peerId === currentPeer.peerId) continue;
                this.sendJson(other.ws, {
                  type: 'peer_caps',
                  videoId,
                  peerId: currentPeer.peerId,
                  role: currentPeer.role,
                  canSeed: currentPeer.canSeed,
                  haveChunkCount: currentPeer.haveChunkCount,
                  manifestHash: currentPeer.manifestHash,
                  seedersCount,
                });
              }
            }
            this.logSignal('rejoin', {
              videoId,
              peerId: currentPeer.peerId,
              role: currentPeer.role,
              canSeed: currentPeer.canSeed,
              haveChunkCount: currentPeer.haveChunkCount,
              roomSize: existingRoom?.size || 1,
              seedersCount,
              neighborsCount: peersForJoiner.length,
            });
            this.sendJson(ws, {
              type: 'joined',
              videoId,
              peerId: currentPeer.peerId,
              role: currentPeer.role,
              roomSize: existingRoom?.size || 1,
              seedersCount,
              peers: peersForJoiner,
              iceServers: getP2pIceServers().iceServers,
            });
            return;
          }

          detachCurrentPeer();

          let room = this.rooms.get(videoId);
          if (!room) {
            room = new Map<string, RoomPeer>();
            this.rooms.set(videoId, room);
          }
          if (room.size >= MAX_PEERS_PER_ROOM) {
            this.logSignal('room_full', { videoId, roomSize: room.size });
            this.sendJson(ws, {
              type: 'room_full',
              videoId,
              code: 'ROOM_CAPACITY_REACHED',
              message: 'Sala P2P completa. Inténtalo nuevamente en unos segundos.',
            });
            return;
          }

          // Strict privacy: expose ONLY random ephemeral peerId & content availability, never UID/email/IP.
          const peerId = `p_${crypto.randomBytes(8).toString('hex')}`;
          const now = Date.now();
          const peer: RoomPeer = {
            peerId,
            videoId,
            role: effectiveRole,
            canSeed,
            haveChunkCount,
            manifestHash,
            joinedAtMs: now,
            lastSeenMs: now,
            signalWindowStartMs: now,
            signalWindowCount: 0,
            knownNeighbors: new Set<string>(),
            ws,
          };
          currentPeer = peer;

          const peersForJoiner = this.pickNeighborPeers(room, peerId);
          for (const neighbor of peersForJoiner) {
            peer.knownNeighbors.add(neighbor.peerId);
            room.get(neighbor.peerId)?.knownNeighbors.add(peerId);
          }
          room.set(peerId, peer);
          const seedersCount = this.countContentSeeders(room);

          this.logSignal('join', {
            videoId,
            peerId,
            role: effectiveRole,
            canSeed,
            haveChunkCount,
            roomSize: room.size,
            seedersCount,
            neighborsCount: peersForJoiner.length,
          });

          this.sendJson(ws, {
            type: 'joined',
            videoId,
            peerId,
            role: effectiveRole,
            roomSize: room.size,
            seedersCount,
            peers: peersForJoiner,
            iceServers: getP2pIceServers().iceServers,
          });

          const peerDesc: PublicNeighborDescriptor = {
            peerId,
            role: peer.role,
            canSeed: peer.canSeed,
            haveChunkCount: peer.haveChunkCount,
            manifestHash: peer.manifestHash,
          };

          for (const neighbor of peersForJoiner) {
            const target = room.get(neighbor.peerId);
            if (target) {
              this.sendJson(target.ws, {
                type: 'peer_joined',
                videoId,
                peerId: peerDesc.peerId,
                role: peerDesc.role,
                canSeed: peerDesc.canSeed,
                haveChunkCount: peerDesc.haveChunkCount,
                manifestHash: peerDesc.manifestHash,
                roomSize: room.size,
                seedersCount,
              });
            }
          }
        })();
        return;
      }

      if (type === 'manifest_status') {
        if (!currentPeer) return;
        const now = Date.now();
        currentPeer.lastSeenMs = now;
        const rawCount = Number(msg.haveChunkCount);
        const nextCount = Number.isFinite(rawCount)
          ? Math.max(0, Math.min(20_000, Math.floor(rawCount)))
          : currentPeer.haveChunkCount;
        const nextHash = sanitizeManifestHash(msg.manifestHash);
        const nextCanSeed =
          currentPeer.role === 'seed'
            ? msg.canSeed !== false && nextCount > 0
            : Boolean(msg.canSeed !== false && nextCount > 0);
        const prevCount = currentPeer.haveChunkCount;
        const prevCanSeed = currentPeer.canSeed;
        currentPeer.haveChunkCount = nextCount;
        currentPeer.canSeed = nextCanSeed;
        if (nextHash) currentPeer.manifestHash = nextHash;

        const room = this.rooms.get(currentPeer.videoId);
        if (room) {
          const seedersCount = this.countContentSeeders(room);
          let notified = 0;
          for (const neighborId of currentPeer.knownNeighbors) {
            const other = room.get(neighborId);
            if (!other || other.peerId === currentPeer.peerId) continue;
            this.sendJson(other.ws, {
              type: 'peer_caps',
              videoId: currentPeer.videoId,
              peerId: currentPeer.peerId,
              role: currentPeer.role,
              canSeed: currentPeer.canSeed,
              haveChunkCount: currentPeer.haveChunkCount,
              manifestHash: currentPeer.manifestHash,
              seedersCount,
            });
            notified += 1;
          }
          if (
            prevCanSeed !== nextCanSeed ||
            (prevCount === 0 && nextCount > 0) ||
            (currentPeer.role === 'seed' && prevCount !== nextCount)
          ) {
            this.logSignal('manifest_status', {
              videoId: currentPeer.videoId,
              peerId: currentPeer.peerId,
              role: currentPeer.role,
              canSeed: currentPeer.canSeed,
              haveChunkCount: currentPeer.haveChunkCount,
              seedersCount,
              notified,
            });
          }
        }
        return;
      }

      if (type === 'leave') {
        detachCurrentPeer();
        return;
      }

      if (type === 'signal') {
        if (!currentPeer) return;
        const now = Date.now();
        currentPeer.lastSeenMs = now;

        if (now - currentPeer.signalWindowStartMs > SIGNAL_RATE_WINDOW_MS) {
          currentPeer.signalWindowStartMs = now;
          currentPeer.signalWindowCount = 0;
        }
        currentPeer.signalWindowCount += 1;
        if (currentPeer.signalWindowCount > SIGNAL_RATE_MAX_MSGS) {
          this.logSignal('rate_limited', {
            videoId: currentPeer.videoId,
            peerId: currentPeer.peerId,
          });
          this.sendJson(ws, {
            type: 'error',
            code: 'SIGNAL_RATE_LIMITED',
            message: 'Demasiados mensajes de señalización WebRTC.',
          });
          return;
        }

        const targetPeerId = String(msg.targetPeerId || '').trim();
        if (!targetPeerId || targetPeerId === currentPeer.peerId) return;

        // Validate SDP/ICE object structure and strictly block any TURN relay candidates
        const rawDataObj = msg.data;
        if (!rawDataObj || typeof rawDataObj !== 'object' || Array.isArray(rawDataObj)) return;
        const payloadObj = rawDataObj as {
          sdp?: { type?: unknown; sdp?: unknown };
          candidate?: { candidate?: unknown; sdpMid?: unknown; sdpMLineIndex?: unknown };
        };

        const sanitizedData: Record<string, unknown> = {};
        if (payloadObj.sdp && typeof payloadObj.sdp === 'object') {
          const sdpType = String(payloadObj.sdp.type || '').trim();
          const sdpBody = String(payloadObj.sdp.sdp || '');
          if (
            (sdpType !== 'offer' && sdpType !== 'answer' && sdpType !== 'pranswer' && sdpType !== 'rollback') ||
            sdpBody.length > 16 * 1024
          ) {
            return;
          }
          if (containsRelayIceCandidate(sdpBody)) {
            this.rejectedRelaySignals += 1;
            this.logSignal('relay_blocked', {
              videoId: currentPeer.videoId,
              fromPeerId: currentPeer.peerId,
              kind: 'sdp',
            });
            this.sendJson(ws, {
              type: 'error',
              code: 'TURN_RELAY_FORBIDDEN',
              message: 'Candidatos ICE tipo relay/TURN prohibidos en Tell TV.',
            });
            return;
          }
          sanitizedData.sdp = { type: sdpType, sdp: sdpBody };
        } else if (payloadObj.candidate && typeof payloadObj.candidate === 'object') {
          const candLine = String(payloadObj.candidate.candidate || '');
          if (candLine.length > 2048) return;
          if (containsRelayIceCandidate(candLine)) {
            this.rejectedRelaySignals += 1;
            this.logSignal('relay_blocked', {
              videoId: currentPeer.videoId,
              fromPeerId: currentPeer.peerId,
              kind: 'candidate',
            });
            this.sendJson(ws, {
              type: 'error',
              code: 'TURN_RELAY_FORBIDDEN',
              message: 'Candidato ICE relay/TURN bloqueado.',
            });
            return;
          }
          sanitizedData.candidate = {
            candidate: candLine,
            ...(payloadObj.candidate.sdpMid !== undefined ? { sdpMid: payloadObj.candidate.sdpMid } : {}),
            ...(payloadObj.candidate.sdpMLineIndex !== undefined
              ? { sdpMLineIndex: payloadObj.candidate.sdpMLineIndex }
              : {}),
          };
        } else {
          return;
        }

        const room = this.rooms.get(currentPeer.videoId);
        if (!room) return;
        const target = room.get(targetPeerId);
        if (!target || target.ws.readyState !== WebSocket.OPEN) return;
        if (
          !currentPeer.knownNeighbors.has(targetPeerId) &&
          !target.knownNeighbors.has(currentPeer.peerId)
        ) {
          this.logSignal('neighbor_drop', {
            videoId: currentPeer.videoId,
            fromPeerId: currentPeer.peerId,
            toPeerId: targetPeerId,
          });
          return;
        }

        // Forward WebRTC SDP/ICE payload strictly ephemeral in memory without server inspecting video content
        this.signalingMessagesRelayed += 1;
        if (sanitizedData.sdp && typeof sanitizedData.sdp === 'object') {
          this.logSignal('sdp_relayed', {
            videoId: currentPeer.videoId,
            fromPeerId: currentPeer.peerId,
            toPeerId: targetPeerId,
            sdpType: (sanitizedData.sdp as { type?: string }).type,
          });
        } else if (
          sanitizedData.candidate &&
          typeof sanitizedData.candidate === 'object' &&
          currentPeer.signalWindowCount <= 8
        ) {
          this.logSignal('ice_candidate_relayed', {
            videoId: currentPeer.videoId,
            fromPeerId: currentPeer.peerId,
            toPeerId: targetPeerId,
            candType: extractIceCandidateType(
              (sanitizedData.candidate as { candidate?: unknown }).candidate,
            ),
          });
        }
        this.sendJson(target.ws, {
          type: 'signal',
          videoId: currentPeer.videoId,
          fromPeerId: currentPeer.peerId,
          data: sanitizedData,
        });
      }
    });

    ws.on('close', () => {
      detachCurrentPeer();
    });

    ws.on('error', () => {
      detachCurrentPeer();
    });
  }

  private pickNeighborPeers(
    room: Map<string, RoomPeer> | undefined,
    excludePeerId: string,
  ): PublicNeighborDescriptor[] {
    if (!room) return [];
    const seeds: Array<{ entry: RoomPeer; desc: PublicNeighborDescriptor }> = [];
    const chunkPeers: Array<{ entry: RoomPeer; desc: PublicNeighborDescriptor }> = [];
    const others: Array<{ entry: RoomPeer; desc: PublicNeighborDescriptor }> = [];
    for (const entry of room.values()) {
      if (entry.peerId === excludePeerId) continue;
      if (entry.ws.readyState !== WebSocket.OPEN) continue;
      const desc: PublicNeighborDescriptor = {
        peerId: entry.peerId,
        role: entry.role,
        canSeed: entry.canSeed,
        haveChunkCount: entry.haveChunkCount,
        manifestHash: entry.manifestHash,
      };
      if (entry.role === 'seed' && entry.canSeed) {
        seeds.push({ entry, desc });
      } else if (entry.canSeed && entry.haveChunkCount > 0) {
        chunkPeers.push({ entry, desc });
      } else {
        others.push({ entry, desc });
      }
    }

    const shuffle = <T>(arr: T[]) => {
      for (let i = arr.length - 1; i > 0; i -= 1) {
        const j = crypto.randomInt(i + 1);
        const tmp = arr[i];
        arr[i] = arr[j];
        arr[j] = tmp;
      }
    };

    // Prioritize under-utilized seeds first, avoiding overloading a single seed peer
    const availableSeeds = seeds.filter((s) => s.entry.knownNeighbors.size < MAX_DIRECT_SEED_NEIGHBORS);
    availableSeeds.sort((a, b) => a.entry.knownNeighbors.size - b.entry.knownNeighbors.size);
    const saturatedSeeds = seeds.filter((s) => s.entry.knownNeighbors.size >= MAX_DIRECT_SEED_NEIGHBORS);

    chunkPeers.sort((a, b) => {
      if (b.desc.haveChunkCount !== a.desc.haveChunkCount) {
        return b.desc.haveChunkCount - a.desc.haveChunkCount;
      }
      return a.entry.knownNeighbors.size - b.entry.knownNeighbors.size;
    });
    shuffle(others);

    const ordered =
      availableSeeds.length > 0 || chunkPeers.length > 0
        ? [...availableSeeds, ...chunkPeers, ...others, ...saturatedSeeds]
        : [...saturatedSeeds, ...others];

    return ordered.slice(0, MAX_NEIGHBORS_RETURNED).map((item) => item.desc);
  }

  private pruneStalePeers(nowMs = Date.now()): void {
    for (const [ip, bucket] of this.upgradeIpWindows.entries()) {
      if (nowMs - bucket.windowStartMs > UPGRADE_RATE_WINDOW_MS * 2) {
        this.upgradeIpWindows.delete(ip);
      }
    }
    for (const [videoId, room] of this.rooms.entries()) {
      for (const [peerId, peer] of room.entries()) {
        if (
          peer.ws.readyState !== WebSocket.OPEN ||
          nowMs - peer.lastSeenMs > PEER_STALE_TIMEOUT_MS
        ) {
          room.delete(peerId);
          const seedersCount = this.countContentSeeders(room);
          this.logSignal('peer_left', {
            videoId,
            peerId,
            role: peer.role,
            reason: 'stale',
            roomSize: room.size,
            seedersCount,
          });
          for (const neighborId of peer.knownNeighbors) {
            const other = room.get(neighborId);
            if (!other) continue;
            other.knownNeighbors.delete(peerId);
            this.sendJson(other.ws, {
              type: 'peer_left',
              videoId,
              peerId,
              roomSize: room.size,
              seedersCount,
            });
          }
          peer.knownNeighbors.clear();
          try {
            peer.ws.terminate();
          } catch {
            // Ignore terminate error
          }
        }
      }
      if (room.size === 0) {
        this.rooms.delete(videoId);
      }
    }
  }

  public hasActivePeers(videoId: string): boolean {
    const clean = sanitizeRoomVideoId(videoId);
    const room = this.rooms.get(clean);
    return Boolean(room && room.size > 0);
  }

  public hasContentSeeder(videoId: string): boolean {
    const clean = sanitizeRoomVideoId(videoId);
    const room = this.rooms.get(clean);
    return this.countContentSeeders(room) > 0;
  }

  public closeRoom(videoId: string, reason = 'broadcast_finished'): number {
    const clean = sanitizeRoomVideoId(videoId);
    const room = this.rooms.get(clean);
    if (!room) return 0;
    const count = room.size;
    this.logSignal('room_closed', {
      videoId: clean,
      reason,
      closedPeers: count,
    });
    for (const peer of room.values()) {
      this.sendJson(peer.ws, {
        type: 'room_closed',
        videoId: clean,
        reason,
      });
      try {
        peer.ws.close(1000, reason);
      } catch {
        // Ignore close failure
      }
    }
    this.rooms.delete(clean);
    return count;
  }

  public closeFinishedRooms(
    isFinished: (videoId: string) => boolean,
    reason = 'broadcast_finished',
  ): number {
    let closedCount = 0;
    for (const videoId of Array.from(this.rooms.keys())) {
      if (isFinished(videoId)) {
        closedCount += this.closeRoom(videoId, reason);
      }
    }
    return closedCount;
  }

  public getStats(): {
    activeRooms: number;
    activePeers: number;
    activeSeeders: number;
    signalingConnectionsTotal: number;
    signalingMessagesRelayed: number;
    rejectedRelaySignals: number;
    rejectedUnauthorizedJoins: number;
  } {
    let activePeers = 0;
    let activeSeeders = 0;
    for (const room of this.rooms.values()) {
      activePeers += room.size;
      activeSeeders += this.countContentSeeders(room);
    }
    return {
      activeRooms: this.rooms.size,
      activePeers,
      activeSeeders,
      signalingConnectionsTotal: this.signalingConnectionsTotal,
      signalingMessagesRelayed: this.signalingMessagesRelayed,
      rejectedRelaySignals: this.rejectedRelaySignals,
      rejectedUnauthorizedJoins: this.rejectedUnauthorizedJoins,
    };
  }

  public shutdown(): void {
    clearInterval(this.pruneTimer);
    for (const room of this.rooms.values()) {
      for (const peer of room.values()) {
        try {
          peer.ws.close(1001, 'server_shutdown');
        } catch {
          // Ignore close error
        }
      }
    }
    this.rooms.clear();
    try {
      this.wss.close();
    } catch {
      // Ignore wss close error
    }
  }
}
