import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import WebSocket from 'ws';
import {
  createTellTvApp,
  type VerifiedFirebaseUser,
} from '../server.ts';
import { detectFfmpegAvailability } from '../server-hls.ts';
import {
  type StorageObjectAdapter,
  type StorageObjectMetadata,
  SupabaseStorageAdapter,
} from '../server-storage.ts';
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

    // Public-signed playback download URL (no Bearer header required once signed URL is minted)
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

    if (req.method === 'GET' && pathname === '/storage/v1/bucket') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify([{ id: bucketName, name: bucketName, public: false }]));
      return;
    }

    if (req.method === 'GET' && pathname === `/storage/v1/bucket/${bucketName}`) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ id: bucketName, name: bucketName, public: false, file_size_limit: 52428800 }));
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
      const removed: Array<{ name: string }> = [];
      for (const prefix of parsed.prefixes || []) {
        if (objects.delete(prefix)) {
          removed.push({ name: prefix });
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(removed));
      return;
    }

    if (req.method === 'POST' && pathname === `/storage/v1/object/list/${bucketName}`) {
      const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefix?: string };
      const prefix = String(parsed.prefix || '').replace(/^\/+/, '');
      const items: Array<{ name: string; metadata: { size: number }; updated_at: string }> = [];
      for (const [k, v] of objects.entries()) {
        if (!prefix || k.startsWith(prefix)) {
          items.push({
            name: prefix && k.startsWith(prefix) ? k.slice(prefix.length).replace(/^\/+/, '') : k,
            metadata: { size: v.bytes.length },
            updated_at: new Date().toISOString(),
          });
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(items));
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: 'Unhandled mock route', pathname }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed mock Supabase bind');
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    objects,
  };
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

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(options.body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: bodyStr,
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
  const initRes = await apiJson<{ uploadId: string; chunkSize: number; offset: number; error?: string }>(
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

class BufferedWsClient {
  public readonly ws: WebSocket;
  private readonly queue: Array<Record<string, unknown>> = [];
  private readonly waiters: Array<{
    predicate: (msg: Record<string, unknown>) => boolean;
    resolve: (msg: Record<string, unknown>) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closed = false;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        const idx = this.waiters.findIndex((w) => w.predicate(msg));
        if (idx >= 0) {
          const [waiter] = this.waiters.splice(idx, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(msg);
        } else {
          this.queue.push(msg);
        }
      } catch {
        // Ignore malformed
      }
    });
    this.ws.on('close', () => {
      this.closed = true;
    });
  }

  public async waitOpen(): Promise<void> {
    if (this.ws.readyState === WebSocket.OPEN) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS open timeout')), 3000);
      this.ws.once('open', () => {
        clearTimeout(t);
        resolve();
      });
      this.ws.once('error', (err) => {
        clearTimeout(t);
        reject(err);
      });
    });
  }

  public sendJson(payload: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(payload));
  }

  public nextMessage(
    predicate: (msg: Record<string, unknown>) => boolean = () => true,
    timeoutMs = 3000,
  ): Promise<Record<string, unknown>> {
    const qIdx = this.queue.findIndex(predicate);
    if (qIdx >= 0) {
      const [found] = this.queue.splice(qIdx, 1);
      return Promise.resolve(found);
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS message (closed=${this.closed})`));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  public async waitClosed(timeoutMs = 3000): Promise<void> {
    if (this.closed || this.ws.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('WS close timeout')), timeoutMs);
      this.ws.once('close', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  public close(): void {
    for (const w of this.waiters.splice(0)) {
      clearTimeout(w.timer);
      w.reject(new Error('Client closed'));
    }
    try {
      this.ws.close();
    } catch {
      // Ignore
    }
  }
}

describe('TELL TV — Temporal HLS + Self-Hosted WebSocket P2P Distribution & Progressive Cleanup', () => {
  let tmpDir = '';
  let mp4Path = '';
  const sbSecret = 'sb-hls-p2p-test-secret';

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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-hls-p2p-'));
    mp4Path = path.join(tmpDir, 'sample_4s.mp4');
    const ff = detectFfmpegAvailability();
    assert.equal(ff.available, true, 'FFmpeg must be available in test environment');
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
        '-c:a',
        'aac',
        '-shortest',
        mp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Etapa A1: HLS y HTTP de espectadores quedan permanentemente deshabilitados (410 Gone) incluso sin FFmpeg, mientras P2P directo sigue activo', async () => {
    const testRoot = path.join(tmpDir, 'stage_a1_no_ffmpeg');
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
      ffmpegPathOverride: null,
      disableHlsPrewarm: true,
    });
    const { server, baseUrl } = await startHttpApp(instance.app, instance.attachWebSocketUpgrade);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_u1',
        email: 'u1@telltv.test',
        username: 'hls_u1',
        channelName: 'HLS U1',
        status: 'active',
        updatedAt: nowIso,
      });

      const cfgRes = await apiJson<{ p2pOnly: boolean; hlsAvailable: boolean; turnConfigured: boolean }>(
        baseUrl,
        '/api/p2p/config',
      );
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.data.p2pOnly, true);
      assert.equal(cfgRes.data.hlsAvailable, false);
      assert.equal(cfgRes.data.turnConfigured, false);

      const todayRes = await apiJson<{
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      const slot = todayRes.data.availableSlots[todayRes.data.availableSlots.length - 1];
      const resv = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u1',
          body: { cycleId: slot.cycleId, segmentNumber: slot.segmentNumber, idempotencyKey: 'a1_slot' },
        },
      );
      assert.equal(resv.status, 200);

      const uploaded = await uploadChunksAndComplete(baseUrl, 'tok_u1', {
        reservationId: resv.data.reservation.reservationId,
        cycleId: slot.cycleId,
        filePath: mp4Path,
        fileName: 'fallback_mp4.mp4',
      });

      const sub = await apiJson<{
        video: { videoId: string; playbackUrl?: string; hlsUrl?: string; p2pOnly?: boolean; p2pManifest?: unknown };
      }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          videoId: 'vid_no_ffmpeg_1',
          reservationId: resv.data.reservation.reservationId,
          title: 'Direct P2P Only Clip',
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
      assert.ok(sub.data.video.p2pManifest);

      // HLS master playlist & viewer HTTP streaming both return 410 Gone
      const hlsResp = await fetch(`${baseUrl}/api/media/hls/vid_no_ffmpeg_1/master.m3u8`);
      assert.equal(hlsResp.status, 410);
      const mp4Resp = await fetch(`${baseUrl}/api/media/video/vid_no_ffmpeg_1`);
      assert.equal(mp4Resp.status, 410);
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      mockSb.server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Etapa A2 + B + C: P2P directo obligatorio (sin HLS ni fallback HTTP), señalización WebSocket autorizada con STUN, aislamiento de salas, restricciones de envío y cierre automático post-emisión', async () => {
    const testRoot = path.join(tmpDir, 'stage_full_hls_p2p');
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
      hlsGraceMs: 2_000,
      hlsTempCacheMaxBytes: 50 * 1024 * 1024,
      disableHlsPrewarm: true,
    });
    const { server, baseUrl, wsBaseUrl } = await startHttpApp(
      instance.app,
      instance.attachWebSocketUpgrade,
    );

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_admin',
        email: 'delaguila2997@gmail.com',
        username: 'admin_tv',
        channelName: 'Tell TV Admin',
        status: 'active',
        updatedAt: nowIso,
      });
      for (const idx of [1, 2]) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${idx}`,
          email: `u${idx}@telltv.test`,
          username: `viewer_${idx}`,
          channelName: `Viewer ${idx}`,
          status: 'active',
          updatedAt: nowIso,
        });
      }

      const cfgRes = await apiJson<{
        p2pOnly: boolean;
        hlsAvailable: boolean;
        signalPath: string;
        iceServers: unknown[];
        turnConfigured: boolean;
        usesPublicBestEffortStun: boolean;
      }>(baseUrl, '/api/p2p/config');
      assert.equal(cfgRes.status, 200);
      assert.equal(cfgRes.data.p2pOnly, true);
      assert.equal(cfgRes.data.hlsAvailable, false);
      assert.equal(cfgRes.data.signalPath, '/api/p2p/signal');
      assert.equal(cfgRes.data.turnConfigured, false);
      assert.equal(cfgRes.data.usesPublicBestEffortStun, true);
      assert.ok(cfgRes.data.iceServers.length >= 1);

      const todayRes = await apiJson<{
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      const slot1 = todayRes.data.availableSlots[0];
      const slot2 = todayRes.data.availableSlots[2] || todayRes.data.availableSlots[1];

      const resv1 = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u1',
          body: { cycleId: slot1.cycleId, segmentNumber: slot1.segmentNumber, idempotencyKey: 'hls_r1' },
        },
      );
      const resv2 = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u2',
          body: { cycleId: slot2.cycleId, segmentNumber: slot2.segmentNumber, idempotencyKey: 'hls_r2' },
        },
      );
      assert.equal(resv1.status, 200);
      assert.equal(resv2.status, 200);

      const up1 = await uploadChunksAndComplete(baseUrl, 'tok_u1', {
        reservationId: resv1.data.reservation.reservationId,
        cycleId: slot1.cycleId,
        filePath: mp4Path,
        fileName: 'stream_1.mp4',
      });
      const up2 = await uploadChunksAndComplete(baseUrl, 'tok_u2', {
        reservationId: resv2.data.reservation.reservationId,
        cycleId: slot2.cycleId,
        filePath: mp4Path,
        fileName: 'stream_2.mp4',
      });

      const sub1 = await apiJson<{ video: { videoId: string; playbackUrl?: string; hlsUrl?: string; p2pOnly?: boolean } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u1',
          body: {
            videoId: 'vid_hls_p2p_1',
            reservationId: resv1.data.reservation.reservationId,
            title: 'Direct P2P Video 1',
            mediaUrl: up1.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: up1.supabasePath,
            mimeType: 'video/mp4',
            fileSizeBytes: up1.fileSizeBytes,
            durationSeconds: 4,
            aspectWidth: 360,
            aspectHeight: 640,
            orientation: 'vertical',
            fileHash: up1.fileHash,
            p2pManifest: up1.p2pManifest,
          },
        },
      );
      const sub2 = await apiJson<{ video: { videoId: string; playbackUrl?: string; hlsUrl?: string; p2pOnly?: boolean } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u2',
          body: {
            videoId: 'vid_hls_p2p_2',
            reservationId: resv2.data.reservation.reservationId,
            title: 'Direct P2P Video 2',
            mediaUrl: up2.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: up2.supabasePath,
            mimeType: 'video/mp4',
            fileSizeBytes: up2.fileSizeBytes,
            durationSeconds: 4,
            aspectWidth: 360,
            aspectHeight: 640,
            orientation: 'vertical',
            fileHash: up2.fileHash,
            p2pManifest: up2.p2pManifest,
          },
        },
      );
      assert.equal(sub1.status, 200);
      assert.equal(sub2.status, 200);
      assert.equal(sub1.data.video.playbackUrl, undefined);
      assert.equal(sub1.data.video.hlsUrl, undefined);
      assert.equal(sub1.data.video.p2pOnly, true);

      // HLS & HTTP viewer streaming disabled (410 Gone)
      const masterResp = await fetch(`${baseUrl}/api/media/hls/vid_hls_p2p_1/master.m3u8`);
      assert.equal(masterResp.status, 410);
      const mp4Resp = await fetch(`${baseUrl}/api/media/video/vid_hls_p2p_1`);
      assert.equal(mp4Resp.status, 410);

      // Retrieve authorized seed sessions for tok_u1 & tok_u2
      const ss1 = await apiJson<{ sessions: Array<{ videoId: string; p2pSignalToken: string }> }>(
        baseUrl,
        '/api/p2p/seed-sessions',
        { token: 'tok_u1' },
      );
      const ss2 = await apiJson<{ sessions: Array<{ videoId: string; p2pSignalToken: string }> }>(
        baseUrl,
        '/api/p2p/seed-sessions',
        { token: 'tok_u2' },
      );
      const tokVid1 = ss1.data.sessions.find((s) => s.videoId === 'vid_hls_p2p_1')?.p2pSignalToken;
      const tokVid2 = ss2.data.sessions.find((s) => s.videoId === 'vid_hls_p2p_2')?.p2pSignalToken;
      assert.ok(tokVid1 && tokVid2);

      // Stage B1: Real WebSocket signaling room relay & isolation (no relay/TURN allowed)
      const wsA = new BufferedWsClient(`${wsBaseUrl}/api/p2p/signal`);
      const wsB = new BufferedWsClient(`${wsBaseUrl}/api/p2p/signal`);
      const wsOtherRoom = new BufferedWsClient(`${wsBaseUrl}/api/p2p/signal`);
      await Promise.all([wsA.waitOpen(), wsB.waitOpen(), wsOtherRoom.waitOpen()]);

      wsA.sendJson({ type: 'join', videoId: 'vid_hls_p2p_1', role: 'seed', signalToken: tokVid1, canSeed: true });
      const joinedA = await wsA.nextMessage((m) => m.type === 'joined');
      const peerAId = String(joinedA.peerId);
      assert.equal(joinedA.roomSize, 1);

      wsB.sendJson({ type: 'join', videoId: 'vid_hls_p2p_1', role: 'seed', signalToken: tokVid1, canSeed: true });
      const joinedB = await wsB.nextMessage((m) => m.type === 'joined');
      const peerBId = String(joinedB.peerId);
      assert.notEqual(peerBId, peerAId);
      assert.equal(joinedB.roomSize, 2);
      assert.equal((joinedB.peers as Array<{ peerId: string }>)[0].peerId, peerAId);

      const peerJoinedNotice = await wsA.nextMessage((m) => m.type === 'peer_joined');
      assert.equal(peerJoinedNotice.peerId, peerBId);

      // Relay SDP offer from A -> B
      wsA.sendJson({
        type: 'signal',
        targetPeerId: peerBId,
        data: { sdp: { type: 'offer', sdp: 'v=0\r\no=- 123 2 IN IP4 127.0.0.1' } },
      });
      const relayedOffer = await wsB.nextMessage((m) => m.type === 'signal');
      assert.equal(relayedOffer.fromPeerId, peerAId);

      // Cross-room isolation: wsOtherRoom is in vid_hls_p2p_2 and cannot receive signal from vid_hls_p2p_1
      wsOtherRoom.sendJson({
        type: 'join',
        videoId: 'vid_hls_p2p_2',
        role: 'seed',
        signalToken: tokVid2,
        canSeed: true,
      });
      const joinedOther = await wsOtherRoom.nextMessage((m) => m.type === 'joined');
      const peerOtherId = String(joinedOther.peerId);
      wsA.sendJson({
        type: 'signal',
        targetPeerId: peerOtherId,
        data: { candidate: { candidate: 'candidate:1 1 UDP 2122252543 198.51.100.2 54321 typ srflx' } },
      });
      await assert.rejects(
        () => wsOtherRoom.nextMessage((m) => m.type === 'signal', 250),
        /Timed out/,
      );

      // Peer B leaves -> A receives peer_left AND HTTP viewer endpoint remains disabled (410)
      wsB.close();
      const leftMsg = await wsA.nextMessage((m) => m.type === 'peer_left');
      assert.equal(leftMsg.peerId, peerBId);
      const fallbackBlocked = await fetch(`${baseUrl}/api/media/video/vid_hls_p2p_1`);
      assert.equal(fallbackBlocked.status, 410);

      // Stage B2: Mandatory P2P reception safeguard evaluation (always allows receiving, throttles seeding)
      assert.equal(
        evaluateP2pConstraints({
          prefs: DEFAULT_P2P_PREFERENCES,
          runtime: {
            webrtcSupported: true,
            networkType: 'wifi',
            saveData: false,
            batteryLevel: 0.9,
            batteryCharging: false,
            isHidden: false,
          },
          uploadedBytesThisHour: 0,
        }).reason,
        'ok',
      );
      const cellularCheck = evaluateP2pConstraints({
        prefs: DEFAULT_P2P_PREFERENCES,
        runtime: {
          webrtcSupported: true,
          networkType: 'cellular',
          saveData: false,
          batteryLevel: 0.9,
          batteryCharging: false,
          isHidden: false,
        },
        uploadedBytesThisHour: 0,
      });
      assert.equal(cellularCheck.canReceiveP2p, true);
      assert.equal(
        evaluateP2pConstraints({
          prefs: DEFAULT_P2P_PREFERENCES,
          runtime: {
            webrtcSupported: true,
            networkType: 'wifi',
            saveData: false,
            batteryLevel: 0.15,
            batteryCharging: false,
            isHidden: false,
          },
          uploadedBytesThisHour: 0,
        }).reason,
        'low_battery',
      );
      const quotaBlocked = evaluateP2pConstraints({
        prefs: { ...DEFAULT_P2P_PREFERENCES, maxSharedMbPerHour: 50 },
        runtime: {
          webrtcSupported: true,
          networkType: 'wifi',
          saveData: false,
          batteryLevel: 0.95,
          batteryCharging: true,
          isHidden: false,
        },
        uploadedBytesThisHour: 50 * 1024 * 1024,
      });
      assert.equal(quotaBlocked.canReceiveP2p, true);
      assert.equal(quotaBlocked.canSeedP2p, false);
      assert.equal(quotaBlocked.reason, 'upload_quota_reached');

      // Stage C: Seed a like on vid_hls_p2p_1, then expire video 1 and verify signaling room_closed + likes/profiles preserved!
      const likeRes = await apiJson<{ totalLikes: number }>(
        baseUrl,
        '/api/videos/vid_hls_p2p_1/like',
        { method: 'POST', token: 'tok_u2', body: {} },
      );
      assert.equal(likeRes.status, 200);
      assert.equal(likeRes.data.totalLikes, 1);

      const vid1Row = instance.db.getVideoById('vid_hls_p2p_1')!;
      const vid1EndEpochMs = Number(vid1Row.endEpochMs || 0);
      assert.ok(vid1EndEpochMs > 0);

      // Once past graceMs, runCleanupSweep closes finished P2P room for vid_hls_p2p_1
      // while vid_hls_p2p_2 (still scheduled future slot), reservation, profile & likes remain untouched!
      await instance.runCleanupSweep({
        nowMs: vid1EndEpochMs + 35_000,
        graceMs: 2_000,
        scanStorageOrphans: false,
      });

      const roomClosedMsg = await wsA.nextMessage((m) => m.type === 'room_closed');
      assert.equal(roomClosedMsg.videoId, 'vid_hls_p2p_1');
      await wsA.waitClosed();
      wsOtherRoom.close();

      // Confirm likes & profiles & active slot2 reservation remain intact
      const likesCheck = await apiJson<{ totalLikes: number }>(
        baseUrl,
        '/api/videos/vid_hls_p2p_1/likes',
      );
      assert.equal(likesCheck.status, 200);
      assert.equal(likesCheck.data.totalLikes, 1);
      assert.ok(instance.db.getAuthByUid('uid_u1'));
      assert.ok(instance.db.getReservationById(resv2.data.reservation.reservationId));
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
