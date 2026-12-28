import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  BLOCK_DURATION_SECONDS,
  buildSlotDefinition,
  computeBroadcastClock,
  getCycleStartEpochMs,
  TOTAL_DAILY_SEGMENTS,
} from './src/shared/schedule.ts';

export interface AuthIndexEntry {
  uid: string;
  username: string;
  channelName: string;
  email: string;
  phoneE164?: string;
  fullName?: string;
  location?: string;
  bio?: string;
  language?: 'en' | 'es';
  photoUrl?: string;
  photoStoragePath?: string;
  photoBucket?: string;
  status: 'active' | 'suspended' | 'deleted';
  updatedAt: string;
}

export interface AvatarBlobRecord {
  fileName: string;
  uid: string;
  mimeType: string;
  data: Buffer;
  storagePath?: string;
  bucketName?: string;
  fileHash?: string;
  updatedAt: string;
}

export interface RecoveryOtpEntry {
  otpHash: string;
  salt: string;
  target: string;
  method: 'email' | 'phone';
  email: string;
  expiresAtMs: number;
  attempts: number;
  used: boolean;
}

export type PaymentEnvironment = 'sandbox' | 'live';

export interface WalletRecord {
  uid: string;
  balance: number;
  sandboxBalance?: number;
  liveBalance?: number;
  totalPurchased: number;
  totalSpent: number;
  totalRefunded: number;
  extraPaidSlotsByCycle: Record<string, number>;
  updatedAt: string;
}

export interface TokenLedgerEntry {
  id: string;
  uid: string;
  type: 'purchase' | 'reservation_debit' | 'reservation_refund' | 'admin_adjustment';
  delta: number;
  balanceAfter: number;
  referenceId: string;
  reason: string;
  actorUid: string;
  env?: PaymentEnvironment;
  createdAt: string;
}

export interface PaymentIntentRecord {
  id: string;
  uid: string;
  email: string;
  provider: 'recurrente';
  amountUsd: number;
  currency: 'USD';
  quantity: number;
  status: 'creating' | 'pending' | 'paid' | 'failed' | 'cancelled';
  recurrenteCheckoutId: string;
  checkoutUrl?: string;
  idempotencyKey: string;
  env?: PaymentEnvironment;
  createdAt: string;
  updatedAt: string;
}

export interface ReservationRecord {
  reservationId: string;
  cycleId: string;
  blockNumber: number;
  segmentNumber: number;
  slotInBlock: 1 | 2 | 3;
  segmentType: 'paid' | 'free';
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  videoId?: string;
  videoTitle?: string;
  mediaUrl?: string;
  durationSeconds?: number;
  aspectWidth?: number;
  aspectHeight?: number;
  orientation?: 'vertical' | 'horizontal' | 'square';
  status:
    | 'reserved_pending_video'
    | 'pending_review'
    | 'approved'
    | 'rejected'
    | 'scheduled'
    | 'broadcasted'
    | 'expired'
    | 'cancelled';
  idempotencyKey: string;
  isAdminReservation?: boolean;
  env?: PaymentEnvironment;
  createdAt: string;
  updatedAt: string;
}

export interface UploadPreparationRecord {
  prepId: string;
  uid: string;
  reservationId: string;
  cycleId: string;
  fileName: string;
  mimeType: string;
  fileFingerprint?: string;
  originalBytes: number;
  receivedBytes: number;
  compressedBytes?: number;
  durationSeconds: number;
  width?: number;
  height?: number;
  sha256?: string;
  wasCompressed: boolean;
  partPath: string;
  outputPath?: string;
  status: 'uploading_raw' | 'compressing' | 'ready' | 'failed' | 'aborted';
  errorMessage?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UploadJobStateRecord {
  jobId: string;
  kind: 'upload' | 'prep';
  uid: string;
  reservationId: string;
  status: string;
  compressionPercent: number;
  compressionPass: number;
  totalPasses: number;
  storagePercent?: number;
  rawBytes: number;
  compressedBytes?: number;
  durationSeconds?: number;
  width?: number;
  height?: number;
  sha256?: string;
  wasCompressed?: boolean;
  downloadUrl?: string;
  message: string;
  httpStatus?: number;
  error?: string;
  code?: string;
  supabaseError?: boolean;
  traceId?: string;
  diagnosticsJson?: string;
  resultJson?: string;
  updatedAt: string;
}

export interface ServerVideoRecord {
  videoId: string;
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  title: string;
  mediaUrl: string;
  storagePath?: string;
  storageProvider?: 'supabase' | 'local';
  supabasePath?: string;
  mimeType: string;
  fileSizeBytes: number;
  durationSeconds: number;
  aspectWidth: number;
  aspectHeight: number;
  orientation: 'vertical' | 'horizontal' | 'square';
  fileHash: string;
  segmentType: 'paid' | 'free';
  cycleId: string;
  segmentNumber: number;
  blockNumber: number;
  endEpochMs?: number;
  reservationId: string;
  isAdminManaged?: boolean;
  scheduledDate?: string;
  p2pManifestJson?: string;
  status:
    | 'uploading'
    | 'processing'
    | 'pending_review'
    | 'approved'
    | 'rejected'
    | 'scheduled'
    | 'saved'
    | 'pending_broadcast'
    | 'broadcasted'
    | 'expired'
    | 'cancelled';
  moderationDecision: 'pending' | 'clean' | 'flagged' | 'rejected';
  moderationConfidence: number;
  moderationReasons: string[];
  moderationSummary: string;
  rejectionReason?: string;
  reviewedBy?: string;
  reviewedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface MuxAssetRecord {
  videoId: string;
  muxAssetId: string;
  playbackId?: string;
  playbackPolicy: 'signed' | 'public';
  cycleId: string;
  endEpochMs: number;
  durationSeconds: number;
  status: 'preparing' | 'ready' | 'errored' | 'deleted' | 'delete_failed' | 'delete_failed_permanent';
  confirmedDeleted: boolean;
  deleteAttempts: number;
  nextRetryAtMs: number | null;
  dwellSeconds: number | null;
  lastError: string | null;
  createdAt: string;
  deletedAt: string | null;
  updatedAt: string;
}

export interface ModerationLogRecord {
  id: string;
  videoId: string;
  ownerId: string;
  username: string;
  title: string;
  source: 'gemini_auto' | 'human_creator';
  decision: 'clean' | 'flagged' | 'approved' | 'rejected';
  summary: string;
  actorUid: string;
  actorEmail: string;
  createdAt: string;
}

export interface IncidentRecord {
  id: string;
  title: string;
  category: 'broadcast' | 'payment' | 'moderation' | 'security' | 'system';
  severity: 'low' | 'medium' | 'high' | 'critical';
  status: 'open' | 'investigating' | 'resolved';
  description: string;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
  resolvedBy?: string;
  resolvedAt?: string;
}

export interface ActivityLogRecord {
  id: string;
  actorUid: string;
  actorEmail: string;
  action: string;
  targetType: string;
  targetId: string;
  details: string;
  createdAt: string;
}

export interface ReservationLotteryLogRecord {
  lotteryId: string;
  cycleId: string;
  segmentNumber: number;
  windowMs: number;
  totalRequests: number;
  uniqueCandidates: number;
  winnerUid?: string;
  reservationId?: string;
  status: 'awarded' | 'empty' | 'slot_taken' | 'error';
  detailsJson: string;
  createdAt: string;
}

export interface ReservationLotteryAttemptRecord {
  ownerId: string;
  idempotencyKey: string;
  lotteryId: string;
  cycleId: string;
  segmentNumber: number;
  outcome: 'won' | 'lost';
  reservationId?: string;
  errorCode?: string;
  errorMessage?: string;
  createdAt: string;
}

export interface UploadSessionRecord {
  uploadId: string;
  uid: string;
  reservationId: string;
  cycleId: string;
  segmentType: 'paid' | 'free';
  fileName: string;
  mimeType: string;
  fileFingerprint: string;
  totalBytes: number;
  receivedBytes: number;
  durationSeconds: number;
  partPath: string;
  status: 'in_progress' | 'completed' | 'aborted';
  createdAt: string;
  updatedAt: string;
}

export interface ServerCommentRecord {
  commentId: string;
  videoId: string;
  cycleId: string;
  segmentNumber: number;
  authorId: string;
  authorUsername: string;
  authorPhotoUrl?: string;
  text: string;
  status: 'active' | 'hidden' | 'deleted';
  reportCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface ServerCommentReportRecord {
  reportId: string;
  commentId: string;
  videoId: string;
  reporterId: string;
  reason: string;
  status: 'pending' | 'resolved' | 'dismissed';
  reviewedBy?: string;
  createdAt: string;
  updatedAt: string;
}

export type VideoDeletionReason =
  | 'broadcast_finished'
  | 'reservation_cancelled'
  | 'moderation_rejected'
  | 'reservation_expired'
  | 'orphan_detected';

export interface VideoDeletionQueueRecord {
  id: string;
  videoId: string;
  reservationId?: string;
  ownerId?: string;
  mediaUrl: string;
  storagePath?: string;
  storageProvider?: 'supabase' | 'firebase' | 'local';
  bucket?: string;
  reason: VideoDeletionReason;
  status: 'pending' | 'processing' | 'retrying' | 'verified_deleted' | 'failed_permanent';
  attempts: number;
  maxAttempts: number;
  nextRetryAtMs: number;
  lastAttemptAt?: string;
  processingStartedAt?: string;
  lockedBy?: string;
  bytesFreed: number;
  lastError?: string;
  verifiedAbsent: boolean;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface StorageCleanupMetrics {
  pendingCount: number;
  processingCount: number;
  retryingCount: number;
  completedCount: number;
  failedPermanentCount: number;
  totalBytesFreed: number;
  lastDeletedAt?: string;
  recentFailuresCount: number;
  protectedSavedCount: number;
  protectedScheduledCount: number;
  activeUploadSessionsCount: number;
}

export interface CycleVideoStatRecord {
  videoId: string;
  cycleId: string;
  segmentNumber: number;
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  title: string;
  likesCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface DailyPodiumEntry {
  rank: 1 | 2 | 3;
  medal: 'gold' | 'silver' | 'bronze';
  ownerId: string;
  username: string;
  channelName: string;
  photoUrl?: string;
  totalLikes: number;
  videosCount: number;
  earliestActivityAt: string;
}

export interface DailyWinnerRankingRecord {
  cycleId: string;
  status: 'finalized';
  totalLikesInCycle: number;
  totalParticipants: number;
  podium: DailyPodiumEntry[];
  finalizedAt: string;
  finalizedBy: string;
}

export interface VideoDeletionLogRecord {
  id: string;
  queueId: string;
  videoId: string;
  storagePath?: string;
  mediaUrl: string;
  reason: VideoDeletionReason;
  attemptNumber: number;
  outcome: 'deleted_verified' | 'retry_scheduled' | 'failed_permanent';
  errorMessage?: string;
  createdAt: string;
}

export type SystemDeletionTarget =
  | 'firebase_auth'
  | 'firestore_user'
  | 'firestore_private'
  | 'firestore_username'
  | 'firestore_notifications'
  | 'firebase_storage'
  | 'supabase_storage'
  | 'local_media'
  | 'sqlite_personal';

export interface DeletedAccountRecord {
  uid: string;
  emailHash: string;
  status: 'in_progress' | 'partial_retrying' | 'completed';
  requestedBy: string;
  steps: Record<string, string>;
  attempts: number;
  maxAttempts: number;
  nextRetryAtMs: number;
  lastError?: string;
  requestedAt: string;
  completedAt?: string;
}

export interface SystemDeletionQueueRecord {
  id: string;
  uid: string;
  targetSystem: SystemDeletionTarget;
  targetRef: string;
  status: 'pending' | 'retrying' | 'verified_deleted' | 'failed_permanent';
  attempts: number;
  maxAttempts: number;
  nextRetryAtMs: number;
  lastError?: string;
  verifiedAbsent: boolean;
  deletedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface PurgedPersonalDataSummary {
  uid: string;
  email: string;
  emailHash: string;
  anonymizedEmail: string;
  anonymizedUsername: string;
  username?: string;
  phoneE164?: string;
  photoUrl?: string;
  photoStoragePath?: string;
  photoBucket?: string;
  avatarStoragePaths: string[];
  videos: Array<{ videoId: string; reservationId: string; mediaUrl: string; storagePath?: string }>;
  reservationMedia: Array<{ reservationId: string; videoId?: string; mediaUrl: string }>;
  uploadPartPaths: string[];
  followedTargetUids: string[];
  cancelledReservations: number;
}

export class TellTvDb {
  public readonly db!: DatabaseSync;
  public readonly activeEnv: PaymentEnvironment;
  private readonly lockPath: string;
  private lockOwned = false;
  private closed = false;

  private isPidAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      return code === 'EPERM';
    }
  }

  private acquireWriterLock(dbPath: string): void {
    const lockPath = `${dbPath}.lock`;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(lockPath, 'wx');
        fs.writeFileSync(
          fd,
          JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }),
          'utf8',
        );
        fs.closeSync(fd);
        this.lockOwned = true;
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (code !== 'EEXIST') throw err;
        try {
          const raw = fs.readFileSync(lockPath, 'utf8').trim();
          let existingPid = 0;
          try {
            const parsed = JSON.parse(raw) as { pid?: unknown };
            existingPid = Number(parsed?.pid || 0);
          } catch {
            existingPid = Number(raw);
          }
          if (existingPid === process.pid) {
            this.lockOwned = true;
            return;
          }
          if (existingPid > 0 && this.isPidAlive(existingPid)) {
            throw new Error(
              `SQLite database is already open by live process PID ${existingPid} (${lockPath}). Refusing concurrent writer startup.`,
            );
          }
          // Stale lockfile from crashed/terminated process — reclaim safely
          fs.unlinkSync(lockPath);
        } catch (readErr) {
          if (readErr instanceof Error && readErr.message.includes('live process PID')) {
            throw readErr;
          }
          try {
            fs.unlinkSync(lockPath);
          } catch {
            // Retry next loop
          }
        }
      }
    }
  }

  public releaseLock(): void {
    if (!this.lockOwned) return;
    this.lockOwned = false;
    try {
      if (fs.existsSync(this.lockPath)) {
        const raw = fs.readFileSync(this.lockPath, 'utf8').trim();
        let pid = 0;
        try {
          pid = Number((JSON.parse(raw) as { pid?: unknown })?.pid || 0);
        } catch {
          pid = Number(raw);
        }
        if (pid === process.pid) {
          fs.unlinkSync(this.lockPath);
        }
      }
    } catch {
      // Ignore lock cleanup race on exit
    }
  }

  public close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
    } catch {
      // Ignore checkpoint error during shutdown
    }
    try {
      this.db.close();
    } catch {
      // Ignore close error during shutdown
    }
    this.releaseLock();
  }

  private isIndexOnlyIntegrityIssue(messages: string[]): boolean {
    if (messages.length === 0) return false;
    return messages.every((m) => {
      const l = m.toLowerCase();
      return (
        l === 'ok' ||
        l.includes('missing from index') ||
        l.includes('wrong # of entries in index') ||
        l.includes('non-unique entry in index') ||
        l.includes('out of order')
      );
    });
  }

  private backupDbFiles(dbPath: string, tag: string): void {
    for (const suffix of ['', '-wal', '-shm']) {
      const target = `${dbPath}${suffix}`;
      if (fs.existsSync(target)) {
        try {
          fs.copyFileSync(target, `${target}.${tag}`);
        } catch {
          // Ignore best-effort backup copy failure
        }
      }
    }
  }

  private canVerifyHealthyFile(filePath: string): boolean {
    if (!fs.existsSync(filePath)) return false;
    let ro: DatabaseSync | null = null;
    try {
      ro = new DatabaseSync(filePath, { readOnly: true });
      const rows = ro.prepare('PRAGMA integrity_check(20);').all() as Array<{
        integrity_check?: string;
      }>;
      return rows.length > 0 && rows.every((r) => String(r.integrity_check || '').trim().toLowerCase() === 'ok');
    } catch {
      return false;
    } finally {
      try {
        ro?.close();
      } catch {
        // Ignore close error
      }
    }
  }

  private saveHealthySnapshot(dbPath: string): void {
    const tmpSnap = `${dbPath}.last-good.tmp`;
    const finalSnap = `${dbPath}.last-good`;
    try {
      if (fs.existsSync(tmpSnap)) {
        fs.unlinkSync(tmpSnap);
      }
      const escaped = tmpSnap.replace(/'/g, "''");
      this.db.exec(`VACUUM INTO '${escaped}';`);
      if (this.canVerifyHealthyFile(tmpSnap)) {
        fs.renameSync(tmpSnap, finalSnap);
      } else {
        fs.unlinkSync(tmpSnap);
      }
    } catch {
      try {
        if (fs.existsSync(tmpSnap)) fs.unlinkSync(tmpSnap);
      } catch {
        // Ignore cleanup failure
      }
    }
  }

  constructor(dbPath: string, legacyStorePath?: string, activeEnv: PaymentEnvironment = 'sandbox') {
    this.activeEnv = activeEnv;
    this.lockPath = `${dbPath}.lock`;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.acquireWriterLock(dbPath);
    let openedDb: DatabaseSync | null = null;
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          openedDb = new DatabaseSync(dbPath);
          openedDb.exec('PRAGMA busy_timeout = 5000;');
          openedDb.exec('PRAGMA journal_mode = WAL;');
          openedDb.exec('PRAGMA synchronous = FULL;');
          openedDb.exec('PRAGMA cache_size = -65536;');
          openedDb.exec('PRAGMA wal_autocheckpoint = 100;');
          openedDb.exec('PRAGMA foreign_keys = ON;');
          openedDb.exec('PRAGMA busy_timeout = 5000;');
          const icRows = openedDb.prepare('PRAGMA integrity_check(20);').all() as Array<{
            integrity_check?: string;
          }>;
          const icMsgs = icRows
            .map((r) => String(r.integrity_check || '').trim())
            .filter(Boolean);
          const icOk = icMsgs.length > 0 && icMsgs.every((m) => m.toLowerCase() === 'ok');
          if (!icOk) {
            if (this.isIndexOnlyIntegrityIssue(icMsgs)) {
              const tag = `pre-reindex.${Date.now()}`;
              console.warn(
                `[TELLTV-DB] Index-only SQLite issue detected (${icMsgs.join('; ')}); backing up to *.${tag} and running non-destructive REINDEX.`,
              );
              this.backupDbFiles(dbPath, tag);
              openedDb.exec('REINDEX;');
              const icAfterRows = openedDb.prepare('PRAGMA integrity_check(20);').all() as Array<{
                integrity_check?: string;
              }>;
              const icAfterMsgs = icAfterRows
                .map((r) => String(r.integrity_check || '').trim())
                .filter(Boolean);
              const icAfterOk =
                icAfterMsgs.length > 0 && icAfterMsgs.every((m) => m.toLowerCase() === 'ok');
              if (!icAfterOk) {
                throw new Error(`database disk image is malformed (${icAfterMsgs.join('; ')})`);
              }
            } else {
              throw new Error(`database disk image is malformed (${icMsgs.join('; ')})`);
            }
          }
          try {
            const avRow = openedDb.prepare('PRAGMA auto_vacuum;').get() as { auto_vacuum?: number } | undefined;
            if (avRow && Number(avRow.auto_vacuum) === 0) {
              openedDb.exec('PRAGMA auto_vacuum = INCREMENTAL;');
              openedDb.exec('VACUUM;');
            }
          } catch (avErr) {
            const avMsg = avErr instanceof Error ? avErr.message : String(avErr || '');
            if (avMsg.toLowerCase().includes('malformed') || avMsg.toLowerCase().includes('not a database')) {
              throw avErr;
            }
            // Ignore auto_vacuum initialization contention on concurrent startup
          }
          (this as { db: DatabaseSync }).db = openedDb;
          this.initSchema();
          try {
            this.saveHealthySnapshot(dbPath);
          } catch {
            // Best-effort rolling recovery snapshot
          }
          break;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err || '');
          const lowerMsg = msg.toLowerCase();
          try {
            openedDb?.close();
          } catch {
            // Ignore close error
          }
          openedDb = null;
          const isCorrupt =
            lowerMsg.includes('malformed') ||
            lowerMsg.includes('not a database') ||
            lowerMsg.includes('corrupt');
          if (attempt === 0 && isCorrupt) {
            const tsTag = Date.now();
            this.backupDbFiles(dbPath, `corrupt.${tsTag}`);
            const lastGoodPath = `${dbPath}.last-good`;
            if (this.canVerifyHealthyFile(lastGoodPath)) {
              console.warn(
                `[TELLTV-DB] SQLite corruption detected (${msg}); backed up corrupt DB to *.corrupt.${tsTag} and restoring verified snapshot ${lastGoodPath}.`,
              );
              for (const suffix of ['-wal', '-shm']) {
                const target = `${dbPath}${suffix}`;
                if (fs.existsSync(target)) {
                  try {
                    fs.unlinkSync(target);
                  } catch {
                    // Ignore sidecar cleanup error
                  }
                }
              }
              const restoreTmp = `${dbPath}.restore.${tsTag}`;
              fs.copyFileSync(lastGoodPath, restoreTmp);
              fs.renameSync(restoreTmp, dbPath);
              continue;
            }
            if (process.env.ALLOW_DESTRUCTIVE_DB_RESET !== 'true') {
              console.error(
                `[TELLTV-DB] SQLite integrity check failed (${msg}). Refusing automatic silent wipe; backup saved to *.corrupt.${tsTag}.`,
              );
              throw err;
            }
            console.warn(
              `[TELLTV-DB] Corrupt SQLite database detected (${msg}); backing up to *.corrupt.${tsTag} and reinitializing (ALLOW_DESTRUCTIVE_DB_RESET=true).`,
            );
            for (const suffix of ['', '-wal', '-shm']) {
              const target = `${dbPath}${suffix}`;
              if (fs.existsSync(target)) {
                try {
                  fs.renameSync(target, `${target}.corrupt.${tsTag}`);
                } catch {
                  try {
                    fs.unlinkSync(target);
                  } catch {
                    // Ignore cleanup error
                  }
                }
              }
            }
            continue;
          }
          throw err;
        }
      }
      if (!openedDb) {
        throw new Error('No se pudo inicializar SQLite de Tell TV.');
      }
      if (legacyStorePath && fs.existsSync(legacyStorePath)) {
        this.migrateLegacyStoreIfNeeded(legacyStorePath);
      }
    } catch (initErr) {
      this.releaseLock();
      throw initErr;
    }
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS auth_index (
        uid TEXT PRIMARY KEY,
        username TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        email TEXT NOT NULL,
        phone_e164 TEXT,
        full_name TEXT,
        location TEXT,
        photo_url TEXT,
        status TEXT NOT NULL DEFAULT 'active',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS recovery_otps (
        target TEXT PRIMARY KEY,
        otp_hash TEXT NOT NULL,
        salt TEXT NOT NULL,
        method TEXT NOT NULL,
        email TEXT NOT NULL,
        expires_at_ms INTEGER NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        used INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS wallets (
        uid TEXT PRIMARY KEY,
        balance INTEGER NOT NULL DEFAULT 0 CHECK (balance >= 0),
        total_purchased INTEGER NOT NULL DEFAULT 0,
        total_spent INTEGER NOT NULL DEFAULT 0,
        total_refunded INTEGER NOT NULL DEFAULT 0,
        extra_paid_slots_json TEXT NOT NULL DEFAULT '{}',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS token_ledger (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        type TEXT NOT NULL,
        delta INTEGER NOT NULL,
        balance_after INTEGER NOT NULL,
        reference_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        actor_uid TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_ledger_uid_created ON token_ledger(uid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_ledger_ref_type ON token_ledger(reference_id, type);

      CREATE TABLE IF NOT EXISTS payment_intents (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        email TEXT NOT NULL,
        provider TEXT NOT NULL DEFAULT 'recurrente',
        amount_usd INTEGER NOT NULL,
        currency TEXT NOT NULL DEFAULT 'USD',
        quantity INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        recurrente_checkout_id TEXT NOT NULL DEFAULT '',
        checkout_url TEXT,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        UNIQUE(uid, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_pay_uid_created ON payment_intents(uid, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_pay_checkout_id ON payment_intents(recurrente_checkout_id);

      CREATE TABLE IF NOT EXISTS processed_webhook_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL DEFAULT '',
        reference_id TEXT NOT NULL DEFAULT '',
        processed_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS reservations (
        reservation_id TEXT PRIMARY KEY,
        cycle_id TEXT NOT NULL,
        block_number INTEGER NOT NULL,
        segment_number INTEGER NOT NULL,
        slot_in_block INTEGER NOT NULL,
        segment_type TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        username TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        photo_url TEXT,
        video_id TEXT,
        video_title TEXT,
        media_url TEXT,
        duration_seconds REAL,
        aspect_width INTEGER,
        aspect_height INTEGER,
        orientation TEXT,
        status TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_resv_slot_active
        ON reservations(cycle_id, segment_number)
        WHERE status NOT IN ('cancelled', 'rejected');
      DROP INDEX IF EXISTS idx_resv_owner_cycle_active;
      DROP INDEX IF EXISTS idx_resv_owner_cycle_type_active;
      CREATE UNIQUE INDEX IF NOT EXISTS idx_resv_owner_idem
        ON reservations(owner_id, idempotency_key);
      CREATE INDEX IF NOT EXISTS idx_resv_owner_cycle_type
        ON reservations(cycle_id, owner_id, segment_type, status);
      CREATE INDEX IF NOT EXISTS idx_resv_owner_created ON reservations(owner_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS videos (
        video_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        username TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        photo_url TEXT,
        title TEXT NOT NULL,
        media_url TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_size_bytes INTEGER NOT NULL,
        duration_seconds REAL NOT NULL,
        aspect_width INTEGER NOT NULL,
        aspect_height INTEGER NOT NULL,
        orientation TEXT NOT NULL,
        file_hash TEXT NOT NULL,
        segment_type TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        block_number INTEGER NOT NULL,
        reservation_id TEXT NOT NULL,
        status TEXT NOT NULL,
        moderation_decision TEXT NOT NULL,
        moderation_confidence REAL NOT NULL DEFAULT 0,
        moderation_reasons_json TEXT NOT NULL DEFAULT '[]',
        moderation_summary TEXT NOT NULL,
        rejection_reason TEXT,
        reviewed_by TEXT,
        reviewed_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_videos_owner ON videos(owner_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_videos_hash ON videos(owner_id, cycle_id, file_hash);

      CREATE TABLE IF NOT EXISTS moderation_logs (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        username TEXT NOT NULL,
        title TEXT NOT NULL,
        source TEXT NOT NULL,
        decision TEXT NOT NULL,
        summary TEXT NOT NULL,
        actor_uid TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS incidents (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        category TEXT NOT NULL,
        severity TEXT NOT NULL,
        status TEXT NOT NULL,
        description TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        resolved_by TEXT,
        resolved_at TEXT
      );

      CREATE TABLE IF NOT EXISTS activity_logs (
        id TEXT PRIMARY KEY,
        actor_uid TEXT NOT NULL,
        actor_email TEXT NOT NULL,
        action TEXT NOT NULL,
        target_type TEXT NOT NULL,
        target_id TEXT NOT NULL,
        details TEXT NOT NULL,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_sessions (
        upload_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        reservation_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_type TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_fingerprint TEXT NOT NULL,
        total_bytes INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        part_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'in_progress',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_resume ON upload_sessions(uid, reservation_id, file_fingerprint, status);

      CREATE TABLE IF NOT EXISTS comments (
        comment_id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL DEFAULT '',
        segment_number INTEGER NOT NULL DEFAULT 1,
        author_id TEXT NOT NULL,
        author_username TEXT NOT NULL,
        author_photo_url TEXT,
        text TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        report_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comments_video ON comments(video_id, status, created_at DESC);

      CREATE TABLE IF NOT EXISTS comment_reports (
        report_id TEXT PRIMARY KEY,
        comment_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        reporter_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        reviewed_by TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_comment_reports_status ON comment_reports(status, created_at DESC);

      CREATE TABLE IF NOT EXISTS video_deletion_queue (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        reservation_id TEXT,
        owner_id TEXT,
        media_url TEXT NOT NULL,
        storage_path TEXT,
        storage_provider TEXT,
        bucket TEXT,
        reason TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 8,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
        last_attempt_at TEXT,
        processing_started_at TEXT,
        locked_by TEXT,
        bytes_freed INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        verified_absent INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_vid_del_queue_target
        ON video_deletion_queue(video_id, media_url)
        WHERE status IN ('pending', 'processing', 'retrying');
      CREATE INDEX IF NOT EXISTS idx_vid_del_due
        ON video_deletion_queue(status, next_retry_at_ms);

      CREATE TABLE IF NOT EXISTS video_deletion_logs (
        id TEXT PRIMARY KEY,
        queue_id TEXT NOT NULL,
        video_id TEXT NOT NULL,
        storage_path TEXT,
        media_url TEXT NOT NULL,
        reason TEXT NOT NULL,
        attempt_number INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_vid_del_logs_created ON video_deletion_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS deleted_accounts (
        uid TEXT PRIMARY KEY,
        email_hash TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'in_progress',
        requested_by TEXT NOT NULL,
        steps_json TEXT NOT NULL DEFAULT '{}',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 12,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        requested_at TEXT NOT NULL,
        completed_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_deleted_accounts_status ON deleted_accounts(status, next_retry_at_ms);

      CREATE TABLE IF NOT EXISTS system_deletion_queue (
        id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        target_system TEXT NOT NULL,
        target_ref TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 12,
        next_retry_at_ms INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        verified_absent INTEGER NOT NULL DEFAULT 0,
        deleted_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sys_del_queue_target
        ON system_deletion_queue(target_system, target_ref)
        WHERE status IN ('pending', 'retrying');
      CREATE INDEX IF NOT EXISTS idx_sys_del_due
        ON system_deletion_queue(status, next_retry_at_ms);

      CREATE TABLE IF NOT EXISTS user_follows (
        follower_id TEXT NOT NULL,
        target_user_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        PRIMARY KEY (follower_id, target_user_id)
      );
      CREATE INDEX IF NOT EXISTS idx_user_follows_target
        ON user_follows(target_user_id);

      CREATE TABLE IF NOT EXISTS reservation_lottery_logs (
        lottery_id TEXT PRIMARY KEY,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        window_ms INTEGER NOT NULL,
        total_requests INTEGER NOT NULL,
        unique_candidates INTEGER NOT NULL,
        winner_uid TEXT,
        reservation_id TEXT,
        status TEXT NOT NULL,
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_resv_lottery_slot_created
        ON reservation_lottery_logs(cycle_id, segment_number, created_at DESC);

      CREATE TABLE IF NOT EXISTS reservation_lottery_attempts (
        owner_id TEXT NOT NULL,
        idempotency_key TEXT NOT NULL,
        lottery_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        outcome TEXT NOT NULL,
        reservation_id TEXT,
        error_code TEXT,
        error_message TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (owner_id, idempotency_key)
      );
      CREATE INDEX IF NOT EXISTS idx_resv_lottery_attempts_lottery
        ON reservation_lottery_attempts(lottery_id);

      CREATE TABLE IF NOT EXISTS avatar_blobs (
        file_name TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        data BLOB NOT NULL,
        storage_path TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_avatar_blobs_uid
        ON avatar_blobs(uid);

      CREATE TABLE IF NOT EXISTS upload_fifo_window_state (
        cycle_id TEXT PRIMARY KEY,
        last_completed_turn INTEGER NOT NULL DEFAULT 0 CHECK (last_completed_turn >= 0 AND last_completed_turn <= 1437),
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_fifo_notifications_log (
        reservation_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        dispatched_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_fifo_notif_cycle
        ON upload_fifo_notifications_log(cycle_id, segment_number);

      CREATE TABLE IF NOT EXISTS upload_queue_grants (
        reservation_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        granted_at TEXT NOT NULL,
        notification_dispatched_at TEXT,
        notification_read_at TEXT
      );
      DELETE FROM upload_queue_grants
      WHERE rowid NOT IN (
        SELECT MIN(rowid) FROM upload_queue_grants GROUP BY cycle_id, segment_number
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_upload_queue_grants_cycle_segment
        ON upload_queue_grants(cycle_id, segment_number);
      CREATE INDEX IF NOT EXISTS idx_upload_queue_grants_uid
        ON upload_queue_grants(uid, granted_at ASC);

      CREATE TABLE IF NOT EXISTS user_upload_preferences (
        uid TEXT PRIMARY KEY,
        upload_notifications_enabled INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS fcm_device_tokens (
        token TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        platform TEXT NOT NULL DEFAULT 'web',
        user_agent TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_fcm_device_tokens_uid
        ON fcm_device_tokens(uid);

      CREATE TABLE IF NOT EXISTS upload_fcm_push_deliveries (
        reservation_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL,
        status TEXT NOT NULL,
        tokens_targeted INTEGER NOT NULL DEFAULT 0,
        tokens_sent INTEGER NOT NULL DEFAULT 0,
        tokens_failed INTEGER NOT NULL DEFAULT 0,
        tokens_pruned INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_fcm_push_deliveries_uid
        ON upload_fcm_push_deliveries(uid);

      CREATE TABLE IF NOT EXISTS user_tutorial_state (
        uid TEXT PRIMARY KEY,
        tutorial_version INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'pending',
        completed_tours_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_preparations (
        prep_id TEXT PRIMARY KEY,
        uid TEXT NOT NULL,
        reservation_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        file_name TEXT NOT NULL,
        mime_type TEXT NOT NULL,
        file_fingerprint TEXT,
        original_bytes INTEGER NOT NULL,
        received_bytes INTEGER NOT NULL DEFAULT 0,
        compressed_bytes INTEGER,
        duration_seconds REAL NOT NULL DEFAULT 0,
        width INTEGER,
        height INTEGER,
        sha256 TEXT,
        was_compressed INTEGER NOT NULL DEFAULT 0,
        part_path TEXT NOT NULL,
        output_path TEXT,
        status TEXT NOT NULL,
        error_message TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_preparations_uid
        ON upload_preparations(uid, updated_at DESC);

      CREATE TABLE IF NOT EXISTS upload_process_locks (
        lock_key TEXT PRIMARY KEY,
        owner_process TEXT NOT NULL,
        upload_id TEXT,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS ffmpeg_job_slots (
        slot_index INTEGER PRIMARY KEY,
        job_id TEXT NOT NULL,
        owner_process TEXT NOT NULL,
        kind TEXT NOT NULL,
        acquired_at TEXT NOT NULL,
        heartbeat_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS upload_job_states (
        job_id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        uid TEXT NOT NULL,
        reservation_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        compression_percent INTEGER NOT NULL DEFAULT 0,
        compression_pass INTEGER NOT NULL DEFAULT 1,
        total_passes INTEGER NOT NULL DEFAULT 5,
        storage_percent INTEGER,
        raw_bytes INTEGER NOT NULL DEFAULT 0,
        compressed_bytes INTEGER,
        duration_seconds REAL,
        width INTEGER,
        height INTEGER,
        sha256 TEXT,
        was_compressed INTEGER,
        download_url TEXT,
        message TEXT NOT NULL DEFAULT '',
        http_status INTEGER,
        error TEXT,
        code TEXT,
        supabase_error INTEGER NOT NULL DEFAULT 0,
        trace_id TEXT,
        diagnostics_json TEXT,
        result_json TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_upload_job_states_updated
        ON upload_job_states(updated_at);

      CREATE TABLE IF NOT EXISTS video_likes (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        cycle_id TEXT NOT NULL,
        owner_id TEXT NOT NULL,
        liker_uid TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(video_id, liker_uid)
      );
      CREATE INDEX IF NOT EXISTS idx_video_likes_video
        ON video_likes(video_id);
      CREATE INDEX IF NOT EXISTS idx_video_likes_cycle_owner
        ON video_likes(cycle_id, owner_id);

      CREATE TABLE IF NOT EXISTS cycle_video_stats (
        video_id TEXT PRIMARY KEY,
        cycle_id TEXT NOT NULL,
        segment_number INTEGER NOT NULL DEFAULT 0,
        owner_id TEXT NOT NULL,
        username TEXT NOT NULL,
        channel_name TEXT NOT NULL,
        photo_url TEXT,
        title TEXT NOT NULL,
        likes_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_cycle_video_stats_cycle_owner
        ON cycle_video_stats(cycle_id, owner_id);

      CREATE TABLE IF NOT EXISTS daily_winner_rankings (
        cycle_id TEXT PRIMARY KEY,
        status TEXT NOT NULL DEFAULT 'finalized',
        total_likes_in_cycle INTEGER NOT NULL DEFAULT 0,
        total_participants INTEGER NOT NULL DEFAULT 0,
        podium_json TEXT NOT NULL DEFAULT '[]',
        finalized_at TEXT NOT NULL,
        finalized_by TEXT NOT NULL DEFAULT 'system:daily-close'
      );

      CREATE TABLE IF NOT EXISTS system_maintenance_state (
        key TEXT PRIMARY KEY,
        value_text TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS mux_assets (
        video_id TEXT PRIMARY KEY,
        mux_asset_id TEXT NOT NULL,
        playback_id TEXT,
        playback_policy TEXT NOT NULL DEFAULT 'signed',
        cycle_id TEXT NOT NULL DEFAULT '',
        end_epoch_ms INTEGER NOT NULL DEFAULT 0,
        duration_seconds REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'preparing',
        confirmed_deleted INTEGER NOT NULL DEFAULT 0,
        delete_attempts INTEGER NOT NULL DEFAULT 0,
        next_retry_at_ms INTEGER,
        dwell_seconds INTEGER,
        last_error TEXT,
        created_at TEXT NOT NULL,
        deleted_at TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_mux_assets_status ON mux_assets(status, end_epoch_ms);
      CREATE INDEX IF NOT EXISTS idx_mux_assets_cycle ON mux_assets(cycle_id);
    `);

    const alterStatements = [
      "ALTER TABLE auth_index ADD COLUMN bio TEXT NOT NULL DEFAULT '';",
      "ALTER TABLE auth_index ADD COLUMN language TEXT NOT NULL DEFAULT 'en';",
      'ALTER TABLE auth_index ADD COLUMN photo_storage_path TEXT;',
      'ALTER TABLE auth_index ADD COLUMN photo_bucket TEXT;',
      'ALTER TABLE avatar_blobs ADD COLUMN bucket_name TEXT;',
      'ALTER TABLE avatar_blobs ADD COLUMN file_hash TEXT;',
      'ALTER TABLE videos ADD COLUMN storage_path TEXT;',
      "ALTER TABLE videos ADD COLUMN storage_provider TEXT NOT NULL DEFAULT 'local';",
      'ALTER TABLE videos ADD COLUMN supabase_path TEXT;',
      'ALTER TABLE videos ADD COLUMN end_epoch_ms INTEGER;',
      'ALTER TABLE videos ADD COLUMN is_admin_managed INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE videos ADD COLUMN scheduled_date TEXT;',
      'ALTER TABLE videos ADD COLUMN p2p_manifest_json TEXT;',
      'ALTER TABLE wallets ADD COLUMN sandbox_balance INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE wallets ADD COLUMN live_balance INTEGER NOT NULL DEFAULT 0;',
      "ALTER TABLE token_ledger ADD COLUMN env TEXT NOT NULL DEFAULT 'sandbox';",
      "ALTER TABLE payment_intents ADD COLUMN env TEXT NOT NULL DEFAULT 'sandbox';",
      "ALTER TABLE reservations ADD COLUMN env TEXT NOT NULL DEFAULT 'sandbox';",
      'ALTER TABLE reservations ADD COLUMN is_admin_reservation INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE upload_sessions ADD COLUMN tus_upload_url TEXT;',
      'ALTER TABLE upload_sessions ADD COLUMN optimized_path TEXT;',
      'ALTER TABLE upload_sessions ADD COLUMN target_supabase_path TEXT;',
      'ALTER TABLE upload_sessions ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE upload_sessions ADD COLUMN last_error_stage TEXT;',
      'ALTER TABLE upload_sessions ADD COLUMN last_error_status INTEGER;',
      'ALTER TABLE upload_sessions ADD COLUMN last_error_message TEXT;',
      "ALTER TABLE upload_sessions ADD COLUMN lifecycle_state TEXT DEFAULT 'uploading';",
      'ALTER TABLE upload_sessions ADD COLUMN last_heartbeat_at TEXT;',
      'ALTER TABLE upload_sessions ADD COLUMN transfer_verified INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE upload_preparations ADD COLUMN file_fingerprint TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN storage_provider TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN bucket TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN last_attempt_at TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN processing_started_at TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN locked_by TEXT;',
      'ALTER TABLE video_deletion_queue ADD COLUMN bytes_freed INTEGER NOT NULL DEFAULT 0;',
    ];
    for (const stmt of alterStatements) {
      try {
        this.db.exec(stmt);
      } catch {
        // Column already exists
      }
    }

    try {
      this.db.exec(
        `DROP INDEX IF EXISTS idx_vid_del_queue_target;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_vid_del_queue_target
           ON video_deletion_queue(video_id, media_url)
           WHERE status IN ('pending', 'processing', 'retrying');`,
      );
    } catch {
      // Ignore if legacy duplicate rows exist before explicit cleanup
    }

    // Backfill legacy sandbox_balance safely when migrating existing wallets
    try {
      this.db.exec(
        'UPDATE wallets SET sandbox_balance = balance WHERE balance > 0 AND sandbox_balance = 0 AND live_balance = 0;',
      );
    } catch {
      // Ignore
    }

    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_username_active ON auth_index(username) WHERE status != 'deleted';",
      );
    } catch {
      // Ignore if legacy duplicate rows exist before explicit cleanup
    }
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_phone_active ON auth_index(phone_e164) WHERE status != 'deleted' AND phone_e164 IS NOT NULL AND phone_e164 != '';",
      );
    } catch {
      // Ignore if legacy duplicate rows exist before explicit cleanup
    }
    try {
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_ledger_unique_ref_type ON token_ledger(reference_id, type) WHERE reference_id != '';",
      );
    } catch {
      // Ignore if legacy rows exist before constraint
    }
    try {
      this.db.exec(
        `DROP INDEX IF EXISTS idx_resv_owner_cycle_type_uniq;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_resv_normal_owner_cycle_uniq
           ON reservations(owner_id, cycle_id)
           WHERE is_admin_reservation = 0 AND status NOT IN ('cancelled', 'rejected', 'expired');`,
      );
    } catch {
      // Ignore if legacy rows exist before constraint
    }
    try {
      this.db.exec(
        `DROP INDEX IF EXISTS idx_resv_slot_active;
         CREATE UNIQUE INDEX IF NOT EXISTS idx_resv_slot_active
           ON reservations(cycle_id, segment_number)
           WHERE status NOT IN ('cancelled', 'rejected', 'expired');`,
      );
    } catch {
      // Ignore if legacy rows exist before constraint
    }
    try {
      this.db.exec(
        'CREATE INDEX IF NOT EXISTS idx_upload_prep_resume ON upload_preparations(uid, reservation_id, file_fingerprint, status);',
      );
    } catch {
      // Ignore
    }
  }

  private savepointCounter = 0;
  private txDepth = 0;

  public transaction<T>(fn: () => T): T {
    if (this.txDepth > 0 || this.db.isTransaction) {
      const spName = `telltv_sp_${++this.savepointCounter}`;
      this.db.exec(`SAVEPOINT ${spName};`);
      this.txDepth += 1;
      try {
        const result = fn();
        this.db.exec(`RELEASE SAVEPOINT ${spName};`);
        return result;
      } catch (err) {
        try {
          this.db.exec(`ROLLBACK TO SAVEPOINT ${spName};`);
          this.db.exec(`RELEASE SAVEPOINT ${spName};`);
        } catch {
          // Ignore savepoint rollback errors
        }
        throw err;
      } finally {
        this.txDepth = Math.max(0, this.txDepth - 1);
      }
    }

    this.db.exec('BEGIN IMMEDIATE;');
    this.txDepth = 1;
    try {
      const result = fn();
      this.db.exec('COMMIT;');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK;');
      } catch {
        // Ignore rollback errors
      }
      throw err;
    } finally {
      this.txDepth = 0;
    }
  }

  private migrateLegacyStoreIfNeeded(legacyPath: string): void {
    try {
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const legacy = JSON.parse(raw) as {
        authIndex?: Record<string, AuthIndexEntry>;
        wallets?: Record<string, WalletRecord>;
        tokenLedger?: TokenLedgerEntry[] | Record<string, TokenLedgerEntry>;
        paymentIntents?: PaymentIntentRecord[] | Record<string, PaymentIntentRecord>;
        processedWebhookEvents?: Record<string, string>;
        reservations?: ReservationRecord[] | Record<string, ReservationRecord>;
        videos?: ServerVideoRecord[] | Record<string, ServerVideoRecord>;
        moderationLogs?: ModerationLogRecord[] | Record<string, ModerationLogRecord>;
        incidents?: IncidentRecord[] | Record<string, IncidentRecord>;
        activityLogs?: ActivityLogRecord[];
      };

      const existingResvCount = (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM reservations').get() as { cnt: number }
      ).cnt;
      const existingVideoCount = (
        this.db.prepare('SELECT COUNT(*) AS cnt FROM videos').get() as { cnt: number }
      ).cnt;
      const countRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM auth_index').get() as { cnt: number };
      const walletRow = this.db.prepare('SELECT COUNT(*) AS cnt FROM wallets').get() as { cnt: number };

      const needsCoreMigration = countRow.cnt === 0 && walletRow.cnt === 0;
      const legacyReservationsList: ReservationRecord[] = Array.isArray(legacy.reservations)
        ? legacy.reservations
        : Object.values(legacy.reservations || {});
      const legacyVideosList: ServerVideoRecord[] = Array.isArray(legacy.videos)
        ? legacy.videos
        : Object.values(legacy.videos || {});
      const needsMediaRecovery =
        (existingResvCount === 0 && legacyReservationsList.length > 0) ||
        (existingVideoCount === 0 && legacyVideosList.length > 0);

      if (!needsCoreMigration && !needsMediaRecovery) return;
      const nowMs = Date.now();
      const clock = computeBroadcastClock(nowMs);

      this.transaction(() => {
        if (needsCoreMigration) {
          for (const u of Object.values(legacy.authIndex || {})) {
            if (u.status === 'deleted' || this.isAccountDeleted(u.uid)) continue;
            this.upsertAuthIndex(u);
          }
          for (const w of Object.values(legacy.wallets || {})) {
            if (this.isAccountDeleted(w.uid)) continue;
            this.db
              .prepare(
                `INSERT OR IGNORE INTO wallets (uid, balance, total_purchased, total_spent, total_refunded, extra_paid_slots_json, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                w.uid,
                Math.max(0, w.balance || 0),
                w.totalPurchased || 0,
                w.totalSpent || 0,
                w.totalRefunded || 0,
                JSON.stringify(w.extraPaidSlotsByCycle || {}),
                w.updatedAt || new Date().toISOString(),
              );
          }
          const legacyLedger: TokenLedgerEntry[] = Array.isArray(legacy.tokenLedger)
            ? legacy.tokenLedger
            : Object.values(legacy.tokenLedger || {});
          for (const l of legacyLedger) {
            this.insertLedger(l);
          }
          const legacyIntents: PaymentIntentRecord[] = Array.isArray(legacy.paymentIntents)
            ? legacy.paymentIntents
            : Object.values(legacy.paymentIntents || {});
          for (const p of legacyIntents) {
            this.db
              .prepare(
                `INSERT OR IGNORE INTO payment_intents
                 (id, uid, email, provider, amount_usd, currency, quantity, status, recurrente_checkout_id, checkout_url, idempotency_key, created_at, updated_at)
                 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              )
              .run(
                p.id,
                p.uid,
                p.email,
                p.provider || 'recurrente',
                p.amountUsd || 7,
                p.currency || 'USD',
                p.quantity || 1,
                p.status,
                p.recurrenteCheckoutId || '',
                p.checkoutUrl || null,
                p.idempotencyKey,
                p.createdAt,
                p.updatedAt,
              );
          }
          for (const [evId, ts] of Object.entries(legacy.processedWebhookEvents || {})) {
            this.db
              .prepare(
                'INSERT OR IGNORE INTO processed_webhook_events (event_id, event_type, reference_id, processed_at) VALUES (?, ?, ?, ?)',
              )
              .run(evId, 'legacy', '', ts);
          }
        }

        // Anti-resurrection: never restore past-cycle, cancelled, rejected, expired, or broadcasted reservations
        for (const r of legacyReservationsList) {
          if (this.isAccountDeleted(r.ownerId)) continue;
          if (
            r.status === 'cancelled' ||
            r.status === 'rejected' ||
            r.status === 'expired' ||
            r.status === 'broadcasted' ||
            r.cycleId < clock.cycleId
          ) {
            continue;
          }
          const slot = buildSlotDefinition(r.cycleId, r.segmentNumber);
          if (slot.endEpochMs <= nowMs) continue;
          const exists = this.getReservationById(r.reservationId);
          if (!exists) {
            const migratedResv: ReservationRecord = {
              ...r,
              status: r.status === 'pending_review' && r.videoId ? 'scheduled' : r.status,
            };
            try {
              this.insertReservation(migratedResv);
            } catch (err) {
              console.warn(`Skipped legacy reservation ${r.reservationId}:`, err);
            }
          }
        }

        // Anti-resurrection: never restore ended, cancelled, rejected, expired, or broadcasted videos (only active future/saved)
        for (const v of legacyVideosList) {
          if (this.isAccountDeleted(v.ownerId)) continue;
          if (
            v.status !== 'saved' &&
            (v.status === 'cancelled' ||
              v.status === 'rejected' ||
              v.status === 'expired' ||
              v.status === 'broadcasted' ||
              (v.cycleId && v.cycleId < clock.cycleId) ||
              (typeof v.endEpochMs === 'number' && v.endEpochMs > 0 && v.endEpochMs <= nowMs))
          ) {
            continue;
          }
          const exists = this.getVideoById(v.videoId);
          if (!exists) {
            const migratedVideo: ServerVideoRecord = {
              ...v,
              status: v.status === 'pending_review' ? 'scheduled' : v.status,
            };
            this.upsertVideo(migratedVideo);
          }
        }
        const legacyModLogs: ModerationLogRecord[] = Array.isArray(legacy.moderationLogs)
          ? legacy.moderationLogs
          : Object.values(legacy.moderationLogs || {});
        for (const m of legacyModLogs) {
          this.insertModerationLog(m);
        }
        const legacyIncidents: IncidentRecord[] = Array.isArray(legacy.incidents)
          ? legacy.incidents
          : Object.values(legacy.incidents || {});
        for (const inc of legacyIncidents) {
          this.insertIncident(inc);
        }
        // Minimal retention: do NOT import legacy behavioral activityLogs
      });
    } catch (err) {
      console.warn('Legacy store migration warning:', err);
    }
  }

  public getOrCreateWallet(uid: string, env: PaymentEnvironment = this.activeEnv): WalletRecord {
    const existing = this.db.prepare('SELECT * FROM wallets WHERE uid = ?').get(uid) as
      | {
          uid: string;
          balance: number;
          sandbox_balance?: number;
          live_balance?: number;
          total_purchased: number;
          total_spent: number;
          total_refunded: number;
          extra_paid_slots_json: string;
          updated_at: string;
        }
      | undefined;
    if (existing) {
      const sandboxBalance = Number(existing.sandbox_balance ?? existing.balance ?? 0);
      const liveBalance = Number(existing.live_balance ?? 0);
      const activeBalance = env === 'live' ? liveBalance : sandboxBalance;
      return {
        uid: existing.uid,
        balance: activeBalance,
        sandboxBalance,
        liveBalance,
        totalPurchased: existing.total_purchased,
        totalSpent: existing.total_spent,
        totalRefunded: existing.total_refunded,
        extraPaidSlotsByCycle: JSON.parse(existing.extra_paid_slots_json || '{}'),
        updatedAt: existing.updated_at,
      };
    }
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT OR IGNORE INTO wallets (uid, balance, sandbox_balance, live_balance, total_purchased, total_spent, total_refunded, extra_paid_slots_json, updated_at)
         VALUES (?, 0, 0, 0, 0, 0, 0, '{}', ?)`,
      )
      .run(uid, now);
    return {
      uid,
      balance: 0,
      sandboxBalance: 0,
      liveBalance: 0,
      totalPurchased: 0,
      totalSpent: 0,
      totalRefunded: 0,
      extraPaidSlotsByCycle: {},
      updatedAt: now,
    };
  }

  public saveWallet(wallet: WalletRecord, env: PaymentEnvironment = this.activeEnv): void {
    const currentRow = this.db
      .prepare('SELECT sandbox_balance, live_balance FROM wallets WHERE uid = ?')
      .get(wallet.uid) as { sandbox_balance?: number; live_balance?: number } | undefined;
    const sandboxBalance =
      env === 'sandbox'
        ? Math.max(0, wallet.balance)
        : Math.max(0, wallet.sandboxBalance ?? currentRow?.sandbox_balance ?? 0);
    const liveBalance =
      env === 'live'
        ? Math.max(0, wallet.balance)
        : Math.max(0, wallet.liveBalance ?? currentRow?.live_balance ?? 0);
    const activeBalance = this.activeEnv === 'live' ? liveBalance : sandboxBalance;

    this.db
      .prepare(
        `UPDATE wallets
         SET balance = ?, sandbox_balance = ?, live_balance = ?, total_purchased = ?, total_spent = ?, total_refunded = ?, extra_paid_slots_json = ?, updated_at = ?
         WHERE uid = ?`,
      )
      .run(
        activeBalance,
        sandboxBalance,
        liveBalance,
        wallet.totalPurchased,
        wallet.totalSpent,
        wallet.totalRefunded,
        JSON.stringify(wallet.extraPaidSlotsByCycle || {}),
        wallet.updatedAt,
        wallet.uid,
      );
  }

  public getAllWalletsMap(env: PaymentEnvironment = this.activeEnv): Record<string, WalletRecord> {
    const rows = this.db.prepare('SELECT * FROM wallets').all() as Array<{
      uid: string;
      balance: number;
      sandbox_balance?: number;
      live_balance?: number;
      total_purchased: number;
      total_spent: number;
      total_refunded: number;
      extra_paid_slots_json: string;
      updated_at: string;
    }>;
    const map: Record<string, WalletRecord> = {};
    for (const r of rows) {
      const sandboxBalance = Number(r.sandbox_balance ?? r.balance ?? 0);
      const liveBalance = Number(r.live_balance ?? 0);
      map[r.uid] = {
        uid: r.uid,
        balance: env === 'live' ? liveBalance : sandboxBalance,
        sandboxBalance,
        liveBalance,
        totalPurchased: r.total_purchased,
        totalSpent: r.total_spent,
        totalRefunded: r.total_refunded,
        extraPaidSlotsByCycle: JSON.parse(r.extra_paid_slots_json || '{}'),
        updatedAt: r.updated_at,
      };
    }
    return map;
  }

  public insertLedger(entry: TokenLedgerEntry): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO token_ledger (id, uid, type, delta, balance_after, reference_id, reason, actor_uid, env, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.id,
        entry.uid,
        entry.type,
        entry.delta,
        entry.balanceAfter,
        entry.referenceId,
        entry.reason,
        entry.actorUid,
        entry.env || this.activeEnv,
        entry.createdAt,
      );
  }

  public getLedgerByUid(uid: string, limit = 100): TokenLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM token_ledger WHERE uid = ? ORDER BY created_at DESC LIMIT ?')
      .all(uid, limit) as Array<{
      id: string;
      uid: string;
      type: TokenLedgerEntry['type'];
      delta: number;
      balance_after: number;
      reference_id: string;
      reason: string;
      actor_uid: string;
      env?: PaymentEnvironment;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      uid: r.uid,
      type: r.type,
      delta: r.delta,
      balanceAfter: r.balance_after,
      referenceId: r.reference_id,
      reason: r.reason,
      actorUid: r.actor_uid,
      env: r.env || 'sandbox',
      createdAt: r.created_at,
    }));
  }

  public getAllLedger(limit = 300): TokenLedgerEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM token_ledger ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      uid: string;
      type: TokenLedgerEntry['type'];
      delta: number;
      balance_after: number;
      reference_id: string;
      reason: string;
      actor_uid: string;
      env?: PaymentEnvironment;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      uid: r.uid,
      type: r.type,
      delta: r.delta,
      balanceAfter: r.balance_after,
      referenceId: r.reference_id,
      reason: r.reason,
      actorUid: r.actor_uid,
      env: r.env || 'sandbox',
      createdAt: r.created_at,
    }));
  }

  public hasLedgerReference(referenceId: string, type: TokenLedgerEntry['type']): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM token_ledger WHERE reference_id = ? AND type = ? LIMIT 1')
      .get(referenceId, type);
    return Boolean(row);
  }

  public appendActivityLog(
    actorUid: string,
    actorEmail: string,
    action: string,
    targetType: string,
    targetId: string,
    details: string,
  ): void {
    this.db
      .prepare(
        `INSERT INTO activity_logs (id, actor_uid, actor_email, action, target_type, target_id, details, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        `act_${crypto.randomUUID()}`,
        actorUid,
        actorEmail,
        action,
        targetType,
        targetId,
        details,
        new Date().toISOString(),
      );
  }

  public getActivityLogs(limit = 200): ActivityLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      actor_uid: string;
      actor_email: string;
      action: string;
      target_type: string;
      target_id: string;
      details: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      actorUid: r.actor_uid,
      actorEmail: r.actor_email,
      action: r.action,
      targetType: r.target_type,
      targetId: r.target_id,
      details: r.details,
      createdAt: r.created_at,
    }));
  }

  // --- Auth Index ---
  public getAuthByUid(uid: string): AuthIndexEntry | null {
    const row = this.db.prepare('SELECT * FROM auth_index WHERE uid = ?').get(uid) as
      | {
          uid: string;
          username: string;
          channel_name: string;
          email: string;
          phone_e164: string | null;
          full_name: string | null;
          location: string | null;
          bio?: string | null;
          language?: string | null;
          photo_url: string | null;
          photo_storage_path?: string | null;
          photo_bucket?: string | null;
          status: AuthIndexEntry['status'];
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      uid: row.uid,
      username: row.username,
      channelName: row.channel_name,
      email: row.email,
      phoneE164: row.phone_e164 || undefined,
      fullName: row.full_name || undefined,
      location: row.location || undefined,
      bio: typeof row.bio === 'string' ? row.bio : '',
      language: row.language === 'es' ? 'es' : 'en',
      photoUrl: row.photo_url || undefined,
      photoStoragePath: row.photo_storage_path || undefined,
      photoBucket: row.photo_bucket || undefined,
      status: row.status,
      updatedAt: row.updated_at,
    };
  }

  public getAllAuthEntries(): AuthIndexEntry[] {
    const rows = this.db.prepare('SELECT * FROM auth_index ORDER BY updated_at DESC').all() as Array<{
      uid: string;
      username: string;
      channel_name: string;
      email: string;
      phone_e164: string | null;
      full_name: string | null;
      location: string | null;
      bio?: string | null;
      language?: string | null;
      photo_url: string | null;
      photo_storage_path?: string | null;
      photo_bucket?: string | null;
      status: AuthIndexEntry['status'];
      updated_at: string;
    }>;
    return rows.map((row) => ({
      uid: row.uid,
      username: row.username,
      channelName: row.channel_name,
      email: row.email,
      phoneE164: row.phone_e164 || undefined,
      fullName: row.full_name || undefined,
      location: row.location || undefined,
      bio: typeof row.bio === 'string' ? row.bio : '',
      language: row.language === 'es' ? 'es' : 'en',
      photoUrl: row.photo_url || undefined,
      photoStoragePath: row.photo_storage_path || undefined,
      photoBucket: row.photo_bucket || undefined,
      status: row.status,
      updatedAt: row.updated_at,
    }));
  }

  public upsertAuthIndex(entry: AuthIndexEntry): void {
    const safeLang: 'en' | 'es' = entry.language === 'es' ? 'es' : 'en';
    this.db
      .prepare(
        `INSERT INTO auth_index (uid, username, channel_name, email, phone_e164, full_name, location, bio, language, photo_url, photo_storage_path, photo_bucket, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           username = excluded.username,
           channel_name = excluded.channel_name,
           email = excluded.email,
           phone_e164 = excluded.phone_e164,
           full_name = excluded.full_name,
           location = excluded.location,
           bio = excluded.bio,
           language = excluded.language,
           photo_url = excluded.photo_url,
           photo_storage_path = excluded.photo_storage_path,
           photo_bucket = excluded.photo_bucket,
           status = excluded.status,
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.uid,
        entry.username,
        entry.channelName,
        entry.email,
        entry.phoneE164 || null,
        null, // Strict allowlist: never store full_name in persistent auth_index
        null, // Strict allowlist: never store location in persistent auth_index
        typeof entry.bio === 'string' ? entry.bio : '',
        safeLang,
        entry.photoUrl || null,
        entry.photoStoragePath || null,
        entry.photoBucket || null,
        entry.status,
        entry.updatedAt,
      );
  }

  public updateUserPhoto(
    uid: string,
    params: { photoUrl: string | null; photoStoragePath: string | null; photoBucket: string | null },
  ): AuthIndexEntry | null {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        'UPDATE auth_index SET photo_url = ?, photo_storage_path = ?, photo_bucket = ?, updated_at = ? WHERE uid = ?',
      )
      .run(params.photoUrl, params.photoStoragePath, params.photoBucket, nowIso, uid);
    return this.getAuthByUid(uid);
  }

  public updateUserBio(uid: string, bio: string): AuthIndexEntry | null {
    const cleanBio = String(bio || '').trim().slice(0, 300);
    const nowIso = new Date().toISOString();
    this.db
      .prepare('UPDATE auth_index SET bio = ?, updated_at = ? WHERE uid = ?')
      .run(cleanBio, nowIso, uid);
    return this.getAuthByUid(uid);
  }

  public updateUserLanguage(uid: string, language: 'en' | 'es'): AuthIndexEntry | null {
    const safeLang: 'en' | 'es' = language === 'es' ? 'es' : 'en';
    const nowIso = new Date().toISOString();
    this.db
      .prepare('UPDATE auth_index SET language = ?, updated_at = ? WHERE uid = ?')
      .run(safeLang, nowIso, uid);
    return this.getAuthByUid(uid);
  }

  public upsertAvatarBlob(entry: {
    fileName: string;
    uid: string;
    mimeType: string;
    data: Buffer;
    storagePath?: string;
    bucketName?: string;
    fileHash?: string;
  }): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO avatar_blobs (file_name, uid, mime_type, data, storage_path, bucket_name, file_hash, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(file_name) DO UPDATE SET
           uid = excluded.uid,
           mime_type = excluded.mime_type,
           data = excluded.data,
           storage_path = COALESCE(excluded.storage_path, avatar_blobs.storage_path),
           bucket_name = COALESCE(excluded.bucket_name, avatar_blobs.bucket_name),
           file_hash = COALESCE(excluded.file_hash, avatar_blobs.file_hash),
           updated_at = excluded.updated_at`,
      )
      .run(
        entry.fileName,
        entry.uid,
        entry.mimeType,
        entry.data,
        entry.storagePath || null,
        entry.bucketName || null,
        entry.fileHash || null,
        nowIso,
      );
  }

  public getAvatarBlob(fileName: string): AvatarBlobRecord | null {
    const row = this.db
      .prepare(
        'SELECT file_name, uid, mime_type, data, storage_path, bucket_name, file_hash, updated_at FROM avatar_blobs WHERE file_name = ?',
      )
      .get(fileName) as
      | {
          file_name: string;
          uid: string;
          mime_type: string;
          data: Uint8Array;
          storage_path: string | null;
          bucket_name?: string | null;
          file_hash?: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      fileName: row.file_name,
      uid: row.uid,
      mimeType: row.mime_type,
      data: Buffer.from(row.data),
      storagePath: row.storage_path || undefined,
      bucketName: row.bucket_name || undefined,
      fileHash: row.file_hash || undefined,
      updatedAt: row.updated_at,
    };
  }

  public getAvatarBlobByUidAndHash(uid: string, fileHash: string): AvatarBlobRecord | null {
    if (!uid || !fileHash) return null;
    const row = this.db
      .prepare(
        'SELECT file_name, uid, mime_type, data, storage_path, bucket_name, file_hash, updated_at FROM avatar_blobs WHERE uid = ? AND file_hash = ? ORDER BY updated_at DESC LIMIT 1',
      )
      .get(uid, fileHash) as
      | {
          file_name: string;
          uid: string;
          mime_type: string;
          data: Uint8Array;
          storage_path: string | null;
          bucket_name?: string | null;
          file_hash?: string | null;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      fileName: row.file_name,
      uid: row.uid,
      mimeType: row.mime_type,
      data: Buffer.from(row.data),
      storagePath: row.storage_path || undefined,
      bucketName: row.bucket_name || undefined,
      fileHash: row.file_hash || undefined,
      updatedAt: row.updated_at,
    };
  }

  public getAvatarBlobsByUid(uid: string): AvatarBlobRecord[] {
    const rows = this.db
      .prepare(
        'SELECT file_name, uid, mime_type, data, storage_path, bucket_name, file_hash, updated_at FROM avatar_blobs WHERE uid = ? ORDER BY updated_at DESC',
      )
      .all(uid) as Array<{
      file_name: string;
      uid: string;
      mime_type: string;
      data: Uint8Array;
      storage_path: string | null;
      bucket_name?: string | null;
      file_hash?: string | null;
      updated_at: string;
    }>;
    return rows.map((row) => ({
      fileName: row.file_name,
      uid: row.uid,
      mimeType: row.mime_type,
      data: Buffer.from(row.data),
      storagePath: row.storage_path || undefined,
      bucketName: row.bucket_name || undefined,
      fileHash: row.file_hash || undefined,
      updatedAt: row.updated_at,
    }));
  }

  public deleteAvatarBlob(fileName: string): void {
    if (!fileName) return;
    this.db.prepare('DELETE FROM avatar_blobs WHERE file_name = ?').run(fileName);
  }

  // --- Payment Intents & Webhooks ---
  private mapPaymentRow(r: {
    id: string;
    uid: string;
    email: string;
    provider: 'recurrente';
    amount_usd: number;
    currency: 'USD';
    quantity: number;
    status: PaymentIntentRecord['status'];
    recurrente_checkout_id: string;
    checkout_url: string | null;
    idempotency_key: string;
    env?: PaymentEnvironment;
    created_at: string;
    updated_at: string;
  }): PaymentIntentRecord {
    return {
      id: r.id,
      uid: r.uid,
      email: r.email,
      provider: r.provider,
      amountUsd: r.amount_usd,
      currency: r.currency,
      quantity: r.quantity,
      status: r.status,
      recurrenteCheckoutId: r.recurrente_checkout_id,
      checkoutUrl: r.checkout_url || undefined,
      idempotencyKey: r.idempotency_key,
      env: r.env || 'sandbox',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public getPaymentByIdempotency(uid: string, idempotencyKey: string): PaymentIntentRecord | null {
    const row = this.db
      .prepare('SELECT * FROM payment_intents WHERE uid = ? AND idempotency_key = ?')
      .get(uid, idempotencyKey) as Parameters<TellTvDb['mapPaymentRow']>[0] | undefined;
    return row ? this.mapPaymentRow(row) : null;
  }

  public findPaymentIntent(paymentIntentId?: string, checkoutId?: string): PaymentIntentRecord | null {
    if (paymentIntentId) {
      const row = this.db
        .prepare('SELECT * FROM payment_intents WHERE id = ?')
        .get(paymentIntentId) as Parameters<TellTvDb['mapPaymentRow']>[0] | undefined;
      if (row) return this.mapPaymentRow(row);
    }
    if (checkoutId) {
      const row = this.db
        .prepare('SELECT * FROM payment_intents WHERE recurrente_checkout_id = ?')
        .get(checkoutId) as Parameters<TellTvDb['mapPaymentRow']>[0] | undefined;
      if (row) return this.mapPaymentRow(row);
    }
    return null;
  }

  public getPaymentsByUid(uid: string, limit = 50): PaymentIntentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM payment_intents WHERE uid = ? ORDER BY created_at DESC LIMIT ?')
      .all(uid, limit) as Array<Parameters<TellTvDb['mapPaymentRow']>[0]>;
    return rows.map((r) => this.mapPaymentRow(r));
  }

  public getAllPayments(limit = 200): PaymentIntentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM payment_intents ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapPaymentRow']>[0]>;
    return rows.map((r) => this.mapPaymentRow(r));
  }

  public upsertPaymentIntent(p: PaymentIntentRecord): void {
    this.db
      .prepare(
        `INSERT INTO payment_intents
         (id, uid, email, provider, amount_usd, currency, quantity, status, recurrente_checkout_id, checkout_url, idempotency_key, env, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           status = excluded.status,
           recurrente_checkout_id = excluded.recurrente_checkout_id,
           checkout_url = excluded.checkout_url,
           env = excluded.env,
           updated_at = excluded.updated_at`,
      )
      .run(
        p.id,
        p.uid,
        p.email,
        p.provider,
        p.amountUsd,
        p.currency,
        p.quantity,
        p.status,
        p.recurrenteCheckoutId,
        p.checkoutUrl || null,
        p.idempotencyKey,
        p.env || this.activeEnv,
        p.createdAt,
        p.updatedAt,
      );
  }

  public hasWebhookEvent(eventId: string): boolean {
    const row = this.db
      .prepare('SELECT 1 FROM processed_webhook_events WHERE event_id = ?')
      .get(eventId);
    return Boolean(row);
  }

  public recordWebhookEvent(eventId: string, eventType: string, referenceId: string): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO processed_webhook_events (event_id, event_type, reference_id, processed_at) VALUES (?, ?, ?, ?)',
      )
      .run(eventId, eventType, referenceId, new Date().toISOString());
  }

  // --- Reservations ---
  private mapReservationRow(r: {
    reservation_id: string;
    cycle_id: string;
    block_number: number;
    segment_number: number;
    slot_in_block: 1 | 2 | 3;
    segment_type: 'paid' | 'free';
    owner_id: string;
    username: string;
    channel_name: string;
    photo_url: string | null;
    video_id: string | null;
    video_title: string | null;
    media_url: string | null;
    duration_seconds: number | null;
    aspect_width: number | null;
    aspect_height: number | null;
    orientation: 'vertical' | 'horizontal' | 'square' | null;
    status: ReservationRecord['status'];
    idempotency_key: string;
    is_admin_reservation?: number;
    env?: PaymentEnvironment;
    created_at: string;
    updated_at: string;
  }): ReservationRecord {
    return {
      reservationId: r.reservation_id,
      cycleId: r.cycle_id,
      blockNumber: r.block_number,
      segmentNumber: r.segment_number,
      slotInBlock: r.slot_in_block,
      segmentType: r.segment_type,
      ownerId: r.owner_id,
      username: r.username,
      channelName: r.channel_name,
      photoUrl: r.photo_url || undefined,
      videoId: r.video_id || undefined,
      videoTitle: r.video_title || undefined,
      mediaUrl: r.media_url || undefined,
      durationSeconds: r.duration_seconds ?? undefined,
      aspectWidth: r.aspect_width ?? undefined,
      aspectHeight: r.aspect_height ?? undefined,
      orientation: r.orientation || undefined,
      status: r.status,
      idempotencyKey: r.idempotency_key,
      isAdminReservation: Boolean(r.is_admin_reservation),
      env: r.env || 'sandbox',
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public insertReservation(r: ReservationRecord): void {
    this.db
      .prepare(
        `INSERT INTO reservations
         (reservation_id, cycle_id, block_number, segment_number, slot_in_block, segment_type, owner_id, username, channel_name, photo_url, video_id, video_title, media_url, duration_seconds, aspect_width, aspect_height, orientation, status, idempotency_key, is_admin_reservation, env, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        r.reservationId,
        r.cycleId,
        r.blockNumber,
        r.segmentNumber,
        r.slotInBlock,
        r.segmentType,
        r.ownerId,
        r.username,
        r.channelName,
        r.photoUrl || null,
        r.videoId || null,
        r.videoTitle || null,
        r.mediaUrl || null,
        r.durationSeconds ?? null,
        r.aspectWidth ?? null,
        r.aspectHeight ?? null,
        r.orientation || null,
        r.status,
        r.idempotencyKey,
        r.isAdminReservation ? 1 : 0,
        r.env || this.activeEnv,
        r.createdAt,
        r.updatedAt,
      );
  }

  public updateReservation(r: ReservationRecord): void {
    this.db
      .prepare(
        `UPDATE reservations SET
          cycle_id = ?, block_number = ?, segment_number = ?, slot_in_block = ?, segment_type = ?,
          username = ?, channel_name = ?, photo_url = ?, video_id = ?, video_title = ?, media_url = ?,
          duration_seconds = ?, aspect_width = ?, aspect_height = ?, orientation = ?, status = ?,
          is_admin_reservation = ?, updated_at = ?
         WHERE reservation_id = ?`,
      )
      .run(
        r.cycleId,
        r.blockNumber,
        r.segmentNumber,
        r.slotInBlock,
        r.segmentType,
        r.username,
        r.channelName,
        r.photoUrl || null,
        r.videoId || null,
        r.videoTitle || null,
        r.mediaUrl || null,
        r.durationSeconds ?? null,
        r.aspectWidth ?? null,
        r.aspectHeight ?? null,
        r.orientation || null,
        r.status,
        r.isAdminReservation ? 1 : 0,
        r.updatedAt,
        r.reservationId,
      );
  }

  public getReservationById(reservationId: string): ReservationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM reservations WHERE reservation_id = ?')
      .get(reservationId) as Parameters<TellTvDb['mapReservationRow']>[0] | undefined;
    return row ? this.mapReservationRow(row) : null;
  }

  public getActiveReservationsByCycle(cycleId: string): ReservationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM reservations WHERE cycle_id = ? AND status NOT IN ('cancelled', 'rejected', 'expired') ORDER BY segment_number ASC`,
      )
      .all(cycleId) as Array<Parameters<TellTvDb['mapReservationRow']>[0]>;
    return rows.map((r) => this.mapReservationRow(r));
  }

  public getReservationsByCycleRange(startCycleId: string, endCycleId: string): ReservationRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM reservations
         WHERE cycle_id >= ? AND cycle_id <= ? AND status NOT IN ('cancelled', 'rejected')
         ORDER BY cycle_id ASC, segment_number ASC`,
      )
      .all(startCycleId, endCycleId) as Array<Parameters<TellTvDb['mapReservationRow']>[0]>;
    return rows.map((r) => this.mapReservationRow(r));
  }

  public getReservationsByUid(uid: string, limit = 100): ReservationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM reservations WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(uid, limit) as Array<Parameters<TellTvDb['mapReservationRow']>[0]>;
    return rows.map((r) => this.mapReservationRow(r));
  }

  public getAllReservations(limit = 2500): ReservationRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM reservations ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapReservationRow']>[0]>;
    return rows.map((r) => this.mapReservationRow(r));
  }

  // --- Videos & Moderation ---
  private mapVideoRow(r: {
    video_id: string;
    owner_id: string;
    username: string;
    channel_name: string;
    photo_url: string | null;
    title: string;
    media_url: string;
    storage_path?: string | null;
    storage_provider?: 'supabase' | 'local' | null;
    supabase_path?: string | null;
    mime_type: string;
    file_size_bytes: number;
    duration_seconds: number;
    aspect_width: number;
    aspect_height: number;
    orientation: 'vertical' | 'horizontal' | 'square';
    file_hash: string;
    segment_type: 'paid' | 'free';
    cycle_id: string;
    segment_number: number;
    block_number: number;
    end_epoch_ms?: number | null;
    reservation_id: string;
    is_admin_managed?: number | null;
    scheduled_date?: string | null;
    p2p_manifest_json?: string | null;
    status: ServerVideoRecord['status'];
    moderation_decision: ServerVideoRecord['moderationDecision'];
    moderation_confidence: number;
    moderation_reasons_json: string;
    moderation_summary: string;
    rejection_reason: string | null;
    reviewed_by: string | null;
    reviewed_at: string | null;
    created_at: string;
    updated_at: string;
  }): ServerVideoRecord {
    return {
      videoId: r.video_id,
      ownerId: r.owner_id,
      username: r.username,
      channelName: r.channel_name,
      photoUrl: r.photo_url || undefined,
      title: r.title,
      mediaUrl: r.media_url,
      storagePath: r.storage_path || undefined,
      storageProvider: r.storage_provider || (r.supabase_path ? 'supabase' : 'local'),
      supabasePath: r.supabase_path || undefined,
      mimeType: r.mime_type,
      fileSizeBytes: r.file_size_bytes,
      durationSeconds: r.duration_seconds,
      aspectWidth: r.aspect_width,
      aspectHeight: r.aspect_height,
      orientation: r.orientation,
      fileHash: r.file_hash,
      segmentType: r.segment_type,
      cycleId: r.cycle_id,
      segmentNumber: r.segment_number,
      blockNumber: r.block_number,
      endEpochMs: r.end_epoch_ms ?? undefined,
      reservationId: r.reservation_id,
      isAdminManaged: Boolean(r.is_admin_managed),
      scheduledDate: r.scheduled_date || undefined,
      p2pManifestJson: r.p2p_manifest_json || undefined,
      status: r.status,
      moderationDecision: r.moderation_decision,
      moderationConfidence: r.moderation_confidence,
      moderationReasons: JSON.parse(r.moderation_reasons_json || '[]'),
      moderationSummary: r.moderation_summary,
      rejectionReason: r.rejection_reason || undefined,
      reviewedBy: r.reviewed_by || undefined,
      reviewedAt: r.reviewed_at || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public upsertVideo(v: ServerVideoRecord, opts?: { clearP2pManifest?: boolean }): void {
    const manifestSqlExpr = opts?.clearP2pManifest
      ? 'excluded.p2p_manifest_json'
      : 'COALESCE(excluded.p2p_manifest_json, videos.p2p_manifest_json)';
    this.db
      .prepare(
        `INSERT INTO videos
         (video_id, owner_id, username, channel_name, photo_url, title, media_url, storage_path, storage_provider, supabase_path, mime_type, file_size_bytes, duration_seconds, aspect_width, aspect_height, orientation, file_hash, segment_type, cycle_id, segment_number, block_number, end_epoch_ms, reservation_id, is_admin_managed, scheduled_date, p2p_manifest_json, status, moderation_decision, moderation_confidence, moderation_reasons_json, moderation_summary, rejection_reason, reviewed_by, reviewed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           username = excluded.username,
           channel_name = excluded.channel_name,
           photo_url = excluded.photo_url,
           title = excluded.title,
           media_url = excluded.media_url,
           storage_path = excluded.storage_path,
           storage_provider = excluded.storage_provider,
           supabase_path = excluded.supabase_path,
           mime_type = excluded.mime_type,
           file_size_bytes = excluded.file_size_bytes,
           duration_seconds = excluded.duration_seconds,
           aspect_width = excluded.aspect_width,
           aspect_height = excluded.aspect_height,
           orientation = excluded.orientation,
           file_hash = excluded.file_hash,
           segment_type = excluded.segment_type,
           cycle_id = excluded.cycle_id,
           segment_number = excluded.segment_number,
           block_number = excluded.block_number,
           end_epoch_ms = excluded.end_epoch_ms,
           reservation_id = excluded.reservation_id,
           is_admin_managed = excluded.is_admin_managed,
           scheduled_date = excluded.scheduled_date,
           p2p_manifest_json = ${manifestSqlExpr},
           status = excluded.status,
           moderation_decision = excluded.moderation_decision,
           moderation_confidence = excluded.moderation_confidence,
           moderation_reasons_json = excluded.moderation_reasons_json,
           moderation_summary = excluded.moderation_summary,
           rejection_reason = excluded.rejection_reason,
           reviewed_by = excluded.reviewed_by,
           reviewed_at = excluded.reviewed_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        v.videoId,
        v.ownerId,
        v.username,
        v.channelName,
        v.photoUrl || null,
        v.title,
        v.mediaUrl,
        v.storagePath || null,
        v.storageProvider || (v.supabasePath ? 'supabase' : 'local'),
        v.supabasePath || null,
        v.mimeType,
        v.fileSizeBytes,
        v.durationSeconds,
        v.aspectWidth,
        v.aspectHeight,
        v.orientation,
        v.fileHash,
        v.segmentType,
        v.cycleId,
        v.segmentNumber,
        v.blockNumber,
        v.endEpochMs ?? null,
        v.reservationId,
        v.isAdminManaged ? 1 : 0,
        v.scheduledDate || null,
        v.p2pManifestJson || null,
        v.status,
        v.moderationDecision,
        v.moderationConfidence,
        JSON.stringify(v.moderationReasons || []),
        v.moderationSummary,
        v.rejectionReason || null,
        v.reviewedBy || null,
        v.reviewedAt || null,
        v.createdAt,
        v.updatedAt,
      );
  }

  public deleteVideoById(videoId: string): void {
    this.db.prepare('DELETE FROM videos WHERE video_id = ?').run(videoId);
  }

  public clearReservationMedia(reservationId: string, nextStatus: ReservationRecord['status']): void {
    this.db
      .prepare(
        `UPDATE reservations
         SET video_id = NULL, media_url = NULL, status = ?, updated_at = ?
         WHERE reservation_id = ?`,
      )
      .run(nextStatus, new Date().toISOString(), reservationId);
  }

  public getVideoById(videoId: string): ServerVideoRecord | null {
    const row = this.db.prepare('SELECT * FROM videos WHERE video_id = ?').get(videoId) as
      | Parameters<TellTvDb['mapVideoRow']>[0]
      | undefined;
    return row ? this.mapVideoRow(row) : null;
  }

  public getVideosByUid(uid: string, limit = 100): ServerVideoRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM videos WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(uid, limit) as Array<Parameters<TellTvDb['mapVideoRow']>[0]>;
    return rows.map((r) => this.mapVideoRow(r));
  }

  public getAllVideos(limit = 2500): ServerVideoRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM videos ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapVideoRow']>[0]>;
    return rows.map((r) => this.mapVideoRow(r));
  }

  public getAdminScheduledVideos(limit = 2500): ServerVideoRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM videos
         WHERE is_admin_managed = 1 OR status IN ('saved', 'pending_broadcast', 'scheduled', 'approved', 'broadcasted')
         ORDER BY CASE WHEN cycle_id = '' THEN '9999-99-99' ELSE cycle_id END ASC, segment_number ASC, created_at DESC
         LIMIT ?`,
      )
      .all(limit) as Array<Parameters<TellTvDb['mapVideoRow']>[0]>;
    return rows.map((r) => this.mapVideoRow(r));
  }

  public getVideosByReservationId(reservationId: string): ServerVideoRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM videos WHERE reservation_id = ? ORDER BY created_at DESC')
      .all(reservationId) as Array<Parameters<TellTvDb['mapVideoRow']>[0]>;
    return rows.map((r) => this.mapVideoRow(r));
  }

  public getVideosByCycle(cycleId: string): ServerVideoRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM videos WHERE cycle_id = ? AND status NOT IN ('rejected', 'cancelled', 'broadcasted', 'expired', 'saved') ORDER BY segment_number ASC`,
      )
      .all(cycleId) as Array<Parameters<TellTvDb['mapVideoRow']>[0]>;
    return rows.map((r) => this.mapVideoRow(r));
  }

  public hasDuplicateVideoHash(ownerId: string, cycleId: string, fileHash: string): boolean {
    if (!cycleId) return false;
    const row = this.db
      .prepare(
        `SELECT 1 FROM videos v
         WHERE v.owner_id = ? AND v.cycle_id = ? AND v.file_hash = ? AND v.status NOT IN ('rejected', 'cancelled', 'expired', 'saved')
           AND EXISTS (
             SELECT 1 FROM reservations r
             WHERE r.reservation_id = v.reservation_id AND r.status NOT IN ('cancelled', 'rejected', 'expired')
           )
         LIMIT 1`,
      )
      .get(ownerId, cycleId, fileHash);
    return Boolean(row);
  }

  public insertModerationLog(m: ModerationLogRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO moderation_logs (id, video_id, owner_id, username, title, source, decision, summary, actor_uid, actor_email, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        m.id,
        m.videoId,
        m.ownerId,
        m.username,
        m.title,
        m.source,
        m.decision,
        m.summary,
        m.actorUid,
        m.actorEmail,
        m.createdAt,
      );
  }

  public getModerationLogs(limit = 200): ModerationLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM moderation_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      video_id: string;
      owner_id: string;
      username: string;
      title: string;
      source: ModerationLogRecord['source'];
      decision: ModerationLogRecord['decision'];
      summary: string;
      actor_uid: string;
      actor_email: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      videoId: r.video_id,
      ownerId: r.owner_id,
      username: r.username,
      title: r.title,
      source: r.source,
      decision: r.decision,
      summary: r.summary,
      actorUid: r.actor_uid,
      actorEmail: r.actor_email,
      createdAt: r.created_at,
    }));
  }

  // --- Incidents ---
  public insertIncident(inc: IncidentRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO incidents (id, title, category, severity, status, description, created_by, created_at, updated_at, resolved_by, resolved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        inc.id,
        inc.title,
        inc.category,
        inc.severity,
        inc.status,
        inc.description,
        inc.createdBy,
        inc.createdAt,
        inc.updatedAt,
        inc.resolvedBy || null,
        inc.resolvedAt || null,
      );
  }

  public getAllIncidents(limit = 200): IncidentRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM incidents ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      title: string;
      category: IncidentRecord['category'];
      severity: IncidentRecord['severity'];
      status: IncidentRecord['status'];
      description: string;
      created_by: string;
      created_at: string;
      updated_at: string;
      resolved_by: string | null;
      resolved_at: string | null;
    }>;
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      severity: r.severity,
      status: r.status,
      description: r.description,
      createdBy: r.created_by,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      resolvedBy: r.resolved_by || undefined,
      resolvedAt: r.resolved_at || undefined,
    }));
  }

  // --- Comments & Reports (Persistent per videoId) ---
  private mapCommentRow(r: {
    comment_id: string;
    video_id: string;
    cycle_id: string;
    segment_number: number;
    author_id: string;
    author_username: string;
    author_photo_url: string | null;
    text: string;
    status: ServerCommentRecord['status'];
    report_count: number;
    created_at: string;
    updated_at: string;
  }): ServerCommentRecord {
    return {
      commentId: r.comment_id,
      videoId: r.video_id,
      cycleId: r.cycle_id,
      segmentNumber: r.segment_number,
      authorId: r.author_id,
      authorUsername: r.author_username,
      authorPhotoUrl: r.author_photo_url || undefined,
      text: r.text,
      status: r.status,
      reportCount: r.report_count,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public insertComment(c: ServerCommentRecord): void {
    this.db
      .prepare(
        `INSERT INTO comments
         (comment_id, video_id, cycle_id, segment_number, author_id, author_username, author_photo_url, text, status, report_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        c.commentId,
        c.videoId,
        c.cycleId,
        c.segmentNumber,
        c.authorId,
        c.authorUsername,
        c.authorPhotoUrl || null,
        c.text,
        c.status,
        c.reportCount,
        c.createdAt,
        c.updatedAt,
      );
  }

  public getActiveCommentsByVideoId(videoId: string, limit = 50): ServerCommentRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM comments WHERE video_id = ? AND status = 'active' ORDER BY created_at DESC LIMIT ?`,
      )
      .all(videoId, limit) as Array<Parameters<TellTvDb['mapCommentRow']>[0]>;
    return rows.map((r) => this.mapCommentRow(r));
  }

  public getCommentById(commentId: string): ServerCommentRecord | null {
    const row = this.db.prepare('SELECT * FROM comments WHERE comment_id = ?').get(commentId) as
      | Parameters<TellTvDb['mapCommentRow']>[0]
      | undefined;
    return row ? this.mapCommentRow(row) : null;
  }

  public updateCommentStatus(commentId: string, status: ServerCommentRecord['status']): void {
    if (status === 'deleted') {
      this.deleteCommentAndReportsPhysically(commentId);
      return;
    }
    this.db
      .prepare('UPDATE comments SET status = ?, updated_at = ? WHERE comment_id = ?')
      .run(status, new Date().toISOString(), commentId);
  }

  public deleteCommentAndReportsPhysically(commentId: string): {
    deletedComments: number;
    deletedReports: number;
  } {
    return this.transaction(() => {
      const repRes = this.db.prepare('DELETE FROM comment_reports WHERE comment_id = ?').run(commentId);
      const cmtRes = this.db.prepare('DELETE FROM comments WHERE comment_id = ?').run(commentId);
      return {
        deletedComments: Number(cmtRes.changes || 0),
        deletedReports: Number(repRes.changes || 0),
      };
    });
  }

  public purgeCommentsForVideo(videoId: string): {
    deletedComments: number;
    deletedReports: number;
  } {
    if (!videoId) return { deletedComments: 0, deletedReports: 0 };
    return this.transaction(() => {
      const repRes = this.db.prepare('DELETE FROM comment_reports WHERE video_id = ?').run(videoId);
      const cmtRes = this.db.prepare('DELETE FROM comments WHERE video_id = ?').run(videoId);
      return {
        deletedComments: Number(cmtRes.changes || 0),
        deletedReports: Number(repRes.changes || 0),
      };
    });
  }

  public purgeEndedOrOrphanCommentsAndReports(
    nowMs = Date.now(),
    graceMs = 2_000,
  ): {
    purgedVideos: Array<{ videoId: string; cycleId?: string; segmentNumber?: number }>;
    deletedComments: number;
    deletedReports: number;
  } {
    return this.transaction(() => {
      // Collect all video_ids currently referenced in comments or comment_reports
      const vidRows = this.db
        .prepare(
          `SELECT DISTINCT video_id, cycle_id, segment_number FROM comments
           UNION
           SELECT DISTINCT video_id, '' AS cycle_id, 0 AS segment_number FROM comment_reports`,
        )
        .all() as Array<{ video_id: string; cycle_id: string; segment_number: number }>;

      const targetVideos = new Map<string, { videoId: string; cycleId?: string; segmentNumber?: number }>();

      for (const row of vidRows) {
        const video = this.getVideoById(row.video_id);
        if (!video) {
          // Orphan comments whose video already finished/deleted (or synthetic test/past slot that ended)
          if (row.cycle_id && row.segment_number >= 1) {
            const slot = buildSlotDefinition(row.cycle_id, row.segment_number);
            if (slot.endEpochMs + graceMs <= nowMs) {
              targetVideos.set(row.video_id, {
                videoId: row.video_id,
                cycleId: row.cycle_id,
                segmentNumber: row.segment_number,
              });
            }
          } else {
            // Orphan without video row or cycleId: purge once older than 60s (1 broadcast turn) or if any report/video matches
            const orphanCutoffIso = new Date(nowMs - 60_000).toISOString();
            const hasAged = this.db
              .prepare('SELECT 1 FROM comments WHERE video_id = ? AND created_at <= ? LIMIT 1')
              .get(row.video_id, orphanCutoffIso);
            const hasReport = this.db
              .prepare('SELECT 1 FROM comment_reports WHERE video_id = ? AND created_at <= ? LIMIT 1')
              .get(row.video_id, orphanCutoffIso);
            if (hasAged || hasReport) {
              targetVideos.set(row.video_id, {
                videoId: row.video_id,
                cycleId: row.cycle_id || undefined,
                segmentNumber: row.segment_number || undefined,
              });
            }
          }
          continue;
        }

        if (video.status === 'saved') continue;
        const slot =
          video.cycleId && video.segmentNumber >= 1
            ? buildSlotDefinition(video.cycleId, video.segmentNumber)
            : null;
        const effectiveEndMs = video.endEpochMs || slot?.endEpochMs || 0;
        const endedByStatus =
          video.status === 'broadcasted' ||
          video.status === 'expired' ||
          video.status === 'cancelled' ||
          video.status === 'rejected';
        const endedByTime = effectiveEndMs > 0 && effectiveEndMs + graceMs <= nowMs;

        if (endedByStatus || endedByTime) {
          targetVideos.set(video.videoId, {
            videoId: video.videoId,
            cycleId: video.cycleId || undefined,
            segmentNumber: video.segmentNumber || undefined,
          });
        }
      }

      let deletedComments = 0;
      let deletedReports = 0;

      // Also physically purge any soft-deleted comment tombstones immediately
      const tombstoneDel = this.db.prepare("DELETE FROM comments WHERE status = 'deleted'").run();
      deletedComments += Number(tombstoneDel.changes || 0);

      for (const target of targetVideos.values()) {
        const res = this.purgeCommentsForVideo(target.videoId);
        deletedComments += res.deletedComments;
        deletedReports += res.deletedReports;
      }

      return {
        purgedVideos: Array.from(targetVideos.values()),
        deletedComments,
        deletedReports,
      };
    });
  }

  public insertCommentReport(rep: ServerCommentReportRecord): void {
    this.db
      .prepare(
        `INSERT INTO comment_reports
         (report_id, comment_id, video_id, reporter_id, reason, status, reviewed_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rep.reportId,
        rep.commentId,
        rep.videoId,
        rep.reporterId,
        rep.reason,
        rep.status,
        rep.reviewedBy || null,
        rep.createdAt,
        rep.updatedAt,
      );
    this.db
      .prepare('UPDATE comments SET report_count = report_count + 1, updated_at = ? WHERE comment_id = ?')
      .run(rep.updatedAt, rep.commentId);
  }

  public getCommentReports(limit = 100): Array<{
    report: ServerCommentReportRecord;
    comment: ServerCommentRecord | null;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM comment_reports ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      report_id: string;
      comment_id: string;
      video_id: string;
      reporter_id: string;
      reason: string;
      status: ServerCommentReportRecord['status'];
      reviewed_by: string | null;
      created_at: string;
      updated_at: string;
    }>;
    return rows.map((r) => ({
      report: {
        reportId: r.report_id,
        commentId: r.comment_id,
        videoId: r.video_id,
        reporterId: r.reporter_id,
        reason: r.reason,
        status: r.status,
        reviewedBy: r.reviewed_by || undefined,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      },
      comment: this.getCommentById(r.comment_id),
    }));
  }

  public resolveCommentReport(
    reportId: string,
    action: 'hide_comment' | 'dismiss',
    reviewerEmail: string,
  ): ServerCommentReportRecord | null {
    const row = this.db.prepare('SELECT * FROM comment_reports WHERE report_id = ?').get(reportId) as
      | {
          report_id: string;
          comment_id: string;
          video_id: string;
          reporter_id: string;
          reason: string;
          status: ServerCommentReportRecord['status'];
          reviewed_by: string | null;
          created_at: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    const nowIso = new Date().toISOString();
    const nextStatus = action === 'hide_comment' ? 'resolved' : 'dismissed';
    this.db
      .prepare('UPDATE comment_reports SET status = ?, reviewed_by = ?, updated_at = ? WHERE report_id = ?')
      .run(nextStatus, reviewerEmail, nowIso, reportId);
    if (action === 'hide_comment') {
      this.updateCommentStatus(row.comment_id, 'hidden');
    }
    return {
      reportId: row.report_id,
      commentId: row.comment_id,
      videoId: row.video_id,
      reporterId: row.reporter_id,
      reason: row.reason,
      status: nextStatus,
      reviewedBy: reviewerEmail,
      createdAt: row.created_at,
      updatedAt: nowIso,
    };
  }

  // --- Video Deletion Queue & Persistent Retry Audit Logs ---
  private mapVideoDeletionQueueRow(r: {
    id: string;
    video_id: string;
    reservation_id: string | null;
    owner_id: string | null;
    media_url: string;
    storage_path: string | null;
    storage_provider?: string | null;
    bucket?: string | null;
    reason: VideoDeletionReason;
    status: VideoDeletionQueueRecord['status'];
    attempts: number;
    max_attempts: number;
    next_retry_at_ms: number;
    last_attempt_at?: string | null;
    processing_started_at?: string | null;
    locked_by?: string | null;
    bytes_freed?: number | null;
    last_error: string | null;
    verified_absent: number;
    deleted_at: string | null;
    created_at: string;
    updated_at: string;
  }): VideoDeletionQueueRecord {
    const provider =
      r.storage_provider === 'supabase' || r.storage_provider === 'firebase' || r.storage_provider === 'local'
        ? r.storage_provider
        : undefined;
    return {
      id: r.id,
      videoId: r.video_id,
      reservationId: r.reservation_id || undefined,
      ownerId: r.owner_id || undefined,
      mediaUrl: r.media_url,
      storagePath: r.storage_path || undefined,
      storageProvider: provider,
      bucket: r.bucket || undefined,
      reason: r.reason,
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      nextRetryAtMs: r.next_retry_at_ms,
      lastAttemptAt: r.last_attempt_at || undefined,
      processingStartedAt: r.processing_started_at || undefined,
      lockedBy: r.locked_by || undefined,
      bytesFreed: Number(r.bytes_freed || 0),
      lastError: r.last_error || undefined,
      verifiedAbsent: Boolean(r.verified_absent),
      deletedAt: r.deleted_at || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public enqueueVideoDeletion(params: {
    videoId: string;
    reservationId?: string;
    ownerId?: string;
    mediaUrl: string;
    storagePath?: string;
    storageProvider?: 'supabase' | 'firebase' | 'local';
    bucket?: string;
    reason: VideoDeletionReason;
    maxAttempts?: number;
  }): VideoDeletionQueueRecord {
    const existing = this.db
      .prepare(
        "SELECT * FROM video_deletion_queue WHERE video_id = ? AND media_url = ? AND status IN ('pending', 'processing', 'retrying') LIMIT 1",
      )
      .get(params.videoId, params.mediaUrl) as
      | Parameters<TellTvDb['mapVideoDeletionQueueRow']>[0]
      | undefined;
    if (existing) {
      return this.mapVideoDeletionQueueRow(existing);
    }

    const nowIso = new Date().toISOString();
    const record: VideoDeletionQueueRecord = {
      id: `vdel_${crypto.randomUUID()}`,
      videoId: params.videoId,
      reservationId: params.reservationId,
      ownerId: params.ownerId,
      mediaUrl: params.mediaUrl,
      storagePath: params.storagePath,
      storageProvider: params.storageProvider,
      bucket: params.bucket,
      reason: params.reason,
      status: 'pending',
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 8,
      nextRetryAtMs: 0,
      bytesFreed: 0,
      verifiedAbsent: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    this.db
      .prepare(
        `INSERT INTO video_deletion_queue
         (id, video_id, reservation_id, owner_id, media_url, storage_path, storage_provider, bucket, reason, status, attempts, max_attempts, next_retry_at_ms, last_attempt_at, processing_started_at, locked_by, bytes_freed, last_error, verified_absent, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, 0, NULL, NULL, NULL, 0, NULL, 0, NULL, ?, ?)`,
      )
      .run(
        record.id,
        record.videoId,
        record.reservationId || null,
        record.ownerId || null,
        record.mediaUrl,
        record.storagePath || null,
        record.storageProvider || null,
        record.bucket || null,
        record.reason,
        record.status,
        record.maxAttempts,
        record.createdAt,
        record.updatedAt,
      );
    return record;
  }

  public recoverStaleDeletionLocks(staleBeforeMs = 120_000, nowMs = Date.now()): number {
    const isRecoverAllSentinel =
      !Number.isFinite(staleBeforeMs) || staleBeforeMs >= 1_000_000_000_000_000;
    const clampedAgeMs = isRecoverAllSentinel ? 0 : Math.max(0, staleBeforeMs);
    const cutoffIso = isRecoverAllSentinel
      ? new Date(nowMs + 86_400_000).toISOString()
      : new Date(nowMs - clampedAgeMs).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const res = this.db
      .prepare(
        `UPDATE video_deletion_queue
         SET status = CASE WHEN attempts > 0 THEN 'retrying' ELSE 'pending' END,
             locked_by = NULL,
             processing_started_at = NULL,
             updated_at = ?
         WHERE status = 'processing'
           AND (processing_started_at IS NULL OR processing_started_at <= ?)`,
      )
      .run(nowIso, cutoffIso);
    return Number(res.changes || 0);
  }

  public claimNextDueVideoDeletions(
    workerId: string,
    nowMs = Date.now(),
    limit = 50,
  ): VideoDeletionQueueRecord[] {
    const cleanWorker = String(workerId || 'cleanup_worker').slice(0, 80);
    const nowIso = new Date(nowMs).toISOString();
    return this.transaction(() => {
      const dueRows = this.db
        .prepare(
          `SELECT * FROM video_deletion_queue
           WHERE status IN ('pending', 'retrying') AND next_retry_at_ms <= ?
           ORDER BY next_retry_at_ms ASC, created_at ASC LIMIT ?`,
        )
        .all(nowMs, limit) as Array<Parameters<TellTvDb['mapVideoDeletionQueueRow']>[0]>;
      if (dueRows.length === 0) return [];

      const updateStmt = this.db.prepare(
        `UPDATE video_deletion_queue
         SET status = 'processing', locked_by = ?, processing_started_at = ?, last_attempt_at = ?, updated_at = ?
         WHERE id = ? AND status IN ('pending', 'retrying')`,
      );
      const claimed: VideoDeletionQueueRecord[] = [];
      for (const r of dueRows) {
        const res = updateStmt.run(cleanWorker, nowIso, nowIso, nowIso, r.id);
        if (Number(res.changes || 0) === 1) {
          claimed.push(
            this.mapVideoDeletionQueueRow({
              ...r,
              status: 'processing',
              locked_by: cleanWorker,
              processing_started_at: nowIso,
              last_attempt_at: nowIso,
              updated_at: nowIso,
            }),
          );
        }
      }
      return claimed;
    });
  }

  public getDueVideoDeletions(nowMs = Date.now(), limit = 50): VideoDeletionQueueRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM video_deletion_queue
         WHERE status IN ('pending', 'retrying') AND next_retry_at_ms <= ?
         ORDER BY next_retry_at_ms ASC, created_at ASC LIMIT ?`,
      )
      .all(nowMs, limit) as Array<Parameters<TellTvDb['mapVideoDeletionQueueRow']>[0]>;
    return rows.map((r) => this.mapVideoDeletionQueueRow(r));
  }

  public getVideoDeletionQueue(limit = 500): VideoDeletionQueueRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM video_deletion_queue ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapVideoDeletionQueueRow']>[0]>;
    return rows.map((r) => this.mapVideoDeletionQueueRow(r));
  }

  public markVideoDeletionVerified(queueId: string, attemptNumber: number, bytesFreed = 0): void {
    const nowIso = new Date().toISOString();
    const safeBytes = Math.max(0, Math.floor(Number(bytesFreed || 0)));
    this.db
      .prepare(
        `UPDATE video_deletion_queue
         SET status = 'verified_deleted',
             attempts = ?,
             last_error = NULL,
             last_attempt_at = COALESCE(last_attempt_at, ?),
             processing_started_at = NULL,
             locked_by = NULL,
             bytes_freed = CASE WHEN ? > bytes_freed THEN ? ELSE bytes_freed END,
             verified_absent = 1,
             deleted_at = ?,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(attemptNumber, nowIso, safeBytes, safeBytes, nowIso, nowIso, queueId);
  }

  public scheduleVideoDeletionRetry(
    queueId: string,
    attemptNumber: number,
    nextRetryAtMs: number,
    errorMessage: string,
    permanent = false,
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE video_deletion_queue
         SET status = ?,
             attempts = ?,
             next_retry_at_ms = ?,
             last_error = ?,
             last_attempt_at = COALESCE(last_attempt_at, ?),
             processing_started_at = NULL,
             locked_by = NULL,
             updated_at = ?
         WHERE id = ?`,
      )
      .run(
        permanent ? 'failed_permanent' : 'retrying',
        attemptNumber,
        nextRetryAtMs,
        errorMessage.slice(0, 500),
        nowIso,
        nowIso,
        queueId,
      );
  }

  public getStorageCleanupMetrics(): StorageCleanupMetrics {
    const countsRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'pending' THEN 1 ELSE 0 END) AS pending_cnt,
           SUM(CASE WHEN status = 'processing' THEN 1 ELSE 0 END) AS processing_cnt,
           SUM(CASE WHEN status = 'retrying' THEN 1 ELSE 0 END) AS retrying_cnt,
           SUM(CASE WHEN status = 'verified_deleted' THEN 1 ELSE 0 END) AS completed_cnt,
           SUM(CASE WHEN status = 'failed_permanent' THEN 1 ELSE 0 END) AS failed_perm_cnt,
           COALESCE(SUM(CASE WHEN status = 'verified_deleted' THEN bytes_freed ELSE 0 END), 0) AS total_bytes_freed,
           MAX(CASE WHEN status = 'verified_deleted' THEN deleted_at ELSE NULL END) AS last_deleted_at
         FROM video_deletion_queue`,
      )
      .get() as {
      pending_cnt: number | null;
      processing_cnt: number | null;
      retrying_cnt: number | null;
      completed_cnt: number | null;
      failed_perm_cnt: number | null;
      total_bytes_freed: number | null;
      last_deleted_at: string | null;
    };

    const failCutoffIso = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const recentFailRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM video_deletion_logs WHERE outcome != 'deleted_verified' AND created_at >= ?",
      )
      .get(failCutoffIso) as { cnt: number };
    const vidProtRow = this.db
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'saved' THEN 1 ELSE 0 END) AS saved_cnt,
           SUM(CASE WHEN status IN ('scheduled', 'approved', 'pending_review', 'pending_broadcast', 'uploading', 'processing') THEN 1 ELSE 0 END) AS sched_cnt
         FROM videos`,
      )
      .get() as { saved_cnt: number | null; sched_cnt: number | null };
    const activeUploadsRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM upload_sessions WHERE status = 'in_progress'")
      .get() as { cnt: number };

    return {
      pendingCount: Number(countsRow?.pending_cnt || 0),
      processingCount: Number(countsRow?.processing_cnt || 0),
      retryingCount: Number(countsRow?.retrying_cnt || 0),
      completedCount: Number(countsRow?.completed_cnt || 0),
      failedPermanentCount: Number(countsRow?.failed_perm_cnt || 0),
      totalBytesFreed: Number(countsRow?.total_bytes_freed || 0),
      lastDeletedAt: countsRow?.last_deleted_at || undefined,
      recentFailuresCount: Number(recentFailRow?.cnt || 0),
      protectedSavedCount: Number(vidProtRow?.saved_cnt || 0),
      protectedScheduledCount: Number(vidProtRow?.sched_cnt || 0),
      activeUploadSessionsCount: Number(activeUploadsRow?.cnt || 0),
    };
  }

  public getActiveUploadSessionPaths(maxAgeMs = 6 * 60 * 60 * 1000, nowMs = Date.now()): Set<string> {
    const cutoffIso = new Date(nowMs - maxAgeMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT part_path, optimized_path FROM upload_sessions
         WHERE status = 'in_progress' AND updated_at >= ?`,
      )
      .all(cutoffIso) as Array<{ part_path?: string | null; optimized_path?: string | null }>;
    const paths = new Set<string>();
    for (const r of rows) {
      if (r.part_path) paths.add(path.resolve(r.part_path));
      if (r.optimized_path) paths.add(path.resolve(r.optimized_path));
    }
    return paths;
  }

  public insertVideoDeletionLog(log: VideoDeletionLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO video_deletion_logs
         (id, queue_id, video_id, storage_path, media_url, reason, attempt_number, outcome, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        log.id,
        log.queueId,
        log.videoId,
        log.storagePath || null,
        log.mediaUrl,
        log.reason,
        log.attemptNumber,
        log.outcome,
        log.errorMessage ? log.errorMessage.slice(0, 500) : null,
        log.createdAt,
      );
  }

  public getVideoDeletionLogs(limit = 200): VideoDeletionLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM video_deletion_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      id: string;
      queue_id: string;
      video_id: string;
      storage_path: string | null;
      media_url: string;
      reason: VideoDeletionReason;
      attempt_number: number;
      outcome: VideoDeletionLogRecord['outcome'];
      error_message: string | null;
      created_at: string;
    }>;
    return rows.map((r) => ({
      id: r.id,
      queueId: r.queue_id,
      videoId: r.video_id,
      storagePath: r.storage_path || undefined,
      mediaUrl: r.media_url,
      reason: r.reason,
      attemptNumber: r.attempt_number,
      outcome: r.outcome,
      errorMessage: r.error_message || undefined,
      createdAt: r.created_at,
    }));
  }

  public countActivityActionsSince(actorUid: string, action: string, sinceIso: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM activity_logs WHERE actor_uid = ? AND action = ? AND created_at >= ?')
      .get(actorUid, action, sinceIso) as { cnt: number };
    return Number(row?.cnt || 0);
  }

  public countModerationCallsSince(ownerId: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM moderation_logs WHERE owner_id = ? AND source = 'gemini_auto' AND created_at >= ?",
      )
      .get(ownerId, sinceIso) as { cnt: number };
    return Number(row?.cnt || 0);
  }

  public sumUploadedBytesSince(uid: string, sinceIso: string): number {
    const row = this.db
      .prepare(
        "SELECT COALESCE(SUM(total_bytes), 0) AS bytes FROM upload_sessions WHERE uid = ? AND status = 'completed' AND created_at >= ?",
      )
      .get(uid, sinceIso) as { bytes: number };
    const vidRow = this.db
      .prepare('SELECT COALESCE(SUM(file_size_bytes), 0) AS bytes FROM videos WHERE owner_id = ? AND created_at >= ?')
      .get(uid, sinceIso) as { bytes: number };
    return Math.max(Number(row?.bytes || 0), Number(vidRow?.bytes || 0));
  }

  // --- Synchronized Account Deletion, Tombstones & Minimum Retention Purge ---
  public isAccountDeleted(uid: string): boolean {
    const row = this.db.prepare('SELECT 1 FROM deleted_accounts WHERE uid = ? LIMIT 1').get(uid);
    return Boolean(row);
  }

  private mapDeletedAccountRow(r: {
    uid: string;
    email_hash: string;
    status: DeletedAccountRecord['status'];
    requested_by: string;
    steps_json: string;
    attempts: number;
    max_attempts: number;
    next_retry_at_ms: number;
    last_error: string | null;
    requested_at: string;
    completed_at: string | null;
  }): DeletedAccountRecord {
    return {
      uid: r.uid,
      emailHash: r.email_hash,
      status: r.status,
      requestedBy: r.requested_by,
      steps: JSON.parse(r.steps_json || '{}') as Record<string, string>,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      nextRetryAtMs: r.next_retry_at_ms,
      lastError: r.last_error || undefined,
      requestedAt: r.requested_at,
      completedAt: r.completed_at || undefined,
    };
  }

  public recordDeletedAccountTombstone(rec: DeletedAccountRecord): void {
    this.db
      .prepare(
        `INSERT INTO deleted_accounts
         (uid, email_hash, status, requested_by, steps_json, attempts, max_attempts, next_retry_at_ms, last_error, requested_at, completed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           status = excluded.status,
           steps_json = excluded.steps_json,
           attempts = excluded.attempts,
           next_retry_at_ms = excluded.next_retry_at_ms,
           last_error = excluded.last_error,
           completed_at = excluded.completed_at`,
      )
      .run(
        rec.uid,
        rec.emailHash,
        rec.status,
        rec.requestedBy,
        JSON.stringify(rec.steps || {}),
        rec.attempts,
        rec.maxAttempts,
        rec.nextRetryAtMs,
        rec.lastError || null,
        rec.requestedAt,
        rec.completedAt || null,
      );
  }

  public getDeletedAccount(uid: string): DeletedAccountRecord | null {
    const row = this.db.prepare('SELECT * FROM deleted_accounts WHERE uid = ?').get(uid) as
      | Parameters<TellTvDb['mapDeletedAccountRow']>[0]
      | undefined;
    return row ? this.mapDeletedAccountRow(row) : null;
  }

  public getDeletedAccounts(limit = 100): DeletedAccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM deleted_accounts ORDER BY requested_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapDeletedAccountRow']>[0]>;
    return rows.map((r) => this.mapDeletedAccountRow(r));
  }

  public updateDeletedAccountProgress(
    uid: string,
    patch: {
      status?: DeletedAccountRecord['status'];
      steps?: Record<string, string>;
      attempts?: number;
      nextRetryAtMs?: number;
      lastError?: string | null;
      completedAt?: string | null;
    },
  ): void {
    const existing = this.getDeletedAccount(uid);
    if (!existing) return;
    this.recordDeletedAccountTombstone({
      ...existing,
      status: patch.status ?? existing.status,
      steps: patch.steps ?? existing.steps,
      attempts: patch.attempts ?? existing.attempts,
      nextRetryAtMs: patch.nextRetryAtMs ?? existing.nextRetryAtMs,
      lastError: patch.lastError === null ? undefined : patch.lastError ?? existing.lastError,
      completedAt: patch.completedAt === null ? undefined : patch.completedAt ?? existing.completedAt,
    });
  }

  private mapSystemDeletionRow(r: {
    id: string;
    uid: string;
    target_system: SystemDeletionTarget;
    target_ref: string;
    status: SystemDeletionQueueRecord['status'];
    attempts: number;
    max_attempts: number;
    next_retry_at_ms: number;
    last_error: string | null;
    verified_absent: number;
    deleted_at: string | null;
    created_at: string;
    updated_at: string;
  }): SystemDeletionQueueRecord {
    return {
      id: r.id,
      uid: r.uid,
      targetSystem: r.target_system,
      targetRef: r.target_ref,
      status: r.status,
      attempts: r.attempts,
      maxAttempts: r.max_attempts,
      nextRetryAtMs: r.next_retry_at_ms,
      lastError: r.last_error || undefined,
      verifiedAbsent: Boolean(r.verified_absent),
      deletedAt: r.deleted_at || undefined,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    };
  }

  public enqueueSystemDeletion(params: {
    uid: string;
    targetSystem: SystemDeletionTarget;
    targetRef: string;
    maxAttempts?: number;
  }): SystemDeletionQueueRecord {
    const existing = this.db
      .prepare(
        "SELECT * FROM system_deletion_queue WHERE target_system = ? AND target_ref = ? AND status IN ('pending', 'retrying') LIMIT 1",
      )
      .get(params.targetSystem, params.targetRef) as
      | Parameters<TellTvDb['mapSystemDeletionRow']>[0]
      | undefined;
    if (existing) {
      return this.mapSystemDeletionRow(existing);
    }

    const nowIso = new Date().toISOString();
    const rec: SystemDeletionQueueRecord = {
      id: `sdel_${crypto.randomUUID()}`,
      uid: params.uid,
      targetSystem: params.targetSystem,
      targetRef: params.targetRef,
      status: 'pending',
      attempts: 0,
      maxAttempts: params.maxAttempts ?? 12,
      nextRetryAtMs: 0,
      verifiedAbsent: false,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    this.db
      .prepare(
        `INSERT INTO system_deletion_queue
         (id, uid, target_system, target_ref, status, attempts, max_attempts, next_retry_at_ms, last_error, verified_absent, deleted_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 0, ?, 0, NULL, 0, NULL, ?, ?)`,
      )
      .run(
        rec.id,
        rec.uid,
        rec.targetSystem,
        rec.targetRef,
        rec.status,
        rec.maxAttempts,
        rec.createdAt,
        rec.updatedAt,
      );
    return rec;
  }

  public getDueSystemDeletions(nowMs = Date.now(), limit = 100): SystemDeletionQueueRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM system_deletion_queue
         WHERE status IN ('pending', 'retrying') AND next_retry_at_ms <= ?
         ORDER BY next_retry_at_ms ASC, created_at ASC LIMIT ?`,
      )
      .all(nowMs, limit) as Array<Parameters<TellTvDb['mapSystemDeletionRow']>[0]>;
    return rows.map((r) => this.mapSystemDeletionRow(r));
  }

  public getSystemDeletionQueueByUid(uid: string): SystemDeletionQueueRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM system_deletion_queue WHERE uid = ? ORDER BY created_at DESC')
      .all(uid) as Array<Parameters<TellTvDb['mapSystemDeletionRow']>[0]>;
    return rows.map((r) => this.mapSystemDeletionRow(r));
  }

  public getSystemDeletionQueue(limit = 200): SystemDeletionQueueRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM system_deletion_queue ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Parameters<TellTvDb['mapSystemDeletionRow']>[0]>;
    return rows.map((r) => this.mapSystemDeletionRow(r));
  }

  public markSystemDeletionVerified(queueId: string, attemptNumber: number): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE system_deletion_queue
         SET status = 'verified_deleted', attempts = ?, last_error = NULL, verified_absent = 1, deleted_at = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(attemptNumber, nowIso, nowIso, queueId);
  }

  public scheduleSystemDeletionRetry(
    queueId: string,
    attemptNumber: number,
    nextRetryAtMs: number,
    errorMessage: string,
    permanent = false,
  ): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE system_deletion_queue
         SET status = ?, attempts = ?, next_retry_at_ms = ?, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        permanent ? 'failed_permanent' : 'retrying',
        attemptNumber,
        nextRetryAtMs,
        errorMessage.slice(0, 500),
        nowIso,
        queueId,
      );
  }

  public releaseUserFromLegacyStore(legacyPath: string | undefined, uid: string): boolean {
    if (!legacyPath || !fs.existsSync(legacyPath)) return false;
    try {
      const raw = fs.readFileSync(legacyPath, 'utf8');
      const legacy = JSON.parse(raw) as {
        authIndex?: Record<string, AuthIndexEntry>;
        wallets?: Record<string, WalletRecord>;
        reservations?: ReservationRecord[];
        videos?: ServerVideoRecord[];
        activityLogs?: ActivityLogRecord[];
      };
      let changed = false;
      if (legacy.authIndex && legacy.authIndex[uid]) {
        delete legacy.authIndex[uid];
        changed = true;
      }
      if (legacy.wallets && legacy.wallets[uid]) {
        delete legacy.wallets[uid];
        changed = true;
      }
      if (Array.isArray(legacy.reservations)) {
        const before = legacy.reservations.length;
        legacy.reservations = legacy.reservations.filter((r) => r.ownerId !== uid);
        if (legacy.reservations.length !== before) changed = true;
      }
      if (Array.isArray(legacy.videos)) {
        const before = legacy.videos.length;
        legacy.videos = legacy.videos.filter((v) => v.ownerId !== uid);
        if (legacy.videos.length !== before) changed = true;
      }
      if (changed) {
        const tmpLegacyPath = `${legacyPath}.tmp.${process.pid}.${Date.now()}`;
        const fd = fs.openSync(tmpLegacyPath, 'w');
        try {
          fs.writeFileSync(fd, JSON.stringify(legacy, null, 2), 'utf8');
          fs.fsyncSync(fd);
        } finally {
          fs.closeSync(fd);
        }
        fs.renameSync(tmpLegacyPath, legacyPath);
      }
      return changed;
    } catch {
      return false;
    }
  }

  public purgeUserPersonalSqliteData(uid: string, fallbackEmail = ''): PurgedPersonalDataSummary {
    const authEntry = this.getAuthByUid(uid);
    const effectiveEmail = (authEntry?.email || fallbackEmail || '').trim().toLowerCase();
    const emailHash = crypto.createHash('sha256').update(`${uid}:${effectiveEmail}`).digest('hex').slice(0, 16);
    const anonymizedEmail = `redacted_${emailHash}@deleted.local`;
    const anonymizedUsername = `anon_${uid.replace(/[^a-zA-Z0-9]/g, '').slice(0, 8) || emailHash.slice(0, 8)}`;
    const nowIso = new Date().toISOString();

    const videos = this.getVideosByUid(uid, 500).map((v) => ({
      videoId: v.videoId,
      reservationId: v.reservationId,
      mediaUrl: v.mediaUrl,
      storagePath: v.storagePath,
    }));

    const reservations = this.getReservationsByUid(uid, 500);
    const reservationMedia: Array<{ reservationId: string; videoId?: string; mediaUrl: string }> = [];
    for (const r of reservations) {
      if (r.mediaUrl && !videos.some((v) => v.mediaUrl === r.mediaUrl)) {
        reservationMedia.push({
          reservationId: r.reservationId,
          videoId: r.videoId,
          mediaUrl: r.mediaUrl,
        });
      }
    }

    const uploadRows = this.db
      .prepare('SELECT part_path, optimized_path FROM upload_sessions WHERE uid = ?')
      .all(uid) as Array<{ part_path: string | null; optimized_path: string | null }>;
    const prepRows = this.db
      .prepare('SELECT part_path, output_path FROM upload_preparations WHERE uid = ?')
      .all(uid) as Array<{ part_path: string | null; output_path: string | null }>;
    const uploadPartPaths = Array.from(
      new Set([
        ...uploadRows.flatMap((u) => [u.part_path, u.optimized_path]).filter((p): p is string => Boolean(p)),
        ...prepRows.flatMap((p) => [p.part_path, p.output_path]).filter((p): p is string => Boolean(p)),
      ]),
    );
    const avatarRows = this.db
      .prepare("SELECT storage_path FROM avatar_blobs WHERE uid = ? AND storage_path IS NOT NULL AND storage_path != ''")
      .all(uid) as Array<{ storage_path: string }>;
    const avatarStoragePaths = Array.from(
      new Set([
        ...(authEntry?.photoStoragePath ? [authEntry.photoStoragePath] : []),
        ...avatarRows.map((a) => a.storage_path).filter(Boolean),
      ]),
    );
    const followedTargetUids = this.getFollowedTargetsByUid(uid);

    // 1. Delete direct personal records & release identifiers (username, phone, email) immediately
    this.db.prepare('DELETE FROM avatar_blobs WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM auth_index WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM upload_sessions WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM upload_preparations WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM upload_job_states WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM upload_queue_grants WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM user_upload_preferences WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM fcm_device_tokens WHERE uid = ?').run(uid);
    this.db.prepare('DELETE FROM user_follows WHERE follower_id = ? OR target_user_id = ?').run(uid, uid);
    this.db.prepare('DELETE FROM video_likes WHERE liker_uid = ? OR owner_id = ?').run(uid, uid);
    this.db.prepare('DELETE FROM cycle_video_stats WHERE owner_id = ?').run(uid);
    this.db.prepare('DELETE FROM reservation_lottery_attempts WHERE owner_id = ?').run(uid);
    if (effectiveEmail) {
      this.db.prepare('DELETE FROM recovery_otps WHERE target = ? OR email = ?').run(effectiveEmail, effectiveEmail);
    }
    if (authEntry?.phoneE164) {
      this.db.prepare('DELETE FROM recovery_otps WHERE target = ?').run(authEntry.phoneE164);
    }
    this.db
      .prepare(
        `DELETE FROM comment_reports
         WHERE reporter_id = ?
            OR video_id IN (SELECT video_id FROM videos WHERE owner_id = ?)`,
      )
      .run(uid, uid);
    this.db
      .prepare(
        `DELETE FROM comments
         WHERE author_id = ?
            OR video_id IN (SELECT video_id FROM videos WHERE owner_id = ?)`,
      )
      .run(uid, uid);
    this.db.prepare('DELETE FROM videos WHERE owner_id = ?').run(uid);
    this.db
      .prepare(
        `DELETE FROM activity_logs
         WHERE actor_uid = ?
           AND action NOT IN ('payment_checkout_created', 'payment_credited', 'admin_token_adjustment')`,
      )
      .run(uid);

    // 2. Cancel open reservations so slots are freed immediately
    const cancelResult = this.db
      .prepare(
        `UPDATE reservations
         SET status = 'cancelled', video_id = NULL, video_title = NULL, media_url = NULL, photo_url = NULL, updated_at = ?
         WHERE owner_id = ? AND status IN ('reserved_pending_video', 'pending_review', 'approved', 'scheduled')`,
      )
      .run(nowIso, uid);

    // 3. Anonymize PII in 5-year legal/financial & moderation retention tables (preserve wallets & token_ledger intact)
    this.db.prepare('UPDATE payment_intents SET email = ? WHERE uid = ?').run(anonymizedEmail, uid);
    this.db
      .prepare(
        `UPDATE reservations
         SET username = ?, channel_name = 'anon_channel', photo_url = NULL, video_title = NULL, media_url = NULL, video_id = NULL
         WHERE owner_id = ?`,
      )
      .run(anonymizedUsername, uid);
    this.db
      .prepare('UPDATE moderation_logs SET username = ? WHERE owner_id = ?')
      .run(anonymizedUsername, uid);
    this.db
      .prepare('UPDATE activity_logs SET actor_email = ? WHERE actor_uid = ?')
      .run(anonymizedEmail, uid);

    return {
      uid,
      email: effectiveEmail,
      emailHash,
      anonymizedEmail,
      anonymizedUsername,
      username: authEntry?.username,
      phoneE164: authEntry?.phoneE164,
      photoUrl: authEntry?.photoUrl,
      photoStoragePath: authEntry?.photoStoragePath,
      photoBucket: authEntry?.photoBucket,
      avatarStoragePaths,
      videos,
      reservationMedia,
      uploadPartPaths,
      followedTargetUids,
      cancelledReservations: Number(cancelResult.changes || 0),
    };
  }

  public upsertUserFollow(followerId: string, targetUserId: string): void {
    if (!followerId || !targetUserId || followerId === targetUserId) return;
    this.db
      .prepare(
        `INSERT INTO user_follows (follower_id, target_user_id, created_at)
         VALUES (?, ?, ?)
         ON CONFLICT(follower_id, target_user_id) DO NOTHING`,
      )
      .run(followerId, targetUserId, new Date().toISOString());
  }

  public removeUserFollow(followerId: string, targetUserId: string): void {
    this.db
      .prepare('DELETE FROM user_follows WHERE follower_id = ? AND target_user_id = ?')
      .run(followerId, targetUserId);
  }

  public getFollowersCount(targetUserId: string): number {
    if (!targetUserId) return 0;
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM user_follows WHERE target_user_id = ?')
      .get(targetUserId) as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  public isUserFollowing(followerId: string, targetUserId: string): boolean {
    if (!followerId || !targetUserId || followerId === targetUserId) return false;
    const row = this.db
      .prepare('SELECT 1 AS ok FROM user_follows WHERE follower_id = ? AND target_user_id = ? LIMIT 1')
      .get(followerId, targetUserId) as { ok?: number } | undefined;
    return Boolean(row?.ok);
  }

  public followUserAtomic(
    followerId: string,
    targetUserId: string,
  ): { isFollowing: boolean; followersCount: number } {
    return this.transaction(() => {
      this.upsertUserFollow(followerId, targetUserId);
      return {
        isFollowing: this.isUserFollowing(followerId, targetUserId),
        followersCount: this.getFollowersCount(targetUserId),
      };
    });
  }

  public unfollowUserAtomic(
    followerId: string,
    targetUserId: string,
  ): { isFollowing: boolean; followersCount: number } {
    return this.transaction(() => {
      this.removeUserFollow(followerId, targetUserId);
      return {
        isFollowing: this.isUserFollowing(followerId, targetUserId),
        followersCount: this.getFollowersCount(targetUserId),
      };
    });
  }

  public getFollowersList(
    targetUserId: string,
    limit = 50,
  ): Array<{
    uid: string;
    username: string;
    channelName: string;
    photoUrl: string;
    followedAt: string;
  }> {
    if (!targetUserId) return [];
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit || 50)));
    const rows = this.db
      .prepare(
        `SELECT uf.follower_id AS uid,
                ai.username AS username,
                ai.channel_name AS channelName,
                COALESCE(ai.photo_url, '') AS photoUrl,
                uf.created_at AS followedAt
         FROM user_follows uf
         JOIN auth_index ai ON ai.uid = uf.follower_id
         WHERE uf.target_user_id = ? AND ai.status != 'deleted'
         ORDER BY uf.created_at DESC
         LIMIT ?`,
      )
      .all(targetUserId, safeLimit) as Array<{
      uid: string;
      username: string;
      channelName: string;
      photoUrl: string;
      followedAt: string;
    }>;
    return rows;
  }

  public getFollowedTargetsByUid(followerId: string): string[] {
    const rows = this.db
      .prepare('SELECT target_user_id FROM user_follows WHERE follower_id = ? ORDER BY created_at DESC')
      .all(followerId) as Array<{ target_user_id: string }>;
    return rows.map((r) => r.target_user_id).filter(Boolean);
  }

  public getLotteryAttempt(ownerId: string, idempotencyKey: string): ReservationLotteryAttemptRecord | null {
    if (!ownerId || !idempotencyKey) return null;
    const row = this.db
      .prepare('SELECT * FROM reservation_lottery_attempts WHERE owner_id = ? AND idempotency_key = ?')
      .get(ownerId, idempotencyKey) as
      | {
          owner_id: string;
          idempotency_key: string;
          lottery_id: string;
          cycle_id: string;
          segment_number: number;
          outcome: 'won' | 'lost';
          reservation_id: string | null;
          error_code: string | null;
          error_message: string | null;
          created_at: string;
        }
      | undefined;
    if (!row) return null;
    return {
      ownerId: row.owner_id,
      idempotencyKey: row.idempotency_key,
      lotteryId: row.lottery_id,
      cycleId: row.cycle_id,
      segmentNumber: row.segment_number,
      outcome: row.outcome,
      reservationId: row.reservation_id || undefined,
      errorCode: row.error_code || undefined,
      errorMessage: row.error_message || undefined,
      createdAt: row.created_at,
    };
  }

  public insertLotteryAttempt(entry: ReservationLotteryAttemptRecord): void {
    this.db
      .prepare(
        `INSERT OR IGNORE INTO reservation_lottery_attempts
         (owner_id, idempotency_key, lottery_id, cycle_id, segment_number, outcome, reservation_id, error_code, error_message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.ownerId,
        entry.idempotencyKey,
        entry.lotteryId,
        entry.cycleId,
        entry.segmentNumber,
        entry.outcome,
        entry.reservationId || null,
        entry.errorCode || null,
        entry.errorMessage || null,
        entry.createdAt,
      );
  }

  public insertLotteryLog(entry: ReservationLotteryLogRecord): void {
    this.db
      .prepare(
        `INSERT INTO reservation_lottery_logs
         (lottery_id, cycle_id, segment_number, window_ms, total_requests, unique_candidates, winner_uid, reservation_id, status, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        entry.lotteryId,
        entry.cycleId,
        entry.segmentNumber,
        entry.windowMs,
        entry.totalRequests,
        entry.uniqueCandidates,
        entry.winnerUid || null,
        entry.reservationId || null,
        entry.status,
        entry.detailsJson,
        entry.createdAt,
      );
  }

  public getLotteryLogs(limit = 100): ReservationLotteryLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM reservation_lottery_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<{
      lottery_id: string;
      cycle_id: string;
      segment_number: number;
      window_ms: number;
      total_requests: number;
      unique_candidates: number;
      winner_uid: string | null;
      reservation_id: string | null;
      status: ReservationLotteryLogRecord['status'];
      details_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({
      lotteryId: r.lottery_id,
      cycleId: r.cycle_id,
      segmentNumber: r.segment_number,
      windowMs: r.window_ms,
      totalRequests: r.total_requests,
      uniqueCandidates: r.unique_candidates,
      winnerUid: r.winner_uid || undefined,
      reservationId: r.reservation_id || undefined,
      status: r.status,
      detailsJson: r.details_json,
      createdAt: r.created_at,
    }));
  }

  public runDailyGuatemala1203Purge(nowMs = Date.now()): {
    ran: boolean;
    phase: 'live' | 'transition';
    cutoffCycleId: string;
    purgedLikes: number;
    purgedCycleStats: number;
    purgedDailyRankings: number;
    purgedPriorReservations: number;
    purgedPriorVideos: number;
    purgedPriorGrants: number;
    purgedPriorLotteryLogs: number;
    purgedPriorLotteryAttempts: number;
  } {
    const clock = computeBroadcastClock(nowMs);
    // At 12:03:00 PM GT (phase === 'live'), cutoff is clock.cycleId so ALL prior days (including previousCycleId) wipe immediately.
    // During the 3-minute 12:00-12:03 PM transition window, keep previousCycleId until 12:03 PM GT and wipe older days.
    const cutoffCycleId =
      clock.phase === 'live' ? clock.cycleId : clock.previousCycleId || clock.cycleId;
    const nowIso = new Date(nowMs).toISOString();

    return this.transaction(() => {
      const likesRes = this.db.prepare('DELETE FROM video_likes WHERE cycle_id < ?').run(cutoffCycleId);
      const statsRes = this.db.prepare('DELETE FROM cycle_video_stats WHERE cycle_id < ?').run(cutoffCycleId);
      const rankRes = this.db
        .prepare('DELETE FROM daily_winner_rankings WHERE cycle_id < ?')
        .run(cutoffCycleId);
      const grantsRes = this.db
        .prepare('DELETE FROM upload_queue_grants WHERE cycle_id < ?')
        .run(cutoffCycleId);
      this.db
        .prepare('DELETE FROM upload_fifo_window_state WHERE cycle_id < ?')
        .run(cutoffCycleId);
      this.db
        .prepare('DELETE FROM upload_fifo_notifications_log WHERE cycle_id < ?')
        .run(cutoffCycleId);
      const lotteryLogsRes = this.db
        .prepare('DELETE FROM reservation_lottery_logs WHERE cycle_id < ?')
        .run(cutoffCycleId);
      const lotteryAttRes = this.db
        .prepare('DELETE FROM reservation_lottery_attempts WHERE cycle_id < ?')
        .run(cutoffCycleId);
      const resvRes = this.db
        .prepare(
          `DELETE FROM reservations
           WHERE cycle_id < ?
             AND reservation_id NOT IN (
               SELECT COALESCE(reservation_id, '')
               FROM video_deletion_queue
               WHERE status IN ('pending', 'processing', 'retrying')
                 AND reservation_id IS NOT NULL
             )`,
        )
        .run(cutoffCycleId);
      const vidRes = this.db
        .prepare(
          `DELETE FROM videos
           WHERE status != 'saved'
             AND cycle_id != ''
             AND cycle_id < ?
             AND video_id NOT IN (
               SELECT video_id
               FROM video_deletion_queue
               WHERE status IN ('pending', 'processing', 'retrying')
             )`,
        )
        .run(cutoffCycleId);

      const purgedLikes = Number(likesRes.changes || 0);
      const purgedCycleStats = Number(statsRes.changes || 0);
      const purgedDailyRankings = Number(rankRes.changes || 0);
      const purgedPriorReservations = Number(resvRes.changes || 0);
      const purgedPriorVideos = Number(vidRes.changes || 0);
      const purgedPriorGrants = Number(grantsRes.changes || 0);
      const purgedPriorLotteryLogs = Number(lotteryLogsRes.changes || 0);
      const purgedPriorLotteryAttempts = Number(lotteryAttRes.changes || 0);
      const totalPurged =
        purgedLikes +
        purgedCycleStats +
        purgedDailyRankings +
        purgedPriorReservations +
        purgedPriorVideos +
        purgedPriorGrants +
        purgedPriorLotteryLogs +
        purgedPriorLotteryAttempts;

      const prevMaint = this.db
        .prepare(`SELECT value_text FROM system_maintenance_state WHERE key = 'last_daily_purge_cutoff'`)
        .get() as { value_text?: string } | undefined;
      if (totalPurged > 0 || prevMaint?.value_text !== cutoffCycleId) {
        this.db
          .prepare(
            `INSERT INTO system_maintenance_state (key, value_text, updated_at)
             VALUES ('last_daily_purge_cutoff', ?, ?)
             ON CONFLICT(key) DO UPDATE SET value_text = excluded.value_text, updated_at = excluded.updated_at`,
          )
          .run(cutoffCycleId, nowIso);
      }

      return {
        ran: true,
        phase: clock.phase,
        cutoffCycleId,
        purgedLikes,
        purgedCycleStats,
        purgedDailyRankings,
        purgedPriorReservations,
        purgedPriorVideos,
        purgedPriorGrants,
        purgedPriorLotteryLogs,
        purgedPriorLotteryAttempts,
      };
    });
  }

  public reclaimDiskSpace(forceFullVacuum = false): {
    checkpointed: boolean;
    vacuumed: boolean;
  } {
    let checkpointed = false;
    let vacuumed = false;
    try {
      this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
      checkpointed = true;
    } catch {
      // Ignore checkpoint busy race
    }
    try {
      if (forceFullVacuum) {
        this.db.exec('VACUUM;');
        this.db.exec('PRAGMA wal_checkpoint(TRUNCATE);');
        vacuumed = true;
      } else {
        const flRow = this.db.prepare('PRAGMA freelist_count;').get() as
          | { freelist_count?: number }
          | undefined;
        if (flRow && Number(flRow.freelist_count || 0) > 0) {
          this.db.exec('PRAGMA incremental_vacuum(500);');
          this.db.exec('PRAGMA wal_checkpoint(PASSIVE);');
        }
      }
    } catch {
      // Ignore vacuum contention when concurrent queries are active
    }
    return { checkpointed, vacuumed };
  }

  public runRetentionPurge(
    nowMs = Date.now(),
    policy: {
      uploadSessionRetentionMs?: number;
      nonFinancialLogRetentionMs?: number;
      deletionLogRetentionMs?: number;
      deletionQueueVerifiedRetentionMs?: number;
      webhookEventRetentionMs?: number;
      expiredFreeReservationRetentionMs?: number;
      completedAccountTombstoneRetentionMs?: number;
    } = {},
  ): {
    purgedOtps: number;
    purgedUploadSessions: number;
    purgedPreparations: number;
    purgedUploadJobs: number;
    purgedNonFinancialLogs: number;
    purgedDeletionLogs: number;
    purgedVerifiedQueueItems: number;
    purgedWebhookEvents: number;
    purgedExpiredFreeReservations: number;
    purgedEndedReservations: number;
    purgedEndedVideos: number;
    purgedLotteryRecords: number;
    purgedOrphanAvatars: number;
    purgedCompletedTombstones: number;
  } {
    const uploadCutoff = new Date(nowMs - (policy.uploadSessionRetentionMs ?? 5 * 60 * 1000)).toISOString();
    const shortJobCutoff = new Date(nowMs - 5 * 60 * 1000).toISOString();
    const logCutoff = new Date(nowMs - (policy.nonFinancialLogRetentionMs ?? 60 * 60 * 1000)).toISOString();
    const deletionCutoff = new Date(nowMs - (policy.deletionLogRetentionMs ?? 60 * 60 * 1000)).toISOString();
    const queueVerifiedCutoff = new Date(
      nowMs - (policy.deletionQueueVerifiedRetentionMs ?? 15 * 60 * 1000),
    ).toISOString();
    const webhookCutoff = new Date(nowMs - (policy.webhookEventRetentionMs ?? 7 * 24 * 60 * 60 * 1000)).toISOString();
    const resvCutoff = new Date(
      nowMs - (policy.expiredFreeReservationRetentionMs ?? 5 * 60 * 1000),
    ).toISOString();
    const completedTombstoneCutoff = new Date(
      nowMs - (policy.completedAccountTombstoneRetentionMs ?? 60 * 60 * 1000),
    ).toISOString();

    const filesToUnlink: string[] = [];

    const summary = this.transaction(() => {
      // Enforce strict account allowlist (purge any legacy full_name / location)
      this.db
        .prepare('UPDATE auth_index SET full_name = NULL, location = NULL WHERE full_name IS NOT NULL OR location IS NOT NULL')
        .run();

      const otpRes = this.db
        .prepare('DELETE FROM recovery_otps WHERE expires_at_ms < ? OR used = 1')
        .run(nowMs);

      const staleUploadPaths = this.db
        .prepare(
          `SELECT part_path, optimized_path FROM upload_sessions
           WHERE status IN ('completed', 'aborted', 'interrupted_stalled') OR updated_at < ?`,
        )
        .all(uploadCutoff) as Array<{ part_path: string | null; optimized_path: string | null }>;
      for (const row of staleUploadPaths) {
        if (row.part_path) filesToUnlink.push(row.part_path);
        if (row.optimized_path) filesToUnlink.push(row.optimized_path);
      }

      const upRes = this.db
        .prepare(
          "DELETE FROM upload_sessions WHERE status IN ('completed', 'aborted', 'interrupted_stalled') OR updated_at < ?",
        )
        .run(uploadCutoff);

      const stalePrepPaths = this.db
        .prepare(
          `SELECT part_path, output_path FROM upload_preparations
           WHERE status IN ('ready', 'failed', 'cancelled') OR updated_at < ?`,
        )
        .all(uploadCutoff) as Array<{ part_path: string | null; output_path: string | null }>;
      for (const row of stalePrepPaths) {
        if (row.part_path) filesToUnlink.push(row.part_path);
        if (row.output_path) filesToUnlink.push(row.output_path);
      }
      const prepRes = this.db
        .prepare(
          "DELETE FROM upload_preparations WHERE status IN ('ready', 'failed', 'cancelled') OR updated_at < ?",
        )
        .run(uploadCutoff);

      const jobRes = this.db
        .prepare(
          `DELETE FROM upload_job_states
           WHERE (status IN ('ready', 'failed', 'error') AND updated_at < ?)
              OR updated_at < ?`,
        )
        .run(shortJobCutoff, uploadCutoff);

      this.db.prepare('DELETE FROM upload_process_locks WHERE heartbeat_at < ?').run(uploadCutoff);
      this.db.prepare('DELETE FROM ffmpeg_job_slots WHERE heartbeat_at < ?').run(uploadCutoff);

      const logRes = this.db
        .prepare(
          `DELETE FROM activity_logs
           WHERE created_at < ?
             AND action NOT IN ('payment_checkout_created', 'payment_credited', 'admin_token_adjustment')`,
        )
        .run(logCutoff);
      const delLogRes = this.db
        .prepare('DELETE FROM video_deletion_logs WHERE created_at < ?')
        .run(deletionCutoff);
      const vqRes = this.db
        .prepare("DELETE FROM video_deletion_queue WHERE status = 'verified_deleted' AND updated_at < ?")
        .run(queueVerifiedCutoff);
      const sqRes = this.db
        .prepare(
          `DELETE FROM system_deletion_queue
           WHERE status = 'verified_deleted'
             AND updated_at < ?
             AND uid NOT IN (SELECT uid FROM deleted_accounts WHERE status != 'completed')`,
        )
        .run(queueVerifiedCutoff);
      const whRes = this.db
        .prepare('DELETE FROM processed_webhook_events WHERE processed_at < ?')
        .run(webhookCutoff);

      const endedVidRes = this.db
        .prepare(
          `DELETE FROM videos
           WHERE status IN ('broadcasted', 'expired', 'cancelled', 'rejected')
             AND updated_at < ?
             AND video_id NOT IN (
               SELECT video_id FROM video_deletion_queue WHERE status IN ('pending', 'processing', 'retrying')
             )`,
        )
        .run(resvCutoff);

      const freeResvDel = this.db
        .prepare(
          `DELETE FROM reservations
           WHERE segment_type = 'free'
             AND status IN ('cancelled', 'rejected', 'expired', 'broadcasted')
             AND updated_at < ?
             AND reservation_id NOT IN (
               SELECT COALESCE(reservation_id, '')
               FROM video_deletion_queue
               WHERE status IN ('pending', 'processing', 'retrying') AND reservation_id IS NOT NULL
             )`,
        )
        .run(resvCutoff);
      const otherResvDel = this.db
        .prepare(
          `DELETE FROM reservations
           WHERE segment_type != 'free'
             AND status IN ('cancelled', 'rejected', 'expired', 'broadcasted')
             AND updated_at < ?
             AND reservation_id NOT IN (
               SELECT COALESCE(reservation_id, '')
               FROM video_deletion_queue
               WHERE status IN ('pending', 'processing', 'retrying') AND reservation_id IS NOT NULL
             )`,
        )
        .run(resvCutoff);

      // Delete lottery logs/attempts whose slot has already ended
      let purgedLottery = 0;
      const lotterySlots = this.db
        .prepare(
          `SELECT DISTINCT cycle_id, segment_number FROM reservation_lottery_logs
           UNION
           SELECT DISTINCT cycle_id, segment_number FROM reservation_lottery_attempts`,
        )
        .all() as Array<{ cycle_id: string; segment_number: number }>;
      for (const ls of lotterySlots) {
        const slot = buildSlotDefinition(ls.cycle_id, ls.segment_number);
        if (slot.endEpochMs <= nowMs) {
          const l1 = this.db
            .prepare('DELETE FROM reservation_lottery_logs WHERE cycle_id = ? AND segment_number = ?')
            .run(ls.cycle_id, ls.segment_number);
          const l2 = this.db
            .prepare('DELETE FROM reservation_lottery_attempts WHERE cycle_id = ? AND segment_number = ?')
            .run(ls.cycle_id, ls.segment_number);
          purgedLottery += Number(l1.changes || 0) + Number(l2.changes || 0);
        }
      }

      // Delete orphan avatar blobs whose owner no longer exists or is no longer active
      const orphanAvatarsRes = this.db
        .prepare(
          `DELETE FROM avatar_blobs
           WHERE uid NOT IN (SELECT uid FROM auth_index WHERE status != 'deleted')`,
        )
        .run();

      // Purge completed account-deletion tombstones once external deletion verified + Firebase 1h token TTL elapsed
      const completedTombRes = this.db
        .prepare(
          `DELETE FROM deleted_accounts
           WHERE status = 'completed'
             AND completed_at IS NOT NULL
             AND completed_at < ?
             AND uid NOT IN (
               SELECT uid FROM system_deletion_queue WHERE status IN ('pending', 'retrying')
             )
             AND uid NOT IN (
               SELECT COALESCE(owner_id, '') FROM video_deletion_queue WHERE status IN ('pending', 'processing', 'retrying')
             )`,
        )
        .run(completedTombstoneCutoff);

      const purgedFreeCount = Number(freeResvDel.changes || 0);
      const purgedOtherCount = Number(otherResvDel.changes || 0);

      return {
        purgedOtps: Number(otpRes.changes || 0),
        purgedUploadSessions: Number(upRes.changes || 0),
        purgedPreparations: Number(prepRes.changes || 0),
        purgedUploadJobs: Number(jobRes.changes || 0),
        purgedNonFinancialLogs: Number(logRes.changes || 0),
        purgedDeletionLogs: Number(delLogRes.changes || 0),
        purgedVerifiedQueueItems: Number(vqRes.changes || 0) + Number(sqRes.changes || 0),
        purgedWebhookEvents: Number(whRes.changes || 0),
        purgedExpiredFreeReservations: purgedFreeCount,
        purgedEndedReservations: purgedFreeCount + purgedOtherCount,
        purgedEndedVideos: Number(endedVidRes.changes || 0),
        purgedLotteryRecords: purgedLottery,
        purgedOrphanAvatars: Number(orphanAvatarsRes.changes || 0),
        purgedCompletedTombstones: Number(completedTombRes.changes || 0),
      };
    });

    for (const filePath of filesToUnlink) {
      try {
        if (filePath && fs.existsSync(filePath)) {
          fs.unlinkSync(filePath);
        }
      } catch {
        // Ignore non-fatal temp unlink failure
      }
    }

    const totalDeleted =
      summary.purgedOtps +
      summary.purgedUploadSessions +
      summary.purgedPreparations +
      summary.purgedUploadJobs +
      summary.purgedNonFinancialLogs +
      summary.purgedDeletionLogs +
      summary.purgedVerifiedQueueItems +
      summary.purgedEndedReservations +
      summary.purgedEndedVideos +
      summary.purgedLotteryRecords +
      summary.purgedOrphanAvatars +
      summary.purgedCompletedTombstones;
    if (totalDeleted > 0) {
      this.reclaimDiskSpace(false);
    }

    return summary;
  }

  // --- 6-Slot Video Upload Waiting Queue & Notifications ---
  public getUploadNotificationsEnabled(uid: string): boolean {
    const row = this.db
      .prepare('SELECT upload_notifications_enabled FROM user_upload_preferences WHERE uid = ?')
      .get(uid) as { upload_notifications_enabled: number } | undefined;
    return Boolean(row?.upload_notifications_enabled);
  }

  public setUploadNotificationsEnabled(uid: string, enabled: boolean): boolean {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_upload_preferences (uid, upload_notifications_enabled, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           upload_notifications_enabled = excluded.upload_notifications_enabled,
           updated_at = excluded.updated_at`,
      )
      .run(uid, enabled ? 1 : 0, nowIso);
    return enabled;
  }

  public upsertFcmDeviceToken(params: {
    uid: string;
    token: string;
    platform: 'web' | 'android' | 'ios';
    userAgent?: string | null;
  }): { token: string; uid: string; platform: 'web' | 'android' | 'ios'; updatedAt: string } {
    const nowIso = new Date().toISOString();
    const safePlatform: 'web' | 'android' | 'ios' =
      params.platform === 'android' || params.platform === 'ios' ? params.platform : 'web';
    const safeUa =
      typeof params.userAgent === 'string' && params.userAgent.trim()
        ? params.userAgent.trim().slice(0, 240)
        : null;
    this.db
      .prepare(
        `INSERT INTO fcm_device_tokens (token, uid, platform, user_agent, created_at, updated_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(token) DO UPDATE SET
           uid = excluded.uid,
           platform = excluded.platform,
           user_agent = COALESCE(excluded.user_agent, fcm_device_tokens.user_agent),
           updated_at = excluded.updated_at,
           last_seen_at = excluded.last_seen_at`,
      )
      .run(params.token, params.uid, safePlatform, safeUa, nowIso, nowIso, nowIso);
    return {
      token: params.token,
      uid: params.uid,
      platform: safePlatform,
      updatedAt: nowIso,
    };
  }

  public deleteFcmDeviceToken(uid: string, token: string): number {
    const res = this.db
      .prepare('DELETE FROM fcm_device_tokens WHERE uid = ? AND token = ?')
      .run(uid, token);
    return Number(res.changes || 0);
  }

  public deleteFcmTokensByValues(tokens: string[]): number {
    const unique = Array.from(new Set(tokens.filter((t) => typeof t === 'string' && t.length > 0)));
    if (unique.length === 0) return 0;
    let deleted = 0;
    const stmt = this.db.prepare('DELETE FROM fcm_device_tokens WHERE token = ?');
    this.transaction(() => {
      for (const token of unique) {
        const res = stmt.run(token);
        deleted += Number(res.changes || 0);
      }
    });
    return deleted;
  }

  public purgeFcmTokensForUser(uid: string): number {
    const res = this.db.prepare('DELETE FROM fcm_device_tokens WHERE uid = ?').run(uid);
    return Number(res.changes || 0);
  }

  public getFcmDeviceTokensByUid(uid: string): Array<{
    token: string;
    platform: 'web' | 'android' | 'ios';
    updatedAt: string;
  }> {
    const rows = this.db
      .prepare(
        `SELECT token, platform, updated_at
         FROM fcm_device_tokens
         WHERE uid = ?
         ORDER BY updated_at DESC
         LIMIT 20`,
      )
      .all(uid) as Array<{ token: string; platform: string; updated_at: string }>;
    return rows.map((r) => ({
      token: r.token,
      platform: r.platform === 'android' || r.platform === 'ios' ? r.platform : 'web',
      updatedAt: r.updated_at,
    }));
  }

  public countFcmDeviceTokensByUid(uid: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM fcm_device_tokens WHERE uid = ?')
      .get(uid) as { cnt?: number } | undefined;
    return Number(row?.cnt || 0);
  }

  public claimFcmPushDeliverySlot(params: {
    reservationId: string;
    uid: string;
    cycleId: string;
    segmentNumber: number;
  }): boolean {
    const nowIso = new Date().toISOString();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO upload_fcm_push_deliveries
         (reservation_id, uid, cycle_id, segment_number, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'pending', ?, ?)`,
      )
      .run(
        params.reservationId,
        params.uid,
        params.cycleId,
        params.segmentNumber,
        nowIso,
        nowIso,
      );
    return Number(res.changes || 0) > 0;
  }

  public updateFcmPushDeliveryResult(params: {
    reservationId: string;
    status:
      | 'sent'
      | 'skipped_disabled'
      | 'skipped_no_tokens'
      | 'skipped_unconfigured'
      | 'failed';
    tokensTargeted?: number;
    tokensSent?: number;
    tokensFailed?: number;
    tokensPruned?: number;
    lastError?: string | null;
  }): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE upload_fcm_push_deliveries
         SET status = ?,
             tokens_targeted = ?,
             tokens_sent = ?,
             tokens_failed = ?,
             tokens_pruned = ?,
             last_error = ?,
             updated_at = ?
         WHERE reservation_id = ?`,
      )
      .run(
        params.status,
        Number(params.tokensTargeted || 0),
        Number(params.tokensSent || 0),
        Number(params.tokensFailed || 0),
        Number(params.tokensPruned || 0),
        params.lastError ? String(params.lastError).slice(0, 400) : null,
        nowIso,
        params.reservationId,
      );
  }

  public getFcmPushDeliveryByReservation(reservationId: string): {
    reservationId: string;
    uid: string;
    status: string;
    tokensTargeted: number;
    tokensSent: number;
    tokensFailed: number;
    tokensPruned: number;
    lastError: string | null;
  } | null {
    const row = this.db
      .prepare(
        `SELECT reservation_id, uid, status, tokens_targeted, tokens_sent, tokens_failed, tokens_pruned, last_error
         FROM upload_fcm_push_deliveries
         WHERE reservation_id = ?`,
      )
      .get(reservationId) as
      | {
          reservation_id: string;
          uid: string;
          status: string;
          tokens_targeted: number;
          tokens_sent: number;
          tokens_failed: number;
          tokens_pruned: number;
          last_error: string | null;
        }
      | undefined;
    if (!row) return null;
    return {
      reservationId: row.reservation_id,
      uid: row.uid,
      status: row.status,
      tokensTargeted: Number(row.tokens_targeted || 0),
      tokensSent: Number(row.tokens_sent || 0),
      tokensFailed: Number(row.tokens_failed || 0),
      tokensPruned: Number(row.tokens_pruned || 0),
      lastError: row.last_error || null,
    };
  }

  public acknowledgeUploadQueueNotifications(uid: string, reservationId?: string): number {
    const nowIso = new Date().toISOString();
    if (reservationId) {
      const res = this.db
        .prepare(
          'UPDATE upload_queue_grants SET notification_read_at = ? WHERE uid = ? AND reservation_id = ? AND notification_read_at IS NULL',
        )
        .run(nowIso, uid, reservationId);
      return Number(res.changes || 0);
    }
    const res = this.db
      .prepare(
        'UPDATE upload_queue_grants SET notification_read_at = ? WHERE uid = ? AND notification_read_at IS NULL',
      )
      .run(nowIso, uid);
    return Number(res.changes || 0);
  }

  public markUploadQueueGrantNotified(reservationId: string): boolean {
    const nowIso = new Date().toISOString();
    return this.transaction(() => {
      const grant = this.db
        .prepare(
          'SELECT reservation_id, uid, cycle_id, segment_number, notification_dispatched_at FROM upload_queue_grants WHERE reservation_id = ?',
        )
        .get(reservationId) as
        | {
            reservation_id: string;
            uid: string;
            cycle_id: string;
            segment_number: number;
            notification_dispatched_at: string | null;
          }
        | undefined;
      if (!grant) return false;

      const logged = this.db
        .prepare('SELECT 1 AS ok FROM upload_fifo_notifications_log WHERE reservation_id = ?')
        .get(reservationId) as { ok?: number } | undefined;
      if (logged?.ok) {
        if (!grant.notification_dispatched_at) {
          this.db
            .prepare('UPDATE upload_queue_grants SET notification_dispatched_at = ? WHERE reservation_id = ?')
            .run(nowIso, reservationId);
        }
        return false;
      }

      this.db
        .prepare(
          `INSERT OR IGNORE INTO upload_fifo_notifications_log
           (reservation_id, uid, cycle_id, segment_number, dispatched_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(grant.reservation_id, grant.uid, grant.cycle_id, grant.segment_number, nowIso);

      this.db
        .prepare(
          'UPDATE upload_queue_grants SET notification_dispatched_at = ? WHERE reservation_id = ? AND notification_dispatched_at IS NULL',
        )
        .run(nowIso, reservationId);
      return true;
    });
  }

  public computeCompletedTurnsByServerClock(cycleId: string, serverNowMs: number): number {
    if (!cycleId) return 0;
    const cycleStartMs = getCycleStartEpochMs(cycleId);
    const slotDurationMs = BLOCK_DURATION_SECONDS * 1000;
    if (!Number.isFinite(cycleStartMs) || serverNowMs < cycleStartMs + slotDurationMs) {
      return 0;
    }
    const elapsedMs = serverNowMs - cycleStartMs;
    return Math.max(0, Math.min(TOTAL_DAILY_SEGMENTS, Math.floor(elapsedMs / slotDurationMs)));
  }

  public getFifoWindowSnapshot(
    nowMs = Date.now(),
    windowSize = 6,
  ): {
    activeCycleId: string;
    lastCompletedTurn: number;
    windowStart: number;
    windowEnd: number;
    windowSize: number;
    authorizedCount: number;
  } {
    const clampedWindow = Math.max(1, Math.min(6, Math.floor(Number(windowSize) || 6)));
    const safeNowMs = Number.isFinite(nowMs) ? Number(nowMs) : Date.now();
    const clock = computeBroadcastClock(safeNowMs);
    const activeCycleId = clock.cycleId;
    const row = this.db
      .prepare('SELECT last_completed_turn FROM upload_fifo_window_state WHERE cycle_id = ?')
      .get(activeCycleId) as { last_completed_turn?: number } | undefined;
    const stored = Math.max(0, Math.min(TOTAL_DAILY_SEGMENTS, Number(row?.last_completed_turn ?? 0)));
    const clockCompleted = this.computeCompletedTurnsByServerClock(activeCycleId, safeNowMs);
    const lastCompletedTurn = Math.max(stored, clockCompleted);
    const windowStart = lastCompletedTurn + 1;
    const windowEnd = Math.min(TOTAL_DAILY_SEGMENTS, lastCompletedTurn + clampedWindow);
    const authorizedCount = windowStart <= windowEnd ? windowEnd - windowStart + 1 : 0;
    return {
      activeCycleId,
      lastCompletedTurn,
      windowStart,
      windowEnd,
      windowSize: clampedWindow,
      authorizedCount,
    };
  }

  public isTurnInStrictFifoWindow(
    cycleId: string,
    segmentNumber: number,
    nowMs = Date.now(),
    windowSize = 6,
  ): boolean {
    if (!Number.isInteger(segmentNumber) || segmentNumber < 1 || segmentNumber > TOTAL_DAILY_SEGMENTS) {
      return false;
    }
    const win = this.getFifoWindowSnapshot(nowMs, windowSize);
    if (cycleId !== win.activeCycleId) return false;
    return segmentNumber >= win.windowStart && segmentNumber <= win.windowEnd;
  }

  public reconcileUploadQueueGrants(params: {
    maxConcurrent?: number;
    idleGrantTtlMs?: number;
    nowMs?: number;
    isExemptUid?: (uid: string) => boolean;
    isSlotStillValid?: (cycleId: string, segmentNumber: number) => boolean;
  } = {}): {
    activeCycleId: string;
    lastCompletedTurn: number;
    windowStart: number;
    windowEnd: number;
    windowSize: number;
    activeGrants: Array<{
      reservationId: string;
      uid: string;
      cycleId: string;
      segmentNumber: number;
      grantedAt: string;
      notificationDispatchedAt: string | null;
      notificationReadAt: string | null;
    }>;
    newlyGranted: Array<{
      reservationId: string;
      uid: string;
      cycleId: string;
      segmentNumber: number;
      grantedAt: string;
    }>;
  } {
    // Strictly cap window size at 6 consecutive turns immediately following lastCompletedTurn.
    const windowSize = Math.max(1, Math.min(6, Math.floor(Number(params.maxConcurrent ?? 6) || 6)));
    const nowMs = Number.isFinite(params.nowMs) ? Number(params.nowMs) : Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const isExemptUid = params.isExemptUid || (() => false);
    const clock = computeBroadcastClock(nowMs);
    const activeCycleId = clock.cycleId;

    return this.transaction(() => {
      // 1. Atomically & monotonically advance last_completed_turn strictly from the official server clock.
      // Early video upload/compression/publication NEVER advances this counter.
      const stateRow = this.db
        .prepare('SELECT last_completed_turn FROM upload_fifo_window_state WHERE cycle_id = ?')
        .get(activeCycleId) as { last_completed_turn?: number } | undefined;
      const storedCompleted = Math.max(
        0,
        Math.min(TOTAL_DAILY_SEGMENTS, Number(stateRow?.last_completed_turn ?? 0)),
      );
      const clockCompleted = this.computeCompletedTurnsByServerClock(activeCycleId, nowMs);
      const lastCompletedTurn = Math.max(storedCompleted, clockCompleted);

      if (!stateRow || lastCompletedTurn > storedCompleted) {
        this.db
          .prepare(
            `INSERT INTO upload_fifo_window_state (cycle_id, last_completed_turn, updated_at)
             VALUES (?, ?, ?)
             ON CONFLICT(cycle_id) DO UPDATE SET
               last_completed_turn = CASE
                 WHEN excluded.last_completed_turn > upload_fifo_window_state.last_completed_turn
                 THEN excluded.last_completed_turn
                 ELSE upload_fifo_window_state.last_completed_turn
               END,
               updated_at = CASE
                 WHEN excluded.last_completed_turn > upload_fifo_window_state.last_completed_turn
                 THEN excluded.updated_at
                 ELSE upload_fifo_window_state.updated_at
               END`,
          )
          .run(activeCycleId, lastCompletedTurn, nowIso);
      }

      const windowStart = lastCompletedTurn + 1;
      const windowEnd = Math.min(TOTAL_DAILY_SEGMENTS, lastCompletedTurn + windowSize);

      // 2. Keep ONLY grants belonging to activeCycleId strictly inside [windowStart, windowEnd]
      // and still in reserved_pending_video (never revoke due to idle TTL or transfer_verified).
      const existingGrants = this.db
        .prepare(
          `SELECT g.reservation_id, g.uid, g.cycle_id, g.segment_number, g.granted_at,
                  g.notification_dispatched_at, g.notification_read_at,
                  r.status AS resv_status, r.is_admin_reservation AS resv_is_admin
           FROM upload_queue_grants g
           LEFT JOIN reservations r ON r.reservation_id = g.reservation_id
           ORDER BY g.cycle_id ASC, g.segment_number ASC`,
        )
        .all() as Array<{
        reservation_id: string;
        uid: string;
        cycle_id: string;
        segment_number: number;
        granted_at: string;
        notification_dispatched_at: string | null;
        notification_read_at: string | null;
        resv_status: string | null;
        resv_is_admin: number | null;
      }>;

      for (const g of existingGrants) {
        const insideWindow =
          windowStart <= windowEnd &&
          g.cycle_id === activeCycleId &&
          g.segment_number >= windowStart &&
          g.segment_number <= windowEnd;
        const stillEligible =
          g.resv_status === 'reserved_pending_video' &&
          !g.resv_is_admin &&
          !isExemptUid(g.uid);
        if (!insideWindow || !stillEligible) {
          this.db.prepare('DELETE FROM upload_queue_grants WHERE reservation_id = ?').run(g.reservation_id);
        }
      }

      // 3. Grant every eligible reservation inside the strict consecutive interval [windowStart, windowEnd].
      const newlyGranted: Array<{
        reservationId: string;
        uid: string;
        cycleId: string;
        segmentNumber: number;
        grantedAt: string;
      }> = [];

      if (windowStart <= windowEnd) {
        const candidates = this.db
          .prepare(
            `SELECT r.reservation_id, r.owner_id, r.cycle_id, r.segment_number,
                    g.reservation_id AS existing_grant_id,
                    nl.dispatched_at AS prior_notified_at
             FROM reservations r
             LEFT JOIN upload_queue_grants g ON g.reservation_id = r.reservation_id
             LEFT JOIN upload_fifo_notifications_log nl ON nl.reservation_id = r.reservation_id
             WHERE r.status = 'reserved_pending_video'
               AND r.is_admin_reservation = 0
               AND r.cycle_id = ?
               AND r.segment_number >= ?
               AND r.segment_number <= ?
             ORDER BY r.segment_number ASC, r.created_at ASC, r.reservation_id ASC`,
          )
          .all(activeCycleId, windowStart, windowEnd) as Array<{
          reservation_id: string;
          owner_id: string;
          cycle_id: string;
          segment_number: number;
          existing_grant_id: string | null;
          prior_notified_at: string | null;
        }>;

        for (const cand of candidates) {
          if (isExemptUid(cand.owner_id)) continue;
          if (cand.existing_grant_id) continue;

          const ins = this.db
            .prepare(
              `INSERT OR IGNORE INTO upload_queue_grants
               (reservation_id, uid, cycle_id, segment_number, granted_at, notification_dispatched_at, notification_read_at)
               VALUES (?, ?, ?, ?, ?, ?, NULL)`,
            )
            .run(
              cand.reservation_id,
              cand.owner_id,
              cand.cycle_id,
              cand.segment_number,
              nowIso,
              cand.prior_notified_at ?? null,
            );

          if (Number(ins.changes || 0) > 0 && !cand.prior_notified_at) {
            newlyGranted.push({
              reservationId: cand.reservation_id,
              uid: cand.owner_id,
              cycleId: cand.cycle_id,
              segmentNumber: cand.segment_number,
              grantedAt: nowIso,
            });
          }
        }
      }

      const finalGrants = this.db
        .prepare(
          `SELECT reservation_id, uid, cycle_id, segment_number, granted_at, notification_dispatched_at, notification_read_at
           FROM upload_queue_grants
           ORDER BY cycle_id ASC, segment_number ASC, granted_at ASC`,
        )
        .all() as Array<{
        reservation_id: string;
        uid: string;
        cycle_id: string;
        segment_number: number;
        granted_at: string;
        notification_dispatched_at: string | null;
        notification_read_at: string | null;
      }>;

      return {
        activeCycleId,
        lastCompletedTurn,
        windowStart,
        windowEnd,
        windowSize,
        activeGrants: finalGrants.map((r) => ({
          reservationId: r.reservation_id,
          uid: r.uid,
          cycleId: r.cycle_id,
          segmentNumber: r.segment_number,
          grantedAt: r.granted_at,
          notificationDispatchedAt: r.notification_dispatched_at,
          notificationReadAt: r.notification_read_at,
        })),
        newlyGranted,
      };
    });
  }

  public getWaitingQueueForPendingUploads(params: {
    nowMs?: number;
    windowSize?: number;
    isExemptUid?: (uid: string) => boolean;
    isSlotStillValid?: (cycleId: string, segmentNumber: number) => boolean;
  } = {}): Array<{
    reservationId: string;
    uid: string;
    cycleId: string;
    segmentNumber: number;
    createdAt: string;
    queuePosition: number;
  }> {
    const isExemptUid = params.isExemptUid || (() => false);
    const isSlotStillValid = params.isSlotStillValid || (() => true);
    const win = this.getFifoWindowSnapshot(params.nowMs ?? Date.now(), params.windowSize ?? 6);

    const rows = this.db
      .prepare(
        `SELECT r.reservation_id, r.owner_id, r.cycle_id, r.segment_number, r.created_at
         FROM reservations r
         WHERE r.status = 'reserved_pending_video'
           AND r.is_admin_reservation = 0
           AND (
             r.cycle_id > ?
             OR (r.cycle_id = ? AND r.segment_number > ?)
           )
         ORDER BY r.cycle_id ASC, r.segment_number ASC, r.created_at ASC, r.reservation_id ASC`,
      )
      .all(win.activeCycleId, win.activeCycleId, win.windowEnd) as Array<{
      reservation_id: string;
      owner_id: string;
      cycle_id: string;
      segment_number: number;
      created_at: string;
    }>;

    const result: Array<{
      reservationId: string;
      uid: string;
      cycleId: string;
      segmentNumber: number;
      createdAt: string;
      queuePosition: number;
    }> = [];

    for (const row of rows) {
      if (isExemptUid(row.owner_id)) continue;
      if (!isSlotStillValid(row.cycle_id, row.segment_number)) continue;
      result.push({
        reservationId: row.reservation_id,
        uid: row.owner_id,
        cycleId: row.cycle_id,
        segmentNumber: row.segment_number,
        createdAt: row.created_at,
        queuePosition: result.length + 1,
      });
    }
    return result;
  }

  public releaseUploadQueueGrantForTransferCompleted(_reservationId: string): boolean {
    // Strictly disabled: FIFO upload window advances ONLY when a turn finishes by the official server clock.
    return false;
  }

  public insertUploadPreparation(rec: UploadPreparationRecord): void {
    this.db
      .prepare(
        `INSERT INTO upload_preparations
         (prep_id, uid, reservation_id, cycle_id, file_name, mime_type, file_fingerprint, original_bytes, received_bytes, compressed_bytes, duration_seconds, width, height, sha256, was_compressed, part_path, output_path, status, error_message, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.prepId,
        rec.uid,
        rec.reservationId,
        rec.cycleId,
        rec.fileName,
        rec.mimeType,
        rec.fileFingerprint ?? null,
        rec.originalBytes,
        rec.receivedBytes,
        rec.compressedBytes ?? null,
        rec.durationSeconds,
        rec.width ?? null,
        rec.height ?? null,
        rec.sha256 ?? null,
        rec.wasCompressed ? 1 : 0,
        rec.partPath,
        rec.outputPath ?? null,
        rec.status,
        rec.errorMessage ?? null,
        rec.createdAt,
        rec.updatedAt,
      );
  }

  public getUploadPreparationById(prepId: string): UploadPreparationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM upload_preparations WHERE prep_id = ?')
      .get(prepId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      prepId: String(row.prep_id),
      uid: String(row.uid),
      reservationId: String(row.reservation_id),
      cycleId: String(row.cycle_id),
      fileName: String(row.file_name),
      mimeType: String(row.mime_type),
      fileFingerprint: typeof row.file_fingerprint === 'string' ? row.file_fingerprint : undefined,
      originalBytes: Number(row.original_bytes),
      receivedBytes: Number(row.received_bytes),
      compressedBytes: typeof row.compressed_bytes === 'number' ? row.compressed_bytes : undefined,
      durationSeconds: Number(row.duration_seconds || 0),
      width: typeof row.width === 'number' ? row.width : undefined,
      height: typeof row.height === 'number' ? row.height : undefined,
      sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
      wasCompressed: Boolean(row.was_compressed),
      partPath: String(row.part_path),
      outputPath: typeof row.output_path === 'string' ? row.output_path : undefined,
      status: String(row.status) as UploadPreparationRecord['status'],
      errorMessage: typeof row.error_message === 'string' ? row.error_message : undefined,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  public findResumableUploadPreparation(
    uid: string,
    reservationId: string,
    fileFingerprint: string,
    originalBytes: number,
  ): UploadPreparationRecord | null {
    if (!uid || !reservationId || !fileFingerprint) return null;
    const row = this.db
      .prepare(
        `SELECT prep_id FROM upload_preparations
         WHERE uid = ? AND reservation_id = ? AND file_fingerprint = ? AND original_bytes = ?
           AND status IN ('uploading_raw', 'compressing', 'ready', 'failed')
         ORDER BY updated_at DESC LIMIT 1`,
      )
      .get(uid, reservationId, fileFingerprint, originalBytes) as { prep_id: string } | undefined;
    return row ? this.getUploadPreparationById(row.prep_id) : null;
  }

  public getActivePreparationPaths(maxAgeMs = 60 * 60 * 1000): Set<string> {
    const cutoffIso = new Date(Date.now() - maxAgeMs).toISOString();
    const rows = this.db
      .prepare(
        `SELECT part_path, output_path FROM upload_preparations
         WHERE status IN ('uploading_raw', 'compressing', 'ready') AND updated_at >= ?`,
      )
      .all(cutoffIso) as Array<{ part_path?: string | null; output_path?: string | null }>;
    const paths = new Set<string>();
    for (const r of rows) {
      if (r.part_path) paths.add(path.resolve(r.part_path));
      if (r.output_path) paths.add(path.resolve(r.output_path));
    }
    return paths;
  }

  public acquireUploadProcessLock(
    lockKey: string,
    ownerProcess: string,
    uploadId: string,
    staleMs = 180_000,
  ): boolean {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - Math.max(1000, staleMs)).toISOString();
    return this.transaction(() => {
      this.db
        .prepare('DELETE FROM upload_process_locks WHERE heartbeat_at <= ?')
        .run(cutoffIso);
      const existing = this.db
        .prepare('SELECT owner_process, upload_id FROM upload_process_locks WHERE lock_key = ?')
        .get(lockKey) as { owner_process: string; upload_id: string | null } | undefined;
      if (existing) {
        if (existing.owner_process === ownerProcess && existing.upload_id === uploadId) {
          this.db
            .prepare('UPDATE upload_process_locks SET heartbeat_at = ? WHERE lock_key = ?')
            .run(nowIso, lockKey);
          return true;
        }
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO upload_process_locks (lock_key, owner_process, upload_id, acquired_at, heartbeat_at)
           VALUES (?, ?, ?, ?, ?)`,
        )
        .run(lockKey, ownerProcess, uploadId, nowIso, nowIso);
      return true;
    });
  }

  public heartbeatUploadProcessLock(lockKey: string, ownerProcess: string): void {
    const nowIso = new Date().toISOString();
    this.db
      .prepare('UPDATE upload_process_locks SET heartbeat_at = ? WHERE lock_key = ? AND owner_process = ?')
      .run(nowIso, lockKey, ownerProcess);
  }

  public releaseUploadProcessLock(lockKey: string, ownerProcess: string): void {
    this.db
      .prepare('DELETE FROM upload_process_locks WHERE lock_key = ? AND owner_process = ?')
      .run(lockKey, ownerProcess);
  }

  public hasActiveUploadProcessLock(lockKey: string, staleMs = 180_000): { active: boolean; uploadId?: string } {
    const cutoffIso = new Date(Date.now() - Math.max(1000, staleMs)).toISOString();
    const row = this.db
      .prepare('SELECT upload_id FROM upload_process_locks WHERE lock_key = ? AND heartbeat_at > ?')
      .get(lockKey, cutoffIso) as { upload_id: string | null } | undefined;
    return row ? { active: true, uploadId: row.upload_id || undefined } : { active: false };
  }

  public tryAcquireFfmpegSlot(
    jobId: string,
    ownerProcess: string,
    kind: string,
    maxConcurrent = 2,
    staleMs = 240_000,
  ): number | null {
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const cutoffIso = new Date(nowMs - Math.max(5000, staleMs)).toISOString();
    return this.transaction(() => {
      this.db.prepare('DELETE FROM ffmpeg_job_slots WHERE heartbeat_at <= ?').run(cutoffIso);
      const rows = this.db
        .prepare('SELECT slot_index FROM ffmpeg_job_slots ORDER BY slot_index ASC')
        .all() as Array<{ slot_index: number }>;
      const used = new Set(rows.map((r) => Number(r.slot_index)));
      for (let i = 0; i < maxConcurrent; i += 1) {
        if (!used.has(i)) {
          this.db
            .prepare(
              `INSERT INTO ffmpeg_job_slots (slot_index, job_id, owner_process, kind, acquired_at, heartbeat_at)
               VALUES (?, ?, ?, ?, ?, ?)`,
            )
            .run(i, jobId, ownerProcess, kind, nowIso, nowIso);
          return i;
        }
      }
      return null;
    });
  }

  public heartbeatFfmpegSlot(slotIndex: number, jobId: string, ownerProcess: string): void {
    this.db
      .prepare(
        'UPDATE ffmpeg_job_slots SET heartbeat_at = ? WHERE slot_index = ? AND job_id = ? AND owner_process = ?',
      )
      .run(new Date().toISOString(), slotIndex, jobId, ownerProcess);
  }

  public releaseFfmpegSlot(slotIndex: number, jobId: string, ownerProcess: string): void {
    this.db
      .prepare('DELETE FROM ffmpeg_job_slots WHERE slot_index = ? AND job_id = ? AND owner_process = ?')
      .run(slotIndex, jobId, ownerProcess);
  }

  public getFfmpegSlotStats(staleMs = 240_000): { active: number; jobs: Array<{ slotIndex: number; jobId: string; kind: string }> } {
    const cutoffIso = new Date(Date.now() - Math.max(5000, staleMs)).toISOString();
    const rows = this.db
      .prepare('SELECT slot_index, job_id, kind FROM ffmpeg_job_slots WHERE heartbeat_at > ? ORDER BY slot_index ASC')
      .all(cutoffIso) as Array<{ slot_index: number; job_id: string; kind: string }>;
    return {
      active: rows.length,
      jobs: rows.map((r) => ({ slotIndex: Number(r.slot_index), jobId: r.job_id, kind: r.kind })),
    };
  }

  public upsertUploadJobState(rec: UploadJobStateRecord): void {
    this.db
      .prepare(
        `INSERT INTO upload_job_states
         (job_id, kind, uid, reservation_id, status, compression_percent, compression_pass, total_passes,
          storage_percent, raw_bytes, compressed_bytes, duration_seconds, width, height, sha256, was_compressed,
          download_url, message, http_status, error, code, supabase_error, trace_id, diagnostics_json, result_json, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           status = excluded.status,
           compression_percent = excluded.compression_percent,
           compression_pass = excluded.compression_pass,
           total_passes = excluded.total_passes,
           storage_percent = excluded.storage_percent,
           raw_bytes = excluded.raw_bytes,
           compressed_bytes = excluded.compressed_bytes,
           duration_seconds = excluded.duration_seconds,
           width = excluded.width,
           height = excluded.height,
           sha256 = excluded.sha256,
           was_compressed = excluded.was_compressed,
           download_url = excluded.download_url,
           message = excluded.message,
           http_status = excluded.http_status,
           error = excluded.error,
           code = excluded.code,
           supabase_error = excluded.supabase_error,
           trace_id = excluded.trace_id,
           diagnostics_json = excluded.diagnostics_json,
           result_json = excluded.result_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.jobId,
        rec.kind,
        rec.uid,
        rec.reservationId,
        rec.status,
        Math.max(0, Math.min(100, Math.round(rec.compressionPercent || 0))),
        Math.max(1, Math.round(rec.compressionPass || 1)),
        Math.max(1, Math.round(rec.totalPasses || 1)),
        typeof rec.storagePercent === 'number' ? Math.max(0, Math.min(100, Math.round(rec.storagePercent))) : null,
        Math.max(0, Math.round(rec.rawBytes || 0)),
        typeof rec.compressedBytes === 'number' ? Math.round(rec.compressedBytes) : null,
        typeof rec.durationSeconds === 'number' ? rec.durationSeconds : null,
        typeof rec.width === 'number' ? Math.round(rec.width) : null,
        typeof rec.height === 'number' ? Math.round(rec.height) : null,
        rec.sha256 ?? null,
        typeof rec.wasCompressed === 'boolean' ? (rec.wasCompressed ? 1 : 0) : null,
        rec.downloadUrl ?? null,
        rec.message || '',
        typeof rec.httpStatus === 'number' ? rec.httpStatus : null,
        rec.error ?? null,
        rec.code ?? null,
        rec.supabaseError ? 1 : 0,
        rec.traceId ?? null,
        rec.diagnosticsJson ?? null,
        rec.resultJson ?? null,
        rec.updatedAt,
      );
  }

  public getUploadJobState(jobId: string): UploadJobStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM upload_job_states WHERE job_id = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      jobId: String(row.job_id),
      kind: String(row.kind) as 'upload' | 'prep',
      uid: String(row.uid),
      reservationId: String(row.reservation_id || ''),
      status: String(row.status),
      compressionPercent: Number(row.compression_percent || 0),
      compressionPass: Number(row.compression_pass || 1),
      totalPasses: Number(row.total_passes || 1),
      storagePercent: typeof row.storage_percent === 'number' ? row.storage_percent : undefined,
      rawBytes: Number(row.raw_bytes || 0),
      compressedBytes: typeof row.compressed_bytes === 'number' ? row.compressed_bytes : undefined,
      durationSeconds: typeof row.duration_seconds === 'number' ? row.duration_seconds : undefined,
      width: typeof row.width === 'number' ? row.width : undefined,
      height: typeof row.height === 'number' ? row.height : undefined,
      sha256: typeof row.sha256 === 'string' ? row.sha256 : undefined,
      wasCompressed: typeof row.was_compressed === 'number' ? Boolean(row.was_compressed) : undefined,
      downloadUrl: typeof row.download_url === 'string' ? row.download_url : undefined,
      message: String(row.message || ''),
      httpStatus: typeof row.http_status === 'number' ? row.http_status : undefined,
      error: typeof row.error === 'string' ? row.error : undefined,
      code: typeof row.code === 'string' ? row.code : undefined,
      supabaseError: Boolean(row.supabase_error),
      traceId: typeof row.trace_id === 'string' ? row.trace_id : undefined,
      diagnosticsJson: typeof row.diagnostics_json === 'string' ? row.diagnostics_json : undefined,
      resultJson: typeof row.result_json === 'string' ? row.result_json : undefined,
      updatedAt: String(row.updated_at),
    };
  }

  public releaseStalledUploadSlots(params: {
    stalledAfterMs: number;
    nowMs?: number;
    activeReservationIds?: Set<string>;
  }): { releasedReservationIds: string[]; markedSessionsCount: number } {
    const nowMs = params.nowMs ?? Date.now();
    const cutoffIso = new Date(nowMs - Math.max(1, params.stalledAfterMs)).toISOString();
    const lockCutoffIso = new Date(nowMs - 180_000).toISOString();
    const nowIso = new Date(nowMs).toISOString();
    const activeIds = new Set<string>(params.activeReservationIds || []);

    return this.transaction(() => {
      // Include active cross-process upload locks from other Express workers
      const dbLockedRows = this.db
        .prepare("SELECT lock_key FROM upload_process_locks WHERE lock_key LIKE 'resv:%' AND heartbeat_at > ?")
        .all(lockCutoffIso) as Array<{ lock_key: string }>;
      for (const lr of dbLockedRows) {
        activeIds.add(lr.lock_key.slice(5));
      }

      const stalledSessions = this.db
        .prepare(
          `SELECT DISTINCT s.reservation_id
           FROM upload_sessions s
           INNER JOIN upload_queue_grants g ON g.reservation_id = s.reservation_id
           WHERE s.status = 'in_progress'
             AND COALESCE(s.transfer_verified, 0) = 0
             AND s.reservation_id != 'admin_bank'
             AND COALESCE(s.last_heartbeat_at, s.updated_at) <= ?`,
        )
        .all(cutoffIso) as Array<{ reservation_id: string }>;

      const eligibleStalled = stalledSessions.filter((r) => !activeIds.has(r.reservation_id));
      if (eligibleStalled.length === 0) {
        return { releasedReservationIds: [], markedSessionsCount: 0 };
      }

      const updSess = this.db.prepare(
        `UPDATE upload_sessions
         SET status = 'interrupted_stalled',
             lifecycle_state = 'interrupted',
             last_error_stage = 'upload_stalled_timeout',
             last_error_message = 'Subida inactiva liberó el espacio para la cola.',
             updated_at = ?
         WHERE reservation_id = ? AND status = 'in_progress' AND COALESCE(transfer_verified, 0) = 0`,
      );
      const delGrant = this.db.prepare('DELETE FROM upload_queue_grants WHERE reservation_id = ?');
      const updResv = this.db.prepare(
        `UPDATE reservations
         SET updated_at = ?
         WHERE reservation_id = ? AND status = 'reserved_pending_video'`,
      );

      let markedSessionsCount = 0;
      const releasedReservationIds: string[] = [];
      for (const row of eligibleStalled) {
        const resSess = updSess.run(nowIso, row.reservation_id);
        markedSessionsCount += Number(resSess.changes || 0);
        const resGrant = delGrant.run(row.reservation_id);
        if (Number(resGrant.changes || 0) > 0) {
          releasedReservationIds.push(row.reservation_id);
          updResv.run(nowIso, row.reservation_id);
        }
      }
      return { releasedReservationIds, markedSessionsCount };
    });
  }

  // --- Authoritative Per-UID, Versioned Onboarding Tutorial State ---
  public getUserTutorialState(uid: string): {
    version: number;
    status: 'pending' | 'completed' | 'skipped';
    completedTours: Array<'turnos' | 'live' | 'profile'>;
    updatedAt: string;
  } | null {
    const cleanUid = String(uid || '').trim();
    if (!cleanUid) return null;
    const row = this.db
      .prepare(
        `SELECT tutorial_version, status, completed_tours_json, updated_at
         FROM user_tutorial_state
         WHERE uid = ?`,
      )
      .get(cleanUid) as
      | {
          tutorial_version: number;
          status: string;
          completed_tours_json: string;
          updated_at: string;
        }
      | undefined;
    if (!row) return null;
    let parsedTours: unknown = [];
    try {
      parsedTours = JSON.parse(row.completed_tours_json || '[]');
    } catch {
      parsedTours = [];
    }
    const completedTours = Array.isArray(parsedTours)
      ? Array.from(
          new Set(
            parsedTours.filter(
              (t): t is 'turnos' | 'live' | 'profile' =>
                t === 'turnos' || t === 'live' || t === 'profile',
            ),
          ),
        )
      : [];
    const status =
      row.status === 'completed' || row.status === 'skipped' || row.status === 'pending'
        ? row.status
        : 'pending';
    return {
      version: Math.max(0, Math.floor(Number(row.tutorial_version || 0))),
      status,
      completedTours,
      updatedAt: String(row.updated_at || ''),
    };
  }

  public upsertUserTutorialState(params: {
    uid: string;
    version: number;
    status: 'pending' | 'completed' | 'skipped';
    completedTours: Array<'turnos' | 'live' | 'profile'>;
  }): {
    version: number;
    status: 'pending' | 'completed' | 'skipped';
    completedTours: Array<'turnos' | 'live' | 'profile'>;
    updatedAt: string;
  } {
    const cleanUid = String(params.uid || '').trim();
    const version = Math.max(0, Math.floor(Number(params.version || 0)));
    const status: 'pending' | 'completed' | 'skipped' =
      params.status === 'completed' || params.status === 'skipped' || params.status === 'pending'
        ? params.status
        : 'pending';
    const completedTours = Array.from(
      new Set(
        (params.completedTours || []).filter(
          (t): t is 'turnos' | 'live' | 'profile' =>
            t === 'turnos' || t === 'live' || t === 'profile',
        ),
      ),
    );
    const nowIso = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO user_tutorial_state (uid, tutorial_version, status, completed_tours_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(uid) DO UPDATE SET
           tutorial_version = excluded.tutorial_version,
           status = excluded.status,
           completed_tours_json = excluded.completed_tours_json,
           updated_at = excluded.updated_at`,
      )
      .run(cleanUid, version, status, JSON.stringify(completedTours), nowIso);
    return { version, status, completedTours, updatedAt: nowIso };
  }

  // --- Video Likes, Persistent Cycle Stats & Daily Top-3 Winners Podium ---
  public upsertCycleVideoStats(params: {
    videoId: string;
    cycleId: string;
    segmentNumber: number;
    ownerId: string;
    username: string;
    channelName: string;
    photoUrl?: string;
    title: string;
    createdAt?: string;
    updatedAt?: string;
  }): void {
    if (!params.videoId || !params.cycleId || !params.ownerId) return;
    const nowIso = params.updatedAt || new Date().toISOString();
    const createdIso = params.createdAt || nowIso;
    this.db
      .prepare(
        `INSERT INTO cycle_video_stats
         (video_id, cycle_id, segment_number, owner_id, username, channel_name, photo_url, title, likes_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           cycle_id = excluded.cycle_id,
           segment_number = excluded.segment_number,
           owner_id = excluded.owner_id,
           username = excluded.username,
           channel_name = excluded.channel_name,
           photo_url = excluded.photo_url,
           title = excluded.title,
           updated_at = excluded.updated_at`,
      )
      .run(
        params.videoId,
        params.cycleId,
        params.segmentNumber,
        params.ownerId,
        params.username,
        params.channelName,
        params.photoUrl || null,
        params.title,
        createdIso,
        nowIso,
      );
  }

  public getVideoLikesSummary(
    videoId: string,
    viewerUid?: string | null,
  ): { videoId: string; totalLikes: number; viewerHasLiked: boolean } {
    if (!videoId) return { videoId: '', totalLikes: 0, viewerHasLiked: false };
    const statRow = this.db
      .prepare('SELECT likes_count FROM cycle_video_stats WHERE video_id = ?')
      .get(videoId) as { likes_count: number } | undefined;
    const countRow = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM video_likes WHERE video_id = ?')
      .get(videoId) as { cnt: number };
    const totalLikes = Math.max(Number(statRow?.likes_count || 0), Number(countRow?.cnt || 0));

    let viewerHasLiked = false;
    if (viewerUid) {
      const likedRow = this.db
        .prepare('SELECT 1 FROM video_likes WHERE video_id = ? AND liker_uid = ? LIMIT 1')
        .get(videoId, viewerUid);
      viewerHasLiked = Boolean(likedRow);
    }
    return { videoId, totalLikes, viewerHasLiked };
  }

  public toggleVideoLike(params: {
    videoId: string;
    likerUid: string;
    nowIso?: string;
  }): {
    liked: boolean;
    totalLikes: number;
    videoId: string;
    cycleId: string;
    ownerId: string;
  } {
    const nowIso = params.nowIso || new Date().toISOString();
    return this.transaction(() => {
      const video = this.getVideoById(params.videoId);
      const existingStat = this.db
        .prepare('SELECT * FROM cycle_video_stats WHERE video_id = ?')
        .get(params.videoId) as
        | {
            video_id: string;
            cycle_id: string;
            segment_number: number;
            owner_id: string;
            username: string;
            channel_name: string;
            photo_url: string | null;
            title: string;
            likes_count: number;
            created_at: string;
          }
        | undefined;

      if (!video && !existingStat) {
        throw new Error('Video no encontrado para recibir me gusta.');
      }

      const cycleId = video?.cycleId || existingStat!.cycle_id;
      const ownerId = video?.ownerId || existingStat!.owner_id;
      if (!cycleId) {
        throw new Error('Este video no pertenece a un ciclo de transmisión activo.');
      }

      if (video && !existingStat) {
        this.upsertCycleVideoStats({
          videoId: video.videoId,
          cycleId: video.cycleId,
          segmentNumber: video.segmentNumber,
          ownerId: video.ownerId,
          username: video.username,
          channelName: video.channelName,
          photoUrl: video.photoUrl,
          title: video.title,
          createdAt: video.createdAt,
          updatedAt: nowIso,
        });
      }

      const existingLike = this.db
        .prepare('SELECT id FROM video_likes WHERE video_id = ? AND liker_uid = ? LIMIT 1')
        .get(params.videoId, params.likerUid) as { id: string } | undefined;

      let liked: boolean;
      if (existingLike) {
        this.db.prepare('DELETE FROM video_likes WHERE id = ?').run(existingLike.id);
        liked = false;
      } else {
        this.db
          .prepare(
            `INSERT INTO video_likes (id, video_id, cycle_id, owner_id, liker_uid, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(`vlike_${crypto.randomUUID()}`, params.videoId, cycleId, ownerId, params.likerUid, nowIso);
        liked = true;
      }

      const cntRow = this.db
        .prepare('SELECT COUNT(*) AS cnt FROM video_likes WHERE video_id = ?')
        .get(params.videoId) as { cnt: number };
      const totalLikes = Number(cntRow?.cnt || 0);

      this.db
        .prepare('UPDATE cycle_video_stats SET likes_count = ?, updated_at = ? WHERE video_id = ?')
        .run(totalLikes, nowIso, params.videoId);

      return {
        liked,
        totalLikes,
        videoId: params.videoId,
        cycleId,
        ownerId,
      };
    });
  }

  public getCycleOwnerLeaderboard(cycleId: string): {
    totalLikesInCycle: number;
    totalParticipants: number;
    entries: Array<{
      ownerId: string;
      username: string;
      channelName: string;
      photoUrl?: string;
      totalLikes: number;
      videosCount: number;
      earliestActivityAt: string;
    }>;
  } {
    const rows = this.db
      .prepare(
        `SELECT
           s.owner_id AS owner_id,
           COALESCE(NULLIF(a.username, ''), MAX(s.username)) AS username,
           COALESCE(NULLIF(a.channel_name, ''), MAX(s.channel_name)) AS channel_name,
           COALESCE(NULLIF(a.photo_url, ''), MAX(s.photo_url)) AS photo_url,
           SUM(s.likes_count) AS total_likes,
           COUNT(DISTINCT s.video_id) AS videos_count,
           MIN(s.created_at) AS earliest_activity_at
         FROM cycle_video_stats s
         LEFT JOIN auth_index a ON a.uid = s.owner_id
         WHERE s.cycle_id = ?
           AND (a.status IS NULL OR a.status != 'deleted')
         GROUP BY s.owner_id
         HAVING SUM(s.likes_count) > 0
         ORDER BY total_likes DESC, videos_count DESC, earliest_activity_at ASC, s.owner_id ASC`,
      )
      .all(cycleId) as Array<{
      owner_id: string;
      username: string;
      channel_name: string;
      photo_url: string | null;
      total_likes: number;
      videos_count: number;
      earliest_activity_at: string;
    }>;

    const totalLikesInCycle = rows.reduce((acc, r) => acc + Number(r.total_likes || 0), 0);
    return {
      totalLikesInCycle,
      totalParticipants: rows.length,
      entries: rows.map((r) => ({
        ownerId: r.owner_id,
        username: r.username,
        channelName: r.channel_name,
        photoUrl: r.photo_url || undefined,
        totalLikes: Number(r.total_likes || 0),
        videosCount: Number(r.videos_count || 0),
        earliestActivityAt: r.earliest_activity_at,
      })),
    };
  }

  public getDailyWinnerRanking(cycleId: string): DailyWinnerRankingRecord | null {
    const row = this.db
      .prepare('SELECT * FROM daily_winner_rankings WHERE cycle_id = ?')
      .get(cycleId) as
      | {
          cycle_id: string;
          status: 'finalized';
          total_likes_in_cycle: number;
          total_participants: number;
          podium_json: string;
          finalized_at: string;
          finalized_by: string;
        }
      | undefined;
    if (!row) return null;
    let podium: DailyPodiumEntry[] = [];
    try {
      const parsed = JSON.parse(row.podium_json || '[]');
      if (Array.isArray(parsed)) podium = parsed as DailyPodiumEntry[];
    } catch {
      podium = [];
    }
    return {
      cycleId: row.cycle_id,
      status: row.status,
      totalLikesInCycle: Number(row.total_likes_in_cycle || 0),
      totalParticipants: Number(row.total_participants || 0),
      podium,
      finalizedAt: row.finalized_at,
      finalizedBy: row.finalized_by,
    };
  }

  public finalizeDailyRankingsForCycle(
    cycleId: string,
    finalizedBy = 'system:daily-close',
    nowIso = new Date().toISOString(),
  ): DailyWinnerRankingRecord {
    return this.transaction(() => {
      const existing = this.getDailyWinnerRanking(cycleId);
      if (existing) return existing;

      const board = this.getCycleOwnerLeaderboard(cycleId);
      const medals: Array<'gold' | 'silver' | 'bronze'> = ['gold', 'silver', 'bronze'];
      const podium: DailyPodiumEntry[] = board.entries.slice(0, 3).map((entry, idx) => ({
        rank: (idx + 1) as 1 | 2 | 3,
        medal: medals[idx],
        ownerId: entry.ownerId,
        username: entry.username,
        channelName: entry.channelName,
        photoUrl: entry.photoUrl,
        totalLikes: entry.totalLikes,
        videosCount: entry.videosCount,
        earliestActivityAt: entry.earliestActivityAt,
      }));

      this.db
        .prepare(
          `INSERT OR IGNORE INTO daily_winner_rankings
           (cycle_id, status, total_likes_in_cycle, total_participants, podium_json, finalized_at, finalized_by)
           VALUES (?, 'finalized', ?, ?, ?, ?, ?)`,
        )
        .run(
          cycleId,
          board.totalLikesInCycle,
          board.totalParticipants,
          JSON.stringify(podium),
          nowIso,
          finalizedBy,
        );

      return (
        this.getDailyWinnerRanking(cycleId) || {
          cycleId,
          status: 'finalized',
          totalLikesInCycle: board.totalLikesInCycle,
          totalParticipants: board.totalParticipants,
          podium,
          finalizedAt: nowIso,
          finalizedBy,
        }
      );
    });
  }

  public getLatestDailyWinnerRanking(): DailyWinnerRankingRecord | null {
    const row = this.db
      .prepare('SELECT cycle_id FROM daily_winner_rankings ORDER BY cycle_id DESC LIMIT 1')
      .get() as { cycle_id: string } | undefined;
    return row ? this.getDailyWinnerRanking(row.cycle_id) : null;
  }

  private mapMuxAssetRow(r: Record<string, unknown>): MuxAssetRecord {
    return {
      videoId: String(r.video_id || ''),
      muxAssetId: String(r.mux_asset_id || ''),
      playbackId: r.playback_id ? String(r.playback_id) : undefined,
      playbackPolicy: r.playback_policy === 'public' ? 'public' : 'signed',
      cycleId: String(r.cycle_id || ''),
      endEpochMs: Number(r.end_epoch_ms || 0),
      durationSeconds: Number(r.duration_seconds || 0),
      status: String(r.status || 'preparing') as MuxAssetRecord['status'],
      confirmedDeleted: Number(r.confirmed_deleted || 0) === 1,
      deleteAttempts: Number(r.delete_attempts || 0),
      nextRetryAtMs: r.next_retry_at_ms !== null && r.next_retry_at_ms !== undefined ? Number(r.next_retry_at_ms) : null,
      dwellSeconds: r.dwell_seconds !== null && r.dwell_seconds !== undefined ? Number(r.dwell_seconds) : null,
      lastError: r.last_error ? String(r.last_error) : null,
      createdAt: String(r.created_at || ''),
      deletedAt: r.deleted_at ? String(r.deleted_at) : null,
      updatedAt: String(r.updated_at || ''),
    };
  }

  public upsertMuxAsset(rec: MuxAssetRecord): void {
    this.db
      .prepare(
        `INSERT INTO mux_assets
         (video_id, mux_asset_id, playback_id, playback_policy, cycle_id, end_epoch_ms, duration_seconds, status, confirmed_deleted, delete_attempts, next_retry_at_ms, dwell_seconds, last_error, created_at, deleted_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(video_id) DO UPDATE SET
           mux_asset_id = excluded.mux_asset_id,
           playback_id = COALESCE(excluded.playback_id, mux_assets.playback_id),
           playback_policy = excluded.playback_policy,
           cycle_id = excluded.cycle_id,
           end_epoch_ms = excluded.end_epoch_ms,
           duration_seconds = excluded.duration_seconds,
           status = excluded.status,
           confirmed_deleted = excluded.confirmed_deleted,
           delete_attempts = excluded.delete_attempts,
           next_retry_at_ms = excluded.next_retry_at_ms,
           dwell_seconds = excluded.dwell_seconds,
           last_error = excluded.last_error,
           deleted_at = excluded.deleted_at,
           updated_at = excluded.updated_at`,
      )
      .run(
        rec.videoId,
        rec.muxAssetId,
        rec.playbackId || null,
        rec.playbackPolicy,
        rec.cycleId,
        rec.endEpochMs,
        rec.durationSeconds,
        rec.status,
        rec.confirmedDeleted ? 1 : 0,
        rec.deleteAttempts,
        rec.nextRetryAtMs,
        rec.dwellSeconds,
        rec.lastError,
        rec.createdAt,
        rec.deletedAt,
        rec.updatedAt,
      );
  }

  public getMuxAssetByVideoId(videoId: string): MuxAssetRecord | null {
    const row = this.db
      .prepare('SELECT * FROM mux_assets WHERE video_id = ?')
      .get(videoId) as Record<string, unknown> | undefined;
    return row ? this.mapMuxAssetRow(row) : null;
  }

  public listMuxAssetsPendingDeletion(): MuxAssetRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM mux_assets WHERE confirmed_deleted = 0 AND status != 'deleted' ORDER BY end_epoch_ms ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMuxAssetRow(r));
  }

  public listAllMuxAssets(limit = 200): MuxAssetRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM mux_assets ORDER BY updated_at DESC LIMIT ?')
      .all(Math.min(500, Math.max(1, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapMuxAssetRow(r));
  }

  public getMuxDailyMinutesUsed(cycleId: string): number {
    const row = this.db
      .prepare('SELECT COALESCE(SUM(duration_seconds), 0) AS total_sec FROM mux_assets WHERE cycle_id = ?')
      .get(cycleId) as { total_sec?: number } | undefined;
    return Number(row?.total_sec || 0) / 60;
  }

  public updateMuxAssetDeletionStatus(params: {
    videoId: string;
    status: MuxAssetRecord['status'];
    confirmedDeleted: boolean;
    deleteAttempts: number;
    nextRetryAtMs: number | null;
    lastError: string | null;
    deletedAt?: string;
    dwellSeconds?: number;
  }): void {
    this.db
      .prepare(
        `UPDATE mux_assets
         SET status = ?,
             confirmed_deleted = ?,
             delete_attempts = ?,
             next_retry_at_ms = ?,
             last_error = ?,
             deleted_at = COALESCE(?, deleted_at),
             dwell_seconds = COALESCE(?, dwell_seconds),
             updated_at = ?
         WHERE video_id = ?`,
      )
      .run(
        params.status,
        params.confirmedDeleted ? 1 : 0,
        params.deleteAttempts,
        params.nextRetryAtMs,
        params.lastError,
        params.deletedAt || null,
        params.dwellSeconds ?? null,
        new Date().toISOString(),
        params.videoId,
      );
  }
}


