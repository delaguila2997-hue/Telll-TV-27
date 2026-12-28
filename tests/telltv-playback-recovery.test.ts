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
import {
  normalizeSupabaseObjectPath,
  SupabaseStorageAdapter,
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
} from '../server-storage.ts';
import type { ReservationRecord, ServerVideoRecord } from '../server-db.ts';

class InMemoryBaseStorage implements StorageObjectAdapter {
  public objects = new Map<string, Buffer>();
  public async deleteObject(storagePath: string): Promise<void> {
    this.objects.delete(storagePath.replace(/^\/+/, ''));
  }
  public async objectExists(storagePath: string): Promise<boolean> {
    return this.objects.has(storagePath.replace(/^\/+/, ''));
  }
  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    const buf = this.objects.get(storagePath.replace(/^\/+/, ''));
    return buf ? { sizeBytes: buf.length, contentType: 'video/mp4' } : null;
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

describe('TELL TV — Diagnóstico y Reparación Completa de Reproducción desde tell-tv-videos', () => {
  let tmpDir = '';
  let tenBitHigh10Path = '';
  let verticalVideoPath = '';
  let horizontalVideoPath = '';

  const ffmpegBin =
    typeof ffmpegStaticPath === 'string' && ffmpegStaticPath && fs.existsSync(ffmpegStaticPath)
      ? ffmpegStaticPath
      : 'ffmpeg';

  const verifyTokenOverride = async (token: string): Promise<VerifiedFirebaseUser> => {
    if (token === 'tok_admin') {
      return {
        uid: 'uid_admin',
        email: 'delaguila2997@gmail.com',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    if (token === 'tok_user_1') {
      return {
        uid: 'uid_creator_1',
        email: 'creator1@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    if (token === 'tok_user_2') {
      return {
        uid: 'uid_creator_2',
        email: 'creator2@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    throw new Error('Token inválido');
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-playback-fix-'));
    tenBitHigh10Path = path.join(tmpDir, 'incompatible_10bit_high10.mp4');
    verticalVideoPath = path.join(tmpDir, 'vertical_9_16.mp4');
    horizontalVideoPath = path.join(tmpDir, 'horizontal_16_9.mp4');

    // 1. Small (< 40 MB) 10-bit H.264 High 10 video that browsers cannot decode if copied raw
    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=360x640:d=4:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=4',
      '-c:v',
      'libx264',
      '-profile:v',
      'high10',
      '-pix_fmt',
      'yuv420p10le',
      '-c:a',
      'aac',
      '-shortest',
      tenBitHigh10Path,
    ]);

    // 2. Vertical 9:16 video
    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=720x1280:d=5:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=520:duration=5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      verticalVideoPath,
    ]);

    // 3. Horizontal 16:9 video
    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=1280x720:d=5:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:duration=5',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      horizontalVideoPath,
    ]);
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Detecta correctamente metadata de H.264 10-bit con ffprobe sin recompresión del servidor', async () => {
    const rawProbe = await probeVideoFile(tenBitHigh10Path);
    assert.equal(rawProbe.videoCodec, 'h264');
    assert.equal(rawProbe.videoPixFmt, 'yuv420p10le');
    assert.equal(rawProbe.videoProfile, 'high 10');
  });

  it('Flujo E2E completo (vertical y horizontal): FFmpeg -> tell-tv-videos -> Firestore/SQLite -> HEAD / GET 200 / Range 206 / 416 y turno en vivo programado', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date('2026-12-14T18:30:00.000Z').getTime(), // 12:30 PM GT (live phase, segment 9)
    });

    const storedObjects = new Map<string, { bytes: Buffer; contentType: string }>();
    const firestoreVideos = new Map<string, { video: ServerVideoRecord; bucket?: string }>();
    const firestoreReservations = new Map<string, ReservationRecord>();

    const mockIdentityAdapter: AccountIdentityAdapter = {
      deleteAuthUser: async () => {},
      authUserExists: async () => false,
      deleteFirestoreUserTree: async () => {},
      firestoreUserExists: async () => false,
      deleteFirestoreUsername: async () => {},
      firestoreUsernameExists: async () => false,
      syncFirestoreVideoMetadata: async (video, supabaseBucket) => {
        firestoreVideos.set(video.videoId, { video, bucket: supabaseBucket });
      },
      syncFirestoreReservation: async (resv) => {
        firestoreReservations.set(resv.reservationId, resv);
      },
    };

    const sbMockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method || 'GET').toUpperCase();

      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/tell-tv-videos/'.length));
        const rawBuf = init?.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()) : Buffer.alloc(0);
        // Simulate upstream returning generic octet-stream to verify Express normalizes Content-Type -> video/mp4
        storedObjects.set(objPath, { bytes: rawBuf, contentType: 'application/octet-stream' });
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
              .join('/')}?token=signed_ok`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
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

      if ((method === 'GET' || method === 'HEAD') && url.pathname.includes('/object/sign/tell-tv-videos/')) {
        const marker = '/object/sign/tell-tv-videos/';
        const idx = url.pathname.indexOf(marker);
        const objPath = decodeURIComponent(url.pathname.slice(idx + marker.length));
        const obj = storedObjects.get(objPath);
        if (!obj) return new Response('Not Found', { status: 404 });

        const reqHeaders = new Headers(init?.headers);
        const rangeHeader = reqHeaders.get('range');
        if (rangeHeader && rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
          const start = Number(startStr || 0);
          const end = endStr ? Math.min(obj.bytes.length - 1, Number(endStr)) : obj.bytes.length - 1;
          if (!Number.isFinite(start) || start >= obj.bytes.length || start > end) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${obj.bytes.length}` },
            });
          }
          const slice = obj.bytes.subarray(start, end + 1);
          return new Response(method === 'HEAD' ? null : new Uint8Array(slice), {
            status: 206,
            headers: {
              'Content-Type': obj.contentType,
              'Content-Length': String(slice.length),
              'Content-Range': `bytes ${start}-${end}/${obj.bytes.length}`,
              'Accept-Ranges': 'bytes',
              ETag: `"etag_${obj.bytes.length}"`,
            },
          });
        }

        return new Response(method === 'HEAD' ? null : new Uint8Array(obj.bytes), {
          status: 200,
          headers: {
            'Content-Type': obj.contentType,
            'Content-Length': String(obj.bytes.length),
            'Accept-Ranges': 'bytes',
            ETag: `"etag_${obj.bytes.length}"`,
          },
        });
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const sbAdapter = new SupabaseStorageAdapter(
      'https://demo.supabase.co',
      'sb_secret_playback_test',
      'tell-tv-videos',
      sbMockFetch,
    );

    const testRoot = path.join(tmpDir, 'e2e_playback_root');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new InMemoryBaseStorage(),
      supabaseAdapter: sbAdapter,
      identityAdapter: mockIdentityAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        email: 'creator1@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });
      instance.db.upsertAuthIndex({
        uid: 'uid_creator_2',
        username: 'creator2',
        channelName: 'channelcreator2',
        email: 'creator2@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });

      const schedResp = await fetch(`${baseUrl}/api/schedule/today`);
      const schedData = (await schedResp.json()) as {
        clock: { cycleId: string; currentSegmentNumber: number; phase: string };
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      };
      assert.equal(schedResp.status, 200);
      assert.equal(schedData.clock.phase, 'live');
      assert.ok(schedData.availableSlots.length >= 2);

      const uploadAndVerifySlot = async (
        token: string,
        fixturePath: string,
        slotNumber: number,
        expectedOrientation: 'vertical' | 'horizontal',
        idem: string,
      ) => {
        const resvResp = await fetch(`${baseUrl}/api/reservations/create`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            cycleId: schedData.cycleId,
            segmentNumber: slotNumber,
            idempotencyKey: idem,
          }),
        });
        assert.equal(resvResp.status, 200);
        const resvJson = (await resvResp.json()) as { reservation: { reservationId: string } };
        const reservationId = resvJson.reservation.reservationId;

        const rawBytes = fs.readFileSync(fixturePath);
        const initResp = await fetch(`${baseUrl}/api/media/upload/init`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            reservationId,
            cycleId: schedData.cycleId,
            segmentType: 'free',
            fileName: path.basename(fixturePath),
            mimeType: 'video/mp4',
            totalBytes: rawBytes.length,
            fileFingerprint: `fp_${idem}_${rawBytes.length}`,
            durationSeconds: 5,
          }),
        });
        assert.equal(initResp.status, 200);
        const { uploadId } = (await initResp.json()) as { uploadId: string };

        const putResp = await fetch(
          `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(uploadId)}?offset=0`,
          {
            method: 'PUT',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/octet-stream',
            },
            body: rawBytes,
          },
        );
        assert.equal(putResp.status, 200);

        const completeResp = await fetch(
          `${baseUrl}/api/media/upload/complete/${encodeURIComponent(uploadId)}`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${token}`,
              'Content-Type': 'application/json',
            },
            body: '{}',
          },
        );
        assert.equal(completeResp.status, 200);
        const completed = (await completeResp.json()) as {
          mediaUrl: string;
          supabasePath: string;
          fileHash: string;
          mimeType: string;
          fileSizeBytes: number;
          durationSeconds: number;
          aspectWidth: number;
          aspectHeight: number;
        };

        assert.ok(completed.supabasePath);
        assert.ok(storedObjects.has(completed.supabasePath), 'El MP4 debe existir en tell-tv-videos');

        const videoId = `vid_e2e_${slotNumber}_${Date.now()}`;
        const submitResp = await fetch(`${baseUrl}/api/videos/submit`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            videoId,
            reservationId,
            title: `Video ${expectedOrientation}`,
            mediaUrl: completed.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: completed.supabasePath,
            storagePath: completed.supabasePath,
            mimeType: completed.mimeType,
            fileSizeBytes: completed.fileSizeBytes,
            durationSeconds: completed.durationSeconds,
            aspectWidth: completed.aspectWidth,
            aspectHeight: completed.aspectHeight,
            orientation: expectedOrientation,
            fileHash: completed.fileHash,
            p2pManifest: (completed as { p2pManifest?: unknown }).p2pManifest,
          }),
        });
        assert.equal(submitResp.status, 200);
        const submitted = (await submitResp.json()) as {
          video: {
            videoId: string;
            playbackUrl?: string;
            p2pOnly?: boolean;
            p2pManifest?: unknown;
            supabasePath: string;
            orientation: string;
          };
        };
        assert.equal(submitted.video.orientation, expectedOrientation);
        assert.equal(submitted.video.playbackUrl, undefined);
        assert.equal(submitted.video.p2pOnly, true);
        assert.ok(submitted.video.p2pManifest);

        // Verify Firestore and SQLite saved exact tell-tv-videos reference
        const fsSaved = firestoreVideos.get(videoId);
        assert.ok(fsSaved, 'Firestore debe guardar la referencia exacta del video');
        assert.equal(fsSaved.bucket, 'tell-tv-videos');
        assert.equal(fsSaved.video.supabasePath, completed.supabasePath);
        assert.equal(fsSaved.video.mediaUrl, completed.mediaUrl);
        assert.equal(fsSaved.video.storageProvider, 'supabase');
        const dbSaved = instance.db.getVideoById(videoId);
        assert.equal(dbSaved?.supabasePath, completed.supabasePath);

        const storedEntry = storedObjects.get(completed.supabasePath)!;

        // Viewer HTTP endpoint disabled (410 Gone)
        const viewerHttpGone = await fetch(`${baseUrl}/api/media/video/${encodeURIComponent(videoId)}`);
        assert.equal(viewerHttpGone.status, 410);

        const modUrl = `/api/creator/moderation-media/${encodeURIComponent(videoId)}`;
        const adminHeaders = { Authorization: 'Bearer tok_admin' };

        // HEAD check: 200 + empty body + Content-Type: video/mp4 + Accept-Ranges: bytes
        const headResp = await fetch(`${baseUrl}${modUrl}`, { method: 'HEAD', headers: adminHeaders });
        assert.equal(headResp.status, 200);
        assert.equal(headResp.headers.get('content-type'), 'video/mp4');
        assert.equal(headResp.headers.get('accept-ranges'), 'bytes');
        assert.equal(Number(headResp.headers.get('content-length')), storedEntry.bytes.length);
        assert.equal((await headResp.arrayBuffer()).byteLength, 0);

        // GET 200 full body + byte-exact SHA-256 + ffprobe playable check
        const fullResp = await fetch(`${baseUrl}${modUrl}`, { headers: adminHeaders });
        assert.equal(fullResp.status, 200);
        assert.equal(fullResp.headers.get('content-type'), 'video/mp4');
        const fullBuf = Buffer.from(await fullResp.arrayBuffer());
        assert.equal(fullBuf.length, storedEntry.bytes.length);
        assert.equal(
          crypto.createHash('sha256').update(fullBuf).digest('hex'),
          crypto.createHash('sha256').update(storedEntry.bytes).digest('hex'),
        );
        const downloadedProbePath = path.join(tmpDir, `downloaded_${expectedOrientation}.mp4`);
        fs.writeFileSync(downloadedProbePath, fullBuf);
        const dlProbe = await probeVideoFile(downloadedProbePath);
        assert.equal(dlProbe.videoCodec, 'h264');
        assert.equal(dlProbe.audioCodec, 'aac');
        assert.ok(dlProbe.durationSeconds >= 4.5);

        // HTTP Range 206 Partial Content (bytes=0-16383 and open-ended bytes=16384-)
        const range1 = await fetch(`${baseUrl}${modUrl}`, {
          headers: { ...adminHeaders, Range: 'bytes=0-16383' },
        });
        assert.equal(range1.status, 206);
        assert.equal(range1.headers.get('content-type'), 'video/mp4');
        assert.equal(range1.headers.get('accept-ranges'), 'bytes');
        assert.equal(range1.headers.get('content-range'), `bytes 0-16383/${storedEntry.bytes.length}`);
        const range1Buf = Buffer.from(await range1.arrayBuffer());
        assert.equal(range1Buf.length, 16384);
        assert.deepEqual(range1Buf, storedEntry.bytes.subarray(0, 16384));

        const range2 = await fetch(`${baseUrl}${modUrl}`, {
          headers: { ...adminHeaders, Range: 'bytes=16384-' },
        });
        assert.equal(range2.status, 206);
        assert.equal(
          range2.headers.get('content-range'),
          `bytes 16384-${storedEntry.bytes.length - 1}/${storedEntry.bytes.length}`,
        );
        const range2Buf = Buffer.from(await range2.arrayBuffer());
        assert.equal(range2Buf.length, storedEntry.bytes.length - 16384);

        // Out-of-bounds Range -> 416
        const range416 = await fetch(`${baseUrl}${modUrl}`, {
          headers: { ...adminHeaders, Range: `bytes=${storedEntry.bytes.length + 100}-` },
        });
        assert.equal(range416.status, 416);

        return { videoId, reservationId, supabasePath: completed.supabasePath };
      };

      const vSlot = schedData.clock.currentSegmentNumber;
      const hSlot = schedData.availableSlots.find((s) => s.segmentNumber !== vSlot)!.segmentNumber;

      // Test vertical video in the currently live scheduled slot, plus horizontal video in upcoming slot
      const verticalResult = await uploadAndVerifySlot('tok_user_1', verticalVideoPath, vSlot, 'vertical', 'idem_v_e2e');
      await uploadAndVerifySlot('tok_user_2', horizontalVideoPath, hSlot, 'horizontal', 'idem_h_e2e');

      // Verify /api/schedule/now exposes P2P manifest & signal token (ZERO HTTP playbackUrl), and viewer HTTP routes return 410
      const nowResp = await fetch(`${baseUrl}/api/schedule/now`);
      assert.equal(nowResp.status, 200);
      const nowJson = (await nowResp.json()) as {
        currentVideo?: {
          videoId: string;
          playbackUrl?: string;
          p2pOnly?: boolean;
          p2pSignalToken?: string;
          p2pManifest?: unknown;
          orientation: string;
        };
      };
      assert.equal(nowJson.currentVideo?.videoId, verticalResult.videoId);
      assert.equal(nowJson.currentVideo?.orientation, 'vertical');
      assert.equal(nowJson.currentVideo?.playbackUrl, undefined);
      assert.equal(nowJson.currentVideo?.p2pOnly, true);
      assert.ok(nowJson.currentVideo?.p2pSignalToken);
      assert.ok(nowJson.currentVideo?.p2pManifest);

      const publicLiveRange = await fetch(`${baseUrl}/api/media/video/${encodeURIComponent(verticalResult.videoId)}`, {
        headers: { Range: 'bytes=0-1023' },
      });
      assert.equal(publicLiveRange.status, 410);

      const hVideos = instance.db.getVideosByCycle(schedData.cycleId);
      const nonLiveVideo = hVideos.find((v) => v.segmentNumber === hSlot);
      assert.ok(nonLiveVideo);
      const deniedResp = await fetch(`${baseUrl}/api/media/video/${encodeURIComponent(nonLiveVideo.videoId)}`);
      assert.equal(deniedResp.status, 410);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      t.mock.timers.reset();
    }
  });

  it('Resiliencia de streaming: renueva signed URL tras 403, reintenta tras 503 transitorio, no aborta cuerpo lento y corta limpio ante error mid-stream', async () => {
    const samplePayload = fs.readFileSync(verticalVideoPath);
    let signCounter = 0;
    let expireTok1 = false;
    let tok2Attempts = 0;
    let sawActiveBodyAfterHeaders = false;

    const resilientMockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method || 'GET').toUpperCase();

      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/sign/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/sign/tell-tv-videos/'.length));
        signCounter += 1;
        return new Response(
          JSON.stringify({
            signedURL: `/object/sign/tell-tv-videos/${objPath
              .split('/')
              .map(encodeURIComponent)
              .join('/')}?token=tok_${signCounter}`,
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'GET' && url.pathname.includes('/object/sign/tell-tv-videos/')) {
        const token = url.searchParams.get('token');
        const upstreamSignal = init?.signal;

        // Scenario 1: Mid-stream upstream error
        if (url.pathname.includes('midstream_fail')) {
          const failingStream = new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(samplePayload.subarray(0, 1024)));
              setTimeout(() => {
                controller.error(new Error('Simulated upstream reset mid-body'));
              }, 20);
            },
          });
          return new Response(failingStream, {
            status: 200,
            headers: {
              'Content-Type': 'video/mp4',
              'Content-Length': String(samplePayload.length),
              'Accept-Ranges': 'bytes',
            },
          });
        }

        // Scenario 2: Cached tok_1 later expires -> 403 triggers signed URL renewal (tok_2)
        if (token === 'tok_1' && expireTok1) {
          return new Response('Expired signed token', { status: 403 });
        }

        // Scenario 3: First request with renewed tok_2 returns transient 503 -> Express retries once
        if (token === 'tok_2') {
          tok2Attempts += 1;
          if (tok2Attempts === 1) {
            return new Response('Upstream busy', { status: 503 });
          }
        }

        // Scenario 4: Async chunked body whose signal remains non-aborted after headers resolve
        const chunk1 = samplePayload.subarray(0, Math.floor(samplePayload.length / 2));
        const chunk2 = samplePayload.subarray(Math.floor(samplePayload.length / 2));
        const asyncStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(chunk1));
            setTimeout(() => {
              sawActiveBodyAfterHeaders = upstreamSignal ? !upstreamSignal.aborted : true;
              controller.enqueue(new Uint8Array(chunk2));
              controller.close();
            }, 35);
          },
        });
        return new Response(asyncStream, {
          status: 200,
          headers: {
            'Content-Type': 'video/mp4',
            'Content-Length': String(samplePayload.length),
            'Accept-Ranges': 'bytes',
          },
        });
      }

      return new Response('Not Found', { status: 404 });
    };

    const sbAdapter = new SupabaseStorageAdapter(
      'https://demo.supabase.co',
      'sb_secret_resilience',
      'tell-tv-videos',
      resilientMockFetch,
    );

    const testRoot = path.join(tmpDir, 'resilience_root');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new InMemoryBaseStorage(),
      supabaseAdapter: sbAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        email: 'creator1@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });

      const vidOk = 'vid_resilient_ok';
      instance.db.upsertVideo({
        videoId: vidOk,
        ownerId: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        title: 'Resilient Stream',
        mediaUrl: `/api/media/video/${vidOk}`,
        storageProvider: 'supabase',
        supabasePath: 'users/u1/test.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: samplePayload.length,
        durationSeconds: 5,
        aspectWidth: 720,
        aspectHeight: 1280,
        orientation: 'vertical',
        fileHash: 'hash_ok',
        segmentType: 'free',
        cycleId: '2026-12-14',
        segmentNumber: 5,
        blockNumber: 1,
        reservationId: 'resv_ok_1',
        status: 'scheduled',
        moderationDecision: 'clean',
        moderationConfidence: 1,
        moderationReasons: [],
        moderationSummary: 'Clean',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      // 1st request primes signed URL cache (tok_1) via admin moderation-media
      const primeResp = await fetch(`${baseUrl}/api/creator/moderation-media/${vidOk}`, {
        headers: { Authorization: 'Bearer tok_admin' },
      });
      assert.equal(primeResp.status, 200);
      assert.equal((await primeResp.arrayBuffer()).byteLength, samplePayload.length);
      assert.equal(signCounter, 1);

      // Simulate tok_1 expiring in Supabase while cached: cached tok_1 (403) -> renew tok_2 -> 503 retry -> 200 async chunked stream
      expireTok1 = true;
      sawActiveBodyAfterHeaders = false;
      const okResp = await fetch(`${baseUrl}/api/creator/moderation-media/${vidOk}`, {
        headers: { Authorization: 'Bearer tok_admin' },
      });
      assert.equal(okResp.status, 200);
      const received = Buffer.from(await okResp.arrayBuffer());
      assert.equal(received.length, samplePayload.length);
      assert.equal(signCounter, 2, 'Debe haber renovado la signed URL cacheada tras 403');
      assert.equal(tok2Attempts, 2, 'Debe haber reintentado tras 503 transitorio');
      assert.equal(sawActiveBodyAfterHeaders, true, 'El stream no debe mantener abortado el AbortSignal al recibir el body');

      // Verify Express calls res.destroy() on mid-stream upstream error rather than clean res.end()
      const vidBroken = 'vid_midstream_broken';
      instance.db.upsertVideo({
        videoId: vidBroken,
        ownerId: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        title: 'Midstream Fail',
        mediaUrl: `/api/media/video/${vidBroken}`,
        storageProvider: 'supabase',
        supabasePath: 'users/u1/midstream_fail.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: samplePayload.length,
        durationSeconds: 5,
        aspectWidth: 720,
        aspectHeight: 1280,
        orientation: 'vertical',
        fileHash: 'hash_broken',
        segmentType: 'free',
        cycleId: '2026-12-14',
        segmentNumber: 6,
        blockNumber: 1,
        reservationId: 'resv_broken_1',
        status: 'scheduled',
        moderationDecision: 'clean',
        moderationConfidence: 1,
        moderationReasons: [],
        moderationSummary: 'Clean',
        createdAt: nowIso,
        updatedAt: nowIso,
      });
      await assert.rejects(async () => {
        const r = await fetch(`${baseUrl}/api/creator/moderation-media/${vidBroken}`, {
          headers: { Authorization: 'Bearer tok_admin' },
        });
        await r.arrayBuffer();
      });
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Normaliza rutas Supabase codificadas/prefijadas, rechaza traversal y distingue HTTP 400 Invalid path de 404 en metadata y streaming', async () => {
    assert.equal(
      normalizeSupabaseObjectPath('users%2Fuid1%2F2026-12-14%2Fclip.mp4', 'tell-tv-videos'),
      'users/uid1/2026-12-14/clip.mp4',
    );
    assert.equal(
      normalizeSupabaseObjectPath('users%252Fuid1%252F2026-12-14%252Fclip%2520one.mp4', 'tell-tv-videos'),
      'users/uid1/2026-12-14/clip_one.mp4',
    );
    assert.equal(
      normalizeSupabaseObjectPath('tell-tv-videos/users/uid1/2026-12-14/clip.mp4?token=abc#hash', 'tell-tv-videos'),
      'users/uid1/2026-12-14/clip.mp4',
    );
    assert.throws(() => normalizeSupabaseObjectPath('users/../admin/secret.mp4', 'tell-tv-videos'));
    assert.throws(() => normalizeSupabaseObjectPath('users/%2e%2e/admin/secret.mp4', 'tell-tv-videos'));

    const invalidPathMockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method || 'GET').toUpperCase();

      if (method === 'GET' && url.pathname.includes('/storage/v1/object/info/tell-tv-videos/')) {
        if (url.pathname.includes('missing_404')) {
          return new Response(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return new Response(
          JSON.stringify({ statusCode: '400', error: 'InvalidRequest', message: 'Invalid path specified in request URL' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/sign/tell-tv-videos/')) {
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/sign/tell-tv-videos/'.length));
        return new Response(
          JSON.stringify({ signedURL: `/object/sign/tell-tv-videos/${objPath}?token=tok_bad` }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }

      if (method === 'GET' && url.pathname.includes('/object/sign/tell-tv-videos/')) {
        return new Response(
          JSON.stringify({ statusCode: '400', error: 'InvalidRequest', message: 'Invalid path specified in request URL' }),
          { status: 400, headers: { 'Content-Type': 'application/json' } },
        );
      }

      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const sbAdapter = new SupabaseStorageAdapter(
      'https://demo.supabase.co',
      'sb_secret_diag_test',
      'tell-tv-videos',
      invalidPathMockFetch,
    );

    const missingMeta = await sbAdapter.getObjectMetadata('users/u1/missing_404.mp4');
    assert.equal(missingMeta, null, 'HTTP 404 debe devolver null');

    await assert.rejects(
      () => sbAdapter.getObjectMetadata('users/u1/bad_path.mp4'),
      /Invalid path specified in request URL/,
      'HTTP 400 Invalid path no debe ocultarse como 404',
    );

    const testRoot = path.join(tmpDir, 'diag_400_root');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new InMemoryBaseStorage(),
      supabaseAdapter: sbAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        email: 'creator1@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });
      instance.db.upsertVideo({
        videoId: 'vid_invalid_path_400',
        ownerId: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        title: 'Invalid Path Video',
        mediaUrl: '/api/media/video/vid_invalid_path_400',
        storageProvider: 'supabase',
        supabasePath: 'users/uid_creator_1/2026-12-14/bad.mp4',
        mimeType: 'video/mp4',
        fileSizeBytes: 12345,
        durationSeconds: 5,
        aspectWidth: 720,
        aspectHeight: 1280,
        orientation: 'vertical',
        fileHash: 'hash_bad_400',
        segmentType: 'free',
        cycleId: '2026-12-14',
        segmentNumber: 5,
        blockNumber: 1,
        reservationId: 'resv_bad_400',
        status: 'scheduled',
        moderationDecision: 'clean',
        moderationConfidence: 1,
        moderationReasons: [],
        moderationSummary: 'Clean',
        createdAt: nowIso,
        updatedAt: nowIso,
      });

      const streamResp = await fetch(`${baseUrl}/api/creator/moderation-media/vid_invalid_path_400`, {
        headers: { Authorization: 'Bearer tok_admin' },
      });
      assert.equal(streamResp.status, 424, 'HTTP 400 Invalid path debe propagarse como 424 diagnóstico y no 404');
      assert.ok((streamResp.headers.get('content-type') || '').includes('application/json'));
      const streamJson = (await streamResp.json()) as { upstreamStatus?: number; error?: string };
      assert.equal(streamJson.upstreamStatus, 400);
      assert.ok(streamJson.error);

      // Express malformed JSON error handler must always return JSON on /api/*
      const badJsonResp = await fetch(`${baseUrl}/api/media/upload/init`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_user_1',
          'Content-Type': 'application/json',
        },
        body: '{"broken":',
      });
      assert.equal(badJsonResp.status, 400);
      assert.ok((badJsonResp.headers.get('content-type') || '').includes('application/json'));
      const badJsonPayload = (await badJsonResp.json()) as { error?: string };
      assert.ok(badJsonPayload.error);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Preserva el archivo .part y el estado in_progress si falla Supabase en /complete, permite reintentar con éxito y recupera sesiones tras reinicio', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date('2026-12-14T18:30:00.000Z').getTime(),
    });

    let failNextUpload = true;
    const uploadedObjects = new Map<string, Buffer>();

    const flakyMockFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = String(init?.method || 'GET').toUpperCase();
      if (method === 'POST' && url.pathname.startsWith('/storage/v1/object/tell-tv-videos/')) {
        if (failNextUpload) {
          return new Response(
            JSON.stringify({ statusCode: '400', error: 'InvalidRequest', message: 'Invalid path specified in request URL' }),
            { status: 400, headers: { 'Content-Type': 'application/json' } },
          );
        }
        const objPath = decodeURIComponent(url.pathname.slice('/storage/v1/object/tell-tv-videos/'.length));
        const rawBuf = init?.body ? Buffer.from(await new Response(init.body as BodyInit).arrayBuffer()) : Buffer.alloc(0);
        uploadedObjects.set(objPath, rawBuf);
        return new Response(JSON.stringify({ Key: `tell-tv-videos/${objPath}`, path: objPath }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const sbAdapter = new SupabaseStorageAdapter(
      'https://demo.supabase.co',
      'sb_secret_retry_test',
      'tell-tv-videos',
      flakyMockFetch,
    );

    const testRoot = path.join(tmpDir, 'part_preserve_root');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new InMemoryBaseStorage(),
      supabaseAdapter: sbAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_creator_1',
        username: 'creator1',
        channelName: 'channelcreator1',
        email: 'creator1@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });

      const schedResp = await fetch(`${baseUrl}/api/schedule/today`);
      const schedData = (await schedResp.json()) as {
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number }>;
      };
      const slotNum = schedData.availableSlots[0].segmentNumber;

      const resvResp = await fetch(`${baseUrl}/api/reservations/create`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_user_1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          cycleId: schedData.cycleId,
          segmentNumber: slotNum,
          idempotencyKey: 'idem_part_preserve',
        }),
      });
      assert.equal(resvResp.status, 200);
      const { reservation } = (await resvResp.json()) as { reservation: { reservationId: string } };

      const rawBytes = fs.readFileSync(verticalVideoPath);
      const initResp = await fetch(`${baseUrl}/api/media/upload/init`, {
        method: 'POST',
        headers: {
          Authorization: 'Bearer tok_user_1',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          reservationId: reservation.reservationId,
          cycleId: schedData.cycleId,
          segmentType: 'free',
          fileName: 'vertical.mp4',
          mimeType: 'video/mp4',
          totalBytes: rawBytes.length,
          fileFingerprint: `fp_preserve_${rawBytes.length}`,
          durationSeconds: 5,
        }),
      });
      assert.equal(initResp.status, 200);
      const { uploadId } = (await initResp.json()) as { uploadId: string };

      const putResp = await fetch(
        `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(uploadId)}?offset=0`,
        {
          method: 'PUT',
          headers: {
            Authorization: 'Bearer tok_user_1',
            'Content-Type': 'application/octet-stream',
          },
          body: rawBytes,
        },
      );
      assert.equal(putResp.status, 200);

      // 1st attempt: Supabase returns 400 -> /complete preserves HTTP 400 JSON and MUST keep .part + status = in_progress
      const failComplete = await fetch(
        `${baseUrl}/api/media/upload/complete/${encodeURIComponent(uploadId)}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer tok_user_1', 'Content-Type': 'application/json' },
          body: '{}',
        },
      );
      assert.equal(failComplete.status, 400);
      const failJson = (await failComplete.json()) as { supabaseError?: boolean; httpStatus?: number; error?: string };
      assert.equal(failJson.supabaseError, true);
      assert.equal(failJson.httpStatus, 400);
      assert.ok(failJson.error?.includes('Invalid path specified in request URL'));

      const sessionAfterFail = instance.db.db
        .prepare('SELECT status, part_path FROM upload_sessions WHERE upload_id = ?')
        .get(uploadId) as { status: string; part_path: string };
      assert.equal(sessionAfterFail.status, 'in_progress');
      assert.equal(fs.existsSync(sessionAfterFail.part_path), true, 'El archivo .part debe conservarse tras fallo en Supabase');

      // 2nd attempt: Supabase succeeds -> /complete returns 200, uploads object, updates DB & cleans .part
      failNextUpload = false;
      const okComplete = await fetch(
        `${baseUrl}/api/media/upload/complete/${encodeURIComponent(uploadId)}`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer tok_user_1', 'Content-Type': 'application/json' },
          body: '{}',
        },
      );
      assert.equal(okComplete.status, 200);
      const okJson = (await okComplete.json()) as { ok?: boolean; supabasePath?: string };
      assert.equal(okJson.ok, true);
      assert.ok(okJson.supabasePath);
      assert.equal(uploadedObjects.has(okJson.supabasePath), true);

      const sessionAfterOk = instance.db.db
        .prepare('SELECT status, part_path FROM upload_sessions WHERE upload_id = ?')
        .get(uploadId) as { status: string; part_path: string };
      assert.equal(sessionAfterOk.status, 'completed');
      assert.equal(fs.existsSync(sessionAfterOk.part_path), false, 'El .part debe limpiarse solo al confirmar almacenamiento');

      // Verify interrupted_recoverable status when upload_sessions row is in_progress without active in-memory job
      const orphanPartPath = path.join(testRoot, 'uploads', 'partials', 'upl_recover_1.part');
      fs.mkdirSync(path.dirname(orphanPartPath), { recursive: true });
      fs.writeFileSync(orphanPartPath, rawBytes);
      instance.db.db
        .prepare(
          `INSERT INTO upload_sessions
           (upload_id, uid, reservation_id, cycle_id, segment_type, file_name, mime_type, file_fingerprint, total_bytes, received_bytes, duration_seconds, part_path, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'upl_recover_1',
          'uid_creator_1',
          reservation.reservationId,
          schedData.cycleId,
          'free',
          'recover.mp4',
          'video/mp4',
          'fp_recover',
          rawBytes.length,
          rawBytes.length,
          5,
          orphanPartPath,
          'in_progress',
          nowIso,
          nowIso,
        );

      const recoverStatusResp = await fetch(`${baseUrl}/api/media/upload/status/upl_recover_1`, {
        headers: { Authorization: 'Bearer tok_user_1' },
      });
      assert.equal(recoverStatusResp.status, 200);
      const recoverJson = (await recoverStatusResp.json()) as { status: string; recoverable?: boolean };
      assert.equal(recoverJson.status, 'interrupted_recoverable');
      assert.equal(recoverJson.recoverable, true);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      t.mock.timers.reset();
    }
  });

  it('Logo oficial Tell TV, términos con branding y marca de agua en esquina de transmisión sin botones Pause/Play', async () => {
    const rootDir = process.cwd();
    const logoAssetPath = path.join(rootDir, 'public', 'assets', 'aistudio', 'file_00000000df38821293e0bc26c516de92_7e169ac4.png');
    assert.equal(fs.existsSync(logoAssetPath), true, 'El asset oficial del logo Tell TV debe existir en public/assets/aistudio/');

    const logoSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'TellTvLogo.tsx'), 'utf8');
    const htmlSrc = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
    const settingsSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'profile', 'SettingsModal.tsx'), 'utf8');
    const authSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'auth', 'AuthModalViews.tsx'), 'utf8');
    const broadcastSrc = fs.readFileSync(path.join(rootDir, 'src', 'components', 'broadcast', 'LiveBroadcastView.tsx'), 'utf8');

    const expectedWebPath = '/assets/aistudio/file_00000000df38821293e0bc26c516de92_7e169ac4.png';
    assert.equal(logoSrc.includes(expectedWebPath), true);
    assert.equal(htmlSrc.includes(expectedWebPath), true);
    assert.equal(settingsSrc.includes('<TellTvLogo'), true);
    assert.equal(authSrc.includes('<TellTvLogo'), true);
    assert.equal(broadcastSrc.includes(expectedWebPath), true, 'LiveBroadcastView debe mostrar la marca de agua del logo');
    assert.equal(broadcastSrc.includes('<Pause'), false);
    assert.equal(broadcastSrc.includes('<Play'), false);
    assert.equal(broadcastSrc.includes('pausedByUser'), false);

    // Gated real Supabase Storage check (only when credentials exist in shell environment)
    const sbAdapter = SupabaseStorageAdapter.fromEnv();
    if (sbAdapter) {
      const probe = await sbAdapter.probeExistingIntegration();
      assert.equal(probe.bucketAccessible, true, 'El bucket real tell-tv-videos debe ser accesible');
      assert.equal(probe.bucketPrivate, true, 'El bucket real tell-tv-videos debe permanecer privado');
    }
  });
});

