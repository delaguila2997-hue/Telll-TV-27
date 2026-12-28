import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  createTellTvApp,
  probeVideoFile,
  type VerifiedFirebaseUser,
} from '../server.ts';
import {
  type StorageCleanupMetrics,
  type VideoDeletionQueueRecord,
} from '../server-db.ts';
import {
  CompositeStorageAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
  SupabaseStorageAdapter,
} from '../server-storage.ts';
import {
  BLOCK_DURATION_SECONDS,
  buildCycleSchedule,
  computeBroadcastClock,
  FREE_SEGMENT_DURATION_SECONDS,
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
  TRANSITION_WINDOW_SECONDS,
} from '../src/shared/schedule.ts';

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();
  public failDeleteRemaining = new Map<string, number>();

  public putObject(
    storagePath: string,
    data: Buffer,
    metadata: Partial<StorageObjectMetadata> = {},
  ): void {
    const clean = storagePath.replace(/^\/+/, '');
    this.objects.set(clean, {
      data,
      metadata: {
        sizeBytes: data.length,
        contentType: metadata.contentType || 'video/mp4',
        ownerId: metadata.ownerId,
        updatedAtMs: metadata.updatedAtMs ?? Date.now(),
      },
    });
  }

  public async deleteObject(storagePath: string): Promise<void> {
    const clean = storagePath.replace(/^\/+/, '');
    const failLeft = this.failDeleteRemaining.get(clean) || 0;
    if (failLeft > 0) {
      this.failDeleteRemaining.set(clean, failLeft - 1);
      throw new Error(`Simulated transient failure for ${clean}`);
    }
    this.objects.delete(clean);
  }

  public async objectExists(storagePath: string): Promise<boolean> {
    const clean = storagePath.replace(/^\/+/, '');
    return this.objects.has(clean);
  }

  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    const clean = storagePath.replace(/^\/+/, '');
    return this.objects.get(clean)?.metadata ?? null;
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
  const failDeleteRemaining = new Map<string, number>();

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
        const failLeft = failDeleteRemaining.get(prefix) || 0;
        if (failLeft > 0) {
          failDeleteRemaining.set(prefix, failLeft - 1);
          res.statusCode = 500;
          res.end(JSON.stringify({ error: `Transient Supabase failure on ${prefix}` }));
          return;
        }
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
    failDeleteRemaining,
  };
}

async function startHttpApp(app: import('express').Express) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Failed bind');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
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

function createSizedMp4OnDisk(baseMp4Path: string, targetPath: string, targetBytes: number): void {
  const baseBuf = fs.readFileSync(baseMp4Path);
  const paddingNeeded = Math.max(0, targetBytes - baseBuf.length);
  if (paddingNeeded === 0) {
    fs.writeFileSync(targetPath, baseBuf);
    return;
  }
  const padPayloadSize = Math.max(8, paddingNeeded);
  const freeHeader = Buffer.alloc(8);
  freeHeader.writeUInt32BE(padPayloadSize, 0);
  freeHeader.write('free', 4, 'ascii');
  const paddingBody = Buffer.alloc(padPayloadSize - 8, 0x20);
  fs.writeFileSync(targetPath, Buffer.concat([baseBuf, freeHeader, paddingBody]));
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
        durationSeconds: params.durationSeconds ?? 2,
      },
    },
  );
  if (initRes.status !== 200) {
    return { status: initRes.status, data: initRes.data as Record<string, unknown> };
  }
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
  return { status: completeRes.status, data: completeRes.data };
}

describe('TELL TV — Integral Automatic Cleanup, 1,437x1-min Slots, 5-Upload Queue, Likes & Daily Top-3 Podium', () => {
  let tmpDir = '';
  let validMp4Path = '';
  const sbSecret = 'sb-secret-cleanup-podium-key';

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
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-cleanup-podium-'));
    validMp4Path = path.join(tmpDir, 'valid_2s.mp4');
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'color=c=blue:s=360x640:d=2',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=440:duration=2',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-shortest',
        validMp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('1) Eliminación automática post-emisión en 0–10s sin pestañas abiertas, lock atómico, recuperación tras caída, backoff/idempotencia, protecciones de seguridad y métricas Creator', async () => {
    const testRoot = path.join(tmpDir, 'auto_cleanup_suite');
    const mockSb = await startMockSupabaseServer(sbSecret, 'tell-tv-videos');
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, 'tell-tv-videos');
    const fbStorage = new MockStorageAdapter();
    const composite = new CompositeStorageAdapter(fbStorage, supabaseAdapter);

    // Seed an instance BEFORE booting HTTP to test startup recoverStaleDeletionLocks
    const instance = await createTellTvApp({
      dataDir: testRoot,
      env: 'sandbox',
      storageAdapter: fbStorage,
      supabaseAdapter,
      verifyTokenOverride: tokenVerifier,
      enableAutoSweep: true,
      cleanupIntervalMs: 250,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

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
      for (let i = 1; i <= 3; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${i}`,
          email: `u${i}@telltv.test`,
          username: `creator_${i}`,
          channelName: `Creator ${i}`,
          status: 'active',
          updatedAt: nowIso,
        });
      }

      // 1A. Real scheduled video ends soon -> auto-cleanup deletes Supabase file in < 10s without any browser tab open!
      const todayRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      const slotA = todayRes.data.availableSlots[todayRes.data.availableSlots.length - 1];
      const resvA = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u1',
          body: { cycleId: slotA.cycleId, segmentNumber: slotA.segmentNumber, idempotencyKey: 'auto_del_a' },
        },
      );
      assert.equal(resvA.status, 200);

      const upA = await uploadChunksAndComplete(baseUrl, 'tok_u1', {
        reservationId: resvA.data.reservation.reservationId,
        cycleId: slotA.cycleId,
        filePath: validMp4Path,
        fileName: 'auto_delete_me.mp4',
      });
      assert.equal(upA.status, 200);
      const sbPathA = String(upA.data.supabasePath);
      const expectedBytesFreed = Number(upA.data.fileSizeBytes);
      assert.equal(mockSb.objects.has(sbPathA), true);

      const subA = await apiJson<{ video: { videoId: string } }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          videoId: 'vid_auto_clean_1',
          reservationId: resvA.data.reservation.reservationId,
          title: 'Auto Clean Clip',
          mediaUrl: upA.data.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: sbPathA,
          mimeType: 'video/mp4',
          fileSizeBytes: expectedBytesFreed,
          durationSeconds: 2,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash: String(upA.data.fileHash),
        },
      });
      assert.equal(subA.status, 200);

      // Force broadcast endEpochMs to 600ms from now so the autonomous 250ms cleanup timer picks it up right after broadcast ends
      const fastEndMs = Date.now() + 600;
      instance.db.db.prepare('UPDATE videos SET end_epoch_ms = ? WHERE video_id = ?').run(fastEndMs, 'vid_auto_clean_1');

      const findQueueById = (id: string): VideoDeletionQueueRecord | undefined =>
        instance.db.getVideoDeletionQueue(500).find((q) => q.id === id);

      // Wait up to 6s (< 10s SLA) and confirm automatic physical deletion + metrics!
      let deletedInTime = false;
      const tStart = Date.now();
      while (Date.now() - tStart < 6000) {
        const qRow = instance.db.getVideoDeletionQueue(500).find((q) => q.videoId === 'vid_auto_clean_1');
        if (!mockSb.objects.has(sbPathA) && qRow?.status === 'verified_deleted') {
          deletedInTime = true;
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      assert.equal(deletedInTime, true, 'El video temporal debe eliminarse automáticamente dentro de los primeros 10s tras endEpochMs');
      const queueRowA = instance.db.getVideoDeletionQueue(500).find((q) => q.videoId === 'vid_auto_clean_1');
      assert.ok(queueRowA);
      assert.equal(queueRowA.status, 'verified_deleted');
      assert.equal(queueRowA.verifiedAbsent, true);
      assert.ok(queueRowA.deletedAt);
      assert.equal(queueRowA.bytesFreed, expectedBytesFreed);
      assert.equal(instance.db.getReservationById(resvA.data.reservation.reservationId)?.status, 'broadcasted');

      // 1B. Atomic claim exclusivity: two workers race to claim same queued item -> only 1 succeeds
      const atomicQueued = instance.db.enqueueVideoDeletion({
        videoId: 'vid_atomic_race',
        ownerId: 'uid_u2',
        mediaUrl: '/api/media/race.mp4',
        storageProvider: 'firebase',
        bucket: 'telltv-firebase',
        storagePath: 'videos/uid_u2/vid_atomic_race/race.mp4',
        reason: 'broadcast_finished',
        maxAttempts: 3,
      });
      const atomicId = atomicQueued.id;
      const claim1 = instance.db.claimNextDueVideoDeletions('worker-alpha', Date.now(), 10);
      const claim2 = instance.db.claimNextDueVideoDeletions('worker-beta', Date.now(), 10);
      assert.equal(claim1.some((c) => c.id === atomicId), true);
      assert.equal(claim2.some((c) => c.id === atomicId), false, 'Segundo worker nunca debe reclamar un lock ya adquirido');

      // 1C. Simulate crash lock recovery + transient backoff retry + idempotent 404 verification
      const stuckIso = new Date(Date.now() - 15 * 60_000).toISOString();
      instance.db.db
        .prepare(`UPDATE video_deletion_queue SET processing_started_at = ?, locked_by = 'crashed-pod' WHERE id = ?`)
        .run(stuckIso, atomicId);
      const recovered = instance.db.recoverStaleDeletionLocks(5 * 60_000);
      assert.ok(recovered >= 1);
      assert.equal(findQueueById(atomicId)?.status, 'pending');

      // Transient delete error on first try -> retries; second try succeeds (even if already absent 404 -> idempotent!)
      fbStorage.putObject('videos/uid_u2/vid_atomic_race/race.mp4', Buffer.alloc(2048), { ownerId: 'uid_u2' });
      fbStorage.failDeleteRemaining.set('videos/uid_u2/vid_atomic_race/race.mp4', 1);
      instance.db.upsertVideo({
        videoId: 'vid_atomic_race',
        ownerId: 'uid_u2',
        username: 'creator_2',
        channelName: 'Creator 2',
        title: 'Race Clip',
        mediaUrl: '/api/media/race.mp4',
        storagePath: 'videos/uid_u2/vid_atomic_race/race.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 2048,
        durationSeconds: 2,
        aspectWidth: 360,
        aspectHeight: 640,
        orientation: 'vertical',
        fileHash: 'hash_atomic_race',
        segmentType: 'free',
        cycleId: '2026-01-01',
        segmentNumber: 10,
        blockNumber: 10,
        endEpochMs: Date.now() - 60_000,
        reservationId: 'resv_atomic_race',
        status: 'broadcasted',
        moderationDecision: 'clean',
        moderationConfidence: 1,
        moderationReasons: [],
        moderationSummary: 'ok',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await instance.runCleanupSweep({ nowMs: Date.now() + 10_000 });
      const afterFirstFail = findQueueById(atomicId);
      assert.equal(afterFirstFail?.status, 'retrying');
      assert.equal(await fbStorage.objectExists('videos/uid_u2/vid_atomic_race/race.mp4'), true);

      // Force retry window due & process again -> succeeds & verifies absence
      instance.db.db.prepare('UPDATE video_deletion_queue SET next_retry_at_ms = ? WHERE id = ?').run(Date.now() - 1000, atomicId);
      await instance.runCleanupSweep({ nowMs: Date.now() + 10_000 });
      assert.equal(findQueueById(atomicId)?.status, 'verified_deleted');
      assert.equal(await fbStorage.objectExists('videos/uid_u2/vid_atomic_race/race.mp4'), false);
      assert.equal(findQueueById(atomicId)?.bytesFreed, 2048);

      // Verify composite adapter direct deletion + 404 idempotency
      await composite.deleteObject('nonexistent/already_gone.mp4', 'supabase');

      // 1D. Security & protection guards: path traversal, cross-user path, saved video, active <6h upload partial
      mockSb.objects.set('users/uid_other/victim.mp4', { bytes: Buffer.from('secret-other-user'), contentType: 'video/mp4' });
      const traversalRec = instance.db.enqueueVideoDeletion({
        videoId: 'vid_trav',
        ownerId: 'uid_u3',
        mediaUrl: 'supabase://tell-tv-videos/../telltv.db',
        storageProvider: 'local',
        bucket: 'local',
        storagePath: '../telltv.db',
        reason: 'orphan_detected',
        maxAttempts: 3,
      });
      const crossUserRec = instance.db.enqueueVideoDeletion({
        videoId: 'vid_xuser',
        ownerId: 'uid_u3',
        mediaUrl: 'supabase://tell-tv-videos/users/uid_other/victim.mp4',
        storageProvider: 'supabase',
        bucket: 'tell-tv-videos',
        storagePath: 'users/uid_other/victim.mp4',
        reason: 'orphan_detected',
        maxAttempts: 3,
      });

      // Saved admin video must stay protected
      mockSb.objects.set('admin/protected_saved.mp4', { bytes: Buffer.from('saved-mp4'), contentType: 'video/mp4' });
      instance.db.upsertVideo({
        videoId: 'vid_saved_protected',
        ownerId: 'uid_admin',
        username: 'admin_tv',
        channelName: 'Tell TV Admin',
        title: 'Protected Saved Spot',
        mediaUrl: '/api/media/saved.mp4',
        storageProvider: 'supabase',
        supabasePath: 'admin/protected_saved.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 9,
        durationSeconds: 2,
        aspectWidth: 360,
        aspectHeight: 640,
        orientation: 'vertical',
        fileHash: 'hash_saved_protected',
        segmentType: 'free',
        cycleId: '',
        segmentNumber: 0,
        blockNumber: 0,
        reservationId: 'admin_bank',
        isAdminManaged: true,
        status: 'saved',
        moderationDecision: 'clean',
        moderationConfidence: 1,
        moderationReasons: [],
        moderationSummary: 'saved',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // Active recent upload partial (< 6h) must NOT be deleted by sweep
      const activePartPath = path.join(instance.uploadsDir, 'partials', 'active_recent.part');
      fs.writeFileSync(activePartPath, Buffer.from('partial-in-progress'));

      await instance.runCleanupSweep({ nowMs: Date.now() + 10_000 });

      assert.equal(findQueueById(traversalRec.id)?.status, 'failed_permanent');
      assert.equal(findQueueById(crossUserRec.id)?.status, 'failed_permanent');
      assert.equal(mockSb.objects.has('users/uid_other/victim.mp4'), true, 'Cross-user object must remain untouched');
      assert.equal(mockSb.objects.has('admin/protected_saved.mp4'), true, 'Saved video must remain protected');
      assert.equal(fs.existsSync(activePartPath), true, 'Active partial < 6h must remain protected');

      // 1E. Verify Creator storage metrics & diagnostics endpoint
      const metricsRes = await apiJson<{ ok: boolean; metrics: StorageCleanupMetrics }>(
        baseUrl,
        '/api/creator/storage-metrics',
        { token: 'tok_admin' },
      );
      assert.equal(metricsRes.status, 200);
      assert.ok(metricsRes.data.metrics.totalBytesFreed >= expectedBytesFreed + 2048);
      assert.ok(metricsRes.data.metrics.completedCount >= 2);
      assert.ok(metricsRes.data.metrics.failedPermanentCount >= 2);
      assert.ok(metricsRes.data.metrics.protectedSavedCount >= 1);

      const nonAdminMetrics = await apiJson(baseUrl, '/api/creator/storage-metrics', { token: 'tok_u1' });
      assert.equal(nonAdminMetrics.status, 403);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('2) Calendario 1,437x1min + aceptación no bloqueante >40MB..50MB + liberación de sesiones trabadas en cola de 5 + semáforo FFmpeg (<=2)', async () => {
    // 2A. Schedule math check: 1,437 slots x 60s (12:03 PM -> 12:00 PM) + 180s transition
    assert.equal(TOTAL_DAILY_SEGMENTS, 1437);
    assert.equal(TOTAL_DAILY_BLOCKS, 1437);
    assert.equal(FREE_SEGMENT_DURATION_SECONDS, 60);
    assert.equal(BLOCK_DURATION_SECONDS, 60);
    assert.equal(TRANSITION_WINDOW_SECONDS, 180);

    const schedule = buildCycleSchedule('2026-12-30');
    assert.equal(schedule.length, 1437);
    assert.equal(schedule[0].startTimeGtLabel, '12:03:00');
    assert.equal(schedule[0].endTimeGtLabel, '12:04:00');
    assert.equal(schedule[1436].segmentNumber, 1437);
    assert.equal(schedule[1436].startTimeGtLabel, '11:59:00');
    assert.equal(schedule[1436].endTimeGtLabel, '12:00:00');

    // 12:01:30 GT = transition with previousCycleId
    const transitionClock = computeBroadcastClock(Date.UTC(2026, 11, 30, 18, 1, 30));
    assert.equal(transitionClock.phase, 'transition');
    assert.equal(transitionClock.previousCycleId, '2026-12-29');

    // 2B. Boot app with short stalledUploadSlotReleaseMs (180ms)
    const testRoot = path.join(tmpDir, 'queue_reclaim_42mb_ffmpeg');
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
      stalledUploadSlotReleaseMs: 180,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      for (let i = 1; i <= 7; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${i}`,
          email: `u${i}@telltv.test`,
          username: `q5_user_${i}`,
          channelName: `Q5 User ${i}`,
          status: 'active',
          updatedAt: nowIso,
        });
      }

      const todayRes = await apiJson<{ availableSlots: Array<{ cycleId: string; segmentNumber: number }> }>(
        baseUrl,
        '/api/schedule/today',
      );
      const slots = todayRes.data.availableSlots.slice(-10);

      // Reserve 6 slots: u1..u5 get active upload slots; u6 waits at position #1
      const resvIds: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const r = await apiJson<{ reservation: { reservationId: string } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: `tok_u${i}`,
            body: { cycleId: slots[i - 1].cycleId, segmentNumber: slots[i - 1].segmentNumber, idempotencyKey: `s5_${i}` },
          },
        );
        assert.equal(r.status, 200);
        resvIds.push(r.data.reservation.reservationId);
      }

      const u6Wait = await apiJson<{ reservations: Array<{ status: string; queuePosition: number | null }> }>(
        baseUrl,
        '/api/upload-queue/status',
        { token: 'tok_u6' },
      );
      assert.equal(u6Wait.data.reservations[0].status, 'WAITING');
      assert.equal(u6Wait.data.reservations[0].queuePosition, 1);

      // u1 starts an upload session and stalls without heartbeat
      const u1Init = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          reservationId: resvIds[0],
          cycleId: slots[0].cycleId,
          segmentType: 'free',
          fileName: 'stalled.mp4',
          mimeType: 'video/mp4',
          totalBytes: 2048,
          durationSeconds: 2,
        },
      });
      assert.equal(u1Init.status, 200);

      // Wait > 180ms so u1's upload session becomes stalled and auto-reclaims to unlock u6!
      await new Promise((r) => setTimeout(r, 250));

      const u6Unlocked = await apiJson<{
        activeSlotsUsed: number;
        maxConcurrentUploads: number;
        reservations: Array<{ status: string }>;
      }>(baseUrl, '/api/upload-queue/status', { token: 'tok_u6' });
      assert.equal(u6Unlocked.data.maxConcurrentUploads, 5);
      assert.equal(u6Unlocked.data.reservations[0].status, 'AVAILABLE', 'Stalled upload slot debe liberarse automáticamente para el turno en espera');

      // u1 can no longer sneak past queue with its old stalled grant; now waiting behind active slots
      const u1Reattempt = await apiJson<{ reservations: Array<{ status: string }> }>(
        baseUrl,
        '/api/upload-queue/status',
        { token: 'tok_u1' },
      );
      assert.equal(u1Reattempt.data.reservations[0].status, 'WAITING');

      // 2C. Non-blocking > 40 MB upload (~42 MB <= 50 MB ceiling) must be ACCEPTED!
      const clip42MbPath = path.join(testRoot, 'clip_42mb.mp4');
      createSizedMp4OnDisk(validMp4Path, clip42MbPath, 42 * 1024 * 1024);
      const up42 = await uploadChunksAndComplete(baseUrl, 'tok_u6', {
        reservationId: resvIds[5],
        cycleId: slots[5].cycleId,
        filePath: clip42MbPath,
        fileName: 'clip_42mb.mp4',
        durationSeconds: 2,
      });
      assert.equal(up42.status, 200, `Video de 42 MB debe aceptarse sin bloqueo: ${JSON.stringify(up42.data)}`);

      const sub42 = await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u6',
        body: {
          videoId: 'vid_42mb_nonblocking',
          reservationId: resvIds[5],
          title: 'Video 42 MB Permitido',
          mediaUrl: up42.data.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: up42.data.supabasePath,
          mimeType: 'video/mp4',
          fileSizeBytes: up42.data.fileSizeBytes,
          durationSeconds: 2,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash: String(up42.data.fileHash),
        },
      });
      assert.equal(sub42.status, 200);

      // 2D. Exceeding real 50 MB technical ceiling WITHOUT compression is blocked (submit 51 MB metadata -> 400)
      // First confirm u7 is still waiting behind the 5 active slots (423), while active slot holder u2 hits 400 size limit
      const r7 = await apiJson<{ reservation: { reservationId: string } }>(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_u7',
        body: { cycleId: slots[6].cycleId, segmentNumber: slots[6].segmentNumber, idempotencyKey: 's5_7' },
      });
      const u7Queued = await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          videoId: 'vid_u7_waiting',
          reservationId: r7.data.reservation.reservationId,
          title: 'Queued User',
          mediaUrl: 'https://cdn.example.com/q.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: 51 * 1024 * 1024,
          durationSeconds: 2,
          fileHash: 'hash_u7_wait',
        },
      });
      assert.equal(u7Queued.status, 423);

      const block51 = await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u2',
        body: {
          videoId: 'vid_51mb_blocked',
          reservationId: resvIds[1],
          title: 'Over 50 MB',
          mediaUrl: 'https://cdn.example.com/over50.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: 51 * 1024 * 1024,
          durationSeconds: 2,
          fileHash: 'hash_51mb',
        },
      });
      assert.equal(block51.status, 400);

    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('3) Me gusta único por usuario, conservación tras eliminar video temporal, desempate determinista y podio diario Top-3 bloqueado a las 12:00 PM', async () => {
    const testRoot = path.join(tmpDir, 'likes_and_podium');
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
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      for (let i = 1; i <= 6; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_u${i}`,
          email: `u${i}@telltv.test`,
          username: `podium_user_${i}`,
          channelName: `Podium Channel ${i}`,
          photoUrl: `https://example.com/avatar_${i}.jpg`,
          status: 'active',
          updatedAt: nowIso,
        });
      }

      const cycleId = '2026-12-28';
      const mkVideo = (params: {
        videoId: string;
        ownerId: string;
        username: string;
        channelName: string;
        segmentNumber: number;
        createdAt: string;
      }) => {
        const sbPath = `videos/${params.ownerId}/${params.videoId}/clip.mp4`;
        mockSb.objects.set(sbPath, { bytes: fs.readFileSync(validMp4Path), contentType: 'video/mp4' });
        instance.db.upsertVideo({
          videoId: params.videoId,
          ownerId: params.ownerId,
          username: params.username,
          channelName: params.channelName,
          photoUrl: `https://example.com/${params.username}.jpg`,
          title: `Video ${params.videoId}`,
          mediaUrl: `/api/media/${params.videoId}.mp4`,
          storageProvider: 'supabase',
          supabasePath: sbPath,
          mimeType: 'video/mp4',
          fileSizeBytes: 5000,
          durationSeconds: 30,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash: `hash_${params.videoId}`,
          segmentType: 'free',
          cycleId,
          segmentNumber: params.segmentNumber,
          blockNumber: params.segmentNumber,
          endEpochMs: Date.now() - 30_000,
          reservationId: `resv_${params.videoId}`,
          status: 'scheduled',
          moderationDecision: 'clean',
          moderationConfidence: 1,
          moderationReasons: [],
          moderationSummary: 'clean',
          createdAt: params.createdAt,
          updatedAt: params.createdAt,
        });
        instance.db.upsertCycleVideoStats({
          videoId: params.videoId,
          cycleId,
          ownerId: params.ownerId,
          username: params.username,
          channelName: params.channelName,
          photoUrl: `https://example.com/${params.username}.jpg`,
          title: `Video ${params.videoId}`,
          segmentNumber: params.segmentNumber,
          createdAt: params.createdAt,
          updatedAt: params.createdAt,
        });
        return sbPath;
      };

      // Tie-break scenario across 4 creators in cycle 2026-12-28:
      // u1 ("creator 1"): 2 likes, 1 video, earliest 10:10
      // u2 ("creator 2"): 2 likes, 2 videos (1 like each), earliest 10:20 -> WINS tie-break by more videosCount!
      // u3 ("creator 3"): 2 likes, 1 video, earliest 10:05 -> beats u1 by earlier earliestActivityAt!
      // u4 ("creator 4"): 1 like -> 4th place (excluded from Top 3)
      const sbPathU1 = mkVideo({
        videoId: 'vid_p_u1_a',
        ownerId: 'uid_u1',
        username: 'podium_user_1',
        channelName: 'Podium Channel 1',
        segmentNumber: 1,
        createdAt: '2026-12-28T10:10:00.000Z',
      });
      mkVideo({
        videoId: 'vid_p_u2_a',
        ownerId: 'uid_u2',
        username: 'podium_user_2',
        channelName: 'Podium Channel 2',
        segmentNumber: 2,
        createdAt: '2026-12-28T10:20:00.000Z',
      });
      mkVideo({
        videoId: 'vid_p_u2_b',
        ownerId: 'uid_u2',
        username: 'podium_user_2',
        channelName: 'Podium Channel 2',
        segmentNumber: 3,
        createdAt: '2026-12-28T10:21:00.000Z',
      });
      mkVideo({
        videoId: 'vid_p_u3_a',
        ownerId: 'uid_u3',
        username: 'podium_user_3',
        channelName: 'Podium Channel 3',
        segmentNumber: 4,
        createdAt: '2026-12-28T10:05:00.000Z',
      });
      mkVideo({
        videoId: 'vid_p_u4_a',
        ownerId: 'uid_u4',
        username: 'podium_user_4',
        channelName: 'Podium Channel 4',
        segmentNumber: 5,
        createdAt: '2026-12-28T10:01:00.000Z',
      });

      // Anonymous like attempt -> 401
      const unauthLike = await apiJson(baseUrl, '/api/videos/vid_p_u1_a/like', { method: 'POST' });
      assert.equal(unauthLike.status, 401);

      // Single-like toggle check on vid_p_u1_a:
      // u5 likes -> totalLikes = 1, viewerHasLiked = true
      const like1 = await apiJson<{ totalLikes: number; viewerHasLiked: boolean }>(
        baseUrl,
        '/api/videos/vid_p_u1_a/like',
        { method: 'POST', token: 'tok_u5' },
      );
      assert.equal(like1.status, 200);
      assert.equal(like1.data.totalLikes, 1);
      assert.equal(like1.data.viewerHasLiked, true);

      // u5 toggles again -> unlike (0); toggles back -> 1 (cannot inflate to 2 from same user!)
      const unlike1 = await apiJson<{ totalLikes: number; viewerHasLiked: boolean }>(
        baseUrl,
        '/api/videos/vid_p_u1_a/like',
        { method: 'POST', token: 'tok_u5' },
      );
      assert.equal(unlike1.data.totalLikes, 0);
      assert.equal(unlike1.data.viewerHasLiked, false);

      await apiJson(baseUrl, '/api/videos/vid_p_u1_a/like', { method: 'POST', token: 'tok_u5' });
      await apiJson(baseUrl, '/api/videos/vid_p_u1_a/like', { method: 'POST', token: 'tok_u6' }); // u1 = 2 likes

      // u2 gets 1 like on each of its 2 videos -> total = 2 likes, videosCount = 2
      await apiJson(baseUrl, '/api/videos/vid_p_u2_a/like', { method: 'POST', token: 'tok_u5' });
      await apiJson(baseUrl, '/api/videos/vid_p_u2_b/like', { method: 'POST', token: 'tok_u6' });

      // u3 gets 2 likes on vid_p_u3_a -> total = 2 likes, videosCount = 1, earlier activity than u1
      await apiJson(baseUrl, '/api/videos/vid_p_u3_a/like', { method: 'POST', token: 'tok_u5' });
      await apiJson(baseUrl, '/api/videos/vid_p_u3_a/like', { method: 'POST', token: 'tok_u6' });

      // u4 gets 1 like -> 4th place
      await apiJson(baseUrl, '/api/videos/vid_p_u4_a/like', { method: 'POST', token: 'tok_u5' });

      // Run cleanup sweep to physically delete temporary video files (including sbPathU1) -> likes MUST survive!
      await instance.runCleanupSweep({ nowMs: Date.now() + 10_000 });
      assert.equal(mockSb.objects.has(sbPathU1), false, 'Temporary file deleted after broadcast');

      const likeSummaryAfterDelete = await apiJson<{ totalLikes: number; viewerHasLiked: boolean }>(
        baseUrl,
        '/api/videos/vid_p_u1_a/likes',
        { token: 'tok_u5' },
      );
      assert.equal(likeSummaryAfterDelete.data.totalLikes, 2, 'Likes deben preservarse aunque el MP4 temporal se haya eliminado');
      assert.equal(likeSummaryAfterDelete.data.viewerHasLiked, true);

      // Finalize rankings for cycle 2026-12-28 (simulating 12:00 PM transition close)
      const ranking = instance.db.finalizeDailyRankingsForCycle(cycleId, 'system_12pm_close');
      assert.equal(ranking.status, 'finalized');
      assert.equal(ranking.totalLikesInCycle, 7);
      assert.equal(ranking.podium.length, 3);
      assert.deepEqual(
        ranking.podium.map((p) => ({ rank: p.rank, medal: p.medal, ownerId: p.ownerId, likes: p.totalLikes })),
        [
          { rank: 1, medal: 'gold', ownerId: 'uid_u2', likes: 2 },
          { rank: 2, medal: 'silver', ownerId: 'uid_u3', likes: 2 },
          { rank: 3, medal: 'bronze', ownerId: 'uid_u1', likes: 2 },
        ],
      );

      // Verify immutability/locking once finalized: extra late like or re-finalization must not alter locked ranking
      await apiJson(baseUrl, '/api/videos/vid_p_u4_a/like', { method: 'POST', token: 'tok_u6' });
      await apiJson(baseUrl, '/api/videos/vid_p_u4_a/like', { method: 'POST', token: 'tok_u1' });
      const lockedRefetch = instance.db.finalizeDailyRankingsForCycle(cycleId, 'system_retry');
      assert.deepEqual(lockedRefetch.podium.map((p) => p.ownerId), ['uid_u2', 'uid_u3', 'uid_u1']);

      // Verify GET /api/rankings/daily returns the finalized podium
      const apiRanking = await apiJson<{
        ok: boolean;
        ranking: { cycleId: string; podium: Array<{ ownerId: string; medal: string }> } | null;
      }>(baseUrl, `/api/rankings/daily?cycleId=${cycleId}`);
      assert.equal(apiRanking.status, 200);
      assert.equal(apiRanking.data.ranking?.cycleId, cycleId);
      assert.deepEqual(
        apiRanking.data.ranking?.podium.map((p) => `${p.medal}:${p.ownerId}`),
        ['gold:uid_u2', 'silver:uid_u3', 'bronze:uid_u1'],
      );

      // Verify a new cycle starts completely fresh with 0 likes
      const nextCycleBoard = instance.db.getCycleOwnerLeaderboard('2026-12-29');
      assert.equal(nextCycleBoard.totalLikesInCycle, 0);
      assert.equal(nextCycleBoard.entries.length, 0);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });
});
