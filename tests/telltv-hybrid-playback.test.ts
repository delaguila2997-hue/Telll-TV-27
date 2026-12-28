import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import { detectFfmpegAvailability } from '../server-hls.ts';
import {
  type StorageObjectAdapter,
  type StorageObjectMetadata,
  SupabaseStorageAdapter,
} from '../server-storage.ts';
import { type P2pChunkManifest } from '../src/shared/p2p.ts';
import {
  attachTellTvDirectP2pPlayer,
  type PlaybackActiveDeliveryMode,
} from '../src/lib/p2p/hlsP2pPlayer.ts';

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

async function startRangeMockSupabase(expectedSecret: string, bucketName = 'tell-tv-videos') {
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
      const rangeHeader = req.headers.range;
      res.setHeader('Content-Type', found.contentType);
      res.setHeader('Accept-Ranges', 'bytes');

      if (typeof rangeHeader === 'string' && /^bytes=\d*-\d*$/i.test(rangeHeader.trim())) {
        const [, spec] = rangeHeader.trim().split('=');
        const [startStr, endStr] = spec.split('-');
        const start = startStr ? Number(startStr) : 0;
        const end = endStr ? Math.min(found.bytes.length - 1, Number(endStr)) : found.bytes.length - 1;
        if (
          !Number.isFinite(start) ||
          !Number.isFinite(end) ||
          start < 0 ||
          start > end ||
          start >= found.bytes.length
        ) {
          res.statusCode = 416;
          res.setHeader('Content-Range', `bytes */${found.bytes.length}`);
          res.end();
          return;
        }
        const slice = found.bytes.subarray(start, end + 1);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${found.bytes.length}`);
        res.setHeader('Content-Length', String(slice.length));
        if (req.method === 'HEAD') {
          res.end();
          return;
        }
        res.end(slice);
        return;
      }

      res.statusCode = 200;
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
      for (const prefix of parsed.prefixes || []) objects.delete(prefix);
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

async function startHttpApp(app: import('express').Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed bind');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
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
  params: { reservationId: string; cycleId: string; filePath: string; fileName: string },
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
        fileName: params.fileName,
        mimeType: 'video/mp4',
        totalBytes: buf.length,
        fileFingerprint: `fp_${crypto.createHash('sha1').update(buf).digest('hex').slice(0, 12)}`,
        durationSeconds: 4,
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

function createFakeVideoElement() {
  const listeners = new Map<string, Array<{ fn: () => void; once: boolean }>>();
  let srcValue = '';
  let loadCount = 0;
  let playCount = 0;
  const el = {
    currentTime: 0,
    duration: 60,
    readyState: 0,
    get src() {
      return srcValue;
    },
    set src(val: string) {
      srcValue = val;
    },
    addEventListener(type: string, fn: () => void, opts?: { once?: boolean }) {
      const list = listeners.get(type) || [];
      list.push({ fn, once: Boolean(opts?.once) });
      listeners.set(type, list);
    },
    removeEventListener(type: string, fn: () => void) {
      const list = listeners.get(type);
      if (!list) return;
      listeners.set(
        type,
        list.filter((item) => item.fn !== fn),
      );
    },
    removeAttribute(attr: string) {
      if (attr === 'src') srcValue = '';
    },
    load() {
      loadCount += 1;
    },
    pause() {},
    async play() {
      playCount += 1;
    },
    dispatch(type: string) {
      const list = [...(listeners.get(type) || [])];
      const remaining = (listeners.get(type) || []).filter((item) => !item.once);
      listeners.set(type, remaining);
      for (const item of list) item.fn();
    },
    getStats() {
      return {
        src: srcValue,
        loadCount,
        playCount,
        listenerCount: Array.from(listeners.values()).reduce((sum, arr) => sum + arr.length, 0),
      };
    },
  };
  return el as unknown as HTMLVideoElement & {
    dispatch: (type: string) => void;
    getStats: () => { src: string; loadCount: number; playCount: number; listenerCount: number };
  };
}

describe('Tell TV — Hybrid HTTP + Optional P2P Playback & Reversibility', () => {
  let tmpDir = '';
  let mp4Path = '';
  const sbSecret = 'sb_secret_hybrid_test_12345';
  const tokenMap = new Map<string, VerifiedFirebaseUser>([
    ['tok_u1', { uid: 'uid_u1', email: 'u1@telltv.test', displayName: 'Hybrid U1', emailVerified: true }],
  ]);
  const tokenVerifier = async (token: string) => {
    const u = tokenMap.get(token);
    if (!u) throw new Error('Invalid token');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-hybrid-'));
    mp4Path = path.join(tmpDir, 'sample_hybrid.mp4');
    const ffmpeg = detectFfmpegAvailability();
    assert.ok(ffmpeg.available && ffmpeg.binaryPath, 'FFmpeg must be available for hybrid playback test');
    execFileSync(
      ffmpeg.binaryPath,
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc=duration=3:size=360x640:rate=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-b:v',
        '600k',
        '-c:a',
        'aac',
        '-shortest',
        '-movflags',
        '+faststart',
        mp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Sirve HTTP Range firmado de corta vida en modo hybrid_http_p2p manteniendo HLS en 410 y sin TURN', async () => {
    const testRoot = path.join(tmpDir, 'srv_hybrid');
    const mockSb = await startRangeMockSupabase(sbSecret, 'tell-tv-videos');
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
      playbackDeliveryMode: 'hybrid_http_p2p',
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      instance.db.upsertAuthIndex({
        uid: 'uid_u1',
        email: 'u1@telltv.test',
        username: 'hybrid_u1',
        channelName: 'Hybrid U1',
        status: 'active',
        updatedAt: new Date().toISOString(),
      });

      const cfg = await apiJson<{
        playbackDeliveryMode: string;
        p2pOnly: boolean;
        httpFallbackAvailable: boolean;
        hlsAvailable: boolean;
        turnConfigured: boolean;
      }>(baseUrl, '/api/p2p/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.data.playbackDeliveryMode, 'hybrid_http_p2p');
      assert.equal(cfg.data.p2pOnly, false);
      assert.equal(cfg.data.httpFallbackAvailable, true);
      assert.equal(cfg.data.hlsAvailable, false);
      assert.equal(cfg.data.turnConfigured, false);

      const hlsRes = await fetch(`${baseUrl}/api/media/hls/vid_hybrid_1/master.m3u8`);
      assert.equal(hlsRes.status, 410);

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
          body: { cycleId, segmentNumber: segNum, idempotencyKey: 'hybrid_slot_1' },
        },
      );
      assert.equal(resv.status, 200);

      const uploaded = await uploadChunksAndComplete(baseUrl, 'tok_u1', {
        reservationId: resv.data.reservation.reservationId,
        cycleId,
        filePath: mp4Path,
        fileName: 'hybrid_test.mp4',
      });

      const sub = await apiJson<{ video: { videoId: string; p2pOnly?: boolean } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u1',
          body: {
            videoId: 'vid_hybrid_1',
            reservationId: resv.data.reservation.reservationId,
            title: 'Hybrid Live Slot',
            mediaUrl: uploaded.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: uploaded.supabasePath,
            mimeType: 'video/mp4',
            fileSizeBytes: uploaded.fileSizeBytes,
            durationSeconds: 3,
            aspectWidth: 360,
            aspectHeight: 640,
            orientation: 'vertical',
            fileHash: uploaded.fileHash,
            p2pManifest: uploaded.p2pManifest as P2pChunkManifest,
          },
        },
      );
      assert.equal(sub.status, 200);
      assert.equal(sub.data.video.p2pOnly, false);

      const nowAfter = await apiJson<{
        playbackDeliveryMode: string;
        currentVideo: {
          videoId: string;
          mediaUrl: string;
          playbackUrl?: string;
          p2pOnly?: boolean;
          p2pSignalToken?: string;
        } | null;
      }>(baseUrl, '/api/schedule/now');
      assert.equal(nowAfter.status, 200);
      assert.equal(nowAfter.data.playbackDeliveryMode, 'hybrid_http_p2p');
      assert.ok(nowAfter.data.currentVideo);
      assert.equal(nowAfter.data.currentVideo!.p2pOnly, false);
      const signedPath = nowAfter.data.currentVideo!.playbackUrl || '';
      assert.match(signedPath, /^\/api\/media\/video\/vid_hybrid_1\?pt=.+/);
      assert.equal(nowAfter.data.currentVideo!.mediaUrl, signedPath);

      // Missing and forged tokens are rejected with 403
      const noTokenRes = await fetch(`${baseUrl}/api/media/video/vid_hybrid_1`);
      assert.equal(noTokenRes.status, 403);
      const forgedRes = await fetch(`${baseUrl}/api/media/video/vid_hybrid_1?pt=forged.token`);
      assert.equal(forgedRes.status, 403);

      // Cross-video token reuse rejected with 403
      const ptOnly = new URL(`http://127.0.0.1${signedPath}`).searchParams.get('pt') || '';
      const crossRes = await fetch(`${baseUrl}/api/media/video/other_video_id?pt=${encodeURIComponent(ptOnly)}`);
      assert.equal(crossRes.status, 403);

      // Valid signed token returns 200 with full non-empty MP4
      const fullRes = await fetch(`${baseUrl}${signedPath}`);
      assert.equal(fullRes.status, 200);
      const fullBytes = Buffer.from(await fullRes.arrayBuffer());
      assert.equal(fullBytes.length, Number(uploaded.fileSizeBytes));
      assert.ok(fullBytes.length > 0);

      // Range request returns 206 Partial Content matching exact byte slice
      const rangeRes = await fetch(`${baseUrl}${signedPath}`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(rangeRes.status, 206);
      assert.equal(
        rangeRes.headers.get('content-range'),
        `bytes 0-1023/${fullBytes.length}`,
      );
      const sliceBytes = Buffer.from(await rangeRes.arrayBuffer());
      assert.equal(sliceBytes.length, 1024);
      assert.deepEqual(sliceBytes, fullBytes.subarray(0, 1024));
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      mockSb.server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Es completamente reversible a playbackDeliveryMode=p2p_only (restaura 410 y sin playbackUrl)', async () => {
    const testRoot = path.join(tmpDir, 'srv_p2p_rev');
    const mockSb = await startRangeMockSupabase(sbSecret, 'tell-tv-videos');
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
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const cfg = await apiJson<{
        playbackDeliveryMode: string;
        p2pOnly: boolean;
        httpFallbackAvailable: boolean;
        hlsAvailable: boolean;
        turnConfigured: boolean;
      }>(baseUrl, '/api/p2p/config');
      assert.equal(cfg.status, 200);
      assert.equal(cfg.data.playbackDeliveryMode, 'p2p_only');
      assert.equal(cfg.data.p2pOnly, true);
      assert.equal(cfg.data.httpFallbackAvailable, false);
      assert.equal(cfg.data.hlsAvailable, false);
      assert.equal(cfg.data.turnConfigured, false);

      const streamRes = await fetch(`${baseUrl}/api/media/video/vid_p2p_rev_1`);
      assert.equal(streamRes.status, 410);
      const hlsRes = await fetch(`${baseUrl}/api/media/hls/vid_p2p_rev_1/master.m3u8`);
      assert.equal(hlsRes.status, 410);
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      mockSb.server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Player cambia a http_fallback sin bloquear cuando falta manifiesto, reintenta HTTP 1 vez y bloquea en modo p2p_only', async () => {
    // Case A: hybrid mode -> missing manifest triggers http_fallback
    const videoEl = createFakeVideoElement();
    const modes: PlaybackActiveDeliveryMode[] = [];
    const stages: string[] = [];
    let readyCount = 0;
    let blockedCount = 0;

    const controller = attachTellTvDirectP2pPlayer({
      videoEl,
      videoId: 'vid_fb_1',
      manifest: undefined,
      signalToken: undefined,
      fallbackPlaybackUrl: '/api/media/video/vid_fb_1?pt=abc',
      onDeliveryModeChange: (m) => modes.push(m),
      onStageChange: (s) => stages.push(s),
      onReadyToPlay: () => {
        readyCount += 1;
      },
      onBlocked: () => {
        blockedCount += 1;
      },
    });

    await new Promise<void>((r) => setTimeout(r, 20));
    assert.deepEqual(modes, ['http_fallback']);
    assert.ok(stages.includes('ready'));
    assert.equal(readyCount, 1);
    assert.equal(blockedCount, 0);
    assert.equal(videoEl.getStats().src, '/api/media/video/vid_fb_1?pt=abc');

    // First transient error -> bounded retry (?r=1), NOT blocked
    videoEl.dispatch('error');
    assert.equal(blockedCount, 0);
    assert.equal(videoEl.getStats().src, '/api/media/video/vid_fb_1?pt=abc&r=1');

    // Second consecutive error -> blocked cleanly
    videoEl.dispatch('error');
    assert.equal(blockedCount, 1);
    assert.equal(modes[modes.length - 1], 'blocked');
    assert.equal(videoEl.getStats().listenerCount, 0);
    controller.destroy();

    // Case B: strict p2p_only (no fallbackPlaybackUrl) -> blocked immediately
    const videoElStrict = createFakeVideoElement();
    const strictModes: PlaybackActiveDeliveryMode[] = [];
    let strictBlocked = 0;
    const strictCtrl = attachTellTvDirectP2pPlayer({
      videoEl: videoElStrict,
      videoId: 'vid_strict_1',
      manifest: undefined,
      signalToken: undefined,
      onDeliveryModeChange: (m) => strictModes.push(m),
      onBlocked: () => {
        strictBlocked += 1;
      },
    });
    await new Promise<void>((r) => setTimeout(r, 20));
    assert.deepEqual(strictModes, ['blocked']);
    assert.equal(strictBlocked, 1);
    assert.equal(videoElStrict.getStats().listenerCount, 0);
    strictCtrl.destroy();
  });
});
