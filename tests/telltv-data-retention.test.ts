import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import {
  type ReservationRecord,
  type ServerVideoRecord,
} from '../server-db.ts';
import {
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
} from '../server-storage.ts';
import {
  buildSlotDefinition,
  computeBroadcastClock,
} from '../src/shared/schedule.ts';

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();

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

class MockRetentionIdentityAdapter implements AccountIdentityAdapter {
  public authUsers = new Set<string>();
  public firestoreUsers = new Map<string, Record<string, unknown>>();
  public firestoreUsernames = new Map<string, string>();
  public firestoreNotifications = new Set<string>();
  public firestoreComments = new Map<string, { commentId: string; videoId: string; createdAtMs: number }>();
  public firestoreReports = new Map<string, { reportId: string; commentId: string; videoId: string; createdAtMs: number }>();
  public firestoreReservations = new Map<string, { reservationId: string; cycleId: string; endEpochMs: number }>();
  public firestoreSlots = new Map<string, { slotKey: string; cycleId: string; endEpochMs: number }>();
  public firestoreVideos = new Map<string, { videoId: string; cycleId: string; endEpochMs: number }>();
  public firestoreCycleLocks = new Map<string, { id: string; cycleId: string }>();

  public deleteVideoCommentsCalls: string[] = [];
  public deleteSingleCommentCalls: string[] = [];
  public deleteResvAndSlotCalls: Array<{ reservationId: string; cycleId?: string; segmentNumber?: number }> = [];
  public purgeExpiredCalls: Array<{ cutoffCycleId: string; nowMs: number }> = [];

  public seedUser(uid: string, username: string): void {
    this.authUsers.add(uid);
    this.firestoreUsers.set(uid, { uid, username });
    this.firestoreUsernames.set(username.toLowerCase(), uid);
    this.firestoreNotifications.add(uid);
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    this.authUsers.delete(uid);
  }
  public async authUserExists(uid: string): Promise<boolean> {
    return this.authUsers.has(uid);
  }
  public async deleteFirestoreUserTree(uid: string, knownUsername?: string): Promise<void> {
    this.firestoreUsers.delete(uid);
    if (knownUsername) this.firestoreUsernames.delete(knownUsername.toLowerCase());
  }
  public async firestoreUserExists(uid: string): Promise<boolean> {
    return this.firestoreUsers.has(uid);
  }
  public async deleteFirestoreUsername(username: string): Promise<void> {
    this.firestoreUsernames.delete(username.toLowerCase());
  }
  public async firestoreUsernameExists(username: string): Promise<boolean> {
    return this.firestoreUsernames.has(username.toLowerCase());
  }
  public async deleteFirestoreNotifications(uid: string): Promise<void> {
    this.firestoreNotifications.delete(uid);
  }
  public async firestoreNotificationsExist(uid: string): Promise<boolean> {
    return this.firestoreNotifications.has(uid);
  }
  public async syncFirestoreReservation(reservation: ReservationRecord): Promise<void> {
    const slotEnd = buildSlotDefinition(reservation.cycleId, reservation.segmentNumber).endEpochMs;
    this.firestoreReservations.set(reservation.reservationId, {
      reservationId: reservation.reservationId,
      cycleId: reservation.cycleId,
      endEpochMs: slotEnd,
    });
    const slotKey = `${reservation.cycleId}_seg_${reservation.segmentNumber}`;
    this.firestoreSlots.set(slotKey, {
      slotKey,
      cycleId: reservation.cycleId,
      endEpochMs: slotEnd,
    });
  }
  public async syncFirestoreVideoMetadata(video: ServerVideoRecord): Promise<void> {
    const videoEnd =
      video.endEpochMs ?? buildSlotDefinition(video.cycleId, video.segmentNumber).endEpochMs;
    this.firestoreVideos.set(video.videoId, {
      videoId: video.videoId,
      cycleId: video.cycleId,
      endEpochMs: videoEnd,
    });
  }
  public async markFirestoreVideoBroadcastedOrDeleted(params: {
    videoId: string;
    reservationId?: string;
    cycleId?: string;
    segmentNumber?: number;
  }): Promise<void> {
    this.firestoreVideos.delete(params.videoId);
    if (params.reservationId) this.firestoreReservations.delete(params.reservationId);
    if (params.cycleId && params.segmentNumber) {
      this.firestoreSlots.delete(`${params.cycleId}_seg_${params.segmentNumber}`);
    }
    await this.deleteFirestoreCommentsForVideo(params.videoId);
  }
  public async deleteFirestoreCommentsForVideo(videoId: string): Promise<{
    deletedComments: number;
    deletedReports: number;
  }> {
    this.deleteVideoCommentsCalls.push(videoId);
    let deletedComments = 0;
    let deletedReports = 0;
    for (const [id, r] of Array.from(this.firestoreReports.entries())) {
      if (r.videoId === videoId) {
        this.firestoreReports.delete(id);
        deletedReports += 1;
      }
    }
    for (const [id, c] of Array.from(this.firestoreComments.entries())) {
      if (c.videoId === videoId) {
        this.firestoreComments.delete(id);
        deletedComments += 1;
      }
    }
    return { deletedComments, deletedReports };
  }
  public async deleteFirestoreCommentById(commentId: string): Promise<void> {
    this.deleteSingleCommentCalls.push(commentId);
    this.firestoreComments.delete(commentId);
    for (const [id, r] of Array.from(this.firestoreReports.entries())) {
      if (r.commentId === commentId) this.firestoreReports.delete(id);
    }
  }
  public async deleteFirestoreReservationAndSlot(
    reservationId: string,
    cycleId?: string,
    segmentNumber?: number,
  ): Promise<void> {
    this.deleteResvAndSlotCalls.push({ reservationId, cycleId, segmentNumber });
    this.firestoreReservations.delete(reservationId);
    if (cycleId && segmentNumber) {
      this.firestoreSlots.delete(`${cycleId}_seg_${segmentNumber}`);
    }
  }
  public async purgeExpiredFirestoreOperationalDocs(cutoffCycleId: string, nowMs: number) {
    this.purgeExpiredCalls.push({ cutoffCycleId, nowMs });
    let deletedReservations = 0;
    let deletedSlots = 0;
    let deletedVideos = 0;
    let deletedComments = 0;
    let deletedReports = 0;
    let deletedCycleLocks = 0;

    for (const [id, r] of Array.from(this.firestoreReservations.entries())) {
      if (r.cycleId < cutoffCycleId || r.endEpochMs + 5 * 60_000 <= nowMs) {
        this.firestoreReservations.delete(id);
        deletedReservations += 1;
      }
    }
    for (const [id, s] of Array.from(this.firestoreSlots.entries())) {
      if (s.cycleId < cutoffCycleId || s.endEpochMs + 5 * 60_000 <= nowMs) {
        this.firestoreSlots.delete(id);
        deletedSlots += 1;
      }
    }
    for (const [id, v] of Array.from(this.firestoreVideos.entries())) {
      if (v.cycleId < cutoffCycleId || v.endEpochMs + 5 * 60_000 <= nowMs) {
        this.firestoreVideos.delete(id);
        deletedVideos += 1;
      }
    }
    for (const [id, c] of Array.from(this.firestoreComments.entries())) {
      if (c.createdAtMs <= nowMs - 2 * 60_000) {
        this.firestoreComments.delete(id);
        deletedComments += 1;
      }
    }
    for (const [id, rep] of Array.from(this.firestoreReports.entries())) {
      if (rep.createdAtMs <= nowMs - 2 * 60_000) {
        this.firestoreReports.delete(id);
        deletedReports += 1;
      }
    }
    for (const [id, lock] of Array.from(this.firestoreCycleLocks.entries())) {
      if (lock.cycleId < cutoffCycleId) {
        this.firestoreCycleLocks.delete(id);
        deletedCycleLocks += 1;
      }
    }
    return {
      deletedReservations,
      deletedSlots,
      deletedVideos,
      deletedComments,
      deletedReports,
      deletedCycleLocks,
    };
  }
}

async function startHttpApp(app: Parameters<typeof http.createServer>[0] | any) {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T>(
  baseUrl: string,
  urlPath: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await resp.text();
  return {
    status: resp.status,
    data: (text ? JSON.parse(text) : {}) as T,
  };
}

describe('TELL TV — Prompt Maestro: Política Estricta de Retención Mínima y Eliminación Automática Sincronizada', () => {
  let tmpDir = '';

  const users = new Map<string, VerifiedFirebaseUser>([
    [
      'tok_admin',
      {
        uid: 'uid_admin',
        email: 'telltv@telltv.io',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_u1',
      {
        uid: 'uid_ret_1',
        email: 'user1@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_u2',
      {
        uid: 'uid_ret_2',
        email: 'user2@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
  ]);

  const verifyTokenOverride = async (token: string): Promise<VerifiedFirebaseUser> => {
    const u = users.get(token);
    if (!u) throw new Error('Unauthorized test token');
    return u;
  };

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-retention-'));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('1. Conserva únicamente allowlist de cuenta (username, login, bio, photoUrl), purga fullName/location y elimina tombstones > 1h', async () => {
    const root = path.join(tmpDir, 'case1_account_allowlist');
    const identityAdapter = new MockRetentionIdentityAdapter();
    identityAdapter.seedUser('uid_ret_1', 'alpha_creator');

    const instance = await createTellTvApp({
      dataDir: root,
      dbPath: path.join(root, 'telltv.db'),
      uploadsDir: path.join(root, 'uploads'),
      legacyStorePath: path.join(root, 'none.json'),
      storageAdapter: new MockStorageAdapter(),
      identityAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      const syncRes = await apiJson<{ ok: boolean; username: string; bio: string }>(
        baseUrl,
        '/api/auth/sync-index',
        {
          method: 'POST',
          token: 'tok_u1',
          body: {
            username: 'alpha_creator',
            phoneE164: '+50255550101',
            fullName: 'Nombre Que No Debe Persistir',
            location: 'Ubicacion Que No Debe Persistir',
            bio: 'Bio permitida por política mínima.',
            photoUrl: '/api/media/avatar_alpha.png',
          },
        },
      );
      assert.equal(syncRes.status, 200);

      const rawRow = instance.db.db
        .prepare('SELECT username, email, phone_e164, full_name, location, bio, photo_url FROM auth_index WHERE uid = ?')
        .get('uid_ret_1') as {
        username: string;
        email: string;
        phone_e164: string;
        full_name: string | null;
        location: string | null;
        bio: string;
        photo_url: string;
      };
      assert.equal(rawRow.username, 'alpha_creator');
      assert.equal(rawRow.email, 'user1@telltv.test');
      assert.equal(rawRow.phone_e164, '+50255550101');
      assert.equal(rawRow.bio, 'Bio permitida por política mínima.');
      assert.equal(rawRow.photo_url, '/api/media/avatar_alpha.png');
      assert.equal(rawRow.full_name, null, 'full_name no debe persistir en SQLite');
      assert.equal(rawRow.location, null, 'location no debe persistir en SQLite');

      const meRes = await apiJson<{ profile: { fullName: string; location: string; bio: string } }>(
        baseUrl,
        '/api/profile/me',
        { token: 'tok_u1' },
      );
      assert.equal(meRes.status, 200);
      assert.equal(meRes.data.profile.fullName, '');
      assert.equal(meRes.data.profile.location, '');
      assert.equal(meRes.data.profile.bio, 'Bio permitida por política mínima.');

      // Simulate legacy dirty row -> runRetentionPurge must nullify full_name and location
      instance.db.db
        .prepare("UPDATE auth_index SET full_name = 'Legacy Name', location = 'Legacy City' WHERE uid = 'uid_ret_1'")
        .run();
      instance.db.runRetentionPurge(Date.now());
      const cleanedRow = instance.db.db
        .prepare('SELECT full_name, location FROM auth_index WHERE uid = ?')
        .get('uid_ret_1') as { full_name: string | null; location: string | null };
      assert.equal(cleanedRow.full_name, null);
      assert.equal(cleanedRow.location, null);

      // Tombstone anti-resurrection within <1h, then automatic purge once > 1h TTL expires
      const nowMs = Date.now();
      const oldIso = new Date(nowMs - 2 * 60 * 60 * 1000).toISOString();
      const recentIso = new Date(nowMs - 10 * 60 * 1000).toISOString();
      instance.db.db
        .prepare(
          `INSERT INTO deleted_accounts (uid, email_hash, status, requested_by, requested_at, completed_at)
           VALUES ('uid_old_del', 'h1', 'completed', 'self_delete', ?, ?),
                  ('uid_recent_del', 'h2', 'completed', 'self_delete', ?, ?)`,
        )
        .run(oldIso, oldIso, recentIso, recentIso);

      const purgeRes = instance.db.runRetentionPurge(nowMs);
      assert.equal(purgeRes.purgedCompletedTombstones, 1);
      assert.equal(instance.db.isAccountDeleted('uid_old_del'), false);
      assert.equal(instance.db.isAccountDeleted('uid_recent_del'), true);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('2. Elimina comentarios y reportes físicamente en SQLite y Firestore al finalizar la transmisión y en borrado individual', async () => {
    const root = path.join(tmpDir, 'case2_comments');
    const storageAdapter = new MockStorageAdapter();
    const identityAdapter = new MockRetentionIdentityAdapter();
    identityAdapter.seedUser('uid_ret_1', 'creator_one');
    identityAdapter.seedUser('uid_ret_2', 'viewer_two');

    const instance = await createTellTvApp({
      dataDir: root,
      dbPath: path.join(root, 'telltv.db'),
      uploadsDir: path.join(root, 'uploads'),
      legacyStorePath: path.join(root, 'none.json'),
      storageAdapter,
      identityAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_u1',
        body: { username: 'creator_one' },
      });
      await apiJson(baseUrl, '/api/auth/sync-index', {
        method: 'POST',
        token: 'tok_u2',
        body: { username: 'viewer_two' },
      });

      const sched = await apiJson<{
        cycleId: string;
        availableSlots: Array<{ segmentNumber: number; endEpochMs: number }>;
      }>(baseUrl, '/api/schedule/today');
      assert.equal(sched.status, 200);
      const targetSlot = sched.data.availableSlots[0];

      const resvRes = await apiJson<{ reservation: { reservationId: string } }>(
        baseUrl,
        '/api/reservations/create',
        {
          method: 'POST',
          token: 'tok_u1',
          body: {
            cycleId: sched.data.cycleId,
            segmentNumber: targetSlot.segmentNumber,
            idempotencyKey: 'cmt_slot_1',
          },
        },
      );
      assert.equal(resvRes.status, 200);

      const sp = 'videos/uid_ret_1/vid_cmt_1/video.mp4';
      storageAdapter.putObject(sp, Buffer.from('mp4-bytes'), { ownerId: 'uid_ret_1' });

      const subRes = await apiJson<{ video: { videoId: string; endEpochMs: number } }>(
        baseUrl,
        '/api/videos/submit',
        {
          method: 'POST',
          token: 'tok_u1',
          body: {
            videoId: 'vid_cmt_1',
            reservationId: resvRes.data.reservation.reservationId,
            title: 'Video con Comentarios Efímeros',
            mediaUrl: `https://storage.googleapis.com/${instance.bucketName}/${sp}`,
            storagePath: sp,
            mimeType: 'video/mp4',
            fileSizeBytes: 9,
            durationSeconds: 2,
            fileHash: 'hash_vid_cmt_1_0000001',
          },
        },
      );
      assert.equal(subRes.status, 200);

      // Post two comments while broadcast has not ended
      const c1 = await apiJson<{ comment: { commentId: string } }>(baseUrl, '/api/comments', {
        method: 'POST',
        token: 'tok_u2',
        body: { videoId: 'vid_cmt_1', text: 'Primer comentario efímero' },
      });
      assert.equal(c1.status, 200);
      const c2 = await apiJson<{ comment: { commentId: string } }>(baseUrl, '/api/comments', {
        method: 'POST',
        token: 'tok_u2',
        body: { videoId: 'vid_cmt_1', text: 'Segundo comentario para eliminar individualmente' },
      });
      assert.equal(c2.status, 200);

      // Mirror comments & report in Mock Firestore too
      identityAdapter.firestoreComments.set(c1.data.comment.commentId, {
        commentId: c1.data.comment.commentId,
        videoId: 'vid_cmt_1',
        createdAtMs: Date.now(),
      });
      identityAdapter.firestoreComments.set(c2.data.comment.commentId, {
        commentId: c2.data.comment.commentId,
        videoId: 'vid_cmt_1',
        createdAtMs: Date.now(),
      });

      // Report comment 1
      const repRes = await apiJson(baseUrl, `/api/comments/${c1.data.comment.commentId}/report`, {
        method: 'POST',
        token: 'tok_u1',
        body: { reason: 'Prueba de reporte efímero' },
      });
      assert.equal(repRes.status, 200);
      identityAdapter.firestoreReports.set('rep_fs_1', {
        reportId: 'rep_fs_1',
        commentId: c1.data.comment.commentId,
        videoId: 'vid_cmt_1',
        createdAtMs: Date.now(),
      });

      // Individual author DELETE must delete physically (no tombstone!) in SQLite + Firestore
      const delSingle = await apiJson<{ deletedPhysically: boolean }>(
        baseUrl,
        `/api/comments/${c2.data.comment.commentId}`,
        { method: 'DELETE', token: 'tok_u2' },
      );
      assert.equal(delSingle.status, 200);
      assert.equal(delSingle.data.deletedPhysically, true);
      assert.equal(instance.db.getCommentById(c2.data.comment.commentId), null);
      await new Promise((r) => setTimeout(r, 20));
      assert.equal(identityAdapter.firestoreComments.has(c2.data.comment.commentId), false);

      // Sweep immediately after slot ends -> physical deletion of comments + reports in SQLite AND Firestore
      const sweepRes = await instance.runCleanupSweep({
        nowMs: subRes.data.video.endEpochMs + 10_000,
      });
      assert.ok(sweepRes.verifiedDeletedCount >= 1);

      const remainingComments = (
        instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM comments WHERE video_id = ?').get('vid_cmt_1') as { cnt: number }
      ).cnt;
      const remainingReports = (
        instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM comment_reports WHERE video_id = ?').get('vid_cmt_1') as { cnt: number }
      ).cnt;
      assert.equal(remainingComments, 0, 'Todos los comentarios deben borrarse físicamente tras finalizar transmisión');
      assert.equal(remainingReports, 0, 'Todos los reportes de comentarios deben borrarse físicamente');
      assert.ok(identityAdapter.deleteVideoCommentsCalls.includes('vid_cmt_1'));
      assert.equal(identityAdapter.firestoreComments.size, 0);
      assert.equal(identityAdapter.firestoreReports.size, 0);

      // Orphan comment (> 60s old without video) must also be purged automatically
      const orphanTs = new Date(subRes.data.video.endEpochMs - 120_000).toISOString();
      instance.db.insertComment({
        commentId: 'cmt_orphan_99',
        videoId: 'vid_nonexistent_orphan',
        cycleId: sched.data.cycleId,
        segmentNumber: 1,
        authorId: 'uid_ret_2',
        authorUsername: 'viewer_two',
        text: 'Huérfano viejo',
        status: 'active',
        reportCount: 0,
        createdAt: orphanTs,
        updatedAt: orphanTs,
      });
      await instance.runCleanupSweep({ nowMs: subRes.data.video.endEpochMs + 12_000 });
      assert.equal(instance.db.getCommentById('cmt_orphan_99'), null);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('3. Reinicio diario autónomo a las 12:03 p. m. (hora de Guatemala): borra likes, rankings, stats, cola y reservas pasadas sin intervención de clientes', async () => {
    const root = path.join(tmpDir, 'case3_daily_1203_gt');
    const identityAdapter = new MockRetentionIdentityAdapter();
    identityAdapter.seedUser('uid_ret_1', 'daily_creator');

    const instance = await createTellTvApp({
      dataDir: root,
      dbPath: path.join(root, 'telltv.db'),
      uploadsDir: path.join(root, 'uploads'),
      legacyStorePath: path.join(root, 'none.json'),
      storageAdapter: new MockStorageAdapter(),
      identityAdapter,
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      // Guatemala is UTC-6 fixed:
      // 2028-12-17 12:01:00 GT == 2028-12-17T18:01:00Z (transition phase, cycleId='2028-12-17', previousCycleId='2028-12-16')
      // 2028-12-17 12:03:05 GT == 2028-12-17T18:03:05Z (live phase, cycleId='2028-12-17')
      const transitionMs = Date.parse('2028-12-17T18:01:00.000Z');
      const post1203Ms = Date.parse('2028-12-17T18:03:05.000Z');

      assert.equal(computeBroadcastClock(transitionMs).phase, 'transition');
      assert.equal(computeBroadcastClock(post1203Ms).phase, 'live');
      assert.equal(computeBroadcastClock(post1203Ms).cycleId, '2028-12-17');

      const oldCycle = '2028-12-16';
      const oldSlot = buildSlotDefinition(oldCycle, 10);
      const oldIso = '2028-12-16T20:00:00.000Z';

      instance.db.upsertCycleVideoStats({
        videoId: 'vid_prev_1',
        cycleId: oldCycle,
        segmentNumber: 10,
        ownerId: 'uid_ret_1',
        username: 'daily_creator',
        channelName: 'channeldaily_creator',
        title: 'Video Ayer',
        createdAt: oldIso,
        updatedAt: oldIso,
      });
      instance.db.db
        .prepare(
          `INSERT INTO video_likes (id, video_id, cycle_id, owner_id, liker_uid, created_at) VALUES ('lk_1', ?, ?, 'uid_ret_1', ?, ?)`,
        )
        .run('vid_prev_1', oldCycle, 'uid_ret_2', oldIso);
      instance.db.db
        .prepare(`UPDATE cycle_video_stats SET likes_count = 42 WHERE video_id = 'vid_prev_1'`)
        .run();
      instance.db.finalizeDailyRankingsForCycle(oldCycle, 'system:test', oldIso);
      instance.db.db
        .prepare(
          `INSERT INTO upload_queue_grants (reservation_id, uid, cycle_id, segment_number, granted_at)
           VALUES ('resv_old_q', 'uid_ret_1', ?, 10, ?)`,
        )
        .run(oldCycle, oldIso);
      instance.db.db
        .prepare(
          `INSERT INTO reservation_lottery_logs (lottery_id, cycle_id, segment_number, window_ms, total_requests, unique_candidates, winner_uid, reservation_id, status, created_at)
           VALUES ('lot_old_1', ?, 10, 2000, 1, 1, 'uid_ret_1', 'resv_old_q', 'won', ?)`,
        )
        .run(oldCycle, oldIso);
      instance.db.insertReservation({
        reservationId: 'resv_old_1',
        cycleId: oldCycle,
        blockNumber: oldSlot.blockNumber,
        segmentNumber: oldSlot.segmentNumber,
        slotInBlock: oldSlot.slotInBlock,
        segmentType: 'free',
        ownerId: 'uid_ret_1',
        username: 'daily_creator',
        channelName: 'channeldaily_creator',
        status: 'broadcasted',
        videoTitle: 'Old Turno',
        idempotencyKey: 'idem_old_1',
        createdAt: oldIso,
        updatedAt: oldIso,
      });

      // Mirror in Firestore & P2P metrics
      identityAdapter.firestoreReservations.set('resv_old_1', {
        reservationId: 'resv_old_1',
        cycleId: oldCycle,
        endEpochMs: oldSlot.endEpochMs,
      });
      identityAdapter.firestoreCycleLocks.set('2028-12-16_uid_ret_1', {
        id: '2028-12-16_uid_ret_1',
        cycleId: oldCycle,
      });
      instance.p2pMetrics.recordOriginHlsBytes(1024, true);
      instance.p2pMetrics.recordClientReport({ p2pBytesReceivedDelta: 2048, segmentsFromP2pDelta: 2 });
      assert.ok(instance.p2pMetrics.getSnapshot(instance.p2pSignaling.getStats()).p2pBytesReceived > 0);

      // Keep active reservation for today 2028-12-17 segment 500
      const liveSlot = buildSlotDefinition('2028-12-17', 500);
      instance.db.insertReservation({
        reservationId: 'resv_live_today',
        cycleId: '2028-12-17',
        blockNumber: liveSlot.blockNumber,
        segmentNumber: liveSlot.segmentNumber,
        slotInBlock: liveSlot.slotInBlock,
        segmentType: 'free',
        ownerId: 'uid_ret_1',
        username: 'daily_creator',
        channelName: 'channeldaily_creator',
        status: 'reserved_pending_video',
        videoTitle: 'Turno Vivo Hoy',
        idempotencyKey: 'idem_live_today',
        createdAt: '2028-12-17T18:02:00.000Z',
        updatedAt: '2028-12-17T18:02:00.000Z',
      });

      // During 12:00-12:03 transition window, 2028-12-16 rankings remain temporarily visible
      await instance.runCleanupSweep({ nowMs: transitionMs });
      assert.ok(instance.db.getDailyWinnerRanking(oldCycle), 'Podio del ciclo cerrado sigue disponible durante 12:00-12:03 PM');

      // At 12:03:05 PM GT (autonomous server sweep, zero client triggers), EVERYTHING from 2028-12-16 must wipe
      const postRes = await instance.runCleanupSweep({ nowMs: post1203Ms });
      assert.ok(postRes.dailyGuatemalaPurge);
      assert.equal(postRes.dailyGuatemalaPurge?.ran, true);
      assert.equal(postRes.dailyGuatemalaPurge?.phase, 'live');
      assert.equal(postRes.dailyGuatemalaPurge?.cutoffCycleId, '2028-12-17');
      assert.ok((postRes.dailyGuatemalaPurge?.purgedLikes || 0) >= 1);
      assert.ok((postRes.dailyGuatemalaPurge?.purgedDailyRankings || 0) >= 1);
      assert.equal(
        (instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM video_likes').get() as { cnt: number }).cnt,
        0,
      );
      assert.equal(
        (instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM cycle_video_stats').get() as { cnt: number }).cnt,
        0,
      );
      assert.equal(
        (instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM daily_winner_rankings').get() as { cnt: number }).cnt,
        0,
      );
      assert.equal(
        (
          instance.db.db
            .prepare("SELECT COUNT(*) AS cnt FROM upload_queue_grants WHERE cycle_id < '2028-12-17'")
            .get() as { cnt: number }
        ).cnt,
        0,
      );
      assert.equal(
        (instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM reservation_lottery_logs').get() as { cnt: number }).cnt,
        0,
      );
      assert.equal(instance.db.getReservationById('resv_old_1'), null);
      assert.ok(instance.db.getReservationById('resv_live_today'), 'Reserva activa del ciclo vigente se conserva intacta');
      assert.equal(instance.p2pMetrics.getSnapshot(instance.p2pSignaling.getStats()).p2pBytesReceived, 0);
      assert.equal(instance.p2pMetrics.getSnapshot(instance.p2pSignaling.getStats()).originHttpBytesServed, 0);
      assert.equal(identityAdapter.firestoreReservations.has('resv_old_1'), false);
      assert.equal(identityAdapter.firestoreCycleLocks.has('2028-12-16_uid_ret_1'), false);

      // Rankings infrastructure endpoint remains operational & clean
      const rankingsApi = await apiJson<{ ok: boolean; podiumEnabled: boolean }>(
        baseUrl,
        '/api/rankings/daily',
      );
      assert.equal(rankingsApi.status, 200);
      assert.equal(rankingsApi.data.ok, true);
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });

  it('4. No escribe logs de subida en disco, purga temporales/caches/colas, bloquea resurrección desde store.json y reclama espacio SQLite', async () => {
    const root = path.join(tmpDir, 'case4_disk_and_vacuum');
    fs.mkdirSync(root, { recursive: true });

    // Pre-create legacy upload-traces.log AND legacy store.json with past/deleted records
    const legacyTraceLog = path.join(root, 'upload-traces.log');
    fs.writeFileSync(legacyTraceLog, '{"stale":true}\n');

    const legacyStorePath = path.join(root, 'legacy-store.json');
    const pastIso = new Date(Date.now() - 48 * 60 * 60 * 1000).toISOString();
    fs.writeFileSync(
      legacyStorePath,
      JSON.stringify({
        wallets: {},
        ledger: [],
        paymentIntents: {},
        activityLogs: [
          {
            id: 'act_legacy_1',
            actorUid: 'uid_old',
            action: 'legacy_noise',
            targetType: 'system',
            targetId: 'x',
            details: 'should not import',
            createdAt: pastIso,
          },
        ],
        reservations: {
          resv_legacy_cancelled: {
            reservationId: 'resv_legacy_cancelled',
            cycleId: '2020-01-01',
            segmentNumber: 1,
            segmentType: 'free',
            startEpochMs: 1577900000000,
            endEpochMs: 1577900060000,
            ownerId: 'uid_old',
            username: 'old_user',
            channelName: 'channelold_user',
            status: 'cancelled',
            createdAt: pastIso,
            updatedAt: pastIso,
          },
        },
        videos: {
          vid_legacy_ended: {
            videoId: 'vid_legacy_ended',
            reservationId: 'resv_legacy_cancelled',
            cycleId: '2020-01-01',
            segmentNumber: 1,
            segmentType: 'free',
            startEpochMs: 1577900000000,
            endEpochMs: 1577900060000,
            ownerId: 'uid_old',
            username: 'old_user',
            channelName: 'channelold_user',
            title: 'Old ended video',
            mediaUrl: '/api/media/old.mp4',
            mimeType: 'video/mp4',
            fileSizeBytes: 100,
            durationSeconds: 1,
            status: 'broadcasted',
            createdAt: pastIso,
            updatedAt: pastIso,
          },
        },
      }),
    );

    const instance = await createTellTvApp({
      dataDir: root,
      dbPath: path.join(root, 'telltv.db'),
      uploadsDir: path.join(root, 'uploads'),
      legacyStorePath,
      storageAdapter: new MockStorageAdapter(),
      identityAdapter: new MockRetentionIdentityAdapter(),
      verifyTokenOverride,
      enableAutoSweep: false,
      mountFrontend: false,
    });
    const { server, baseUrl } = await startHttpApp(instance.app);

    try {
      // 1. Legacy upload-traces.log must be removed at boot & never recreated even after requests
      assert.equal(fs.existsSync(legacyTraceLog), false);
      await apiJson(baseUrl, '/api/schedule/now');
      assert.equal(fs.existsSync(legacyTraceLog), false);

      // 2. Legacy store.json must NOT resurrect cancelled/past reservations, ended videos, or activityLogs
      assert.equal(instance.db.getReservationById('resv_legacy_cancelled'), null);
      assert.equal(instance.db.getVideoById('vid_legacy_ended'), null);
      assert.equal(
        (instance.db.db.prepare('SELECT COUNT(*) AS cnt FROM activity_logs').get() as { cnt: number }).cnt,
        0,
      );

      // 3. Expired upload_preparations (+ temp files) and upload_job_states must purge on sweep
      const tempPrepFile = path.join(root, 'uploads', 'partials', 'temp_prep_expired.mp4');
      fs.writeFileSync(tempPrepFile, Buffer.from('temp-compressed-bytes'));
      const expiredIso = new Date(Date.now() - 20 * 60 * 1000).toISOString();
      instance.db.db
        .prepare(
          `INSERT INTO upload_preparations (
            prep_id, uid, reservation_id, cycle_id, file_name, mime_type,
            original_bytes, compressed_bytes, duration_seconds, part_path, output_path, sha256, status, created_at, updated_at
          ) VALUES ('prep_exp_1', 'uid_ret_1', 'resv_x', '2026-12-17', 'v.mp4', 'video/mp4', 100, 80, 2, ?, ?, 'h_prep', 'ready', ?, ?)`,
        )
        .run(tempPrepFile, tempPrepFile, expiredIso, expiredIso);
      instance.db.upsertUploadJobState({
        jobId: 'upl_job_old',
        kind: 'upload',
        uid: 'uid_ret_1',
        reservationId: 'resv_x',
        status: 'error',
        compressionPercent: 0,
        compressionPass: 1,
        totalPasses: 1,
        rawBytes: 100,
        message: 'expired test job',
        updatedAt: expiredIso,
      });

      const sweep = await instance.runCleanupSweep({ nowMs: Date.now() });
      assert.ok((sweep.retentionPurge?.purgedPreparations || 0) >= 1);
      assert.ok((sweep.retentionPurge?.purgedUploadJobs || 0) >= 1);
      assert.equal(fs.existsSync(tempPrepFile), false, 'Archivo temporal de upload_preparations debe borrarse del disco');

      // 4. SQLite auto_vacuum = INCREMENTAL (2) & integrity_check = ok & WAL truncated
      const avRow = instance.db.db.prepare('PRAGMA auto_vacuum').get() as { auto_vacuum: number };
      assert.equal(avRow.auto_vacuum, 2);
      const integrity = instance.db.db.prepare('PRAGMA integrity_check').get() as { integrity_check: string };
      assert.equal(integrity.integrity_check, 'ok');
    } finally {
      instance.stopTimers();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
