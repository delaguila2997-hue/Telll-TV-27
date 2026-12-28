import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import {
  UserScopedFirebaseRestCleaner,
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
  public firestoreUsers = new Map<string, { username: string; followersCount: number }>();
  public firestoreFollowers = new Map<string, Set<string>>(); // targetUid -> Set<followerUid>
  public firestoreUsernames = new Map<string, string>(); // username -> uid

  public seedUser(uid: string, username: string, followersCount = 0): void {
    this.authUsers.add(uid);
    this.firestoreUsers.set(uid, { username, followersCount });
    this.firestoreUsernames.set(username, uid);
  }

  public seedFollow(followerUid: string, targetUid: string): void {
    const set = this.firestoreFollowers.get(targetUid) || new Set<string>();
    if (!set.has(followerUid)) {
      set.add(followerUid);
      this.firestoreFollowers.set(targetUid, set);
      const target = this.firestoreUsers.get(targetUid);
      if (target) target.followersCount += 1;
    }
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    this.authUsers.delete(uid);
  }

  public async authUserExists(uid: string): Promise<boolean> {
    return this.authUsers.has(uid);
  }

  public async deleteFirestoreUserTree(
    uid: string,
    knownUsername?: string,
    knownFollowingTargetUids?: string[],
  ): Promise<void> {
    const uname = knownUsername || this.firestoreUsers.get(uid)?.username;
    if (uname && this.firestoreUsernames.get(uname) === uid) {
      this.firestoreUsernames.delete(uname);
    }
    const targetCandidates = new Set<string>(knownFollowingTargetUids || []);
    for (const [targetUid, followers] of this.firestoreFollowers.entries()) {
      if (followers.has(uid)) targetCandidates.add(targetUid);
    }
    for (const targetUid of targetCandidates) {
      const followers = this.firestoreFollowers.get(targetUid);
      if (followers && followers.delete(uid)) {
        const target = this.firestoreUsers.get(targetUid);
        if (target) {
          target.followersCount = Math.max(0, target.followersCount - 1);
        }
      }
    }
    this.firestoreFollowers.delete(uid);
    this.firestoreUsers.delete(uid);
  }

  public async firestoreUserExists(uid: string): Promise<boolean> {
    return this.firestoreUsers.has(uid) || this.firestoreFollowers.has(uid);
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
}

async function startHttp(app: import('express').Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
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

describe('TELL TV — Prompt Maestro Modules 1, 2 & 3 Verification', () => {
  let tmpDir = '';

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-master-'));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Módulo 1: Phone Auth opera reservas/comentarios/seguimientos y la eliminación borra seguimientos salientes + decrementa followersCount (Adapter y REST :commit)', async () => {
    const tokens = new Map<string, VerifiedFirebaseUser>([
      [
        'tok-phone',
        {
          uid: 'uid_phone_1',
          email: '',
          emailVerified: false,
          phoneNumber: '+50255551111',
          signInProvider: 'phone',
          providerIds: ['phone'],
          authTimeSec: Math.floor(Date.now() / 1000),
        },
      ],
      [
        'tok-target',
        {
          uid: 'uid_target_2',
          email: 'target2@telltv.test',
          emailVerified: true,
          signInProvider: 'password',
          providerIds: ['password'],
          authTimeSec: Math.floor(Date.now() / 1000),
        },
      ],
    ]);

    const storageAdapter = new MemoryStorageAdapter();
    const identityAdapter = new StatefulIdentityAdapter();
    identityAdapter.seedUser('uid_phone_1', 'phone_user', 0);
    identityAdapter.seedUser('uid_target_2', 'target_channel', 0);

    const testRoot = path.join(tmpDir, 'mod1');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      verifyTokenOverride: async (tok) => {
        const u = tokens.get(tok);
        if (!u) throw new Error('Invalid token');
        return u;
      },
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttp(instance.app);

    try {
      // Sync both profiles
      const s1 = await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok-phone',
        body: { username: 'phone_user', phoneE164: '+50255551111', fullName: 'Usuario Tel' },
      });
      assert.equal(s1.status, 200);
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok-target',
        body: { username: 'target_channel', fullName: 'Canal Objetivo' },
      });

      // Phone Auth user can follow target channel & SQLite tracks it
      const folRes = await apiJson<{ ok: boolean }>(baseUrl, '/api/social/follow', {
        method: 'POST',
        token: 'tok-phone',
        body: { targetUid: 'uid_target_2', action: 'follow' },
      });
      assert.equal(folRes.status, 200);
      assert.deepEqual(instance.db.getFollowedTargetsByUid('uid_phone_1'), ['uid_target_2']);
      identityAdapter.seedFollow('uid_phone_1', 'uid_target_2');
      assert.equal(identityAdapter.firestoreUsers.get('uid_target_2')?.followersCount, 1);

      // Phone Auth user can comment & reserve a 3-min slot in today's active cycle
      const sched = await apiJson<{
        cycleId: string;
        clock: { cycleId: string; phase: string };
        availableSlots: Array<{ segmentNumber: number; segmentType: string; startEpochMs: number; endEpochMs: number }>;
      }>(baseUrl, '/api/schedule/today');
      const futureSlot = sched.data.availableSlots.find(
        (s) => s.endEpochMs > Date.now() + 60_000,
      );
      assert.ok(futureSlot, 'Debe existir un turno disponible futuro en el ciclo actual');
      const resvRes = await apiJson<{ ok: boolean }>(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok-phone',
        body: { cycleId: sched.data.cycleId, segmentNumber: futureSlot.segmentNumber },
      });
      assert.equal(resvRes.status, 200);

      const cmtRes = await apiJson<{ ok: boolean }>(baseUrl, '/api/comments', {
        method: 'POST',
        token: 'tok-phone',
        body: { videoId: 'vid_public_demo', text: 'Excelente transmisión desde teléfono!' },
      });
      assert.equal(cmtRes.status, 200);

      // Delete Phone Auth account -> must delete outgoing follow edge & decrement target followersCount to 0
      const delRes = await apiJson<{ ok: boolean; status: string; fullyDeleted: boolean }>(
        baseUrl,
        '/api/account/delete',
        {
          method: 'DELETE',
          token: 'tok-phone',
        },
      );
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.fullyDeleted, true);
      assert.deepEqual(instance.db.getFollowedTargetsByUid('uid_phone_1'), []);
      assert.equal(identityAdapter.firestoreFollowers.get('uid_target_2')?.has('uid_phone_1'), false);
      assert.equal(identityAdapter.firestoreUsers.get('uid_target_2')?.followersCount, 0);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }

    // Verify UserScopedFirebaseRestCleaner atomic :commit unfollow fallback
    const docs = new Map<string, Record<string, { stringValue?: string; integerValue?: string }>>([
      ['users/uid_target_2', { username: { stringValue: 'target_channel' }, followersCount: { integerValue: '3' } }],
      ['users/uid_target_2/followers/uid_phone_1', { followerId: { stringValue: 'uid_phone_1' } }],
    ]);
    let sawRequestTimeTransform = false;
    const restStub = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const prefix = '/projects/telltv-138e6/databases/(default)/documents';
      if (req.method === 'POST' && reqUrl.pathname === `${prefix}:commit`) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          writes: Array<{
            delete?: string;
            update?: { name: string; fields?: Record<string, { integerValue?: string }> };
            updateTransforms?: Array<{ fieldPath: string; setToServerValue: string }>;
          }>;
        };
        for (const w of body.writes) {
          if (w.delete) {
            const rel = w.delete.slice(w.delete.indexOf('/documents/') + '/documents/'.length);
            docs.delete(rel);
          }
          if (w.update) {
            const rel = w.update.name.slice(w.update.name.indexOf('/documents/') + '/documents/'.length);
            if (w.updateTransforms?.some((t) => t.fieldPath === 'updatedAt' && t.setToServerValue === 'REQUEST_TIME')) {
              sawRequestTimeTransform = true;
            }
            const cur = docs.get(rel) || {};
            docs.set(rel, { ...cur, ...(w.update.fields || {}) });
          }
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ writeResults: [{}, {}] }));
        return;
      }
      if (req.method === 'GET' && reqUrl.pathname.startsWith(`${prefix}/`)) {
        const rel = reqUrl.pathname.slice(prefix.length + 1);
        const d = docs.get(rel);
        if (!d) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ name: `${prefix.slice(1)}/${rel}`, fields: d }));
        return;
      }
      res.statusCode = 404;
      res.end();
    });
    await new Promise<void>((resolve) => restStub.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = restStub.address();
    assert.ok(stubAddr && typeof stubAddr === 'object');
    try {
      const cleaner = new UserScopedFirebaseRestCleaner({
        projectId: 'telltv-138e6',
        apiKey: 'fake-key',
        storageBucket: 'telltv-138e6.firebasestorage.app',
        firestoreBaseUrl: `http://127.0.0.1:${stubAddr.port}`,
      });
      await cleaner.unfollowTargetAndDecrementCount('uid_phone_1', 'uid_target_2', 'tok-phone');
      assert.equal(docs.has('users/uid_target_2/followers/uid_phone_1'), false);
      assert.equal(docs.get('users/uid_target_2')?.followersCount?.integerValue, '2');
      assert.equal(sawRequestTimeTransform, true);
    } finally {
      await new Promise<void>((r) => restStub.close(() => r()));
    }
  });

  it('Módulo 2: Valida magic bytes en avatares, purga el avatar anterior sustituido y protege archivos compartidos', async () => {
    const tokens = new Map<string, VerifiedFirebaseUser>([
      [
        'tok-u1',
        {
          uid: 'uid_av_1',
          email: 'av1@telltv.test',
          emailVerified: true,
          signInProvider: 'password',
          providerIds: ['password'],
        },
      ],
      [
        'tok-u2',
        {
          uid: 'uid_av_2',
          email: 'av2@telltv.test',
          emailVerified: true,
          signInProvider: 'password',
          providerIds: ['password'],
        },
      ],
    ]);

    const testRoot = path.join(tmpDir, 'mod2');
    const uploadsDir = path.join(testRoot, 'uploads');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir,
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new MemoryStorageAdapter(),
      identityAdapter: new StatefulIdentityAdapter(),
      verifyTokenOverride: async (tok) => {
        const u = tokens.get(tok);
        if (!u) throw new Error('Invalid token');
        return u;
      },
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttp(instance.app);

    try {
      // 1. Fake .jpg containing plain text must be rejected (400) and NOT left on disk
      const fakeForm = new FormData();
      fakeForm.append('kind', 'avatar');
      fakeForm.append('file', new Blob([Buffer.from('not-an-image-payload')], { type: 'image/jpeg' }), 'fake.jpg');
      const fakeResp = await fetch(`${baseUrl}/api/media/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-u1' },
        body: fakeForm,
      });
      assert.equal(fakeResp.status, 400);
      assert.equal(
        fs.readdirSync(uploadsDir).filter((n) => n !== 'partials' && n !== 'hls').length,
        0,
        'Archivo falso no debe quedar en disco',
      );

      // 2. Upload real JPEG header & PNG header avatars
      const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
      const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]);

      const f1 = new FormData();
      f1.append('kind', 'avatar');
      f1.append('file', new Blob([jpegBytes], { type: 'image/jpeg' }), 'a1.jpg');
      const r1 = await fetch(`${baseUrl}/api/media/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-u1' },
        body: f1,
      });
      assert.equal(r1.status, 200);
      const j1 = (await r1.json()) as { mediaUrl: string; mimeType: string };
      assert.equal(j1.mimeType, 'image/jpeg');

      const f2 = new FormData();
      f2.append('kind', 'avatar');
      f2.append('file', new Blob([pngBytes], { type: 'image/png' }), 'a2.png');
      const r2 = await fetch(`${baseUrl}/api/media/upload`, {
        method: 'POST',
        headers: { Authorization: 'Bearer tok-u1' },
        body: f2,
      });
      assert.equal(r2.status, 200);
      const j2 = (await r2.json()) as { mediaUrl: string; mimeType: string };
      assert.equal(j2.mimeType, 'image/png');

      // Sync avatar 1 -> then swap to avatar 2 -> avatar 1 must be purged automatically
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok-u1',
        body: { username: 'avatar_user1', photoUrl: j1.mediaUrl },
      });
      const av1File = path.basename(decodeURIComponent(j1.mediaUrl));
      assert.equal(fs.existsSync(path.join(uploadsDir, av1File)), true);

      const swapRes = await apiJson<{ ok: boolean; previousPhotoPurged: boolean }>(
        baseUrl,
        '/api/auth/sync-index',
        {
          method: 'POST',
          token: 'tok-u1',
          body: { username: 'avatar_user1', photoUrl: j2.mediaUrl },
        },
      );
      assert.equal(swapRes.status, 200);
      assert.equal(swapRes.data.previousPhotoPurged, true);
      assert.equal(fs.existsSync(path.join(uploadsDir, av1File)), false);

      // Shared URL protection: if user2 also points to j2.mediaUrl, updating user1 does NOT delete j2
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok-u2',
        body: { username: 'avatar_user2', photoUrl: j2.mediaUrl },
      });
      const sharedSwap = await apiJson<{ ok: boolean; previousPhotoPurged: boolean }>(
        baseUrl,
        '/api/auth/sync-index',
        {
          method: 'POST',
          token: 'tok-u1',
          body: { username: 'avatar_user1', photoUrl: '' },
        },
      );
      assert.equal(sharedSwap.status, 200);
      assert.equal(sharedSwap.data.previousPhotoPurged, false);
      const av2File = path.basename(decodeURIComponent(j2.mediaUrl));
      assert.equal(fs.existsSync(path.join(uploadsDir, av2File)), true);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Módulo 3: Diagnóstico detecta anomalías + discrepancia financiera y reparación segura limpia residuos sin alterar wallets ni token_ledger', async () => {
    const tokens = new Map<string, VerifiedFirebaseUser>([
      [
        'tok-admin',
        {
          uid: 'uid_admin',
          email: 'delaguila2997@gmail.com',
          emailVerified: true,
          signInProvider: 'password',
          providerIds: ['password'],
        },
      ],
      [
        'tok-user',
        {
          uid: 'uid_regular',
          email: 'user@telltv.test',
          emailVerified: true,
          signInProvider: 'password',
          providerIds: ['password'],
        },
      ],
    ]);

    const testRoot = path.join(tmpDir, 'mod3');
    const uploadsDir = path.join(testRoot, 'uploads');
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir,
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter: new MemoryStorageAdapter(),
      identityAdapter: new StatefulIdentityAdapter(),
      verifyTokenOverride: async (tok) => {
        const u = tokens.get(tok);
        if (!u) throw new Error('Invalid token');
        return u;
      },
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttp(instance.app);

    try {
      // Non-admin must receive 403
      const denied = await apiJson(baseUrl, '/api/creator/diagnostics', { token: 'tok-user' });
      assert.equal(denied.status, 403);

      // Seed safe-repairable + intervention issues directly in SQLite & disk
      const oldTimeMs = Date.now() - 2 * 60 * 60 * 1000;
      const oldIso = new Date(oldTimeMs).toISOString();

      // 1) Expired OTP
      instance.db.db
        .prepare(
          'INSERT INTO recovery_otps (target, otp_hash, salt, method, email, expires_at_ms, attempts, used) VALUES (?, ?, ?, ?, ?, ?, 0, 0)',
        )
        .run('expired@telltv.test', 'hash', 'salt', 'email', 'expired@telltv.test', Date.now() - 60_000);

      // 2) Stale upload session (>6h) + orphan .part file (aged)
      const partFile = path.join(uploadsDir, 'partials', 'orphan.part');
      fs.writeFileSync(partFile, 'partial-bytes');
      fs.utimesSync(partFile, new Date(oldTimeMs), new Date(oldTimeMs));
      instance.db.db
        .prepare(
          `INSERT INTO upload_sessions
           (upload_id, uid, reservation_id, cycle_id, segment_type, file_name, mime_type, file_fingerprint, total_bytes, received_bytes, duration_seconds, part_path, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'in_progress', ?, ?)`,
        )
        .run(
          'upl_stale_1',
          'uid_regular',
          'resv_none',
          '2026-01-01',
          'free',
          'v.mp4',
          'video/mp4',
          'fp1',
          1000,
          100,
          10,
          path.join(uploadsDir, 'partials', 'stale.part'),
          new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(),
          new Date(Date.now() - 8 * 60 * 60 * 1000).toISOString(),
        );

      // 3) Aged orphan local file
      const orphanFile = path.join(uploadsDir, 'orphan_local_video.mp4');
      fs.writeFileSync(orphanFile, 'orphan-video');
      fs.utimesSync(orphanFile, new Date(oldTimeMs), new Date(oldTimeMs));

      // 4) Deleted account PII leak (auth_index + unredacted payment_intent)
      instance.db.recordDeletedAccountTombstone({
        uid: 'uid_deleted_leak',
        emailHash: 'deadbeef1234',
        status: 'completed',
        requestedBy: 'uid_deleted_leak',
        steps: { sqlite_personal: 'completed' },
        attempts: 1,
        maxAttempts: 12,
        nextRetryAtMs: 0,
        requestedAt: oldIso,
      });
      instance.db.upsertAuthIndex({
        uid: 'uid_deleted_leak',
        username: 'leaked_name',
        channelName: 'channelleaked_name',
        email: 'leaked@telltv.test',
        status: 'active',
        updatedAt: oldIso,
      });
      instance.db.upsertPaymentIntent({
        id: 'pay_leak_1',
        uid: 'uid_deleted_leak',
        email: 'leaked@telltv.test',
        provider: 'recurrente',
        amountUsd: 7,
        currency: 'USD',
        quantity: 1,
        status: 'paid',
        recurrenteCheckoutId: 'ch_leak',
        idempotencyKey: 'idem_leak',
        env: 'sandbox',
        createdAt: oldIso,
        updatedAt: oldIso,
      });

      // 5) Healthy wallet (2 == ledger +2) AND tampered wallet mismatch (99 != ledger +1)
      const wHealthy = instance.db.getOrCreateWallet('uid_regular', 'sandbox');
      wHealthy.balance = 2;
      wHealthy.sandboxBalance = 2;
      instance.db.saveWallet(wHealthy, 'sandbox');
      instance.db.insertLedger({
        id: 'led_ok_1',
        uid: 'uid_regular',
        type: 'purchase',
        delta: 2,
        balanceAfter: 2,
        referenceId: 'pay_ok_1',
        reason: 'Compra válida',
        actorUid: 'system:recurrente',
        env: 'sandbox',
        createdAt: oldIso,
      });

      const wTampered = instance.db.getOrCreateWallet('uid_tampered', 'sandbox');
      wTampered.balance = 99;
      wTampered.sandboxBalance = 99;
      instance.db.saveWallet(wTampered, 'sandbox');
      instance.db.insertLedger({
        id: 'led_tampered_1',
        uid: 'uid_tampered',
        type: 'purchase',
        delta: 1,
        balanceAfter: 1,
        referenceId: 'pay_tamp_1',
        reason: 'Compra original',
        actorUid: 'system:recurrente',
        env: 'sandbox',
        createdAt: oldIso,
      });

      // 6) Permanent failure in queue -> classified as "Requiere intervención"
      const failedQ = instance.db.enqueueSystemDeletion({
        uid: 'uid_perm_fail',
        targetSystem: 'firebase_auth',
        targetRef: 'uid_perm_fail',
      });
      instance.db.scheduleSystemDeletionRetry(failedQ.id, 12, Date.now(), 'IAM missing', true);

      // Run Diagnostics Scan
      const scan = await apiJson<{
        ok: boolean;
        report: {
          overallStatus: string;
          issues: Array<{ code: string; safeRepairable: boolean; requiresIntervention: boolean }>;
          queues: { requiresIntervention: number };
        };
      }>(baseUrl, '/api/creator/diagnostics', { token: 'tok-admin' });
      assert.equal(scan.status, 200);
      assert.equal(scan.data.report.overallStatus, 'critical');
      assert.equal(scan.data.report.queues.requiresIntervention >= 1, true);
      const codes = new Set(scan.data.report.issues.map((i) => i.code));
      assert.equal(codes.has('expired_otp_leftover'), true);
      assert.equal(codes.has('stale_upload_session'), true);
      assert.equal(codes.has('orphan_partial_file'), true);
      assert.equal(codes.has('orphan_local_media'), true);
      assert.equal(codes.has('deleted_account_pii_leak'), true);
      assert.equal(codes.has('wallet_ledger_mismatch'), true);
      assert.equal(codes.has('permanent_deletion_failure'), true);

      // Run Safe Auto-Repair
      const rep = await apiJson<{
        ok: boolean;
        repair: {
          actionsApplied: {
            purgedExpiredOtps: number;
            abortedStaleUploadSessions: number;
            removedOrphanPartials: number;
            cleanedDeletedAccountLeaks: number;
          };
          after: {
            issues: Array<{ code: string }>;
          };
        };
      }>(baseUrl, '/api/creator/diagnostics/repair', {
        method: 'POST',
        token: 'tok-admin',
        body: { probeExternal: false },
      });
      assert.equal(rep.status, 200);
      assert.equal(rep.data.repair.actionsApplied.purgedExpiredOtps >= 1, true);
      assert.equal(rep.data.repair.actionsApplied.abortedStaleUploadSessions >= 1, true);
      assert.equal(rep.data.repair.actionsApplied.removedOrphanPartials >= 1, true);
      assert.equal(rep.data.repair.actionsApplied.cleanedDeletedAccountLeaks >= 1, true);

      // Safe leftovers are gone
      assert.equal(fs.existsSync(partFile), false);
      assert.equal(fs.existsSync(orphanFile), false);
      assert.equal(instance.db.getAuthByUid('uid_deleted_leak'), null);
      const redactedPay = instance.db.getPaymentsByUid('uid_deleted_leak', 5)[0];
      assert.match(redactedPay.email, /^redacted_.*@deleted\.local$/);

      // Financial records & tampered alert NEVER silently modified; incident created
      assert.equal(instance.db.getOrCreateWallet('uid_regular', 'sandbox').balance, 2);
      assert.equal(instance.db.getOrCreateWallet('uid_tampered', 'sandbox').balance, 99);
      const remainingCodes = new Set(rep.data.repair.after.issues.map((i) => i.code));
      assert.equal(remainingCodes.has('wallet_ledger_mismatch'), true);
      assert.equal(remainingCodes.has('permanent_deletion_failure'), true);
      assert.equal(remainingCodes.has('orphan_local_media'), false);
      assert.equal(remainingCodes.has('deleted_account_pii_leak'), false);
      assert.equal(
        instance.db
          .getAllIncidents(20)
          .some((inc) => inc.title === 'Anomalías que requieren intervención manual'),
        true,
      );
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
