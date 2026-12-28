import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import ffmpegStaticPath from 'ffmpeg-static';
import ffprobeStaticInfo from 'ffprobe-static';
import {
  createTellTvApp,
  type VerifiedFirebaseUser,
} from '../server.ts';
import {
  deriveSupabaseTusEndpoint,
  SUPABASE_TUS_CHUNK_SIZE_BYTES,
  SupabaseStorageAdapter,
  SupabaseStorageUploadError,
} from '../server-storage.ts';

interface MockTusObject {
  path: string;
  bucket: string;
  mimeType: string;
  bytes: Buffer;
}

interface MockTusSession {
  id: string;
  bucket: string;
  objectName: string;
  contentType: string;
  uploadLength: number;
  offset: number;
  chunks: Buffer[];
  patchCount: number;
}

function parseTusMetadata(header: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of String(header || '').split(',')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const [k, b64] = trimmed.split(/\s+/);
    if (k && b64) {
      out[k] = Buffer.from(b64, 'base64').toString('utf8');
    }
  }
  return out;
}

function createMockSupabaseAndTusServer() {
  const objects = new Map<string, MockTusObject>();
  const tusSessions = new Map<string, MockTusSession>();
  const patchSizes: number[] = [];
  const headRequests: string[] = [];
  let failNextPatchWithStatus: number | null = null;
  let forceExpireSessionOnce: string | null = null;
  let force413OnTusPost = false;
  let bucketFileSizeLimitBytes = 500 * 1024 * 1024;

  const server = http.createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const pathname = url.pathname;

      // 1. Bucket inspection
      if (req.method === 'GET' && pathname.startsWith('/storage/v1/bucket/')) {
        const bName = decodeURIComponent(pathname.replace('/storage/v1/bucket/', ''));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: bName,
            name: bName,
            public: false,
            file_size_limit: bucketFileSizeLimitBytes,
            allowed_mime_types: ['video/mp4', 'video/quicktime', 'video/webm'],
          }),
        );
        return;
      }

      if (req.method === 'GET' && pathname === '/storage/v1/bucket') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify([
            {
              id: 'tell-tv-videos',
              name: 'tell-tv-videos',
              public: false,
              file_size_limit: bucketFileSizeLimitBytes,
            },
            {
              id: 'tell-tv-profiles',
              name: 'tell-tv-profiles',
              public: false,
              file_size_limit: 10 * 1024 * 1024,
            },
          ]),
        );
        return;
      }

      // 2. TUS v1.0.0 creation (POST /storage/v1/upload/resumable)
      if (req.method === 'POST' && pathname === '/storage/v1/upload/resumable') {
        if (force413OnTusPost) {
          force413OnTusPost = false;
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              statusCode: '413',
              error: 'Payload too large',
              message: 'The object exceeded the maximum allowed size',
            }),
          );
          return;
        }

        const uploadLength = Number(req.headers['upload-length'] || 0);
        const meta = parseTusMetadata(String(req.headers['upload-metadata'] || ''));
        const bucket = meta.bucketName || 'tell-tv-videos';
        const objectName = (meta.objectName || '').replace(/^\/+/, '');
        const contentType = meta.contentType || 'video/mp4';

        if (!Number.isFinite(uploadLength) || uploadLength <= 0 || !objectName) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Invalid TUS creation metadata' }));
          return;
        }

        const id = crypto.randomUUID();
        const session: MockTusSession = {
          id,
          bucket,
          objectName,
          contentType,
          uploadLength,
          offset: 0,
          chunks: [],
          patchCount: 0,
        };

        if (body.length > 0) {
          session.chunks.push(body);
          session.offset += body.length;
          session.patchCount += 1;
          patchSizes.push(body.length);
          if (session.offset === session.uploadLength) {
            objects.set(`${bucket}/${objectName}`, {
              bucket,
              path: objectName,
              mimeType: contentType,
              bytes: Buffer.concat(session.chunks),
            });
          }
        }

        tusSessions.set(id, session);
        const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
        res.writeHead(201, {
          Location: `${base}/storage/v1/upload/resumable/${id}`,
          'Tus-Resumable': '1.0.0',
          'Upload-Offset': String(session.offset),
        });
        res.end();
        return;
      }

      // 3. TUS HEAD / PATCH /storage/v1/upload/resumable/:id
      if (pathname.startsWith('/storage/v1/upload/resumable/')) {
        const id = pathname.replace('/storage/v1/upload/resumable/', '').split('/')[0];
        if (forceExpireSessionOnce && forceExpireSessionOnce === id) {
          forceExpireSessionOnce = null;
          tusSessions.delete(id);
          res.writeHead(410, { 'Content-Type': 'application/json', 'Tus-Resumable': '1.0.0' });
          res.end(JSON.stringify({ error: 'TUS upload expired' }));
          return;
        }
        const session = tusSessions.get(id);
        if (!session) {
          res.writeHead(404, { 'Content-Type': 'application/json', 'Tus-Resumable': '1.0.0' });
          res.end(JSON.stringify({ error: 'TUS upload session not found' }));
          return;
        }

        if (req.method === 'HEAD') {
          headRequests.push(id);
          res.writeHead(200, {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(session.offset),
            'Upload-Length': String(session.uploadLength),
            'Cache-Control': 'no-store',
          });
          res.end();
          return;
        }

        if (req.method === 'PATCH') {
          if (failNextPatchWithStatus !== null) {
            const st = failNextPatchWithStatus;
            failNextPatchWithStatus = null;
            res.writeHead(st, { 'Content-Type': 'application/json', 'Tus-Resumable': '1.0.0' });
            res.end(JSON.stringify({ error: `Simulated TUS chunk failure HTTP ${st}` }));
            return;
          }

          const reqOffset = Number(req.headers['upload-offset']);
          if (reqOffset !== session.offset) {
            res.writeHead(409, {
              'Content-Type': 'application/json',
              'Tus-Resumable': '1.0.0',
              'Upload-Offset': String(session.offset),
            });
            res.end(JSON.stringify({ error: 'Offset mismatch' }));
            return;
          }

          session.chunks.push(body);
          session.offset += body.length;
          session.patchCount += 1;
          patchSizes.push(body.length);

          if (session.offset === session.uploadLength) {
            objects.set(`${session.bucket}/${session.objectName}`, {
              bucket: session.bucket,
              path: session.objectName,
              mimeType: session.contentType,
              bytes: Buffer.concat(session.chunks),
            });
          }

          res.writeHead(204, {
            'Tus-Resumable': '1.0.0',
            'Upload-Offset': String(session.offset),
          });
          res.end();
          return;
        }
      }

      // 4. Standard POST /storage/v1/object/:bucket/:path
      if (
        req.method === 'POST' &&
        pathname.startsWith('/storage/v1/object/') &&
        !pathname.startsWith('/storage/v1/object/sign/') &&
        !pathname.includes('/info/')
      ) {
        const rest = pathname.replace('/storage/v1/object/', '');
        const slash = rest.indexOf('/');
        const bucket = decodeURIComponent(rest.slice(0, slash));
        const objectName = rest
          .slice(slash + 1)
          .split('/')
          .map(decodeURIComponent)
          .join('/')
          .replace(/^\/+/, '');
        objects.set(`${bucket}/${objectName}`, {
          bucket,
          path: objectName,
          mimeType: String(req.headers['content-type'] || 'video/mp4'),
          bytes: body,
        });
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ Key: `${bucket}/${objectName}`, Id: crypto.randomUUID() }));
        return;
      }

      // 5. Sign playback URL POST /storage/v1/object/sign/:bucket/:path
      if (req.method === 'POST' && pathname.startsWith('/storage/v1/object/sign/')) {
        const rest = pathname.replace('/storage/v1/object/sign/', '');
        const slash = rest.indexOf('/');
        const bucket = decodeURIComponent(rest.slice(0, slash));
        const objectName = rest
          .slice(slash + 1)
          .split('/')
          .map(decodeURIComponent)
          .join('/')
          .replace(/^\/+/, '');
        const obj = objects.get(`${bucket}/${objectName}`);
        if (!obj) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            signedURL: `/object/sign/${encodeURIComponent(bucket)}/${objectName}?token=mock_signed`,
          }),
        );
        return;
      }

      // 6. Metadata lookup GET /storage/v1/object/info/:bucket/:path
      if (req.method === 'GET' && pathname.startsWith('/storage/v1/object/info/')) {
        const rest = pathname.replace('/storage/v1/object/info/', '');
        const slash = rest.indexOf('/');
        const bucket = decodeURIComponent(rest.slice(0, slash));
        const objectName = rest
          .slice(slash + 1)
          .split('/')
          .map(decodeURIComponent)
          .join('/')
          .replace(/^\/+/, '');
        const obj = objects.get(`${bucket}/${objectName}`);
        if (!obj) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'Not found' }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            id: crypto.randomUUID(),
            name: objectName,
            metadata: { size: obj.bytes.length, mimetype: obj.mimeType },
          }),
        );
        return;
      }

      // 7. Authenticated or signed object fetch / range streaming GET /storage/v1/object/:bucket/:path
      if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/storage/v1/object/')) {
        let rest = pathname.replace('/storage/v1/object/', '');
        if (rest.startsWith('sign/')) {
          rest = rest.slice('sign/'.length);
        }
        const slash = rest.indexOf('/');
        const bucket = decodeURIComponent(rest.slice(0, slash));
        const objectName = rest
          .slice(slash + 1)
          .split('/')
          .map(decodeURIComponent)
          .join('/')
          .replace(/^\/+/, '');
        const obj = objects.get(`${bucket}/${objectName}`);
        if (!obj) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: `Not found GET/HEAD: ${bucket}/${objectName}` }));
          return;
        }

        const rangeHeader = String(req.headers.range || '');
        if (rangeHeader.startsWith('bytes=')) {
          const [startStr, endStr] = rangeHeader.replace('bytes=', '').split('-');
          const start = Number(startStr || 0);
          const end = endStr ? Math.min(obj.bytes.length - 1, Number(endStr)) : obj.bytes.length - 1;
          const slice = obj.bytes.subarray(start, end + 1);
          res.writeHead(206, {
            'Content-Type': obj.mimeType,
            'Content-Length': String(slice.length),
            'Content-Range': `bytes ${start}-${end}/${obj.bytes.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(slice);
          return;
        }

        res.writeHead(200, {
          'Content-Type': obj.mimeType,
          'Content-Length': String(obj.bytes.length),
          'Accept-Ranges': 'bytes',
        });
        res.end(obj.bytes);
        return;
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: `Unhandled mock Supabase route ${req.method} ${pathname}` }));
    });
  });

  return {
    server,
    objects,
    tusSessions,
    patchSizes,
    headRequests,
    setFailNextPatchWithStatus: (s: number | null) => {
      failNextPatchWithStatus = s;
    },
    setForceExpireSessionOnce: (id: string | null) => {
      forceExpireSessionOnce = id;
    },
    setForce413OnTusPost: (v: boolean) => {
      force413OnTusPost = v;
    },
    setBucketFileSizeLimitBytes: (bytes: number) => {
      bucketFileSizeLimitBytes = bytes;
    },
  };
}

function createSizedValidMp4OnDisk(baseMp4Path: string, outPath: string, targetBytes: number): void {
  const baseBuf = fs.readFileSync(baseMp4Path);
  if (targetBytes <= baseBuf.length + 16) {
    fs.writeFileSync(outPath, baseBuf);
    return;
  }

  const paddingSize = targetBytes - baseBuf.length;
  const freeHeader = Buffer.alloc(8);
  freeHeader.writeUInt32BE(paddingSize, 0);
  freeHeader.write('free', 4, 'ascii');

  const fd = fs.openSync(outPath, 'w');
  try {
    fs.writeSync(fd, baseBuf);
    fs.writeSync(fd, freeHeader);
    fs.ftruncateSync(fd, targetBytes);
  } finally {
    fs.closeSync(fd);
  }
}

async function startHttpServer(app: import('express').Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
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
  const res = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  return { status: res.status, data: (text ? JSON.parse(text) : {}) as T };
}

async function uploadVideoViaResumableEndpoints(params: {
  baseUrl: string;
  token: string;
  reservationId: string;
  cycleId: string;
  filePath: string;
  fileName: string;
}): Promise<{
  initStatus: number;
  completeStatus: number;
  data: Record<string, unknown>;
}> {
  const stat = fs.statSync(params.filePath);
  const initRes = await apiJson<{ uploadId: string; offset: number; chunkSize: number; error?: string }>(
    params.baseUrl,
    '/api/media/upload/init',
    {
      method: 'POST',
      token: params.token,
      body: {
        reservationId: params.reservationId,
        cycleId: params.cycleId,
        segmentType: 'free',
        fileName: params.fileName,
        mimeType: 'video/mp4',
        totalBytes: stat.size,
        fileFingerprint: `${params.fileName}:${stat.size}:1`,
        durationSeconds: 3,
      },
    },
  );
  if (initRes.status >= 400) {
    return { initStatus: initRes.status, completeStatus: initRes.status, data: initRes.data as Record<string, unknown> };
  }

  const uploadId = initRes.data.uploadId;
  const chunkSize = initRes.data.chunkSize || 2 * 1024 * 1024;
  let offset = initRes.data.offset || 0;
  const fh = await fs.promises.open(params.filePath, 'r');
  try {
    while (offset < stat.size) {
      const toRead = Math.min(chunkSize, stat.size - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const { bytesRead } = await fh.read(buf, 0, toRead, offset);
      const slice = buf.subarray(0, bytesRead);
      const chunkRes = await fetch(
        `${params.baseUrl}/api/media/upload/chunk/${encodeURIComponent(uploadId)}?offset=${offset}`,
        {
          method: 'PUT',
          headers: {
            Authorization: `Bearer ${params.token}`,
            'Content-Type': 'application/octet-stream',
          },
          body: new Uint8Array(slice),
        },
      );
      const chunkData = (await chunkRes.json()) as { receivedBytes: number };
      assert.equal(chunkRes.status, 200);
      offset = chunkData.receivedBytes;
    }
  } finally {
    await fh.close();
  }

  const completeRes = await fetch(
    `${params.baseUrl}/api/media/upload/complete/${encodeURIComponent(uploadId)}`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${params.token}` },
    },
  );
  const completeData = (await completeRes.json()) as Record<string, unknown>;
  return { initStatus: initRes.status, completeStatus: completeRes.status, data: completeData };
}

describe('Tell TV — Large Video TUS Resumable Uploads & 3-Slot Upload Queue', () => {
  let tmpDir = '';
  let baseMp4Path = '';
  const mockSupabase = createMockSupabaseAndTusServer();
  let mockSupabaseUrl = '';
  let mockTusEndpoint = '';

  const ffmpegBin =
    typeof ffmpegStaticPath === 'string' && ffmpegStaticPath && fs.existsSync(ffmpegStaticPath)
      ? ffmpegStaticPath
      : 'ffmpeg';

  const makeTokenVerifier = () => async (token: string): Promise<VerifiedFirebaseUser> => {
    if (token === 'tok_admin') {
      return {
        uid: 'uid_admin_exempt',
        email: 'delaguila2997@gmail.com',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    if (token === 'tok_spoof') {
      return {
        uid: 'uid_spoof_user',
        email: 'spoofed@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    if (token.startsWith('tok_u')) {
      const idx = token.replace('tok_u', '');
      return {
        uid: `uid_user_${idx}`,
        email: `user${idx}@telltv.test`,
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      };
    }
    throw new Error('Token inválido');
  };

  const prevQueueWindowEnv = process.env.UPLOAD_QUEUE_WINDOW_SIZE;
  before(async () => {
    process.env.UPLOAD_QUEUE_WINDOW_SIZE = '5';
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-tus-queue-'));
    baseMp4Path = path.join(tmpDir, 'base_valid.mp4');

    execFileSync(ffmpegBin, [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=s=480x854:d=2:r=24',
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-c:a',
      'aac',
      '-shortest',
      '-movflags',
      '+faststart',
      baseMp4Path,
    ]);

    await new Promise<void>((resolve) => mockSupabase.server.listen(0, '127.0.0.1', () => resolve()));
    const port = (mockSupabase.server.address() as { port: number }).port;
    mockSupabaseUrl = `http://127.0.0.1:${port}`;
    mockTusEndpoint = `${mockSupabaseUrl}/storage/v1/upload/resumable`;
  });

  after(async () => {
    if (prevQueueWindowEnv === undefined) delete process.env.UPLOAD_QUEUE_WINDOW_SIZE;
    else process.env.UPLOAD_QUEUE_WINDOW_SIZE = prevQueueWindowEnv;
    await new Promise<void>((resolve) => mockSupabase.server.close(() => resolve()));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('derives official Supabase direct TUS endpoint & inspects bucket file_size_limit', async () => {
    assert.equal(
      deriveSupabaseTusEndpoint('https://auxwljrbichgacqkoxha.supabase.co'),
      'https://auxwljrbichgacqkoxha.storage.supabase.co/storage/v1/upload/resumable',
    );
    assert.equal(
      deriveSupabaseTusEndpoint('https://auxwljrbichgacqkoxha.storage.supabase.co'),
      'https://auxwljrbichgacqkoxha.storage.supabase.co/storage/v1/upload/resumable',
    );

    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    mockSupabase.setBucketFileSizeLimitBytes(50 * 1024 * 1024);
    const limits = await adapter.inspectVideoBucketLimits();
    assert.equal(limits.accessible, true);
    assert.equal(limits.bucketFileSizeLimitBytes, 50 * 1024 * 1024);
    assert.equal(limits.freeTierGlobalLimitBytes, 50 * 1024 * 1024);
    assert.equal(limits.tusChunkSizeBytes, SUPABASE_TUS_CHUNK_SIZE_BYTES);
    mockSupabase.setBucketFileSizeLimitBytes(500 * 1024 * 1024);
  });

  it('uses TUS v1.0.0 with 6 MiB streaming chunks, resumes mid-transfer faults, restarts expired 410 sessions, and preserves HTTP 413 limits', async () => {
    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    // 14 MiB file -> 6 MiB + 6 MiB + 2 MiB = 3 TUS chunks
    const bigFile = path.join(tmpDir, 'tus_14mib.mp4');
    createSizedValidMp4OnDisk(baseMp4Path, bigFile, 14 * 1024 * 1024);

    // Inject transient 500 error on chunk 2 -> must resume via HEAD without restarting from byte 0
    mockSupabase.patchSizes.length = 0;
    mockSupabase.headRequests.length = 0;
    mockSupabase.setFailNextPatchWithStatus(500);

    const progressUpdates: number[] = [];
    let savedTusUrl = '';
    const res = await adapter.uploadFile(bigFile, 'videos/2026-12-14/tus_test_14mib.mp4', 'video/mp4', {
      onTusUrlCreated: (u) => {
        savedTusUrl = u;
      },
      onProgress: (p) => {
        progressUpdates.push(p.percent);
      },
    });

    assert.equal(res.protocol, 'tus');
    assert.equal(res.sizeBytes, 14 * 1024 * 1024);
    assert.ok(savedTusUrl.includes('/storage/v1/upload/resumable/'));
    assert.ok(progressUpdates.includes(100));
    assert.ok(mockSupabase.patchSizes.some((s) => s === 6 * 1024 * 1024));
    assert.ok(mockSupabase.headRequests.length >= 1, 'Expected HEAD offset verification during TUS resume');

    // Simulate expired TUS URL (410 Gone) -> automatic restart and verified completion
    const secondFile = path.join(tmpDir, 'tus_7mib.mp4');
    createSizedValidMp4OnDisk(baseMp4Path, secondFile, 7 * 1024 * 1024);
    const expiredId = crypto.randomUUID();
    mockSupabase.setForceExpireSessionOnce(expiredId);
    const resRestarted = await adapter.uploadFile(secondFile, 'videos/2026-12-14/tus_restarted.mp4', 'video/mp4', {
      tusUploadUrl: `${mockTusEndpoint}/${expiredId}`,
    });
    assert.equal(resRestarted.protocol, 'tus');
    assert.equal(resRestarted.sizeBytes, 7 * 1024 * 1024);

    // Simulate HTTP 413 from Supabase Free-tier 50 MB limit -> surfaced truthfully as 413 terminal
    mockSupabase.setForce413OnTusPost(true);
    await assert.rejects(
      () => adapter.uploadFile(secondFile, 'videos/2026-12-14/tus_413.mp4', 'video/mp4'),
      (err: unknown) => {
        assert.ok(err instanceof SupabaseStorageUploadError);
        assert.equal(err.httpStatus, 413);
        assert.equal(err.recoveryState, 'terminal');
        return true;
      },
    );
  });

  it('handles separate 10 MB, 49 MB, 51 MB, 100 MB, and 200 MB upload tests end-to-end with compression, Supabase verification, SQLite tracking, cleanup & playback', async () => {
    const appTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-sizes-'));
    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    const instance = await createTellTvApp({
      dataDir: appTmp,
      mountFrontend: false,
      enableAutoSweep: false,
      verifyTokenOverride: makeTokenVerifier(),
      supabaseAdapter: adapter,
      playbackDeliveryMode: 'p2p_only',
    });
    const { server, baseUrl } = await startHttpServer(instance.app);

    try {
      // Seed admin account profile (exempt from 1/day reservation limit so we can run 5 separate uploads cleanly)
      instance.db.upsertAuthIndex({
        uid: 'uid_admin_exempt',
        email: 'delaguila2997@gmail.com',
        username: 'telltv_admin',
        channelName: 'TELL TV Official',
        bio: '',
        photoUrl: '',
        location: 'Guatemala',
        status: 'active',
        updatedAt: new Date().toISOString(),
      });

      const todayRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(todayRes.status, 200);
      assert.ok(todayRes.data.availableSlots.length >= 6);

      const testTiers = [
        { label: '10 MB', bytes: 10 * 1024 * 1024 },
        { label: '49 MB', bytes: 49 * 1024 * 1024 },
        { label: '51 MB', bytes: 51 * 1024 * 1024 },
        { label: '100 MB', bytes: 100 * 1024 * 1024 },
        { label: '200 MB', bytes: 200 * 1024 * 1024 },
      ];

      for (let i = 0; i < testTiers.length; i += 1) {
        const tier = testTiers[i];
        const slot = todayRes.data.availableSlots[todayRes.data.availableSlots.length - 1 - i];
        const tierPath = path.join(appTmp, `sample_${tier.label.replace(/\s+/g, '')}.mp4`);
        createSizedValidMp4OnDisk(baseMp4Path, tierPath, tier.bytes);

        const resvRes = await apiJson<{ reservation: { reservationId: string; cycleId: string; segmentNumber: number } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: 'tok_admin',
            body: {
              cycleId: slot.cycleId,
              segmentNumber: slot.segmentNumber,
              idempotencyKey: `idem_size_${i}_${Date.now()}`,
            },
          },
        );
        assert.equal(resvRes.status, 200, `${tier.label}: expected reservation HTTP 200`);
        const resv = resvRes.data.reservation;

        const uploadOutcome = await uploadVideoViaResumableEndpoints({
          baseUrl,
          token: 'tok_admin',
          reservationId: resv.reservationId,
          cycleId: resv.cycleId,
          filePath: tierPath,
          fileName: `test_${i}.mp4`,
        });
        assert.equal(uploadOutcome.completeStatus, 200, `${tier.label}: complete failed: ${JSON.stringify(uploadOutcome.data)}`);
        assert.equal(uploadOutcome.data.storageProvider, 'supabase', `${tier.label}: expected supabase provider`);
        const storedBytes = Number(uploadOutcome.data.fileSizeBytes);
        assert.ok(storedBytes > 0 && storedBytes <= 50 * 1024 * 1024, `${tier.label}: stored size ${storedBytes} must be <= 50 MiB`);
        if (tier.bytes > 50 * 1024 * 1024) {
          assert.ok(storedBytes <= 40 * 1024 * 1024, `${tier.label}: compressed size ${storedBytes} must be <= 40 MiB`);
        }

        const supabasePath = String(uploadOutcome.data.supabasePath);
        assert.ok(mockSupabase.objects.has(`tell-tv-videos/${supabasePath}`), `${tier.label}: missing in mock Supabase`);

        // Submit video to schedule and verify SQLite + P2P manifest + admin moderation stream
        const submitRes = await apiJson<{
          video: {
            videoId: string;
            playbackUrl?: string;
            p2pOnly?: boolean;
            p2pManifest?: unknown;
            moderationPreviewUrl?: string;
            mediaUrl: string;
          };
        }>(
          baseUrl,
          '/api/videos/submit',
          {
            method: 'POST',
            token: 'tok_admin',
            body: {
              videoId: `vid_tier_${i}_${Date.now()}`,
              reservationId: resv.reservationId,
              title: `Size test ${tier.label}`,
              mediaUrl: uploadOutcome.data.mediaUrl,
              storageProvider: 'supabase',
              supabasePath,
              mimeType: 'video/mp4',
              fileSizeBytes: storedBytes,
              durationSeconds: Number(uploadOutcome.data.durationSeconds || 2),
              aspectWidth: 480,
              aspectHeight: 854,
              orientation: 'vertical',
              fileHash: `${uploadOutcome.data.fileHash}_${i}`,
              p2pManifest: uploadOutcome.data.p2pManifest,
            },
          },
        );
        assert.equal(submitRes.status, 200, `${tier.label}: submit failed`);
        assert.equal(submitRes.data.video.playbackUrl, undefined);
        assert.equal(submitRes.data.video.p2pOnly, true);
        assert.ok(submitRes.data.video.p2pManifest);

        const dbVideo = instance.db.getVideoById(submitRes.data.video.videoId);
        assert.ok(dbVideo && dbVideo.supabasePath === supabasePath);

        const adminOv = await apiJson<{
          videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
        }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
        const modUrl = adminOv.data.videos.find((v) => v.videoId === submitRes.data.video.videoId)?.moderationPreviewUrl;
        assert.ok(modUrl, `${tier.label}: missing moderationPreviewUrl`);

        const playRes = await fetch(`${baseUrl}${modUrl}`, {
          headers: { Range: 'bytes=0-1023' },
        });
        if (playRes.status !== 200 && playRes.status !== 206) {
          const errBody = await playRes.text();
          assert.fail(`${tier.label}: admin moderation preview failed (${playRes.status}) url=${modUrl} body=${errBody}`);
        }
        await playRes.arrayBuffer();

        // Remove local input file immediately to keep tmp disk usage low
        fs.unlinkSync(tierPath);
      }

      // Check local partials folder has zero leftover .part or optimized MP4 files
      const leftoverPartials = fs
        .readdirSync(path.join(appTmp, 'uploads', 'partials'))
        .filter((f) => f.endsWith('.part') || f.endsWith('.mp4'));
      assert.equal(leftoverPartials.length, 0, `Expected temp files cleaned up, found: ${leftoverPartials.join(', ')}`);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      instance.stopTimers();
      instance.db.db.close();
      fs.rmSync(appTmp, { recursive: true, force: true });
    }
  });

  it('enforces 5-slot upload queue without delaying reservations, handles upload failures without releasing slot, auto-promotes on completion/cancel, fires notification once, and exempts delaguila2997@gmail.com only by identity', async () => {
    const appTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-queue-'));
    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    const instance = await createTellTvApp({
      dataDir: appTmp,
      mountFrontend: false,
      enableAutoSweep: false,
      verifyTokenOverride: makeTokenVerifier(),
      supabaseAdapter: adapter,
    });
    const { server, baseUrl } = await startHttpServer(instance.app);

    try {
      const nowIso = new Date().toISOString();
      // Create 8 normal users + 1 exempt admin + 1 spoofed user trying to mimic delaguila2997@gmail.com via username/channelName
      for (let i = 1; i <= 8; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_user_${i}`,
          email: `user${i}@telltv.test`,
          username: `creator_${i}`,
          channelName: `Creator ${i}`,
          bio: '',
          photoUrl: '',
          location: 'Guatemala',
          status: 'active',
          updatedAt: nowIso,
        });
      }
      instance.db.upsertAuthIndex({
        uid: 'uid_admin_exempt',
        email: 'delaguila2997@gmail.com',
        username: 'telltv_admin',
        channelName: 'TELL TV Official',
        bio: '',
        photoUrl: '',
        location: 'Guatemala',
        status: 'active',
        updatedAt: nowIso,
      });
      instance.db.upsertAuthIndex({
        uid: 'uid_spoof_user',
        email: 'spoofed@telltv.test',
        username: 'delaguila2997@gmail.com',
        channelName: 'delaguila2997@gmail.com',
        bio: '',
        photoUrl: '',
        location: 'Guatemala',
        status: 'active',
        updatedAt: nowIso,
      });

      const todayRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.ok(todayRes.data.availableSlots.length >= 12);
      const slots = todayRes.data.availableSlots.slice(-12);

      // 1. All 8 users reserve freely WITHOUT waiting for TOMAR TURNO
      const resvIds: string[] = [];
      for (let i = 1; i <= 8; i += 1) {
        const slot = slots[i - 1];
        const r = await apiJson<{
          ok: boolean;
          reservation: { reservationId: string };
          uploadQueue: {
            activeSlotsUsed: number;
            reservations: Array<{ status: string; label: string; queuePosition: number | null }>;
          };
        }>(baseUrl, '/api/reservations/create', {
          method: 'POST',
          token: `tok_u${i}`,
          body: {
            cycleId: slot.cycleId,
            segmentNumber: slot.segmentNumber,
            idempotencyKey: `q_idem_${i}`,
          },
        });
        assert.equal(r.status, 200, `User ${i} reservation should never wait`);
        resvIds.push(r.data.reservation.reservationId);
      }

      // 2. Verify slots 1..5 are AVAILABLE and 6..8 are WAITING (#1, #2, #3)
      for (let i = 1; i <= 5; i += 1) {
        const stEs = await apiJson<{
          activeSlotsUsed: number;
          reservations: Array<{ status: string; label: string; queuePosition: number | null }>;
        }>(baseUrl, '/api/upload-queue/status?lang=es', { token: `tok_u${i}` });
        assert.equal(stEs.data.activeSlotsUsed, 5);
        assert.equal(stEs.data.reservations[0].status, 'AVAILABLE');
        assert.equal(stEs.data.reservations[0].label, 'TU SUBIDA ESTÁ DISPONIBLE');
      }
      for (let i = 6; i <= 8; i += 1) {
        const stEs = await apiJson<{
          activeSlotsUsed: number;
          reservations: Array<{ status: string; label: string; queuePosition: number | null }>;
        }>(baseUrl, '/api/upload-queue/status?lang=es', { token: `tok_u${i}` });
        assert.equal(stEs.data.reservations[0].status, 'WAITING');
        assert.equal(stEs.data.reservations[0].label, 'EN ESPERA');
        assert.equal(stEs.data.reservations[0].queuePosition, i - 5);
      }

      // 3. Spoofed user (display/username == delaguila2997@gmail.com, non-exempt UID) reserves slot 9 and MUST still wait!
      const spoofResv = await apiJson<{
        reservation: { reservationId: string };
        uploadQueue: { reservations: Array<{ status: string; isExempt: boolean; queuePosition: number | null }> };
      }>(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_spoof',
        body: {
          cycleId: slots[8].cycleId,
          segmentNumber: slots[8].segmentNumber,
          idempotencyKey: 'q_idem_spoof',
        },
      });
      assert.equal(spoofResv.status, 200);
      assert.equal(spoofResv.data.uploadQueue.reservations[0].isExempt, false);
      assert.equal(spoofResv.data.uploadQueue.reservations[0].status, 'WAITING');
      assert.equal(spoofResv.data.uploadQueue.reservations[0].queuePosition, 4);

      // 4. Waiting user 6 is blocked by HTTP 423 on init & submit
      const blockedInit = await apiJson<{ code: string; queuePosition: number }>(baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u6',
        body: {
          reservationId: resvIds[5],
          cycleId: slots[5].cycleId,
          segmentType: 'free',
          fileName: 'blocked.mp4',
          mimeType: 'video/mp4',
          totalBytes: 1024,
          durationSeconds: 3,
        },
      });
      assert.equal(blockedInit.status, 423);
      assert.equal(blockedInit.data.code, 'UPLOAD_QUEUE_WAITING');

      // 5. Exempt account delaguila2997@gmail.com uploads while all 5 public slots are occupied -> NO wait & NO public slot consumed
      const adminResv = await apiJson<{
        reservation: { reservationId: string; cycleId: string };
        uploadQueue: { activeSlotsUsed: number; isExempt: boolean; reservations: Array<{ status: string; isExempt: boolean }> };
      }>(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_admin',
        body: {
          cycleId: slots[9].cycleId,
          segmentNumber: slots[9].segmentNumber,
          idempotencyKey: 'q_idem_admin',
        },
      });
      assert.equal(adminResv.status, 200);
      assert.equal(adminResv.data.uploadQueue.isExempt, true);
      assert.equal(adminResv.data.uploadQueue.activeSlotsUsed, 5, 'Exempt account must NOT consume any of the 5 public slots');
      assert.equal(adminResv.data.uploadQueue.reservations[0].status, 'AVAILABLE');

      const adminUpload = await uploadVideoViaResumableEndpoints({
        baseUrl,
        token: 'tok_admin',
        reservationId: adminResv.data.reservation.reservationId,
        cycleId: adminResv.data.reservation.cycleId,
        filePath: baseMp4Path,
        fileName: 'admin_exempt.mp4',
      });
      assert.equal(adminUpload.completeStatus, 200);

      // 6. User 1 fails upload with corrupt file -> grant MUST NOT be released to User 6
      const badPath = path.join(appTmp, 'corrupt.mp4');
      fs.writeFileSync(badPath, Buffer.from('not a real video file at all'));
      const failedU1 = await uploadVideoViaResumableEndpoints({
        baseUrl,
        token: 'tok_u1',
        reservationId: resvIds[0],
        cycleId: slots[0].cycleId,
        filePath: badPath,
        fileName: 'corrupt.mp4',
      });
      assert.equal(failedU1.completeStatus, 400);

      const u6StillWaiting = await apiJson<{
        reservations: Array<{ status: string; queuePosition: number | null }>;
      }>(baseUrl, '/api/upload-queue/status', { token: 'tok_u6' });
      assert.equal(u6StillWaiting.data.reservations[0].status, 'WAITING');
      assert.equal(u6StillWaiting.data.reservations[0].queuePosition, 1);

      // 7. Connect User 6 SSE stream + opt into notifications (optional) before User 1 completes
      const prefRes = await apiJson<{ notificationsEnabled: boolean }>(
        baseUrl,
        '/api/upload-queue/notifications/preference',
        {
          method: 'POST',
          token: 'tok_u6',
          body: { enabled: true },
        },
      );
      assert.equal(prefRes.status, 200);
      assert.equal(prefRes.data.notificationsEnabled, true);

      const sseAbort = new AbortController();
      const sseEvents: Array<{ type?: string; reservationId?: string }> = [];
      const sseRes = await fetch(`${baseUrl}/api/upload-queue/stream?token=tok_u6&lang=es`, {
        signal: sseAbort.signal,
      });
      assert.equal(sseRes.status, 200);
      const sseReader = sseRes.body!.getReader();
      const decoder = new TextDecoder();
      const readSseLoop = (async () => {
        let buf = '';
        try {
          while (true) {
            const { value, done } = await sseReader.read();
            if (done) break;
            buf += decoder.decode(value, { stream: true });
            const frames = buf.split('\n\n');
            buf = frames.pop() || '';
            for (const f of frames) {
              if (f.startsWith('data: ')) {
                sseEvents.push(JSON.parse(f.slice(6)) as { type?: string; reservationId?: string });
              }
            }
          }
        } catch {
          // Aborted cleanly at end
        }
      })();

      // 8. User 1 completes real upload + submit -> User 6 promoted automatically!
      const u1Upload = await uploadVideoViaResumableEndpoints({
        baseUrl,
        token: 'tok_u1',
        reservationId: resvIds[0],
        cycleId: slots[0].cycleId,
        filePath: baseMp4Path,
        fileName: 'user1_valid.mp4',
      });
      assert.equal(u1Upload.completeStatus, 200);

      const u1Submit = await apiJson<{ video: { videoId: string } }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u1',
        body: {
          videoId: `vid_u1_${Date.now()}`,
          reservationId: resvIds[0],
          title: 'User 1 broadcast',
          mediaUrl: u1Upload.data.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: u1Upload.data.supabasePath,
          mimeType: 'video/mp4',
          fileSizeBytes: u1Upload.data.fileSizeBytes,
          durationSeconds: 2,
          aspectWidth: 480,
          aspectHeight: 854,
          orientation: 'vertical',
          fileHash: `${u1Upload.data.fileHash}_u1`,
        },
      });
      assert.equal(u1Submit.status, 200);

      await new Promise((r) => setTimeout(r, 120));
      sseAbort.abort();
      await readSseLoop;

      assert.ok(
        sseEvents.some((e) => e.type === 'upload_authorized' && e.reservationId === resvIds[5]),
        `Expected SSE upload_authorized for reservation 6, got ${JSON.stringify(sseEvents)}`,
      );

      const u1After = await apiJson<{
        reservations: Array<{ status: string; label: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u1' });
      assert.equal(u1After.data.reservations[0].status, 'UPLOADED');
      assert.equal(u1After.data.reservations[0].label, 'VIDEO SUBIDO');

      const u6Promoted = await apiJson<{
        unreadNotificationsCount: number;
        unreadNotifications: Array<{ reservationId: string; title: string; body: string }>;
        reservations: Array<{ status: string; label: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=es', { token: 'tok_u6' });
      assert.equal(u6Promoted.data.reservations[0].status, 'AVAILABLE');
      assert.equal(u6Promoted.data.reservations[0].label, 'TU SUBIDA ESTÁ DISPONIBLE');
      assert.equal(u6Promoted.data.unreadNotificationsCount, 1);
      assert.equal(u6Promoted.data.unreadNotifications[0].title, '¡Ya puedes subir tu video a Tell TV!');

      // Ack notification -> unread count drops to 0 and never re-fires
      const ackRes = await apiJson<{ acknowledged: number }>(
        baseUrl,
        '/api/upload-queue/notifications/ack',
        {
          method: 'POST',
          token: 'tok_u6',
          body: { reservationId: resvIds[5] },
        },
      );
      assert.equal(ackRes.status, 200);
      assert.equal(ackRes.data.acknowledged, 1);

      const u6AfterAck = await apiJson<{ unreadNotificationsCount: number }>(
        baseUrl,
        '/api/upload-queue/status?lang=es',
        { token: 'tok_u6' },
      );
      assert.equal(u6AfterAck.data.unreadNotificationsCount, 0);

      // 9. User 2 cancels reservation -> User 7 is promoted immediately
      const cancelU2 = await apiJson<{ ok: boolean }>(baseUrl, '/api/reservations/cancel', {
        method: 'POST',
        token: 'tok_u2',
        body: { reservationId: resvIds[1] },
      });
      assert.equal(cancelU2.status, 200);

      const u7Promoted = await apiJson<{
        reservations: Array<{ status: string; label: string }>;
      }>(baseUrl, '/api/upload-queue/status?lang=en', { token: 'tok_u7' });
      assert.equal(u7Promoted.data.reservations[0].status, 'AVAILABLE');
      assert.equal(u7Promoted.data.reservations[0].label, 'YOUR UPLOAD IS AVAILABLE');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      instance.stopTimers();
      instance.db.db.close();
      fs.rmSync(appTmp, { recursive: true, force: true });
    }
  });

  it('orders queue strictly by ascending turn number (Turn #300 reserved early still waits behind #6/#7/#8), unlocks 1->6, 2->7, 3->8, persists across restart, and blocks all server/TUS bypasses', async () => {
    const appTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-seq-order-'));
    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    let instance = await createTellTvApp({
      dataDir: appTmp,
      mountFrontend: false,
      enableAutoSweep: false,
      verifyTokenOverride: makeTokenVerifier(),
      supabaseAdapter: adapter,
    });
    let srv = await startHttpServer(instance.app);

    try {
      const nowIso = new Date().toISOString();
      // Users 1..9 + admin (u9 will reserve high Turn BEFORE u6/u7/u8 reserve Turns #6/#7/#8)
      for (let i = 1; i <= 9; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_user_${i}`,
          email: `user${i}@telltv.test`,
          username: `seq_creator_${i}`,
          channelName: `Seq Creator ${i}`,
          bio: '',
          photoUrl: '',
          location: 'Guatemala',
          status: 'active',
          updatedAt: nowIso,
        });
      }
      instance.db.upsertAuthIndex({
        uid: 'uid_admin_exempt',
        email: 'delaguila2997@gmail.com',
        username: 'telltv_admin',
        channelName: 'TELL TV Official',
        bio: '',
        photoUrl: '',
        location: 'Guatemala',
        status: 'active',
        updatedAt: nowIso,
      });

      const todayRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(srv.baseUrl, '/api/schedule/today');
      assert.equal(todayRes.status, 200);
      const slots = todayRes.data.availableSlots;
      assert.ok(slots.length >= 15);

      // Pick ordered future slots (ascending segmentNumber) and one high slot ("Turn #300" style)
      const s1 = slots[slots.length - 12];
      const s2 = slots[slots.length - 11];
      const s3 = slots[slots.length - 10];
      const s4 = slots[slots.length - 9];
      const s5 = slots[slots.length - 8];
      const s6 = slots[slots.length - 7];
      const s7 = slots[slots.length - 6];
      const s8 = slots[slots.length - 5];
      const sHigh300 = slots[slots.length - 1];
      const sAdmin = slots[slots.length - 2];

      assert.ok(
        s1.segmentNumber < s2.segmentNumber &&
          s2.segmentNumber < s3.segmentNumber &&
          s3.segmentNumber < s4.segmentNumber &&
          s4.segmentNumber < s5.segmentNumber &&
          s5.segmentNumber < s6.segmentNumber &&
          s6.segmentNumber < s7.segmentNumber &&
          s7.segmentNumber < s8.segmentNumber &&
          s8.segmentNumber < sHigh300.segmentNumber,
      );

      // Reserve 1..5 first (all 5 public slots active)
      const resvByUser: Record<number, { reservationId: string; cycleId: string; segmentNumber: number }> = {};
      for (const [uidx, slot] of [
        [1, s1],
        [2, s2],
        [3, s3],
        [4, s4],
        [5, s5],
      ] as const) {
        const r = await apiJson<{ reservation: { reservationId: string; cycleId: string; segmentNumber: number } }>(
          srv.baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: `tok_u${uidx}`,
            body: {
              cycleId: slot.cycleId,
              segmentNumber: slot.segmentNumber,
              idempotencyKey: `seq_init_${uidx}`,
            },
          },
        );
        assert.equal(r.status, 200);
        resvByUser[uidx] = r.data.reservation;
      }

      // Reserve sHigh300 (u9) BEFORE u6, u7, u8 reserve s6, s7, s8!
      const rHigh = await apiJson<{ reservation: { reservationId: string; cycleId: string; segmentNumber: number } }>(
        srv.baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u9',
          body: {
            cycleId: sHigh300.cycleId,
            segmentNumber: sHigh300.segmentNumber,
            idempotencyKey: 'seq_high_300',
          },
        },
      );
      assert.equal(rHigh.status, 200);
      resvByUser[9] = rHigh.data.reservation;

      // Now reserve u6, u7, u8 (earlier turn numbers than sHigh300, later createdAt!)
      for (const [uidx, slot] of [
        [6, s6],
        [7, s7],
        [8, s8],
      ] as const) {
        const r = await apiJson<{ reservation: { reservationId: string; cycleId: string; segmentNumber: number } }>(
          srv.baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: `tok_u${uidx}`,
            body: {
              cycleId: slot.cycleId,
              segmentNumber: slot.segmentNumber,
              idempotencyKey: `seq_late_${uidx}`,
            },
          },
        );
        assert.equal(r.status, 200);
        resvByUser[uidx] = r.data.reservation;
      }

      // Queue positions MUST be u6=#1, u7=#2, u8=#3, u9(high #300)=#4
      for (const [uidx, expectedPos] of [
        [6, 1],
        [7, 2],
        [8, 3],
        [9, 4],
      ] as const) {
        const st = await apiJson<{
          reservations: Array<{ status: string; queuePosition: number | null }>;
        }>(srv.baseUrl, '/api/upload-queue/status', { token: `tok_u${uidx}` });
        assert.equal(st.data.reservations[0].status, 'WAITING');
        assert.equal(
          st.data.reservations[0].queuePosition,
          expectedPos,
          `Expected user ${uidx} to be queuePosition #${expectedPos}, got ${st.data.reservations[0].queuePosition}`,
        );
      }

      // Server restart simulation: close HTTP & SQLite and reboot from same dataDir
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
      instance.stopTimers();
      instance.db.db.close();

      instance = await createTellTvApp({
        dataDir: appTmp,
        mountFrontend: false,
        enableAutoSweep: false,
        verifyTokenOverride: makeTokenVerifier(),
        supabaseAdapter: adapter,
      });
      srv = await startHttpServer(instance.app);

      // Active grants and exact turn-number queue positions must survive restart untouched
      for (const uidx of [1, 2, 3, 4, 5]) {
        const st = await apiJson<{
          activeSlotsUsed: number;
          reservations: Array<{ status: string }>;
        }>(srv.baseUrl, '/api/upload-queue/status', { token: `tok_u${uidx}` });
        assert.equal(st.data.activeSlotsUsed, 5);
        assert.equal(st.data.reservations[0].status, 'AVAILABLE');
      }
      for (const [uidx, expectedPos] of [
        [6, 1],
        [7, 2],
        [8, 3],
        [9, 4],
      ] as const) {
        const st = await apiJson<{
          reservations: Array<{ status: string; queuePosition: number | null }>;
        }>(srv.baseUrl, '/api/upload-queue/status', { token: `tok_u${uidx}` });
        assert.equal(st.data.reservations[0].status, 'WAITING');
        assert.equal(st.data.reservations[0].queuePosition, expectedPos);
      }

      // Verify ALL server-side bypass attempts are rejected for WAITING user (u9 / sHigh300)
      const bypassAuthorize = await apiJson<{ code: string }>(
        srv.baseUrl,
        '/api/media/authorize-upload',
        {
          method: 'POST',
          token: 'tok_u9',
          body: {
            reservationId: resvByUser[9].reservationId,
            fileName: 'bypass.mp4',
            mimeType: 'video/mp4',
            totalBytes: 5000,
          },
        },
      );
      assert.equal(bypassAuthorize.status, 423);
      assert.equal(bypassAuthorize.data.code, 'UPLOAD_QUEUE_WAITING');

      const bypassInit = await apiJson<{ code: string }>(srv.baseUrl, '/api/media/upload/init', {
        method: 'POST',
        token: 'tok_u9',
        body: {
          reservationId: resvByUser[9].reservationId,
          cycleId: resvByUser[9].cycleId,
          segmentType: 'free',
          fileName: 'bypass.mp4',
          mimeType: 'video/mp4',
          totalBytes: 2048,
          durationSeconds: 2,
        },
      });
      assert.equal(bypassInit.status, 423);

      const bypassFormWithResv = new FormData();
      bypassFormWithResv.append('kind', 'video');
      bypassFormWithResv.append('reservationId', resvByUser[9].reservationId);
      bypassFormWithResv.append('file', new Blob([fs.readFileSync(baseMp4Path)], { type: 'video/mp4' }), 'bypass.mp4');
      const bypassLegacyResv = await fetch(`${srv.baseUrl}/api/media/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_u9' },
        body: bypassFormWithResv,
      });
      assert.equal(bypassLegacyResv.status, 423);

      // Omitting reservationId on /api/media/upload must ALSO be rejected for non-admin
      const bypassFormNoResv = new FormData();
      bypassFormNoResv.append('kind', 'video');
      bypassFormNoResv.append('file', new Blob([fs.readFileSync(baseMp4Path)], { type: 'video/mp4' }), 'bypass_no_resv.mp4');
      const bypassNoResv = await fetch(`${srv.baseUrl}/api/media/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok_u9' },
        body: bypassFormNoResv,
      });
      assert.equal(bypassNoResv.status, 400);

      // Direct chunk/complete with pre-existing upload session whose grant is revoked -> blocked 423
      instance.db.db
        .prepare(
          `INSERT INTO upload_sessions (
            upload_id, uid, reservation_id, cycle_id, segment_type, file_name, mime_type,
            total_bytes, received_bytes, duration_seconds, file_fingerprint, part_path, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, 'free', 'revoked.mp4', 'video/mp4', ?, 0, 2, ?, ?, 'in_progress', ?, ?)`,
        )
        .run(
          'upl_bypass_test',
          'uid_user_9',
          resvByUser[9].reservationId,
          resvByUser[9].cycleId,
          1024,
          'fp_bypass_test',
          path.join(appTmp, 'uploads', 'partials', 'upl_bypass_test.part'),
          nowIso,
          nowIso,
        );
      fs.writeFileSync(path.join(appTmp, 'uploads', 'partials', 'upl_bypass_test.part'), Buffer.alloc(0));

      const bypassChunk = await fetch(
        `${srv.baseUrl}/api/media/upload/chunk/upl_bypass_test?offset=0`,
        {
          method: 'PUT',
          headers: { Authorization: 'Bearer tok_u9', 'Content-Type': 'application/octet-stream' },
          body: new Uint8Array(64),
        },
      );
      assert.equal(bypassChunk.status, 423);

      const bypassComplete = await fetch(
        `${srv.baseUrl}/api/media/upload/complete/upl_bypass_test`,
        {
          method: 'POST',
          headers: { Authorization: 'Bearer tok_u9' },
        },
      );
      assert.equal(bypassComplete.status, 423);

      const bypassSubmit = await apiJson<{ code: string }>(srv.baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_u9',
        body: {
          videoId: `vid_bypass_${Date.now()}`,
          reservationId: resvByUser[9].reservationId,
          title: 'Bypass video',
          mediaUrl: 'https://invalid.example/video.mp4',
          storageProvider: 'supabase',
          supabasePath: 'videos/fake/bypass.mp4',
          mimeType: 'video/mp4',
          fileSizeBytes: 1024,
          durationSeconds: 2,
          aspectWidth: 480,
          aspectHeight: 854,
          orientation: 'vertical',
          fileHash: 'hash_bypass',
        },
      });
      assert.equal(bypassSubmit.status, 423);

      // TUS mid-transfer authorization abort check (no PATCH sent when revoked mid-stream)
      const tusTestFile = path.join(appTmp, 'tus_abort_check.mp4');
      createSizedValidMp4OnDisk(baseMp4Path, tusTestFile, 7 * 1024 * 1024);
      let tusChecks = 0;
      await assert.rejects(
        () =>
          adapter.uploadFile(tusTestFile, `videos/${s1.cycleId}/tus_abort_check.mp4`, 'video/mp4', {
            ensureAuthorized: () => {
              tusChecks += 1;
              if (tusChecks >= 2) {
                throw Object.assign(new Error('Turno en espera mid-TUS'), {
                  httpStatus: 423,
                  code: 'UPLOAD_QUEUE_WAITING',
                });
              }
            },
          }),
        (err: unknown) => {
          const e = err as { httpStatus?: number; code?: string };
          assert.equal(e.httpStatus, 423);
          assert.equal(e.code, 'UPLOAD_QUEUE_WAITING');
          return true;
        },
      );

      // Admin exempt account uploads freely while queue is 5/5 without consuming any public slot
      const rAdmin = await apiJson<{
        reservation: { reservationId: string; cycleId: string };
        uploadQueue: { activeSlotsUsed: number; isExempt: boolean };
      }>(srv.baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_admin',
        body: {
          cycleId: sAdmin.cycleId,
          segmentNumber: sAdmin.segmentNumber,
          idempotencyKey: 'seq_admin_exempt',
        },
      });
      assert.equal(rAdmin.status, 200);
      assert.equal(rAdmin.data.uploadQueue.isExempt, true);
      assert.equal(rAdmin.data.uploadQueue.activeSlotsUsed, 5);

      // Complete Turns 1, 2, 3, 4 sequentially and verify strict unlocks: 1->6, 2->7, 3->8, 4->#300(u9)
      const completePublicTurn = async (uidx: number) => {
        const r = resvByUser[uidx];
        const up = await uploadVideoViaResumableEndpoints({
          baseUrl: srv.baseUrl,
          token: `tok_u${uidx}`,
          reservationId: r.reservationId,
          cycleId: r.cycleId,
          filePath: baseMp4Path,
          fileName: `turn_${uidx}.mp4`,
        });
        assert.equal(up.completeStatus, 200, `Turn ${uidx} upload failed`);
        const sub = await apiJson<{ ok: boolean }>(srv.baseUrl, '/api/videos/submit', {
          method: 'POST',
          token: `tok_u${uidx}`,
          body: {
            videoId: `vid_seq_${uidx}_${Date.now()}`,
            reservationId: r.reservationId,
            title: `Seq video ${uidx}`,
            mediaUrl: up.data.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: up.data.supabasePath,
            mimeType: 'video/mp4',
            fileSizeBytes: up.data.fileSizeBytes,
            durationSeconds: 2,
            aspectWidth: 480,
            aspectHeight: 854,
            orientation: 'vertical',
            fileHash: `${up.data.fileHash}_seq_${uidx}`,
          },
        });
        assert.equal(sub.status, 200, `Turn ${uidx} submit failed`);
      };

      const getStatuses = async () => {
        const resMap: Record<number, string> = {};
        for (const uidx of [6, 7, 8, 9]) {
          const st = await apiJson<{ reservations: Array<{ status: string }> }>(
            srv.baseUrl,
            '/api/upload-queue/status',
            { token: `tok_u${uidx}` },
          );
          resMap[uidx] = st.data.reservations[0].status;
        }
        return resMap;
      };

      // Turn 1 completes -> Turn 6 opens, 7/8/300 wait
      await completePublicTurn(1);
      assert.deepEqual(await getStatuses(), { 6: 'AVAILABLE', 7: 'WAITING', 8: 'WAITING', 9: 'WAITING' });

      // Turn 2 completes -> Turn 7 opens, 8/300 wait
      await completePublicTurn(2);
      assert.deepEqual(await getStatuses(), { 6: 'AVAILABLE', 7: 'AVAILABLE', 8: 'WAITING', 9: 'WAITING' });

      // Turn 3 completes -> Turn 8 opens, 300 still waits!
      await completePublicTurn(3);
      assert.deepEqual(await getStatuses(), { 6: 'AVAILABLE', 7: 'AVAILABLE', 8: 'AVAILABLE', 9: 'WAITING' });

      // Only after 4 finishes does Turn #300 (u9) unlock!
      await completePublicTurn(4);
      assert.deepEqual(await getStatuses(), { 6: 'AVAILABLE', 7: 'AVAILABLE', 8: 'AVAILABLE', 9: 'AVAILABLE' });
    } finally {
      await new Promise<void>((resolve) => srv.server.close(() => resolve()));
      instance.stopTimers();
      instance.db.db.close();
      fs.rmSync(appTmp, { recursive: true, force: true });
    }
  });

  it('allows a WAITING user to run Stage 1 independent compression (/api/media/prepare/*) with zero Supabase calls, preserves orientation/audio, supports tighter re-compression, then uploads & plays back in Stage 2', async () => {
    const appTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-prep-flow-'));
    const adapter = new SupabaseStorageAdapter(
      mockSupabaseUrl,
      'sb_secret_mock_server_only',
      'tell-tv-videos',
    );

    const instance = await createTellTvApp({
      dataDir: appTmp,
      mountFrontend: false,
      enableAutoSweep: false,
      verifyTokenOverride: makeTokenVerifier(),
      supabaseAdapter: adapter,
      playbackDeliveryMode: 'p2p_only',
    });
    const { server, baseUrl } = await startHttpServer(instance.app);

    try {
      const nowIso = new Date().toISOString();
      for (let i = 1; i <= 6; i += 1) {
        instance.db.upsertAuthIndex({
          uid: `uid_user_${i}`,
          email: `user${i}@telltv.test`,
          username: `prep_user_${i}`,
          channelName: `Prep User ${i}`,
          bio: '',
          photoUrl: '',
          location: 'Guatemala',
          status: 'active',
          updatedAt: nowIso,
        });
      }

      const todayRes = await apiJson<{
        availableSlots: Array<{ cycleId: string; segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      const slots = todayRes.data.availableSlots.slice(-8);

      // Occupy 5 slots with u1..u5 so u6 is strictly WAITING
      const resvIds: string[] = [];
      for (let i = 1; i <= 6; i += 1) {
        const slot = slots[i - 1];
        const r = await apiJson<{ reservation: { reservationId: string } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: `tok_u${i}`,
            body: {
              cycleId: slot.cycleId,
              segmentNumber: slot.segmentNumber,
              idempotencyKey: `prep_resv_${i}`,
            },
          },
        );
        assert.equal(r.status, 200);
        resvIds.push(r.data.reservation.reservationId);
      }

      const u6Status = await apiJson<{ reservations: Array<{ status: string }> }>(
        baseUrl,
        '/api/upload-queue/status',
        { token: 'tok_u6' },
      );
      assert.equal(u6Status.data.reservations[0].status, 'WAITING');

      // Generate a high-bitrate portrait MP4 (> 8 MB, 2s) so compression markedly shrinks it and Stage 2 exercises TUS
      const rawHighBitratePath = path.join(appTmp, 'raw_portrait_large.mp4');
      execFileSync(ffmpegBin, [
        '-y',
        '-f',
        'lavfi',
        '-i',
        'testsrc2=s=1080x1920:d=3:r=30',
        '-f',
        'lavfi',
        '-i',
        'sine=frequency=520:duration=3',
        '-c:v',
        'libx264',
        '-preset',
        'ultrafast',
        '-b:v',
        '22M',
        '-maxrate',
        '24M',
        '-bufsize',
        '24M',
        '-pix_fmt',
        'yuv420p',
        '-c:a',
        'aac',
        '-b:a',
        '192k',
        '-shortest',
        rawHighBitratePath,
      ]);
      const rawStat = fs.statSync(rawHighBitratePath);
      assert.ok(rawStat.size > 1_000_000, 'Expected substantial raw input MP4');

      // Snapshot Supabase object keys BEFORE Stage 1 -> must NOT change at all during Stage 1!
      const supabaseCountBefore = mockSupabase.objects.size;
      const tusCountBefore = mockSupabase.tusSessions.size;

      // Stage 1: Prepare / init / chunks / compress for WAITING user u6 (must succeed, NO 423!)
      const prepInit = await apiJson<{ ok: boolean; prepId: string; chunkSize: number }>(
        baseUrl,
        '/api/media/prepare/init',
        {
          method: 'POST',
          token: 'tok_u6',
          body: {
            reservationId: resvIds[5],
            cycleId: slots[5].cycleId,
            fileName: 'raw_portrait_large.mp4',
            mimeType: 'video/mp4',
            totalBytes: rawStat.size,
            durationSeconds: 3,
          },
        },
      );
      assert.equal(prepInit.status, 200, `WAITING user should prepare freely: ${JSON.stringify(prepInit.data)}`);
      const prepId = prepInit.data.prepId;

      const rawBytes = fs.readFileSync(rawHighBitratePath);
      const prepChunkSize = prepInit.data.chunkSize || 2 * 1024 * 1024;
      for (let off = 0; off < rawBytes.length; off += prepChunkSize) {
        const part = rawBytes.subarray(off, Math.min(rawBytes.length, off + prepChunkSize));
        const chunkRes = await fetch(
          `${baseUrl}/api/media/prepare/chunk/${encodeURIComponent(prepId)}?offset=${off}`,
          {
            method: 'PUT',
            headers: {
              Authorization: 'Bearer tok_u6',
              'Content-Type': 'application/octet-stream',
            },
            body: new Uint8Array(part),
          },
        );
        assert.equal(chunkRes.status, 200);
      }

      // Start async FFmpeg compression
      const compStart = await apiJson<{ ok: boolean; pending?: boolean }>(
        baseUrl,
        `/api/media/prepare/compress/${encodeURIComponent(prepId)}`,
        {
          method: 'POST',
          token: 'tok_u6',
          body: { async: true },
        },
      );
      assert.ok(compStart.status === 202 || compStart.status === 200);

      // Poll /api/media/prepare/status/:prepId until ready
      interface PrepStatusPayload {
        ok?: boolean;
        status: string;
        originalBytes: number;
        compressedBytes?: number;
        downloadUrl?: string;
        width?: number;
        height?: number;
      }
      let prepReady: PrepStatusPayload | null = null;
      for (let attempt = 0; attempt < 120; attempt += 1) {
        const st = await apiJson<PrepStatusPayload>(
          baseUrl,
          `/api/media/prepare/status/${encodeURIComponent(prepId)}`,
          { token: 'tok_u6' },
        );
        assert.equal(st.status, 200);
        if (st.data?.status === 'ready') {
          prepReady = st.data;
          break;
        }
        assert.notEqual(st.data?.status, 'failed', `Prep failed: ${JSON.stringify(st.data)}`);
        await new Promise((r) => setTimeout(r, 150));
      }
      assert.ok(prepReady && prepReady.downloadUrl, 'Expected ready prepared video with downloadUrl');
      assert.ok(
        (prepReady.compressedBytes || 0) > 0 && (prepReady.compressedBytes || 0) < rawStat.size,
        `Expected smaller compressed MP4 (${prepReady.compressedBytes} < ${rawStat.size})`,
      );
      assert.ok((prepReady.compressedBytes || 0) <= 40 * 1024 * 1024);

      // Supabase Storage MUST NOT have been touched during Stage 1!
      assert.equal(mockSupabase.objects.size, supabaseCountBefore, 'Stage 1 must NOT upload to Supabase Storage');
      assert.equal(mockSupabase.tusSessions.size, tusCountBefore, 'Stage 1 must NOT create TUS sessions');

      // Download compressed MP4 via signed download URL and inspect via ffprobe
      const dlRes = await fetch(`${baseUrl}${prepReady.downloadUrl}`);
      assert.equal(dlRes.status, 200);
      assert.ok(
        String(dlRes.headers.get('content-disposition') || '').includes('attachment'),
        'Expected attachment disposition for gallery save',
      );
      const compressedBuf = Buffer.from(await dlRes.arrayBuffer());
      assert.equal(compressedBuf.length, prepReady.compressedBytes);

      const savedLocalPath = path.join(appTmp, 'saved_to_gallery.mp4');
      fs.writeFileSync(savedLocalPath, compressedBuf);

      const ffprobeBin = ffprobeStaticInfo?.path && fs.existsSync(ffprobeStaticInfo.path)
        ? ffprobeStaticInfo.path
        : 'ffprobe';
      const probeJson = JSON.parse(
        execFileSync(ffprobeBin, [
          '-v',
          'error',
          '-show_streams',
          '-show_format',
          '-of',
          'json',
          savedLocalPath,
        ]).toString('utf8'),
      ) as {
        streams: Array<{ codec_type: string; width?: number; height?: number; sample_aspect_ratio?: string }>;
      };
      const vStream = probeJson.streams.find((s) => s.codec_type === 'video');
      const aStream = probeJson.streams.find((s) => s.codec_type === 'audio');
      assert.ok(vStream && vStream.height && vStream.width && vStream.height > vStream.width, 'Must preserve portrait orientation');
      assert.ok(aStream, 'Must preserve audio stream');

      // Test "Volver a comprimir" (tighter=true) also works cleanly
      const reComp = await apiJson<{ compressedBytes: number; downloadUrl: string }>(
        baseUrl,
        `/api/media/prepare/compress/${encodeURIComponent(prepId)}`,
        {
          method: 'POST',
          token: 'tok_u6',
          body: { async: false, tighter: true },
        },
      );
      assert.equal(reComp.status, 200);
      assert.ok(reComp.data.compressedBytes > 0 && reComp.data.compressedBytes <= 40 * 1024 * 1024);
      assert.equal(mockSupabase.objects.size, supabaseCountBefore, 'Tighter re-compress must NOT write to Supabase');

      // Now unlock u6 by cancelling u1's reservation -> u6 becomes AVAILABLE
      const cancelU1 = await apiJson<{ ok: boolean }>(baseUrl, '/api/reservations/cancel', {
        method: 'POST',
        token: 'tok_u1',
        body: { reservationId: resvIds[0] },
      });
      assert.equal(cancelU1.status, 200);

      // Stage 2: u6 uploads the compressed MP4 (> 6 MiB padded to also exercise TUS 6 MiB chunking on compressed file)
      const stage2UploadFile = path.join(appTmp, 'stage2_selected_compressed.mp4');
      createSizedValidMp4OnDisk(savedLocalPath, stage2UploadFile, 8 * 1024 * 1024);

      const u6Upload = await uploadVideoViaResumableEndpoints({
        baseUrl,
        token: 'tok_u6',
        reservationId: resvIds[5],
        cycleId: slots[5].cycleId,
        filePath: stage2UploadFile,
        fileName: 'telltv_raw_portrait_large_compressed.mp4',
      });
      assert.equal(u6Upload.completeStatus, 200, `Stage 2 upload failed: ${JSON.stringify(u6Upload.data)}`);
      assert.equal(u6Upload.data.storageProvider, 'supabase');
      assert.ok(mockSupabase.objects.has(`tell-tv-videos/${String(u6Upload.data.supabasePath)}`));

      const u6Submit = await apiJson<{
        video: { videoId: string; playbackUrl?: string; p2pOnly?: boolean; p2pManifest?: unknown };
      }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u6',
          body: {
            videoId: `vid_stage2_${Date.now()}`,
            reservationId: resvIds[5],
            title: 'Stage 2 Compressed Broadcast',
            mediaUrl: u6Upload.data.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: u6Upload.data.supabasePath,
            mimeType: 'video/mp4',
            fileSizeBytes: u6Upload.data.fileSizeBytes,
            durationSeconds: Number(u6Upload.data.durationSeconds || 3),
            aspectWidth: prepReady.width || 720,
            aspectHeight: prepReady.height || 1280,
            orientation: 'vertical',
            fileHash: `${u6Upload.data.fileHash}_s2`,
            p2pManifest: u6Upload.data.p2pManifest,
          },
        },
      );
      assert.equal(u6Submit.status, 200);
      assert.equal(u6Submit.data.video.playbackUrl, undefined);
      assert.equal(u6Submit.data.video.p2pOnly, true);
      assert.ok(u6Submit.data.video.p2pManifest);

      // Viewer HTTP streaming disabled (410), admin moderationPreviewUrl supports Range 206
      const viewerBlocked = await fetch(`${baseUrl}/api/media/video/${encodeURIComponent(u6Submit.data.video.videoId)}`);
      assert.equal(viewerBlocked.status, 410);
      const u6ModOv = await apiJson<{
        videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
      }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
      const u6ModUrl = u6ModOv.data.videos.find((v) => v.videoId === u6Submit.data.video.videoId)?.moderationPreviewUrl;
      assert.ok(u6ModUrl);
      const playRes = await fetch(`${baseUrl}${u6ModUrl}`, {
        headers: { Range: 'bytes=0-2047' },
      });
      assert.ok(playRes.status === 206 || playRes.status === 200);
      await playRes.arrayBuffer();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      instance.stopTimers();
      instance.db.db.close();
      fs.rmSync(appTmp, { recursive: true, force: true });
    }
  });
});

