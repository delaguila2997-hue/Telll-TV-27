import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import type {
  AccountIdentityAdapter,
  StorageObjectAdapter,
  StorageObjectMetadata,
} from '../server-storage.ts';
import {
  buildSlotDefinition,
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
} from '../src/shared/schedule.ts';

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
      throw new Error('Simulated Storage disconnection error');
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
    if (this.failDeleteRemaining > 0) {
      this.failDeleteRemaining -= 1;
      throw new Error('Simulated Storage listing disconnection error');
    }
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
  public firestoreUsers = new Map<string, { username: string; status: string }>();
  public firestorePrivate = new Set<string>();
  public firestoreUsernames = new Map<string, string>(); // username -> uid
  public firestoreNotifications = new Map<string, number>(); // uid -> count

  public failAuthRemaining = 0;
  public failFirestoreRemaining = 0;
  public failUsernameDeleteRemaining = 0;

  public seedUser(uid: string, email: string, username: string): void {
    this.authUsers.set(uid, { uid, email });
    this.firestoreUsers.set(uid, { username, status: 'active' });
    this.firestorePrivate.add(uid);
    this.firestoreUsernames.set(username, uid);
    this.firestoreNotifications.set(uid, 2);
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    if (this.failAuthRemaining > 0) {
      this.failAuthRemaining -= 1;
      throw new Error('Simulated Firebase Auth outage');
    }
    this.authUsers.delete(uid);
  }

  public async authUserExists(uid: string): Promise<boolean> {
    return this.authUsers.has(uid);
  }

  public async deleteFirestoreUserTree(uid: string, knownUsername?: string): Promise<void> {
    if (this.failFirestoreRemaining > 0) {
      this.failFirestoreRemaining -= 1;
      throw new Error('Simulated Cloud Firestore outage');
    }
    const userDoc = this.firestoreUsers.get(uid);
    const uname = knownUsername || userDoc?.username;
    if (uname && this.firestoreUsernames.get(uname) === uid) {
      this.firestoreUsernames.delete(uname);
    }
    this.firestoreUsers.delete(uid);
    this.firestorePrivate.delete(uid);
  }

  public async firestoreUserExists(uid: string): Promise<boolean> {
    return this.firestoreUsers.has(uid) || this.firestorePrivate.has(uid);
  }

  public async deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void> {
    if (this.failUsernameDeleteRemaining > 0) {
      this.failUsernameDeleteRemaining -= 1;
      throw new Error('Simulated Firestore username release failure');
    }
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
    if (this.failFirestoreRemaining > 0) {
      this.failFirestoreRemaining -= 1;
      throw new Error('Simulated Firestore notifications outage');
    }
    this.firestoreNotifications.delete(uid);
  }

  public async firestoreNotificationsExist(uid: string): Promise<boolean> {
    return (this.firestoreNotifications.get(uid) || 0) > 0;
  }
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
  options: { method?: string; token?: string; body?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token) headers.Authorization = `Bearer ${options.token}`;
  let body: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(options.body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, { method: options.method || 'GET', headers, body });
  const text = await resp.text();
  return { status: resp.status, data: JSON.parse(text) as T };
}

describe('TELL TV — Complemento Obligatorio: Eliminación Sincronizada, Liberación de Nombres y Turnos Completos', () => {
  let tmpDir = '';
  const webhookSecret = `whsec_${Buffer.from('telltv-complemento-svix-secret-01').toString('base64')}`;

  const tokenUsers: Record<string, VerifiedFirebaseUser> = {
    tok_admin: {
      uid: 'uid_admin',
      email: 'delaguila2997@gmail.com',
      emailVerified: true,
    },
    tok_user1_old: {
      uid: 'uid_user1_old',
      email: 'carlos@example.com',
      emailVerified: true,
    },
    tok_user1_rereg: {
      uid: 'uid_user1_rereg_new',
      email: 'carlos@example.com',
      emailVerified: true,
    },
    tok_user2: {
      uid: 'uid_user2',
      email: 'maria@example.com',
      emailVerified: true,
    },
    tok_retry_user: {
      uid: 'uid_retry_user',
      email: 'retry@example.com',
      emailVerified: true,
    },
  };

  const verifyTokenOverride = async (token: string): Promise<VerifiedFirebaseUser> => {
    const u = tokenUsers[token];
    if (!u) throw new Error('Token inválido');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-comp-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('Parte A (1-7, 9-10): eliminación sincronizada en todos los sistemas, anti-resurrección, anonimización y re-registro en cero', async () => {
    const testRoot = path.join(tmpDir, 'sync_delete_full');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new MockIdentityAdapter();
    const legacyStorePath = path.join(testRoot, 'store.json');
    fs.mkdirSync(testRoot, { recursive: true });
    fs.writeFileSync(
      legacyStorePath,
      JSON.stringify({
        authIndex: {},
        wallets: {},
        reservations: [],
        videos: [],
      }),
      'utf8',
    );

    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath,
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      moderationOverride: async () => ({
        decision: 'clean',
        confidence: 0.99,
        reasons: [],
        summary: 'Aprobado en prueba.',
      }),
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      // 1. Setup user1 with paid token, reservation, Storage video, local partial file, comment, OTP
      identityAdapter.seedUser('uid_user1_old', 'carlos@example.com', 'carlos_tv');
      const sync1 = await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user1_old',
        body: {
          username: 'carlos_tv',
          phoneE164: '+50255551111',
          fullName: 'Carlos Pérez',
          location: 'Guatemala',
          photoUrl: '/api/media/carlos_avatar.jpg',
        },
      });
      assert.equal(sync1.status, 200);

      // Seed local avatar & partial upload file + Storage object
      const localAvatar = path.join(instance.uploadsDir, 'carlos_avatar.jpg');
      fs.writeFileSync(localAvatar, Buffer.from('avatar-bytes'));
      const localPart = path.join(instance.uploadsDir, 'partials', 'up_carlos.part');
      fs.writeFileSync(localPart, Buffer.from('partial-bytes'));
      const nowIso = new Date().toISOString();
      instance.db.db
        .prepare(
          `INSERT INTO upload_sessions (
            upload_id, uid, reservation_id, cycle_id, segment_type, file_name, mime_type,
            file_fingerprint, total_bytes, received_bytes, duration_seconds, part_path, status, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '1min', 'up_carlos.mp4', 'video/mp4', 'fp_carlos', 1024, 13, 10, ?, 'in_progress', ?, ?)`,
        )
        .run('up_carlos', 'uid_user1_old', 'resv_up_carlos', '2026-12-29', localPart, nowIso, nowIso);
      const storageVideoPath = 'videos/uid_user1_old/vid_c1/video.mp4';
      storageAdapter.putObject(storageVideoPath, Buffer.from('mp4-bytes'), {
        ownerId: 'uid_user1_old',
      });

      // Seed legacy store.json entry with deleted user's old UID to test anti-resurrection
      fs.writeFileSync(
        legacyStorePath,
        JSON.stringify({
          authIndex: {
            uid_user1_old: {
              uid: 'uid_user1_old',
              username: 'carlos_tv',
              channelName: 'channelcarlos_tv',
              email: 'carlos@example.com',
              status: 'active',
              updatedAt: new Date().toISOString(),
            },
          },
          wallets: { uid_user1_old: { uid: 'uid_user1_old', balance: 99, totalPurchased: 99, totalSpent: 0, totalRefunded: 0, extraPaidSlotsByCycle: {}, updatedAt: new Date().toISOString() } },
          reservations: [],
          videos: [],
        }),
        'utf8',
      );

      // Credit historical sandbox intent & payment_intent + ledger to verify anonymized retention during account deletion
      const paySim = await apiJson<{ ok: boolean; wallet: { balance: number } }>(
        baseUrl,
        '/api/payments/sandbox/simulate',
        {
          method: 'POST',
          token: 'tok_admin',
          body: { scenario: 'approved', targetUid: 'uid_user1_old' },
        },
      );
      assert.equal(paySim.status, 200);
      assert.equal(paySim.data.wallet.balance, 1);

      const schedToday = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number; endEpochMs: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(schedToday.status, 200);
      const targetSlot = schedToday.data.availableSlots.find((s) => s.endEpochMs > Date.now() + 60_000);
      assert.ok(targetSlot, 'Debe existir un turno disponible en el ciclo actual');

      const resv = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_user1_old',
          body: { cycleId: schedToday.data.cycleId, segmentNumber: targetSlot.segmentNumber, idempotencyKey: 'resv_carlos_1' },
        },
      );
      assert.equal(resv.status, 200);

      const submitVid = await apiJson<{ ok: boolean }>(baseUrl, '/api/videos/submit', {
        method: 'POST',
        token: 'tok_user1_old',
        body: {
          videoId: 'vid_c1',
          reservationId: resv.data.reservation.reservationId,
          title: 'Mi video temporal',
          mediaUrl: `https://storage.googleapis.com/${instance.bucketName}/${storageVideoPath}`,
          storagePath: storageVideoPath,
          mimeType: 'video/mp4',
          fileSizeBytes: 512,
          durationSeconds: 10,
          fileHash: 'hash_carlos_vid_1',
        },
      });
      assert.equal(submitVid.status, 200);

      // Seed historical moderation log to ensure account deletion anonymizes legacy moderation records too
      instance.db.insertModerationLog({
        id: 'mod_hist_carlos_1',
        videoId: 'vid_c1',
        ownerId: 'uid_user1_old',
        username: 'carlos_tv',
        title: 'Mi video temporal',
        source: 'gemini_auto',
        decision: 'clean',
        summary: 'Registro histórico previo',
        actorUid: 'system:gemini-moderation',
        actorEmail: 'moderation@telltv',
        createdAt: nowIso,
      });

      await apiJson(baseUrl, '/api/comments', {
        method: 'POST',
        token: 'tok_user1_old',
        body: { videoId: 'vid_c1', text: 'Comentario personal temporal' },
      });

      instance.db.db
        .prepare("INSERT INTO recovery_otps (target, otp_hash, salt, method, email, expires_at_ms, attempts, used) VALUES (?, 'h', 's', 'email', ?, ?, 0, 0)")
        .run('carlos@example.com', 'carlos@example.com', Date.now() - 1000);
      instance.db.db
        .prepare("INSERT INTO recovery_otps (target, otp_hash, salt, method, email, expires_at_ms, attempts, used) VALUES (?, 'h2', 's2', 'email', ?, ?, 0, 0)")
        .run('other_expired@example.com', 'other_expired@example.com', Date.now() - 1000);

      // Seed expired non-financial activity log & stale session to verify retention purge (test 9)
      const oldDateIso = new Date(Date.now() - 120 * 24 * 60 * 60 * 1000).toISOString();
      instance.db.db
        .prepare(
          "INSERT INTO activity_logs (id, actor_uid, actor_email, action, target_type, target_id, details, created_at) VALUES ('act_old_nonfin', 'uid_other', 'other@x.com', 'ui_click', 'ui', '1', 'old log', ?)",
        )
        .run(oldDateIso);

      // 2. Delete user1 account
      const delRes = await apiJson<{
        ok: boolean;
        status: string;
        fullyDeleted: boolean;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: 'tok_user1_old',
        body: { username: 'carlos_tv' },
      });
      assert.equal(delRes.status, 200);
      assert.equal(delRes.data.fullyDeleted, true);
      assert.equal(delRes.data.status, 'completed');
      assert.deepEqual(delRes.data.pendingSystems, []);

      // Verify absent from Firebase Auth, Firestore, Storage, Local disk, SQLite personal tables
      assert.equal(await identityAdapter.authUserExists('uid_user1_old'), false);
      assert.equal(await identityAdapter.firestoreUserExists('uid_user1_old'), false);
      assert.equal(await identityAdapter.firestoreUsernameExists('carlos_tv'), false);
      assert.equal(await identityAdapter.firestoreNotificationsExist('uid_user1_old'), false);
      assert.equal(await storageAdapter.objectExists(storageVideoPath), false);
      assert.equal(fs.existsSync(localAvatar), false);
      assert.equal(fs.existsSync(localPart), false);
      assert.equal(instance.db.getAuthByUid('uid_user1_old'), null);
      assert.equal(instance.db.getVideosByUid('uid_user1_old').length, 0);
      assert.equal(instance.db.getActiveCommentsByVideoId('vid_c1').length, 0);

      // Verify anonymized financial & moderation retention (Test 10)
      const retainedPay = instance.db.getPaymentsByUid('uid_user1_old');
      assert.equal(retainedPay.length, 1);
      assert.match(retainedPay[0].email, /^redacted_[a-f0-9]+@deleted\.local$/);
      const retainedMod = instance.db.getModerationLogs(50).filter((m) => m.ownerId === 'uid_user1_old');
      assert.equal(retainedMod.length, 1);
      assert.match(retainedMod[0].username, /^anon_/);
      assert.equal(instance.db.getLedgerByUid('uid_user1_old').length >= 1, true);

      // Verify slot was freed immediately for another user!
      const checkOldName = await apiJson<{ available: boolean }>(baseUrl, '/api/auth/check-username/carlos_tv');
      assert.equal(checkOldName.data.available, true);

      // 3. Anti-resurrection check: stale sync-index or store.json must NEVER resurrect deleted UID
      const staleSync = await apiJson<{ code?: string }>(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user1_old',
        body: { username: 'carlos_tv' },
      });
      assert.equal(staleSync.status, 410);
      assert.equal(staleSync.data.code, 'ACCOUNT_DELETED');
      const legacyJson = JSON.parse(fs.readFileSync(legacyStorePath, 'utf8')) as {
        authIndex: Record<string, unknown>;
      };
      assert.equal(Boolean(legacyJson.authIndex.uid_user1_old), false);

      // 4. Re-register with the SAME email (new Firebase UID) -> starts with 0 tokens, 0 reservations, 0 videos
      const reregSync = await apiJson<{ ok: boolean; username: string }>(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user1_rereg',
        body: {
          username: 'carlos_tv',
          phoneE164: '+50255551111',
          fullName: 'Carlos Nuevo',
          location: 'Antigua',
        },
      });
      assert.equal(reregSync.status, 200);
      const newWalletRes = await apiJson<{
        wallet: { balance: number; totalPurchased: number };
        reservations: unknown[];
        videos: unknown[];
        ledger: unknown[];
      }>(baseUrl, '/api/wallet/me', { token: 'tok_user1_rereg' });
      assert.equal(newWalletRes.status, 200);
      assert.equal(newWalletRes.data.wallet.balance, 0);
      assert.equal(newWalletRes.data.wallet.totalPurchased, 0);
      assert.equal(newWalletRes.data.reservations.length, 0);
      assert.equal(newWalletRes.data.videos.length, 0);
      assert.equal(newWalletRes.data.ledger.length, 0);

      // 5. Retention cleanup sweep removes expired OTP & old non-financial logs without touching active wallet/ledger
      const retRes = await apiJson<{
        ok: boolean;
        summary: {
          retentionPurge: { purgedOtps: number; purgedNonFinancialLogs: number };
        };
      }>(baseUrl, '/api/creator/retention/run', {
        method: 'POST',
        token: 'tok_admin',
        body: {},
      });
      assert.equal(retRes.status, 200);
      assert.equal(retRes.data.summary.retentionPurge.purgedOtps >= 1, true);
      assert.equal(retRes.data.summary.retentionPurge.purgedNonFinancialLogs >= 1, true);
      assert.equal(instance.db.getAuthByUid('uid_user1_rereg_new')?.username, 'carlos_tv');
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Parte A (8): fallo/desconexión externa en Auth, Firestore y Storage registra pendiente, no miente y completa tras reintento', async () => {
    const testRoot = path.join(tmpDir, 'sync_delete_retry');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new MockIdentityAdapter();
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      identityAdapter.seedUser('uid_retry_user', 'retry@example.com', 'usuario_retry');
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_retry_user',
        body: { username: 'usuario_retry', fullName: 'Retry User' },
      });
      storageAdapter.putObject('videos/uid_retry_user/v1/temp.mp4', Buffer.from('abc'), {
        ownerId: 'uid_retry_user',
      });

      // Simulate outages in Auth, Firestore, and Storage
      identityAdapter.failAuthRemaining = 1;
      identityAdapter.failFirestoreRemaining = 2; // user tree + notifications
      identityAdapter.failUsernameDeleteRemaining = 1;
      storageAdapter.failDeleteRemaining = 2; // videos/ + uploads/

      const partialRes = await apiJson<{
        ok: boolean;
        status: string;
        fullyDeleted: boolean;
        pendingSystems: string[];
      }>(baseUrl, '/api/account/delete', {
        method: 'DELETE',
        token: 'tok_retry_user',
        body: { username: 'usuario_retry' },
      });
      assert.equal(partialRes.status, 200);
      assert.equal(partialRes.data.fullyDeleted, false);
      assert.equal(partialRes.data.status, 'partial_retrying');
      assert.equal(partialRes.data.pendingSystems.includes('firebase_auth'), true);
      assert.equal(partialRes.data.pendingSystems.includes('firestore_user'), true);
      assert.equal(partialRes.data.pendingSystems.includes('firebase_storage'), true);

      // Simulate recovery (advance clock past backoff) and run automatic cleanup sweep
      const sweepRes = await instance.runCleanupSweep({
        nowMs: Date.now() + 60 * 60 * 1000,
        runRetention: false,
      });
      assert.equal(sweepRes.systemVerifiedCount >= 4, true);

      const tombstone = instance.db.getDeletedAccount('uid_retry_user');
      assert.equal(tombstone?.status, 'completed');
      assert.equal(await identityAdapter.authUserExists('uid_retry_user'), false);
      assert.equal(await identityAdapter.firestoreUserExists('uid_retry_user'), false);
      assert.equal(await identityAdapter.firestoreUsernameExists('usuario_retry'), false);
      assert.equal(await storageAdapter.objectExists('videos/uid_retry_user/v1/temp.mp4'), false);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('Parte C (1-7): liberación inmediata al cambiar nombre de usuario y programación privada admin de 1,437 turnos de 1 min (12:03 PM → 12:00 PM GT)', async () => {
    const testRoot = path.join(tmpDir, 'username_and_1437_slots');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new MockIdentityAdapter();
    const instance = await createTellTvApp({
      dataDir: testRoot,
      dbPath: path.join(testRoot, 'telltv.db'),
      uploadsDir: path.join(testRoot, 'uploads'),
      legacyStorePath: path.join(testRoot, 'none.json'),
      env: 'sandbox',
      storageAdapter,
      identityAdapter,
      webhookSecretOverride: webhookSecret,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      // C.1 User 1 starts as viejo_nombre, then changes to nuevo_nombre
      identityAdapter.seedUser('uid_user1_old', 'carlos@example.com', 'viejo_nombre');
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user1_old',
        body: { username: 'viejo_nombre', fullName: 'Usuario Uno' },
      });

      const renameRes = await apiJson<{
        ok: boolean;
        username: string;
        releasedUsername: string;
        firestoreReleased: boolean;
      }>(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_user1_old',
        body: { username: 'nuevo_nombre', fullName: 'Usuario Uno Editado' },
      });
      assert.equal(renameRes.status, 200);
      assert.equal(renameRes.data.username, 'nuevo_nombre');
      assert.equal(renameRes.data.releasedUsername, 'viejo_nombre');
      assert.equal(renameRes.data.firestoreReleased, true);
      assert.equal(await identityAdapter.firestoreUsernameExists('viejo_nombre'), false);

      // C.2 User 2 checks availability & registers immediately with freed viejo_nombre
      const availRes = await apiJson<{ available: boolean }>(
        baseUrl,
        '/api/auth/check-username/viejo_nombre',
      );
      assert.equal(availRes.data.available, true);

      const user2Claim = await apiJson<{ ok: boolean; username: string }>(
        baseUrl,
        '/api/auth/sync-index',
        {
          method: 'POST',
          token: 'tok_user2',
          body: { username: 'viejo_nombre', fullName: 'Usuario Dos' },
        },
      );
      assert.equal(user2Claim.status, 200);
      assert.equal(user2Claim.data.username, 'viejo_nombre');

      // C.3 Verify zero duplicate profiles for viejo_nombre or nuevo_nombre
      const allUsers = instance.db.getAllAuthEntries();
      assert.equal(allUsers.filter((u) => u.username === 'viejo_nombre').length, 1);
      assert.equal(allUsers.filter((u) => u.username === 'nuevo_nombre').length, 1);
      assert.equal(allUsers.find((u) => u.uid === 'uid_user1_old')?.username, 'nuevo_nombre');
      assert.equal(allUsers.find((u) => u.uid === 'uid_user2')?.username, 'viejo_nombre');

      // Sync admin profile
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_admin',
        body: { username: 'admin_telltv', fullName: 'Admin Tell TV' },
      });

      // C.4 & C.5 Full daily schedule is strictly private to authorized admin (non-admin -> 403)
      const publicCycleAttempt = await apiJson(baseUrl, '/api/schedule/cycle/2026-12-30');
      assert.equal(publicCycleAttempt.status, 401);
      const normalUserCycleAttempt = await apiJson(baseUrl, '/api/schedule/cycle/2026-12-30', {
        token: 'tok_user1_old',
      });
      assert.equal(normalUserCycleAttempt.status, 403);

      const cycleRes = await apiJson<{
        cycleId: string;
        periodLabel: string;
        totalBlocks: number;
        totalSegments: number;
        slots: Array<{
          segmentNumber: number;
          blockNumber: number;
          slotDateGt: string;
          startTimeGtLabel: string;
          endTimeGtLabel: string;
          segmentType: 'free';
          reservation: { ownerId: string } | null;
        }>;
      }>(baseUrl, '/api/schedule/cycle/2026-12-30', { token: 'tok_admin' });

      assert.equal(cycleRes.status, 200);
      assert.equal(cycleRes.data.totalBlocks, TOTAL_DAILY_BLOCKS);
      assert.equal(cycleRes.data.totalSegments, TOTAL_DAILY_SEGMENTS);
      assert.equal(TOTAL_DAILY_SEGMENTS, 1437);
      assert.equal(cycleRes.data.slots.length, 1437);
      // Verify starts 12:03 PM on cycleId and reaches 12:00 PM next day
      assert.equal(cycleRes.data.slots[0].startTimeGtLabel, '12:03:00');
      assert.equal(cycleRes.data.slots[0].slotDateGt, '2026-12-30');
      const lastSlot = cycleRes.data.slots[cycleRes.data.slots.length - 1];
      assert.equal(lastSlot.segmentNumber, 1437);
      assert.equal(lastSlot.endTimeGtLabel, '12:00:00');
      assert.equal(lastSlot.slotDateGt, '2026-12-31');

      // C.6 Normal user cannot reserve future cycle (403); admin reserves last slot (#1437) and conflict gets 409
      const userFutureBlocked = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_user1_old',
        body: { cycleId: '2026-12-30', segmentNumber: 1437, idempotencyKey: 'user_future_blocked' },
      });
      assert.equal(userFutureBlocked.status, 403);

      const resv1437 = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_admin',
          body: { cycleId: '2026-12-30', segmentNumber: 1437, idempotencyKey: 'resv_seg_1437' },
        },
      );
      assert.equal(resv1437.status, 200);

      const clash1437 = await apiJson(baseUrl, '/api/reservations/create', {
        method: 'POST',
        token: 'tok_admin',
        body: { cycleId: '2026-12-30', segmentNumber: 1437, idempotencyKey: 'resv_seg_1437_dup' },
      });
      assert.equal(clash1437.status, 409);

      const cycleAfter = await apiJson<{
        slots: Array<{ segmentNumber: number; reservation: { ownerId: string; status: string } | null }>;
      }>(baseUrl, '/api/schedule/cycle/2026-12-30', { token: 'tok_admin' });
      const updated1437 = cycleAfter.data.slots.find((s) => s.segmentNumber === 1437);
      assert.equal(updated1437?.reservation?.ownerId, 'uid_admin');
      assert.equal(updated1437?.reservation?.status, 'reserved_pending_video');

      // C.7 Change date to next day 2026-12-31 -> full 1,437 independent slots
      const nextDayRes = await apiJson<{
        cycleId: string;
        slots: Array<{ segmentNumber: number; slotDateGt: string; reservation: unknown }>;
      }>(baseUrl, '/api/schedule/cycle/2026-12-31', { token: 'tok_admin' });
      assert.equal(nextDayRes.status, 200);
      assert.equal(nextDayRes.data.slots.length, 1437);
      assert.equal(nextDayRes.data.slots[0].slotDateGt, '2026-12-31');
      assert.equal(nextDayRes.data.slots[1436].slotDateGt, '2027-01-01');
      assert.equal(nextDayRes.data.slots.every((s) => s.reservation === null), true);

      // Verify slotDateGt consistency check
      const checkSlot = buildSlotDefinition('2026-12-30', 240);
      assert.equal(checkSlot.blockNumber, 240);
      assert.equal(checkSlot.durationSeconds, 60);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
