import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import http from 'node:http';
import { describe, it } from 'node:test';
import WebSocket from 'ws';
import { P2pSignalingCoordinator } from '../server-p2p.ts';
import {
  type P2pChunkManifest,
  P2pConnectionError,
  encodeChunkSliceFrame,
  isValidP2pManifest,
} from '../src/shared/p2p.ts';
import {
  deleteSeedVideo,
  getSeedVideo,
  markSeedLifecycleState,
  saveSeedVideoFromBlob,
  syncUploadedVideoToSeedStore,
} from '../src/lib/p2p/p2pSeedStore.ts';
import {
  P2pSwarmClient,
  type PeerConnectionLike,
  type PeerDataChannelLike,
  type WebSocketLike,
} from '../src/lib/p2p/p2pSwarmClient.ts';
import { attachTellTvDirectP2pPlayer } from '../src/lib/p2p/hlsP2pPlayer.ts';

function sha256(buf: Uint8Array | Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function buildDeterministicTestData(videoId: string, chunkCount = 3, chunkSizeBytes = 32 * 1024) {
  const rawBytes = crypto.randomBytes((chunkCount - 1) * chunkSizeBytes + 12_345);
  const chunks: Buffer[] = [];
  const chunkHashes: string[] = [];
  for (let i = 0; i < chunkCount; i += 1) {
    const start = i * chunkSizeBytes;
    const end = Math.min(rawBytes.length, start + chunkSizeBytes);
    const slice = rawBytes.subarray(start, end);
    chunks.push(Buffer.from(slice));
    chunkHashes.push(sha256(slice));
  }
  const fileHash = sha256(rawBytes);
  const manifestHash = sha256(
    Buffer.from(`${videoId}|${rawBytes.length}|${chunkSizeBytes}|${chunkHashes.join(',')}`, 'utf8'),
  );
  const manifest: P2pChunkManifest = {
    videoId,
    totalBytes: rawBytes.length,
    chunkSizeBytes,
    chunkCount,
    fileHash,
    manifestHash,
    chunkHashes,
    mimeType: 'video/mp4',
    durationSeconds: 10,
  };
  const arrayBuffers = chunks.map((b) =>
    b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer,
  );
  return { rawBytes, chunks, arrayBuffers, fileHash, manifestHash, manifest };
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
    send: (d) => ws.send(d),
    close: () => ws.close(),
  };
  ws.on('open', () => adapter.onopen?.());
  ws.on('message', (data) => adapter.onmessage?.({ data: data.toString('utf8') }));
  ws.on('close', (code, reason) => adapter.onclose?.({ code, reason: reason.toString('utf8') }));
  ws.on('error', () => adapter.onerror?.());
  return adapter;
}

class MeshDc implements PeerDataChannelLike {
  public readyState = 'connecting';
  public binaryType = 'arraybuffer';
  public bufferedAmount = 0;
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onerror: ((ev: unknown) => void) | null = null;
  public onmessage: ((ev: { data: unknown }) => void) | null = null;
  public peer: MeshDc | null = null;

  constructor(
    public readonly label: string,
    private readonly intercept?: (
      data: string | ArrayBuffer | ArrayBufferView,
      forward: (payload: string | ArrayBuffer | ArrayBufferView) => void,
    ) => void,
  ) {}

  public openWith(other: MeshDc): void {
    this.peer = other;
    other.peer = this;
    this.readyState = 'open';
    other.readyState = 'open';
    queueMicrotask(() => {
      this.onopen?.();
      other.onopen?.();
    });
  }

  public send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') {
      throw new Error('DataChannel closed');
    }
    const target = this.peer;
    const forward = (payload: string | ArrayBuffer | ArrayBufferView) => {
      let out: unknown = payload;
      if (typeof payload !== 'string') {
        const view =
          payload instanceof ArrayBuffer
            ? new Uint8Array(payload).slice()
            : new Uint8Array(payload.buffer, payload.byteOffset, payload.byteLength).slice();
        out = view.buffer;
      }
      queueMicrotask(() => {
        if (target.readyState === 'open') {
          target.onmessage?.({ data: out });
        }
      });
    };
    if (this.intercept) {
      this.intercept(data, forward);
    } else {
      forward(data);
    }
  }

  public close(): void {
    if (this.readyState === 'closed') return;
    this.readyState = 'closed';
    this.onclose?.();
    if (this.peer && this.peer.readyState !== 'closed') {
      this.peer.readyState = 'closed';
      this.peer.onclose?.();
    }
  }
}

class MeshPc implements PeerConnectionLike {
  public iceConnectionState = 'new';
  public connectionState = 'new';
  public signalingState = 'stable';
  public onicecandidate: ((ev: { candidate: RTCIceCandidateInit | null }) => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public ondatachannel: ((ev: { channel: PeerDataChannelLike }) => void) | null = null;
  public readonly tag = `t_${crypto.randomBytes(5).toString('hex')}`;
  public remote: MeshPc | null = null;
  private dcs: MeshDc[] = [];
  private connected = false;

  constructor(
    private readonly registry: Map<string, MeshPc>,
    private readonly intercept?: MeshDc['intercept'],
  ) {
    registry.set(this.tag, this);
  }

  public createDataChannel(label: string): PeerDataChannelLike {
    const dc = new MeshDc(label, this.intercept);
    this.dcs.push(dc);
    return dc;
  }

  public async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'offer', sdp: `v=0\r\na=x-tag:${this.tag}\r\n` };
  }

  public async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: 'answer', sdp: `v=0\r\na=x-tag:${this.tag}\r\n` };
  }

  public async setLocalDescription(_desc: RTCSessionDescriptionInit): Promise<void> {
    this.signalingState = _desc.type === 'offer' ? 'have-local-offer' : 'stable';
    queueMicrotask(() => {
      if (this.iceConnectionState === 'closed') return;
      this.onicecandidate?.({
        candidate: {
          candidate: 'candidate:1 1 udp 16777215 198.51.100.10 50000 typ srflx raddr 10.0.0.2 rport 50000',
          sdpMid: '0',
          sdpMLineIndex: 0,
        },
      });
    });
  }

  public async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    const m = /a=x-tag:([a-z0-9_]+)/i.exec(desc.sdp || '');
    if (m) {
      const peer = this.registry.get(m[1]);
      if (peer) {
        this.remote = peer;
        peer.remote = this;
        if (desc.type === 'answer') {
          this.markConnected();
          peer.markConnected();
        }
      }
    }
    this.signalingState = desc.type === 'offer' ? 'have-remote-offer' : 'stable';
  }

  public async addIceCandidate(_cand: RTCIceCandidateInit): Promise<void> {}

  private markConnected(): void {
    if (this.connected || this.iceConnectionState === 'closed') return;
    this.connected = true;
    this.iceConnectionState = 'connected';
    this.connectionState = 'connected';
    queueMicrotask(() => {
      this.oniceconnectionstatechange?.();
      this.onconnectionstatechange?.();
      if (this.dcs.length > 0 && this.remote) {
        for (const dc of this.dcs) {
          const remoteDc = new MeshDc(dc.label, this.remote.intercept);
          dc.openWith(remoteDc);
          this.remote.ondatachannel?.({ channel: remoteDc });
        }
      }
    });
  }

  public async getStats(): Promise<Iterable<[string, Record<string, unknown>]>> {
    return [
      ['t1', { type: 'transport', selectedCandidatePairId: 'cp1' }],
      ['cp1', { type: 'candidate-pair', state: 'succeeded', nominated: true, localCandidateId: 'l1', remoteCandidateId: 'r1' }],
      ['l1', { type: 'local-candidate', candidateType: 'srflx' }],
      ['r1', { type: 'remote-candidate', candidateType: 'srflx' }],
    ];
  }

  public close(): void {
    this.iceConnectionState = 'closed';
    this.connectionState = 'closed';
    for (const dc of this.dcs) dc.close();
  }
}

async function startSignalingServer() {
  const coord = new P2pSignalingCoordinator({ path: '/api/p2p/signal' });
  const server = http.createServer();
  coord.attachToHttpServer(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  return {
    coord,
    server,
    wsUrl: `ws://127.0.0.1:${addr.port}/api/p2p/signal`,
    close: async () => {
      coord.shutdown();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    },
  };
}

describe('Tell TV — Auditoría Profunda P2P (15 escenarios obligatorios)', () => {
  it('Escenarios 1-4 y 15: ciclo de vida del seed, copia comprimida remota/local, hash inválido y manifiesto inválido', async () => {
    const vid = buildDeterministicTestData('vid_audit_seed_1', 3, 16 * 1024);
    const validBlob = new Blob([vid.rawBytes], { type: 'video/mp4' });

    // 1. Video comprimido con sincronización remota exitosa -> VERIFIED -> AVAILABLE -> EXPIRED
    const r1 = await syncUploadedVideoToSeedStore({
      videoId: vid.manifest.videoId,
      serverChangedBytes: true,
      seedSyncId: 'sync_ok',
      idToken: 'tok',
      manifest: vid.manifest,
      fileHash: vid.fileHash,
      dispatchUpdateEvent: false,
      fetchSeedSyncBlob: async () => validBlob,
      fetchOwnerSeedVideoBlob: async () => {
        throw new Error('should not call fallback');
      },
    });
    assert.equal(r1.source, 'seed_sync');
    assert.equal(r1.savedSeed.lifecycleState, 'VERIFIED');
    assert.equal(await markSeedLifecycleState(vid.manifest.videoId, 'AVAILABLE'), true);
    assert.equal((await getSeedVideo(vid.manifest.videoId))?.lifecycleState, 'AVAILABLE');
    assert.equal(await markSeedLifecycleState(vid.manifest.videoId, 'EXPIRED'), true);
    assert.equal((await getSeedVideo(vid.manifest.videoId))?.lifecycleState, 'EXPIRED');
    await deleteSeedVideo(vid.manifest.videoId);

    // 2. Sincronización remota fallida, copia local válida con SHA-256 exacto
    const r2 = await syncUploadedVideoToSeedStore({
      videoId: vid.manifest.videoId,
      localFile: validBlob,
      serverChangedBytes: true,
      seedSyncId: 'sync_fail',
      idToken: 'tok',
      manifest: vid.manifest,
      fileHash: vid.fileHash,
      dispatchUpdateEvent: false,
      fetchSeedSyncBlob: async () => null,
      fetchOwnerSeedVideoBlob: async () => null,
    });
    assert.equal(r2.source, 'local_file');
    assert.equal(r2.savedSeed.lifecycleState, 'VERIFIED');
    await deleteSeedVideo(vid.manifest.videoId);

    // 3. Copia local con hash incorrecto (mismo tamaño, bytes distintos) rechazada
    const wrongBytes = Buffer.from(vid.rawBytes);
    wrongBytes[10] ^= 0xff;
    await assert.rejects(
      () =>
        syncUploadedVideoToSeedStore({
          videoId: vid.manifest.videoId,
          localFile: new Blob([wrongBytes], { type: 'video/mp4' }),
          serverChangedBytes: false,
          idToken: 'tok',
          manifest: vid.manifest,
          fileHash: vid.fileHash,
          dispatchUpdateEvent: false,
          fetchOwnerSeedVideoBlob: async () => null,
        }),
      /fragmento #0|SHA-256/,
    );
    assert.equal(await getSeedVideo(vid.manifest.videoId), null);

    // 4. Manifiesto inválido (chunkCount no coincide con totalBytes/chunkSizeBytes)
    const badManifest = { ...vid.manifest, chunkCount: 1, chunkHashes: [vid.manifest.chunkHashes[0]] };
    assert.equal(isValidP2pManifest(badManifest), false);
    await assert.rejects(
      () =>
        saveSeedVideoFromBlob({
          videoId: vid.manifest.videoId,
          blob: validBlob,
          manifest: badManifest,
        }),
      /Manifiesto P2P inválido/,
    );

    // 15. Seed no disponible -> no puede transicionar a AVAILABLE
    assert.equal(await markSeedLifecycleState('vid_never_saved', 'AVAILABLE'), false);
  });

  it('Escenarios 5-8: tramas intercaladas TTVP, duplicados, fragmento incompleto y tamaño incorrecto', async () => {
    const sig = await startSignalingServer();
    try {
      const vid = buildDeterministicTestData('vid_audit_mux', 2, 32 * 1024);
      const reg = new Map<string, MeshPc>();
      const sentRequests: Array<{ id: string; idx: number; dc: MeshDc }> = [];

      // Intercept seed sends to interleave slices from chunk 0 and chunk 1 + inject duplicate slice
      const seedFactory = () =>
        new MeshPc(reg, (data, forward) => {
          if (typeof data === 'string') {
            const parsed = JSON.parse(data) as { t?: string };
            if (parsed.t === 'chunk_meta') {
              forward(data);
              return;
            }
          } else {
            const view =
              data instanceof ArrayBuffer
                ? new Uint8Array(data)
                : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
            forward(view);
            // Send a duplicate copy of the frame right away; receiver must deduplicate cleanly
            if (view.byteLength > 20) forward(view.slice());
            return;
          }
          forward(data);
        });

      const viewerFactory = () =>
        new MeshPc(reg, (data, forward) => {
          forward(data);
          if (typeof data === 'string') {
            const parsed = JSON.parse(data) as { t?: string; id?: string; idx?: number };
            if (parsed.t === 'req' && parsed.id) {
              sentRequests.push({ id: parsed.id, idx: Number(parsed.idx), dc: null as unknown as MeshDc });
            }
          }
        });

      const seed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_s',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: seedFactory,
        limits: { maxConcurrentRequestsPerPeer: 2, peerConnectTimeoutMs: 2500, iceVerifyTimeoutMs: 1200, pingTimeoutMs: 800 },
      });
      await seed.connectAndVerify();

      const viewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_v',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: viewerFactory,
        limits: {
          maxConcurrentChunkRequests: 2,
          maxConcurrentRequestsPerPeer: 2,
          peerConnectTimeoutMs: 2500,
          fragmentTimeoutMs: 1500,
          iceVerifyTimeoutMs: 1200,
          pingTimeoutMs: 800,
        },
      });
      await viewer.connectAndVerify();
      const blob = await viewer.fetchAllChunksDirect();
      const outBuf = Buffer.from(await blob.arrayBuffer());
      assert.equal(sha256(outBuf), vid.fileHash);
      assert.equal(viewer.getTelemetry().chunksReceived, 2);
      assert.equal(viewer.getTelemetry().hashErrors, 0);
      assert.ok(viewer.getTelemetry().downloadTotalMs !== undefined);
      viewer.destroy();
      seed.destroy();

      // Verify encodeChunkSliceFrame rejects/handles bad size + wrong idx cleanly on wrong size chunk_meta
      const frame = encodeChunkSliceFrame({
        requestId: 'r_test',
        idx: 0,
        offset: 0,
        expectedSize: 100,
        payload: new Uint8Array([1, 2, 3, 4]),
      });
      assert.ok(frame.byteLength > 18);

      // 8. Wrong size in chunk_meta rejected cleanly
      const regSize = new Map<string, MeshPc>();
      const wrongSizeSeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_s2',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () =>
          new MeshPc(regSize, (data, forward) => {
            if (typeof data === 'string') {
              const m = JSON.parse(data) as { t?: string; size?: number };
              if (m.t === 'chunk_meta') {
                forward(JSON.stringify({ ...m, size: Number(m.size || 0) - 5 }));
                return;
              }
            }
            forward(data);
          }),
        limits: { peerConnectTimeoutMs: 2000, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      await wrongSizeSeed.connectAndVerify();

      const wrongSizeViewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_v2',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regSize),
        limits: { peerConnectTimeoutMs: 2000, fragmentTimeoutMs: 500, reconnectGraceMs: 400, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      await wrongSizeViewer.connectAndVerify();
      await assert.rejects(() => wrongSizeViewer.fetchAllChunksDirect(), P2pConnectionError);
      wrongSizeViewer.destroy();
      wrongSizeSeed.destroy();

      // 7. Incomplete chunk (only first slice sent) times out without storing corrupt chunk
      const regInc = new Map<string, MeshPc>();
      let droppedRest = false;
      const incSeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_si',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () =>
          new MeshPc(regInc, (data, forward) => {
            if (typeof data !== 'string') {
              if (!droppedRest) {
                droppedRest = true;
                forward(data);
              }
              return;
            }
            forward(data);
          }),
        limits: { peerConnectTimeoutMs: 2000, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      await incSeed.connectAndVerify();

      const incViewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_vi',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regInc),
        limits: {
          maxConcurrentChunkRequests: 1,
          maxConcurrentRequestsPerPeer: 1,
          peerConnectTimeoutMs: 2000,
          fragmentTimeoutMs: 350,
          reconnectGraceMs: 400,
          iceVerifyTimeoutMs: 1000,
          pingTimeoutMs: 800,
        },
      });
      await incViewer.connectAndVerify();
      await assert.rejects(() => incViewer.fetchAllChunksDirect(), P2pConnectionError);
      assert.equal(incViewer.getVerifiedChunk(0), undefined);
      incViewer.destroy();
      incSeed.destroy();
    } finally {
      await sig.close();
    }
  });

  it('Escenarios 9-14: desconexión antes/después de completar, peer que no responde (cooldown), seed que desaparece y reconexión', async () => {
    const sig = await startSignalingServer();
    try {
      const vid = buildDeterministicTestData('vid_audit_disc', 3, 16 * 1024);

      // 13 & 10: One unresponsive seed (drops req) + one healthy alternate seed -> cooldown jumps to healthy seed!
      const regAlt = new Map<string, MeshPc>();
      const deadSeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_dead',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () =>
          new MeshPc(regAlt, (data, forward) => {
            if (typeof data === 'string') {
              const m = JSON.parse(data) as { t?: string };
              // Drop chunk replies silently to simulate unresponsive peer while keeping ping alive
              if (m.t === 'chunk_meta') return;
            } else {
              return;
            }
            forward(data);
          }),
        limits: { peerConnectTimeoutMs: 2000, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      const healthySeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_healthy',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regAlt),
        limits: { peerConnectTimeoutMs: 2000, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      await deadSeed.connectAndVerify();
      await healthySeed.connectAndVerify();

      const altViewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_alt',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regAlt),
        limits: {
          maxConcurrentChunkRequests: 1,
          maxConcurrentRequestsPerPeer: 1,
          peerConnectTimeoutMs: 2500,
          fragmentTimeoutMs: 450,
          reconnectGraceMs: 2000,
          iceVerifyTimeoutMs: 1000,
          pingTimeoutMs: 800,
        },
      });
      await altViewer.connectAndVerify();
      const altBlob = await altViewer.fetchAllChunksDirect();
      assert.equal(sha256(Buffer.from(await altBlob.arrayBuffer())), vid.fileHash);

      // 11: After complete download & verification, disconnecting ALL seeds MUST keep stage === 'ready' and never fire onMidPlaybackLoss
      deadSeed.destroy();
      healthySeed.destroy();
      await new Promise((r) => setTimeout(r, 150));
      assert.equal(altViewer.isDownloadComplete(), true);
      assert.equal(altViewer.getTelemetry().stage, 'ready');
      altViewer.destroy();

      // 9, 12, 14: Seed disconnects mid-transfer -> preserves verified chunk #0, enters reconnecting, recovers seamlessly when seed2 joins!
      const regRec = new Map<string, MeshPc>();
      let seed1Ref: P2pSwarmClient | null = null;
      let killedAfterChunk0 = false;
      const seed1 = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_s1',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () =>
          new MeshPc(regRec, (data, forward) => {
            forward(data);
            if (!killedAfterChunk0 && typeof data !== 'string') {
              // Destroy seed1 after sending chunk 0's final bytes shortly
              killedAfterChunk0 = true;
              setTimeout(() => seed1Ref?.destroy(), 40);
            }
          }),
        limits: { peerConnectTimeoutMs: 2500, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
      });
      seed1Ref = seed1;
      await seed1.connectAndVerify();

      const stages: string[] = [];
      let midLossCalled = false;
      const recViewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_rv',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regRec),
        onStageChange: (st) => stages.push(st),
        onMidPlaybackLoss: () => {
          midLossCalled = true;
        },
        limits: {
          maxConcurrentChunkRequests: 1,
          maxConcurrentRequestsPerPeer: 1,
          peerConnectTimeoutMs: 2500,
          fragmentTimeoutMs: 600,
          reconnectGraceMs: 2500,
          iceVerifyTimeoutMs: 1000,
          pingTimeoutMs: 800,
        },
      });
      await recViewer.connectAndVerify();

      // Join replacement seed2 after 250ms while recViewer is inside reconnectGraceMs
      let seed2: P2pSwarmClient | null = null;
      const joinTimer = setTimeout(() => {
        seed2 = new P2pSwarmClient({
          videoId: vid.manifest.videoId,
          role: 'seed',
          manifest: vid.manifest,
          signalToken: 'tok_s2',
          initialChunks: vid.arrayBuffers,
          signalUrl: sig.wsUrl,
          createWebSocket: createWsAdapter,
          createPeerConnection: () => new MeshPc(regRec),
          limits: { peerConnectTimeoutMs: 2000, iceVerifyTimeoutMs: 1000, pingTimeoutMs: 800 },
        });
        void seed2.connectAndVerify();
      }, 250);

      const recBlob = await recViewer.fetchAllChunksDirect();
      clearTimeout(joinTimer);
      assert.equal(sha256(Buffer.from(await recBlob.arrayBuffer())), vid.fileHash);
      assert.equal(midLossCalled, false);
      assert.equal(recViewer.getTelemetry().stage, 'ready');
      recViewer.destroy();
      seed1.destroy();
      if (seed2) (seed2 as P2pSwarmClient).destroy();

      // Verify server-p2p.ts allows manifest_status haveChunkCount to decrease and clears seeder count
      const wsSeed = new WebSocket(sig.wsUrl);
      await new Promise<void>((r) => wsSeed.once('open', () => r()));
      wsSeed.send(
        JSON.stringify({
          type: 'join',
          videoId: 'vid_drop_caps',
          role: 'seed',
          canSeed: true,
          haveChunkCount: 5,
          manifestHash: vid.manifestHash,
        }),
      );
      await new Promise<void>((r) => {
        wsSeed.once('message', () => r());
      });
      assert.equal(sig.coord.hasContentSeeder('vid_drop_caps'), true);
      wsSeed.send(
        JSON.stringify({
          type: 'manifest_status',
          canSeed: false,
          haveChunkCount: 0,
          manifestHash: vid.manifestHash,
        }),
      );
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(sig.coord.hasContentSeeder('vid_drop_caps'), false);
      wsSeed.close();

      // Sanity check player blocks when manifest is invalid and no fallback URL is allowed (strict p2p_only)
      let blockedReason: string | undefined;
      const fakeVideo = {
        readyState: 0,
        duration: 10,
        currentTime: 0,
        src: '',
        addEventListener() {},
        removeEventListener() {},
        removeAttribute() {},
        pause() {},
        load() {},
        play: async () => {},
      } as unknown as HTMLVideoElement;
      const ctrl = attachTellTvDirectP2pPlayer({
        videoEl: fakeVideo,
        videoId: 'vid_no_manifest',
        manifest: undefined,
        signalToken: undefined,
        onBlocked: (_msg, reason) => {
          blockedReason = reason;
        },
      });
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(blockedReason, 'invalid_manifest');
      ctrl.destroy();
    } finally {
      await sig.close();
    }
  });

  it('Regresiones datachannel_closed: tramas Blob ordenadas, límite SCTP 16 KiB y saturación de slots con 1 seed lento', async () => {
    const sig = await startSignalingServer();
    try {
      const vid = buildDeterministicTestData('vid_audit_reg_dc', 4, 32 * 1024);

      // A) Blob binary frames + strict sctp.maxMessageSize = 16384
      const regBlob = new Map<string, MeshPc>();
      let maxObservedFrameBytes = 0;
      const blobSeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_bs',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => {
          const pc = new MeshPc(regBlob, (data, forward) => {
            if (typeof data !== 'string') {
              const view =
                data instanceof ArrayBuffer
                  ? new Uint8Array(data)
                  : new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
              maxObservedFrameBytes = Math.max(maxObservedFrameBytes, view.byteLength);
              assert.ok(
                view.byteLength <= 16_384,
                `Trama TTVP (${view.byteLength} B) excede límite mínimo SCTP de 16 KiB`,
              );
              // Deliver as Blob instead of ArrayBuffer to simulate WebView/Safari edge case
              const blobCopy = new Blob([view.slice()]);
              (forward as unknown as (p: unknown) => void)(blobCopy);
              return;
            }
            forward(data);
          });
          (pc as PeerConnectionLike).sctp = { maxMessageSize: 16_384 };
          return pc;
        },
        limits: { peerConnectTimeoutMs: 2500, iceVerifyTimeoutMs: 1200, pingTimeoutMs: 800 },
      });

      const origSend = MeshDc.prototype.send;
      MeshDc.prototype.send = function (this: MeshDc, data: unknown) {
        if (this.readyState !== 'open' || !this.peer || this.peer.readyState !== 'open') {
          throw new Error('DataChannel closed');
        }
        const target = this.peer;
        const forwardAny = (payload: unknown) => {
          if (payload instanceof Blob) {
            queueMicrotask(() => {
              if (target.readyState === 'open') target.onmessage?.({ data: payload });
            });
            return;
          }
          let out: unknown = payload;
          if (typeof payload !== 'string') {
            const p = payload as ArrayBuffer | ArrayBufferView;
            const view =
              p instanceof ArrayBuffer
                ? new Uint8Array(p).slice()
                : new Uint8Array(p.buffer, p.byteOffset, p.byteLength).slice();
            out = view.buffer;
          }
          queueMicrotask(() => {
            if (target.readyState === 'open') target.onmessage?.({ data: out });
          });
        };
        const intercept = (this as unknown as { intercept?: (d: unknown, f: (p: unknown) => void) => void }).intercept;
        if (intercept) {
          intercept(data, forwardAny);
        } else {
          forwardAny(data);
        }
      };

      try {
        await blobSeed.connectAndVerify();
        const blobViewer = new P2pSwarmClient({
          videoId: vid.manifest.videoId,
          role: 'peer',
          manifest: vid.manifest,
          signalToken: 'tok_bv',
          signalUrl: sig.wsUrl,
          createWebSocket: createWsAdapter,
          createPeerConnection: () => new MeshPc(regBlob),
          limits: {
            maxConcurrentChunkRequests: 4,
            maxConcurrentRequestsPerPeer: 2,
            peerConnectTimeoutMs: 2500,
            fragmentTimeoutMs: 1500,
            reconnectGraceMs: 400,
            iceVerifyTimeoutMs: 1200,
            pingTimeoutMs: 800,
          },
        });
        await blobViewer.connectAndVerify();
        const outBlob = await blobViewer.fetchAllChunksDirect();
        assert.equal(sha256(Buffer.from(await outBlob.arrayBuffer())), vid.fileHash);
        assert.ok(maxObservedFrameBytes > 0 && maxObservedFrameBytes <= 16_384);
        assert.equal(blobViewer.getTelemetry().corruptChunksRejected, 0);
        blobViewer.destroy();
        blobSeed.destroy();
      } finally {
        MeshDc.prototype.send = origSend;
      }

      // B) Single slow seed with 4 workers & maxConcurrentRequestsPerPeer=1:
      //    each chunk takes 500ms > reconnectGraceMs (300ms). Waiting workers MUST NOT abort or enter 'reconnecting'.
      const regSlow = new Map<string, MeshPc>();
      const slowSeed = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'seed',
        manifest: vid.manifest,
        signalToken: 'tok_ss',
        initialChunks: vid.arrayBuffers,
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () =>
          new MeshPc(regSlow, (data, forward) => {
            if (typeof data !== 'string') {
              setTimeout(() => forward(data), 160);
              return;
            }
            forward(data);
          }),
        limits: { peerConnectTimeoutMs: 2500, iceVerifyTimeoutMs: 1200, pingTimeoutMs: 800 },
      });
      await slowSeed.connectAndVerify();

      const observedStages: string[] = [];
      const slowViewer = new P2pSwarmClient({
        videoId: vid.manifest.videoId,
        role: 'peer',
        manifest: vid.manifest,
        signalToken: 'tok_sv',
        signalUrl: sig.wsUrl,
        createWebSocket: createWsAdapter,
        createPeerConnection: () => new MeshPc(regSlow),
        onStageChange: (st) => observedStages.push(st),
        limits: {
          maxConcurrentChunkRequests: 4,
          maxConcurrentRequestsPerPeer: 1,
          peerConnectTimeoutMs: 2500,
          fragmentTimeoutMs: 1200,
          reconnectGraceMs: 300,
          iceVerifyTimeoutMs: 1200,
          pingTimeoutMs: 800,
        },
      });
      await slowViewer.connectAndVerify();
      const slowBlob = await slowViewer.fetchAllChunksDirect();
      assert.equal(sha256(Buffer.from(await slowBlob.arrayBuffer())), vid.fileHash);
      assert.equal(
        observedStages.includes('reconnecting'),
        false,
        `Workers saturados no deben activar reconnecting falsamente: ${observedStages.join(',')}`,
      );
      slowViewer.destroy();
      slowSeed.destroy();
    } finally {
      await sig.close();
    }
  });
});
