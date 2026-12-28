import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import { detectFfmpegAvailability } from '../server-hls.ts';
import {
  type StorageObjectAdapter,
  type StorageObjectMetadata,
  SupabaseStorageAdapter,
} from '../server-storage.ts';
import {
  P2P_UNAVAILABLE_BLOCK_MESSAGE,
  P2pConnectionError,
  type P2pChunkManifest,
  containsRelayIceCandidate,
  sanitizeStunOnlyIceServers,
} from '../src/shared/p2p.ts';
import {
  P2pSwarmClient,
  type PeerConnectionLike,
  type PeerDataChannelLike,
  type WebSocketLike,
} from '../src/lib/p2p/p2pSwarmClient.ts';
import {
  deleteSeedVideo,
  getSeedVideo,
  saveSeedVideoFromBlob,
  syncUploadedVideoToSeedStore,
  updateSeedVideoSchedule,
  verifyStoredSeedIntegrity,
} from '../src/lib/p2p/p2pSeedStore.ts';
import { evaluateP2pConstraints } from '../src/lib/p2p/deviceConstraints.ts';
import { DEFAULT_P2P_PREFERENCES } from '../src/lib/p2p/p2pPreferences.ts';

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();

  public async deleteObject(storagePath: string): Promise<void> {
    this.objects.delete(storagePath.replace(/^\/+/, ''));
  }

  public async objectExists(storagePath: string): Promise<boolean> {
    return this.objects.has(storagePath.replace(/^\/+/, ''));
  }

  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    return this.objects.get(storagePath.replace(/^\/+/, ''))?.metadata ?? null;
  }

  public async listObjects(prefix: string) {
    const out: Array<{ path: string; updatedAtMs: number; sizeBytes: number }> = [];
    for (const [objPath, entry] of this.objects.entries()) {
      if (objPath.startsWith(prefix)) {
        out.push({
          path: objPath,
          updatedAtMs: entry.metadata.updatedAtMs ?? Date.now(),
          sizeBytes: entry.metadata.sizeBytes,
        });
      }
    }
    return out;
  }
}

async function startMockSupabaseServer(expectedSecret: string, bucketName = 'tell-tv-videos') {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;

    if (
      (req.method === 'GET' || req.method === 'HEAD') &&
      pathname.startsWith(`/storage/v1/object/sign/${bucketName}/`)
    ) {
      const objPath = decodeURIComponent(
        pathname.slice(`/storage/v1/object/sign/${bucketName}/`.length),
      );
      const found = objects.get(objPath);
      if (!found || urlObj.searchParams.get('token') !== 'ok') {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', found.contentType);
      res.setHeader('Content-Length', String(found.bytes.length));
      if (req.method === 'HEAD') {
        res.end();
        return;
      }
      res.end(found.bytes);
      return;
    }

    const auth = req.headers.authorization || '';
    const apikey = String(req.headers.apikey || '');
    if (auth !== `Bearer ${expectedSecret}` || apikey !== expectedSecret) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyBuf = Buffer.concat(chunks);

    if (req.method === 'GET' && pathname === `/storage/v1/bucket/${bucketName}`) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: bucketName, name: bucketName, public: false }));
      return;
    }

    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/${bucketName}/`)) {
      const objPath = decodeURIComponent(pathname.slice(`/storage/v1/object/${bucketName}/`.length));
      objects.set(objPath, {
        bytes: bodyBuf,
        contentType: String(req.headers['content-type'] || 'video/mp4'),
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ Key: `${bucketName}/${objPath}` }));
      return;
    }

    if (req.method === 'GET' && pathname.startsWith(`/storage/v1/object/info/${bucketName}/`)) {
      const objPath = decodeURIComponent(pathname.slice(`/storage/v1/object/info/${bucketName}/`.length));
      const found = objects.get(objPath);
      if (!found) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          name: objPath,
          size: found.bytes.length,
          metadata: { size: found.bytes.length, mimetype: found.contentType },
          updated_at: new Date().toISOString(),
        }),
      );
      return;
    }

    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/sign/${bucketName}/`)) {
      const objPath = decodeURIComponent(pathname.slice(`/storage/v1/object/sign/${bucketName}/`.length));
      if (!objects.has(objPath)) {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'Not found' }));
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ signedURL: `/object/sign/${bucketName}/${objPath}?token=ok` }));
      return;
    }

    if (req.method === 'DELETE' && pathname === `/storage/v1/object/${bucketName}`) {
      const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
      for (const prefix of parsed.prefixes || []) {
        objects.delete(prefix);
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([]));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Unhandled mock route', pathname }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed mock Supabase bind');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, objects };
}

async function startHttpApp(
  app: import('express').Express,
  attachWs?: (server: http.Server) => void,
) {
  const server = http.createServer(app);
  attachWs?.(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed bind');
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
  };
}

async function apiJson<T>(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await resp.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: resp.status, data };
}

async function uploadChunksAndComplete(
  baseUrl: string,
  token: string,
  params: {
    reservationId: string;
    cycleId: string;
    filePath: string;
    fileName?: string;
    durationSeconds?: number;
  },
) {
  const buf = fs.readFileSync(params.filePath);
  const initRes = await apiJson<{ uploadId: string; chunkSize: number; offset: number }>(
    baseUrl,
    '/api/media/upload/init',
    {
      method: 'POST',
      token,
      body: {
        reservationId: params.reservationId,
        cycleId: params.cycleId,
        segmentType: 'free',
        fileName: params.fileName || path.basename(params.filePath),
        mimeType: 'video/mp4',
        totalBytes: buf.length,
        fileFingerprint: `fp_${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12)}`,
        durationSeconds: params.durationSeconds ?? 4,
      },
    },
  );
  assert.equal(initRes.status, 200, JSON.stringify(initRes.data));
  const chunkSize = initRes.data.chunkSize || 4 * 1024 * 1024;
  for (let off = initRes.data.offset || 0; off < buf.length; off += chunkSize) {
    const slice = buf.subarray(off, Math.min(buf.length, off + chunkSize));
    const put = await fetch(
      `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=${off}`,
      {
        method: 'PUT',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(slice),
      },
    );
    assert.equal(put.status, 200);
  }
  const completeRes = await apiJson<Record<string, unknown>>(
    baseUrl,
    `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}`,
    { method: 'POST', token, body: {} },
  );
  assert.equal(completeRes.status, 200, JSON.stringify(completeRes.data));
  return completeRes.data;
}

function createWsAdapter(url: string): WebSocketLike {
  const ws = new WebSocket(url);
  const adapter: WebSocketLike = {
    get readyState() {
      return ws.readyState;
    },
    onopen: null,
    onmessage: null,
    onclose: null,
    onerror: null,
    send: (data: string) => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(data);
      }
    },
    close: () => {
      try {
        ws.close();
      } catch {
        // Ignore
      }
    },
  };
  ws.on('open', () => adapter.onopen?.());
  ws.on('message', (raw) => {
    const str = typeof raw === 'string' ? raw : Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    adapter.onmessage?.({ data: str });
  });
  ws.on('close', (code, reason) => {
    adapter.onclose?.({ code, reason: reason?.toString('utf8') });
  });
  ws.on('error', () => {
    adapter.onerror?.();
  });
  return adapter;
}

/**
 * Deterministic direct WebRTC peer bridge paired via real WebSocket SDP/ICE signaling.
 * Allows testing STUN/host ICE stats verification, relay rejection, corrupt-chunk detection, and mid-playback drop.
 */
class DirectMeshTestHarness {
  private readonly connections = new Set<HarnessPeerConnection>();

  public createPeerFactory(opts: {
    candidateType?: 'host' | 'srflx' | 'relay';
    corruptFirstBinaryPacket?: boolean;
    failIce?: boolean;
    onFirstBinarySent?: () => void;
  } = {}) {
    return () => {
      const pc = new HarnessPeerConnection(
        this,
        opts.candidateType || 'srflx',
        Boolean(opts.corruptFirstBinaryPacket),
        Boolean(opts.failIce),
        opts.onFirstBinarySent,
      );
      this.connections.add(pc);
      return pc;
    };
  }

  public tryLink(offerPc: HarnessPeerConnection, offerSessionTag: string, answerPc: HarnessPeerConnection, answerSessionTag: string): void {
    offerPc.remotePeer = answerPc;
    answerPc.remotePeer = offerPc;
    offerPc.sessionTag = offerSessionTag;
    answerPc.sessionTag = answerSessionTag;
  }

  public pairBySignalingTag(a: HarnessPeerConnection, b: HarnessPeerConnection): void {
    a.remotePeer = b;
    b.remotePeer = a;
    a.emitConnectedAndOpenChannels();
    b.emitConnectedAndOpenChannels();
  }

  public findByTag(tag: string): HarnessPeerConnection | undefined {
    for (const c of this.connections) {
      if (c.localTag === tag) return c;
    }
    return undefined;
  }

  public dropAll(): void {
    for (const c of this.connections) {
      c.forceDrop();
    }
  }
}

class HarnessDataChannel implements PeerDataChannelLike {
  public readyState = 'connecting';
  public binaryType = 'arraybuffer';
  public bufferedAmount = 0;
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public peerChannel: HarnessDataChannel | null = null;

  constructor(
    public readonly label: string,
    private readonly corruptBinaryOnce: { remaining: boolean },
    private readonly binarySentHook?: { fired: boolean; fn?: () => void },
  ) {}

  public openWith(other: HarnessDataChannel): void {
    this.peerChannel = other;
    other.peerChannel = this;
    this.readyState = 'open';
    other.readyState = 'open';
    queueMicrotask(() => {
      this.onopen?.();
      other.onopen?.();
    });
  }

  public send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open' || !this.peerChannel || this.peerChannel.readyState !== 'open') {
      throw new Error('DataChannel closed');
    }
    let payload: unknown = data;
    if (typeof data !== 'string') {
      const view =
        data instanceof ArrayBuffer
          ? new Uint8Array(data).slice()
          : new Uint8Array(data.buffer, data.byteOffset, data.byteLength).slice();
      if (this.corruptBinaryOnce.remaining && view.byteLength > 24) {
        this.corruptBinaryOnce.remaining = false;
        // Corrupt payload bytes (after the TTVP frame header) so SHA-256 verification catches it
        view[view.byteLength - 1] = view[view.byteLength - 1] ^ 0xff;
        view[view.byteLength - 2] = view[view.byteLength - 2] ^ 0xaa;
      }
      payload = view.buffer;
      if (this.binarySentHook?.fn && !this.binarySentHook.fired) {
        this.binarySentHook.fired = true;
        const cb = this.binarySentHook.fn;
        queueMicrotask(() => cb());
      }
    }
    const target = this.peerChannel;
    queueMicrotask(() => {
      if (target.readyState === 'open') {
        target.onmessage?.({ data: payload });
      }
    });
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    if (this.peerChannel && this.peerChannel.readyState !== 'closed') {
      this.peerChannel.readyState = 'closed';
      this.peerChannel.onclose?.();
    }
  }
}

class HarnessPeerConnection implements PeerConnectionLike {
  public iceConnectionState = 'new';
  public connectionState = 'new';
  public onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public ondatachannel: ((ev: { channel: PeerDataChannelLike }) => void) | null = null;

  public localTag = `tag_${crypto.randomBytes(6).toString('hex')}`;
  public sessionTag = '';
  public remotePeer: HarnessPeerConnection | null = null;
  private localChannels: HarnessDataChannel[] = [];
  private connectedEmitted = false;
  private readonly corruptFlag: { remaining: boolean };
  private readonly binarySentHook: { fired: boolean; fn?: () => void };

  constructor(
    private readonly harness: DirectMeshTestHarness,
    private readonly candidateType: 'host' | 'srflx' | 'relay',
    corruptFirstBinaryPacket: boolean,
    private readonly failIce: boolean = false,
    onFirstBinarySent?: () => void,
  ) {
    this.corruptFlag = { remaining: corruptFirstBinaryPacket };
    this.binarySentHook = { fired: false, fn: onFirstBinarySent };
  }

  public createDataChannel(label: string): PeerDataChannelLike {
    const dc = new HarnessDataChannel(label, this.corruptFlag, this.binarySentHook);
    this.localChannels.push(dc);
    return dc;
  }

  public async createOffer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'offer',
      sdp: `v=0\r\no=- 1 1 IN IP4 127.0.0.1\r\na=x-telltv-tag:${this.localTag}\r\n`,
    };
  }

  public async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return {
      type: 'answer',
      sdp: `v=0\r\no=- 2 2 IN IP4 127.0.0.1\r\na=x-telltv-tag:${this.localTag}\r\n`,
    };
  }

  public async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {
    queueMicrotask(() => {
      if (this.iceConnectionState === 'closed') return;
      this.onicecandidate?.({
        candidate: {
          candidate: `candidate:1 1 UDP 2122252543 198.51.100.2 54321 typ ${this.candidateType}`,
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      });
    });
  }

  public async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    const match = String(desc.sdp || '').match(/a=x-telltv-tag:([^\r\n]+)/);
    if (match?.[1]) {
      const other = this.harness.findByTag(match[1]);
      if (other && other !== this) {
        this.harness.pairBySignalingTag(this, other);
      }
    }
  }

  public async addIceCandidate(_cand: RTCIceCandidateInit): Promise<void> {
    // ICE validated over signaling channel
  }

  public emitConnectedAndOpenChannels(): void {
    if (this.connectedEmitted || !this.remotePeer || this.iceConnectionState === 'closed') return;
    this.connectedEmitted = true;
    if (this.failIce || this.remotePeer.failIce) {
      this.iceConnectionState = 'failed';
      this.connectionState = 'failed';
      queueMicrotask(() => {
        this.oniceconnectionstatechange?.();
        this.onconnectionstatechange?.();
      });
      return;
    }
    this.iceConnectionState = 'connected';
    this.connectionState = 'connected';
    this.oniceconnectionstatechange?.();
    this.onconnectionstatechange?.();

    for (const dc of this.localChannels) {
      if (dc.readyState === 'connecting' && this.remotePeer) {
        const remoteDc = new HarnessDataChannel(
          dc.label,
          this.remotePeer.corruptFlag,
          this.remotePeer.binarySentHook,
        );
        this.remotePeer.ondatachannel?.({ channel: remoteDc });
        dc.openWith(remoteDc);
      }
    }
  }

  public async getStats(): Promise<Iterable<[string, Record<string, unknown>]>> {
    const cType = this.remotePeer?.candidateType === 'relay' || this.candidateType === 'relay'
      ? 'relay'
      : this.candidateType;
    return new Map<string, Record<string, unknown>>([
      [
        'pair_1',
        {
          type: 'candidate-pair',
          state: 'succeeded',
          nominated: true,
          localCandidateId: 'loc_1',
          remoteCandidateId: 'rem_1',
        },
      ],
      ['loc_1', { type: 'local-candidate', candidateType: cType }],
      ['rem_1', { type: 'remote-candidate', candidateType: cType }],
    ]);
  }

  public forceDrop(): void {
    this.iceConnectionState = 'failed';
    this.connectionState = 'failed';
    for (const dc of this.localChannels) dc.close();
    this.oniceconnectionstatechange?.();
  }

  public close(): void {
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
    for (const dc of this.localChannels) dc.close();
  }
}

describe('TELL TV — Distribución P2P Directa Obligatoria (Sin TURN, Sin HLS, Sin Fallback HTTP)', () => {
  let tmpDir = '';
  let mp4Path = '';
  const sbSecret = 'sb-direct-p2p-secret';
  const prevIceEnv = process.env.P2P_ICE_SERVERS_JSON;

  const tokenVerifier = async (token: string): Promise<VerifiedFirebaseUser> => {
    if (token === 'tok_admin') {
      return {
        uid: 'uid_admin',
        email: 'delaguila2997@gmail.com',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    if (token.startsWith('tok_u')) {
      const idx = token.replace('tok_u', '');
      return {
        uid: `uid_u${idx}`,
        email: `u${idx}@telltv.test`,
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    throw new Error('Token inválido');
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-p2p-direct-'));
    mp4Path = path.join(tmpDir, 'sample_direct.mp4');
    const ff = detectFfmpegAvailability();
    assert.equal(ff.available, true, 'FFmpeg requerido para generar MP4 de prueba');
    execFileSync(
      ff.binaryPath!,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=size=360x640:rate=24:duration=4',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=4',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-b:v',
        '900k',
        '-c:a',
        'aac',
        '-shortest',
        mp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    if (prevIceEnv === undefined) {
      delete process.env.P2P_ICE_SERVERS_JSON;
    } else {
      process.env.P2P_ICE_SERVERS_JSON = prevIceEnv;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Rechaza cualquier TURN/relay en ICE y señalización, deshabilita HLS/HTTP para espectadores, preserva avatares/moderación y no escribe en BD si falla P2P', async () => {
    process.env.P2P_ICE_SERVERS_JSON = JSON.stringify([
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'turn:relay.example.com:3478', username: 'u', credential: 'p' },
      { urls: ['turns:relay2.example.com:5349', 'stun:stun1.l.google.com:19302'] },
    ]);

    const sanitized = sanitizeStunOnlyIceServers(JSON.parse(process.env.P2P_ICE_SERVERS_JSON));
    assert.equal(sanitized.length, 2);
    assert.ok(sanitized.every((s) => (Array.isArray(s.urls) ? s.urls : [s.urls]).every((u) => u.startsWith('stun:'))));
    assert.equal(containsRelayIceCandidate('candidate:1 1 UDP 1 1.2.3.4 3478 typ relay'), true);

    const testRoot = path.join(tmpDir, 'srv_strict');
    const mockSb = await startMockSupabaseServer(sbSecret, 'tell-tv-videos');
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, 'tell-tv-videos');
    const fbStorage = new MockStorageAdapter();

    const instance = await createTellTvApp({
      dataDir: testRoot,
      env: 'sandbox',
      storageAdapter: fbStorage,
      supabaseAdapter,
      verifyTokenOverride: tokenVerifier,
      enableAutoSweep: false,
      mountFrontend: false,
      disableHlsPrewarm: true,
      playbackDeliveryMode: 'p2p_only',
    });
    const { server, baseUrl, wsBaseUrl } = await startHttpApp(
      instance.app,
      instance.attachWebSocketUpgrade,
    );

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_u1',
        email: 'u1@telltv.test',
        username: 'direct_u1',
        channelName: 'Direct U1',
        status: 'active',
        updatedAt: nowIso,
      });

      // 1. Config enforces STUN-only, P2P-only, zero TURN, zero HLS
      const cfg = await apiJson<{
        p2pOnly: boolean;
        hlsAvailable: boolean;
        turnConfigured: boolean;
        iceServers: RTCIceServer[];
      }>(baseUrl, '/api/p2p/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.data.p2pOnly, true);
      assert.equal(cfg.data.hlsAvailable, false);
      assert.equal(cfg.data.turnConfigured, false);
      for (const entry of cfg.data.iceServers) {
        const urls = Array.isArray(entry.urls) ? entry.urls : [entry.urls];
        assert.ok(urls.every((u) => u.startsWith('stun:')));
      }

      // 2. Device constraints never block P2P reception on cellular/saveData/lowBattery
      const cellularCheck = evaluateP2pConstraints({
        prefs: { ...DEFAULT_P2P_PREFERENCES, wifiOnly: true },
        runtime: {
          webrtcSupported: true,
          networkType: 'cellular',
          saveData: true,
          batteryLevel: 0.1,
          batteryCharging: false,
          isHidden: false,
        },
        uploadedBytesThisHour: 0,
      });
      assert.equal(cellularCheck.canReceiveP2p, true);
      assert.equal(cellularCheck.canSeedP2p, false);

      // 3. Reserve current active slot & upload compressed MP4
      const liveNow = await apiJson<{ clock: { cycleId: string; currentSegmentNumber: number } }>(
        baseUrl,
        '/api/schedule/now',
      );
      const cycleId = liveNow.data.clock.cycleId;
      const segNum = liveNow.data.clock.currentSegmentNumber;

      const resv = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u1',
          body: { cycleId, segmentNumber: segNum, idempotencyKey: 'p2p_direct_slot' },
        },
      );
      assert.equal(resv.status, 200);

      const uploaded = await uploadChunksAndComplete(baseUrl, 'tok_u1', {
        reservationId: resv.data.reservation.reservationId,
        cycleId,
        filePath: mp4Path,
        fileName: 'direct_only.mp4',
      });
      assert.ok(uploaded.p2pManifest, 'upload/complete debe incluir p2pManifest con hashes SHA-256');
      assert.equal(uploaded.previewUrl, '');

      const sub = await apiJson<{
        video: {
          videoId: string;
          playbackUrl?: string;
          hlsUrl?: string;
          p2pOnly?: boolean;
          p2pManifest?: P2pChunkManifest;
        };
      }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          videoId: 'vid_direct_1',
          reservationId: resv.data.reservation.reservationId,
          title: 'Solo WebRTC Directo',
          mediaUrl: uploaded.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: uploaded.supabasePath,
          mimeType: 'video/mp4',
          fileSizeBytes: uploaded.fileSizeBytes,
          durationSeconds: 4,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash: uploaded.fileHash,
          p2pManifest: uploaded.p2pManifest,
        },
      });
      assert.equal(sub.status, 200);
      assert.equal(sub.data.video.playbackUrl, undefined);
      assert.equal(sub.data.video.hlsUrl, undefined);
      assert.equal(sub.data.video.p2pOnly, true);

      // 4. /api/schedule/now emits P2P manifest + signed signal token + STUN servers, ZERO HTTP playback URLs
      const nowAfter = await apiJson<{
        currentVideo: {
          videoId: string;
          mediaUrl: string;
          playbackUrl?: string;
          hlsUrl?: string;
          p2pOnly?: boolean;
          p2pManifest?: P2pChunkManifest;
          p2pSignalToken?: string;
        } | null;
        p2pIceServers?: RTCIceServer[];
      }>(baseUrl, '/api/schedule/now');
      assert.equal(nowAfter.status, 200);
      assert.ok(nowAfter.data.currentVideo);
      assert.equal(nowAfter.data.currentVideo!.mediaUrl, '');
      assert.equal(nowAfter.data.currentVideo!.playbackUrl, undefined);
      assert.equal(nowAfter.data.currentVideo!.hlsUrl, undefined);
      assert.equal(nowAfter.data.currentVideo!.p2pOnly, true);
      assert.ok(nowAfter.data.currentVideo!.p2pSignalToken);
      assert.ok((nowAfter.data.currentVideo!.p2pManifest?.chunkCount || 0) >= 1);

      // 5. HLS and viewer HTTP streaming endpoints return 410 Gone
      const hlsRes = await fetch(`${baseUrl}/api/media/hls/vid_direct_1/master.m3u8`);
      assert.equal(hlsRes.status, 410);
      const vidHttpRes = await fetch(`${baseUrl}/api/media/video/vid_direct_1`);
      assert.equal(vidHttpRes.status, 410);
      const objHttpRes = await fetch(`${baseUrl}/api/media/object?path=foo`);
      assert.equal(objHttpRes.status, 410);
      const rawMp4Res = await fetch(`${baseUrl}/api/media/clip_no_viewer.mp4`);
      assert.equal(rawMp4Res.status, 410);

      // Profile avatars remain readable (200)
      const avatarPath = path.join(testRoot, 'media', 'test_avatar_ok.png');
      fs.mkdirSync(path.dirname(avatarPath), { recursive: true });
      fs.writeFileSync(avatarPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      const avatarRes = await fetch(`${baseUrl}/api/media/test_avatar_ok.png`);
      assert.equal(avatarRes.status, 200);

      // 6. Admin moderation preview works exclusively for admin; blocked for anonymous & regular users
      const modUnauth = await fetch(`${baseUrl}/api/creator/moderation-media/vid_direct_1`);
      assert.ok(modUnauth.status === 401 || modUnauth.status === 403);
      const modUser = await fetch(`${baseUrl}/api/creator/moderation-media/vid_direct_1`, {
        headers: { Authorization: 'Bearer tok_u1' },
      });
      assert.equal(modUser.status, 403);
      const adminOverview = await apiJson<{
        videos: Array<{ videoId: string; moderationPreviewUrl?: string; playbackUrl?: string }>;
      }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
      assert.equal(adminOverview.status, 200);
      const adminVid = adminOverview.data.videos.find((v) => v.videoId === 'vid_direct_1');
      assert.ok(adminVid?.moderationPreviewUrl);
      assert.equal(adminVid?.playbackUrl, undefined);
      const modAdminPlay = await fetch(`${baseUrl}${adminVid!.moderationPreviewUrl}`);
      assert.equal(modAdminPlay.status, 200);

      // 7. Signaling security: reject unauthorized join & reject relay ICE candidates
      const badWs = new WebSocket(`${wsBaseUrl}/api/p2p/signal`);
      await new Promise<void>((r) => badWs.once('open', () => r()));
      const unauthErr = await new Promise<Record<string, unknown>>((resolve) => {
        badWs.once('message', (d) => resolve(JSON.parse(d.toString())));
        badWs.send(JSON.stringify({ type: 'join', videoId: 'vid_direct_1', signalToken: 'forged' }));
      });
      assert.equal(unauthErr.type, 'error');
      assert.equal(unauthErr.code, 'UNAUTHORIZED_PEER');
      badWs.close();

      // Test relay candidate rejection over WS
      const relayWs = new WebSocket(`${wsBaseUrl}/api/p2p/signal`);
      await new Promise<void>((r) => relayWs.once('open', () => r()));
      const joinedMsg = await new Promise<Record<string, unknown>>((resolve) => {
        relayWs.once('message', (d) => resolve(JSON.parse(d.toString())));
        relayWs.send(
          JSON.stringify({
            type: 'join',
            videoId: 'vid_direct_1',
            signalToken: nowAfter.data.currentVideo!.p2pSignalToken,
            role: 'peer',
          }),
        );
      });
      assert.equal(joinedMsg.type, 'joined');
      assert.match(String(joinedMsg.peerId), /^p_[a-f0-9]+$/);
      const relayErr = await new Promise<Record<string, unknown>>((resolve) => {
        relayWs.once('message', (d) => resolve(JSON.parse(d.toString())));
        relayWs.send(
          JSON.stringify({
            type: 'signal',
            targetPeerId: 'p_nobody',
            data: { candidate: { candidate: 'candidate:1 1 UDP 1 1.2.3.4 3478 typ relay' } },
          }),
        );
      });
      assert.equal(relayErr.type, 'error');
      assert.equal(relayErr.code, 'TURN_RELAY_FORBIDDEN');
      relayWs.close();

      // 8. Real P2pSwarmClient Direct Swarm Transfer (Seed -> Viewer A -> Viewer B), Relay Rejection & Corrupt Chunk Ban + Zero DB writes on failure
      const manifest = nowAfter.data.currentVideo!.p2pManifest!;
      const rawBytes = fs.readFileSync(mp4Path);
      const seedChunks: ArrayBuffer[] = [];
      for (let i = 0; i < manifest.chunkCount; i += 1) {
        const start = i * manifest.chunkSizeBytes;
        const end = Math.min(rawBytes.length, start + manifest.chunkSizeBytes);
        const slice = rawBytes.subarray(start, end);
        seedChunks.push(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength));
      }

      const seedSessions = await apiJson<{
        sessions: Array<{ videoId: string; p2pSignalToken: string }>;
      }>(baseUrl, '/api/p2p/seed-sessions', { token: 'tok_u1' });
      assert.equal(seedSessions.status, 200);
      const seedSession = seedSessions.data.sessions.find((s) => s.videoId === 'vid_direct_1');
      assert.ok(seedSession?.p2pSignalToken);

      const harness = new DirectMeshTestHarness();
      const seedClient = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'seed',
        manifest,
        signalToken: seedSession!.p2pSignalToken,
        iceServers: nowAfter.data.p2pIceServers,
        initialChunks: seedChunks,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: harness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 4000, iceVerifyTimeoutMs: 2000, pingTimeoutMs: 1500 },
      });
      await seedClient.connectAndVerify();

      let lossTriggeredReason = '';
      const viewerA = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'peer',
        manifest,
        signalToken: nowAfter.data.currentVideo!.p2pSignalToken!,
        iceServers: nowAfter.data.p2pIceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: harness.createPeerFactory({ candidateType: 'srflx' }),
        limits: {
          peerConnectTimeoutMs: 4000,
          fragmentTimeoutMs: 3000,
          iceVerifyTimeoutMs: 2000,
          pingTimeoutMs: 1500,
        },
        onMidPlaybackLoss: (reason) => {
          lossTriggeredReason = reason;
        },
      });
      await viewerA.connectAndVerify();
      const blobA = await viewerA.fetchAllChunksDirect();
      const downloadedBufA = Buffer.from(await blobA.arrayBuffer());
      assert.equal(downloadedBufA.length, rawBytes.length);
      assert.equal(
        crypto.createHash('sha256').update(downloadedBufA).digest('hex'),
        crypto.createHash('sha256').update(rawBytes).digest('hex'),
      );
      assert.equal(viewerA.getTelemetry().mode, 'p2p_direct');
      assert.equal(viewerA.getTelemetry().stage, 'ready');
      assert.ok(viewerA.getTelemetry().verifiedDirectPeers >= 1);

      // Complete verified download MUST continue playing locally even after seed disconnects
      viewerA.markPlaybackStarted();
      assert.equal(viewerA.isDownloadComplete(), true);
      seedClient.destroy();
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(lossTriggeredReason, '');
      assert.equal(viewerA.getTelemetry().stage, 'ready');
      viewerA.destroy();

      // Test corrupt chunk rejection + ban AND relay ICE candidate block
      const corruptHarness = new DirectMeshTestHarness();
      const badSeed = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'seed',
        manifest,
        signalToken: seedSession!.p2pSignalToken,
        iceServers: nowAfter.data.p2pIceServers,
        initialChunks: seedChunks,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: corruptHarness.createPeerFactory({
          candidateType: 'srflx',
          corruptFirstBinaryPacket: true,
        }),
        limits: { peerConnectTimeoutMs: 3500, iceVerifyTimeoutMs: 2000, pingTimeoutMs: 1500 },
      });
      await badSeed.connectAndVerify();

      const viewerCorruptCheck = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'peer',
        manifest,
        signalToken: nowAfter.data.currentVideo!.p2pSignalToken!,
        iceServers: nowAfter.data.p2pIceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: corruptHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: {
          peerConnectTimeoutMs: 3500,
          fragmentTimeoutMs: 1200,
          iceVerifyTimeoutMs: 2000,
          pingTimeoutMs: 1500,
        },
      });
      await viewerCorruptCheck.connectAndVerify();
      await assert.rejects(
        () => viewerCorruptCheck.fetchAllChunksDirect(),
        (err: Error) => err.message === P2P_UNAVAILABLE_BLOCK_MESSAGE,
      );
      assert.ok(viewerCorruptCheck.getTelemetry().corruptChunksRejected >= 1);
      viewerCorruptCheck.destroy();
      badSeed.destroy();

      // Snapshot DB state before relay-blocked / no-peer P2P failures -> verify ZERO DB writes
      const dbCountsBefore = {
        videos: instance.db.getAllVideos().length,
        cycleStats: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM cycle_video_stats').get() as { c: number }
        ).c,
        comments: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM comments').get() as { c: number }
        ).c,
        likes: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM video_likes').get() as { c: number }
        ).c,
        logs: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM activity_logs').get() as { c: number }
        ).c,
      };

      const relayHarness = new DirectMeshTestHarness();
      const relayPeer = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'seed',
        manifest,
        signalToken: seedSession!.p2pSignalToken,
        iceServers: nowAfter.data.p2pIceServers,
        initialChunks: seedChunks,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: relayHarness.createPeerFactory({ candidateType: 'relay' }),
        limits: { peerConnectTimeoutMs: 900, iceVerifyTimeoutMs: 700, pingTimeoutMs: 700 },
      });
      await relayPeer.connectAndVerify();

      const viewerBlockedByRelay = new P2pSwarmClient({
        videoId: 'vid_direct_1',
        role: 'peer',
        manifest,
        signalToken: nowAfter.data.currentVideo!.p2pSignalToken!,
        iceServers: nowAfter.data.p2pIceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: relayHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 900, iceVerifyTimeoutMs: 700, pingTimeoutMs: 700 },
      });
      await assert.rejects(
        () => viewerBlockedByRelay.connectAndVerify(),
        (err: Error) => err.message === P2P_UNAVAILABLE_BLOCK_MESSAGE,
      );
      assert.equal(viewerBlockedByRelay.getTelemetry().stage, 'blocked');
      viewerBlockedByRelay.destroy();
      relayPeer.destroy();

      const dbCountsAfter = {
        videos: instance.db.getAllVideos().length,
        cycleStats: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM cycle_video_stats').get() as { c: number }
        ).c,
        comments: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM comments').get() as { c: number }
        ).c,
        likes: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM video_likes').get() as { c: number }
        ).c,
        logs: (
          instance.db.db.prepare('SELECT COUNT(*) as c FROM activity_logs').get() as { c: number }
        ).c,
      };
      assert.deepEqual(dbCountsAfter, dbCountsBefore);

      // Verify zero SDP/ICE data leaked anywhere in SQLite
      const videoRow = instance.db.getVideoById('vid_direct_1');
      assert.ok(videoRow);
      assert.equal(JSON.stringify(videoRow).includes('candidate:'), false);
      assert.equal(JSON.stringify(videoRow).includes('a=ice-ufrag'), false);

      // 9. Verify owner/admin-only seed-sync-video endpoint (viewer gets 403)
      const ownerSyncRes = await fetch(`${baseUrl}/api/media/upload/seed-sync-video/vid_direct_1`, {
        headers: { Authorization: 'Bearer tok_u1' },
      });
      assert.equal(ownerSyncRes.status, 200);
      const ownerSyncBuf = Buffer.from(await ownerSyncRes.arrayBuffer());
      assert.equal(ownerSyncBuf.length, Number(uploaded.fileSizeBytes));

      const adminSyncRes = await fetch(`${baseUrl}/api/media/upload/seed-sync-video/vid_direct_1`, {
        headers: { Authorization: 'Bearer tok_admin' },
      });
      assert.equal(adminSyncRes.status, 200);

      const viewerSyncRes = await fetch(`${baseUrl}/api/media/upload/seed-sync-video/vid_direct_1`, {
        headers: { Authorization: 'Bearer tok_u2' },
      });
      assert.equal(viewerSyncRes.status, 403);
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      mockSb.server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Verifica almacenamiento de semilla P2P (saveSeedVideoFromBlob + verifyStoredSeedIntegrity + updateSeedVideoSchedule)', async () => {
    const rawBytes = fs.readFileSync(mp4Path);
    const chunkSizeBytes = 64 * 1024;
    const chunkHashes: string[] = [];
    for (let off = 0; off < rawBytes.length; off += chunkSizeBytes) {
      const slice = rawBytes.subarray(off, Math.min(rawBytes.length, off + chunkSizeBytes));
      chunkHashes.push(crypto.createHash('sha256').update(slice).digest('hex'));
    }
    const videoId = 'vid_seed_integrity_1';
    const manifestHash = crypto
      .createHash('sha256')
      .update(`${videoId}|${rawBytes.length}|${chunkSizeBytes}|${chunkHashes.join(',')}`)
      .digest('hex');
    const fileHash = crypto.createHash('sha256').update(rawBytes).digest('hex');

    const manifest: P2pChunkManifest = {
      videoId,
      totalBytes: rawBytes.length,
      chunkSizeBytes,
      chunkCount: chunkHashes.length,
      fileHash,
      manifestHash,
      chunkHashes,
      mimeType: 'video/mp4',
      durationSeconds: 4,
    };

    const validBlob = new Blob([rawBytes], { type: 'video/mp4' });
    const saved = await saveSeedVideoFromBlob({
      videoId,
      blob: validBlob,
      manifest,
      fileHash,
      endEpochMs: Date.now() + 60_000,
    });
    assert.equal(saved.videoId, videoId);
    assert.equal(saved.chunks.length, manifest.chunkCount);
    assert.equal(saved.manifestHash, manifestHash);

    const fetched = await getSeedVideo(videoId);
    assert.ok(fetched);
    const okCheck = await verifyStoredSeedIntegrity(fetched, manifest, true);
    assert.equal(okCheck.valid, true);

    // Reject wrong manifestHash
    const badManifestCheck = await verifyStoredSeedIntegrity(
      fetched,
      { ...manifest, manifestHash: '0'.repeat(64) },
      false,
    );
    assert.equal(badManifestCheck.valid, false);

    // Reject tampered chunk bytes during deep SHA-256 verification
    const tamperedBytes = new Uint8Array(fetched.chunks[0]).slice();
    tamperedBytes[0] = tamperedBytes[0] ^ 0xff;
    const tamperedCheck = await verifyStoredSeedIntegrity(
      { ...fetched, chunks: [tamperedBytes.buffer, ...fetched.chunks.slice(1)] },
      manifest,
      true,
    );
    assert.equal(tamperedCheck.valid, false);

    // Reject wrong totalBytes in saveSeedVideoFromBlob
    await assert.rejects(
      () =>
        saveSeedVideoFromBlob({
          videoId: 'vid_bad_size',
          blob: new Blob([rawBytes.subarray(0, rawBytes.length - 10)], { type: 'video/mp4' }),
          manifest: { ...manifest, videoId: 'vid_bad_size' },
        }),
      /tamaño/,
    );

    // Reject wrong chunk hash in saveSeedVideoFromBlob
    const badHashes = [...chunkHashes];
    badHashes[0] = 'a'.repeat(64);
    await assert.rejects(
      () =>
        saveSeedVideoFromBlob({
          videoId: 'vid_bad_hash',
          blob: validBlob,
          manifest: { ...manifest, videoId: 'vid_bad_hash', chunkHashes: badHashes },
        }),
      /fragmento #0/,
    );

    // Update schedule expiration
    const nextEnd = Date.now() + 300_000;
    const updated = await updateSeedVideoSchedule(videoId, nextEnd);
    assert.equal(updated, true);
    const afterUpdate = await getSeedVideo(videoId);
    assert.equal(afterUpdate?.endEpochMs, nextEnd);

    await deleteSeedVideo(videoId);
  });

  it('Recupera automáticamente la semilla P2P ante NotReadableError en archivo local (syncUploadedVideoToSeedStore)', async () => {
    const rawBytes = fs.readFileSync(mp4Path);
    const chunkSizeBytes = 64 * 1024;
    const chunkHashes: string[] = [];
    for (let off = 0; off < rawBytes.length; off += chunkSizeBytes) {
      const slice = rawBytes.subarray(off, Math.min(rawBytes.length, off + chunkSizeBytes));
      chunkHashes.push(crypto.createHash('sha256').update(slice).digest('hex'));
    }
    const videoId = 'vid_seed_not_readable_recovery';
    const manifestHash = crypto
      .createHash('sha256')
      .update(`${videoId}|${rawBytes.length}|${chunkSizeBytes}|${chunkHashes.join(',')}`)
      .digest('hex');
    const fileHash = crypto.createHash('sha256').update(rawBytes).digest('hex');
    const manifest: P2pChunkManifest = {
      videoId,
      totalBytes: rawBytes.length,
      chunkSizeBytes,
      chunkCount: chunkHashes.length,
      fileHash,
      manifestHash,
      chunkHashes,
      mimeType: 'video/mp4',
      durationSeconds: 4,
    };

    const validBlob = new Blob([rawBytes], { type: 'video/mp4' });

    // Simulate a browser File handle whose underlying permission expired after upload completed.
    const staleFile = {
      size: rawBytes.length,
      type: 'video/mp4',
      slice: () => ({
        arrayBuffer: async () => {
          throw new DOMException(
            'The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.',
            'NotReadableError',
          );
        },
      }),
    } as unknown as Blob;

    let fallbackCalls = 0;
    const recovered = await syncUploadedVideoToSeedStore({
      videoId,
      localFile: staleFile,
      serverChangedBytes: false,
      idToken: 'owner-token',
      manifest,
      fileHash,
      endEpochMs: Date.now() + 60_000,
      dispatchUpdateEvent: false,
      fetchOwnerSeedVideoBlob: async (requestedId, token) => {
        fallbackCalls += 1;
        assert.equal(requestedId, videoId);
        assert.equal(token, 'owner-token');
        return validBlob;
      },
    });
    assert.equal(fallbackCalls, 1);
    assert.equal(recovered.source, 'owner_fallback');
    assert.match(recovered.recoveredFromError || '', /NotReadableError/);

    const stored = await getSeedVideo(videoId);
    assert.ok(stored);
    const verified = await verifyStoredSeedIntegrity(stored, manifest, true);
    assert.equal(verified.valid, true);
    await deleteSeedVideo(videoId);

    // Healthy local file must NOT trigger owner server download.
    let healthyFallbackCalls = 0;
    const healthy = await syncUploadedVideoToSeedStore({
      videoId,
      localFile: validBlob,
      serverChangedBytes: false,
      idToken: 'owner-token',
      manifest,
      fileHash,
      endEpochMs: Date.now() + 60_000,
      dispatchUpdateEvent: false,
      fetchOwnerSeedVideoBlob: async () => {
        healthyFallbackCalls += 1;
        return validBlob;
      },
    });
    assert.equal(healthyFallbackCalls, 0);
    assert.equal(healthy.source, 'local_file');
    await deleteSeedVideo(videoId);

    // Double failure preserves NotReadableError context.
    await assert.rejects(
      () =>
        syncUploadedVideoToSeedStore({
          videoId,
          localFile: staleFile,
          serverChangedBytes: false,
          idToken: 'owner-token',
          manifest,
          fileHash,
          dispatchUpdateEvent: false,
          fetchOwnerSeedVideoBlob: async () => null,
        }),
      /NotReadableError/,
    );
  });

  it('Ordena /api/p2p/seed-sessions por startEpochMs ascendente y ejecuta los 6 escenarios P2P + errores diferenciados', async () => {
    const testRoot = path.join(tmpDir, 'srv_six_scenarios');
    const mockSb = await startMockSupabaseServer(sbSecret, 'tell-tv-videos');
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, 'tell-tv-videos');
    const fbStorage = new MockStorageAdapter();

    const instance = await createTellTvApp({
      dataDir: testRoot,
      env: 'sandbox',
      storageAdapter: fbStorage,
      supabaseAdapter,
      verifyTokenOverride: tokenVerifier,
      enableAutoSweep: false,
      mountFrontend: false,
      disableHlsPrewarm: true,
      playbackDeliveryMode: 'p2p_only',
    });
    const { server, baseUrl, wsBaseUrl } = await startHttpApp(
      instance.app,
      instance.attachWebSocketUpgrade,
    );

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_u1',
        email: 'u1@telltv.test',
        username: 'seed_owner',
        channelName: 'Seed Owner',
        status: 'active',
        updatedAt: nowIso,
      });

      const liveNow = await apiJson<{ clock: { cycleId: string; currentSegmentNumber: number } }>(
        baseUrl,
        '/api/schedule/now',
      );
      const cycleId = liveNow.data.clock.cycleId;
      const baseSeg = liveNow.data.clock.currentSegmentNumber;

      // Create 12 videos in reverse order (later slots first) to ensure sorting keeps earliest/live slot
      const rawBytes = fs.readFileSync(mp4Path);
      const chunkSizeBytes = 64 * 1024;
      const chunkHashes: string[] = [];
      for (let off = 0; off < rawBytes.length; off += chunkSizeBytes) {
        const slice = rawBytes.subarray(off, Math.min(rawBytes.length, off + chunkSizeBytes));
        chunkHashes.push(crypto.createHash('sha256').update(slice).digest('hex'));
      }
      const fileHash = crypto.createHash('sha256').update(rawBytes).digest('hex');

      const createSlotVideo = (segOffset: number, vidId: string) => {
        const segNum = Math.min(1437, baseSeg + segOffset);
        const blockNumber = Math.ceil(segNum / 3);
        const slotInBlock = (((segNum - 1) % 3) + 1) as 1 | 2 | 3;
        const manifestHash = crypto
          .createHash('sha256')
          .update(`${vidId}|${rawBytes.length}|${chunkSizeBytes}|${chunkHashes.join(',')}`)
          .digest('hex');
        const manifest: P2pChunkManifest = {
          videoId: vidId,
          totalBytes: rawBytes.length,
          chunkSizeBytes,
          chunkCount: chunkHashes.length,
          fileHash,
          manifestHash,
          chunkHashes,
          mimeType: 'video/mp4',
          durationSeconds: 4,
        };
        const resvId = `resv_${vidId}`;
        instance.db.insertReservation({
          reservationId: resvId,
          cycleId,
          blockNumber,
          segmentNumber: segNum,
          slotInBlock,
          segmentType: 'free',
          ownerId: 'uid_admin',
          username: 'telltv_admin',
          channelName: 'Tell TV Admin',
          videoId: vidId,
          videoTitle: `Video ${vidId}`,
          mediaUrl: `supabase://tell-tv-videos/videos/${vidId}.mp4`,
          durationSeconds: 4,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          status: 'scheduled',
          idempotencyKey: `idem_${vidId}`,
          isAdminReservation: true,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        instance.db.upsertVideo({
          videoId: vidId,
          ownerId: 'uid_admin',
          username: 'telltv_admin',
          channelName: 'Tell TV Admin',
          title: `Video ${vidId}`,
          mediaUrl: `supabase://tell-tv-videos/videos/${vidId}.mp4`,
          storageProvider: 'supabase',
          supabasePath: `videos/${vidId}.mp4`,
          mimeType: 'video/mp4',
          fileSizeBytes: rawBytes.length,
          durationSeconds: 4,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash,
          segmentType: 'free',
          cycleId,
          segmentNumber: segNum,
          blockNumber,
          reservationId: resvId,
          isAdminManaged: true,
          p2pManifestJson: JSON.stringify(manifest),
          status: 'scheduled',
          moderationDecision: 'clean',
          moderationConfidence: 1,
          moderationReasons: [],
          moderationSummary: 'ok',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        return manifest;
      };

      // Insert later upcoming slots first (offsets 11 down to 1), then live slot (offset 0) last
      for (let offset = 11; offset >= 1; offset -= 1) {
        createSlotVideo(offset, `vid_sort_${offset}`);
      }
      const liveManifest = createSlotVideo(0, 'vid_sort_0');

      const seedSessions = await apiJson<{
        sessions: Array<{ videoId: string; startEpochMs: number; p2pSignalToken: string }>;
        iceServers: RTCIceServer[];
      }>(baseUrl, '/api/p2p/seed-sessions', { token: 'tok_admin' });
      assert.equal(seedSessions.status, 200);
      assert.equal(seedSessions.data.sessions.length, 10);
      assert.equal(
        seedSessions.data.sessions[0].videoId,
        'vid_sort_0',
        'La sesión más próxima/en vivo debe quedar primera y no ser desplazada por .slice(0, 10)',
      );
      const liveSeedToken = seedSessions.data.sessions[0].p2pSignalToken;
      const iceServers = seedSessions.data.iceServers;

      // Obtain viewer signal token from /api/schedule/now or direct test helper via second seed-sessions?
      // Since vid_sort_0 is live, schedule/now returns its p2pSignalToken
      const schedNow = await apiJson<{
        currentVideo: { videoId: string; p2pSignalToken?: string } | null;
      }>(baseUrl, '/api/schedule/now');
      // Use liveSeedToken if schedule/now points to another slot due to wall-clock segment boundary
      const viewerToken =
        schedNow.data.currentVideo?.videoId === 'vid_sort_0' &&
        schedNow.data.currentVideo?.p2pSignalToken
          ? schedNow.data.currentVideo.p2pSignalToken
          : liveSeedToken;

      const makeChunks = (): ArrayBuffer[] => {
        const list: ArrayBuffer[] = [];
        for (let i = 0; i < liveManifest.chunkCount; i += 1) {
          const start = i * liveManifest.chunkSizeBytes;
          const end = Math.min(rawBytes.length, start + liveManifest.chunkSizeBytes);
          const slice = rawBytes.subarray(start, end);
          list.push(slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength));
        }
        return list;
      };
      const expectedSha = crypto.createHash('sha256').update(rawBytes).digest('hex');

      // Scenario 5A: Zero peers in room -> no_peers
      const emptyHarness = new DirectMeshTestHarness();
      const aloneViewer = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: emptyHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 500, iceVerifyTimeoutMs: 400, pingTimeoutMs: 400 },
      });
      await assert.rejects(
        () => aloneViewer.connectAndVerify(),
        (err: unknown) => err instanceof P2pConnectionError && err.reason === 'no_peers',
      );
      aloneViewer.destroy();

      // Scenario 5B: Another peer exists, zero seeds -> no_seeders
      const noSeedHarness = new DirectMeshTestHarness();
      const chunklessPeerA = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: noSeedHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 700, iceVerifyTimeoutMs: 500, pingTimeoutMs: 400 },
      });
      const chunklessPeerB = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: noSeedHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 700, iceVerifyTimeoutMs: 500, pingTimeoutMs: 400 },
      });
      await Promise.all([
        assert.rejects(
          () => chunklessPeerA.connectAndVerify(),
          (err: unknown) => err instanceof P2pConnectionError && err.reason === 'no_seeders',
        ),
        assert.rejects(
          () => chunklessPeerB.connectAndVerify(),
          (err: unknown) => err instanceof P2pConnectionError && err.reason === 'no_seeders',
        ),
      ]);
      chunklessPeerA.destroy();
      chunklessPeerB.destroy();

      // Scenarios 1 + 2 + 3 + 4:
      // Seed (1) -> Viewer1 downloads exact MP4 (2) -> Seed disconnects (4) -> Viewer2 downloads exact MP4 from Viewer1 (3)
      const swarmHarness = new DirectMeshTestHarness();
      const seed = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'seed',
        manifest: liveManifest,
        signalToken: liveSeedToken,
        iceServers,
        initialChunks: makeChunks(),
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: swarmHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 3000, iceVerifyTimeoutMs: 1500, pingTimeoutMs: 1000 },
      });
      await seed.connectAndVerify();

      const viewer1 = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: swarmHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 3000, fragmentTimeoutMs: 2500, iceVerifyTimeoutMs: 1500, pingTimeoutMs: 1000 },
      });
      await viewer1.connectAndVerify();
      const blob1 = await viewer1.fetchAllChunksDirect();
      const buf1 = Buffer.from(await blob1.arrayBuffer());
      assert.equal(crypto.createHash('sha256').update(buf1).digest('hex'), expectedSha);

      // Disconnect original seed — viewer1 remains as active peer source
      seed.destroy();
      await new Promise((r) => setTimeout(r, 80));

      const viewer2 = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: swarmHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 3000, fragmentTimeoutMs: 2500, iceVerifyTimeoutMs: 1500, pingTimeoutMs: 1000 },
      });
      await viewer2.connectAndVerify();
      const blob2 = await viewer2.fetchAllChunksDirect();
      const buf2 = Buffer.from(await blob2.arrayBuffer());
      assert.equal(crypto.createHash('sha256').update(buf2).digest('hex'), expectedSha);
      assert.ok(viewer1.getTelemetry().p2pBytesUploaded >= rawBytes.length);

      viewer2.destroy();
      viewer1.destroy();

      // Scenario 6: Seed disconnects mid-transfer -> datachannel_closed or no_seeders
      const midDropHarness = new DirectMeshTestHarness();
      let midDropSeedRef: P2pSwarmClient | null = null;
      const midDropSeed = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'seed',
        manifest: liveManifest,
        signalToken: liveSeedToken,
        iceServers,
        initialChunks: makeChunks(),
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: midDropHarness.createPeerFactory({
          candidateType: 'srflx',
          onFirstBinarySent: () => {
            midDropSeedRef?.destroy();
          },
        }),
        limits: { peerConnectTimeoutMs: 3000, iceVerifyTimeoutMs: 1500, pingTimeoutMs: 1000 },
      });
      midDropSeedRef = midDropSeed;
      await midDropSeed.connectAndVerify();

      const midDropViewer = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: midDropHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 3000, fragmentTimeoutMs: 600, iceVerifyTimeoutMs: 1500, pingTimeoutMs: 1000 },
      });
      await midDropViewer.connectAndVerify();
      await assert.rejects(
        () => midDropViewer.fetchAllChunksDirect(),
        (err: unknown) =>
          err instanceof P2pConnectionError &&
          (err.reason === 'datachannel_closed' || err.reason === 'no_seeders'),
      );
      midDropViewer.destroy();
      midDropSeed.destroy();

      // Differentiated failure reason: invalid_manifest
      const invalidManifestClient = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: { ...liveManifest, manifestHash: 'invalid' },
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: emptyHarness.createPeerFactory({ candidateType: 'srflx' }),
      });
      await assert.rejects(
        () => invalidManifestClient.connectAndVerify(),
        (err: unknown) => err instanceof P2pConnectionError && err.reason === 'invalid_manifest',
      );
      invalidManifestClient.destroy();

      // Differentiated failure reason: ws_disconnected
      const wsFailClient = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: 'ws://127.0.0.1:1/api/p2p/signal',
        createWebSocket: createWsAdapter,
        createPeerConnection: emptyHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 800 },
      });
      await assert.rejects(
        () => wsFailClient.connectAndVerify(),
        (err: unknown) => err instanceof P2pConnectionError && err.reason === 'ws_disconnected',
      );
      wsFailClient.destroy();

      // Differentiated failure reason: ice_failed
      const iceFailHarness = new DirectMeshTestHarness();
      const iceFailSeed = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'seed',
        manifest: liveManifest,
        signalToken: liveSeedToken,
        iceServers,
        initialChunks: makeChunks(),
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: iceFailHarness.createPeerFactory({ candidateType: 'srflx', failIce: true }),
        limits: { peerConnectTimeoutMs: 700, iceVerifyTimeoutMs: 500, pingTimeoutMs: 400 },
      });
      await iceFailSeed.connectAndVerify();

      const iceFailViewer = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'peer',
        manifest: liveManifest,
        signalToken: viewerToken,
        iceServers,
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: iceFailHarness.createPeerFactory({ candidateType: 'srflx', failIce: true }),
        limits: { peerConnectTimeoutMs: 700, iceVerifyTimeoutMs: 500, pingTimeoutMs: 400 },
      });
      await assert.rejects(
        () => iceFailViewer.connectAndVerify(),
        (err: unknown) => err instanceof P2pConnectionError && err.reason === 'ice_failed',
      );
      iceFailViewer.destroy();
      iceFailSeed.destroy();

      // Differentiated failure reason: missing_or_corrupt_chunks (incomplete seed)
      const incompleteSeed = new P2pSwarmClient({
        videoId: 'vid_sort_0',
        role: 'seed',
        manifest: liveManifest,
        signalToken: liveSeedToken,
        iceServers,
        initialChunks: makeChunks().slice(0, 1),
        signalUrl: `${wsBaseUrl}/api/p2p/signal`,
        createWebSocket: createWsAdapter,
        createPeerConnection: emptyHarness.createPeerFactory({ candidateType: 'srflx' }),
        limits: { peerConnectTimeoutMs: 1000 },
      });
      await assert.rejects(
        () => incompleteSeed.connectAndVerify(),
        (err: unknown) =>
          err instanceof P2pConnectionError && err.reason === 'missing_or_corrupt_chunks',
      );
      incompleteSeed.destroy();
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      mockSb.server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });
});
