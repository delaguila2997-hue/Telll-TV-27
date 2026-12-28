import crypto from 'node:crypto';
import type { MuxAssetRecord, TellTvDb } from './server-db.ts';

export interface MuxEnvConfigStatus {
  enabledFlag: boolean;
  hasCredentials: boolean;
  hasSigningKey: boolean;
  hasWebhookSecret: boolean;
  active: boolean;
  maxDailyMinutes: number | null;
  autoDeleteGraceSeconds: number;
  billingNote: string;
}

export interface MuxAssetRemote {
  id: string;
  status: string;
  passthrough?: string;
  duration?: number;
  playbackIds: Array<{ id: string; policy: 'public' | 'signed' }>;
  createdAt?: string;
}

export interface MuxAdapterOptions {
  tokenId: string;
  tokenSecret: string;
  signingKeyId?: string;
  signingKeyPrivateKey?: string;
  webhookSecret?: string;
  apiBaseUrl?: string;
  streamBaseUrl?: string;
  maxDailyMinutes?: number | null;
  autoDeleteGraceSeconds?: number;
  fetchImpl?: typeof fetch;
}

export interface MuxCleanupSummary {
  enabled: boolean;
  checked: number;
  deletedConfirmed: number;
  skippedStillAiring: number;
  failedRetries: number;
  orphansDeleted: number;
  errors: Array<{ videoId?: string; muxAssetId: string; error: string }>;
}

const DEFAULT_MUX_API_BASE = 'https://api.mux.com';
const DEFAULT_MUX_STREAM_BASE = 'https://stream.mux.com';
const DEFAULT_AUTO_DELETE_GRACE_SECONDS = 120;

export function getMuxEnvConfigStatus(env: NodeJS.ProcessEnv = process.env): MuxEnvConfigStatus {
  const enabledFlag = String(env.MUX_ENABLED || '').trim().toLowerCase() === 'true';
  const tokenId = String(env.MUX_TOKEN_ID || '').trim();
  const tokenSecret = String(env.MUX_TOKEN_SECRET || '').trim();
  const hasCredentials = Boolean(tokenId && tokenSecret);
  const hasSigningKey = Boolean(
    String(env.MUX_PLAYBACK_SIGNING_KEY_ID || '').trim() &&
      String(env.MUX_PLAYBACK_SIGNING_PRIVATE_KEY || '').trim(),
  );
  const hasWebhookSecret = Boolean(String(env.MUX_WEBHOOK_SECRET || '').trim());
  const rawMaxMin = Number(env.MUX_MAX_DAILY_MINUTES || '');
  const maxDailyMinutes = Number.isFinite(rawMaxMin) && rawMaxMin > 0 ? Math.floor(rawMaxMin) : null;
  const rawGrace = Number(env.MUX_AUTO_DELETE_GRACE_SECONDS || '');
  const autoDeleteGraceSeconds =
    Number.isFinite(rawGrace) && rawGrace >= 30 ? Math.floor(rawGrace) : DEFAULT_AUTO_DELETE_GRACE_SECONDS;

  return {
    enabledFlag,
    hasCredentials,
    hasSigningKey,
    hasWebhookSecret,
    active: enabledFlag && hasCredentials,
    maxDailyMinutes,
    autoDeleteGraceSeconds,
    billingNote:
      'Mux cobra por minutos codificados, minutos almacenados y minutos entregados. Permanece desactivado hasta configurar MUX_ENABLED=true y credenciales autorizadas.',
  };
}

export function createMuxAdapterFromEnv(env: NodeJS.ProcessEnv = process.env): MuxHybridAdapter | null {
  const status = getMuxEnvConfigStatus(env);
  if (!status.active) return null;
  return new MuxHybridAdapter({
    tokenId: String(env.MUX_TOKEN_ID || '').trim(),
    tokenSecret: String(env.MUX_TOKEN_SECRET || '').trim(),
    signingKeyId: String(env.MUX_PLAYBACK_SIGNING_KEY_ID || '').trim() || undefined,
    signingKeyPrivateKey: String(env.MUX_PLAYBACK_SIGNING_PRIVATE_KEY || '').trim() || undefined,
    webhookSecret: String(env.MUX_WEBHOOK_SECRET || '').trim() || undefined,
    maxDailyMinutes: status.maxDailyMinutes,
    autoDeleteGraceSeconds: status.autoDeleteGraceSeconds,
  });
}

function base64UrlEncode(input: Buffer | string): string {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function normalizePemPrivateKey(raw?: string): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.includes('BEGIN')) {
    return trimmed.replace(/\\n/g, '\n');
  }
  try {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    return decoded.includes('BEGIN') ? decoded : null;
  } catch {
    return null;
  }
}

export class MuxHybridAdapter {
  private readonly authHeader: string;
  private readonly apiBaseUrl: string;
  private readonly streamBaseUrl: string;
  private readonly signingKeyId?: string;
  private readonly signingPrivateKeyPem: string | null;
  private readonly webhookSecret?: string;
  public readonly maxDailyMinutes: number | null;
  public readonly autoDeleteGraceSeconds: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: MuxAdapterOptions) {
    if (!opts.tokenId || !opts.tokenSecret) {
      throw new Error('MuxHybridAdapter requiere tokenId y tokenSecret.');
    }
    this.authHeader = `Basic ${Buffer.from(`${opts.tokenId}:${opts.tokenSecret}`).toString('base64')}`;
    this.apiBaseUrl = (opts.apiBaseUrl || DEFAULT_MUX_API_BASE).replace(/\/+$/, '');
    this.streamBaseUrl = (opts.streamBaseUrl || DEFAULT_MUX_STREAM_BASE).replace(/\/+$/, '');
    this.signingKeyId = opts.signingKeyId;
    this.signingPrivateKeyPem = normalizePemPrivateKey(opts.signingKeyPrivateKey);
    this.webhookSecret = opts.webhookSecret;
    this.maxDailyMinutes =
      typeof opts.maxDailyMinutes === 'number' && Number.isFinite(opts.maxDailyMinutes) && opts.maxDailyMinutes > 0
        ? Math.floor(opts.maxDailyMinutes)
        : null;
    this.autoDeleteGraceSeconds =
      typeof opts.autoDeleteGraceSeconds === 'number' && opts.autoDeleteGraceSeconds >= 0
        ? Math.floor(opts.autoDeleteGraceSeconds)
        : DEFAULT_AUTO_DELETE_GRACE_SECONDS;
    this.fetchImpl = opts.fetchImpl || fetch;
  }

  public get hasSigningKey(): boolean {
    return Boolean(this.signingKeyId && this.signingPrivateKeyPem);
  }

  public verifyWebhookSignature(rawBody: string, signatureHeader: string | undefined): boolean {
    if (!this.webhookSecret || !signatureHeader) return false;
    const parts = new Map<string, string>();
    for (const piece of signatureHeader.split(',')) {
      const idx = piece.indexOf('=');
      if (idx <= 0) continue;
      parts.set(piece.slice(0, idx).trim(), piece.slice(idx + 1).trim());
    }
    const timestamp = parts.get('t');
    const v1 = parts.get('v1');
    if (!timestamp || !v1) return false;
    const expected = crypto
      .createHmac('sha256', this.webhookSecret)
      .update(`${timestamp}.${rawBody}`)
      .digest('hex');
    const a = Buffer.from(expected, 'hex');
    const b = Buffer.from(v1, 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  }

  public buildPlaybackUrl(
    playbackId: string,
    policy: 'public' | 'signed',
    expiresAtEpochSec: number,
  ): string {
    const cleanId = String(playbackId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      throw new Error('playbackId inválido para URL Mux.');
    }
    const baseUrl = `${this.streamBaseUrl}/${cleanId}.m3u8`;
    if (policy === 'public') {
      return baseUrl;
    }
    if (!this.signingKeyId || !this.signingPrivateKeyPem) {
      throw new Error('Faltan MUX_PLAYBACK_SIGNING_KEY_ID / MUX_PLAYBACK_SIGNING_PRIVATE_KEY para URLs firmadas.');
    }
    const header = base64UrlEncode(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: this.signingKeyId }));
    const payload = base64UrlEncode(
      JSON.stringify({
        sub: cleanId,
        aud: 'v',
        exp: Math.max(Math.floor(Date.now() / 1000) + 60, Math.floor(expiresAtEpochSec)),
      }),
    );
    const signingInput = `${header}.${payload}`;
    const signer = crypto.createSign('RSA-SHA256');
    signer.update(signingInput);
    const signature = base64UrlEncode(signer.sign(this.signingPrivateKeyPem));
    return `${baseUrl}?token=${signingInput}.${signature}`;
  }

  public async createAssetFromUrl(params: {
    videoId: string;
    sourceUrl: string;
    durationSeconds: number;
    endEpochMs: number;
    cycleId: string;
    db?: TellTvDb;
  }): Promise<MuxAssetRemote> {
    if (this.maxDailyMinutes !== null && params.db) {
      const usedMinutes = params.db.getMuxDailyMinutesUsed(params.cycleId);
      const projected = usedMinutes + Math.max(0, params.durationSeconds) / 60;
      if (projected > this.maxDailyMinutes) {
        throw new Error(
          `MUX_DAILY_LIMIT_EXCEEDED: ${projected.toFixed(2)}/${this.maxDailyMinutes} min permitidos en ciclo ${params.cycleId}.`,
        );
      }
    }
    const parsed = new URL(params.sourceUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      throw new Error('URL fuente inválida para Mux.');
    }
    const playbackPolicy: Array<'signed' | 'public'> = this.hasSigningKey ? ['signed'] : ['public'];
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/video/v1/assets`, {
      method: 'POST',
      headers: {
        Authorization: this.authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        input: [{ url: params.sourceUrl }],
        playback_policy: playbackPolicy,
        passthrough: params.videoId,
        video_quality: 'basic',
      }),
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      throw new Error(`Mux create asset failed (${resp.status}): ${bodyText.slice(0, 200)}`);
    }
    const json = (await resp.json()) as { data?: Record<string, unknown> };
    return this.normalizeAsset(json.data || {});
  }

  public async getAsset(assetId: string): Promise<MuxAssetRemote | null> {
    const cleanId = String(assetId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) return null;
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/video/v1/assets/${cleanId}`, {
      method: 'GET',
      headers: { Authorization: this.authHeader },
    });
    if (resp.status === 404) return null;
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      throw new Error(`Mux get asset failed (${resp.status}): ${bodyText.slice(0, 200)}`);
    }
    const json = (await resp.json()) as { data?: Record<string, unknown> };
    return this.normalizeAsset(json.data || {});
  }

  public async listAssets(limit = 50): Promise<MuxAssetRemote[]> {
    const resp = await this.fetchImpl(`${this.apiBaseUrl}/video/v1/assets?limit=${Math.min(100, Math.max(1, limit))}`, {
      method: 'GET',
      headers: { Authorization: this.authHeader },
    });
    if (!resp.ok) {
      const bodyText = await resp.text().catch(() => '');
      throw new Error(`Mux list assets failed (${resp.status}): ${bodyText.slice(0, 200)}`);
    }
    const json = (await resp.json()) as { data?: Array<Record<string, unknown>> };
    return Array.isArray(json.data) ? json.data.map((item) => this.normalizeAsset(item)) : [];
  }

  public async deleteAssetWithConfirmation(assetId: string): Promise<{ deleted: boolean; confirmed404: boolean }> {
    const cleanId = String(assetId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cleanId) {
      return { deleted: false, confirmed404: false };
    }
    const delResp = await this.fetchImpl(`${this.apiBaseUrl}/video/v1/assets/${cleanId}`, {
      method: 'DELETE',
      headers: { Authorization: this.authHeader },
    });
    if (delResp.status === 404) {
      return { deleted: true, confirmed404: true };
    }
    if (!delResp.ok && delResp.status !== 204) {
      const bodyText = await delResp.text().catch(() => '');
      throw new Error(`Mux delete asset failed (${delResp.status}): ${bodyText.slice(0, 200)}`);
    }
    // Verify removal via GET -> 404
    const check = await this.getAsset(cleanId);
    if (check !== null) {
      return { deleted: false, confirmed404: false };
    }
    return { deleted: true, confirmed404: true };
  }

  private normalizeAsset(raw: Record<string, unknown>): MuxAssetRemote {
    const rawPlaybackIds = Array.isArray(raw.playback_ids) ? raw.playback_ids : [];
    const playbackIds = rawPlaybackIds
      .map((entry) => {
        const obj = entry as { id?: unknown; policy?: unknown };
        const id = String(obj?.id || '').trim();
        const policy: 'public' | 'signed' = obj?.policy === 'signed' ? 'signed' : 'public';
        return id ? { id, policy } : null;
      })
      .filter((v): v is { id: string; policy: 'public' | 'signed' } => Boolean(v));
    return {
      id: String(raw.id || ''),
      status: String(raw.status || 'unknown'),
      passthrough: typeof raw.passthrough === 'string' ? raw.passthrough : undefined,
      duration: typeof raw.duration === 'number' ? raw.duration : undefined,
      playbackIds,
      createdAt: typeof raw.created_at === 'string' ? raw.created_at : undefined,
    };
  }
}

export async function runMuxCleanupSweep(params: {
  db: TellTvDb;
  muxAdapter: MuxHybridAdapter | null;
  nowMs?: number;
  graceMs?: number;
  scanOrphans?: boolean;
}): Promise<MuxCleanupSummary> {
  const { db, muxAdapter, scanOrphans = false } = params;
  const nowMs = params.nowMs ?? Date.now();
  if (!muxAdapter) {
    return {
      enabled: false,
      checked: 0,
      deletedConfirmed: 0,
      skippedStillAiring: 0,
      failedRetries: 0,
      orphansDeleted: 0,
      errors: [],
    };
  }

  const effectiveGraceMs = params.graceMs ?? muxAdapter.autoDeleteGraceSeconds * 1000;
  const records: MuxAssetRecord[] = db.listMuxAssetsPendingDeletion();
  const summary: MuxCleanupSummary = {
    enabled: true,
    checked: 0,
    deletedConfirmed: 0,
    skippedStillAiring: 0,
    failedRetries: 0,
    orphansDeleted: 0,
    errors: [],
  };

  for (const rec of records) {
    summary.checked += 1;
    // Never delete an asset while its slot is still airing or inside the post-air grace window.
    if (rec.endEpochMs > 0 && rec.endEpochMs + effectiveGraceMs > nowMs) {
      summary.skippedStillAiring += 1;
      continue;
    }
    if (rec.deleteAttempts >= 6 && rec.nextRetryAtMs && rec.nextRetryAtMs > nowMs) {
      continue;
    }
    if (rec.nextRetryAtMs && rec.nextRetryAtMs > nowMs) {
      continue;
    }
    try {
      const outcome = await muxAdapter.deleteAssetWithConfirmation(rec.muxAssetId);
      if (outcome.confirmed404) {
        const deletedAtIso = new Date(nowMs).toISOString();
        const createdMs = Date.parse(rec.createdAt) || nowMs;
        const dwellSeconds = Math.max(0, Math.round((nowMs - createdMs) / 1000));
        db.updateMuxAssetDeletionStatus({
          videoId: rec.videoId,
          status: 'deleted',
          deletedAt: deletedAtIso,
          confirmedDeleted: true,
          dwellSeconds,
          deleteAttempts: rec.deleteAttempts + 1,
          nextRetryAtMs: null,
          lastError: null,
        });
        summary.deletedConfirmed += 1;
        console.info(
          JSON.stringify({
            ts: deletedAtIso,
            event: 'telltv_mux_asset_deleted',
            videoId: rec.videoId,
            muxAssetId: rec.muxAssetId,
            airedEndAt: rec.endEpochMs ? new Date(rec.endEpochMs).toISOString() : null,
            deletedAt: deletedAtIso,
            dwellSeconds,
            confirmedDeleted: true,
          }),
        );
      } else {
        throw new Error('Asset deletion was not confirmed by 404 check.');
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err || 'mux_delete_error');
      const attempts = rec.deleteAttempts + 1;
      const backoffMs = Math.min(15 * 60_000, 10_000 * Math.pow(2, Math.min(attempts, 6)));
      db.updateMuxAssetDeletionStatus({
        videoId: rec.videoId,
        status: attempts >= 6 ? 'delete_failed_permanent' : 'delete_failed',
        confirmedDeleted: false,
        deleteAttempts: attempts,
        nextRetryAtMs: nowMs + backoffMs,
        lastError: message.slice(0, 300),
      });
      summary.failedRetries += 1;
      summary.errors.push({ videoId: rec.videoId, muxAssetId: rec.muxAssetId, error: message });
      console.error(
        JSON.stringify({
          ts: new Date(nowMs).toISOString(),
          event: 'telltv_mux_delete_error',
          videoId: rec.videoId,
          muxAssetId: rec.muxAssetId,
          attempts,
          nextRetryAtMs: nowMs + backoffMs,
          error: message,
        }),
      );
    }
  }

  if (scanOrphans) {
    try {
      const remoteAssets = await muxAdapter.listAssets(100);
      const knownAssetIds = new Set(db.listAllMuxAssets().map((a) => a.muxAssetId));
      for (const remote of remoteAssets) {
        if (!remote.id || knownAssetIds.has(remote.id)) continue;
        // Only treat Tell TV assets with a passthrough videoId as managed orphans
        if (!remote.passthrough || !/^vid_|^adm_/.test(remote.passthrough)) continue;
        const localVideo = db.getVideoById(remote.passthrough);
        if (localVideo && (localVideo.endEpochMs || 0) + effectiveGraceMs > nowMs) {
          continue;
        }
        try {
          const outcome = await muxAdapter.deleteAssetWithConfirmation(remote.id);
          if (outcome.confirmed404) {
            summary.orphansDeleted += 1;
            console.info(
              JSON.stringify({
                ts: new Date(nowMs).toISOString(),
                event: 'telltv_mux_orphan_deleted',
                muxAssetId: remote.id,
                passthrough: remote.passthrough,
                confirmedDeleted: true,
              }),
            );
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push({ videoId: remote.passthrough, muxAssetId: remote.id, error: msg });
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      summary.errors.push({ muxAssetId: 'orphan_scan', error: msg });
    }
  }

  return summary;
}
