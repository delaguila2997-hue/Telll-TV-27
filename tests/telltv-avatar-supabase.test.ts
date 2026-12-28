import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import express from 'express';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import { TellTvDb } from '../server-db.ts';
import {
  DEFAULT_SUPABASE_AVATAR_BUCKET,
  DEFAULT_SUPABASE_BUCKET,
  SupabaseStorageAdapter,
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
} from '../server-storage.ts';

class MemoryStorageAdapter implements StorageObjectAdapter {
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
    const clean = prefix.replace(/^\/+/, '');
    return Array.from(this.objects.entries())
      .filter(([p]) => p.startsWith(clean))
      .map(([p, v]) => ({
        path: p,
        updatedAtMs: v.metadata.updatedAtMs ?? Date.now(),
        sizeBytes: v.metadata.sizeBytes,
      }));
  }
}

class StatefulIdentityAdapter implements AccountIdentityAdapter {
  public authUsers = new Set<string>();
  public firestoreUsers = new Map<string, { username: string; photoUrl?: string }>();
  public firestoreUsernames = new Map<string, string>();

  public seedUser(uid: string, username: string): void {
    this.authUsers.add(uid);
    this.firestoreUsers.set(uid, { username, photoUrl: '' });
    this.firestoreUsernames.set(username, uid);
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
  }

  public async firestoreUserExists(uid: string): Promise<boolean> {
    return this.firestoreUsers.has(uid);
  }

  public async deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void> {
    const clean = username.trim().toLowerCase();
    const owner = this.firestoreUsernames.get(clean);
    if (owner && (!expectedOwnerUid || owner === expectedOwnerUid)) {
      this.firestoreUsernames.delete(clean);
    }
  }

  public async firestoreUsernameExists(username: string, expectedOwnerUid?: string): Promise<boolean> {
    const clean = username.trim().toLowerCase();
    const owner = this.firestoreUsernames.get(clean);
    if (!owner) return false;
    return !expectedOwnerUid || owner === expectedOwnerUid;
  }

  public async deleteFirestoreNotifications(): Promise<void> {}
  public async firestoreNotificationsExist(): Promise<boolean> {
    return false;
  }

  public async syncFirestoreUserPhoto(uid: string, photoUrl: string): Promise<void> {
    const existing = this.firestoreUsers.get(uid);
    if (existing) {
      existing.photoUrl = photoUrl;
    } else {
      this.firestoreUsers.set(uid, { username: uid, photoUrl });
    }
  }
}

interface StoredMockObject {
  data: Buffer;
  contentType: string;
  updatedAt: string;
}

class MockSupabaseStorageServer {
  public buckets = new Map<string, { id: string; name: string; public: boolean }>([
    [DEFAULT_SUPABASE_BUCKET, { id: DEFAULT_SUPABASE_BUCKET, name: DEFAULT_SUPABASE_BUCKET, public: false }],
    [
      DEFAULT_SUPABASE_AVATAR_BUCKET,
      { id: DEFAULT_SUPABASE_AVATAR_BUCKET, name: DEFAULT_SUPABASE_AVATAR_BUCKET, public: false },
    ],
  ]);
  public objects = new Map<string, Map<string, StoredMockObject>>([
    [DEFAULT_SUPABASE_BUCKET, new Map()],
    [DEFAULT_SUPABASE_AVATAR_BUCKET, new Map()],
  ]);
  public uploadCounts = new Map<string, number>();
  public signedTokens = new Map<string, { bucket: string; path: string; expiresAtMs: number; force403?: boolean }>();
  public failUploadBucket: string | null = null;
  public failDeleteBucket: string | null = null;
  public failSignOnceForPath: string | null = null;
  public signedUrlTtlOverrideMs: number | null = null;
  public baseUrl = '';
  private server: http.Server | null = null;

  public async start(): Promise<string> {
    const app = express();

    const extractMultipartFile = (
      rawBody: Buffer,
      contentTypeHeader: string,
    ): { data: Buffer; mimeType: string } | null => {
      const m = /boundary=([^;\s]+)/i.exec(contentTypeHeader);
      if (!m) return null;
      const boundary = m[1].replace(/^"|"$/g, '');
      const delim = Buffer.from(`--${boundary}`);
      let searchFrom = 0;
      let fallbackPart: { data: Buffer; mimeType: string } | null = null;
      while (true) {
        const partStart = rawBody.indexOf(delim, searchFrom);
        if (partStart < 0) break;
        const afterDelim = partStart + delim.length;
        // Closing boundary ends with '--'
        if (rawBody.subarray(afterDelim, afterDelim + 2).toString('utf8') === '--') {
          break;
        }
        const headerEnd = rawBody.indexOf(Buffer.from('\r\n\r\n'), afterDelim);
        if (headerEnd < 0) break;
        const headersText = rawBody.subarray(afterDelim, headerEnd).toString('utf8');
        const dataStart = headerEnd + 4;
        const nextBoundary = rawBody.indexOf(Buffer.from(`\r\n--${boundary}`), dataStart);
        if (nextBoundary < 0) break;
        searchFrom = nextBoundary + 2;

        const nameMatch = /name="([^"]*)"/i.exec(headersText);
        const fieldName = nameMatch ? nameMatch[1] : '';
        const hasFilename = /filename=/i.test(headersText);
        const ctMatch = /content-type:\s*([^\r\n;]+)/i.exec(headersText);
        const mimeType = ctMatch ? ctMatch[1].trim() : 'application/octet-stream';
        const data = rawBody.subarray(dataStart, nextBoundary);

        if (fieldName === 'cacheControl' || fieldName === 'upsert') {
          continue;
        }
        if (hasFilename || fieldName === '' || fieldName === 'file' || ctMatch) {
          return { data, mimeType };
        }
        if (!fallbackPart) {
          fallbackPart = { data, mimeType };
        }
      }
      return fallbackPart;
    };

    app.get('/storage/v1/bucket', (_req, res) => {
      res.json(
        Array.from(this.buckets.values()).map((b) => ({
          id: b.id,
          name: b.name,
          public: b.public,
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        })),
      );
    });

    app.get('/storage/v1/bucket/:bucketId', (req, res) => {
      const bucketId = decodeURIComponent(req.params.bucketId);
      const b = this.buckets.get(bucketId);
      if (!b) {
        res.status(404).json({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        return;
      }
      res.json({
        id: b.id,
        name: b.name,
        public: b.public,
        created_at: '2026-01-01T00:00:00.000Z',
        updated_at: '2026-01-01T00:00:00.000Z',
      });
    });

    const handleUpload = (req: express.Request, res: express.Response) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      if (!this.buckets.has(bucket)) {
        res.status(404).json({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        return;
      }
      if (this.failUploadBucket && this.failUploadBucket === bucket) {
        res.status(500).json({ statusCode: '500', error: 'Injected failure', message: 'Injected Supabase upload error' });
        return;
      }
      const rawBuf = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      const reqCt = String(req.headers['content-type'] || '');
      let bodyBuf = rawBuf;
      let ct = reqCt && !reqCt.includes('multipart/') ? reqCt : 'application/octet-stream';
      if (reqCt.toLowerCase().includes('multipart/form-data')) {
        const parsed = extractMultipartFile(rawBuf, reqCt);
        if (parsed) {
          bodyBuf = parsed.data;
          ct = parsed.mimeType;
        }
      }
      if (!bodyBuf || bodyBuf.length === 0) {
        res.status(400).json({ statusCode: '400', error: 'Empty upload', message: 'Empty upload' });
        return;
      }
      let map = this.objects.get(bucket);
      if (!map) {
        map = new Map();
        this.objects.set(bucket, map);
      }
      map.set(objectPath, {
        data: Buffer.from(bodyBuf),
        contentType: ct,
        updatedAt: new Date().toISOString(),
      });
      this.uploadCounts.set(bucket, (this.uploadCounts.get(bucket) || 0) + 1);
      res.json({
        Id: `obj_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        Key: `${bucket}/${objectPath}`,
      });
    };

    app.post('/storage/v1/object/upload/sign/:bucket/*', express.json(), (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      if (!this.buckets.has(bucket)) {
        res.status(404).json({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        return;
      }
      const token = `up_${Math.random().toString(36).slice(2, 10)}`;
      res.json({
        url: `/object/upload/sign/${encodeURIComponent(bucket)}/${objectPath}?token=${token}`,
        token,
      });
    });

    app.put('/storage/v1/object/upload/sign/:bucket/*', express.raw({ type: '*/*', limit: '50mb' }), (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      if (!this.buckets.has(bucket)) {
        res.status(404).json({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        return;
      }
      let map = this.objects.get(bucket);
      if (!map) {
        map = new Map();
        this.objects.set(bucket, map);
      }
      const data = Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0);
      map.set(objectPath, {
        data: Buffer.from(data),
        contentType: String(req.headers['content-type'] || 'video/mp4'),
        updatedAt: new Date().toISOString(),
      });
      this.uploadCounts.set(bucket, (this.uploadCounts.get(bucket) || 0) + 1);
      res.json({ Key: `${bucket}/${objectPath}` });
    });

    app.post('/storage/v1/object/sign/:bucket/*', express.json(), (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      const bucketObjs = this.objects.get(bucket);
      if (!this.buckets.has(bucket) || !bucketObjs?.has(objectPath)) {
        res.status(404).json({ statusCode: '404', error: 'not_found', message: 'Object not found' });
        return;
      }
      const token = `sig_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      const expiresInMs = this.signedUrlTtlOverrideMs ?? Math.max(1000, Number(req.body?.expiresIn || 180) * 1000);
      const shouldFail403Once = this.failSignOnceForPath === objectPath;
      if (shouldFail403Once) {
        this.failSignOnceForPath = null;
      }
      this.signedTokens.set(token, {
        bucket,
        path: objectPath,
        expiresAtMs: Date.now() + expiresInMs,
        force403: shouldFail403Once,
      });
      res.json({
        signedURL: `/object/sign/${encodeURIComponent(bucket)}/${objectPath}?token=${token}`,
      });
    });

    app.get('/storage/v1/object/sign/:bucket/*', (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      const token = String(req.query.token || '');
      const tokInfo = this.signedTokens.get(token);
      if (
        !tokInfo ||
        tokInfo.bucket !== bucket ||
        tokInfo.path !== objectPath ||
        tokInfo.force403 ||
        tokInfo.expiresAtMs <= Date.now()
      ) {
        res.status(403).json({ statusCode: '403', error: 'Expired token', message: 'Signed URL expired or invalid' });
        return;
      }
      const obj = this.objects.get(bucket)?.get(objectPath);
      if (!obj) {
        res.status(404).json({ statusCode: '404', error: 'Not found', message: 'Object not found' });
        return;
      }
      res.setHeader('Content-Type', obj.contentType);
      const rangeHeader = req.headers.range;
      if (rangeHeader && rangeHeader.startsWith('bytes=')) {
        const [s, e] = rangeHeader.replace('bytes=', '').split('-');
        const start = Math.max(0, Number(s) || 0);
        const end = e ? Math.min(obj.data.length - 1, Number(e)) : obj.data.length - 1;
        res.status(206);
        res.setHeader('Content-Range', `bytes ${start}-${end}/${obj.data.length}`);
        res.setHeader('Content-Length', String(end - start + 1));
        res.send(obj.data.subarray(start, end + 1));
        return;
      }
      res.setHeader('Content-Length', String(obj.data.length));
      res.send(obj.data);
    });

    app.post('/storage/v1/object/list/:bucket', express.json(), (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const prefix = String(req.body?.prefix || '').replace(/^\/+/, '');
      const bucketObjs = this.objects.get(bucket);
      if (!bucketObjs) {
        res.json([]);
        return;
      }
      const normalized = prefix && !prefix.endsWith('/') ? `${prefix}/` : prefix;
      const seenFolders = new Set<string>();
      const out: Array<Record<string, unknown>> = [];
      for (const [objPath, obj] of bucketObjs.entries()) {
        if (!objPath.startsWith(normalized)) continue;
        const rest = objPath.slice(normalized.length);
        const slashIdx = rest.indexOf('/');
        if (slashIdx >= 0) {
          const folderName = rest.slice(0, slashIdx);
          if (!seenFolders.has(folderName)) {
            seenFolders.add(folderName);
            out.push({ id: null, name: folderName, updated_at: obj.updatedAt });
          }
        } else if (rest) {
          out.push({
            id: `id_${rest}`,
            name: rest,
            updated_at: obj.updatedAt,
            metadata: { size: obj.data.length, mimetype: obj.contentType },
          });
        }
      }
      res.json(out);
    });

    app.post('/storage/v1/object/:bucket/*', express.raw({ type: '*/*', limit: '50mb' }), handleUpload);

    app.get('/storage/v1/object/info/:bucket/*', (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      const objectPath = decodeURIComponent(String((req.params as Record<string, string>)[0] || '')).replace(/^\/+/, '');
      if (!this.buckets.has(bucket)) {
        res.status(404).json({ statusCode: '404', error: 'Bucket not found', message: 'Bucket not found' });
        return;
      }
      const obj = this.objects.get(bucket)?.get(objectPath);
      if (!obj) {
        res.status(404).json({ statusCode: '404', error: 'Not found', message: 'Object not found' });
        return;
      }
      res.json({
        name: path.basename(objectPath),
        size: obj.data.length,
        content_type: obj.contentType,
        last_modified: obj.updatedAt,
        updated_at: obj.updatedAt,
        metadata: {
          size: obj.data.length,
          mimetype: obj.contentType,
        },
      });
    });

    app.delete('/storage/v1/object/:bucket', express.json(), (req, res) => {
      const bucket = decodeURIComponent(String(req.params.bucket || ''));
      if (this.failDeleteBucket && this.failDeleteBucket === bucket) {
        res.status(500).json({ statusCode: '500', error: 'Injected delete error', message: 'Injected delete error' });
        return;
      }
      const prefixes: string[] = Array.isArray(req.body?.prefixes) ? req.body.prefixes : [];
      const bucketObjs = this.objects.get(bucket);
      const removed: Array<{ name: string }> = [];
      for (const p of prefixes) {
        const clean = String(p).replace(/^\/+/, '');
        if (bucketObjs?.delete(clean)) {
          removed.push({ name: clean });
        }
      }
      res.json(removed);
    });

    this.server = http.createServer(app);
    await new Promise<void>((resolve) => this.server!.listen(0, '127.0.0.1', () => resolve()));
    const addr = this.server.address();
    assert.ok(addr && typeof addr === 'object');
    this.baseUrl = `http://127.0.0.1:${addr.port}`;
    return this.baseUrl;
  }

  public async stop(): Promise<void> {
    if (this.server) {
      await new Promise<void>((resolve) => this.server!.close(() => resolve()));
      this.server = null;
    }
  }
}

async function startHttpApp(app: express.Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T; headers: Headers }> {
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
    data = (text ? JSON.parse(text) : {}) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: resp.status, data, headers: resp.headers };
}

async function uploadAvatar(
  baseUrl: string,
  token: string,
  bytes: Buffer,
  fileName: string,
  mimeType: string,
  extraFields: Record<string, string> = {},
) {
  const form = new FormData();
  form.append('kind', 'avatar');
  for (const [k, v] of Object.entries(extraFields)) {
    form.append(k, v);
  }
  form.append('file', new Blob([new Uint8Array(bytes)], { type: mimeType }), fileName);
  const resp = await fetch(`${baseUrl}/api/media/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: form,
  });
  const data = (await resp.json()) as Record<string, unknown>;
  return { status: resp.status, data };
}

function generateTestImage(filePath: string, width: number, height: number, color = 'crimson'): Buffer {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      `color=c=${color}:s=${width}x${height}:d=0.1`,
      '-frames:v',
      '1',
      filePath,
    ],
    { stdio: 'pipe' },
  );
  return fs.readFileSync(filePath);
}

function generateTestVideo(filePath: string): Buffer {
  execFileSync(
    'ffmpeg',
    [
      '-y',
      '-f',
      'lavfi',
      '-i',
      'color=c=navy:s=360x640:d=1',
      '-c:v',
      'libx264',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart',
      filePath,
    ],
    { stdio: 'pipe' },
  );
  return fs.readFileSync(filePath);
}

describe('TELL TV — Persistent Profile Photo Storage (tell-tv-profiles) Full Audit Suite', () => {
  let tmpDir = '';
  let assetDir = '';
  let mockSupabase: MockSupabaseStorageServer;
  let identityAdapter: StatefulIdentityAdapter;
  let firebaseStorageStub: MemoryStorageAdapter;
  let server: http.Server | null = null;
  let stopTimers: (() => void) | null = null;
  let baseUrl = '';
  let uploadsDir = '';
  let videoAdapter: SupabaseStorageAdapter;
  let avatarAdapter: SupabaseStorageAdapter;
  const traceEvents: Array<{ event: string; bucket: string; path: string }> = [];

  const tokens = new Map<string, VerifiedFirebaseUser>([
    [
      'tok_userA',
      {
        uid: 'uid_avatar_A',
        email: 'usera@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_userB',
      {
        uid: 'uid_avatar_B',
        email: 'userb@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_userC',
      {
        uid: 'uid_avatar_C',
        email: 'userc@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_userD',
      {
        uid: 'uid_avatar_D',
        email: 'userd@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_admin',
      {
        uid: 'uid_creator_admin',
        email: 'delaguila2997@gmail.com',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
  ]);

  const bootTellTv = async (overrides: Partial<Parameters<typeof createTellTvApp>[0]> = {}) => {
    const res = await createTellTvApp({
      dataDir: tmpDir,
      uploadsDir: path.join(tmpDir, 'uploads'),
      storageAdapter: firebaseStorageStub,
      identityAdapter,
      supabaseAdapter: videoAdapter,
      avatarSupabaseAdapter: avatarAdapter,
      allowLocalAvatarFallback: false,
      enableAutoSweep: false,
      mountFrontend: false,
      verifyTokenOverride: async (tok) => {
        const user = tokens.get(tok);
        if (!user) throw new Error('Invalid test token');
        return user;
      },
      ...overrides,
    });
    uploadsDir = res.uploadsDir;
    const started = await startHttpApp(res.app);
    return { ...res, ...started };
  };

  let largeJpg800: Buffer;
  let smallPng120: Buffer;
  let replacePng160: Buffer;
  let sampleVideoMp4: Buffer;

  let firstAvatarUrl = '';
  let firstAvatarStoragePath = '';
  let secondAvatarUrl = '';
  let secondAvatarStoragePath = '';

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-avatar-sb-'));
    assetDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-avatar-assets-'));
    mockSupabase = new MockSupabaseStorageServer();
    const sbBaseUrl = await mockSupabase.start();

    videoAdapter = new SupabaseStorageAdapter(sbBaseUrl, 'sb_secret_test_only_1234', DEFAULT_SUPABASE_BUCKET);
    avatarAdapter = new SupabaseStorageAdapter(
      sbBaseUrl,
      'sb_secret_test_only_1234',
      DEFAULT_SUPABASE_AVATAR_BUCKET,
      fetch,
      '',
      {
        preserveBucketName: true,
        onSignedUrlEvent: (evt) => traceEvents.push(evt),
      },
    );
    identityAdapter = new StatefulIdentityAdapter();
    firebaseStorageStub = new MemoryStorageAdapter();

    largeJpg800 = generateTestImage(path.join(assetDir, 'large800.jpg'), 800, 800, 'crimson');
    smallPng120 = generateTestImage(path.join(assetDir, 'small120.png'), 120, 120, 'teal');
    replacePng160 = generateTestImage(path.join(assetDir, 'replace160.png'), 160, 160, 'gold');
    sampleVideoMp4 = generateTestVideo(path.join(assetDir, 'sample.mp4'));

    const booted = await bootTellTv();
    server = booted.server;
    stopTimers = booted.stopTimers;
    baseUrl = booted.baseUrl;

    for (const [uid, username] of [
      ['uid_avatar_A', 'alice_tv'],
      ['uid_avatar_B', 'bob_tv'],
      ['uid_avatar_C', 'carol_tv'],
      ['uid_avatar_D', 'dave_tv'],
    ]) {
      identityAdapter.seedUser(uid, username);
      const tok =
        uid === 'uid_avatar_A'
          ? 'tok_userA'
          : uid === 'uid_avatar_B'
          ? 'tok_userB'
          : uid === 'uid_avatar_C'
          ? 'tok_userC'
          : 'tok_userD';
      const sync = await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: tok,
        body: { username, fullName: username.toUpperCase(), location: 'Global' },
      });
      assert.equal(sync.status, 200);
    }
  });

  after(async () => {
    stopTimers?.();
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    await mockSupabase.stop();
    if (tmpDir && fs.existsSync(tmpDir)) fs.rmSync(tmpDir, { recursive: true, force: true });
    if (assetDir && fs.existsSync(assetDir)) fs.rmSync(assetDir, { recursive: true, force: true });
  });

  it('Scenario 1 & 2: optimizes large >512px image, uploads exclusively to tell-tv-profiles, confirms objectExists, zero writes to tell-tv-videos', async () => {
    const videoWritesBefore = mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_BUCKET) || 0;

    const up = await uploadAvatar(baseUrl, 'tok_userA', largeJpg800, 'profile_large.jpg', 'image/jpeg', {
      applyToProfile: 'true',
      idempotencyKey: 'idem_avatar_1',
    });

    assert.equal(up.status, 200);
    assert.equal(up.data.ok, true);
    assert.equal(up.data.storageProvider, 'supabase');
    assert.equal(up.data.bucket, DEFAULT_SUPABASE_AVATAR_BUCKET);
    assert.equal(up.data.confirmed, true);
    assert.ok(String(up.data.supabasePath).startsWith('avatars/uid_avatar_A/'));
    assert.ok(Number(up.data.fileSizeBytes) <= 2 * 1024 * 1024);

    firstAvatarUrl = String(up.data.mediaUrl);
    firstAvatarStoragePath = String(up.data.supabasePath);

    // Confirm bucket isolation: 0 writes to tell-tv-videos
    assert.equal(mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_BUCKET) || 0, videoWritesBefore);
    assert.equal(mockSupabase.objects.get(DEFAULT_SUPABASE_BUCKET)?.size || 0, 0);
    assert.equal(await avatarAdapter.objectExists(firstAvatarStoragePath), true);

    // Check output image dimensions <= 512px using ffprobe on stored bytes in tell-tv-profiles
    const storedObj = mockSupabase.objects.get(DEFAULT_SUPABASE_AVATAR_BUCKET)?.get(firstAvatarStoragePath);
    assert.ok(storedObj);
    const probeExt =
      storedObj.contentType === 'image/webp'
        ? '.webp'
        : storedObj.contentType === 'image/png'
        ? '.png'
        : '.jpg';
    const probePath = path.join(assetDir, `probed_out${probeExt}`);
    fs.writeFileSync(probePath, storedObj.data);
    const dimJson = execFileSync(
      'ffprobe',
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', probePath],
      { encoding: 'utf8' },
    );
    const parsedDim = JSON.parse(dimJson) as { streams?: Array<{ width?: number; height?: number }> };
    const w = parsedDim.streams?.[0]?.width || 0;
    const h = parsedDim.streams?.[0]?.height || 0;
    assert.ok(w > 0 && w <= 512, `Expected width <= 512, got ${w}`);
    assert.ok(h > 0 && h <= 512, `Expected height <= 512, got ${h}`);

    // Idempotent replay with same key returns same URL without duplicating objects
    const replay = await uploadAvatar(baseUrl, 'tok_userA', largeJpg800, 'profile_large.jpg', 'image/jpeg', {
      applyToProfile: 'true',
      idempotencyKey: 'idem_avatar_1',
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.data.mediaUrl, firstAvatarUrl);
    assert.equal(mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_AVATAR_BUCKET), 1);
  });

  it('Scenario 3 & 4: supports multi-device recovery, logout/login persistence, and blocks Google OAuth overwrite of custom avatar', async () => {
    // Independent Device B queries public profile & own profile
    const pubB = await apiJson<{ ok: boolean; profile: { photoUrl: string; photoStorageStatus: string; photoBucket: string } }>(
      baseUrl,
      '/api/profile/public/uid_avatar_A',
    );
    assert.equal(pubB.status, 200);
    assert.equal(pubB.data.profile.photoUrl, firstAvatarUrl);
    assert.equal(pubB.data.profile.photoStorageStatus, 'supabase_verified');
    assert.equal(pubB.data.profile.photoBucket, DEFAULT_SUPABASE_AVATAR_BUCKET);

    // Simulated Google OAuth re-login sending stale Google photoUrl in sync-index MUST NOT overwrite custom avatar
    const staleSync = await apiJson<{ ok: boolean; photoUrl: string }>(baseUrl, '/api/auth/sync-index', {
      method: 'POST',
      token: 'tok_userA',
      body: {
        username: 'alice_tv',
        photoUrl: 'https://lh3.googleusercontent.com/a/stale-google-photo=s96-c',
      },
    });
    assert.equal(staleSync.status, 200);
    assert.equal(staleSync.data.photoUrl, firstAvatarUrl);

    const meAfterLogin = await apiJson<{
      ok: boolean;
      profile: { photoUrl: string; photoStorageStatus: string };
    }>(baseUrl, '/api/profile/me', { token: 'tok_userA' });
    assert.equal(meAfterLogin.status, 200);
    assert.equal(meAfterLogin.data.profile.photoUrl, firstAvatarUrl);
    assert.equal(meAfterLogin.data.profile.photoStorageStatus, 'supabase_verified');
  });

  it('Scenario 5: recovers profile photo from tell-tv-profiles after full Express restart + wiped local disk + wiped SQLite avatar_blobs', async () => {
    const storedBytes = mockSupabase.objects.get(DEFAULT_SUPABASE_AVATAR_BUCKET)?.get(firstAvatarStoragePath)?.data;
    assert.ok(storedBytes && storedBytes.length > 0);

    // Shutdown current Express server
    stopTimers?.();
    await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;

    // Wipe local uploads/ files AND delete SQLite avatar_blobs table rows
    for (const f of fs.readdirSync(uploadsDir)) {
      const full = path.join(uploadsDir, f);
      if (fs.statSync(full).isFile()) fs.unlinkSync(full);
    }
    const directDb = new TellTvDb(path.join(tmpDir, 'telltv.db'));
    directDb.db.prepare('DELETE FROM avatar_blobs').run();
    directDb.db.close();

    // Boot completely fresh Express server
    const restarted = await bootTellTv();
    server = restarted.server;
    stopTimers = restarted.stopTimers;
    baseUrl = restarted.baseUrl;

    // Fetch avatar proxy endpoint from Device B -> recovers seamlessly from tell-tv-profiles!
    const mediaResp = await fetch(`${baseUrl}${firstAvatarUrl}`);
    assert.equal(mediaResp.status, 200);
    assert.ok(mediaResp.headers.get('content-type')?.startsWith('image/'));
    assert.equal(mediaResp.headers.get('cache-control'), 'public, max-age=300');
    const etag = mediaResp.headers.get('etag');
    assert.ok(etag);
    const recoveredBuf = Buffer.from(await mediaResp.arrayBuffer());
    assert.deepEqual(recoveredBuf, storedBytes);

    // Conditional ETag check returns 304 Not Modified
    const cachedResp = await fetch(`${baseUrl}${firstAvatarUrl}`, {
      headers: { 'If-None-Match': etag! },
    });
    assert.equal(cachedResp.status, 304);
  });

  it('Scenario 6: replacing avatar uploads new object first, commits profile, and deletes old object from tell-tv-profiles', async () => {
    const up2 = await uploadAvatar(baseUrl, 'tok_userA', replacePng160, 'new_avatar.png', 'image/png', {
      applyToProfile: 'true',
      idempotencyKey: 'idem_avatar_2',
    });
    assert.equal(up2.status, 200);
    assert.equal(up2.data.confirmed, true);
    secondAvatarUrl = String(up2.data.mediaUrl);
    secondAvatarStoragePath = String(up2.data.supabasePath);
    assert.notEqual(secondAvatarUrl, firstAvatarUrl);
    assert.notEqual(secondAvatarStoragePath, firstAvatarStoragePath);

    // New object exists and old object was purged from tell-tv-profiles
    assert.equal(await avatarAdapter.objectExists(secondAvatarStoragePath), true);
    assert.equal(await avatarAdapter.objectExists(firstAvatarStoragePath), false);

    // Profile now resolves cleanly to new avatar
    const mediaResp = await fetch(`${baseUrl}${secondAvatarUrl}`);
    assert.equal(mediaResp.status, 200);
  });

  it('Scenario 7: preserves current photo and returns 424 without touching tell-tv-videos when Supabase fails or bucket is missing', async () => {
    const videoUploadsBefore = mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_BUCKET) || 0;

    // 7a. Inject upload error on tell-tv-profiles
    mockSupabase.failUploadBucket = DEFAULT_SUPABASE_AVATAR_BUCKET;
    const failedUp = await uploadAvatar(baseUrl, 'tok_userA', smallPng120, 'fail.png', 'image/png', {
      applyToProfile: 'true',
    });
    mockSupabase.failUploadBucket = null;
    assert.equal(failedUp.status, 424);
    assert.equal(failedUp.data.code, 'SUPABASE_AVATAR_UPLOAD_FAILED');
    assert.equal(mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_BUCKET) || 0, videoUploadsBefore);

    // Previous photo remains intact and accessible
    const meStillIntact = await apiJson<{ profile: { photoUrl: string } }>(baseUrl, '/api/profile/me', {
      token: 'tok_userA',
    });
    assert.equal(meStillIntact.data.profile.photoUrl, secondAvatarUrl);
    assert.equal((await fetch(`${baseUrl}${secondAvatarUrl}`)).status, 200);

    // 7b. Missing tell-tv-profiles bucket -> HTTP 424 AVATAR_BUCKET_NOT_FOUND, zero fallback to tell-tv-videos
    const isolatedTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-no-bucket-'));
    try {
      const noBucketApp = await createTellTvApp({
        dataDir: isolatedTmp,
        uploadsDir: path.join(isolatedTmp, 'uploads'),
        storageAdapter: new MemoryStorageAdapter(),
        identityAdapter,
        supabaseAdapter: videoAdapter,
        avatarSupabaseAdapter: null,
        allowLocalAvatarFallback: false,
        enableAutoSweep: false,
        mountFrontend: false,
        verifyTokenOverride: async (tok) => tokens.get(tok)!,
      });
      const startedNoBucket = await startHttpApp(noBucketApp.app);
      try {
        const res424 = await uploadAvatar(startedNoBucket.baseUrl, 'tok_userA', smallPng120, 'nobucket.png', 'image/png');
        assert.equal(res424.status, 424);
        assert.equal(res424.data.code, 'AVATAR_BUCKET_NOT_FOUND');
        assert.equal(mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_BUCKET) || 0, videoUploadsBefore);
      } finally {
        noBucketApp.stopTimers();
        await new Promise<void>((resolve) => startedNoBucket.server.close(() => resolve()));
      }
    } finally {
      fs.rmSync(isolatedTmp, { recursive: true, force: true });
    }
  });

  it('Scenario 8: blocks cross-user avatar path binding and rejects storing temporary signed URLs', async () => {
    const crossUserPatch = await apiJson<{ code: string }>(baseUrl, '/api/profile/photo', {
      method: 'PATCH',
      token: 'tok_userB',
      body: {
        photoUrl: secondAvatarUrl,
        photoStoragePath: secondAvatarStoragePath,
      },
    });
    assert.equal(crossUserPatch.status, 403);
    assert.equal(crossUserPatch.data.code, 'FORBIDDEN_AVATAR_PATH');

    const signedUrlRejectPatch = await apiJson<{ code: string }>(baseUrl, '/api/profile/photo', {
      method: 'PATCH',
      token: 'tok_userB',
      body: {
        photoUrl: 'https://auxwljrbichgacqkoxha.supabase.co/storage/v1/object/sign/tell-tv-profiles/avatars/u/a.jpg?token=abc',
      },
    });
    assert.equal(signedUrlRejectPatch.status, 400);
    assert.equal(signedUrlRejectPatch.data.code, 'SIGNED_URL_NOT_ALLOWED');

    const signedUrlRejectSync = await apiJson<{ code: string }>(baseUrl, '/api/auth/sync-index', {
      method: 'POST',
      token: 'tok_userB',
      body: {
        username: 'bob_tv',
        photoUrl: 'https://auxwljrbichgacqkoxha.supabase.co/storage/v1/object/sign/tell-tv-profiles/avatars/u/a.jpg?token=abc',
      },
    });
    assert.equal(signedUrlRejectSync.status, 400);
    assert.equal(signedUrlRejectSync.data.code, 'SIGNED_URL_NOT_ALLOWED');
  });

  it('Scenario 9: deletes avatars/{uid}/ on account deletion and retries cleanly without false completion on temporary storage outage', async () => {
    const upC = await uploadAvatar(baseUrl, 'tok_userC', smallPng120, 'carol.png', 'image/png', {
      applyToProfile: 'true',
    });
    assert.equal(upC.status, 200);
    const carolPath = String(upC.data.supabasePath);
    assert.equal(await avatarAdapter.objectExists(carolPath), true);

    // Simulate temporary Supabase DELETE outage during account deletion
    mockSupabase.failDeleteBucket = DEFAULT_SUPABASE_AVATAR_BUCKET;
    const delFail = await apiJson<{
      ok: boolean;
      fullyDeleted: boolean;
      pendingSystems: string[];
      steps: Record<string, string>;
    }>(baseUrl, '/api/account/delete', {
      method: 'DELETE',
      token: 'tok_userC',
      body: { confirmText: 'DELETE' },
    });
    mockSupabase.failDeleteBucket = null;

    assert.equal(delFail.status, 200, JSON.stringify(delFail.data));
    assert.equal(delFail.data.fullyDeleted, false);
    assert.ok(delFail.data.pendingSystems.includes('supabase_avatars'));
    assert.equal(delFail.data.steps.supabase_avatars, 'retrying');
    assert.equal(await avatarAdapter.objectExists(carolPath), true);

    // Retry account deletion once Supabase DELETE recovers -> fullyDeleted: true and object purged
    const delRetry = await apiJson<{
      ok: boolean;
      fullyDeleted: boolean;
      pendingSystems: string[];
      steps: Record<string, string>;
    }>(baseUrl, '/api/account/delete', {
      method: 'DELETE',
      token: 'tok_userC',
      body: { confirmText: 'DELETE' },
    });
    assert.equal(delRetry.status, 200);
    assert.equal(delRetry.data.fullyDeleted, true);
    assert.equal(delRetry.data.pendingSystems.length, 0);
    assert.equal(delRetry.data.steps.supabase_avatars, 'completed');
    assert.equal(await avatarAdapter.objectExists(carolPath), false);
  });

  it('Scenario 10: inspects avatar status and migrates recoverable local blobs while preserving external OAuth URLs safely', async () => {
    // Seed uid_avatar_B with a local-only /api/media/ avatar in SQLite + uploadsDir
    const localFile = `legacy_bob_${Date.now()}.png`;
    fs.writeFileSync(path.join(uploadsDir, localFile), smallPng120);
    const directDb = new TellTvDb(path.join(tmpDir, 'telltv.db'));
    directDb.upsertAvatarBlob({
      fileName: localFile,
      uid: 'uid_avatar_B',
      mimeType: 'image/png',
      data: smallPng120,
    });
    directDb.updateUserPhoto('uid_avatar_B', {
      photoUrl: `/api/media/${localFile}`,
      photoStoragePath: null,
      photoBucket: null,
    });
    // Seed uid_avatar_D with external Google OAuth avatar URL (not reachable offline -> preserved)
    directDb.updateUserPhoto('uid_avatar_D', {
      photoUrl: 'https://lh3.googleusercontent.com/a/example-google-avatar=s96-c',
      photoStoragePath: null,
      photoBucket: null,
    });
    directDb.db.close();

    const statusRes = await apiJson<{
      ok: boolean;
      videoBucket: string;
      avatarBucket: { bucketName: string; isPrivate: boolean; readyForUpload: boolean };
      summary: { recoverableCount: number; externalOAuthCount: number; supabaseCount: number };
    }>(baseUrl, '/api/creator/avatars/status', { token: 'tok_admin' });
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.data.videoBucket, DEFAULT_SUPABASE_BUCKET);
    assert.equal(statusRes.data.avatarBucket.bucketName, DEFAULT_SUPABASE_AVATAR_BUCKET);
    assert.equal(statusRes.data.avatarBucket.readyForUpload, true);
    assert.ok(statusRes.data.summary.recoverableCount >= 1);
    assert.ok(statusRes.data.summary.externalOAuthCount >= 1);

    const migRes = await apiJson<{
      ok: boolean;
      migratedCount: number;
      preservedOAuthCount: number;
      results: Array<{ uid: string; action: string; storagePath?: string }>;
    }>(baseUrl, '/api/creator/avatars/migrate', {
      method: 'POST',
      token: 'tok_admin',
      body: { includeOAuth: true },
    });
    assert.equal(migRes.status, 200);
    assert.ok(migRes.data.migratedCount >= 1, JSON.stringify(migRes.data));
    assert.ok(migRes.data.preservedOAuthCount >= 1, JSON.stringify(migRes.data));

    const bobMig = migRes.data.results.find((r) => r.uid === 'uid_avatar_B');
    assert.equal(bobMig?.action, 'migrated');
    assert.ok(bobMig?.storagePath?.startsWith('avatars/uid_avatar_B/'));
    assert.equal(await avatarAdapter.objectExists(bobMig!.storagePath!), true);

    const daveMig = migRes.data.results.find((r) => r.uid === 'uid_avatar_D');
    assert.equal(daveMig?.action, 'preserved_oauth');
  });

  it('Scenario 11: renews expired private signed URLs automatically and logs sanitized [TELLTV-AVATAR-TRACE] telemetry', async () => {
    // Wipe disk & avatar_blobs for userA's secondAvatarUrl and force next signed URL fetch to return 403 once
    const fname = decodeURIComponent(secondAvatarUrl.split('/').pop()!);
    const diskPath = path.join(uploadsDir, fname);
    if (fs.existsSync(diskPath)) fs.unlinkSync(diskPath);
    const directDb = new TellTvDb(path.join(tmpDir, 'telltv.db'));
    directDb.db.prepare('DELETE FROM avatar_blobs WHERE file_name = ?').run(fname);
    directDb.db.close();

    // Prime signed URL cache once, then expire/reject cached URL on next request by forcing short TTL + wait
    mockSupabase.signedUrlTtlOverrideMs = 30;
    const warmResp = await fetch(`${baseUrl}${secondAvatarUrl}`);
    assert.equal(warmResp.status, 200);

    // Wait > 30ms so the cached signed URL is expired on the mock Supabase storage server -> 403 triggers renewal!
    await new Promise((r) => setTimeout(r, 60));
    mockSupabase.signedUrlTtlOverrideMs = null;

    if (fs.existsSync(diskPath) && fs.statSync(diskPath).isFile()) fs.unlinkSync(diskPath);
    const directDb2 = new TellTvDb(path.join(tmpDir, 'telltv.db'));
    directDb2.db.prepare('DELETE FROM avatar_blobs WHERE file_name = ?').run(fname);
    directDb2.db.close();

    const renewedResp = await fetch(`${baseUrl}${secondAvatarUrl}`);
    assert.equal(renewedResp.status, 200);

    assert.ok(
      traceEvents.some((e) => e.event === 'signed_url_expired_renewed' && e.bucket === DEFAULT_SUPABASE_AVATAR_BUCKET),
      'Expected signed_url_expired_renewed event on tell-tv-profiles',
    );

    const tracesRes = await apiJson<{
      ok: boolean;
      traces: Array<{ event: string; bucket?: string }>;
    }>(baseUrl, '/api/creator/avatar-traces?limit=50', { token: 'tok_admin' });
    assert.equal(tracesRes.status, 200);
    const serialized = JSON.stringify(tracesRes.data);
    assert.ok(!serialized.includes('sb_secret_test_only_1234'), 'Secret key must never appear in traces');
    assert.ok(tracesRes.data.traces.some((t) => t.event === 'avatar_upload_ok'));
    assert.ok(tracesRes.data.traces.some((t) => t.event === 'avatar_deletion_pending'));

    // Explicit DELETE /api/profile/photo clears avatar cleanly
    const delPhoto = await apiJson<{ ok: boolean; photoUrl: string }>(baseUrl, '/api/profile/photo', {
      method: 'DELETE',
      token: 'tok_userA',
    });
    assert.equal(delPhoto.status, 200);
    assert.equal(delPhoto.data.photoUrl, '');
  });

  it('Scenario 12: keeps video upload and playback on tell-tv-videos completely unaffected', async () => {
    const avatarWritesBefore = mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_AVATAR_BUCKET) || 0;

    // Reserve a free slot for userB
    const slotsRes = await apiJson<{
      clock: { cycleId: string; phase: string };
      availableSlots: Array<{ segmentNumber: number; isLiveNow?: boolean }>;
    }>(baseUrl, '/api/schedule/today', { token: 'tok_userB' });
    assert.equal(slotsRes.status, 200);
    const availableSlot = slotsRes.data.availableSlots.find((s) => !s.isLiveNow) || slotsRes.data.availableSlots[0];
    assert.ok(availableSlot, 'Expected at least one available slot in cycle');

    const resvRes = await apiJson<{ ok: boolean; reservation: { reservationId: string; cycleId: string } }>(
      baseUrl,
      '/api/reservations/create',
      {
        method: 'POST',
        token: 'tok_userB',
        body: {
          cycleId: slotsRes.data.clock.cycleId,
          segmentNumber: availableSlot.segmentNumber,
          segmentType: 'free',
        },
      },
    );
    assert.equal(resvRes.status, 200, JSON.stringify(resvRes.data));
    const reservationId = resvRes.data.reservation.reservationId;

    const initRes = await apiJson<{ ok: boolean; uploadId: string }>(baseUrl, '/api/media/upload/init', {
      method: 'POST',
      token: 'tok_userB',
      body: {
        reservationId,
        cycleId: resvRes.data.reservation.cycleId,
        segmentType: 'free',
        fileName: 'sample.mp4',
        mimeType: 'video/mp4',
        totalBytes: sampleVideoMp4.length,
        durationSeconds: 1,
      },
    });
    assert.equal(initRes.status, 200);

    const chunkResp = await fetch(
      `${baseUrl}/api/media/upload/chunk/${encodeURIComponent(initRes.data.uploadId)}?offset=0`,
      {
        method: 'PUT',
        headers: {
          Authorization: 'Bearer tok_userB',
          'Content-Type': 'application/octet-stream',
        },
        body: new Uint8Array(sampleVideoMp4),
      },
    );
    assert.equal(chunkResp.status, 200);

    const completeRes = await apiJson<{
      ok: boolean;
      storageProvider: string;
      supabasePath: string;
      mediaUrl: string;
    }>(baseUrl, `/api/media/upload/complete/${encodeURIComponent(initRes.data.uploadId)}`, {
      method: 'POST',
      token: 'tok_userB',
    });
    assert.equal(completeRes.status, 200);
    assert.equal(completeRes.data.storageProvider, 'supabase');
    assert.ok(completeRes.data.supabasePath.startsWith('users/uid_avatar_B/'));
    assert.equal(await videoAdapter.objectExists(completeRes.data.supabasePath), true);

    // Zero new writes to tell-tv-profiles bucket
    assert.equal(mockSupabase.uploadCounts.get(DEFAULT_SUPABASE_AVATAR_BUCKET) || 0, avatarWritesBefore);
  });
});
