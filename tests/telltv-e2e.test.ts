import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import { signSvixPayload, TOKEN_PRICE_CENTS } from '../server-payments.ts';
import type { StorageObjectAdapter, StorageObjectMetadata } from '../server-storage.ts';
import { computeBroadcastClock } from '../src/shared/schedule.ts';

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();
  public failDeleteRemaining = new Map<string, number>();
  public forceStillExistsAfterDelete = new Map<string, number>();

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
      throw new Error(`Simulated Storage delete failure for ${clean} (remaining=${failLeft - 1})`);
    }
    const ghostLeft = this.forceStillExistsAfterDelete.get(clean) || 0;
    if (ghostLeft > 0) {
      this.forceStillExistsAfterDelete.set(clean, ghostLeft - 1);
      // Simulate silent partial delete where object unexpectedly remains
      return;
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

async function startHttpApp(app: import('express').Express): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port.');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  urlPath: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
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

async function syncUserProfile(
  baseUrl: string,
  token: string,
  username: string,
): Promise<void> {
  const res = await apiJson(baseUrl, '/api/auth/sync-index', {
    method: 'POST',
    token,
    body: {
      username,
      fullName: `Usuario ${username}`,
      location: 'Guatemala City',
    },
  });
  assert.equal(res.status, 200, `sync-index failed for ${username}: ${JSON.stringify(res.data)}`);
}

async function doChunkedUpload(
  baseUrl: string,
  token: string,
  params: {
    reservationId: string;
    cycleId: string;
    segmentType: 'paid' | 'free';
    filePath: string;
    fileName?: string;
    durationSeconds?: number;
  },
) {
  const fileBuf = fs.readFileSync(params.filePath);
  const initRes = await apiJson<{
    ok?: boolean;
    uploadId: string;
    offset: number;
    chunkSize: number;
    resumed: boolean;
    error?: string;
  }>(baseUrl, '/api/media/upload/init', {
    method: 'POST',
    token,
    body: {
      reservationId: params.reservationId,
      cycleId: params.cycleId,
      segmentType: params.segmentType,
      fileName: params.fileName || path.basename(params.filePath),
      mimeType: 'video/mp4',
      totalBytes: fileBuf.length,
      fileFingerprint: `fp_${crypto.createHash('sha1').update(fileBuf).digest('hex').slice(0, 12)}`,
      durationSeconds: params.durationSeconds,
    },
  });
  if (initRes.status !== 200) {
    return { phase: 'init' as const, status: initRes.status, data: initRes.data };
  }

  const chunkResp = await fetch(
    `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=0`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
      },
      body: fileBuf,
    },
  );
  assert.equal(chunkResp.status, 200);

  const completeRes = await apiJson<{
    ok?: boolean;
    mediaUrl: string;
    fileHash: string;
    mimeType: string;
    fileSizeBytes: number;
    durationSeconds: number;
    aspectWidth?: number;
    aspectHeight?: number;
    error?: string;
  }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}`, {
    method: 'POST',
    token,
    body: {},
  });
  return { phase: 'complete' as const, status: completeRes.status, data: completeRes.data };
}

describe('TELL TV — Suite E2E Completa (Etapas 1-7)', () => {
  let tmpDir = '';
  let validMp4Path = '';
  let tooLongMp4Path = '';
  let corruptMp4Path = '';
  let validMp4Sha256 = '';
  const webhookSecret = `whsec_${Buffer.from('telltv-e2e-test-svix-secret-key-01').toString('base64')}`;

  const tokenUsers: Record<string, VerifiedFirebaseUser> = {
    tok_admin: {
      uid: 'uid_admin_delaguila',
      email: 'delaguila2997@gmail.com',
      emailVerified: true,
      displayName: 'Tell TV Creator',
    },
    tok_admin_unverified: {
      uid: 'uid_admin_unverified',
      email: 'delaguila2997@gmail.com',
      emailVerified: false,
      displayName: 'Unverified Admin',
    },
    tok_user_a: {
      uid: 'uid_user_alpha',
      email: 'alpha@example.com',
      emailVerified: true,
    },
    tok_user_b: {
      uid: 'uid_user_beta',
      email: 'beta@example.com',
      emailVerified: true,
    },
  };

  for (let i = 1; i <= 12; i += 1) {
    tokenUsers[`tok_racer_${i}`] = {
      uid: `uid_racer_${i}`,
      email: `racer${i}@example.com`,
      emailVerified: true,
    };
  }

  const verifyTokenOverride = async (token: string): Promise<VerifiedFirebaseUser> => {
    const found = tokenUsers[token];
    if (!found) throw new Error('Token de prueba inválido.');
    return found;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-e2e-'));
    validMp4Path = path.join(tmpDir, 'valid_2s.mp4');
    tooLongMp4Path = path.join(tmpDir, 'too_long_185s.mp4');
    corruptMp4Path = path.join(tmpDir, 'corrupt.mp4');

    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=360x640:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', validMp4Path],
      { stdio: 'ignore' },
    );
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=red:s=160x120:r=1:d=185', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', tooLongMp4Path],
      { stdio: 'ignore' },
    );
    fs.writeFileSync(corruptMp4Path, Buffer.from('not-a-real-mp4-video-stream-at-all-000011112222'));
    validMp4Sha256 = crypto.createHash('sha256').update(fs.readFileSync(validMp4Path)).digest('hex');
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Escenarios 1, 2, 11 y 13: subida reanudable con ffprobe, programación en vivo, Range 206, eliminación verificada post-emisión e integridad histórica', async () => {
    const testRoot = path.join(tmpDir, 's1_2_11_13');
    const storageAdapter = new MockStorageAdapter();
    const moderationOverride = async () => ({
      decision: 'clean' as const,
      confidence: 0.99,
      reasons: [],
      summary: 'Aprobado automáticamente en prueba E2E.',
    });

    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      moderationOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      await syncUserProfile(baseUrl, 'tok_admin', 'creator_test');
      await syncUserProfile(baseUrl, 'tok_user_a', 'usuario_alfa');
      await syncUserProfile(baseUrl, 'tok_user_b', 'usuario_beta');

      const schedToday = await apiJson<{
        cycleId: string;
        clock: { phase: string; currentSegmentNumber: number };
        availableSlots: Array<{ segmentNumber: number; startEpochMs: number; endEpochMs: number; isLiveNow?: boolean }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedToday.status, 200);
      const futureSlots = schedToday.data.availableSlots.filter(
        (s) => !s.isLiveNow && s.startEpochMs > Date.now() + 30_000,
      );
      assert.ok(futureSlots.length >= 2, 'Deben existir al menos 2 turnos futuros disponibles hoy');
      const cycleId = schedToday.data.cycleId;
      const freeSeg = futureSlots[0].segmentNumber;
      const secondSeg = futureSlots[1].segmentNumber;

      const resvRes = await apiJson<{ ok: boolean; reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: { cycleId, segmentNumber: freeSeg, idempotencyKey: 'idem_free_1' },
        },
      );
      assert.equal(resvRes.status, 200);
      const resvId = resvRes.data.reservation.reservationId;

      // Escenario 11: subida por fragmentos interrumpida y reanudada
      const fullBuf = fs.readFileSync(validMp4Path);
      const splitAt = Math.floor(fullBuf.length / 2);
      const chunk1 = fullBuf.subarray(0, splitAt);
      const chunk2 = fullBuf.subarray(splitAt);
      const fp = `resume_${crypto.randomUUID()}`;

      const init1 = await apiJson<{ uploadId: string; offset: number; resumed: boolean }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: {
            reservationId: resvId,
            cycleId,
            segmentType: 'free',
            fileName: 'interrupted_clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: fullBuf.length,
            fileFingerprint: fp,
            durationSeconds: 2,
          },
        },
      );
      assert.equal(init1.status, 200);
      assert.equal(init1.data.offset, 0);
      assert.equal(init1.data.resumed, false);

      const put1 = await fetch(
        `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(init1.data.uploadId)}?offset=0`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer tok_user_a', 'Content-Type': 'application/octet-stream' },
          body: chunk1,
        },
      );
      assert.equal(put1.status, 200);

      // Re-init simulates interrupted connection resuming from exact disk offset
      const init2 = await apiJson<{ uploadId: string; offset: number; resumed: boolean }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: {
            reservationId: resvId,
            cycleId,
            segmentType: 'free',
            fileName: 'interrupted_clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: fullBuf.length,
            fileFingerprint: fp,
            durationSeconds: 2,
          },
        },
      );
      assert.equal(init2.status, 200);
      assert.equal(init2.data.uploadId, init1.data.uploadId);
      assert.equal(init2.data.resumed, true);
      assert.equal(init2.data.offset, chunk1.length);

      const put2 = await fetch(
        `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(init2.data.uploadId)}?offset=${init2.data.offset}`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer tok_user_a', 'Content-Type': 'application/octet-stream' },
          body: chunk2,
        },
      );
      assert.equal(put2.status, 200);

      const completeRes = await apiJson<{
        ok: boolean;
        mediaUrl: string;
        fileHash: string;
        durationSeconds: number;
      }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(init2.data.uploadId)}`, {
        method: 'POST',
        token: 'tok_user_a',
        body: {},
      });
      assert.equal(completeRes.status, 200);
      assert.equal(completeRes.data.fileHash, validMp4Sha256);
      assert.ok(completeRes.data.durationSeconds > 1.5 && completeRes.data.durationSeconds < 3);

      // Reject corrupt MP4 via ffprobe
      const corruptUpload = await doChunkedUpload(baseUrl, 'tok_user_a', {
        reservationId: resvId,
        cycleId,
        segmentType: 'free',
        filePath: corruptMp4Path,
      });
      assert.equal(corruptUpload.status, 400);

      // Second user reserves another slot in today's cycle to test >60s duration rejection via ffprobe
      const userBResv = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_b',
          body: { cycleId, segmentNumber: secondSeg, idempotencyKey: 'idem_dur_185_test' },
        },
      );
      assert.equal(userBResv.status, 200);

      const tooLongUpload = await doChunkedUpload(baseUrl, 'tok_user_b', {
        reservationId: userBResv.data.reservation.reservationId,
        cycleId,
        segmentType: 'free',
        filePath: tooLongMp4Path,
        durationSeconds: 10, // client lies about duration; ffprobe must catch 185s > 60s!
      });
      assert.equal(tooLongUpload.status, 400);
      assert.match(String(tooLongUpload.data.error), /Duración real verificada/i);

      // Submit valid clip and place corresponding Storage mirror object to verify dual cleanup
      const storagePath = `videos/uid_user_alpha/vid_e2e_1/clip.mp4`;
      storageAdapter.putObject(storagePath, fullBuf, { ownerId: 'uid_user_alpha', contentType: 'video/mp4' });

      const submitRes = await apiJson<{
        ok: boolean;
        video: { videoId: string; status: string; endEpochMs: number };
      }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_a',
        body: {
          videoId: 'vid_e2e_1',
          reservationId: resvId,
          title: 'Video E2E Reanudado',
          mediaUrl: completeRes.data.mediaUrl,
          storagePath,
          mimeType: 'video/mp4',
          fileSizeBytes: fullBuf.length,
          durationSeconds: completeRes.data.durationSeconds,
          orientation: 'vertical',
          fileHash: completeRes.data.fileHash,
          p2pManifest: (completeRes.data as { p2pManifest?: unknown }).p2pManifest,
        },
      });
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.data.video.status, 'scheduled');

      // Escenario 1: /api/schedule/now strict privacy (no upcomingSegments/scheduledVideos) + /api/reservations/my + HTTP 206 Range inline
      const schedNow = await apiJson<Record<string, unknown>>(baseUrl, '/api/schedule/now');
      assert.equal(schedNow.status, 200);
      assert.equal(schedNow.data.upcomingSegments, undefined);
      assert.equal(schedNow.data.scheduledVideos, undefined);

      const myResv = await apiJson<{
        videos: Array<{ videoId: string; playbackUrl?: string; p2pOnly?: boolean; p2pManifest?: unknown }>;
      }>(baseUrl, '/api/reservations/my', { token: 'tok_user_a' });
      assert.equal(myResv.status, 200);
      const myVid = myResv.data.videos.find((v) => v.videoId === 'vid_e2e_1');
      assert.ok(myVid);
      assert.equal(myVid!.playbackUrl, undefined);
      assert.equal(myVid!.p2pOnly, true);
      assert.ok(myVid!.p2pManifest);

      const unauthRaw = await fetch(`${baseUrl}${completeRes.data.mediaUrl}`);
      assert.equal(unauthRaw.status, 410);
      const viewerStream = await fetch(`${baseUrl}/api/media/video/vid_e2e_1`);
      assert.equal(viewerStream.status, 410);

      const adminOv = await apiJson<{
        videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
      }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
      const adminVid = adminOv.data.videos.find((v) => v.videoId === 'vid_e2e_1');
      assert.ok(adminVid?.moderationPreviewUrl);

      const rangeResp = await fetch(`${baseUrl}${adminVid!.moderationPreviewUrl}`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(rangeResp.status, 206);
      assert.equal(rangeResp.headers.get('accept-ranges'), 'bytes');
      const disp = rangeResp.headers.get('content-disposition') || '';
      assert.match(disp, /^inline/);

      // Escenario 2: broadcast ends -> sweep deletes local file, Storage object & temporary video record
      const localFileName = decodeURIComponent(completeRes.data.mediaUrl.replace('/api/media/', ''));
      const localFilePath = path.join(instance.uploadsDir, localFileName);
      assert.equal(fs.existsSync(localFilePath), true);
      assert.equal(await storageAdapter.objectExists(storagePath), true);

      const sweep = await instance.runCleanupSweep({
        nowMs: submitRes.data.video.endEpochMs + 11_000,
      });
      assert.ok(sweep.verifiedDeletedCount >= 1);
      assert.equal(fs.existsSync(localFilePath), false);
      assert.equal(await storageAdapter.objectExists(storagePath), false);
      assert.equal(instance.db.getVideoById('vid_e2e_1'), null);

      const mediaAfter = await fetch(`${baseUrl}${completeRes.data.mediaUrl}`);
      assert.equal(mediaAfter.status, 410);

      const resvAfter = instance.db.getReservationById(resvId);
      assert.equal(resvAfter?.status, 'broadcasted');
      assert.equal(resvAfter?.mediaUrl, undefined);

      // Escenario 13: audit & deletion logs preserved!
      assert.ok(instance.db.getAuthByUid('uid_user_alpha'));
      assert.ok(instance.db.getVideoDeletionLogs(20).some((l) => l.videoId === 'vid_e2e_1' && l.outcome === 'deleted_verified'));
      assert.ok(instance.db.getActivityLogs(50).length > 0);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Escenarios 3, 4 y 12: cancelación borra archivo y devuelve token, reintentos ante fallo de Storage + verificación post-borrado, reserva expirada y huérfanos', async () => {
    const testRoot = path.join(tmpDir, 's3_4_12');
    const storageAdapter = new MockStorageAdapter();
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      moderationOverride: async () => ({
        decision: 'clean',
        confidence: 0.99,
        reasons: [],
        summary: 'Clean',
      }),
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      await syncUserProfile(baseUrl, 'tok_admin', 'creator_test2');
      await syncUserProfile(baseUrl, 'tok_user_a', 'alfa_cleanup');
      await syncUserProfile(baseUrl, 'tok_user_b', 'beta_cleanup');

      const schedToday = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number; endEpochMs: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedToday.status, 200);
      assert.ok(schedToday.data.availableSlots.length >= 3);
      const activeCycle = schedToday.data.cycleId;
      const segCancel = schedToday.data.availableSlots[0].segmentNumber;
      const segRetry = schedToday.data.availableSlots[1].segmentNumber;
      const unusedSlot = schedToday.data.availableSlots[2];
      const segUnused = unusedSlot.segmentNumber;

      // Escenario 3: User A reserves slot, uploads video + Storage object, then cancels (verifies deletion without token charge)
      const rPaid = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: { cycleId: activeCycle, segmentNumber: segCancel, idempotencyKey: 'cancel_test_1' },
        },
      );
      assert.equal(rPaid.status, 200);
      const rPaidId = rPaid.data.reservation.reservationId;

      const upRes = await doChunkedUpload(baseUrl, 'tok_user_a', {
        reservationId: rPaidId,
        cycleId: activeCycle,
        segmentType: 'free',
        filePath: validMp4Path,
        durationSeconds: 2,
      });
      assert.equal(upRes.status, 200);
      if (upRes.phase !== 'complete') {
        throw new Error('Expected upload to complete');
      }

      const spCancel = `videos/uid_user_alpha/vid_cancel_1/cancel.mp4`;
      storageAdapter.putObject(spCancel, fs.readFileSync(validMp4Path), { ownerId: 'uid_user_alpha' });

      const subCancel = await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_a',
        body: {
          videoId: 'vid_cancel_1',
          reservationId: rPaidId,
          title: 'Clip Cancelado',
          mediaUrl: upRes.data.mediaUrl,
          storagePath: spCancel,
          mimeType: 'video/mp4',
          fileSizeBytes: upRes.data.fileSizeBytes,
          durationSeconds: upRes.data.durationSeconds,
          fileHash: upRes.data.fileHash,
        },
      });
      assert.equal(subCancel.status, 200);

      const cancelRes = await apiJson<{
        ok: boolean;
        deletionResults: Array<{ verifiedDeleted: boolean }>;
      }>(baseUrl, '/api/reservations/cancel', {
        method: 'POST',
        token: 'tok_user_a',
        body: { reservationId: rPaidId },
      });
      assert.equal(cancelRes.status, 200);
      assert.equal(cancelRes.data.deletionResults[0]?.verifiedDeleted, true);
      assert.equal(await storageAdapter.objectExists(spCancel), false);
      assert.equal(instance.db.getVideoById('vid_cancel_1'), null);

      // Escenario 4: Simulated Storage deletion errors (1 throw + 1 ghost post-delete check -> attempt 3 succeeds)
      const spRetry = `videos/uid_user_beta/vid_retry_1/retry.mp4`;
      storageAdapter.putObject(spRetry, fs.readFileSync(validMp4Path), { ownerId: 'uid_user_beta' });
      storageAdapter.failDeleteRemaining.set(spRetry, 1);
      storageAdapter.forceStillExistsAfterDelete.set(spRetry, 1);

      const rFreeRetry = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_b',
          body: { cycleId: activeCycle, segmentNumber: segRetry, idempotencyKey: 'retry_test_1' },
        },
      );
      assert.equal(rFreeRetry.status, 200);

      const subRetry = await apiJson<{ video: { endEpochMs: number } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_user_b',
          body: {
            videoId: 'vid_retry_1',
            reservationId: rFreeRetry.data.reservation.reservationId,
            title: 'Video con Reintentos',
            mediaUrl: `https://storage.googleapis.com/${instance.bucketName}/${spRetry}`,
            storagePath: spRetry,
            mimeType: 'video/mp4',
            fileSizeBytes: 5000,
            durationSeconds: 2,
            fileHash: 'hash_retry_000000000000001',
          },
        },
      );
      assert.equal(subRetry.status, 200);

      const endWindowMs = subRetry.data.video.endEpochMs + 11_000;
      const sweep1 = await instance.runCleanupSweep({ nowMs: endWindowMs });
      assert.equal(sweep1.retryingCount, 1);
      let qRow = instance.db.getVideoDeletionQueue(20).find((q) => q.videoId === 'vid_retry_1');
      assert.equal(qRow?.status, 'retrying');
      assert.equal(qRow?.attempts, 1);
      assert.ok(qRow?.storagePath === spRetry);
      assert.ok(instance.db.getVideoById('vid_retry_1'), 'Metadata kept while Storage object still exists');

      const sweep2 = await instance.runCleanupSweep({ nowMs: (qRow?.nextRetryAtMs || endWindowMs) + 100 });
      assert.equal(sweep2.retryingCount, 1);
      qRow = instance.db.getVideoDeletionQueue(20).find((q) => q.videoId === 'vid_retry_1');
      assert.equal(qRow?.attempts, 2);
      assert.match(qRow?.lastError || '', /Verificación post-eliminación fallida/);

      const sweep3 = await instance.runCleanupSweep({ nowMs: (qRow?.nextRetryAtMs || endWindowMs) + 100 });
      assert.equal(sweep3.verifiedDeletedCount, 1);
      qRow = instance.db.getVideoDeletionQueue(20).find((q) => q.videoId === 'vid_retry_1');
      assert.equal(qRow?.status, 'verified_deleted');
      assert.equal(await storageAdapter.objectExists(spRetry), false);
      assert.equal(instance.db.getVideoById('vid_retry_1'), null);

      const retryLogs = instance.db.getVideoDeletionLogs(50).filter((l) => l.videoId === 'vid_retry_1');
      assert.equal(retryLogs.length, 3);
      assert.equal(retryLogs[0].outcome, 'deleted_verified');
      assert.equal(retryLogs[1].outcome, 'retry_scheduled');
      assert.equal(retryLogs[2].outcome, 'retry_scheduled');

      // Escenario 12: Reserva nunca transmitida (sin video subido) + archivo huérfano local y en Storage
      await syncUserProfile(baseUrl, 'tok_racer_1', 'racer_one');
      const rUnusedFree = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_racer_1',
          body: { cycleId: activeCycle, segmentNumber: segUnused, idempotencyKey: 'unused_free_4' },
        },
      );
      assert.equal(rUnusedFree.status, 200);
      const unusedResvId = rUnusedFree.data.reservation.reservationId;

      const orphanLocal = path.join(instance.uploadsDir, 'orphan_temp_video.mp4');
      fs.writeFileSync(orphanLocal, Buffer.from('orphan-data'));
      const orphanStorage = 'videos/uid_racer_1/orphan/ghost.mp4';
      storageAdapter.putObject(orphanStorage, Buffer.from('ghost-storage'), {
        ownerId: 'uid_racer_1',
        updatedAtMs: Date.now() - 40 * 60 * 1000,
      });

      const sweepExpired = await instance.runCleanupSweep({
        nowMs: unusedSlot.endEpochMs + 10_000,
      });
      assert.ok(sweepExpired.expiredReservationsCount >= 1);
      assert.equal(instance.db.getReservationById(unusedResvId)?.status, 'expired');

      const sweepOrphans = await instance.runCleanupSweep({
        nowMs: Date.now() + 36 * 60 * 60 * 1000,
        orphanFileGraceMs: 0,
        scanStorageOrphans: true,
      });
      assert.ok(sweepOrphans.verifiedDeletedCount >= 2);
      assert.equal(instance.db.getReservationById(unusedResvId), null);
      assert.equal(fs.existsSync(orphanLocal), false);
      assert.equal(await storageAdapter.objectExists(orphanStorage), false);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Escenarios 5, 6 y 7: simulador Sandbox protegido, firma Svix real, aislamiento Sandbox/Live, crédito único y bloqueo de replays/duplicados', async () => {
    const testRoot = path.join(tmpDir, 's5_6_7');
    const dbPath = path.join(testRoot, 'telltv.db');
    const uploadsDir = path.join(testRoot, 'uploads');

    const sandboxInstance = await createTellTvApp({
      dataDir: testRoot,
      dbPath,
      uploadsDir,
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new MockStorageAdapter(),
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server: sbxServer, baseUrl: sbxUrl } = await startHttpApp(sandboxInstance.app);

    try {
      await syncUserProfile(sbxUrl, 'tok_admin', 'creator_pay');
      await syncUserProfile(sbxUrl, 'tok_user_a', 'buyer_alpha');
      await syncUserProfile(sbxUrl, 'tok_user_b', 'buyer_beta');

      // 1. Tampered Svix webhook rejected with 401
      const fakeBody = JSON.stringify({ event_type: 'payment_intent.succeeded' });
      const badHook = await fetch(`${sbxUrl}/api/webhooks/recurrente`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'svix-id': 'msg_bad',
          'svix-timestamp': String(Math.floor(Date.now() / 1000)),
          'svix-signature': 'v1,aW52YWxpZA==',
        },
        body: fakeBody,
      });
      assert.equal(badHook.status, 401);

      // 2. Rejected, pending, failed, invalid_amount, wrong_currency do NOT credit tokens
      for (const scenario of ['rejected', 'pending', 'failed', 'invalid_amount', 'wrong_currency']) {
        const res = await apiJson<{ wallet: { balance: number }; creditResult: { credited: boolean } }>(
          sbxUrl,
          '/api/payments/sandbox/simulate',
          {
            method: 'POST',
            token: 'tok_admin',
            body: { scenario, targetUid: 'uid_user_beta' },
          },
        );
        assert.equal(res.status, 200);
        assert.equal(res.data.creditResult.credited, false);
        assert.equal(res.data.wallet.balance, 0);
      }

      // 3. duplicate_webhook & repeated_confirmation credit ONLY ONCE
      const dupRes = await apiJson<{
        wallet: { balance: number };
        firstAttempt: { credited: boolean };
        duplicateAttempt: { duplicate: boolean; credited: boolean };
      }>(sbxUrl, '/api/payments/sandbox/simulate', {
        method: 'POST',
        token: 'tok_admin',
        body: { scenario: 'duplicate_webhook', targetUid: 'uid_user_beta' },
      });
      assert.equal(dupRes.status, 200);
      assert.equal(dupRes.data.firstAttempt.credited, true);
      assert.equal(dupRes.data.duplicateAttempt.duplicate, true);
      assert.equal(dupRes.data.duplicateAttempt.credited, false);
      assert.equal(dupRes.data.wallet.balance, 1);

      // 4. Direct Svix-signed webhook to /api/webhooks/recurrente credits Alpha once & blocks replay
      const nowIso = new Date().toISOString();
      sandboxInstance.db.upsertPaymentIntent({
        id: 'pay_direct_alpha_1',
        uid: 'uid_user_alpha',
        email: 'alpha@example.com',
        provider: 'recurrente',
        amountUsd: 7,
        currency: 'USD',
        quantity: 1,
        status: 'pending',
        recurrenteCheckoutId: 'ch_direct_alpha_1',
        checkoutUrl: 'https://sandbox.recurrente.local/ch_direct_alpha_1',
        idempotencyKey: 'idem_direct_alpha_1',
        env: 'sandbox',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const payloadStr = JSON.stringify({
        id: 'evt_alpha_1',
        event_type: 'checkout.paid',
        data: {
          id: 'ch_direct_alpha_1',
          checkout_id: 'ch_direct_alpha_1',
          amount_in_cents: TOKEN_PRICE_CENTS,
          currency: 'USD',
          status: 'paid',
          metadata: { uid: 'uid_user_alpha', paymentIntentId: 'pay_direct_alpha_1' },
        },
      });
      const svixHeaders1 = signSvixPayload(payloadStr, webhookSecret, 'msg_alpha_svix_1');
      const hook1 = await fetch(`${sbxUrl}/api/webhooks/recurrente`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...svixHeaders1 },
        body: payloadStr,
      });
      assert.equal(hook1.status, 200);
      const hook1Json = (await hook1.json()) as { credited: boolean; balance: number };
      assert.equal(hook1Json.credited, true);
      assert.equal(hook1Json.balance, 1);

      // Replay exact same Svix ID
      const hookReplay = await fetch(`${sbxUrl}/api/webhooks/recurrente`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...svixHeaders1 },
        body: payloadStr,
      });
      const hookReplayJson = (await hookReplay.json()) as { duplicate: boolean; credited: boolean };
      assert.equal(hookReplayJson.duplicate, true);
      assert.equal(hookReplayJson.credited, false);

      // Different Svix ID for same checkout/intent ALSO blocked
      const svixHeaders2 = signSvixPayload(payloadStr, webhookSecret, 'msg_alpha_svix_2');
      const hookSecond = await fetch(`${sbxUrl}/api/webhooks/recurrente`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...svixHeaders2 },
        body: payloadStr,
      });
      const hookSecondJson = (await hookSecond.json()) as { duplicate: boolean; credited: boolean };
      assert.equal(hookSecondJson.duplicate, true);
      assert.equal(hookSecondJson.credited, false);

      const walletAlpha = sandboxInstance.db.getOrCreateWallet('uid_user_alpha', 'sandbox');
      assert.equal(walletAlpha?.balance, 1);
      assert.equal(sandboxInstance.db.getLedgerByUid('uid_user_alpha', 10).filter((l) => l.type === 'purchase').length, 1);
    } finally {
      sandboxInstance.stopTimers();
      await new Promise<void>((r) => sbxServer.close(() => r()));
    }

    // Verify Live-mode isolation on the exact same database: sandbox tokens CANNOT be spent in Live!
    const liveInstance = await createTellTvApp({
      dataDir: testRoot,
      dbPath,
      uploadsDir,
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'live',
      storageAdapter: new MockStorageAdapter(),
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server: liveServer, baseUrl: liveUrl } = await startHttpApp(liveInstance.app);
    try {
      const liveWalletRes = await apiJson<{
        wallet: { balance: number; sandboxBalance: number; liveBalance: number };
        env: string;
      }>(liveUrl, '/api/wallet/me', { token: 'tok_user_a' });
      assert.equal(liveWalletRes.status, 200);
      assert.equal(liveWalletRes.data.env, 'live');
      assert.equal(liveWalletRes.data.wallet.balance, 0);
      assert.equal(liveWalletRes.data.wallet.liveBalance, 0);
      assert.equal(liveWalletRes.data.wallet.sandboxBalance, 1);

      const blockedSim = await apiJson(liveUrl, '/api/payments/sandbox/simulate', {
        method: 'POST',
        token: 'tok_admin',
        body: { scenario: 'approved', targetUid: 'uid_user_alpha' },
      });
      assert.equal(blockedSim.status, 403);

      const blockedFutureResv = await apiJson(liveUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user_a',
        body: { cycleId: '2026-12-26', segmentNumber: 1, idempotencyKey: 'live_try_1' },
      });
      assert.equal(blockedFutureResv.status, 403);
    } finally {
      liveInstance.stopTimers();
      await new Promise<void>((r) => liveServer.close(() => r()));
    }
  });

  it('Escenarios 8, 9 y 10: concurrencia de 10 usuarios en el mismo turno (1 ganador / 9 rechazos 409), doble reserva por usuario, y RBAC estricto', async () => {
    const testRoot = path.join(tmpDir, 's8_9_10');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new MockStorageAdapter(),
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      await syncUserProfile(baseUrl, 'tok_admin', 'creator_rbac');
      await syncUserProfile(baseUrl, 'tok_user_a', 'user_alpha_rbac');
      for (let i = 1; i <= 10; i += 1) {
        await syncUserProfile(baseUrl, `tok_racer_${i}`, `racer_${i}`);
      }

      const schedToday = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedToday.status, 200);
      assert.ok(schedToday.data.availableSlots.length >= 3);
      const raceCycle = schedToday.data.cycleId;
      const raceSeg = schedToday.data.availableSlots[0].segmentNumber;
      const doubleSeg1 = schedToday.data.availableSlots[1].segmentNumber;
      const doubleSeg2 = schedToday.data.availableSlots[2].segmentNumber;

      // Escenario 8: 10 concurrent requests for same available slot -> 1 winner, 9 HTTP 409 conflicts
      const raceResults = await Promise.all(
        Array.from({ length: 10 }, (_, idx) =>
          apiJson(baseUrl, '/api/reservations/create', {
            method: 'POST',
            token: `tok_racer_${idx + 1}`,
            body: { cycleId: raceCycle, segmentNumber: raceSeg, idempotencyKey: `race_${idx + 1}` },
          }),
        ),
      );
      const wins = raceResults.filter((r) => r.status === 200);
      const conflicts = raceResults.filter((r) => r.status === 409);
      assert.equal(wins.length, 1, 'Exactamente 1 usuario debe ganar el turno concurrente');
      assert.equal(conflicts.length, 9, 'Los otros 9 usuarios deben recibir 409');

      // Escenario 9: Double reservation on today's cycle by same normal user blocked with 409
      const firstResv = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user_a',
        body: { cycleId: raceCycle, segmentNumber: doubleSeg1, idempotencyKey: 'double_1' },
      });
      assert.equal(firstResv.status, 200);

      const secondResv = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user_a',
        body: { cycleId: raceCycle, segmentNumber: doubleSeg2, idempotencyKey: 'double_2' },
      });
      assert.equal(secondResv.status, 409);

      // Escenario 10: RBAC & privilege escalation checks
      const unauthOverview = await apiJson(baseUrl, '/api/creator/overview');
      assert.equal(unauthOverview.status, 401);

      const userCreatorOverview = await apiJson(baseUrl, '/api/creator/overview', { token: 'tok_user_a' });
      assert.equal(userCreatorOverview.status, 403);

      const userDeletions = await apiJson(baseUrl, '/api/creator/deletions', { token: 'tok_user_a' });
      assert.equal(userDeletions.status, 403);

      const userSim = await apiJson(baseUrl, '/api/payments/sandbox/simulate', {
        method: 'POST',
        token: 'tok_user_a',
        body: { scenario: 'approved' },
      });
      assert.equal(userSim.status, 403);

      const unverifiedAdminOverview = await apiJson(baseUrl, '/api/creator/overview', {
        token: 'tok_admin_unverified',
      });
      assert.equal(unverifiedAdminOverview.status, 403);

      const verifiedAdminOverview = await apiJson<{ env: string; stats: Record<string, unknown> }>(
        baseUrl,
        '/api/creator/overview',
        { token: 'tok_admin' },
      );
      assert.equal(verifiedAdminOverview.status, 200);
      assert.equal(verifiedAdminOverview.data.env, 'sandbox');
      assert.ok(verifiedAdminOverview.data.stats);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Escenarios extra: programación directa sin revisión previa temporal y rate-limiting retorna HTTP 429', async () => {
    const testRoot = path.join(tmpDir, 's_mod_rl');
    const storageAdapter = new MockStorageAdapter();
    let moderationCalled = false;
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      moderationOverride: async () => {
        moderationCalled = true;
        return {
          decision: 'rejected',
          confidence: 0.98,
          reasons: ['Contenido prohibido de prueba'],
          summary: 'No debe ejecutarse mientras esté desactivada la revisión.',
        };
      },
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      await syncUserProfile(baseUrl, 'tok_user_a', 'alfa_mod_test');
      const schedToday = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedToday.status, 200);
      const targetSeg = schedToday.data.availableSlots[0].segmentNumber;

      const resvRes = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: { cycleId: schedToday.data.cycleId, segmentNumber: targetSeg, idempotencyKey: 'direct_sched_1' },
        },
      );
      assert.equal(resvRes.status, 200);
      const resvId = resvRes.data.reservation.reservationId;

      const spDirect = 'videos/uid_user_alpha/vid_direct_1/ok.mp4';
      storageAdapter.putObject(spDirect, fs.readFileSync(validMp4Path), { ownerId: 'uid_user_alpha' });

      const subRes = await apiJson<{ video: { status: string } }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_a',
        body: {
          videoId: 'vid_direct_1',
          reservationId: resvId,
          title: 'Video Directo Sin Moderación',
          mediaUrl: `https://storage.googleapis.com/${instance.bucketName}/${spDirect}`,
          storagePath: spDirect,
          mimeType: 'video/mp4',
          fileSizeBytes: 5000,
          durationSeconds: 2,
          fileHash: 'hash_direct_sched_0001',
        },
      });
      assert.equal(subRes.status, 200);
      assert.equal(moderationCalled, false);
      assert.equal(subRes.data.video.status, 'scheduled');
      assert.equal(await storageAdapter.objectExists(spDirect), true);

      // Rate limit check on /api/comments (limit 15 / 60s)
      let hit429 = false;
      for (let i = 0; i < 18; i += 1) {
        const cRes = await apiJson(baseUrl, '/api/comments', {
          method: 'POST',
          token: 'tok_user_a',
          body: { videoId: 'vid_public_1', text: `Comentario de prueba #${i}` },
        });
        if (cRes.status === 429) {
          hit429 = true;
          break;
        }
      }
      assert.equal(hit429, true, 'Rate limiter debe bloquear ráfagas >15/min con HTTP 429');
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
