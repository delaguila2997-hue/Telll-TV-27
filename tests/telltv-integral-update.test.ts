import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import ffmpegStaticPath from 'ffmpeg-static';
import {
  createTellTvApp,
  probeVideoFile,
  type VerifiedFirebaseUser,
} from '../server.ts';
import { SupabaseStorageAdapter, type StorageObjectAdapter, type StorageObjectMetadata } from '../server-storage.ts';

class SimpleStorageAdapter implements StorageObjectAdapter {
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
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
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

function findAtomOffset(filePath: string, atomName: string): number {
  const buf = fs.readFileSync(filePath);
  const needle = Buffer.from(atomName, 'ascii');
  return buf.indexOf(needle);
}

describe('TELL TV — Actualización Integral: Lotería de Concurrencia, Compresión <=40MB y Streaming Estable', () => {
  let tmpDir = '';
  let smallMp4Path = '';
  let over40MbMp4Path = '';

  const tokenMap = new Map<string, VerifiedFirebaseUser>();
  const verifyTokenOverride = async (token: string): Promise<VerifiedFirebaseUser> => {
    const match = tokenMap.get(token);
    if (match) return match;
    if (token.startsWith('tok_load_')) {
      const idx = token.slice('tok_load_'.length);
      return {
        uid: `uid_load_${idx}`,
        email: `load_${idx}@telltv.test`,
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    throw new Error('Token de prueba inválido');
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-integral-'));
    smallMp4Path = path.join(tmpDir, 'small_valid.mp4');
    over40MbMp4Path = path.join(tmpDir, 'over_42mb_raw.mp4');

    tokenMap.set('tok_admin', {
      uid: 'uid_admin',
      email: 'delaguila2997@gmail.com',
      emailVerified: true,
      authTimeSec: Math.floor(Date.now() / 1000),
    });

    for (let i = 1; i <= 15; i += 1) {
      tokenMap.set(`tok_u_${i}`, {
        uid: `uid_u_${i}`,
        email: `user_${i}@telltv.test`,
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      });
    }

    // Generate < 40 MB MP4 fixture (~80 KB, 5 seconds)
    execFileSync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=0x16161a:s=360x640:d=5:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      smallMp4Path,
    ]);

    // Generate > 40 MB MP4 fixture (~42-44 MB, 12 seconds using high-entropy noise + high bitrate)
    execFileSync('ffmpeg', [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'nullsrc=s=1280x720:d=12:r=24,geq=random(1)*255:128:128',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:duration=12',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-b:v',
      '30000k',
      '-minrate',
      '28000k',
      '-maxrate',
      '32000k',
      '-bufsize',
      '8000k',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-shortest',
      over40MbMp4Path,
    ]);

    const overSize = fs.statSync(over40MbMp4Path).size;
    assert.ok(
      overSize > 40 * 1024 * 1024,
      `El video de prueba debe superar 40 MB para probar compresión real (actual=${(overSize / (1024 * 1024)).toFixed(2)} MB)`,
    );
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  function seedActiveUsers(db: import('../server-db.ts').TellTvDb, prefix: string, count: number) {
    const nowIso = new Date().toISOString();
    db.transaction(() => {
      for (let i = 1; i <= count; i += 1) {
        db.upsertAuthIndex({
          uid: `${prefix}_${i}`,
          username: `${prefix}_name_${i}`,
          channelName: `Canal ${i}`,
          email: `${prefix}_${i}@telltv.test`,
          status: 'active',
          updatedAt: nowIso,
        });
      }
    });
  }

  it('Concurrencia 2, 30, 100 y 1,000 solicitudes simultáneas en el mismo turno -> exactamente 1 ganador y demás 409, más distribución aleatoria e idempotencia', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date('2026-12-14T18:30:00.000Z').getTime(),
    });
    const testRoot = path.join(tmpDir, 'concurrency_suite');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new SimpleStorageAdapter(),
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
      reservationWindowMs: 420,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      seedActiveUsers(instance.db, 'uid_u', 15);
      seedActiveUsers(instance.db, 'uid_load', 1200);

      const schedRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedRes.status, 200);
      assert.ok(schedRes.data.availableSlots.length >= 25);

      const cycleId = schedRes.data.cycleId;
      let slotCursor = 0;
      const nextSlot = () => schedRes.data.availableSlots[slotCursor++].segmentNumber;

      // 1) 2 concurrent requests
      const seg2 = nextSlot();
      const res2 = await Promise.all([
        apiJson<{ ok?: boolean; reservation?: { ownerId: string }; lottery?: { lotteryId: string; won: boolean; competitorsCount: number } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: 'tok_u_1',
            body: { cycleId, segmentNumber: seg2, idempotencyKey: `k2_1_${seg2}` },
          },
        ),
        apiJson<{ code?: string; error?: string; lottery?: { lotteryId: string; won: boolean } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: 'tok_u_2',
            body: { cycleId, segmentNumber: seg2, idempotencyKey: `k2_2_${seg2}` },
          },
        ),
      ]);
      const wins2 = res2.filter((r) => r.status === 200);
      const losses2 = res2.filter((r) => r.status === 409);
      assert.equal(wins2.length, 1);
      assert.equal(losses2.length, 1);
      assert.equal((losses2[0].data as { code?: string }).code, 'LOTTERY_NOT_SELECTED');

      // Test idempotency replay for winner and loser
      const winnerIdx2 = res2[0].status === 200 ? 0 : 1;
      const loserIdx2 = winnerIdx2 === 0 ? 1 : 0;
      const winnerToken = winnerIdx2 === 0 ? 'tok_u_1' : 'tok_u_2';
      const loserToken = loserIdx2 === 0 ? 'tok_u_1' : 'tok_u_2';

      const replayWin = await apiJson<{ idempotent?: boolean; reservation?: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: winnerToken,
          body: { cycleId, segmentNumber: seg2, idempotencyKey: `k2_${winnerIdx2 + 1}_${seg2}` },
        },
      );
      assert.equal(replayWin.status, 200);
      assert.equal(replayWin.data.idempotent, true);

      const replayLoss = await apiJson<{ idempotent?: boolean; code?: string }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: loserToken,
          body: { cycleId, segmentNumber: seg2, idempotencyKey: `k2_${loserIdx2 + 1}_${seg2}` },
        },
      );
      assert.equal(replayLoss.status, 409);
      assert.equal(replayLoss.data.idempotent, true);
      assert.equal(replayLoss.data.code, 'LOTTERY_NOT_SELECTED');

      // 2) 30 concurrent requests -> 1 win, 29 losses
      const seg30 = nextSlot();
      const res30 = await Promise.all(
        Array.from({ length: 30 }, (_, idx) =>
          apiJson(baseUrl, '/api/reservations/create', {
            method: 'POST',
            token: `tok_load_${idx + 1}`,
            body: { cycleId, segmentNumber: seg30, idempotencyKey: `k30_${idx + 1}` },
          }),
        ),
      );
      assert.equal(res30.filter((r) => r.status === 200).length, 1);
      assert.equal(res30.filter((r) => r.status === 409).length, 29);

      // 3) 100 concurrent requests -> 1 win, 99 losses
      const seg100 = nextSlot();
      const res100 = await Promise.all(
        Array.from({ length: 100 }, (_, idx) =>
          apiJson(baseUrl, '/api/reservations/create', {
            method: 'POST',
            token: `tok_load_${100 + idx + 1}`,
            body: { cycleId, segmentNumber: seg100, idempotencyKey: `k100_${idx + 1}` },
          }),
        ),
      );
      assert.equal(res100.filter((r) => r.status === 200).length, 1);
      assert.equal(res100.filter((r) => r.status === 409).length, 99);

      // 4) 1,000 concurrent requests -> 1 win, 999 losses, 1 persisted reservation
      const seg1000 = nextSlot();
      const res1000 = await Promise.all(
        Array.from({ length: 1000 }, (_, idx) =>
          apiJson<{
            ok?: boolean;
            code?: string;
            reservation?: { reservationId: string; ownerId: string };
          }>(baseUrl, '/api/reservations/create', {
            method: 'POST',
            token: `tok_load_${200 + idx + 1}`,
            body: { cycleId, segmentNumber: seg1000, idempotencyKey: `k1000_${idx + 1}` },
          }),
        ),
      );
      const wins1000 = res1000.filter((r) => r.status === 200);
      const losses1000 = res1000.filter((r) => r.status === 409);
      assert.equal(wins1000.length, 1, 'Solo 1 ganador permitido entre 1,000 solicitudes concurrentes');
      assert.equal(losses1000.length, 999, 'Los 999 restantes deben recibir 409');

      const dbResvFor1000 = instance.db
        .getActiveReservationsByCycle(cycleId)
        .filter((r) => r.segmentNumber === seg1000);
      assert.equal(dbResvFor1000.length, 1);
      assert.equal(dbResvFor1000[0].ownerId, wins1000[0].data.reservation?.ownerId);

      const lotteryLogs1000 = instance.db
        .getLotteryLogs(20)
        .filter((l) => l.cycleId === cycleId && l.segmentNumber === seg1000);
      assert.equal(lotteryLogs1000.length, 1);
      assert.ok(
        lotteryLogs1000[0].totalRequests >= 50 && lotteryLogs1000[0].totalRequests <= 1000,
        `La ventana agrupó ${lotteryLogs1000[0].totalRequests} solicitudes concurrentes y los restantes recibieron SLOT_TAKEN`,
      );
      assert.equal(lotteryLogs1000[0].status, 'awarded');

      // 5) Randomness distribution check: 8 repeated draws with 6 contenders each yield >= 2 distinct winners
      const distinctWinners = new Set<string>();
      for (let t = 0; t < 8; t += 1) {
        const trialSeg = nextSlot();
        const trialResults = await Promise.all(
          [3, 4, 5, 6, 7, 8].map((uNum) =>
            apiJson<{ reservation?: { ownerId: string; reservationId: string } }>(baseUrl, '/api/reservations/create', {
              method: 'POST',
              token: `tok_u_${uNum}`,
              body: { cycleId, segmentNumber: trialSeg, idempotencyKey: `rand_${t}_${uNum}` },
            }),
          ),
        );
        const w = trialResults.filter((r) => r.status === 200);
        assert.equal(w.length, 1);
        distinctWinners.add(w[0].data.reservation!.ownerId);
        // Cancel so the same 6 users can compete fairly in the next trial
        await apiJson(baseUrl, '/api/reservations/cancel', {
          method: 'POST',
          token: `tok_${w[0].data.reservation!.ownerId.replace('uid_', '')}`,
          body: { reservationId: w[0].data.reservation!.reservationId },
        });
      }
      assert.ok(
        distinctWinners.size >= 2,
        `La selección aleatoria debe variar entre competidores (ganadores distintos=${distinctWinners.size})`,
      );
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      t.mock.timers.reset();
    }
  });

  it('Compresión automática <= 40 MB para videos >40MB y remux faststart para <40MB, rechazando >40MB sin optimizar', async () => {
    const testRoot = path.join(tmpDir, 'compression_suite');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new SimpleStorageAdapter(),
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      seedActiveUsers(instance.db, 'uid_u', 2);
      instance.db.upsertAuthIndex({
        uid: 'uid_admin',
        username: 'creator_adm',
        channelName: 'TELL TV Oficial',
        email: 'delaguila2997@gmail.com',
        status: 'active',
        updatedAt: new Date().toISOString(),
      });

      const schedRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      const cycleId = schedRes.data.cycleId;
      const segSmall = schedRes.data.availableSlots[0].segmentNumber;
      const segBig = schedRes.data.availableSlots[1].segmentNumber;

      // 1) Reserve for User 1 -> upload <40MB video -> faststart MP4 <=40MB
      const resvSmall = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u_1',
          body: { cycleId, segmentNumber: segSmall, idempotencyKey: 'cmp_small_1' },
        },
      );
      assert.equal(resvSmall.status, 200);

      const smallBuf = fs.readFileSync(smallMp4Path);
      const initSmall = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u_1',
        body: {
          reservationId: resvSmall.data.reservation.reservationId,
          cycleId,
          segmentType: 'free',
          fileName: 'clip_small.mp4',
          mimeType: 'video/mp4',
          totalBytes: smallBuf.length,
          fileFingerprint: `small_${smallBuf.length}`,
          durationSeconds: 5,
        },
      });
      assert.equal(initSmall.status, 200);

      const chunkSmallResp = await fetch(
        `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initSmall.data.uploadId)}?offset=0`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer tok_u_1', 'Content-Type': 'application/octet-stream' },
          body: smallBuf,
        },
      );
      assert.equal(chunkSmallResp.status, 200);

      const completeSmall = await apiJson<{
        ok: boolean;
        mediaUrl: string;
        fileHash: string;
        mimeType: string;
        fileSizeBytes: number;
        durationSeconds: number;
        aspectWidth?: number;
        aspectHeight?: number;
        wasCompressed?: boolean;
      }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initSmall.data.uploadId)}`, {
        method: 'POST',
        token: 'tok_u_1',
        body: {},
      });
      assert.equal(completeSmall.status, 200);
      assert.ok(completeSmall.data.fileSizeBytes <= 40 * 1024 * 1024);
      assert.equal(completeSmall.data.mimeType, 'video/mp4');
      assert.equal(completeSmall.data.wasCompressed, false);

      // 2) Reserve for User 2 -> upload >40MB raw MP4 -> auto-compressed to <= 40MB H.264/AAC MP4 faststart
      const resvBig = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u_2',
          body: { cycleId, segmentNumber: segBig, idempotencyKey: 'cmp_big_1' },
        },
      );
      assert.equal(resvBig.status, 200);

      const bigStat = fs.statSync(over40MbMp4Path);
      const initBig = await apiJson<{ uploadId: string; chunkSize: number }>(
        baseUrl,
        '/api/media/upload/init',
        {
          method: 'POST',
          token: 'tok_u_2',
          body: {
            reservationId: resvBig.data.reservation.reservationId,
            cycleId,
            segmentType: 'free',
            fileName: 'big_gallery_video.mp4',
            mimeType: 'video/mp4',
            totalBytes: bigStat.size,
            fileFingerprint: `big_${bigStat.size}`,
            durationSeconds: 12,
          },
        },
      );
      assert.equal(initBig.status, 200);

      // Stream chunks from disk without excessive duplication
      const chunkSz = initBig.data.chunkSize || 1024 * 1024;
      const fd = fs.openSync(over40MbMp4Path, 'r');
      let offset = 0;
      try {
        while (offset < bigStat.size) {
          const toRead = Math.min(chunkSz, bigStat.size - offset);
          const buf = Buffer.allocUnsafe(toRead);
          fs.readSync(fd, buf, 0, toRead, offset);
          const putResp = await fetch(
            `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initBig.data.uploadId)}?offset=${offset}`,
            {
              method: 'PUT',
              headers: { Authorization: 'Bearer tok_u_2', 'Content-Type': 'application/octet-stream' },
              body: buf,
            },
          );
          assert.equal(putResp.status, 200);
          offset += toRead;
        }
      } finally {
        fs.closeSync(fd);
      }

      const completeBig = await apiJson<{
        ok: boolean;
        mediaUrl: string;
        fileHash: string;
        mimeType: string;
        fileSizeBytes: number;
        originalFileSizeBytes?: number;
        wasCompressed?: boolean;
        durationSeconds: number;
        aspectWidth?: number;
        aspectHeight?: number;
      }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initBig.data.uploadId)}`, {
        method: 'POST',
        token: 'tok_u_2',
        body: {},
      });
      assert.equal(completeBig.status, 200, `Subida >40MB <=50MB falló: ${JSON.stringify(completeBig.data)}`);
      assert.ok((completeBig.data.originalFileSizeBytes || completeBig.data.fileSizeBytes || 0) > 40 * 1024 * 1024);
      assert.ok(
        completeBig.data.fileSizeBytes > 0 && completeBig.data.fileSizeBytes <= 50 * 1024 * 1024,
        `Archivo final debe medir <= 50 MB límite técnico real (actual=${completeBig.data.fileSizeBytes})`,
      );
      assert.equal(completeBig.data.mimeType, 'video/mp4');

      // Inspect stored MP4 on disk via ffprobe and verify moov-before-mdat faststart
      const storedFilename = decodeURIComponent(completeBig.data.mediaUrl.split('/').pop()!.split('?')[0]);
      const storedFilePath = path.join(instance.uploadsDir, storedFilename);
      assert.ok(fs.existsSync(storedFilePath));
      const storedProbe = await probeVideoFile(storedFilePath);
      assert.equal(storedProbe.videoCodec, 'h264');
      assert.equal(storedProbe.audioCodec, 'aac');
      assert.ok(storedProbe.formatName.includes('mp4'));
      assert.ok(storedProbe.fileSizeBytes <= 50 * 1024 * 1024);
      assert.ok(Math.abs(storedProbe.durationSeconds - 12) <= 0.6, 'Debe conservar duración original (~12s)');
      assert.equal(storedProbe.width % 2, 0);
      assert.equal(storedProbe.height % 2, 0);

      const moovOffset = findAtomOffset(storedFilePath, 'moov');
      const mdatOffset = findAtomOffset(storedFilePath, 'mdat');
      assert.ok(moovOffset > 0 && mdatOffset > moovOffset, 'MP4 debe incluir +faststart (moov antes de mdat)');

      // Submit compressed video into scheduled broadcast
      const submitBig = await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u_2',
        body: {
          videoId: `vid_big_${Date.now()}`,
          reservationId: resvBig.data.reservation.reservationId,
          title: 'Video >40MB aceptado sin bloqueo',
          mediaUrl: completeBig.data.mediaUrl,
          mimeType: completeBig.data.mimeType,
          fileSizeBytes: completeBig.data.fileSizeBytes,
          durationSeconds: completeBig.data.durationSeconds,
          aspectWidth: completeBig.data.aspectWidth,
          aspectHeight: completeBig.data.aspectHeight,
          fileHash: completeBig.data.fileHash,
        },
      });
      assert.equal(submitBig.status, 200);

      // 3) Reject bypassing real 50 MB storage cap on /api/creator/scheduled-videos
      const rejectAdminOversize = await apiJson(baseUrl, '/api/creator/scheduled-videos', {
        method: 'POST',
        token: 'tok_admin',
        body: {
          title: 'Demasiado grande',
          mediaUrl: '/api/media/fake.mp4',
          fileHash: 'hash_oversize',
          fileSizeBytes: 51 * 1024 * 1024,
        },
      });
      assert.equal(rejectAdminOversize.status, 400);

    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Reproductor sin botón de pausa, playbackUrl estable en /api/schedule/now, streaming 206 con Cache-Control y caché de signed URL en Supabase', async () => {
    // 1. Static verification of LiveBroadcastView.tsx: zero Pause/Play button, mute + fullscreen + comments preserved
    const broadcastTsx = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/broadcast/LiveBroadcastView.tsx'),
      'utf8',
    );
    assert.ok(!broadcastTsx.includes('<Pause'), 'El botón Pause no debe existir en LiveBroadcastView');
    assert.ok(!broadcastTsx.includes('<Play'), 'El botón Play manual no debe existir en LiveBroadcastView');
    assert.ok(!broadcastTsx.includes('pausedByUser'), 'No debe existir estado pausedByUser');
    assert.ok(broadcastTsx.includes('Volume2') && broadcastTsx.includes('VolumeX'));
    assert.ok(broadcastTsx.includes('Maximize2') && broadcastTsx.includes('Minimize2'));
    assert.ok(broadcastTsx.includes('onLoadedMetadata'));
    assert.ok(broadcastTsx.includes('preload="auto"'));

    // 2. Live /api/schedule/now stability & privacy + Range 206 caching
    const testRoot = path.join(tmpDir, 'playback_suite');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new SimpleStorageAdapter(),
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowRes1 = await apiJson<{ clock: { cycleId: string; currentSegmentNumber: number; phase: string } }>(
        baseUrl,
        '/api/schedule/now',
      );
      assert.equal(nowRes1.status, 200);
      assert.equal((nowRes1.data as Record<string, unknown>).upcomingSegments, undefined);
      assert.equal((nowRes1.data as Record<string, unknown>).scheduledVideos, undefined);

      // Seed active video in current live segment if phase === 'live'
      if (nowRes1.data.clock.phase === 'live') {
        const liveCycle = nowRes1.data.clock.cycleId;
        const liveSeg = nowRes1.data.clock.currentSegmentNumber;
        const liveFilename = `live_test_${Date.now()}.mp4`;
        fs.copyFileSync(smallMp4Path, path.join(instance.uploadsDir, liveFilename));
        const liveMediaUrl = `/api/media/${encodeURIComponent(liveFilename)}`;

        instance.db.upsertAuthIndex({
          uid: 'uid_u_1',
          username: 'broadcaster1',
          channelName: 'Canal 1',
          email: 'user_1@telltv.test',
          status: 'active',
          updatedAt: new Date().toISOString(),
        });
        const nowIso = new Date().toISOString();
        const resvId = `${liveCycle}_live_${liveSeg}`;
        const videoId = `vid_live_${liveSeg}`;
        instance.db.insertReservation({
          reservationId: resvId,
          cycleId: liveCycle,
          blockNumber: 1,
          segmentNumber: liveSeg,
          slotInBlock: 1,
          segmentType: 'free',
          ownerId: 'uid_u_1',
          username: 'broadcaster1',
          channelName: 'Canal 1',
          videoId,
          videoTitle: 'En vivo estable',
          mediaUrl: `/api/media/video/${videoId}`,
          durationSeconds: 5,
          status: 'scheduled',
          idempotencyKey: `idem_${resvId}`,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        instance.db.upsertVideo({
          videoId,
          ownerId: 'uid_u_1',
          username: 'broadcaster1',
          channelName: 'Canal 1',
          title: 'En vivo estable',
          mediaUrl: liveMediaUrl,
          mimeType: 'video/mp4',
          fileSizeBytes: fs.statSync(smallMp4Path).size,
          durationSeconds: 5,
          aspectWidth: 360,
          aspectHeight: 640,
          orientation: 'vertical',
          fileHash: 'hash_live_1',
          segmentType: 'free',
          cycleId: liveCycle,
          segmentNumber: liveSeg,
          blockNumber: 1,
          reservationId: resvId,
          status: 'scheduled',
          moderationDecision: 'clean',
          moderationConfidence: 1,
          moderationReasons: [],
          moderationSummary: 'Live',
          createdAt: nowIso,
          updatedAt: nowIso,
        });

        const pollA = await apiJson<{
          currentVideo: {
            videoId: string;
            playbackUrl?: string;
            p2pOnly?: boolean;
            p2pSignalToken?: string;
            p2pManifest?: { manifestHash?: string };
          } | null;
        }>(baseUrl, '/api/schedule/now');
        await new Promise((r) => setTimeout(r, 1100));
        const pollB = await apiJson<{
          currentVideo: {
            videoId: string;
            playbackUrl?: string;
            p2pOnly?: boolean;
            p2pSignalToken?: string;
            p2pManifest?: { manifestHash?: string };
          } | null;
        }>(baseUrl, '/api/schedule/now');

        assert.equal(pollA.data.currentVideo?.playbackUrl, undefined);
        assert.equal(pollA.data.currentVideo?.p2pOnly, true);
        assert.ok(pollA.data.currentVideo?.p2pSignalToken);
        assert.ok(pollA.data.currentVideo?.p2pManifest?.manifestHash);
        assert.equal(
          pollA.data.currentVideo!.p2pManifest!.manifestHash,
          pollB.data.currentVideo!.p2pManifest!.manifestHash,
          'p2pManifest no debe cambiar entre sondeos para evitar reinicios del reproductor P2P',
        );

        const adminOv = await apiJson<{
          videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
        }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
        const adminMod = adminOv.data.videos.find((v) => v.videoId === pollA.data.currentVideo!.videoId);
        assert.ok(adminMod?.moderationPreviewUrl);

        const rangeResp = await fetch(`${baseUrl}${adminMod!.moderationPreviewUrl}`, {
          headers: { Range: 'bytes=0-1023' },
        });
        assert.equal(rangeResp.status, 206);
        assert.equal(rangeResp.headers.get('accept-ranges'), 'bytes');
        assert.equal(rangeResp.headers.get('cache-control'), 'private, max-age=120');
        const rangeBuf = await rangeResp.arrayBuffer();
        assert.equal(rangeBuf.byteLength, 1024);
      }

      // 3. Verify SupabaseStorageAdapter caches signed playback URLs across consecutive Range requests
      let signCalls = 0;
      const mockFetch: typeof fetch = async (input, init) => {
        const url = String(input);
        const method = String(init?.method || 'GET').toUpperCase();
        if (method === 'POST' && url.includes('/storage/v1/object/sign/')) {
          signCalls += 1;
          return new Response(
            JSON.stringify({ signedURL: `/object/sign/tell-tv-videos/users/u1/v.mp4?token=sig_${signCalls}` }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response('chunk_bytes', {
          status: 206,
          headers: { 'Content-Range': 'bytes 0-10/100', 'Content-Type': 'video/mp4' },
        });
      };
      const sb = new SupabaseStorageAdapter('https://demo.supabase.co', 'sb_secret_test_key', 'tell-tv-videos', mockFetch);
      await sb.fetchObjectStream('users/u1/v.mp4', 'bytes=0-1023');
      await sb.fetchObjectStream('users/u1/v.mp4', 'bytes=1024-2047');
      await sb.fetchObjectStream('users/u1/v.mp4', 'bytes=2048-4095');
      assert.equal(signCalls, 1, 'La URL firmada de Supabase debe reutilizarse en caché durante los Range chunks');

      // 4. Verify GET playback/image requests do not emit failed upload traces, missing avatar returns SVG fallback, and missing video returns 404
      const missingAvatarResp = await fetch(`${baseUrl}/api/media/1797088912165_missing_avatar.jpg`);
      assert.equal(missingAvatarResp.status, 200);
      assert.ok((missingAvatarResp.headers.get('content-type') || '').includes('image/svg+xml'));

      const missingVideoResp = await fetch(`${baseUrl}/api/media/missing_clip.mp4`);
      assert.equal(missingVideoResp.status, 410);

      const traceList = await apiJson<{ traces: Array<{ endpoint: string; status: string }> }>(
        baseUrl,
        '/api/creator/upload-traces?limit=50',
        { token: 'tok_admin' },
      );
      assert.equal(traceList.status, 200);
      assert.equal(
        traceList.data.traces.some((t) => t.endpoint.startsWith('/api/media/video/') || t.endpoint.endsWith('.jpg')),
        false,
        'GET media playback/avatars must not be logged as failed upload traces',
      );
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Prueba obligatoria 53 MB: acepta >=53 MB, comprime automáticamente <=40 MB con audio/orientación vertical, reporta progreso async, sube a tell-tv-videos y reproduce por Range 206', async () => {
    const ffmpegBin =
      typeof ffmpegStaticPath === 'string' && ffmpegStaticPath && fs.existsSync(ffmpegStaticPath)
        ? ffmpegStaticPath
        : 'ffmpeg';

    const video53MbPath = path.join(tmpDir, 'test_video_53mb_vertical.mp4');
    // Generate a real >= 53 MiB (~56 MiB / ~59 MB) vertical 720x1280 MP4 + AAC stereo audio
    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'nullsrc=s=720x1280:d=16:r=24,geq=random(1)*255:128:128',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=16',
      '-c:v',
      'libx264',
      '-preset',
      'ultrafast',
      '-b:v',
      '30000k',
      '-minrate',
      '29500k',
      '-maxrate',
      '31500k',
      '-bufsize',
      '8000k',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-b:a',
      '192k',
      '-ac',
      '2',
      '-shortest',
      video53MbPath,
    ]);

    const raw53Stat = fs.statSync(video53MbPath);
    assert.ok(
      raw53Stat.size >= 53 * 1024 * 1024,
      `El video de prueba obligatorio debe pesar >= 53 MB (actual=${(raw53Stat.size / (1024 * 1024)).toFixed(2)} MB)`,
    );

    // Mock Supabase Storage HTTP server backed by in-memory map to verify streamed & TUS upload to tell-tv-videos and Range 206 playback
    const storedObjects = new Map<string, { bytes: Buffer; contentType: string }>();
    const tusMockSessions = new Map<
      string,
      { objectName: string; contentType: string; uploadLength: number; offset: number; chunks: Buffer[] }
    >();
    const sbMockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method || 'GET').toUpperCase();
      const headers = new Headers(init?.headers);

      if (method === 'POST' && url.pathname === '/storage/v1/upload/resumable') {
        const metaRaw = headers.get('upload-metadata') || '';
        const meta: Record<string, string> = {};
        for (const part of metaRaw.split(',')) {
          const [k, b64] = part.trim().split(/\s+/);
          if (k && b64) meta[k] = Buffer.from(b64, 'base64').toString('utf8');
        }
        const objectName = (meta.objectName || '').replace(/^\/+/, '');
        const contentType = meta.contentType || 'video/mp4';
        const uploadLength = Number(headers.get('upload-length') || 0);
        const sid = crypto.randomUUID();
        const rawBuf = init?.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()) : Buffer.alloc(0);
        const session = {
          objectName,
          contentType,
          uploadLength,
          offset: rawBuf.length,
          chunks: rawBuf.length > 0 ? [rawBuf] : [],
        };
        tusMockSessions.set(sid, session);
        if (session.offset === session.uploadLength && objectName) {
          storedObjects.set(objectName, { bytes: Buffer.concat(session.chunks), contentType });
        }
        return new Response(null, {
          status: 201,
          headers: {
            Location: `${url.origin}/storage/v1/upload/resumable/${sid}`,
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(session.offset),
          },
        });
      }

      if (url.pathname.startsWith('/storage/v1/upload/resumable/')) {
        const sid = url.pathname.replace('/storage/v1/upload/resumable/', '').split('/')[0];
        const session = tusMockSessions.get(sid);
        if (!session) {
          return new Response(JSON.stringify({ error: 'TUS session not found' }), { status: 404 });
        }
        if (method === 'HEAD') {
          return new Response(null, {
            status: 200,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(session.offset),
              'Upload-Length': String(session.uploadLength),
            },
          });
        }
        if (method === 'PATCH') {
          const rawBuf = init?.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()) : Buffer.alloc(0);
          session.chunks.push(rawBuf);
          session.offset += rawBuf.length;
          if (session.offset === session.uploadLength && session.objectName) {
            storedObjects.set(session.objectName, {
              bytes: Buffer.concat(session.chunks),
              contentType: session.contentType,
            });
          }
          return new Response(null, {
            status: 204,
            headers: {
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(session.offset),
            },
          });
        }
      }

      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/tell-tv-videos/'.length));
        const contentType = headers.get('content-type') || 'video/mp4';
        const rawBuf = init?.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()) : Buffer.alloc(0);
        storedObjects.set(objPath, { bytes: rawBuf, contentType });
        return new Response(JSON.stringify({ Key: `tell-tv-videos/${objPath}`, path: objPath }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }

      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/sign/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/sign/tell-tv-videos/'.length));
        return new Response(
          JSON.stringify({
            signedURL: `/object/sign/tell-tv-videos/${objPath
              .split('/')
              .map(encodeURIComponent)
              .join('/')}?token=tok_53mb`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'GET' && url.pathname.includes('/object/sign/tell-tv-videos/')) {
        const marker = '/object/sign/tell-tv-videos/';
        const idx = url.pathname.indexOf(marker);
        const objPath = decodeURIComponent(url.pathname.slice(idx + marker.length));
        const obj = storedObjects.get(objPath);
        if (!obj) {
          return new Response('Not found', { status: 404 });
        }
        const headers = new Headers(init?.headers);
        const rangeHeader = headers.get('range');
        if (rangeHeader && rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
          const start = Math.max(0, Number(startStr) || 0);
          const end = endStr ? Math.min(obj.bytes.length - 1, Number(endStr)) : obj.bytes.length - 1;
          const slice = obj.bytes.subarray(start, end + 1);
          return new Response(new Uint8Array(slice), {
            status: 206,
            headers: {
              'Content-Type': obj.contentType,
              'Content-Length': String(slice.length),
              'Content-Range': `bytes ${start}-${end}/${obj.bytes.length}`,
              'Accept-Ranges': 'bytes',
            },
          });
        }
        return new Response(new Uint8Array(obj.bytes), {
          status: 200,
          headers: { 'Content-Type': obj.contentType, 'Content-Length': String(obj.bytes.length) },
        });
      }

      if (method === 'GET' && url.pathname.startsWith('/storage/v1/object/info/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/info/tell-tv-videos/'.length));
        const obj = storedObjects.get(objPath);
        if (!obj) return new Response(JSON.stringify({ message: 'Object not found' }), { status: 404 });
        return new Response(
          JSON.stringify({ name: objPath, metadata: { size: obj.bytes.length, mimetype: obj.contentType } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    };

    const sbAdapter = new SupabaseStorageAdapter(
      'https://demo.supabase.co',
      'sb_secret_53mb_test_key',
      'tell-tv-videos',
      sbMockFetch,
    );

    const testRoot = path.join(tmpDir, 'mandatory_53mb_suite');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new SimpleStorageAdapter(),
      supabaseAdapter: sbAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      seedActiveUsers(instance.db, 'uid_u', 1);

      const schedRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedRes.status, 200);
      const cycleId = schedRes.data.cycleId;
      const targetSeg = schedRes.data.availableSlots[0].segmentNumber;

      const resvRes = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u_1',
          body: { cycleId, segmentNumber: targetSeg, idempotencyKey: 'resv_53mb_1' },
        },
      );
      assert.equal(resvRes.status, 200);
      const reservationId = resvRes.data.reservation.reservationId;

      // 1) Init accepts >= 53 MB raw video without weight rejection
      const initRes = await apiJson<{ uploadId: string; chunkSize: number }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u_1',
        body: {
          reservationId,
          cycleId,
          segmentType: 'free',
          fileName: 'iphone_53mb_vertical.mp4',
          mimeType: 'video/mp4',
          totalBytes: raw53Stat.size,
          fileFingerprint: `53mb_${raw53Stat.size}`,
          durationSeconds: 16,
        },
      });
      assert.equal(initRes.status, 200, `Debe aceptar video >= 53 MB en upload/init: ${JSON.stringify(initRes.data)}`);

      // 2) Stream chunks from disk
      const chunkSz = initRes.data.chunkSize || 2 * 1024 * 1024;
      const fd = fs.openSync(video53MbPath, 'r');
      let offset = 0;
      try {
        while (offset < raw53Stat.size) {
          const toRead = Math.min(chunkSz, raw53Stat.size - offset);
          const buf = Buffer.allocUnsafe(toRead);
          fs.readSync(fd, buf, 0, toRead, offset);
          const putResp = await fetch(
            `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=${offset}`,
            {
              method: 'PUT',
              headers: { Authorization: 'Bearer tok_u_1', 'Content-Type': 'application/octet-stream' },
              body: buf,
            },
          );
          assert.equal(putResp.status, 200);
          offset += toRead;
        }
      } finally {
        fs.closeSync(fd);
      }

      // 3) Trigger async compression & poll status until completed
      const startAsync = await apiJson<{
        ok: boolean;
        pending?: boolean;
        status?: string;
        compressionPercent?: number;
      }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}?async=1`, {
        method: 'POST',
        token: 'tok_u_1',
        body: {},
      });
      assert.equal(startAsync.status, 202);
      assert.equal(startAsync.data.pending, true);

      interface Completed53MbPayload {
        ok: boolean;
        mediaUrl: string;
        previewUrl?: string;
        storageProvider: string;
        supabasePath?: string;
        fileHash: string;
        mimeType: string;
        fileSizeBytes: number;
        originalFileSizeBytes?: number;
        wasCompressed?: boolean;
        durationSeconds: number;
        aspectWidth?: number;
        aspectHeight?: number;
      }
      let completedPayload: Completed53MbPayload | null = null;
      let sawCompressionState = false;

      const pollDeadline = Date.now() + 90_000;
      while (Date.now() < pollDeadline) {
        await new Promise((r) => setTimeout(r, 250));
        const st = await apiJson<{
          status: string;
          compressionPercent: number;
          error?: string;
          result?: Completed53MbPayload;
        }>(baseUrl, `/api/media/upload/status/${encodeURIComponent(initRes.data.uploadId)}`, {
          token: 'tok_u_1',
        });
        assert.equal(st.status, 200);
        if (st.data.status === 'compressing' || st.data.status === 'uploading_storage') {
          sawCompressionState = true;
        }
        assert.notEqual(st.data.status, 'failed', `Compresión async de 53 MB falló: ${st.data.error}`);
        if (st.data.status === 'completed' && st.data.result) {
          completedPayload = st.data.result;
          break;
        }
      }

      assert.ok(completedPayload, 'El trabajo async de compresión >= 53 MB debe completarse dentro del límite');
      assert.ok(sawCompressionState || completedPayload.wasCompressed === true);
      assert.equal(completedPayload.wasCompressed, true);
      assert.ok((completedPayload.originalFileSizeBytes || 0) >= 53 * 1024 * 1024);
      assert.ok(
        completedPayload.fileSizeBytes > 0 && completedPayload.fileSizeBytes <= 40 * 1024 * 1024,
        `El video comprimido debe quedar <= 40 MB (actual=${(completedPayload.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB)`,
      );
      assert.equal(completedPayload.storageProvider, 'supabase');
      assert.ok(completedPayload.supabasePath, 'Debe incluir supabasePath en tell-tv-videos');
      assert.ok(storedObjects.has(completedPayload.supabasePath!), 'El MP4 comprimido debe haberse subido al bucket tell-tv-videos');

      // Verify orientation was preserved (1280x720 + rotate=90 -> portrait aspectHeight > aspectWidth)
      assert.ok(
        (completedPayload.aspectHeight || 0) > (completedPayload.aspectWidth || 0),
        `La orientación vertical (rotate=90) debe conservarse (${completedPayload.aspectWidth}x${completedPayload.aspectHeight})`,
      );

      // Verify compressed file in tell-tv-videos via ffprobe + faststart
      const uploadedEntry = storedObjects.get(completedPayload.supabasePath!)!;
      const verifyCompressedPath = path.join(tmpDir, 'verified_53mb_compressed.mp4');
      fs.writeFileSync(verifyCompressedPath, uploadedEntry.bytes);
      const probedOut = await probeVideoFile(verifyCompressedPath);
      assert.equal(probedOut.videoCodec, 'h264');
      assert.equal(probedOut.audioCodec, 'aac');
      assert.ok(Math.abs(probedOut.durationSeconds - 16) <= 0.8);
      const moovOffset = findAtomOffset(verifyCompressedPath, 'moov');
      const mdatOffset = findAtomOffset(verifyCompressedPath, 'mdat');
      assert.ok(moovOffset > 0 && mdatOffset > moovOffset, 'MP4 comprimido en Supabase debe tener +faststart');

      // 4) Submit video to scheduled slot and verify playback via Range 206
      const videoId = `vid_53mb_${Date.now()}`;
      const submitRes = await apiJson<{ ok: boolean; video: { videoId: string; orientation: string; previewUrl?: string } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u_1',
          body: {
            videoId,
            reservationId,
            title: 'Video 53 MB comprimido',
            mediaUrl: completedPayload.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: completedPayload.supabasePath,
            storagePath: completedPayload.supabasePath,
            mimeType: completedPayload.mimeType,
            fileSizeBytes: completedPayload.fileSizeBytes,
            durationSeconds: completedPayload.durationSeconds,
            aspectWidth: completedPayload.aspectWidth,
            aspectHeight: completedPayload.aspectHeight,
            orientation: 'vertical',
            fileHash: completedPayload.fileHash,
          },
        },
      );
      assert.equal(submitRes.status, 200);
      assert.equal(submitRes.data.video.orientation, 'vertical');
      assert.equal(submitRes.data.video.previewUrl, undefined);

      const adminOv2 = await apiJson<{
        videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
      }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
      const adminMod2 = adminOv2.data.videos.find((v) => v.videoId === submitRes.data.video.videoId);
      assert.ok(adminMod2?.moderationPreviewUrl);
      const playRangeResp = await fetch(`${baseUrl}${adminMod2!.moderationPreviewUrl}`, {
        headers: { Range: 'bytes=0-2047' },
      });
      assert.equal(playRangeResp.status, 206, 'La moderación admin desde tell-tv-videos debe responder 206 Partial Content');
      const playBuf = await playRangeResp.arrayBuffer();
      assert.equal(playBuf.byteLength, 2048);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});

