import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import {
  DEFAULT_SUPABASE_BUCKET,
  getSupabaseEnvConfigStatus,
  normalizeSupabaseObjectPath,
  sanitizeSupabaseBucket,
  sanitizeSupabaseUrl,
  SupabaseStorageAdapter,
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
} from '../server-storage.ts';
import type { ReservationRecord, ServerVideoRecord } from '../server-db.ts';
import {
  buildCycleSchedule,
  buildSlotDefinition,
  computeBroadcastClock,
  FREE_SEGMENT_DURATION_SECONDS,
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
} from '../src/shared/schedule.ts';

class MockFirebaseStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();

  public putObject(storagePath: string, data: Buffer, metadata: Partial<StorageObjectMetadata> = {}): void {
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
    this.objects.delete(storagePath.replace(/^\/+/, ''));
  }

  public async objectExists(storagePath: string): Promise<boolean> {
    return this.objects.has(storagePath.replace(/^\/+/, ''));
  }

  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    return this.objects.get(storagePath.replace(/^\/+/, ''))?.metadata ?? null;
  }

  public async listObjects(prefix: string) {
    const clean = prefix.replace(/^\/+/, '');
    const out: Array<{ path: string; updatedAtMs: number; sizeBytes: number }> = [];
    for (const [objPath, entry] of this.objects.entries()) {
      if (objPath.startsWith(clean)) {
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

class MockIdentityAdapter implements AccountIdentityAdapter {
  public authUsers = new Map<string, { uid: string; email: string }>();
  public firestoreUsers = new Map<string, { username: string }>();
  public firestoreUsernames = new Map<string, string>();
  public firestoreNotifications = new Set<string>();
  public firestoreReservations = new Map<string, ReservationRecord>();
  public firestoreSlots = new Map<string, { reservationId: string; ownerId: string; status: string }>();
  public firestoreVideos = new Map<string, ServerVideoRecord & { supabaseBucket?: string }>();
  public markBroadcastedCalls: Array<{
    videoId: string;
    reservationId?: string;
    cycleId?: string;
    segmentNumber?: number;
    mode: 'broadcasted_admin' | 'delete';
  }> = [];

  public seedUser(uid: string, email: string, username: string): void {
    this.authUsers.set(uid, { uid, email });
    this.firestoreUsers.set(uid, { username });
    this.firestoreUsernames.set(username, uid);
    this.firestoreNotifications.add(uid);
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    this.authUsers.delete(uid);
  }
  public async authUserExists(uid: string): Promise<boolean> {
    return this.authUsers.has(uid);
  }
  public async deleteFirestoreUserTree(uid: string, knownUsername?: string): Promise<void> {
    const uname = knownUsername || this.firestoreUsers.get(uid)?.username;
    if (uname && this.firestoreUsernames.get(uname) === uid) {
      this.firestoreUsernames.delete(uname);
    }
    this.firestoreUsers.delete(uid);
    for (const [vidId, vid] of this.firestoreVideos.entries()) {
      if (vid.ownerId === uid) this.firestoreVideos.delete(vidId);
    }
  }
  public async firestoreUserExists(uid: string): Promise<boolean> {
    return this.firestoreUsers.has(uid);
  }
  public async deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void> {
    const clean = username.trim().toLowerCase();
    const owner = this.firestoreUsernames.get(clean);
    if (!owner) return;
    if (expectedOwnerUid && owner !== expectedOwnerUid) return;
    this.firestoreUsernames.delete(clean);
  }
  public async firestoreUsernameExists(username: string, expectedOwnerUid?: string): Promise<boolean> {
    const clean = username.trim().toLowerCase();
    const owner = this.firestoreUsernames.get(clean);
    if (!owner) return false;
    if (expectedOwnerUid && owner !== expectedOwnerUid) return false;
    return true;
  }
  public async deleteFirestoreNotifications(uid: string): Promise<void> {
    this.firestoreNotifications.delete(uid);
  }
  public async firestoreNotificationsExist(uid: string): Promise<boolean> {
    return this.firestoreNotifications.has(uid);
  }
  public async syncFirestoreReservation(reservation: ReservationRecord): Promise<void> {
    this.firestoreReservations.set(reservation.reservationId, reservation);
    if (reservation.cycleId && reservation.segmentNumber >= 1) {
      const slotKey = `${reservation.cycleId}_seg_${reservation.segmentNumber}`;
      const active =
        reservation.status !== 'cancelled' &&
        reservation.status !== 'rejected' &&
        reservation.status !== 'expired';
      if (active) {
        this.firestoreSlots.set(slotKey, {
          reservationId: reservation.reservationId,
          ownerId: reservation.ownerId,
          status: reservation.status,
        });
      } else {
        this.firestoreSlots.delete(slotKey);
      }
    }
  }
  public async syncFirestoreVideoMetadata(video: ServerVideoRecord, supabaseBucket?: string): Promise<void> {
    this.firestoreVideos.set(video.videoId, {
      ...video,
      supabaseBucket,
    });
  }
  public async markFirestoreVideoBroadcastedOrDeleted(params: {
    videoId: string;
    reservationId?: string;
    cycleId?: string;
    segmentNumber?: number;
    mode: 'broadcasted_admin' | 'delete';
  }): Promise<void> {
    this.markBroadcastedCalls.push(params);
    if (params.mode === 'broadcasted_admin') {
      const existing = this.firestoreVideos.get(params.videoId);
      if (existing) {
        this.firestoreVideos.set(params.videoId, {
          ...existing,
          status: 'broadcasted',
          mediaUrl: '',
          supabasePath: '',
        });
      }
    } else {
      this.firestoreVideos.delete(params.videoId);
    }
    if (params.cycleId && params.segmentNumber && params.segmentNumber >= 1) {
      this.firestoreSlots.delete(`${params.cycleId}_seg_${params.segmentNumber}`);
    }
  }
}

interface MockSupabaseBucket {
  server: http.Server;
  baseUrl: string;
  objects: Map<string, { data: Buffer; contentType: string; updatedAt: string }>;
}

async function startMockSupabaseServer(
  expectedSecret: string,
  bucketName: string,
): Promise<MockSupabaseBucket> {
  const objects = new Map<string, { data: Buffer; contentType: string; updatedAt: string }>();

  const server = http.createServer(async (req, res) => {
    const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = reqUrl.pathname;
    const encBucket = encodeURIComponent(bucketName);
    const decodeObjPath = (tail: string) =>
      tail
        .split('/')
        .map((s) => decodeURIComponent(s))
        .join('/')
        .replace(/^\/+/, '');

    // Signed playback download (no Bearer/apikey header; authenticated via ?token=sb_play_...)
    if (req.method === 'GET' && pathname.startsWith(`/storage/v1/object/sign/${encBucket}/`)) {
      const tokenParam = reqUrl.searchParams.get('token') || '';
      if (!tokenParam.startsWith('sb_play_')) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: 'Invalid signed playback token' }));
        return;
      }
      const objPath = decodeObjPath(pathname.slice(`/storage/v1/object/sign/${encBucket}/`.length));
      const found = objects.get(objPath);
      if (!found) {
        res.statusCode = 404;
        res.end(JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }));
        return;
      }
      const total = found.data.length;
      const rangeHeader = req.headers.range;
      res.setHeader('Accept-Ranges', 'bytes');
      res.setHeader('Content-Type', found.contentType);
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [startRaw, endRaw] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number(startRaw) || 0);
        const end = endRaw ? Math.min(total - 1, Number(endRaw)) : total - 1;
        const slice = found.data.subarray(start, end + 1);
        res.statusCode = 206;
        res.setHeader('Content-Range', `bytes ${start}-${end}/${total}`);
        res.setHeader('Content-Length', String(slice.length));
        res.end(slice);
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Length', String(total));
      res.end(found.data);
      return;
    }

    const auth = req.headers.authorization || '';
    const apikey = String(req.headers.apikey || '');
    if (auth !== `Bearer ${expectedSecret}` || apikey !== expectedSecret) {
      res.statusCode = 401;
      res.end(JSON.stringify({ error: 'Unauthorized Supabase service_role check' }));
      return;
    }

    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(Buffer.from(c));
    const bodyBuf = Buffer.concat(chunks);

    // Existing tables check (HEAD /rest/v1/tv_turns, /rest/v1/tv_reservations)
    if (req.method === 'HEAD' && (pathname === '/rest/v1/tv_turns' || pathname === '/rest/v1/tv_reservations')) {
      const count = pathname.endsWith('tv_turns') ? 1437 : 2;
      res.statusCode = 200;
      res.setHeader('Content-Range', `0-0/${count}`);
      res.end();
      return;
    }

    // List buckets: GET /storage/v1/bucket
    if (req.method === 'GET' && pathname === '/storage/v1/bucket') {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify([
          {
            id: bucketName,
            name: bucketName,
            public: false,
            created_at: new Date().toISOString(),
            updated_at: new Date().toISOString(),
          },
        ]),
      );
      return;
    }

    // Bucket inspection: GET /storage/v1/bucket/<bucket>
    if (req.method === 'GET' && pathname.startsWith('/storage/v1/bucket/')) {
      const requestedBucket = decodeURIComponent(pathname.slice('/storage/v1/bucket/'.length));
      if (requestedBucket !== bucketName) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            statusCode: '404',
            error: 'Bucket not found',
            message: 'Bucket not found',
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: bucketName,
          name: bucketName,
          public: false,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        }),
      );
      return;
    }

    // Signed upload URL: POST /storage/v1/object/upload/sign/<bucket>/<path>
    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/upload/sign/${encBucket}/`)) {
      const objPath = decodeObjPath(pathname.slice(`/storage/v1/object/upload/sign/${encBucket}/`.length));
      const signedToken = `sb_signed_${crypto.randomBytes(8).toString('hex')}`;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          url: `/object/upload/sign/${encBucket}/${objPath}?token=${signedToken}`,
        }),
      );
      return;
    }

    // Signed download/playback URL: POST /storage/v1/object/sign/<bucket>/<path>
    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/sign/${encBucket}/`)) {
      const objPath = decodeObjPath(pathname.slice(`/storage/v1/object/sign/${encBucket}/`.length));
      const signedToken = `sb_play_${crypto.randomBytes(8).toString('hex')}`;
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          signedURL: `/object/sign/${encBucket}/${objPath}?token=${signedToken}`,
        }),
      );
      return;
    }

    // Simulate real Supabase Kong/PostgREST PGRST125 if request accidentally hits /rest/v1/storage/...
    if (pathname.startsWith('/rest/v1/storage/')) {
      res.statusCode = 400;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          code: 'PGRST125',
          details: null,
          hint: null,
          message: 'Invalid path specified in request URL',
        }),
      );
      return;
    }

    // Upload object: POST /storage/v1/object/<bucket>/<path>
    if (req.method === 'POST' && pathname.startsWith(`/storage/v1/object/${encBucket}/`)) {
      const objPath = decodeObjPath(pathname.slice(`/storage/v1/object/${encBucket}/`.length));
      if (!objPath || objPath.startsWith(`${bucketName}/`) || objPath.includes('//')) {
        res.statusCode = 400;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: 'Invalid key', message: 'Invalid path specified in request URL' }));
        return;
      }

      let storedBytes = bodyBuf;
      let storedContentType = String(req.headers['content-type'] || 'video/mp4');
      if (storedContentType.toLowerCase().startsWith('multipart/form-data')) {
        const parsedReq = new Request(`http://127.0.0.1${pathname}`, {
          method: 'POST',
          headers: req.headers as Record<string, string>,
          body: bodyBuf,
        });
        const fd = await parsedReq.formData();
        const uploadedEntry = fd.get('') || fd.get('file');
        if (!uploadedEntry || typeof uploadedEntry === 'string') {
          res.statusCode = 400;
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ message: 'Missing Blob/File body in multipart upload' }));
          return;
        }
        storedBytes = Buffer.from(await uploadedEntry.arrayBuffer());
        storedContentType = uploadedEntry.type || 'video/mp4';
      }

      objects.set(objPath, {
        data: storedBytes,
        contentType: storedContentType,
        updatedAt: new Date().toISOString(),
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ Id: objPath, Key: `${bucketName}/${objPath}` }));
      return;
    }

    // List objects: POST /storage/v1/object/list/<bucket>
    if (req.method === 'POST' && pathname === `/storage/v1/object/list/${encBucket}`) {
      const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefix?: string };
      const prefix = String(parsed.prefix || '').replace(/^\/+/, '');
      const items: Array<{ id: string; name: string; updated_at: string; metadata: { size: number } }> = [];
      for (const [objPath, entry] of objects.entries()) {
        if (!prefix || objPath.startsWith(prefix)) {
          const relName = prefix ? objPath.slice(prefix.length) : objPath;
          items.push({
            id: objPath,
            name: relName,
            updated_at: entry.updatedAt,
            metadata: { size: entry.data.length },
          });
        }
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify(items));
      return;
    }

    // Metadata / Exists: GET /storage/v1/object/info/<bucket>/<path> (SDK .info()) & /info/authenticated/<bucket>/<path>
    if (
      req.method === 'GET' &&
      (pathname.startsWith(`/storage/v1/object/info/${encBucket}/`) ||
        pathname.startsWith(`/storage/v1/object/info/authenticated/${encBucket}/`))
    ) {
      const prefix = pathname.startsWith(`/storage/v1/object/info/authenticated/${encBucket}/`)
        ? `/storage/v1/object/info/authenticated/${encBucket}/`
        : `/storage/v1/object/info/${encBucket}/`;
      const objPath = decodeObjPath(pathname.slice(prefix.length));
      const found = objects.get(objPath);
      if (!found) {
        res.statusCode = 404;
        res.setHeader('Content-Type', 'application/json');
        res.end(
          JSON.stringify({
            statusCode: '404',
            error: 'not_found',
            message: 'Object not found',
          }),
        );
        return;
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          id: objPath,
          name: objPath,
          size: found.data.length,
          content_type: found.contentType,
          last_modified: found.updatedAt,
          metadata: { size: found.data.length, mimetype: found.contentType },
        }),
      );
      return;
    }

    // Batch delete: DELETE /storage/v1/object/<bucket>
    if (req.method === 'DELETE' && pathname === `/storage/v1/object/${encBucket}`) {
      const parsed = JSON.parse(bodyBuf.toString('utf8') || '{}') as { prefixes?: string[] };
      for (const p of parsed.prefixes || []) {
        objects.delete(String(p).replace(/^\/+/, ''));
      }
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ ok: true }));
      return;
    }

    // Missing-bucket POST upload realistic Supabase response
    if (req.method === 'POST' && pathname.startsWith('/storage/v1/object/') && !pathname.startsWith(`/storage/v1/object/${encBucket}/`)) {
      res.statusCode = 404;
      res.setHeader('Content-Type', 'application/json');
      res.end(
        JSON.stringify({
          statusCode: '404',
          error: 'Bucket not found',
          message: 'Bucket not found',
        }),
      );
      return;
    }

    res.statusCode = 404;
    res.end(JSON.stringify({ error: `Unhandled mock Supabase route ${req.method} ${pathname}` }));
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Supabase mock listen error');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}`, objects };
}

async function startHttpApp(app: import('express').Express): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Port bind failed');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  urlPath: string,
  options: { method?: string; token?: string; body?: unknown; traceId?: string } = {},
): Promise<{ status: number; data: T; traceHeader?: string }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.traceId) headers['X-TellTV-Upload-Trace'] = options.traceId;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await resp.text();
  return {
    status: resp.status,
    data: JSON.parse(text) as T,
    traceHeader: resp.headers.get('x-telltv-upload-trace') || undefined,
  };
}

async function uploadChunkedVideo(
  baseUrl: string,
  token: string,
  params: {
    reservationId: string;
    cycleId: string;
    filePath: string;
    fileName: string;
    durationSeconds: number;
    traceId?: string;
  },
) {
  const buf = fs.readFileSync(params.filePath);
  const initRes = await apiJson<{ uploadId: string; offset: number }>(baseUrl, '/api/media/upload/init', {
    method: 'POST',
    token,
    traceId: params.traceId,
    body: {
      reservationId: params.reservationId,
      cycleId: params.cycleId,
      segmentType: 'free',
      fileName: params.fileName,
      mimeType: 'video/mp4',
      totalBytes: buf.length,
      fileFingerprint: `fp_${crypto.randomBytes(6).toString('hex')}`,
      durationSeconds: params.durationSeconds,
    },
  });
  assert.equal(initRes.status, 200);

  const putRes = await fetch(
    `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=0`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/octet-stream',
        ...(params.traceId ? { 'X-TellTV-Upload-Trace': params.traceId } : {}),
      },
      body: buf,
    },
  );
  assert.equal(putRes.status, 200);

  const compRes = await apiJson<{
    ok: boolean;
    mediaUrl: string;
    previewUrl: string;
    storageProvider: 'supabase' | 'local';
    supabasePath?: string;
    storagePath?: string;
    fileHash: string;
    mimeType: string;
    fileSizeBytes: number;
    durationSeconds: number;
    aspectWidth?: number;
    aspectHeight?: number;
  }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}`, {
    method: 'POST',
    token,
    traceId: params.traceId,
    body: {},
  });
  assert.equal(compRes.status, 200);
  if (params.traceId) assert.equal(compRes.traceHeader, params.traceId);
  return compRes.data;
}

describe('TELL TV — Prompt Maestro: 1,437 Turnos GT (60s), Supabase Privado, Calendario Admin y Privacidad', () => {
  let tmpDir = '';
  let validMp4Path = '';
  let validMp4Path2 = '';
  const sbSecret = 'sb-service-role-test-key-01';
  const sbBucket = DEFAULT_SUPABASE_BUCKET;
  assert.equal(sbBucket, 'tell-tv-videos');

  const tokenUsers: Record<string, VerifiedFirebaseUser> = {
    tok_admin: {
      uid: 'uid_admin_delaguila',
      email: 'delaguila2997@gmail.com',
      emailVerified: true,
    },
    tok_user_a: {
      uid: 'uid_user_a',
      email: 'usera@example.com',
      emailVerified: true,
    },
    tok_user_b: {
      uid: 'uid_user_b',
      email: 'userb@example.com',
      emailVerified: true,
    },
  };
  const verifyTokenOverride = async (tok: string) => {
    const u = tokenUsers[tok];
    if (!u) throw new Error('Token inválido');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-pm-'));
    validMp4Path = path.join(tmpDir, 'clip_1.mp4');
    validMp4Path2 = path.join(tmpDir, 'clip_2.mp4');
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=blue:s=360x640:d=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', validMp4Path],
      { stdio: 'ignore' },
    );
    execFileSync(
      'ffmpeg',
      ['-y', '-f', 'lavfi', '-i', 'color=c=green:s=640x360:d=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', validMp4Path2],
      { stdio: 'ignore' },
    );
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Verifica matemática exacta de 1,437 turnos de 1 min (12:03 PM → 12:00 PM GT) y ventana de transición 12:00–12:03', () => {
    assert.equal(TOTAL_DAILY_SEGMENTS, 1437);
    assert.equal(TOTAL_DAILY_BLOCKS, 1437);
    assert.equal(FREE_SEGMENT_DURATION_SECONDS, 60);

    const slots = buildCycleSchedule('2026-12-30');
    assert.equal(slots.length, 1437);
    assert.equal(slots[0].segmentNumber, 1);
    assert.equal(slots[0].startTimeGtLabel, '12:03:00');
    assert.equal(slots[0].endTimeGtLabel, '12:04:00');
    assert.equal(slots[0].slotDateGt, '2026-12-30');
    assert.equal(slots[1436].segmentNumber, 1437);
    assert.equal(slots[1436].startTimeGtLabel, '11:59:00');
    assert.equal(slots[1436].endTimeGtLabel, '12:00:00');
    assert.equal(slots[1436].slotDateGt, '2026-12-31');
    assert.equal(slots.every((s) => s.segmentType === 'free' && s.durationSeconds === 60), true);

    // 12:01:30 GT on 2026-12-30 (UTC = GT + 6h => 18:01:30 UTC)
    const transitionClock = computeBroadcastClock(Date.UTC(2026, 11, 30, 18, 1, 30));
    assert.equal(transitionClock.phase, 'transition');
    assert.equal(transitionClock.transitionRemainingSeconds, 90);

    // 12:03:00 GT on 2026-12-30 (18:03:00 UTC) => slot #1 live
    const firstSlotClock = computeBroadcastClock(Date.UTC(2026, 11, 30, 18, 3, 0));
    assert.equal(firstSlotClock.phase, 'live');
    assert.equal(firstSlotClock.cycleId, '2026-12-30');
    assert.equal(firstSlotClock.currentSegmentNumber, 1);

    // 11:59:59 GT on 2026-12-31 (17:59:59 UTC) => slot #1437 live of cycle 2026-12-30
    const lastSlotClock = computeBroadcastClock(Date.UTC(2026, 11, 31, 17, 59, 59));
    assert.equal(lastSlotClock.phase, 'live');
    assert.equal(lastSlotClock.cycleId, '2026-12-30');
    assert.equal(lastSlotClock.currentSegmentNumber, 1437);
  });

  it('Supabase privado + proxy firmado inline + privacidad normal + Calendario Privado admin + VIDEOS PROGRAMADOS + eliminación sincronizada', async () => {
    const testRoot = path.join(tmpDir, 'full_maestro_flow');
    const mockSb = await startMockSupabaseServer(sbSecret, sbBucket);
    const supabaseAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, sbBucket);
    const fbStorage = new MockFirebaseStorageAdapter();
    const identityAdapter = new MockIdentityAdapter();

    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: fbStorage,
      supabaseAdapter,
      identityAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      identityAdapter.seedUser('uid_admin_delaguila', 'delaguila2997@gmail.com', 'telltv_admin');
      identityAdapter.seedUser('uid_user_a', 'usera@example.com', 'usuario_alfa');
      identityAdapter.seedUser('uid_user_b', 'userb@example.com', 'usuario_beta');

      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_admin',
        body: { username: 'telltv_admin', fullName: 'Admin Oficial' },
      });
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user_a',
        body: { username: 'usuario_alfa', fullName: 'Usuario Alfa' },
      });
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user_b',
        body: { username: 'usuario_beta', fullName: 'Usuario Beta' },
      });

      // 1. Tokens & moderation disabled telemetry on /api/reservations/my
      const myInit = await apiJson<{
        tokensSystemEnabled: boolean;
        videoModerationEnabled: boolean;
        reservations: unknown[];
      }>(baseUrl, '/api/reservations/my', { token: 'tok_user_a' });
      assert.equal(myInit.status, 200);
      assert.equal(myInit.data.tokensSystemEnabled, false);
      assert.equal(myInit.data.videoModerationEnabled, false);

      // 2. Normal user checks /api/schedule/today, reserves 1 today slot, uploads to Supabase private bucket
      const todayRes = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number; startEpochMs: number; isLiveNow?: boolean }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(todayRes.status, 200);
      const futureTodaySlots = todayRes.data.availableSlots.filter(
        (s) => !s.isLiveNow && s.startEpochMs > Date.now() + 30_000,
      );
      assert.ok(futureTodaySlots.length >= 2);
      const todayCycle = todayRes.data.cycleId;
      const segA = futureTodaySlots[0].segmentNumber;
      const segA2 = futureTodaySlots[1].segmentNumber;

      // Future cycle reservation blocked for normal user (403)
      const futureCycle = '2026-12-30';
      const normalFutureAttempt = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user_a',
        body: { cycleId: futureCycle, segmentNumber: 10 },
      });
      assert.equal(normalFutureAttempt.status, 403);

      // User A reserves segA
      const resvA = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user_a',
          body: { cycleId: todayCycle, segmentNumber: segA },
        },
      );
      assert.equal(resvA.status, 200);
      const resvAId = resvA.data.reservation.reservationId;

      // Second slot in same day blocked with 409 for normal user
      const secondTodayAttempt = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user_a',
        body: { cycleId: todayCycle, segmentNumber: segA2 },
      });
      assert.equal(secondTodayAttempt.status, 409);

      // Available slot segA must disappear immediately from public /api/schedule/today (no occupied slots exposed!)
      const todayAfter = await apiJson<{
        availableSlots: Array<{ segmentNumber: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(todayAfter.data.availableSlots.some((s) => s.segmentNumber === segA), false);

      // Upload clip_1.mp4 -> stored privately in Mock Supabase Storage, deleted from local uploads dir
      const uploadedA = await uploadChunkedVideo(baseUrl, 'tok_user_a', {
        reservationId: resvAId,
        cycleId: todayCycle,
        filePath: validMp4Path,
        fileName: 'alfa_clip.mp4',
        durationSeconds: 2,
      });
      assert.equal(uploadedA.storageProvider, 'supabase');
      assert.ok(uploadedA.supabasePath?.startsWith(`users/uid_user_a/${todayCycle}/`));
      assert.equal(mockSb.objects.has(uploadedA.supabasePath!), true);
      assert.equal(fs.readdirSync(instance.uploadsDir).filter((f) => f.endsWith('.mp4')).length, 0);

      // Submit straight to scheduled (moderation disabled) + verify Firestore metadata sync
      const subA = await apiJson<{
        video: { videoId: string; status: string; playbackUrl?: string; storageProvider: string };
      }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_a',
        body: {
          videoId: 'vid_sb_a1',
          reservationId: resvAId,
          title: 'Clip Privado Supabase',
          mediaUrl: uploadedA.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: uploadedA.supabasePath,
          mimeType: uploadedA.mimeType,
          fileSizeBytes: uploadedA.fileSizeBytes,
          durationSeconds: uploadedA.durationSeconds,
          fileHash: uploadedA.fileHash,
          p2pManifest: (uploadedA as { p2pManifest?: unknown }).p2pManifest,
        },
      });
      assert.equal(subA.status, 200);
      assert.equal(subA.data.video.status, 'scheduled');
      assert.equal(subA.data.video.storageProvider, 'supabase');
      assert.equal(subA.data.video.playbackUrl, undefined);
      assert.equal((subA.data.video as { p2pOnly?: boolean }).p2pOnly, true);
      assert.ok((subA.data.video as { p2pManifest?: { chunkCount?: number } }).p2pManifest?.chunkCount);

      assert.equal(identityAdapter.firestoreReservations.get(resvAId)?.videoId, 'vid_sb_a1');
      assert.equal(identityAdapter.firestoreVideos.get('vid_sb_a1')?.supabaseBucket, 'tell-tv-videos');
      assert.equal(identityAdapter.firestoreVideos.get('vid_sb_a1')?.supabasePath, uploadedA.supabasePath);

      // Duplicate video on the same active reservation must be rejected with 409
      const dupSub = await apiJson<{ code?: string }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_a',
        body: {
          videoId: 'vid_sb_a2_dup',
          reservationId: resvAId,
          title: 'Clip Duplicado',
          mediaUrl: uploadedA.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: uploadedA.supabasePath,
          mimeType: uploadedA.mimeType,
          fileSizeBytes: uploadedA.fileSizeBytes,
          durationSeconds: uploadedA.durationSeconds,
          fileHash: uploadedA.fileHash,
        },
      });
      assert.equal(dupSub.status, 409);
      assert.equal(dupSub.data.code, 'DUPLICATE_RESERVATION_VIDEO');

      // Privacy guards: user B does NOT see user A's reservation/video; /api/schedule/now omits upcoming; unauth media blocked 403
      const userBMy = await apiJson<{ reservations: unknown[]; videos: unknown[] }>(
        baseUrl,
        '/api/reservations/my',
        { token: 'tok_user_b' },
      );
      assert.equal(userBMy.data.reservations.length, 0);
      assert.equal(userBMy.data.videos.length, 0);

      const schedNow = await apiJson<Record<string, unknown>>(baseUrl, '/api/schedule/now');
      assert.equal(schedNow.status, 200);
      assert.equal(schedNow.data.upcomingSegments, undefined);
      assert.equal(schedNow.data.scheduledVideos, undefined);

      const unauthVideoPlay = await fetch(`${baseUrl}/api/media/video/vid_sb_a1`);
      assert.equal(unauthVideoPlay.status, 410);

      // Admin moderationPreviewUrl streams inline with HTTP 206 Range via Supabase proxy
      const adminOverview = await apiJson<{
        videos: Array<{ videoId: string; moderationPreviewUrl?: string }>;
      }>(baseUrl, '/api/creator/overview', { token: 'tok_admin' });
      const adminModVid = adminOverview.data.videos.find((v) => v.videoId === 'vid_sb_a1');
      assert.ok(adminModVid?.moderationPreviewUrl);
      const signedPlay = await fetch(`${baseUrl}${adminModVid!.moderationPreviewUrl}`, {
        headers: { Range: 'bytes=0-255' },
      });
      assert.equal(signedPlay.status, 206);
      assert.equal(signedPlay.headers.get('accept-ranges'), 'bytes');
      assert.match(signedPlay.headers.get('content-disposition') || '', /^inline/);
      const rangedBytes = Buffer.from(await signedPlay.arrayBuffer());
      assert.equal(rangedBytes.length, 256);

      // 3. Exclusive Admin Calendario Privado & Multi-slot Future Reservations
      const userCalDenied = await apiJson(baseUrl, `/api/creator/calendar?month=2026-12&date=${futureCycle}`, {
        token: 'tok_user_a',
      });
      assert.equal(userCalDenied.status, 403);

      const adminCal = await apiJson<{
        ok: boolean;
        selectedDate: string;
        days: Array<{ cycleId: string }>;
        slots: Array<{ segmentNumber: number; reservation: unknown }>;
      }>(baseUrl, `/api/creator/calendar?month=2026-12&date=${futureCycle}`, {
        token: 'tok_admin',
      });
      assert.equal(adminCal.status, 200);
      assert.equal(adminCal.data.days.length, 31);
      assert.equal(adminCal.data.slots.length, 1437);

      const admResv1 = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/creator/reservations',
        { method: 'POST', token: 'tok_admin', body: { cycleId: futureCycle, segmentNumber: 10 } },
      );
      const admResv2 = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/creator/reservations',
        { method: 'POST', token: 'tok_admin', body: { cycleId: futureCycle, segmentNumber: 11 } },
      );
      assert.equal(admResv1.status, 200);
      assert.equal(admResv2.status, 200);

      // Reschedule #10 -> #12
      const resched = await apiJson<{ ok: boolean; reservation: { segmentNumber: number } }>(
        baseUrl,
        `/api/creator/reservations/${encodeURIComponent(admResv1.data.reservation.reservationId)}`,
        { method: 'PATCH', token: 'tok_admin', body: { cycleId: futureCycle, segmentNumber: 12 } },
      );
      assert.equal(resched.status, 200);
      assert.equal(resched.data.reservation.segmentNumber, 12);

      // 4. VIDEOS PROGRAMADOS: Save bank video (no slot yet) -> verify protected during sweep -> assign slot -> replace file -> post-broadcast retention -> delete
      const admUpload1 = await uploadChunkedVideo(baseUrl, 'tok_admin', {
        reservationId: 'admin_bank',
        cycleId: 'bank',
        filePath: validMp4Path,
        fileName: 'admin_spot_1.mp4',
        durationSeconds: 2,
      });
      assert.ok(admUpload1.supabasePath?.startsWith('admin/'));
      assert.equal(mockSb.objects.has(admUpload1.supabasePath!), true);

      const savedCreate = await apiJson<{ video: { videoId: string; status: string } }>(
        baseUrl,
        '/api/creator/scheduled-videos',
        {
          method: 'POST',
          token: 'tok_admin',
          body: {
            title: 'Spot Guardado Admin',
            mediaUrl: admUpload1.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: admUpload1.supabasePath,
            mimeType: admUpload1.mimeType,
            fileSizeBytes: admUpload1.fileSizeBytes,
            durationSeconds: admUpload1.durationSeconds,
            fileHash: admUpload1.fileHash,
          },
        },
      );
      assert.equal(savedCreate.status, 200);
      assert.equal(savedCreate.data.video.status, 'saved');
      const admVidId = savedCreate.data.video.videoId;

      // Cleanup sweep MUST NOT delete 'saved' video or its Supabase object!
      await instance.runCleanupSweep({ nowMs: Date.now() + 7 * 86_400_000 });
      assert.equal(mockSb.objects.has(admUpload1.supabasePath!), true);
      assert.equal(instance.db.getVideoById(admVidId)?.status, 'saved');

      // Assign saved video to futureCycle slot #20
      const assignRes = await apiJson<{ video: { status: string; segmentNumber: number; endEpochMs: number } }>(
        baseUrl,
        `/api/creator/scheduled-videos/${encodeURIComponent(admVidId)}`,
        {
          method: 'PATCH',
          token: 'tok_admin',
          body: { cycleId: futureCycle, segmentNumber: 20 },
        },
      );
      assert.equal(assignRes.status, 200);
      assert.equal(assignRes.data.video.status, 'scheduled');
      assert.equal(assignRes.data.video.segmentNumber, 20);
      const admSlotEndMs = assignRes.data.video.endEpochMs;

      // Replace video file -> old Supabase file MUST be purged, new Supabase file kept!
      const admUpload2 = await uploadChunkedVideo(baseUrl, 'tok_admin', {
        reservationId: 'admin_bank',
        cycleId: futureCycle,
        filePath: validMp4Path2,
        fileName: 'admin_spot_2.mp4',
        durationSeconds: 3,
      });
      const replaceRes = await apiJson<{ video: { supabasePath?: string } }>(
        baseUrl,
        `/api/creator/scheduled-videos/${encodeURIComponent(admVidId)}`,
        {
          method: 'PATCH',
          token: 'tok_admin',
          body: {
            title: 'Spot Reemplazado Admin',
            mediaUrl: admUpload2.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: admUpload2.supabasePath,
            mimeType: admUpload2.mimeType,
            fileSizeBytes: admUpload2.fileSizeBytes,
            durationSeconds: admUpload2.durationSeconds,
            fileHash: admUpload2.fileHash,
          },
        },
      );
      assert.equal(replaceRes.status, 200);
      assert.equal(mockSb.objects.has(admUpload1.supabasePath!), false, 'Archivo anterior debe purgarse de Supabase');
      assert.equal(mockSb.objects.has(admUpload2.supabasePath!), true, 'Nuevo archivo debe permanecer en Supabase');

      // Sweep AFTER broadcast ends -> Supabase file deleted, admin metadata preserved with status 'broadcasted'
      await instance.runCleanupSweep({ nowMs: admSlotEndMs + 15_000 });
      assert.equal(mockSb.objects.has(admUpload2.supabasePath!), false);
      const afterBroadcastVid = instance.db.getVideoById(admVidId);
      assert.equal(afterBroadcastVid?.status, 'broadcasted');

      // Admin schedules & deletes another video via DELETE -> frees slot & deletes Supabase object
      const admUpload3 = await uploadChunkedVideo(baseUrl, 'tok_admin', {
        reservationId: 'admin_bank',
        cycleId: futureCycle,
        filePath: validMp4Path,
        fileName: 'admin_spot_3.mp4',
        durationSeconds: 2,
      });
      const create3 = await apiJson<{ video: { videoId: string; reservationId: string } }>(
        baseUrl,
        '/api/creator/scheduled-videos',
        {
          method: 'POST',
          token: 'tok_admin',
          body: {
            title: 'Spot Temporal Borrable',
            mediaUrl: admUpload3.mediaUrl,
            storageProvider: 'supabase',
            supabasePath: admUpload3.supabasePath,
            mimeType: admUpload3.mimeType,
            fileSizeBytes: admUpload3.fileSizeBytes,
            durationSeconds: admUpload3.durationSeconds,
            fileHash: admUpload3.fileHash,
            cycleId: futureCycle,
            segmentNumber: 25,
          },
        },
      );
      assert.equal(create3.status, 200);
      assert.equal(mockSb.objects.has(admUpload3.supabasePath!), true);

      const del3 = await apiJson<{ ok: boolean; verifiedDeleted: boolean }>(
        baseUrl,
        `/api/creator/scheduled-videos/${encodeURIComponent(create3.data.video.videoId)}`,
        { method: 'DELETE', token: 'tok_admin' },
      );
      assert.equal(del3.status, 200);
      assert.equal(del3.data.verifiedDeleted, true);
      assert.equal(mockSb.objects.has(admUpload3.supabasePath!), false);
      assert.equal(instance.db.getReservationById(create3.data.video.reservationId)?.status, 'cancelled');

      // User A's earlier today slot ended prior to admSlotEndMs, so its Supabase object was already purged post-broadcast!
      assert.equal(mockSb.objects.has(uploadedA.supabasePath!), false);

      // 5. Synchronized Account Deletion: User B uploads active pre-air video to Supabase, then deletes account -> purged immediately!
      const segB = futureTodaySlots[2]?.segmentNumber || segA2;
      const resvB = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        { method: 'POST', token: 'tok_user_b', body: { cycleId: todayCycle, segmentNumber: segB } },
      );
      assert.equal(resvB.status, 200);
      const uploadedB = await uploadChunkedVideo(baseUrl, 'tok_user_b', {
        reservationId: resvB.data.reservation.reservationId,
        cycleId: todayCycle,
        filePath: validMp4Path,
        fileName: 'beta_clip.mp4',
        durationSeconds: 2,
      });
      await apiJson(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user_b',
        body: {
          videoId: 'vid_sb_b1',
          reservationId: resvB.data.reservation.reservationId,
          title: 'Clip Beta Privado',
          mediaUrl: uploadedB.mediaUrl,
          storageProvider: 'supabase',
          supabasePath: uploadedB.supabasePath,
          mimeType: uploadedB.mimeType,
          fileSizeBytes: uploadedB.fileSizeBytes,
          durationSeconds: uploadedB.durationSeconds,
          fileHash: uploadedB.fileHash,
        },
      });
      assert.equal(mockSb.objects.has(uploadedB.supabasePath!), true);

      const delAccountB = await apiJson<{
        ok: boolean;
        fullyDeleted: boolean;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: 'tok_user_b',
        body: { username: 'usuario_beta' },
      });
      assert.equal(delAccountB.status, 200);
      assert.equal(delAccountB.data.fullyDeleted, true);
      assert.deepEqual(delAccountB.data.pendingSystems, []);
      assert.equal(mockSb.objects.has(uploadedB.supabasePath!), false);
      assert.equal(await identityAdapter.authUserExists('uid_user_b'), false);
      assert.equal(await identityAdapter.firestoreUserExists('uid_user_b'), false);

      const freedUsername = await apiJson<{ available: boolean }>(
        baseUrl,
        '/api/auth/check-username/usuario_beta',
      );
      assert.equal(freedUsername.data.available, true);

      // 6. Verify upload trace instrumentation (X-TellTV-Upload-Trace + /api/creator/upload-traces)
      const traceId = 'up_forensic_verify_01';
      const tracedUpload = await uploadChunkedVideo(baseUrl, 'tok_admin', {
        reservationId: 'admin_bank',
        cycleId: 'bank',
        filePath: validMp4Path,
        fileName: 'traced_clip.mp4',
        durationSeconds: 2,
        traceId,
      });
      assert.equal(tracedUpload.storageProvider, 'supabase');
      const traceDenyUser = await apiJson(baseUrl, `/api/creator/upload-traces?traceId=${traceId}`, {
        token: 'tok_user_a',
      });
      assert.equal(traceDenyUser.status, 403);
      const traceAdmin = await apiJson<{
        ok: boolean;
        traces: Array<{ traceId: string; stage: string; status: string; endpoint: string }>;
      }>(baseUrl, `/api/creator/upload-traces?traceId=${traceId}`, { token: 'tok_admin' });
      assert.equal(traceAdmin.status, 200);
      assert.equal(traceAdmin.data.traces.some((t) => t.stage === 'request_start'), true);
      assert.equal(traceAdmin.data.traces.some((t) => t.stage === 'auth_result' && t.status === 'ok'), true);
      assert.equal(traceAdmin.data.traces.some((t) => t.stage === 'supabase_result' && t.status === 'ok'), true);
      assert.equal(traceAdmin.data.traces.some((t) => t.stage === 'response_end' && t.status === 'ok'), true);
      assert.equal(JSON.stringify(traceAdmin.data).includes('tok_admin'), false);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Autoriza subidas al bucket privado tell-tv-videos, protege variables/Secrets sin fugas e inspecciona tablas tv_turns y tv_reservations', async () => {
    const testRoot = path.join(tmpDir, 'supabase_env_and_signed_upload');
    const secretVal = 'sb_secret_super_sensitive_value_xyz';
    const publishableVal = 'sb_publishable_sensitive_value_abc';
    const mockSb = await startMockSupabaseServer(secretVal, DEFAULT_SUPABASE_BUCKET);
    const supabaseAdapter = new SupabaseStorageAdapter(
      mockSb.baseUrl,
      secretVal,
      DEFAULT_SUPABASE_BUCKET,
      fetch,
      publishableVal,
    );
    const fbStorage = new MockFirebaseStorageAdapter();
    const identityAdapter = new MockIdentityAdapter();

    const prevEnv = {
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
      SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_STORAGE_BUCKET: process.env.SUPABASE_STORAGE_BUCKET,
    };

    try {
      // 1. Check missing secrets status
      delete process.env.SUPABASE_URL;
      delete process.env.SUPABASE_PUBLISHABLE_KEY;
      delete process.env.SUPABASE_SECRET_KEY;
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      delete process.env.SUPABASE_STORAGE_BUCKET;

      const emptyStatus = getSupabaseEnvConfigStatus();
      assert.equal(emptyStatus.configured, false);
      assert.equal(emptyStatus.bucket, 'tell-tv-videos');
      assert.deepEqual(emptyStatus.missingSecrets, [
        'SUPABASE_URL',
        'SUPABASE_PUBLISHABLE_KEY',
        'SUPABASE_SECRET_KEY',
      ]);

      // 2. Check SUPABASE_SERVICE_ROLE_KEY transition fallback + SUPABASE_SECRET_KEY priority
      process.env.SUPABASE_URL = mockSb.baseUrl;
      process.env.SUPABASE_SERVICE_ROLE_KEY = secretVal;
      const fallbackStatus = getSupabaseEnvConfigStatus();
      assert.equal(fallbackStatus.configured, true);
      assert.equal(fallbackStatus.serviceRoleFallbackConfigured, true);
      assert.equal(fallbackStatus.missingSecrets.includes('SUPABASE_PUBLISHABLE_KEY'), true);
      assert.equal(fallbackStatus.missingSecrets.includes('SUPABASE_SECRET_KEY'), false);

      process.env.SUPABASE_PUBLISHABLE_KEY = publishableVal;
      process.env.SUPABASE_SECRET_KEY = secretVal;
      const fullStatus = getSupabaseEnvConfigStatus();
      assert.equal(fullStatus.configured, true);
      assert.deepEqual(fullStatus.missingSecrets, []);

      // 3. Boot app & verify /api/health NEVER exposes secrets
      const instance = await createTellTvApp({
        dataDir: testRoot,
        dbPath: path.join(testRoot, 'telltv.db'),
        uploadsDir: path.join(testRoot, 'uploads'),
        legacyStorePath: path.join(testRoot, 'none.json'),
        env: 'sandbox',
        storageAdapter: fbStorage,
        supabaseAdapter,
        identityAdapter,
        verifyTokenOverride,
        enableAutoSweep: false,
        mountFrontend: false,
      });
      const { server, baseUrl } = await startHttpApp(instance.app);

      try {
        const health = await apiJson<{
          ok: boolean;
          integrations: {
            supabaseConfigured: boolean;
            supabaseBucket: string;
            supabaseEnv: { configured: boolean; missingSecrets: string[] };
          };
        }>(baseUrl, '/api/health');
        assert.equal(health.status, 200);
        assert.equal(health.data.integrations.supabaseConfigured, true);
        assert.equal(health.data.integrations.supabaseBucket, 'tell-tv-videos');
        const serializedHealth = JSON.stringify(health.data);
        assert.equal(serializedHealth.includes(secretVal), false);
        assert.equal(serializedHealth.includes(publishableVal), false);

        // 4. Probe existing Supabase bucket & tables without altering schema/RLS
        const probe = await supabaseAdapter.probeExistingIntegration();
        assert.equal(probe.bucket, 'tell-tv-videos');
        assert.equal(probe.bucketAccessible, true);
        assert.equal(probe.bucketPrivate, true);
        assert.equal(probe.tables.tv_turns.accessible, true);
        assert.equal(probe.tables.tv_turns.rowCount, 1437);
        assert.equal(probe.tables.tv_reservations.accessible, true);
        assert.equal(probe.tables.tv_reservations.rowCount, 2);

        // 5. Authorize signed upload to private bucket
        await apiJson(baseUrl, '/api/auth/sync-index', {
          method: 'POST',
          token: 'tok_user_a',
          body: { username: 'usuario_alfa', fullName: 'Usuario Alfa' },
        });
        const todayRes = await apiJson<{
          cycleId: string;
          availableSlots: Array<{ segmentNumber: number; startEpochMs: number; isLiveNow?: boolean }>;
        }>(baseUrl, '/api/schedule/today');
        const slot = todayRes.data.availableSlots.find(
          (s) => !s.isLiveNow && s.startEpochMs > Date.now() + 30_000,
        )!;
        const resvA = await apiJson<{ reservation: { reservationId: string } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: 'tok_user_a',
            body: { cycleId: todayRes.data.cycleId, segmentNumber: slot.segmentNumber },
          },
        );
        assert.equal(resvA.status, 200);

        const unauthUploadAuth = await apiJson(baseUrl, '/api/media/authorize-upload', {
          method: 'POST',
          body: {
            reservationId: resvA.data.reservation.reservationId,
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: 1024,
          },
        });
        assert.equal(unauthUploadAuth.status, 401);

        const otherUserAuth = await apiJson(baseUrl, '/api/media/authorize-upload', {
          method: 'POST',
          token: 'tok_user_b',
          body: {
            reservationId: resvA.data.reservation.reservationId,
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: 1024,
          },
        });
        assert.equal(otherUserAuth.status, 404);

        const nonAdminBank = await apiJson(baseUrl, '/api/media/authorize-upload', {
          method: 'POST',
          token: 'tok_user_a',
          body: {
            reservationId: 'admin_bank',
            isAdminLibrary: true,
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: 1024,
          },
        });
        assert.equal(nonAdminBank.status, 403);

        const authorized = await apiJson<{
          ok: boolean;
          bucket: string;
          storagePath: string;
          signedUrl: string;
          token: string;
        }>(baseUrl, '/api/media/authorize-upload', {
          method: 'POST',
          token: 'tok_user_a',
          body: {
            reservationId: resvA.data.reservation.reservationId,
            fileName: 'mi_video.mp4',
            mimeType: 'video/mp4',
            totalBytes: 2048,
            durationSeconds: 15,
          },
        });
        assert.equal(authorized.status, 200);
        assert.equal(authorized.data.bucket, 'tell-tv-videos');
        assert.ok(authorized.data.storagePath.startsWith(`users/uid_user_a/${todayRes.data.cycleId}/`));
        assert.ok(authorized.data.token.startsWith('sb_signed_'));
        assert.ok(authorized.data.signedUrl.includes('/object/upload/sign/tell-tv-videos/'));
      } finally {
        instance.stopTimers();
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });

  it('Normaliza Secrets con prefijo KEY= o /rest/v1, evita duplicar bucket en rutas, sube Blob con MIME real y no confirma reservas cuando Supabase falla', async () => {
    assert.equal(sanitizeSupabaseUrl('https://demo.supabase.co/rest/v1/'), 'https://demo.supabase.co');
    assert.equal(sanitizeSupabaseUrl('SUPABASE_URL=https://demo.supabase.co/rest/v1/'), 'https://demo.supabase.co');
    assert.equal(sanitizeSupabaseUrl('https://demo.supabase.co/storage/v1/object/tell-tv-videos'), 'https://demo.supabase.co');
    assert.equal(sanitizeSupabaseBucket('"/tell-tv-videos/"'), 'tell-tv-videos');
    assert.equal(sanitizeSupabaseBucket('SUPABASE_STORAGE_BUCKET=tell-tv-videos'), 'tell-tv-videos');
    assert.equal(sanitizeSupabaseBucket('SUPABASE_STORAGE_BUCKETtell-tv-videos'), 'tell-tv-videos');
    assert.equal(
      normalizeSupabaseObjectPath('/tell-tv-videos//users/u 1/2026-12-11//clip 1.mp4', 'tell-tv-videos'),
      'users/u_1/2026-12-11/clip_1.mp4',
    );
    assert.throws(() => normalizeSupabaseObjectPath('', 'tell-tv-videos'));
    assert.throws(() => normalizeSupabaseObjectPath('users/../secret/a.mp4', 'tell-tv-videos'));

    const prevEnv = {
      SUPABASE_URL: process.env.SUPABASE_URL,
      SUPABASE_PUBLISHABLE_KEY: process.env.SUPABASE_PUBLISHABLE_KEY,
      SUPABASE_SECRET_KEY: process.env.SUPABASE_SECRET_KEY,
      SUPABASE_SERVICE_ROLE_KEY: process.env.SUPABASE_SERVICE_ROLE_KEY,
      SUPABASE_STORAGE_BUCKET: process.env.SUPABASE_STORAGE_BUCKET,
    };
    try {
      process.env.SUPABASE_URL = 'SUPABASE_URL=https://demo.supabase.co/rest/v1/';
      process.env.SUPABASE_PUBLISHABLE_KEY = 'SUPABASE_PUBLISHABLE_KEY=sb_publishable_demo';
      process.env.SUPABASE_SECRET_KEY = 'SUPABASE_SECRET_KEY=sb_secret_demo';
      delete process.env.SUPABASE_SERVICE_ROLE_KEY;
      process.env.SUPABASE_STORAGE_BUCKET = 'SUPABASE_STORAGE_BUCKETtell-tv-videos';

      const statusFromMessyEnv = getSupabaseEnvConfigStatus();
      assert.equal(statusFromMessyEnv.configured, true);
      assert.equal(statusFromMessyEnv.secretKeyInvalidPublic, false);
      assert.equal(statusFromMessyEnv.bucket, 'tell-tv-videos');

      const adapterFromMessyEnv = SupabaseStorageAdapter.fromEnv();
      assert.ok(adapterFromMessyEnv);
      assert.equal(adapterFromMessyEnv.supabaseUrl, 'https://demo.supabase.co');
      assert.equal(adapterFromMessyEnv.bucketName, 'tell-tv-videos');

      // Publishable key accidentally placed in SUPABASE_SECRET_KEY without fallback -> flags secretKeyInvalidPublic
      process.env.SUPABASE_SECRET_KEY = 'sb_publishable_wrong_key';
      const pubSecretStatus = getSupabaseEnvConfigStatus();
      assert.equal(pubSecretStatus.configured, false);
      assert.equal(pubSecretStatus.secretKeyConfigured, false);
      assert.equal(pubSecretStatus.secretKeyInvalidPublic, true);

      // With valid SUPABASE_SERVICE_ROLE_KEY fallback -> recovers automatically
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'sb_secret_valid_fallback';
      const recoveredStatus = getSupabaseEnvConfigStatus();
      assert.equal(recoveredStatus.configured, true);
      assert.equal(recoveredStatus.secretKeyInvalidPublic, false);
      assert.equal(recoveredStatus.serviceRoleFallbackConfigured, true);

      process.env.SUPABASE_STORAGE_BUCKET = 'SUPABASE_STORAGE_BUCKET=tell-tv-videos';
      assert.equal(getSupabaseEnvConfigStatus().bucket, 'tell-tv-videos');
    } finally {
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }

    const mockSb = await startMockSupabaseServer(sbSecret, DEFAULT_SUPABASE_BUCKET);
    const testRoot = path.join(tmpDir, 'supabase_url_fix_and_error_propagation');
    try {
      // Malformed URL with /rest/v1 AND bucket with quotes/slashes/prefix must work cleanly without PGRST125
      const messyUrlAdapter = new SupabaseStorageAdapter(
        `SUPABASE_URL=${mockSb.baseUrl}/rest/v1/`,
        sbSecret,
        `"/${DEFAULT_SUPABASE_BUCKET}/"`,
      );
      assert.equal(messyUrlAdapter.supabaseUrl, mockSb.baseUrl);
      assert.equal(messyUrlAdapter.bucketName, DEFAULT_SUPABASE_BUCKET);

      const up1 = await messyUrlAdapter.uploadFile(
        validMp4Path,
        `${DEFAULT_SUPABASE_BUCKET}/users/uid_test/2026-12-11/video_1.mp4`,
        'video/mp4',
      );
      const up2 = await messyUrlAdapter.uploadFile(
        validMp4Path,
        '/users/uid_test/2026-12-11/video_2.mp4',
        'application/octet-stream',
      );
      assert.equal(up1.path, 'users/uid_test/2026-12-11/video_1.mp4');
      assert.equal(up2.path, 'users/uid_test/2026-12-11/video_2.mp4');
      assert.equal(mockSb.objects.get(up1.path)?.contentType, 'video/mp4');
      assert.equal(mockSb.objects.get(up2.path)?.contentType, 'video/mp4');
      assert.equal(mockSb.objects.get(up1.path)?.data.length, fs.statSync(validMp4Path).size);
      assert.equal(await messyUrlAdapter.objectExists(up1.path), true);
      assert.equal(await messyUrlAdapter.objectExists('users/uid_test/2026-12-11/missing.mp4'), false);

      // 1) Even if getBucket() returns 404 and listBuckets() returns [] (storage.buckets RLS), direct .upload() MUST succeed!
      const rlsBucketMetadataAdapter = new SupabaseStorageAdapter(
        mockSb.baseUrl,
        sbSecret,
        DEFAULT_SUPABASE_BUCKET,
        async (input, init) => {
          const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          if (urlStr.endsWith('/storage/v1/bucket')) {
            return new Response(JSON.stringify([]), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            });
          }
          if (urlStr.includes('/storage/v1/bucket/')) {
            return new Response(
              JSON.stringify({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' }),
              { status: 400, headers: { 'Content-Type': 'application/json' } },
            );
          }
          return fetch(input, init);
        },
      );
      const upRls = await rlsBucketMetadataAdapter.uploadFile(
        validMp4Path,
        'users/uid_test/2026-12-11/video_rls_direct.mp4',
        'video/mp4',
      );
      assert.equal(upRls.path, 'users/uid_test/2026-12-11/video_rls_direct.mp4');
      assert.equal(mockSb.objects.has(upRls.path), true);

      // 2) Simulate wrong bucket name: Express returns proxy-safe 424 JSON listing existing bucket without completing upload
      const missingBucketAdapter = new SupabaseStorageAdapter(mockSb.baseUrl, sbSecret, 'nonexistent-bucket');
      const fbStorage = new MockFirebaseStorageAdapter();
      const identityAdapter = new MockIdentityAdapter();
      const instance = await createTellTvApp({
        dataDir: testRoot,
        dbPath: path.join(testRoot, 'telltv.db'),
        uploadsDir: path.join(testRoot, 'uploads'),
        legacyStorePath: path.join(testRoot, 'none.json'),
        env: 'sandbox',
        storageAdapter: fbStorage,
        supabaseAdapter: missingBucketAdapter,
        identityAdapter,
        verifyTokenOverride,
        enableAutoSweep: false,
        mountFrontend: false,
      });
      const { server, baseUrl } = await startHttpApp(instance.app);
      try {
        identityAdapter.seedUser('uid_user_a', 'usera@example.com', 'usuario_alfa');
        await apiJson(baseUrl, '/api/auth/sync-index', {
          method: 'POST',
          token: 'tok_user_a',
          body: { username: 'usuario_alfa', fullName: 'Usuario Alfa' },
        });
        const todayRes = await apiJson<{
          cycleId: string;
          availableSlots: Array<{ segmentNumber: number; startEpochMs: number; isLiveNow?: boolean }>;
        }>(baseUrl, '/api/schedule/today');
        const slot = todayRes.data.availableSlots.find(
          (s) => !s.isLiveNow && s.startEpochMs > Date.now() + 30_000,
        )!;
        const resv = await apiJson<{ reservation: { reservationId: string } }>(
          baseUrl,
          '/api/reservations/create',
          {
            method: 'POST',
            token: 'tok_user_a',
            body: { cycleId: todayRes.data.cycleId, segmentNumber: slot.segmentNumber },
          },
        );
        assert.equal(resv.status, 200);
        const buf = fs.readFileSync(validMp4Path);
        const initRes = await apiJson<{ uploadId: string }>(baseUrl, '/api/media/upload/init', {
          method: 'POST',
          token: 'tok_user_a',
          body: {
            reservationId: resv.data.reservation.reservationId,
            cycleId: todayRes.data.cycleId,
            segmentType: 'free',
            fileName: 'clip.mp4',
            mimeType: 'video/mp4',
            totalBytes: buf.length,
            durationSeconds: 2,
          },
        });
        assert.equal(initRes.status, 200);
        const putRes = await fetch(
          `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=0`,
          {
            method: 'PUT',
            headers: { Authorization: 'Bearer tok_user_a', 'Content-Type': 'application/octet-stream' },
            body: buf,
          },
        );
        assert.equal(putRes.status, 200);

        const failMissingBucket = await apiJson<{ error: string; supabaseError?: boolean; traceId?: string }>(
          baseUrl,
          `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}`,
          { method: 'POST', token: 'tok_user_a', traceId: 'up_test_missing_bucket', body: {} },
        );
        assert.equal(failMissingBucket.status, 424);
        assert.equal(failMissingBucket.data.supabaseError, true);
        assert.equal(failMissingBucket.data.traceId, 'up_test_missing_bucket');
        assert.match(failMissingBucket.data.error, /no existe en Supabase Storage/i);
        assert.match(failMissingBucket.data.error, /tell-tv-videos/);
        assert.equal(instance.db.getVideosByReservationId(resv.data.reservation.reservationId).length, 0);
        assert.equal(
          instance.db.getReservationById(resv.data.reservation.reservationId)?.status,
          'reserved_pending_video',
        );

        // 3) Simulate Supabase Storage .upload() error when bucket DOES exist
        const failingUploadAdapter = new SupabaseStorageAdapter(
          mockSb.baseUrl,
          sbSecret,
          DEFAULT_SUPABASE_BUCKET,
          async (input, init) => {
            const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
            if (init?.method === 'POST' && urlStr.includes(`/storage/v1/object/${DEFAULT_SUPABASE_BUCKET}/`)) {
              return new Response(
                JSON.stringify({
                  statusCode: '400',
                  error: 'Invalid path specified in request URL',
                  message: 'Invalid path specified in request URL',
                }),
                { status: 400, headers: { 'Content-Type': 'application/json' } },
              );
            }
            return fetch(input, init);
          },
        );
        await assert.rejects(
          () =>
            failingUploadAdapter.uploadFile(
              validMp4Path,
              'users/uid_user_a/2026-12-11/clip.mp4',
              'video/mp4',
            ),
          /Supabase Storage upload falló \(400\): Invalid path specified in request URL/i,
        );
      } finally {
        instance.stopTimers();
        await new Promise<void>((r) => server.close(() => r()));
      }
    } finally {
      await new Promise<void>((r) => mockSb.server.close(() => r()));
    }
  });
});
