import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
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
import { buildSlotDefinition, getCycleStartEpochMs } from '../src/shared/schedule.ts';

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

async function startHttpApp(app: Parameters<typeof http.createServer>[0]) {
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
  return { status: resp.status, data: (text ? JSON.parse(text) : {}) as T };
}

function generateTestMp4(destPath: string): Buffer {
  const ffmpeg = detectFfmpegAvailability();
  assert.ok(ffmpeg.available && ffmpeg.binaryPath, 'FFmpeg must be available for 6-slot concurrency test');
  execFileSync(ffmpeg.binaryPath, [
    '-y',
    '-f', 'lavfi', '-i', 'color=c=blue:s=320x568:d=2:r=24',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-c:a', 'aac', '-b:a', '64k',
    '-movflags', '+faststart',
    destPath,
  ], { stdio: 'ignore' });
  return fs.readFileSync(destPath);
}

describe('Tell TV — 8-User Real Simultaneous 6-Slot Upload Concurrency', () => {
  let tmpDir: string;
  let mp4Buf: Buffer;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-6conc-'));
    mp4Buf = generateTestMp4(path.join(tmpDir, 'sample.mp4'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('allows 6 users to authorize, upload chunks, and complete simultaneously while blocking users 7 and 8 with FIFO integrity', async () => {
    const appDir = path.join(tmpDir, 'app');
    const storageAdapter = new MockStorageAdapter();
    const secret = 'sb_secret_6slot_test';
    const mockSb = await startMockSupabase(secret);
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, secret, 'tell-tv-videos');

    const tokens = new Map<string, VerifiedFirebaseUser>();
    for (let i = 1; i <= 8; i++) {
      tokens.set(`tok_c${i}`, {
        uid: `uid_c${i}`,
        email: `creator${i}@telltv.test`,
        emailVerified: true,
        signInProvider: 'password',
        providerIds: ['password'],
      });
    }
    tokens.set('tok_admin', {
      uid: 'uid_admin',
      email: 'delaguila2997@gmail.com',
      emailVerified: true,
      signInProvider: 'google.com',
      providerIds: ['google.com'],
    });
    const verifier = async (tok: string) => {
      const user = tokens.get(tok);
      if (!user) throw new Error('Invalid token');
      return user;
    };

    const cycle = '2026-12-22';
    let simulatedNowMs = getCycleStartEpochMs(cycle) + 2_000;

    const instance = await createTellTvApp({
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
    const { server, baseUrl } = await startHttpApp(instance.app as unknown as Parameters<typeof http.createServer>[0]);

    try {
      const reservations: Array<{ userNum: number; token: string; uid: string; resvId: string; seg: number }> = [];
      for (let i = 1; i <= 8; i++) {
        const uid = `uid_c${i}`;
        const slot = buildSlotDefinition(cycle, i);
        const nowIso = new Date(simulatedNowMs).toISOString();
        instance.db.upsertAuthIndex({
          uid,
          username: `concuser${i}`,
          channelName: `channelconcuser${i}`,
          email: `creator${i}@telltv.test`,
          status: 'active',
          updatedAt: nowIso,
        });
        const resvId = `resv_c_${i}`;
        instance.db.insertReservation({
          reservationId: resvId,
          idempotencyKey: `idem_${resvId}`,
          cycleId: cycle,
          segmentNumber: i,
          blockNumber: slot.blockNumber,
          slotInBlock: slot.slotInBlock,
          segmentType: 'free',
          ownerId: uid,
          username: `concuser${i}`,
          channelName: `channelconcuser${i}`,
          status: 'reserved_pending_video',
          isAdminReservation: false,
          env: 'sandbox',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        reservations.push({ userNum: i, token: `tok_c${i}`, uid, resvId, seg: i });
      }

      // 1. ALL 8 users hit /api/media/upload/init AT THE EXACT SAME TIME
      const initResults = await Promise.all(
        reservations.map((r) =>
          apiJson<{ uploadId?: string; code?: string; windowStart?: number; windowEnd?: number }>(
            baseUrl,
            '/api/media/upload/init',
            {
              method: 'POST',
              token: r.token,
              body: {
                reservationId: r.resvId,
                cycleId: cycle,
                fileName: `video_${r.userNum}.mp4`,
                mimeType: 'video/mp4',
                totalBytes: mp4Buf.length,
                durationSeconds: 2,
              },
            },
          ),
        ),
      );

      // Turns 1..6 MUST ALL succeed with 200 simultaneously
      for (let i = 0; i < 6; i++) {
        assert.equal(
          initResults[i].status,
          200,
          `Expected turn ${i + 1} init to return 200, got ${initResults[i].status}`,
        );
        assert.ok(initResults[i].data.uploadId, `Turn ${i + 1} must receive an uploadId`);
      }

      // Turns 7 & 8 MUST be blocked with 423 UPLOAD_QUEUE_WAITING
      for (let i = 6; i < 8; i++) {
        assert.equal(
          initResults[i].status,
          423,
          `Expected turn ${i + 1} init to be blocked with 423, got ${initResults[i].status}`,
        );
        assert.equal(initResults[i].data.code, 'UPLOAD_QUEUE_WAITING');
        assert.equal(initResults[i].data.windowStart, 1);
        assert.equal(initResults[i].data.windowEnd, 6);
      }

      // 2. ALL 6 active users upload their video chunks simultaneously (split into 2 chunks each)
      const half = Math.floor(mp4Buf.length / 2);
      const chunk1Put = await Promise.all(
        reservations.slice(0, 6).map((r, idx) =>
          fetch(`${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initResults[idx].data.uploadId!)}?offset=0`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(mp4Buf.subarray(0, half)),
          }),
        ),
      );
      for (const resp of chunk1Put) {
        assert.equal(resp.status, 200, 'Parallel chunk part 1 must succeed for all 6 active uploaders');
      }

      // Mid-stream check: verify turn 7 is STILL blocked while 6 are actively uploading
      const midBlk7 = await apiJson<{ code: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_c7',
        body: {
          reservationId: reservations[6].resvId,
          cycleId: cycle,
          fileName: 'mid_7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(midBlk7.status, 423);
      assert.equal(midBlk7.data.code, 'UPLOAD_QUEUE_WAITING');

      // Parallel chunk part 2 for all 6 active uploaders
      const chunk2Put = await Promise.all(
        reservations.slice(0, 6).map((r, idx) =>
          fetch(`${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initResults[idx].data.uploadId!)}?offset=${half}`, {
            method: 'PUT',
            headers: { Authorization: `Bearer ${r.token}`, 'Content-Type': 'application/octet-stream' },
            body: new Uint8Array(mp4Buf.subarray(half)),
          }),
        ),
      );
      for (const resp of chunk2Put) {
        assert.equal(resp.status, 200, 'Parallel chunk part 2 must succeed for all 6 active uploaders');
      }

      // 3. ALL 6 active users call /complete simultaneously
      const compResults = await Promise.all(
        reservations.slice(0, 6).map((r, idx) =>
          apiJson<{ ok?: boolean; videoId?: string }>(
            baseUrl,
            `/api/media/upload/complete/${encodeURIComponent(initResults[idx].data.uploadId!)}`,
            { method: 'POST', token: r.token, body: {} },
          ),
        ),
      );
      for (let i = 0; i < 6; i++) {
        assert.equal(
          compResults[i].status,
          200,
          `Turn ${i + 1} complete must succeed in parallel, got ${compResults[i].status}: ${JSON.stringify(compResults[i].data)}`,
        );
        assert.equal(compResults[i].data.ok, true);
      }

      // 4. Admin exemption check: admin can still init an admin_bank upload even when 6 user slots were used
      const adminInit = await apiJson<{ uploadId?: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_admin',
        body: {
          reservationId: 'admin_bank',
          cycleId: cycle,
          fileName: 'admin_backup.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(adminInit.status, 200);
      assert.ok(adminInit.data.uploadId);

      // 5. Advance server clock past turn 1 -> turn 7 unlocks, turn 8 stays waiting
      simulatedNowMs = buildSlotDefinition(cycle, 1).endEpochMs + 200;
      const init7After = await apiJson<{ uploadId?: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_c7',
        body: {
          reservationId: reservations[6].resvId,
          cycleId: cycle,
          fileName: 'video_7.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(init7After.status, 200);
      assert.ok(init7After.data.uploadId);

      const blk8After1 = await apiJson<{ code: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_c8',
        body: {
          reservationId: reservations[7].resvId,
          cycleId: cycle,
          fileName: 'video_8.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(blk8After1.status, 423);
      assert.equal(blk8After1.data.code, 'UPLOAD_QUEUE_WAITING');

      // 6. Advance server clock past turn 2 -> turn 8 unlocks cleanly
      simulatedNowMs = buildSlotDefinition(cycle, 2).endEpochMs + 200;
      const init8After = await apiJson<{ uploadId?: string }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_c8',
        body: {
          reservationId: reservations[7].resvId,
          cycleId: cycle,
          fileName: 'video_8.mp4',
          mimeType: 'video/mp4',
          totalBytes: mp4Buf.length,
          durationSeconds: 2,
        },
      });
      assert.equal(init8After.status, 200);
      assert.ok(init8After.data.uploadId);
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
