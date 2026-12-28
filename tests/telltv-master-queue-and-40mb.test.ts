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

async function startMockSupabase(expectedSecret: string, bucketName = 'tell-tv-videos') {
  const objects = new Map<string, { bytes: Buffer; contentType: string }>();
  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = urlObj.pathname;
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
      objects.set(objPath, { bytes: bodyBuf, contentType: String(req.headers['content-type'] || 'video/mp4') });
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
      res.end(JSON.stringify({
        name: objPath,
        size: found.bytes.length,
        metadata: { size: found.bytes.length, mimetype: found.contentType },
        updated_at: new Date().toISOString(),
      }));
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
    res.end(JSON.stringify({ error: 'Not found' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, objects };
}

async function startHttpApp(app: import('express').Express) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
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

describe('Tell TV — Cola secuencial de 6 turnos, límite 40 MiB y sin recompresión automática del servidor', () => {
  let tmpDir = '';
  let mp4Path = '';
  const sbSecret = 'sb_secret_master_test_99';
  const users = new Map<string, VerifiedFirebaseUser>();
  for (let i = 1; i <= 10; i += 1) {
    users.set(`tok_u${i}`, {
      uid: `uid_u${i}`,
      email: `u${i}@telltv.test`,
      displayName: `User ${i}`,
      emailVerified: true,
    });
  }
  users.set('tok_admin', {
    uid: 'uid_admin',
    email: 'delaguila2997@gmail.com',
    displayName: 'Tell TV Admin',
    emailVerified: true,
  });
  const verifier = async (tok: string) => {
    const u = users.get(tok);
    if (!u) throw new Error('Invalid token');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-master-'));
    mp4Path = path.join(tmpDir, 'valid_small.mp4');
    const ffmpeg = detectFfmpegAvailability();
    assert.ok(ffmpeg.available && ffmpeg.binaryPath);
    execFileSync(
      ffmpeg.binaryPath,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=360x640:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-b:v', '500k', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', mp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('No contiene referencias activas de compresión local en src/lib/media', () => {
    assert.equal(fs.existsSync(path.resolve('src/lib/media/localVideoOptimizer.ts')), false);
  });

  it('Ventana de 6 turnos anclada en el primer turno real, excepción admin, subida directa <=40MiB y rechazo >40MiB / 0B', async () => {
    const appDir = path.join(tmpDir, 'srv_master');
    const mockSb = await startMockSupabase(sbSecret);
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, 'tell-tv-videos');
    const storageAdapter = new MockStorageAdapter();

    let instance = await createTellTvApp({
      dataDir: appDir,
      env: 'sandbox',
      storageAdapter,
      supabaseAdapter,
      verifyTokenOverride: verifier,
      enableAutoSweep: false,
      mountFrontend: false,
      disableHlsPrewarm: true,
    });
    let { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      for (let i = 1; i <= 10; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${i}`,
          email: `u${i}@telltv.test`,
          username: `master_u${i}`,
          channelName: `Master U${i}`,
          status: 'active',
          updatedAt: nowIso,
        });
      }
      instance.db.upsertAuthIndex({
        uid: 'uid_admin',
        email: 'delaguila2997@gmail.com',
        username: 'telltv_admin',
        channelName: 'Tell TV Admin',
        status: 'active',
        updatedAt: nowIso,
      });

      // Verify limits expose serverTranscodeEnabled=false and 40 MiB ceiling
      const limits = await apiJson<{
        serverTranscodeEnabled: boolean;
        maxRawUploadBytes: number;
        maxClientOptimizedBytes: number;
      }>(baseUrl, '/api/media/upload/limits', { token: 'tok_u1' });
      assert.equal(limits.status, 200);
      assert.equal(limits.data.serverTranscodeEnabled, false);
      assert.equal(limits.data.maxClientOptimizedBytes, 40 * 1024 * 1024);
      assert.equal(limits.data.maxRawUploadBytes, 40 * 1024 * 1024);

      // /api/media/prepare/compress was removed completely (404 Not Found)
      const prepDisabled = await apiJson<Record<string, unknown>>(
        baseUrl,
        '/api/media/prepare/compress/prep_fake',
        { method: 'POST', token: 'tok_u1', body: {} },
      );
      assert.equal(prepDisabled.status, 404);

      // Reserve 8 slots (1..8) in an active cycle with a deterministic server clock
      const cycleId = '2026-12-20';
      const { getCycleStartEpochMs, buildSlotDefinition } = await import('../src/shared/schedule.ts');
      let simNowMs = getCycleStartEpochMs(cycleId) + 5_000;

      // Restart instance with deterministic nowProvider so clock advances strictly by official schedule
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
      instance = await createTellTvApp({
        dataDir: appDir,
        env: 'sandbox',
        storageAdapter,
        supabaseAdapter,
        verifyTokenOverride: verifier,
        enableAutoSweep: false,
        mountFrontend: false,
        disableHlsPrewarm: true,
        nowProvider: () => simNowMs,
      });
      ({ server, baseUrl } = await startHttpApp(instance.app));

      for (let i = 1; i <= 10; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${i}`,
          email: `u${i}@telltv.test`,
          username: `master_u${i}`,
          channelName: `Master U${i}`,
          status: 'active',
          updatedAt: new Date(simNowMs).toISOString(),
        });
      }
      instance.db.upsertAuthIndex({
        uid: 'uid_admin',
        email: 'delaguila2997@gmail.com',
        username: 'telltv_admin',
        channelName: 'Tell TV Admin',
        status: 'active',
        updatedAt: new Date(simNowMs).toISOString(),
      });

      const resvIds: string[] = [];
      for (let i = 0; i < 8; i += 1) {
        const segNum = 1 + i;
        const slot = buildSlotDefinition(cycleId, segNum);
        const resvId = `resv_m6_${segNum}`;
        const nowIso = new Date(simNowMs).toISOString();
        instance.db.insertReservation({
          reservationId: resvId,
          idempotencyKey: `m6_${segNum}`,
          cycleId,
          segmentNumber: segNum,
          blockNumber: slot.blockNumber,
          slotInBlock: slot.slotInBlock,
          segmentType: 'free',
          ownerId: `uid_u${i + 1}`,
          username: `master_u${i + 1}`,
          channelName: `Master U${i + 1}`,
          status: 'reserved_pending_video',
          isAdminReservation: false,
          env: 'sandbox',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        resvIds.push(resvId);
      }

      // Admin exemption does NOT consume one of the 6 consecutive public window slots
      const adminSlot = buildSlotDefinition(cycleId, 9);
      const adminNowIso = new Date(simNowMs).toISOString();
      instance.db.insertReservation({
        reservationId: 'resv_m6_admin',
        idempotencyKey: 'm6_admin',
        cycleId,
        segmentNumber: 9,
        blockNumber: adminSlot.blockNumber,
        slotInBlock: adminSlot.slotInBlock,
        segmentType: 'free',
        ownerId: 'uid_admin',
        username: 'telltv_admin',
        channelName: 'Tell TV Admin',
        status: 'reserved_pending_video',
        isAdminReservation: true,
        env: 'sandbox',
        createdAt: adminNowIso,
        updatedAt: adminNowIso,
      });

      // Verify exactly 6 consecutive slots active (1..6), slots 7 and 8 WAITING
      const qStatus = await apiJson<{ activeSlotsUsed: number; maxConcurrentUploads: number; windowStart: number; windowEnd: number }>(
        baseUrl,
        '/api/upload-queue/status',
        { token: 'tok_u1' },
      );
      assert.equal(qStatus.status, 200);
      assert.equal(qStatus.data.activeSlotsUsed, 6);
      assert.equal(qStatus.data.maxConcurrentUploads, 6);
      assert.equal(qStatus.data.windowStart, 1);
      assert.equal(qStatus.data.windowEnd, 6);

      // Backend rejects unauthorized upload attempt on slot #7 (resvIds[6]) with 423
      const mp4Buf = fs.readFileSync(mp4Path);
      const blocked7 = await apiJson<{ code: string }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_u7',
          body: {
            reservationId: resvIds[6],
            cycleId,
            fileName: 'blocked7.mp4',
            mimeType: 'video/mp4',
            totalBytes: mp4Buf.length,
            durationSeconds: 2,
          },
        },
      );
      assert.equal(blocked7.status, 423);
      assert.equal(blocked7.data.code, 'UPLOAD_QUEUE_WAITING');

      // Backend rejects 0-byte upload (400) and > 40 MiB upload (413)
      const zeroRes = await apiJson(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          reservationId: resvIds[0],
          cycleId,
          fileName: 'empty.mp4',
          mimeType: 'video/mp4',
          totalBytes: 0,
          durationSeconds: 2,
        },
      });
      assert.equal(zeroRes.status, 400);

      const over40Res = await apiJson<{ code: string; error: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          reservationId: resvIds[0],
          cycleId,
          fileName: 'huge.mp4',
          mimeType: 'video/mp4',
          totalBytes: 41 * 1024 * 1024,
          durationSeconds: 60,
        },
      });
      assert.equal(over40Res.status, 413);
      assert.equal(over40Res.data.code, 'VIDEO_EXCEEDS_40MB_LIMIT');
      assert.equal(over40Res.data.error, 'Por ahora, solo puedes subir videos de hasta 40 MB.');

      // Direct upload <= 40 MiB on slot #1 succeeds WITHOUT server FFmpeg transcoding
      const init1 = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          reservationId: resvIds[0],
          cycleId,
          fileName: 'direct_ok.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          fileFingerprint: `fp_${crypto.createHash('sha1').update(mp4Buf).digest('hex').slice(0, 12)}`,
          durationSeconds: 2,
        },
      });
      assert.equal(init1.status, 200);
      const put1 = await fetch(
        `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(init1.data.uploadId)}?offset=0`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer tok_u1', 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(mp4Buf),
        },
      );
      assert.equal(put1.status, 200);
      const complete1 = await apiJson<{
        ok: boolean;
        wasCompressed?: boolean;
        wasModified?: boolean;
        fileSizeBytes: number;
        fileHash: string;
        supabasePath?: string;
      }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(init1.data.uploadId)}`, {
        method: 'POST',
        token: 'tok_u1',
        body: {},
      });
      assert.equal(complete1.status, 200, JSON.stringify(complete1.data));
      assert.equal(complete1.data.wasCompressed, false);
      assert.equal(complete1.data.wasModified, false);
      assert.equal(complete1.data.fileSizeBytes, mp4Buf.length);
      const expectedSha = crypto.createHash('sha256').update(mp4Buf).digest('hex');
      assert.equal(complete1.data.fileHash, expectedSha);
      if (complete1.data.supabasePath) {
        const stored = mockSb.objects.get(complete1.data.supabasePath);
        assert.ok(stored);
        assert.equal(crypto.createHash('sha256').update(stored.bytes).digest('hex'), expectedSha);
      }

      // Slot #7 (resvIds[6]) MUST remain locked until turn #1 finishes by official server clock!
      const stillBlocked7 = await apiJson<{ code: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          reservationId: resvIds[6],
          cycleId,
          fileName: 'still_blocked7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(stillBlocked7.status, 423);
      assert.equal(stillBlocked7.data.code, 'UPLOAD_QUEUE_WAITING');

      // Advance official server clock past turn #1 -> window shifts to 2..7 unlocking slot #7!
      simNowMs = buildSlotDefinition(cycleId, 1).endEpochMs + 100;
      const init7After = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          reservationId: resvIds[6],
          cycleId,
          fileName: 'now_unlocked7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(init7After.status, 200, JSON.stringify(init7After.data));

      // Verify persistence across server restart
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));

      instance = await createTellTvApp({
        dataDir: appDir,
        env: 'sandbox',
        storageAdapter,
        supabaseAdapter,
        verifyTokenOverride: verifier,
        enableAutoSweep: false,
        mountFrontend: false,
        disableHlsPrewarm: true,
        nowProvider: () => simNowMs,
      });
      ({ server, baseUrl } = await startHttpApp(instance.app));

      const qAfterRestart = await apiJson<{ activeSlotsUsed: number; maxConcurrentUploads: number; windowStart: number; windowEnd: number }>(
        baseUrl,
        '/api/upload-queue/status',
        { token: 'tok_u7' },
      );
      assert.equal(qAfterRestart.status, 200);
      assert.equal(qAfterRestart.data.activeSlotsUsed, 6);
      assert.equal(qAfterRestart.data.maxConcurrentUploads, 6);
      assert.equal(qAfterRestart.data.windowStart, 2);
      assert.equal(qAfterRestart.data.windowEnd, 7);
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
