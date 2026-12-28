import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { createTellTvApp } from '../server.ts';
import {
  FirebaseAdminIdentityAdapter,
  UserScopedFirebaseRestCleaner,
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
} from '../server-storage.ts';

function readFirebaseClientConfig(): { projectId: string; apiKey: string; storageBucket: string } {
  const raw = fs.readFileSync(path.resolve(process.cwd(), 'firebase-applet-config.json'), 'utf8');
  const parsed = JSON.parse(raw) as {
    projectId: string;
    apiKey: string;
    storageBucket?: string;
  };
  return {
    projectId: parsed.projectId,
    apiKey: parsed.apiKey,
    storageBucket: parsed.storageBucket || `${parsed.projectId}.firebasestorage.app`,
  };
}

async function signInWithEmulatorPassword(
  email: string,
  password: string,
  apiKey: string,
): Promise<{ idToken: string; localId: string }> {
  const emu = process.env.FIREBASE_AUTH_EMULATOR_HOST;
  assert.ok(emu, 'FIREBASE_AUTH_EMULATOR_HOST debe estar definido para esta suite.');
  const resp = await fetch(
    `http://${emu}/identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(
      apiKey,
    )}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email, password, returnSecureToken: true }),
    },
  );
  const body = (await resp.json()) as { idToken?: string; localId?: string; error?: unknown };
  assert.equal(resp.ok, true, `Sign-in falló en Auth Emulator: ${JSON.stringify(body)}`);
  assert.ok(body.idToken && body.localId);
  return { idToken: body.idToken, localId: body.localId };
}

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();
  public failDeleteRemaining = 0;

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
    if (this.failDeleteRemaining > 0) {
      this.failDeleteRemaining -= 1;
      throw new Error('Simulated Storage temporary outage');
    }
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

/**
 * Uses REAL FirebaseAdminIdentityAdapter for Firebase Authentication (against Firebase Auth Emulator)
 * and a stateful Firestore tree store simulating >200 notifications pagination, subcollections,
 * usernames, videos, comments, and multi-user isolation.
 */
class EmulatorHybridIdentityAdapter implements AccountIdentityAdapter {
  private readonly realAuthAdapter: FirebaseAdminIdentityAdapter;
  public failAuthRemaining = 0;
  public failFirestoreRemaining = 0;

  public firestoreUsers = new Map<string, { username: string; status: string }>();
  public firestorePrivate = new Map<string, Record<string, unknown>>();
  public firestoreFollowers = new Map<string, Set<string>>();
  public firestoreUsernames = new Map<string, string>(); // username -> uid
  public firestoreRootNotifications = new Map<string, string[]>(); // uid -> notifIds
  public firestoreSubNotifications = new Map<string, string[]>(); // uid -> notifIds
  public firestoreVideos = new Map<string, { ownerId: string; storagePath: string }>();
  public firestoreComments = new Map<string, { authorId: string }>();
  public firestoreReports = new Map<string, { reporterId: string }>();

  constructor(projectId: string, bucketName: string) {
    this.realAuthAdapter = new FirebaseAdminIdentityAdapter(projectId, bucketName);
  }

  public seedFirestoreProfile(uid: string, username: string, notifCount = 3): void {
    const cleanUsername = username.trim().toLowerCase();
    this.firestoreUsers.set(uid, { username: cleanUsername, status: 'active' });
    this.firestorePrivate.set(uid, { email: `${cleanUsername}@example.com`, fullName: cleanUsername });
    this.firestoreFollowers.set(uid, new Set(['follower_a', 'follower_b']));
    this.firestoreUsernames.set(cleanUsername, uid);
    this.firestoreRootNotifications.set(
      uid,
      Array.from({ length: notifCount }, (_, idx) => `${uid}_root_n_${idx}`),
    );
    this.firestoreSubNotifications.set(
      uid,
      Array.from({ length: Math.min(25, notifCount) }, (_, idx) => `${uid}_sub_n_${idx}`),
    );
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    if (this.failAuthRemaining > 0) {
      this.failAuthRemaining -= 1;
      throw new Error('Simulated Firebase Auth transient outage');
    }
    await this.realAuthAdapter.deleteAuthUser(uid);
  }

  public async authUserExists(uid: string): Promise<boolean> {
    return this.realAuthAdapter.authUserExists(uid);
  }

  public async deleteFirestoreUserTree(uid: string, knownUsername?: string): Promise<void> {
    if (this.failFirestoreRemaining > 0) {
      this.failFirestoreRemaining -= 1;
      throw new Error('Simulated Firestore tree outage');
    }
    const uname = knownUsername || this.firestoreUsers.get(uid)?.username;
    if (uname && this.firestoreUsernames.get(uname) === uid) {
      this.firestoreUsernames.delete(uname);
    }
    for (const [k, owner] of Array.from(this.firestoreUsernames.entries())) {
      if (owner === uid) this.firestoreUsernames.delete(k);
    }
    this.firestorePrivate.delete(uid);
    this.firestoreFollowers.delete(uid);
    this.firestoreSubNotifications.delete(uid);
    for (const [vid, v] of Array.from(this.firestoreVideos.entries())) {
      if (v.ownerId === uid) this.firestoreVideos.delete(vid);
    }
    for (const [cid, c] of Array.from(this.firestoreComments.entries())) {
      if (c.authorId === uid) this.firestoreComments.delete(cid);
    }
    for (const [rid, r] of Array.from(this.firestoreReports.entries())) {
      if (r.reporterId === uid) this.firestoreReports.delete(rid);
    }
    this.firestoreUsers.delete(uid);
  }

  public async firestoreUserExists(uid: string): Promise<boolean> {
    const hasVideo = Array.from(this.firestoreVideos.values()).some((v) => v.ownerId === uid);
    const hasUsername = Array.from(this.firestoreUsernames.values()).some((u) => u === uid);
    return (
      this.firestoreUsers.has(uid) ||
      this.firestorePrivate.has(uid) ||
      (this.firestoreFollowers.get(uid)?.size ?? 0) > 0 ||
      (this.firestoreSubNotifications.get(uid)?.length ?? 0) > 0 ||
      hasVideo ||
      hasUsername
    );
  }

  public async deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void> {
    if (this.failFirestoreRemaining > 0) {
      this.failFirestoreRemaining -= 1;
      throw new Error('Simulated Firestore username outage');
    }
    const clean = username.trim().toLowerCase();
    const cur = this.firestoreUsernames.get(clean);
    if (!cur) return;
    if (expectedOwnerUid && cur !== expectedOwnerUid) return;
    this.firestoreUsernames.delete(clean);
  }

  public async firestoreUsernameExists(username: string, expectedOwnerUid?: string): Promise<boolean> {
    const clean = username.trim().toLowerCase();
    const cur = this.firestoreUsernames.get(clean);
    if (!cur) return false;
    if (expectedOwnerUid && cur !== expectedOwnerUid) return false;
    return true;
  }

  public async deleteFirestoreNotifications(uid: string): Promise<void> {
    if (this.failFirestoreRemaining > 0) {
      this.failFirestoreRemaining -= 1;
      throw new Error('Simulated Firestore notifications outage');
    }
    // Simulate batch deletion of >200 notifications in chunks of 100
    const rootList = this.firestoreRootNotifications.get(uid) || [];
    while (rootList.length > 0) {
      rootList.splice(0, 100);
    }
    this.firestoreRootNotifications.delete(uid);
    this.firestoreSubNotifications.delete(uid);
  }

  public async firestoreNotificationsExist(uid: string): Promise<boolean> {
    return (
      (this.firestoreRootNotifications.get(uid)?.length ?? 0) > 0 ||
      (this.firestoreSubNotifications.get(uid)?.length ?? 0) > 0
    );
  }
}

async function startHttpApp(app: import('express').Express): Promise<{ server: http.Server; baseUrl: string }> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  route: string,
  options: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['Content-Type'] = 'application/json';

  const resp = await fetch(`${baseUrl}${route}`, {
    method: options.method || 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });
  const text = await resp.text();
  let data: unknown = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  return { status: resp.status, data: data as T };
}

describe('TELL TV — Real Firebase Auth Emulator Account Deletion Integration Suite', () => {
  let tmpDir = '';
  const fbCfg = readFirebaseClientConfig();

  before(() => {
    assert.ok(
      process.env.FIREBASE_AUTH_EMULATOR_HOST,
      'Esta suite debe ejecutarse dentro de `firebase emulators:exec --only auth`.',
    );
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-auth-emu-'));
    if (getApps().length === 0) {
      initializeApp({
        projectId: fbCfg.projectId,
        storageBucket: fbCfg.storageBucket,
      });
    }
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('Escenarios A-E: bloquea sesión antigua (428 sin borrar nada), bloquea UID spoofing (403), elimina realmente en Auth Emulator + Firestore + Storage + SQLite preservando a otro usuario e idempotencia', async () => {
    const adminAuth = getAuth(getApp());
    const user1Email = 'del_emu_user1@telltv.test';
    const user2Email = 'keep_emu_user2@telltv.test';
    const password = 'TellTvSecure!2026';

    const user1Record = await adminAuth.createUser({
      email: user1Email,
      password,
      emailVerified: true,
      displayName: 'Usuario Uno',
    });
    const user2Record = await adminAuth.createUser({
      email: user2Email,
      password,
      emailVerified: true,
      displayName: 'Usuario Dos',
    });

    const user1SignIn = await signInWithEmulatorPassword(user1Email, password, fbCfg.apiKey);
    const user2SignIn = await signInWithEmulatorPassword(user2Email, password, fbCfg.apiKey);
    assert.equal(user1SignIn.localId, user1Record.uid);
    assert.equal(user2SignIn.localId, user2Record.uid);

    const testRoot = path.join(tmpDir, 'full_flow');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new EmulatorHybridIdentityAdapter(fbCfg.projectId, fbCfg.storageBucket);

    // Seed Firestore + Storage for both users (including >220 notifications to test pagination)
    identityAdapter.seedFirestoreProfile(user1Record.uid, 'usuario_uno', 225);
    identityAdapter.seedFirestoreProfile(user2Record.uid, 'usuario_dos', 12);
    identityAdapter.firestoreVideos.set('vid_u1', {
      ownerId: user1Record.uid,
      storagePath: `videos/${user1Record.uid}/vid_u1.mp4`,
    });
    identityAdapter.firestoreVideos.set('vid_u2', {
      ownerId: user2Record.uid,
      storagePath: `videos/${user2Record.uid}/vid_u2.mp4`,
    });
    identityAdapter.firestoreComments.set('com_u1', { authorId: user1Record.uid });
    identityAdapter.firestoreComments.set('com_u2', { authorId: user2Record.uid });
    storageAdapter.putObject(`videos/${user1Record.uid}/vid_u1.mp4`, Buffer.from('u1-video'), {
      ownerId: user1Record.uid,
    });
    storageAdapter.putObject(`uploads/${user1Record.uid}/avatar.jpg`, Buffer.from('u1-avatar'), {
      ownerId: user1Record.uid,
    });
    storageAdapter.putObject(`videos/${user2Record.uid}/vid_u2.mp4`, Buffer.from('u2-video'), {
      ownerId: user2Record.uid,
    });

    // 1. Test stale-session rejection (428 REQUIRES_RECENT_LOGIN) using recentAuthWindowSeconds: -1
    const staleAppInstance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      recentAuthWindowSeconds: -1, // Forces auth_time to fail recent check immediately
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const staleHttp = await startHttpApp(staleAppInstance.app);
    try {
      await apiJson(staleHttp.baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: user1SignIn.idToken,
        body: { username: 'usuario_uno', fullName: 'Usuario Uno' },
      });
      await apiJson(staleHttp.baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: user2SignIn.idToken,
        body: { username: 'usuario_dos', fullName: 'Usuario Dos' },
      });

      const staleRes = await apiJson<{
        ok: boolean;
        code?: string;
        requiresRecentLogin?: boolean;
        signInProvider?: string;
      }>(staleHttp.baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: user1SignIn.idToken,
      });
      assert.equal(staleRes.status, 428);
      assert.equal(staleRes.data.ok, false);
      assert.equal(staleRes.data.code, 'REQUIRES_RECENT_LOGIN');
      assert.equal(staleRes.data.requiresRecentLogin, true);
      assert.equal(staleRes.data.signInProvider, 'password');

      // Verify NOTHING was deleted after 428 rejection
      assert.equal(await identityAdapter.authUserExists(user1Record.uid), true);
      assert.equal(await identityAdapter.firestoreUserExists(user1Record.uid), true);
      assert.equal(await storageAdapter.objectExists(`videos/${user1Record.uid}/vid_u1.mp4`), true);
      assert.equal(staleAppInstance.db.getAuthByUid(user1Record.uid)?.username, 'usuario_uno');
      assert.equal(staleAppInstance.db.getDeletedAccount(user1Record.uid), null);
    } finally {
      staleAppInstance.stopTimers();
      await new Promise<void>((r) => staleHttp.server.close(() => r()));
    }

    // 2. Test normal recent-auth window (300s): UID spoofing (403) + real full deletion + multi-user isolation + idempotency
    const freshAppInstance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      recentAuthWindowSeconds: 300,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const freshHttp = await startHttpApp(freshAppInstance.app);
    try {
      // Fresh re-sign-in simulates user reauthentication
      const freshUser1 = await signInWithEmulatorPassword(user1Email, password, fbCfg.apiKey);

      // 2a. UID mismatch must be rejected with 403
      const spoofRes = await apiJson<{ ok: boolean; code?: string }>(
        freshHttp.baseUrl,
        '/api/account/delete',
        {
          method: 'DELETE',
          token: freshUser1.idToken,
          body: { uid: user2Record.uid },
        },
      );
      assert.equal(spoofRes.status, 403);
      assert.equal(spoofRes.data.code, 'UID_MISMATCH');
      assert.equal(await identityAdapter.authUserExists(user2Record.uid), true);

      // 2b. Real DELETE /api/account/delete
      const delRes = await apiJson<{
        ok: boolean;
        status: string;
        fullyDeleted: boolean;
        pendingSystems: string[];
        releasedIdentifiers: { username: string | null };
      }>(freshHttp.baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: freshUser1.idToken,
        body: { uid: user1Record.uid, username: 'usuario_uno' },
      });

      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.ok, true);
      assert.equal(delRes.data.status, 'completed');
      assert.equal(delRes.data.fullyDeleted, true);
      assert.deepEqual(delRes.data.pendingSystems, []);
      assert.equal(delRes.data.releasedIdentifiers.username, 'usuario_uno');

      // Verify REAL deletion in Firebase Auth Emulator
      await assert.rejects(
        () => adminAuth.getUser(user1Record.uid),
        (err: { code?: string }) => err?.code === 'auth/user-not-found',
      );
      const listResult = await adminAuth.listUsers(100);
      assert.equal(
        listResult.users.some((u) => u.uid === user1Record.uid || u.email === user1Email),
        false,
      );

      // Verify Firestore, Storage, and SQLite cleaned for user1
      assert.equal(await identityAdapter.firestoreUserExists(user1Record.uid), false);
      assert.equal(await identityAdapter.firestoreUsernameExists('usuario_uno'), false);
      assert.equal(await identityAdapter.firestoreNotificationsExist(user1Record.uid), false);
      assert.equal(identityAdapter.firestoreComments.has('com_u1'), false);
      assert.equal(await storageAdapter.objectExists(`videos/${user1Record.uid}/vid_u1.mp4`), false);
      assert.equal(await storageAdapter.objectExists(`uploads/${user1Record.uid}/avatar.jpg`), false);
      assert.equal(freshAppInstance.db.getAuthByUid(user1Record.uid), null);

      // Verify user2 (innocent neighbor) is 100% untouched across Auth Emulator, Firestore, Storage, SQLite
      const keptAuth = await adminAuth.getUser(user2Record.uid);
      assert.equal(keptAuth.email, user2Email);
      assert.equal(await identityAdapter.firestoreUserExists(user2Record.uid), true);
      assert.equal(await identityAdapter.firestoreUsernameExists('usuario_dos', user2Record.uid), true);
      assert.equal(await identityAdapter.firestoreNotificationsExist(user2Record.uid), true);
      assert.equal(identityAdapter.firestoreComments.has('com_u2'), true);
      assert.equal(await storageAdapter.objectExists(`videos/${user2Record.uid}/vid_u2.mp4`), true);
      assert.equal(freshAppInstance.db.getAuthByUid(user2Record.uid)?.username, 'usuario_dos');

      // Verify idempotency of FirebaseAdminIdentityAdapter.deleteAuthUser when auth/user-not-found
      const rawAdapter = new FirebaseAdminIdentityAdapter(fbCfg.projectId, fbCfg.storageBucket);
      await rawAdapter.deleteAuthUser(user1Record.uid); // Must NOT throw
      assert.equal(await rawAdapter.authUserExists(user1Record.uid), false);
    } finally {
      freshAppInstance.stopTimers();
      await new Promise<void>((r) => freshHttp.server.close(() => r()));
    }
  });

  it('Escenario F: fallo parcial en Auth/Firestore reporta pendingSystems honesto, /api/account/pending-deletion lo detecta y el reintento completa todo', async () => {
    const adminAuth = getAuth(getApp());
    const email = 'partial_emu_user@telltv.test';
    const password = 'TellTvPartial!2026';
    const userRecord = await adminAuth.createUser({
      email,
      password,
      emailVerified: true,
    });
    const signIn = await signInWithEmulatorPassword(email, password, fbCfg.apiKey);

    const testRoot = path.join(tmpDir, 'partial_recovery');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new EmulatorHybridIdentityAdapter(fbCfg.projectId, fbCfg.storageBucket);
    identityAdapter.seedFirestoreProfile(userRecord.uid, 'usuario_parcial', 5);

    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      recentAuthWindowSeconds: 300,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);
    try {
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: signIn.idToken,
        body: { username: 'usuario_parcial', fullName: 'Usuario Parcial' },
      });

      // Inject temporary outage in Auth & Firestore private/notifications
      identityAdapter.failAuthRemaining = 1;
      identityAdapter.failFirestoreRemaining = 2; // user tree + private

      const firstAttempt = await apiJson<{
        ok: boolean;
        status: string;
        fullyDeleted: boolean;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: signIn.idToken,
        body: { username: 'usuario_parcial' },
      });

      assert.equal(firstAttempt.status, 200);
      assert.equal(firstAttempt.data.status, 'partial_retrying');
      assert.equal(firstAttempt.data.fullyDeleted, false);
      assert.equal(firstAttempt.data.pendingSystems.includes('firebase_auth'), true);
      assert.equal(firstAttempt.data.pendingSystems.includes('firestore_user'), true);

      // Account still exists in Auth Emulator, so user can still log in and hit /api/account/pending-deletion
      assert.equal(await identityAdapter.authUserExists(userRecord.uid), true);
      const pendingStatus = await apiJson<{
        ok: boolean;
        pending: boolean;
        status: string;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/pending-deletion', {
        method: 'GET',
        token: signIn.idToken,
      });
      assert.equal(pendingStatus.status, 200);
      assert.equal(pendingStatus.data.pending, true);
      assert.equal(pendingStatus.data.status, 'partial_retrying');
      assert.equal(pendingStatus.data.pendingSystems.includes('firebase_auth'), true);

      // Clear backoff window and retry via POST /api/account/delete (with fresh token)
      const freshSignIn = await signInWithEmulatorPassword(email, password, fbCfg.apiKey);
      const retryAttempt = await apiJson<{
        ok: boolean;
        status: string;
        fullyDeleted: boolean;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/delete', {
        method: 'POST',
        token: freshSignIn.idToken,
        body: { username: 'usuario_parcial' },
      });
      assert.equal(retryAttempt.status, 200);
      assert.equal(retryAttempt.data.status, 'completed');
      assert.equal(retryAttempt.data.fullyDeleted, true);
      assert.deepEqual(retryAttempt.data.pendingSystems, []);
      assert.equal(await identityAdapter.authUserExists(userRecord.uid), false);
      assert.equal(await identityAdapter.firestoreUserExists(userRecord.uid), false);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Escenario G: UserScopedFirebaseRestCleaner elimina Auth real en Emulator y Firestore/Storage vía REST fallback con verificación', async () => {
    const adminAuth = getAuth(getApp());
    const email = 'rest_fallback_emu@telltv.test';
    const password = 'TellTvRest!2026';
    const userRecord = await adminAuth.createUser({
      email,
      password,
      emailVerified: true,
    });
    const signIn = await signInWithEmulatorPassword(email, password, fbCfg.apiKey);

    // Local HTTP stub simulating Firestore REST v1 & Storage REST v0 endpoints
    const docs = new Map<string, Record<string, { stringValue?: string }>>([
      [
        `users/${userRecord.uid}`,
        {
          username: { stringValue: 'rest_fallback_user' },
          photoUrl: {
            stringValue: `https://firebasestorage.googleapis.com/v0/b/${fbCfg.storageBucket}/o/uploads%2F${userRecord.uid}%2Favatar.png?alt=media`,
          },
        },
      ],
      ['usernames/rest_fallback_user', { uid: { stringValue: userRecord.uid } }],
      [`users/${userRecord.uid}/private/info`, { email: { stringValue: email } }],
      [`users/${userRecord.uid}/followers/f1`, { followerId: { stringValue: 'f1' } }],
      ['notifications/n1', { userId: { stringValue: userRecord.uid } }],
      [
        'videos/v1',
        {
          ownerId: { stringValue: userRecord.uid },
          storagePath: { stringValue: `videos/${userRecord.uid}/v1.mp4` },
        },
      ],
    ]);
    const storageObjects = new Set<string>([
      `videos/${userRecord.uid}/v1.mp4`,
      `uploads/${userRecord.uid}/avatar.png`,
    ]);

    const stubServer = http.createServer(async (req, res) => {
      const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
      const authHeader = req.headers.authorization || '';
      assert.ok(
        authHeader.includes(signIn.idToken),
        'REST fallback debe enviar el ID token del usuario autenticado.',
      );

      // Storage REST v0: /b/{bucket}/o/{objectPath}
      const storageMatch = reqUrl.pathname.match(/^\/b\/[^/]+\/o\/(.+)$/);
      if (storageMatch) {
        const objectPath = decodeURIComponent(storageMatch[1]);
        if (req.method === 'DELETE') {
          const existed = storageObjects.delete(objectPath);
          res.statusCode = existed ? 204 : 404;
          res.end();
          return;
        }
        if (req.method === 'GET') {
          if (storageObjects.has(objectPath)) {
            res.statusCode = 200;
            res.setHeader('Content-Type', 'application/json');
            res.end(JSON.stringify({ name: objectPath }));
          } else {
            res.statusCode = 404;
            res.end();
          }
          return;
        }
      }

      const docsPrefix = `/projects/${fbCfg.projectId}/databases/(default)/documents`;
      // Firestore :runQuery
      if (req.method === 'POST' && reqUrl.pathname === `${docsPrefix}:runQuery`) {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
          structuredQuery: {
            from: Array<{ collectionId: string }>;
            where: { fieldFilter: { field: { fieldPath: string }; value: { stringValue: string } } };
          };
        };
        const col = body.structuredQuery.from[0].collectionId;
        const field = body.structuredQuery.where.fieldFilter.field.fieldPath;
        const val = body.structuredQuery.where.fieldFilter.value.stringValue;
        const results: Array<{ document: { name: string; fields: Record<string, unknown> } }> = [];
        for (const [docPath, fields] of docs.entries()) {
          if (docPath.startsWith(`${col}/`) && docPath.split('/').length === 2 && fields[field]?.stringValue === val) {
            results.push({ document: { name: `${docsPrefix.slice(1)}/${docPath}`, fields } });
          }
        }
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify(results));
        return;
      }

      if (reqUrl.pathname.startsWith(`${docsPrefix}/`)) {
        const rel = reqUrl.pathname.slice(docsPrefix.length + 1);
        const segments = rel.split('/').filter(Boolean);
        // List subcollection (odd number of segments: users/{uid}/{sub})
        if (req.method === 'GET' && segments.length % 2 === 1) {
          const found = Array.from(docs.entries())
            .filter(([k]) => k.startsWith(`${rel}/`) && k.slice(rel.length + 1).indexOf('/') === -1)
            .map(([k, fields]) => ({ name: `${docsPrefix.slice(1)}/${k}`, fields }));
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ documents: found }));
          return;
        }
        if (req.method === 'GET') {
          const doc = docs.get(rel);
          if (!doc) {
            res.statusCode = 404;
            res.end();
            return;
          }
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ name: `${docsPrefix.slice(1)}/${rel}`, fields: doc }));
          return;
        }
        if (req.method === 'DELETE') {
          docs.delete(rel);
          res.statusCode = 200;
          res.end('{}');
          return;
        }
      }

      res.statusCode = 404;
      res.end();
    });

    await new Promise<void>((resolve) => stubServer.listen(0, '127.0.0.1', () => resolve()));
    const stubAddr = stubServer.address();
    assert.ok(stubAddr && typeof stubAddr === 'object');
    const stubBase = `http://127.0.0.1:${stubAddr.port}`;

    try {
      const cleaner = new UserScopedFirebaseRestCleaner({
        projectId: fbCfg.projectId,
        apiKey: fbCfg.apiKey,
        storageBucket: fbCfg.storageBucket,
        firestoreBaseUrl: stubBase,
        storageBaseUrl: stubBase,
      });

      const discovered = await cleaner.discoverUserResources(userRecord.uid, signIn.idToken);
      assert.equal(discovered.username, 'rest_fallback_user');
      assert.deepEqual(
        discovered.storagePaths.sort(),
        [`uploads/${userRecord.uid}/avatar.png`, `videos/${userRecord.uid}/v1.mp4`],
      );

      for (const sp of discovered.storagePaths) {
        await cleaner.deleteStorageObject(sp, signIn.idToken);
      }
      await cleaner.deleteFirestoreNotifications(userRecord.uid, signIn.idToken);
      await cleaner.deleteFirestoreUserTree(userRecord.uid, signIn.idToken, discovered.username);

      // Lastly delete Auth via real Firebase Auth Emulator accounts:delete + accounts:lookup
      await cleaner.deleteAuthUserAndVerify(userRecord.uid, signIn.idToken);

      assert.equal(docs.size, 0);
      assert.equal(storageObjects.size, 0);
      await assert.rejects(
        () => adminAuth.getUser(userRecord.uid),
        (err: { code?: string }) => err?.code === 'auth/user-not-found',
      );
    } finally {
      await new Promise<void>((r) => stubServer.close(() => r()));
    }
  });
});
