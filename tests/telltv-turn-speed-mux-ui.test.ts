import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { TRANSLATIONS } from '../src/shared/i18n.ts';
import {
  P2P_DEFAULT_CHUNK_SIZE_BYTES,
  encodeChunkSliceFrame,
  type P2pChunkManifest,
} from '../src/shared/p2p.ts';
import {
  P2pSwarmClient,
  type PeerConnectionLike,
  type PeerDataChannelLike,
  type WebSocketLike,
} from '../src/lib/p2p/p2pSwarmClient.ts';
import { TellTvDb } from '../server-db.ts';
import {
  createMuxAdapterFromEnv,
  getMuxEnvConfigStatus,
  MuxHybridAdapter,
  runMuxCleanupSweep,
} from '../server-mux.ts';

function sha256Hex(buf: Uint8Array): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildManifest(videoId: string, payload: Uint8Array, chunkSize = P2P_DEFAULT_CHUNK_SIZE_BYTES): {
  manifest: P2pChunkManifest;
  chunks: ArrayBuffer[];
} {
  const chunkHashes: string[] = [];
  const chunks: ArrayBuffer[] = [];
  for (let off = 0; off < payload.byteLength; off += chunkSize) {
    const slice = payload.subarray(off, Math.min(payload.byteLength, off + chunkSize));
    const ab = slice.buffer.slice(slice.byteOffset, slice.byteOffset + slice.byteLength) as ArrayBuffer;
    chunks.push(ab);
    chunkHashes.push(sha256Hex(slice));
  }
  const manifestHash = crypto
    .createHash('sha256')
    .update(`${videoId}|${payload.byteLength}|${chunkSize}|${chunkHashes.join(',')}`)
    .digest('hex');
  return {
    manifest: {
      videoId,
      totalBytes: payload.byteLength,
      chunkSizeBytes: chunkSize,
      chunkCount: chunks.length,
      fileHash: sha256Hex(payload),
      manifestHash,
      chunkHashes,
      mimeType: 'video/mp4',
      durationSeconds: 30,
    },
    chunks,
  };
}

class InMemoryWsBus {
  private readonly clients = new Map<string, { role: string; have: number; ws: FakeWs }>();
  private seq = 0;

  create(url: string): FakeWs {
    void url;
    const peerId = `p_${++this.seq}`;
    const ws = new FakeWs(this, peerId);
    return ws;
  }

  handle(fromId: string, raw: string): void {
    const msg = JSON.parse(raw) as Record<string, unknown>;
    if (msg.type === 'join') {
      const ws = this.clients.get(fromId)?.ws;
      if (!ws) return;
      const role = String(msg.role || 'peer');
      const have = Number(msg.haveChunkCount || 0);
      this.clients.set(fromId, { role, have, ws });
      const peers = Array.from(this.clients.entries())
        .filter(([id]) => id !== fromId)
        .map(([id, c]) => ({
          peerId: id,
          role: c.role as 'seed' | 'peer',
          canSeed: c.role === 'seed',
          haveChunkCount: c.have,
          manifestHash: msg.manifestHash,
        }));
      ws.deliver({
        type: 'joined',
        videoId: msg.videoId,
        peerId: fromId,
        role,
        roomSize: this.clients.size,
        seedersCount: Array.from(this.clients.values()).filter((c) => c.role === 'seed').length,
        peers,
      });
      for (const [otherId, other] of this.clients.entries()) {
        if (otherId === fromId) continue;
        other.ws.deliver({
          type: 'peer_joined',
          videoId: msg.videoId,
          peerId: fromId,
          role,
          canSeed: role === 'seed',
          haveChunkCount: have,
          manifestHash: msg.manifestHash,
          roomSize: this.clients.size,
          seedersCount: Array.from(this.clients.values()).filter((c) => c.role === 'seed').length,
        });
      }
      return;
    }
    if (msg.type === 'signal' && typeof msg.targetPeerId === 'string') {
      const target = this.clients.get(msg.targetPeerId);
      target?.ws.deliver({
        type: 'signal',
        videoId: msg.videoId,
        fromPeerId: fromId,
        data: msg.data,
      });
      return;
    }
    if (msg.type === 'ping') {
      this.clients.get(fromId)?.ws.deliver({ type: 'pong', ts: Date.now() });
      return;
    }
    if (msg.type === 'leave') {
      this.clients.delete(fromId);
    }
  }

  register(id: string, ws: FakeWs): void {
    this.clients.set(id, { role: 'peer', have: 0, ws });
  }
}

class FakeWs implements WebSocketLike {
  readyState = 1;
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
  onerror: (() => void) | null = null;

  constructor(private readonly bus: InMemoryWsBus, private readonly id: string) {
    this.bus.register(id, this);
    queueMicrotask(() => this.onopen?.());
  }
  send(data: string): void {
    this.bus.handle(this.id, data);
  }
  deliver(obj: unknown): void {
    queueMicrotask(() => this.onmessage?.({ data: JSON.stringify(obj) }));
  }
  close(): void {
    this.readyState = 3;
    this.onclose?.({ code: 1000 });
  }
}

async function runTests() {
  // 1. Public UI Jargon & Duplicate Message Audit
  const forbiddenRe = /\b(p2p|webrtc|ice|sha-256|sha256|seeder|seeders|datachannel|manifest|manifiesto|chunk|chunks|fragmento|fragmentos|hash|signaling|señalización|mp4|cloud storage)\b/i;
  for (const lang of ['en', 'es'] as const) {
    for (const [k, v] of Object.entries(TRANSLATIONS[lang].broadcast)) {
      assert.equal(forbiddenRe.test(v), false, `Forbidden jargon in ${lang}.broadcast.${k}: "${v}"`);
    }
    for (const [k, v] of Object.entries(TRANSLATIONS[lang].upload)) {
      assert.equal(forbiddenRe.test(v), false, `Forbidden jargon in ${lang}.upload.${k}: "${v}"`);
    }
  }
  const modalSource = fs.readFileSync(path.resolve('src/components/turnos/VideoUploadModal.tsx'), 'utf8');
  const statusRenderMatches = modalSource.match(/\{statusText\}/g) || [];
  assert.equal(statusRenderMatches.length, 1, `VideoUploadModal should render {statusText} exactly once, found ${statusRenderMatches.length}`);
  assert.equal(modalSource.includes('setStoragePercent(100)'), false, 'VideoUploadModal must not hardcode storagePercent=100 during processing');
  const broadcastSource = fs.readFileSync(path.resolve('src/components/broadcast/LiveBroadcastView.tsx'), 'utf8');
  assert.equal(broadcastSource.includes('secondaryText !== primaryText'), true, 'LiveBroadcastView must deduplicate primary/secondary loading labels');
  console.log('PASS 1: Public UI ES/EN jargon audit & duplicate message check');

  // 2. Benchmark: old full-file re-hash vs new per-chunk verified zero-copy assembly
  const benchSizesMb = [2, 10, 30];
  const benchResults: Array<{ sizeMb: number; chunks: number; oldMs: number; newMs: number; savedMs: number; oldHeapDeltaMb: number; newHeapDeltaMb: number }> = [];
  for (const sizeMb of benchSizesMb) {
    const bytes = sizeMb * 1024 * 1024;
    const payload = crypto.randomBytes(bytes);
    const { manifest, chunks } = buildManifest(`vid_bench_${sizeMb}`, payload);
    const initialMap = new Map<number, ArrayBuffer>();
    chunks.forEach((c, i) => initialMap.set(i, c));

    const mkClient = () =>
      new P2pSwarmClient({
        videoId: manifest.videoId,
        role: 'peer',
        manifest,
        signalToken: 'tok',
        initialChunks: initialMap,
      });

    const oldClient = mkClient();
    const h0 = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    const oldBlob = await oldClient.fetchAllChunksDirect(undefined, { verifyFullFileHash: true });
    const oldMs = performance.now() - t0;
    const oldHeapDeltaMb = Math.max(0, (process.memoryUsage().heapUsed - h0) / (1024 * 1024));
    assert.equal(oldBlob.size, bytes);
    oldClient.destroy();

    const newClient = mkClient();
    const h1 = process.memoryUsage().heapUsed;
    const t1 = performance.now();
    const newBlob = await newClient.fetchAllChunksDirect();
    const newMs = performance.now() - t1;
    const newHeapDeltaMb = Math.max(0, (process.memoryUsage().heapUsed - h1) / (1024 * 1024));
    assert.equal(newBlob.size, bytes);
    newClient.destroy();

    benchResults.push({
      sizeMb,
      chunks: manifest.chunkCount,
      oldMs: Number(oldMs.toFixed(2)),
      newMs: Number(newMs.toFixed(2)),
      savedMs: Number((oldMs - newMs).toFixed(2)),
      oldHeapDeltaMb: Number(oldHeapDeltaMb.toFixed(2)),
      newHeapDeltaMb: Number(newHeapDeltaMb.toFixed(2)),
    });
  }
  console.log('PASS 2: Assembly benchmark (old full-file copy+rehash vs new zero-copy per-chunk verified):', JSON.stringify(benchResults));

  // 3. Corrupt chunk rejection + recovery from alternate peer (zero double-counted hashErrors)
  {
    const payload = crypto.randomBytes(P2P_DEFAULT_CHUNK_SIZE_BYTES * 3);
    const { manifest, chunks } = buildManifest('vid_recover_1', payload);
    const corruptChunk0 = new Uint8Array(chunks[0].slice(0));
    corruptChunk0[0] ^= 0xff; // Flip 1 byte

    const peerModes = new Map<string, 'corrupt' | 'clean'>();
    let dcSeq = 0;

    const createDirectPair = (selfTag: string) => {
      const makeDc = (peerId: string): PeerDataChannelLike => {
        const dc: PeerDataChannelLike = {
          readyState: 'open',
          binaryType: 'arraybuffer',
          bufferedAmount: 0,
          onopen: null,
          onclose: null,
          onerror: null,
          onmessage: null,
          send: (data) => {
            if (typeof data !== 'string') return;
            const msg = JSON.parse(data) as Record<string, unknown>;
            if (msg.t === 'ping') {
              queueMicrotask(() => dc.onmessage?.({ data: JSON.stringify({ t: 'pong', id: msg.id, videoId: manifest.videoId }) }));
            } else if (msg.t === 'req') {
              const idx = Number(msg.idx);
              const reqId = String(msg.id);
              const bytes = idx === 0 && peerModes.get(peerId) === 'corrupt'
                ? corruptChunk0
                : new Uint8Array(chunks[idx]);
              queueMicrotask(() => {
                dc.onmessage?.({
                  data: JSON.stringify({ t: 'chunk_meta', id: reqId, videoId: manifest.videoId, idx, size: bytes.byteLength }),
                });
                const frame = encodeChunkSliceFrame({ requestId: reqId, idx, offset: 0, expectedSize: bytes.byteLength, payload: bytes });
                dc.onmessage?.({ data: frame });
              });
            }
          },
          close: () => {
            dc.readyState = 'closed';
          },
        };
        queueMicrotask(() => dc.onopen?.());
        return dc;
      };
      let boundId = '';
      const pc: PeerConnectionLike = {
        iceConnectionState: 'connected',
        onicecandidate: null,
        oniceconnectionstatechange: null,
        ondatachannel: null,
        createDataChannel: () => {
          boundId = `${selfTag}_dc_${++dcSeq}`;
          return makeDc(boundId);
        },
        createOffer: async () => ({ type: 'offer', sdp: 'v=0' }),
        createAnswer: async () => ({ type: 'answer', sdp: 'v=0' }),
        setLocalDescription: async () => {},
        setRemoteDescription: async () => {},
        addIceCandidate: async () => {},
        getStats: async () => [
          ['pair1', { type: 'candidate-pair', state: 'succeeded', selected: true, localCandidateId: 'l1', remoteCandidateId: 'r1' }],
          ['l1', { type: 'local-candidate', candidateType: 'srflx' }],
          ['r1', { type: 'remote-candidate', candidateType: 'srflx' }],
        ],
        close: () => {},
      };
      return pc;
    };

    const ws = new FakeWs(new InMemoryWsBus(), 'viewer_1');
    const client = new P2pSwarmClient({
      videoId: manifest.videoId,
      role: 'peer',
      manifest,
      signalToken: 'tok',
      createWebSocket: () => ws,
      createPeerConnection: () => createDirectPair('v'),
    });

    // Inject peer A (corrupt) and peer B (clean) via signaling messages
    const connectPromise = client.connectAndVerify();
    ws.deliver({ type: 'joined', videoId: manifest.videoId, peerId: 'a_viewer', role: 'peer', roomSize: 3, seedersCount: 2, peers: [
      { peerId: 'b_seed_corrupt', role: 'seed', canSeed: true, haveChunkCount: 3, manifestHash: manifest.manifestHash },
      { peerId: 'c_seed_clean', role: 'seed', canSeed: true, haveChunkCount: 3, manifestHash: manifest.manifestHash },
    ]});
    peerModes.set('v_dc_1', 'corrupt');
    peerModes.set('v_dc_2', 'clean');
    // Complete answer handshake so both peers verify
    ws.deliver({ type: 'signal', videoId: manifest.videoId, fromPeerId: 'b_seed_corrupt', data: { sdp: { type: 'answer', sdp: 'v=0' } } });
    ws.deliver({ type: 'signal', videoId: manifest.videoId, fromPeerId: 'c_seed_clean', data: { sdp: { type: 'answer', sdp: 'v=0' } } });

    await connectPromise;
    await new Promise((r) => setTimeout(r, 80));
    const recoveredBlob = await client.fetchAllChunksDirect();
    const recoveredBytes = new Uint8Array(await recoveredBlob.arrayBuffer());
    assert.equal(sha256Hex(recoveredBytes), manifest.fileHash, 'Recovered video must match original SHA-256');
    const tel = client.getTelemetry();
    assert.equal(tel.corruptChunksRejected, 1, 'Expected exactly 1 corrupt chunk rejected');
    assert.equal(tel.hashErrors, 1, 'hashErrors must not be double-counted');
    client.destroy();
    console.log('PASS 3: Corrupt chunk rejected (peer banned, hashErrors=1) & recovered cleanly from alternate peer');
  }

  // 4. Env-gated Mux hybrid lifecycle test against local mock Mux HTTP API server
  {
    assert.equal(createMuxAdapterFromEnv({}), null, 'Mux must be OFF by default when MUX_ENABLED is unset');
    assert.equal(createMuxAdapterFromEnv({ MUX_ENABLED: 'false', MUX_TOKEN_ID: 'x', MUX_TOKEN_SECRET: 'y' }), null);
    assert.equal(getMuxEnvConfigStatus({}).active, false);

    const mockAssets = new Map<string, Record<string, unknown>>();
    let failNextDelete = true;
    const server = http.createServer((req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'POST' && url.pathname === '/video/v1/assets') {
        let body = '';
        req.on('data', (c) => (body += c));
        req.on('end', () => {
          const parsed = JSON.parse(body) as { passthrough?: string; playback_policy?: string[] };
          const id = `mux_asset_${mockAssets.size + 1}`;
          const rec = {
            id,
            status: 'ready',
            passthrough: parsed.passthrough,
            duration: 60,
            playback_ids: [{ id: `pb_${id}`, policy: parsed.playback_policy?.[0] || 'signed' }],
            created_at: new Date().toISOString(),
          };
          mockAssets.set(id, rec);
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: rec }));
        });
        return;
      }
      if (req.method === 'GET' && url.pathname === '/video/v1/assets') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: Array.from(mockAssets.values()) }));
        return;
      }
      const match = url.pathname.match(/^\/video\/v1\/assets\/([^/]+)$/);
      if (match) {
        const assetId = match[1];
        if (req.method === 'GET') {
          const rec = mockAssets.get(assetId);
          if (!rec) {
            res.writeHead(404);
            res.end();
            return;
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ data: rec }));
          return;
        }
        if (req.method === 'DELETE') {
          if (failNextDelete) {
            failNextDelete = false;
            res.writeHead(500);
            res.end('simulated transient delete failure');
            return;
          }
          mockAssets.delete(assetId);
          res.writeHead(204);
          res.end();
          return;
        }
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const addr = server.address();
    assert.ok(addr && typeof addr === 'object');
    const mockBaseUrl = `http://127.0.0.1:${addr.port}`;

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-mux-test-'));
    const db = new TellTvDb(path.join(tmpDir, 'test.db'));
    const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const mux = new MuxHybridAdapter({
      tokenId: 'mock_id',
      tokenSecret: 'mock_secret',
      signingKeyId: 'mock_kid',
      signingKeyPrivateKey: privatePem,
      apiBaseUrl: mockBaseUrl,
      streamBaseUrl: `${mockBaseUrl}/stream`,
      maxDailyMinutes: 2,
      autoDeleteGraceSeconds: 60,
    });

    const nowMs = Date.now();
    const created = await mux.createAssetFromUrl({
      videoId: 'vid_mux_1',
      sourceUrl: 'https://example.com/v1.mp4',
      durationSeconds: 60,
      endEpochMs: nowMs + 30_000,
      cycleId: '2026-12-21',
      db,
    });
    assert.equal(created.status, 'ready');
    const signedUrl = mux.buildPlaybackUrl(created.playbackIds[0].id, 'signed', Math.floor((nowMs + 120_000) / 1000));
    assert.ok(signedUrl.includes('?token='), 'Signed playback URL must contain RS256 JWT token');

    db.upsertMuxAsset({
      videoId: 'vid_mux_1',
      muxAssetId: created.id,
      playbackId: created.playbackIds[0].id,
      playbackPolicy: 'signed',
      cycleId: '2026-12-21',
      endEpochMs: nowMs + 30_000,
      durationSeconds: 60,
      status: 'ready',
      confirmedDeleted: false,
      deleteAttempts: 0,
      nextRetryAtMs: null,
      dwellSeconds: null,
      lastError: null,
      createdAt: new Date(nowMs - 5000).toISOString(),
      deletedAt: null,
      updatedAt: new Date(nowMs).toISOString(),
    });

    // Guard 1: Must NOT delete while still airing
    const airingSweep = await runMuxCleanupSweep({ db, muxAdapter: mux, nowMs: nowMs + 10_000 });
    assert.equal(airingSweep.skippedStillAiring, 1);
    assert.equal(airingSweep.deletedConfirmed, 0);
    assert.equal(mockAssets.has(created.id), true);

    // Guard 2: Simulated delete failure schedules retry
    const failedSweep = await runMuxCleanupSweep({ db, muxAdapter: mux, nowMs: nowMs + 120_000 });
    assert.equal(failedSweep.failedRetries, 1);
    assert.equal(db.getMuxAssetByVideoId('vid_mux_1')?.status, 'delete_failed');

    // Add an orphan remote asset
    mockAssets.set('mux_orphan_99', {
      id: 'mux_orphan_99',
      status: 'ready',
      passthrough: 'vid_orphan_99',
      playback_ids: [{ id: 'pb_orphan', policy: 'signed' }],
    });

    // Guard 3: Retry after backoff deletes primary asset (confirmed 404) AND cleans orphan
    const afterBackoffMs = (db.getMuxAssetByVideoId('vid_mux_1')?.nextRetryAtMs || 0) + 1000;
    const okSweep = await runMuxCleanupSweep({ db, muxAdapter: mux, nowMs: afterBackoffMs, scanOrphans: true });
    assert.equal(okSweep.deletedConfirmed, 1);
    assert.equal(okSweep.orphansDeleted, 1);
    assert.equal(mockAssets.size, 0);
    assert.equal(db.getMuxAssetByVideoId('vid_mux_1')?.confirmedDeleted, true);

    // Guard 4: Daily minutes cap rejects excessive creation
    db.upsertMuxAsset({
      videoId: 'vid_cap_2',
      muxAssetId: 'cap_2',
      playbackPolicy: 'signed',
      cycleId: '2026-12-21',
      endEpochMs: nowMs,
      durationSeconds: 90,
      status: 'ready',
      confirmedDeleted: true,
      deleteAttempts: 0,
      nextRetryAtMs: null,
      dwellSeconds: 0,
      lastError: null,
      createdAt: new Date(nowMs).toISOString(),
      deletedAt: new Date(nowMs).toISOString(),
      updatedAt: new Date(nowMs).toISOString(),
    });
    await assert.rejects(
      mux.createAssetFromUrl({
        videoId: 'vid_cap_3',
        sourceUrl: 'https://example.com/v3.mp4',
        durationSeconds: 60,
        endEpochMs: nowMs,
        cycleId: '2026-12-21',
        db,
      }),
      /MUX_DAILY_LIMIT_EXCEEDED/,
    );

    db.db.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
    server.close();
    console.log('PASS 4: Mux env-gate, RS256 signed URL, airing protection, delete retry, 404 confirm, orphan cleanup & daily cap');
  }

  // 5. Verify /api/schedule/now does NOT call ensureVideoP2pManifest synchronously
  {
    const serverSrc = fs.readFileSync(path.resolve('server.ts'), 'utf8');
    const nowStart = serverSrc.indexOf("app.get('/api/schedule/now'");
    const nowEnd = serverSrc.indexOf("app.get('/api/schedule/today'");
    assert.ok(nowStart > 0 && nowEnd > nowStart);
    const nowBlock = serverSrc.slice(nowStart, nowEnd);
    assert.equal(nowBlock.includes('await ensureVideoP2pManifest('), false, '/api/schedule/now must not await ensureVideoP2pManifest');
    assert.equal(nowBlock.includes('nextVideo,'), true, '/api/schedule/now must emit nextVideo prefetch payload');
    console.log('PASS 5: /api/schedule/now non-blocking manifest & nextVideo prefetch contract');
  }

  console.log('ALL TESTS PASSED');
}

void runTests().catch((err) => {
  console.error('TEST FAILED:', err);
  process.exit(1);
});
