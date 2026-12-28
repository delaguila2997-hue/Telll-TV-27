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
import {
  addDaysToCycleId,
  buildSlotDefinition,
  getCycleStartEpochMs,
} from '../src/shared/schedule.ts';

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
    if (
      req.headers.authorization !== `Bearer ${expectedSecret}` ||
      String(req.headers.apikey || '') !== expectedSecret
    ) {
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
    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/upload/sign/${bucketName}/`)) {
      const objPath = decodeURIComponent(pathname.slice(`/storage/v1/object/upload/sign/${bucketName}/`.length));
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ url: `/object/upload/sign/${bucketName}/${objPath}?token=ok` }));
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
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(opts.headers || {}) };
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

describe('Tell TV — Ventana FIFO estricta de 6 plazas consecutivas (SQLite + API real)', () => {
  let tmpDir = '';
  let mp4Path = '';
  const sbSecret = 'sb_secret_fifo_strict_6';
  const users = new Map<string, VerifiedFirebaseUser>();
  for (let i = 1; i <= 25; i += 1) {
    users.set(`tok_u${i}`, {
      uid: `uid_u${i}`,
      email: `fifo_u${i}@telltv.test`,
      displayName: `FIFO User ${i}`,
      emailVerified: true,
    });
  }
  const verifier = async (tok: string) => {
    const u = users.get(tok);
    if (!u) throw new Error('Invalid token');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-fifo-6-'));
    mp4Path = path.join(tmpDir, 'clip.mp4');
    const ffmpeg = detectFfmpegAvailability();
    assert.ok(ffmpeg.available && ffmpeg.binaryPath);
    execFileSync(
      ffmpeg.binaryPath,
      [
        '-y',
        '-f', 'lavfi', '-i', 'testsrc=duration=2:size=360x640:rate=30',
        '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
        '-b:v', '400k', '-c:a', 'aac', '-shortest', '-movflags', '+faststart', mp4Path,
      ],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Enforces strict consecutive turns 1..6, blocks 7+ on all endpoints, advances only by server clock (1->7, 11->17, 201->207, 1431->1437), persists across restarts & resets on day rollover', async () => {
    const cycleA = '2026-12-20';
    const cycleStartA = getCycleStartEpochMs(cycleA);
    let simulatedNowMs = cycleStartA + 5_000; // During turn 1 (0 completed)

    const appDir = path.join(tmpDir, 'srv_fifo');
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
      nowProvider: () => simulatedNowMs,
    });
    let { server, baseUrl } = await startHttpApp(instance.app);

    const seedUsersAndReservation = (uid: string, idx: number, cycleId: string, segNum: number) => {
      const nowIso = new Date(simulatedNowMs).toISOString();
      instance.db.upsertAuthIndex({
        uid,
        email: `fifo_u${idx}@telltv.test`,
        username: `fifo_u${idx}`,
        channelName: `FIFO ${idx}`,
        status: 'active',
        updatedAt: nowIso,
      });
      const slot = buildSlotDefinition(cycleId, segNum);
      const resvId = `resv_${cycleId}_${segNum}_${uid}`;
      instance.db.insertReservation({
        reservationId: resvId,
        idempotencyKey: `idem_${resvId}`,
        cycleId,
        segmentNumber: segNum,
        blockNumber: slot.blockNumber,
        slotInBlock: slot.slotInBlock,
        segmentType: 'free',
        ownerId: uid,
        username: `fifo_u${idx}`,
        channelName: `FIFO ${idx}`,
        status: 'reserved_pending_video',
        isAdminReservation: false,
        env: 'sandbox',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      return resvId;
    };

    try {
      const mp4Buf = fs.readFileSync(mp4Path);

      // Seed reservations for turns 1..7, 17, 207, 1437 in cycle A
      const r1 = seedUsersAndReservation('uid_u1', 1, cycleA, 1);
      const r2 = seedUsersAndReservation('uid_u2', 2, cycleA, 2);
      const r3 = seedUsersAndReservation('uid_u3', 3, cycleA, 3);
      const r4 = seedUsersAndReservation('uid_u4', 4, cycleA, 4);
      const r5 = seedUsersAndReservation('uid_u5', 5, cycleA, 5);
      const r6 = seedUsersAndReservation('uid_u6', 6, cycleA, 6);
      const r7 = seedUsersAndReservation('uid_u7', 7, cycleA, 7);
      const r17 = seedUsersAndReservation('uid_u8', 8, cycleA, 17);
      const r207 = seedUsersAndReservation('uid_u9', 9, cycleA, 207);
      const r1437 = seedUsersAndReservation('uid_u10', 10, cycleA, 1437);

      // 1. Initial window MUST be [1..6] with 0 completed turns
      const q0 = await apiJson<{
        windowStart: number;
        windowEnd: number;
        lastCompletedTurn: number;
        activeSlotsUsed: number;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u1' });
      assert.equal(q0.status, 200);
      assert.equal(q0.data.lastCompletedTurn, 0);
      assert.equal(q0.data.windowStart, 1);
      assert.equal(q0.data.windowEnd, 6);
      assert.equal(q0.data.activeSlotsUsed, 6);

      // Confirm turns 1..6 all granted and turn 7 WAITING
      for (const [tok, resvId] of [
        ['tok_u1', r1],
        ['tok_u2', r2],
        ['tok_u3', r3],
        ['tok_u4', r4],
        ['tok_u5', r5],
        ['tok_u6', r6],
      ] as const) {
        const s = await apiJson<{ reservations: Array<{ reservationId: string; status: string }> }>(
          baseUrl,
          '/api/upload-queue/status?lang=es',
          { token: tok },
        );
        assert.equal(s.data.reservations.find((r) => r.reservationId === resvId)?.status, 'AVAILABLE');
      }
      const q7Init = await apiJson<{ reservations: Array<{ reservationId: string; status: string }> }>(
        baseUrl,
        '/api/upload-queue/status?lang=es',
        { token: 'tok_u7' },
      );
      assert.equal(q7Init.data.reservations.find((r) => r.reservationId === r7)?.status, 'WAITING');

      // 2. Turn 7 blocked with 423 on ALL upload/prep/auth/submit endpoints
      const blkInit = await apiJson<{ code: string; windowStart: number; windowEnd: number }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_u7',
          body: {
            reservationId: r7,
            cycleId: cycleA,
            fileName: 't7.mp4',
            mimeType: 'video/mp4',
            totalBytes: mp4Buf.length,
            durationSeconds: 2,
          },
        },
      );
      assert.equal(blkInit.status, 423);
      assert.equal(blkInit.data.code, 'UPLOAD_QUEUE_WAITING');
      assert.equal(blkInit.data.windowStart, 1);
      assert.equal(blkInit.data.windowEnd, 6);

      const blkPrep = await apiJson<Record<string, unknown>>(baseUrl, '/api/media/prepare/init', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          reservationId: r7,
          cycleId: cycleA,
          fileName: 't7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(blkPrep.status, 404);

      const blkAuth = await apiJson<{ code: string }>(baseUrl, '/api/media/authorize-upload', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          reservationId: r7,
          cycleId: cycleA,
          fileName: 't7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(blkAuth.status, 423);
      assert.equal(blkAuth.data.code, 'UPLOAD_QUEUE_WAITING');

      const blkSubmit = await apiJson<{ code: string }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u7',
        body: {
          videoId: 'vid_fake_7',
          reservationId: r7,
          title: 'Bypass Attempt',
          mediaUrl: '/api/media/object?path=fake.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: mp4Buf.length,
          durationSeconds: 2,
          fileHash: crypto.createHash('sha256').update(mp4Buf).digest('hex'),
        },
      });
      assert.equal(blkSubmit.status, 423);
      assert.equal(blkSubmit.data.code, 'UPLOAD_QUEUE_WAITING');

      // 3. Uploading turn 1 EARLY MUST NOT unlock turn 7!
      const init1 = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          reservationId: r1,
          cycleId: cycleA,
          fileName: 't1.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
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
      const comp1 = await apiJson<{ ok: boolean }>(
        baseUrl,
        `/api/media/upload/complete/${encodeURIComponent(init1.data.uploadId)}`,
        { method: 'POST', token: 'tok_u1', body: {} },
      );
      assert.equal(comp1.status, 200);

      // Turn 7 MUST STILL BE BLOCKED because turn 1 has NOT finished by official server clock!
      const stillBlk7 = await apiJson<{ code: string; windowStart: number; windowEnd: number }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_u7',
          body: {
            reservationId: r7,
            cycleId: cycleA,
            fileName: 't7_early.mp4',
            mimeType: 'video/mp4',
            totalBytes: mp4Buf.length,
            durationSeconds: 2,
          },
        },
      );
      assert.equal(stillBlk7.status, 423);
      assert.equal(stillBlk7.data.windowStart, 1);
      assert.equal(stillBlk7.data.windowEnd, 6);

      // 4. Advance server clock past turn 1 end -> window [2..7] unlocks turn 7 with exact Spanish notification!
      simulatedNowMs = buildSlotDefinition(cycleA, 1).endEpochMs + 100;
      await Promise.all([
        instance.runCleanupSweep({ nowMs: simulatedNowMs }),
        instance.runCleanupSweep({ nowMs: simulatedNowMs }),
        instance.runCleanupSweep({ nowMs: simulatedNowMs }),
      ]);

      const q7After1 = await apiJson<{
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        activeSlotsUsed: number;
        unreadNotifications: Array<{ reservationId: string; title: string; body: string }>;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u7' });
      assert.equal(q7After1.data.lastCompletedTurn, 1);
      assert.equal(q7After1.data.windowStart, 2);
      assert.equal(q7After1.data.windowEnd, 7);
      assert.ok(q7After1.data.activeSlotsUsed <= 6);
      assert.equal(q7After1.data.reservations.find((r) => r.reservationId === r7)?.status, 'AVAILABLE');
      const notif7 = q7After1.data.unreadNotifications.find((n) => n.reservationId === r7);
      assert.ok(notif7, 'Turn 7 should receive notification upon entering window');
      assert.equal(notif7.title, '¡Ya puedes subir tu video! Tu turno está habilitado.');
      assert.equal(notif7.body, '¡Ya puedes subir tu video! Tu turno está habilitado.');

      // Ensure turn 7 was logged exactly ONCE in upload_fifo_notifications_log (no double-notify under concurrency)
      const notifLogCount = instance.db.db
        .prepare('SELECT COUNT(*) AS cnt FROM upload_fifo_notifications_log WHERE reservation_id = ?')
        .get(r7) as { cnt: number };
      assert.equal(notifLogCount.cnt, 1);

      // 5. Milestone: after turn 11 -> window [12..17] (turn 17 unlocked)
      simulatedNowMs = buildSlotDefinition(cycleA, 11).endEpochMs + 100;
      const q17 = await apiJson<{
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u8' });
      assert.equal(q17.data.lastCompletedTurn, 11);
      assert.equal(q17.data.windowStart, 12);
      assert.equal(q17.data.windowEnd, 17);
      assert.equal(q17.data.reservations.find((r) => r.reservationId === r17)?.status, 'AVAILABLE');

      // 6. Milestone: after turn 201 -> window [202..207] (turn 207 unlocked)
      simulatedNowMs = buildSlotDefinition(cycleA, 201).endEpochMs + 100;
      const q207 = await apiJson<{
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u9' });
      assert.equal(q207.data.lastCompletedTurn, 201);
      assert.equal(q207.data.windowStart, 202);
      assert.equal(q207.data.windowEnd, 207);
      assert.equal(q207.data.reservations.find((r) => r.reservationId === r207)?.status, 'AVAILABLE');

      // 7. Persistence across full SQLite close + server restart!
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
        nowProvider: () => simulatedNowMs,
      });
      ({ server, baseUrl } = await startHttpApp(instance.app));

      const qAfterRestart = await apiJson<{
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u9' });
      assert.equal(qAfterRestart.data.lastCompletedTurn, 201);
      assert.equal(qAfterRestart.data.windowStart, 202);
      assert.equal(qAfterRestart.data.windowEnd, 207);

      // 8. Milestone: after turn 1431 -> window [1432..1437] (turn 1437 unlocked)
      simulatedNowMs = buildSlotDefinition(cycleA, 1431).endEpochMs + 100;
      const q1437 = await apiJson<{
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u10' });
      assert.equal(q1437.data.lastCompletedTurn, 1431);
      assert.equal(q1437.data.windowStart, 1432);
      assert.equal(q1437.data.windowEnd, 1437);
      assert.equal(q1437.data.reservations.find((r) => r.reservationId === r1437)?.status, 'AVAILABLE');

      // 9. After turn 1437 finishes (12:00:00.100 PM GT) -> cycleA completes 1437 and transition phase automatically opens cycleB [1..6]
      simulatedNowMs = buildSlotDefinition(cycleA, 1437).endEpochMs + 100;
      const cycleB = addDaysToCycleId(cycleA, 1);
      assert.equal(instance.db.computeCompletedTurnsByServerClock(cycleA, simulatedNowMs), 1437);
      const qEnd = await apiJson<{
        activeCycleId: string;
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        activeSlotsUsed: number;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u10' });
      assert.equal(qEnd.data.activeCycleId, cycleB);
      assert.equal(qEnd.data.lastCompletedTurn, 0);
      assert.equal(qEnd.data.windowStart, 1);
      assert.equal(qEnd.data.windowEnd, 6);
      assert.equal(qEnd.data.activeSlotsUsed, 0);

      // 10. Day/cycle rollover live (12:03:05 PM GT) -> cycleB stays strictly at [1..6]
      simulatedNowMs = getCycleStartEpochMs(cycleB) + 5_000;
      const rB1 = seedUsersAndReservation('uid_u11', 11, cycleB, 1);
      const rB7 = seedUsersAndReservation('uid_u12', 12, cycleB, 7);

      const qB = await apiJson<{
        activeCycleId: string;
        lastCompletedTurn: number;
        windowStart: number;
        windowEnd: number;
        reservations: Array<{ reservationId: string; status: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u11' });
      assert.equal(qB.data.activeCycleId, cycleB);
      assert.equal(qB.data.lastCompletedTurn, 0);
      assert.equal(qB.data.windowStart, 1);
      assert.equal(qB.data.windowEnd, 6);
      assert.equal(qB.data.reservations.find((r) => r.reservationId === rB1)?.status, 'AVAILABLE');

      const blkB7 = await apiJson<{ code: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u12',
        body: {
          reservationId: rB7,
          cycleId: cycleB,
          fileName: 'b7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(blkB7.status, 423);
      assert.equal(blkB7.data.code, 'UPLOAD_QUEUE_WAITING');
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
