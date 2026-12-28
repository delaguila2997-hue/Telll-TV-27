import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import {
  DetailedError as TusDetailedError,
  Upload as TusUpload,
  type HttpRequest as TusHttpRequest,
  type HttpResponse as TusHttpResponse,
  type HttpStack as TusHttpStack,
  type PreviousUpload as TusPreviousUpload,
  type UrlStorage as TusUrlStorage,
} from 'tus-js-client';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { cert, getApp, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { getFirestore } from 'firebase-admin/firestore';
import { getStorage } from 'firebase-admin/storage';
import { buildSlotDefinition } from './src/shared/schedule.ts';
import { cleanTemporalHlsBundles } from './server-hls.ts';
import type {
  ReservationRecord,
  ServerVideoRecord,
  StorageCleanupMetrics,
  SystemDeletionQueueRecord,
  TellTvDb,
  VideoDeletionQueueRecord,
  VideoDeletionReason,
} from './server-db.ts';

export function isIamOrPermissionError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  const combined = `${code} ${msg}`.toLowerCase();
  return (
    combined.includes('permission_denied') ||
    combined.includes('permission denied') ||
    combined.includes('insufficient permissions') ||
    combined.includes('auth/internal-error') ||
    combined.includes('could not load the default credentials') ||
    combined.includes('could not refresh access token') ||
    combined.includes('unauthorized_client') ||
    combined.includes('caller does not have permission') ||
    combined.includes('the specified bucket does not exist') ||
    combined.includes('iam') ||
    combined.includes('403')
  );
}

export interface StorageObjectMetadata {
  sizeBytes: number;
  contentType: string;
  ownerId?: string;
  updatedAtMs?: number;
}

export interface ListedStorageObject {
  path: string;
  updatedAtMs: number;
  sizeBytes: number;
}

export interface StorageObjectAdapter {
  deleteObject(storagePath: string): Promise<void>;
  objectExists(storagePath: string): Promise<boolean>;
  getObjectMetadata?(storagePath: string): Promise<StorageObjectMetadata | null>;
  listObjects?(prefix: string): Promise<ListedStorageObject[]>;
}

export type FirebaseAdminCredentialMode =
  | 'service_account_env'
  | 'service_account_file'
  | 'adc_default'
  | 'missing'
  | 'invalid_credentials_env'
  | 'invalid_credentials_file'
  | 'project_id_mismatch';

export interface FirebaseAdminCredentialResolution {
  mode: FirebaseAdminCredentialMode;
  expectedProjectId: string;
  projectIdMatches: boolean | null;
  hasExplicitCredential: boolean;
  blocked: boolean;
  error: string | null;
  errorCode?: string | null;
  serviceAccount: ServiceAccount | null;
}

export interface FirebaseAdminInitState {
  app: App | null;
  mode: FirebaseAdminCredentialMode;
  expectedProjectId: string;
  projectIdMatches: boolean | null;
  hasExplicitCredential: boolean;
  blocked: boolean;
  error: string | null;
  errorCode?: string | null;
  initialized: boolean;
}

function extractSafeFsErrorCode(err: unknown): string {
  const raw =
    err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const cleaned = raw.trim().toUpperCase();
  if (/^[A-Z0-9_]{2,24}$/.test(cleaned)) {
    return cleaned;
  }
  return 'UNKNOWN';
}

function validateParsedServiceAccount(
  rawJson: string,
  expectedProjectId: string,
  source: 'env' | 'file',
): FirebaseAdminCredentialResolution {
  const sourceLabel =
    source === 'env' ? 'FIREBASE_SERVICE_ACCOUNT_JSON' : 'GOOGLE_APPLICATION_CREDENTIALS';
  const invalidMode: FirebaseAdminCredentialMode =
    source === 'env' ? 'invalid_credentials_env' : 'invalid_credentials_file';

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return {
      mode: invalidMode,
      expectedProjectId,
      projectIdMatches: null,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} no contiene JSON válido.`,
      serviceAccount: null,
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      mode: invalidMode,
      expectedProjectId,
      projectIdMatches: null,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} debe ser un objeto JSON de cuenta de servicio.`,
      serviceAccount: null,
    };
  }

  const obj = parsed as Record<string, unknown>;
  if (typeof obj.type === 'string' && obj.type !== 'service_account') {
    return {
      mode: invalidMode,
      expectedProjectId,
      projectIdMatches: null,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} debe ser de tipo service_account.`,
      serviceAccount: null,
    };
  }

  const rawProjectId = typeof obj.project_id === 'string' ? obj.project_id.trim() : '';
  if (!rawProjectId) {
    return {
      mode: invalidMode,
      expectedProjectId,
      projectIdMatches: false,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} no incluye el campo project_id.`,
      serviceAccount: null,
    };
  }

  if (rawProjectId !== expectedProjectId) {
    return {
      mode: 'project_id_mismatch',
      expectedProjectId,
      projectIdMatches: false,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} no coincide con el project_id esperado (${expectedProjectId}).`,
      serviceAccount: null,
    };
  }

  const clientEmail = typeof obj.client_email === 'string' ? obj.client_email.trim() : '';
  const rawPrivateKey = typeof obj.private_key === 'string' ? obj.private_key : '';
  const normalizedPrivateKey =
    rawPrivateKey.includes('\\n') && !rawPrivateKey.includes('\n')
      ? rawPrivateKey.replace(/\\n/g, '\n')
      : rawPrivateKey;

  if (
    !clientEmail ||
    !clientEmail.includes('@') ||
    normalizedPrivateKey.length < 100 ||
    !normalizedPrivateKey.trim().startsWith('-----BEGIN') ||
    !normalizedPrivateKey.includes('-----END')
  ) {
    return {
      mode: invalidMode,
      expectedProjectId,
      projectIdMatches: true,
      hasExplicitCredential: false,
      blocked: true,
      error: `${sourceLabel} no contiene client_email o private_key PEM válidos.`,
      serviceAccount: null,
    };
  }

  return {
    mode: source === 'env' ? 'service_account_env' : 'service_account_file',
    expectedProjectId,
    projectIdMatches: true,
    hasExplicitCredential: true,
    blocked: false,
    error: null,
    serviceAccount: {
      ...(obj as Record<string, unknown>),
      project_id: rawProjectId,
      client_email: clientEmail,
      private_key: normalizedPrivateKey,
    } as ServiceAccount,
  };
}

export function resolveFirebaseAdminCredentialConfig(
  expectedProjectId: string,
  env: Record<string, string | undefined> = process.env,
): FirebaseAdminCredentialResolution {
  const cleanExpectedProjectId = expectedProjectId.trim();
  const saEnvRaw = String(env.FIREBASE_SERVICE_ACCOUNT_JSON ?? '').trim();
  if (saEnvRaw) {
    return validateParsedServiceAccount(saEnvRaw, cleanExpectedProjectId, 'env');
  }

  const gacPath = String(env.GOOGLE_APPLICATION_CREDENTIALS ?? '').trim();
  if (gacPath) {
    let isReadableFile = false;
    try {
      const stat = fs.statSync(gacPath);
      isReadableFile = stat.isFile();
    } catch (statErr) {
      const errorCode = extractSafeFsErrorCode(statErr);
      const hint =
        errorCode === 'ENOENT'
          ? 'no existe'
          : errorCode === 'EACCES' || errorCode === 'EPERM'
          ? 'sin permisos de lectura para el usuario del proceso'
          : 'no es accesible';
      return {
        mode: 'invalid_credentials_file',
        expectedProjectId: cleanExpectedProjectId,
        projectIdMatches: null,
        hasExplicitCredential: false,
        blocked: true,
        error: `El archivo indicado en GOOGLE_APPLICATION_CREDENTIALS ${hint} (${errorCode}).`,
        errorCode,
        serviceAccount: null,
      };
    }
    if (!isReadableFile) {
      return {
        mode: 'invalid_credentials_file',
        expectedProjectId: cleanExpectedProjectId,
        projectIdMatches: null,
        hasExplicitCredential: false,
        blocked: true,
        error: 'La ruta indicada en GOOGLE_APPLICATION_CREDENTIALS no es un archivo regular (NOT_REGULAR_FILE).',
        errorCode: 'NOT_REGULAR_FILE',
        serviceAccount: null,
      };
    }
    let fileContent = '';
    try {
      fileContent = fs.readFileSync(gacPath, 'utf8').trim();
    } catch (readErr) {
      const errorCode = extractSafeFsErrorCode(readErr);
      return {
        mode: 'invalid_credentials_file',
        expectedProjectId: cleanExpectedProjectId,
        projectIdMatches: null,
        hasExplicitCredential: false,
        blocked: true,
        error: `No se pudo leer el archivo indicado en GOOGLE_APPLICATION_CREDENTIALS (${errorCode}).`,
        errorCode,
        serviceAccount: null,
      };
    }
    if (!fileContent) {
      return {
        mode: 'invalid_credentials_file',
        expectedProjectId: cleanExpectedProjectId,
        projectIdMatches: null,
        hasExplicitCredential: false,
        blocked: true,
        error: 'El archivo indicado en GOOGLE_APPLICATION_CREDENTIALS está vacío (EMPTY_FILE).',
        errorCode: 'EMPTY_FILE',
        serviceAccount: null,
      };
    }
    return validateParsedServiceAccount(fileContent, cleanExpectedProjectId, 'file');
  }

  return {
    mode: env.K_SERVICE ? 'adc_default' : 'missing',
    expectedProjectId: cleanExpectedProjectId,
    projectIdMatches: null,
    hasExplicitCredential: false,
    blocked: false,
    error: null,
    serviceAccount: null,
  };
}

let cachedFirebaseAdminState: FirebaseAdminInitState | null = null;
let cachedFirebaseAdminErrorLogged = false;

function buildBlockedCredentialError(state: FirebaseAdminInitState): Error {
  return Object.assign(
    new Error(
      state.error ||
        'Firebase Admin no se inicializó por un problema de credenciales.',
    ),
    { code: 'FIREBASE_ADMIN_CREDENTIAL_ERROR' },
  );
}

export function initOrGetFirebaseAdminApp(params: {
  projectId: string;
  storageBucket: string;
  env?: Record<string, string | undefined>;
}): FirebaseAdminInitState {
  if (cachedFirebaseAdminState) {
    if (cachedFirebaseAdminState.initialized && cachedFirebaseAdminState.app && getApps().length > 0) {
      return cachedFirebaseAdminState;
    }
    if (cachedFirebaseAdminState.blocked && !params.env) {
      return cachedFirebaseAdminState;
    }
  }

  const resolution = resolveFirebaseAdminCredentialConfig(params.projectId, params.env);
  if (resolution.blocked) {
    const blockedState: FirebaseAdminInitState = {
      app: null,
      mode: resolution.mode,
      expectedProjectId: resolution.expectedProjectId,
      projectIdMatches: resolution.projectIdMatches,
      hasExplicitCredential: false,
      blocked: true,
      error: resolution.error,
      errorCode: resolution.errorCode ?? null,
      initialized: false,
    };
    cachedFirebaseAdminState = blockedState;
    if (!cachedFirebaseAdminErrorLogged) {
      cachedFirebaseAdminErrorLogged = true;
      console.error(
        `[TELLTV-FIREBASE-ADMIN] mode=${resolution.mode} errorCode=${resolution.errorCode || 'NONE'} ${resolution.error}`,
      );
    }
    return blockedState;
  }

  let app: App;
  try {
    app = getApps().length
      ? getApp()
      : initializeApp({
          projectId: resolution.expectedProjectId,
          storageBucket: params.storageBucket,
          ...(resolution.serviceAccount ? { credential: cert(resolution.serviceAccount) } : {}),
        });
  } catch {
    const initErrMsg =
      resolution.mode === 'service_account_file'
        ? 'No se pudo inicializar Firebase Admin con el archivo de GOOGLE_APPLICATION_CREDENTIALS.'
        : resolution.mode === 'service_account_env'
          ? 'No se pudo inicializar Firebase Admin con FIREBASE_SERVICE_ACCOUNT_JSON.'
          : 'No se pudo inicializar Firebase Admin.';
    const failedState: FirebaseAdminInitState = {
      app: null,
      mode:
        resolution.mode === 'service_account_file'
          ? 'invalid_credentials_file'
          : resolution.mode === 'service_account_env'
            ? 'invalid_credentials_env'
            : resolution.mode,
      expectedProjectId: resolution.expectedProjectId,
      projectIdMatches: resolution.projectIdMatches,
      hasExplicitCredential: false,
      blocked: true,
      error: initErrMsg,
      initialized: false,
    };
    cachedFirebaseAdminState = failedState;
    if (!cachedFirebaseAdminErrorLogged) {
      cachedFirebaseAdminErrorLogged = true;
      console.error(`[TELLTV-FIREBASE-ADMIN] ${initErrMsg}`);
    }
    return failedState;
  }

  const readyState: FirebaseAdminInitState = {
    app,
    mode: resolution.mode,
    expectedProjectId: resolution.expectedProjectId,
    projectIdMatches: resolution.projectIdMatches,
    hasExplicitCredential: resolution.hasExplicitCredential,
    blocked: false,
    error: null,
    initialized: true,
  };
  cachedFirebaseAdminState = readyState;
  return readyState;
}

export class FirebaseAdminStorageAdapter implements StorageObjectAdapter {
  private readonly projectId: string;
  private readonly storageBucket: string;

  constructor(projectId: string, storageBucket: string) {
    this.projectId = projectId;
    this.storageBucket = storageBucket;
  }

  private getBucket() {
    const state = initOrGetFirebaseAdminApp({
      projectId: this.projectId,
      storageBucket: this.storageBucket,
    });
    if (state.blocked || !state.app) {
      throw buildBlockedCredentialError(state);
    }
    return getStorage(state.app).bucket(this.storageBucket);
  }

  public async deleteObject(storagePath: string): Promise<void> {
    const cleanPath = storagePath.replace(/^\/+/, '');
    if (!cleanPath) return;
    await this.getBucket().file(cleanPath).delete({ ignoreNotFound: true });
  }

  public async objectExists(storagePath: string): Promise<boolean> {
    const cleanPath = storagePath.replace(/^\/+/, '');
    if (!cleanPath) return false;
    const [exists] = await this.getBucket().file(cleanPath).exists();
    return Boolean(exists);
  }

  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    const cleanPath = storagePath.replace(/^\/+/, '');
    if (!cleanPath) return null;
    const file = this.getBucket().file(cleanPath);
    const [exists] = await file.exists();
    if (!exists) return null;
    const [meta] = await file.getMetadata();
    const customMeta =
      meta.metadata && typeof meta.metadata === 'object'
        ? (meta.metadata as Record<string, unknown>)
        : {};
    return {
      sizeBytes: Number(meta.size || 0),
      contentType: String(meta.contentType || 'application/octet-stream'),
      ownerId: typeof customMeta.ownerId === 'string' ? customMeta.ownerId : undefined,
      updatedAtMs: meta.updated ? new Date(String(meta.updated)).getTime() : undefined,
    };
  }

  public async listObjects(prefix: string): Promise<ListedStorageObject[]> {
    const [files] = await this.getBucket().getFiles({ prefix, maxResults: 500 });
    return files.map((f) => ({
      path: f.name,
      sizeBytes: Number(f.metadata?.size || 0),
      updatedAtMs: f.metadata?.updated ? new Date(String(f.metadata.updated)).getTime() : 0,
    }));
  }
}

export const DEFAULT_SUPABASE_BUCKET = 'tell-tv-videos';
export const DEFAULT_SUPABASE_AVATAR_BUCKET = 'tell-tv-profiles';
export const SUPABASE_TUS_THRESHOLD_BYTES = 6 * 1024 * 1024; // 6 MiB
export const SUPABASE_TUS_CHUNK_SIZE_BYTES = 6 * 1024 * 1024; // 6 MiB required by Supabase Storage TUS
export const SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES = 50 * 1024 * 1024; // 50 MiB Supabase Free tier ceiling

export function deriveSupabaseTusEndpoint(supabaseUrl: string): string {
  const clean = sanitizeSupabaseUrl(supabaseUrl);
  if (!clean) return '';
  try {
    const parsed = new URL(clean);
    const host = parsed.hostname.toLowerCase();
    if (host.endsWith('.supabase.co') && !host.endsWith('.storage.supabase.co')) {
      const ref = host.slice(0, -'.supabase.co'.length);
      if (ref && !ref.includes('.')) {
        return `${parsed.protocol}//${ref}.storage.supabase.co/storage/v1/upload/resumable`;
      }
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}/storage/v1/upload/resumable`;
  } catch {
    return `${clean}/storage/v1/upload/resumable`;
  }
}

export type SupabaseUploadStage =
  | 'init'
  | 'tus_create'
  | 'tus_chunk'
  | 'tus_resume'
  | 'standard_upload'
  | 'confirm_metadata';

export type SupabaseUploadRecoveryState =
  | 'resumable_preserved'
  | 'session_expired_restarted'
  | 'retryable'
  | 'terminal';

export class SupabaseStorageUploadError extends Error {
  public readonly httpStatus?: number;
  public readonly code: string;
  public readonly supabaseMessage: string;
  public readonly stage: SupabaseUploadStage;
  public readonly attempts: number;
  public readonly recoveryState: SupabaseUploadRecoveryState;
  public readonly tusUploadUrl?: string;

  constructor(params: {
    message: string;
    httpStatus?: number;
    code?: string;
    supabaseMessage: string;
    stage: SupabaseUploadStage;
    attempts: number;
    recoveryState: SupabaseUploadRecoveryState;
    tusUploadUrl?: string;
  }) {
    super(params.message);
    this.name = 'SupabaseStorageUploadError';
    this.httpStatus = params.httpStatus;
    this.code = params.code || 'SUPABASE_UPLOAD_FAILED';
    this.supabaseMessage = params.supabaseMessage;
    this.stage = params.stage;
    this.attempts = params.attempts;
    this.recoveryState = params.recoveryState;
    this.tusUploadUrl = params.tusUploadUrl;
  }
}

export interface VideoBucketLimitInspection {
  bucket: string;
  accessible: boolean;
  isPrivate: boolean | null;
  bucketFileSizeLimitBytes: number | null;
  allowedMimeTypes: string[] | null;
  tusEndpoint: string;
  tusThresholdBytes: number;
  tusChunkSizeBytes: number;
  freeTierGlobalLimitBytes: number;
  error?: string;
}

class FetchTusHttpStack implements TusHttpStack {
  private readonly fetchImpl: typeof fetch;
  private readonly ensureAuthorized?: () => Promise<void> | void;

  constructor(fetchImpl: typeof fetch, ensureAuthorized?: () => Promise<void> | void) {
    this.fetchImpl = fetchImpl;
    this.ensureAuthorized = ensureAuthorized;
  }

  public getName(): string {
    return 'TellTvFetchTusHttpStack';
  }

  public createRequest(method: string, url: string): TusHttpRequest {
    const headers: Record<string, string> = {};
    const controller = new AbortController();
    let progressHandler: ((bytesSent: number) => void) | null = null;

    return {
      getMethod: () => method,
      getURL: () => url,
      setHeader: (header: string, value: string) => {
        headers[header] = value;
      },
      getHeader: (header: string) => {
        const lower = header.toLowerCase();
        for (const [k, v] of Object.entries(headers)) {
          if (k.toLowerCase() === lower) return v;
        }
        return undefined;
      },
      setProgressHandler: (handler: (bytesSent: number) => void) => {
        progressHandler = handler;
      },
      send: async (body: unknown): Promise<TusHttpResponse> => {
        if (this.ensureAuthorized) {
          try {
            await this.ensureAuthorized();
          } catch (authErr) {
            const msg = authErr instanceof Error ? authErr.message : 'Tu turno aún está en la cola de espera para subir video.';
            const status =
              typeof authErr === 'object' && authErr !== null && 'httpStatus' in authErr
                ? Number((authErr as { httpStatus?: unknown }).httpStatus) || 423
                : 423;
            const code =
              typeof authErr === 'object' && authErr !== null && 'code' in authErr
                ? String((authErr as { code?: unknown }).code || 'UPLOAD_QUEUE_WAITING')
                : 'UPLOAD_QUEUE_WAITING';
            const bodyJson = JSON.stringify({ error: msg, code });
            return {
              getStatus: () => status,
              getHeader: () => 'application/json',
              getBody: () => bodyJson,
              getUnderlyingObject: () => null,
            };
          }
        }

        let requestBody: BodyInit | undefined;
        let payloadLength = 0;

        if (body !== null && body !== undefined) {
          if (Buffer.isBuffer(body)) {
            requestBody = new Uint8Array(body);
            payloadLength = body.byteLength;
          } else if (body instanceof Uint8Array) {
            requestBody = new Uint8Array(body);
            payloadLength = body.byteLength;
          } else if (typeof body === 'string') {
            requestBody = body;
            payloadLength = Buffer.byteLength(body);
          } else {
            requestBody = body as BodyInit;
          }
        }

        const resp = await this.fetchImpl(url, {
          method,
          headers,
          body: method === 'GET' || method === 'HEAD' || method === 'DELETE' ? undefined : requestBody,
          signal: controller.signal,
        });

        if (progressHandler && payloadLength > 0 && resp.ok) {
          try {
            progressHandler(payloadLength);
          } catch {
            // Ignore progress handler failures
          }
        }

        const respText = await resp.text().catch(() => '');
        return {
          getStatus: () => resp.status,
          getHeader: (header: string) => resp.headers.get(header) ?? undefined,
          getBody: () => respText,
          getUnderlyingObject: () => resp,
        };
      },
      abort: async () => {
        controller.abort(new DOMException('TUS request aborted', 'AbortError'));
      },
      getUnderlyingObject: () => controller,
    };
  }
}

class MemoryTusUrlStorage implements TusUrlStorage {
  private readonly entries = new Map<string, TusPreviousUpload>();
  private readonly initialUploadUrl?: string;
  private readonly initialSize: number;
  private readonly initialMetadata: Record<string, string>;

  constructor(initialUploadUrl: string | undefined, size: number, metadata: Record<string, string>) {
    this.initialUploadUrl = initialUploadUrl;
    this.initialSize = size;
    this.initialMetadata = metadata;
  }

  public async findAllUploads(): Promise<TusPreviousUpload[]> {
    return Array.from(this.entries.values());
  }

  public async findUploadsByFingerprint(fingerprint: string): Promise<TusPreviousUpload[]> {
    const found: TusPreviousUpload[] = [];
    const existing = this.entries.get(fingerprint);
    if (existing) found.push(existing);
    if (!existing && this.initialUploadUrl) {
      found.push({
        size: this.initialSize,
        metadata: this.initialMetadata,
        creationTime: new Date().toISOString(),
        urlStorageKey: fingerprint,
        uploadUrl: this.initialUploadUrl,
        parallelUploadUrls: null,
      });
    }
    return found;
  }

  public async removeUpload(urlStorageKey: string): Promise<void> {
    this.entries.delete(urlStorageKey);
  }

  public async addUpload(fingerprint: string, upload: TusPreviousUpload): Promise<string> {
    this.entries.set(fingerprint, { ...upload, urlStorageKey: fingerprint });
    return fingerprint;
  }
}

function createDiskTusFileReader(localFilePath: string, totalSize: number) {
  let activeFh: fs.promises.FileHandle | null = null;
  const closeNow = async () => {
    const fhToClose = activeFh;
    activeFh = null;
    if (fhToClose) {
      await fhToClose.close().catch(() => {});
    }
  };
  return {
    closeNow,
    openFile: async () => {
      await closeNow();
      const fh = await fs.promises.open(localFilePath, 'r');
      activeFh = fh;
      return {
        size: totalSize,
        slice: async (start: number, end: number) => {
          const safeStart = Math.max(0, start);
          const safeEnd = Math.min(totalSize, Math.max(safeStart, end));
          const len = safeEnd - safeStart;
          if (len <= 0) {
            const empty = Object.assign(Buffer.alloc(0), { size: 0 });
            return { value: empty, done: true };
          }
          const buf = Buffer.allocUnsafe(len);
          let totalRead = 0;
          while (totalRead < len) {
            const { bytesRead } = await fh.read(buf, totalRead, len - totalRead, safeStart + totalRead);
            if (bytesRead <= 0) break;
            totalRead += bytesRead;
          }
          const sliceBuf = totalRead === len ? buf : buf.subarray(0, totalRead);
          const sizedBuf = Object.assign(sliceBuf, { size: sliceBuf.byteLength });
          return {
            value: sizedBuf,
            done: safeEnd >= totalSize,
          };
        },
        close: () => {
          void closeNow();
        },
      };
    },
  };
}

const SUPABASE_ENV_PLACEHOLDERS = new Set([
  'MY_SUPABASE_URL',
  'MY_SUPABASE_PUBLISHABLE_KEY',
  'MY_SUPABASE_SECRET_KEY',
  'MY_SUPABASE_SERVICE_ROLE_KEY',
]);

function readEnvValue(name: string): string {
  let raw = String(process.env[name] || '')
    .replace(/[\r\n]+/g, '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim();
  if (!raw || SUPABASE_ENV_PLACEHOLDERS.has(raw)) return '';

  // Strip accidental KEY=VALUE or KEY: VALUE formatting pasted into Secrets
  const keyEqRe = new RegExp(`^${name}\\s*[:=]\\s*`, 'i');
  raw = raw.replace(keyEqRe, '').trim().replace(/^["']|["']$/g, '').trim();

  // Also strip accidental unseparated KEY prefix (e.g. SUPABASE_STORAGE_BUCKETtell-tv-videos or SUPABASE_URLhttps://...)
  if (raw.toUpperCase().startsWith(name.toUpperCase())) {
    const rest = raw.slice(name.length).trim();
    if (rest) raw = rest;
  }

  if (!raw || SUPABASE_ENV_PLACEHOLDERS.has(raw)) return '';
  return raw;
}

export function sanitizeSupabaseUrl(rawUrl: string): string {
  let trimmed = String(rawUrl || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/^SUPABASE_URL\s*[:=]?\s*/i, '')
    .trim();
  if (!trimmed) return '';
  const protoIdx = trimmed.search(/https?:\/\//i);
  if (protoIdx > 0) {
    trimmed = trimmed.slice(protoIdx);
  }
  try {
    const parsed = new URL(trimmed);
    const cleanedPath = parsed.pathname
      .replace(/\/+(rest|storage|auth|functions|realtime|graphql)\/v1(?:\/.*)?$/i, '')
      .replace(/\/+$/, '');
    return `${parsed.origin}${cleanedPath}`;
  } catch {
    return trimmed
      .split(/[?#]/)[0]
      .replace(/\/+(rest|storage|auth|functions|realtime|graphql)\/v1(?:\/.*)?$/i, '')
      .replace(/\/+$/, '');
  }
}

export function sanitizeSupabaseBucket(rawBucket: string): string {
  let clean = String(rawBucket || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/^SUPABASE_STORAGE_BUCKET\s*[:=]?\s*/i, '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!clean) return DEFAULT_SUPABASE_BUCKET;

  if (clean.includes('=')) {
    const eqParts = clean.split('=');
    const rhs = eqParts[eqParts.length - 1]?.trim();
    if (rhs) clean = rhs.replace(/^["']|["']$/g, '').replace(/^\/+|\/+$/g, '');
  }

  if (/^https?:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      clean = parsed.pathname.replace(/^\/+|\/+$/g, '');
    } catch {
      clean = '';
    }
  }
  clean = clean.replace(/^storage\/v1\/object\/(?:public\/|authenticated\/|sign\/)?/i, '');
  const firstSegment = clean.split('/').filter(Boolean)[0] || '';
  const safe = firstSegment.replace(/[^a-zA-Z0-9._-]/g, '');
  return safe || DEFAULT_SUPABASE_BUCKET;
}

export function sanitizeSupabaseAvatarBucketInput(
  rawBucket: string,
  videoBucketName = DEFAULT_SUPABASE_BUCKET,
): string {
  let clean = String(rawBucket || '')
    .trim()
    .replace(/^["']|["']$/g, '')
    .trim()
    .replace(/^SUPABASE_AVATAR_BUCKET\s*[:=]?\s*/i, '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!clean) return DEFAULT_SUPABASE_AVATAR_BUCKET;

  if (clean.includes('=')) {
    const eqParts = clean.split('=');
    const rhs = eqParts[eqParts.length - 1]?.trim();
    if (rhs) clean = rhs.replace(/^["']|["']$/g, '').replace(/^\/+|\/+$/g, '');
  }

  if (/^https?:\/\//i.test(clean)) {
    try {
      const parsed = new URL(clean);
      clean = parsed.pathname.replace(/^\/+|\/+$/g, '');
    } catch {
      clean = '';
    }
  }
  clean = clean.replace(/^storage\/v1\/object\/(?:public\/|authenticated\/|sign\/)?/i, '');
  const firstSegment = clean.split('/').filter(Boolean)[0]?.trim() || '';
  const safe = firstSegment.replace(/[^a-zA-Z0-9._\- ]/g, '').trim();
  const candidate = safe || DEFAULT_SUPABASE_AVATAR_BUCKET;
  if (candidate.toLowerCase() === videoBucketName.trim().toLowerCase()) {
    return DEFAULT_SUPABASE_AVATAR_BUCKET;
  }
  return candidate;
}

export function sanitizeStoragePathSegment(segment: string, fallback = 'item'): string {
  const cleaned = String(segment || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/_+/g, '_')
    .slice(0, 120);
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    return fallback;
  }
  return cleaned;
}

export function normalizeSupabaseObjectPath(storagePath: string, bucketName: string): string {
  if (typeof storagePath !== 'string') {
    throw new Error('La ruta del archivo en Supabase Storage es inválida o nula.');
  }

  let normalized = storagePath.trim();
  const queryOrHashIdx = normalized.search(/[?#]/);
  if (queryOrHashIdx >= 0) {
    normalized = normalized.slice(0, queryOrHashIdx);
  }

  // Safely unwrap up to 2 layers of percent-encoding (e.g. users%2Fuid%2Fvideo.mp4)
  for (let pass = 0; pass < 2; pass += 1) {
    if (!/%[0-9a-fA-F]{2}/.test(normalized)) break;
    try {
      const decoded = decodeURIComponent(normalized);
      if (decoded === normalized) break;
      normalized = decoded;
    } catch {
      break;
    }
  }

  normalized = normalized
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '')
    .replace(/\/+/g, '/')
    .replace(/^storage\/v1\/object\/(?:public\/|authenticated\/|sign\/|info\/|upload\/sign\/)?/i, '');

  const safeBucket = String(bucketName || '').trim().replace(/^\/+|\/+$/g, '');
  if (safeBucket && normalized.toLowerCase().startsWith(`${safeBucket.toLowerCase()}/`)) {
    normalized = normalized.slice(safeBucket.length + 1).replace(/^\/+/, '');
  }

  const rawSegments = normalized.split('/').filter((seg) => seg.length > 0);
  if (rawSegments.length === 0) {
    throw new Error('La ruta del archivo en Supabase Storage no puede estar vacía.');
  }

  const cleanSegments: string[] = [];
  for (const seg of rawSegments) {
    const trimmedSeg = seg.trim();
    if (trimmedSeg === '.' || trimmedSeg === '..') {
      throw new Error('La ruta del archivo contiene segmentos de navegación inválidos.');
    }
    const safeSeg = trimmedSeg
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/_+/g, '_')
      .slice(0, 160);
    if (!safeSeg || safeSeg === '.' || safeSeg === '..') {
      throw new Error('Uno de los segmentos de ruta del archivo en Storage está vacío.');
    }
    cleanSegments.push(safeSeg);
  }

  return cleanSegments.join('/');
}

function normalizeUploadMimeType(contentType: string, objectPath: string): string {
  const clean = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (clean && clean !== 'application/octet-stream' && clean !== 'binary/octet-stream') {
    return clean;
  }
  const lower = objectPath.toLowerCase();
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov') || lower.endsWith('.qt')) return 'video/quicktime';
  if (lower.endsWith('.m4v')) return 'video/x-m4v';
  if (lower.endsWith('.3gp') || lower.endsWith('.3gpp')) return 'video/3gpp';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.avi')) return 'video/x-msvideo';
  if (lower.endsWith('.ogv')) return 'video/ogg';
  return 'video/mp4';
}

export function isPublicSupabaseKey(key: string): boolean {
  const trimmed = key.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('sb_publishable_')) return true;
  if (trimmed.split('.').length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(trimmed.split('.')[1], 'base64url').toString('utf8')) as {
        role?: unknown;
      };
      if (payload?.role === 'anon') return true;
    } catch {
      // Ignore non-JSON JWT payloads
    }
  }
  return false;
}

export interface SupabaseEnvConfigStatus {
  configured: boolean;
  urlConfigured: boolean;
  publishableKeyConfigured: boolean;
  secretKeyConfigured: boolean;
  secretKeyInvalidPublic: boolean;
  serviceRoleFallbackConfigured: boolean;
  missingSecrets: string[];
  bucket: string;
  avatarBucketConfigured: string;
}

export function getSupabaseEnvConfigStatus(): SupabaseEnvConfigStatus {
  const url = sanitizeSupabaseUrl(readEnvValue('SUPABASE_URL'));
  const publishableKey = readEnvValue('SUPABASE_PUBLISHABLE_KEY');
  const secretKey = readEnvValue('SUPABASE_SECRET_KEY');
  const serviceRoleKey = readEnvValue('SUPABASE_SERVICE_ROLE_KEY');
  const bucket = sanitizeSupabaseBucket(readEnvValue('SUPABASE_STORAGE_BUCKET'));
  const avatarBucketConfigured = sanitizeSupabaseAvatarBucketInput(
    readEnvValue('SUPABASE_AVATAR_BUCKET'),
    bucket,
  );

  const secretIsPublic = Boolean(secretKey && isPublicSupabaseKey(secretKey));
  const serviceRoleIsPublic = Boolean(serviceRoleKey && isPublicSupabaseKey(serviceRoleKey));
  const hasUsableSecret = Boolean(
    (secretKey && !secretIsPublic) || (serviceRoleKey && !serviceRoleIsPublic),
  );

  const missingSecrets: string[] = [];
  if (!url) missingSecrets.push('SUPABASE_URL');
  if (!publishableKey) missingSecrets.push('SUPABASE_PUBLISHABLE_KEY');
  if (!secretKey && !serviceRoleKey) missingSecrets.push('SUPABASE_SECRET_KEY');

  return {
    configured: Boolean(url && hasUsableSecret),
    urlConfigured: Boolean(url),
    publishableKeyConfigured: Boolean(publishableKey),
    secretKeyConfigured: Boolean(secretKey && !secretIsPublic),
    secretKeyInvalidPublic: secretIsPublic && !(serviceRoleKey && !serviceRoleIsPublic),
    serviceRoleFallbackConfigured: Boolean(serviceRoleKey && !serviceRoleIsPublic),
    missingSecrets,
    bucket,
    avatarBucketConfigured,
  };
}

export interface SupabaseAvatarBucketInspection {
  configuredName: string;
  exists: boolean;
  bucketId: string | null;
  bucketName: string | null;
  isPrivate: boolean | null;
  availableBuckets: string[];
  error?: string;
}

export async function inspectSupabaseAvatarBucket(
  client: SupabaseClient<any>,
  configuredAvatarBucket: string,
  videoBucketName = DEFAULT_SUPABASE_BUCKET,
): Promise<SupabaseAvatarBucketInspection> {
  const targetName = sanitizeSupabaseAvatarBucketInput(configuredAvatarBucket, videoBucketName);
  const videoLower = videoBucketName.trim().toLowerCase();
  const normalizeSlug = (v: string) => v.trim().toLowerCase().replace(/[\s_-]+/g, '');
  const targetLower = targetName.trim().toLowerCase();
  const targetSlug = normalizeSlug(targetName);

  try {
    const { data: buckets, error } = await client.storage.listBuckets();
    if (error) {
      return {
        configuredName: targetName,
        exists: false,
        bucketId: null,
        bucketName: null,
        isPrivate: null,
        availableBuckets: [],
        error: String(error.message || 'No se pudo consultar listBuckets en Supabase.'),
      };
    }
    const list = Array.isArray(buckets) ? buckets : [];
    const availableBuckets = list
      .map((b) => String(b.name || b.id || '').trim())
      .filter(Boolean);

    const exact = list.find((b) => {
      const id = String(b.id || '').trim();
      const name = String(b.name || '').trim();
      if (id.toLowerCase() === videoLower || name.toLowerCase() === videoLower) return false;
      return id.toLowerCase() === targetLower || name.toLowerCase() === targetLower;
    });
    const normalizedMatch =
      exact ||
      list.find((b) => {
        const id = String(b.id || '').trim();
        const name = String(b.name || '').trim();
        if (id.toLowerCase() === videoLower || name.toLowerCase() === videoLower) return false;
        return normalizeSlug(id) === targetSlug || normalizeSlug(name) === targetSlug;
      });

    if (!normalizedMatch) {
      return {
        configuredName: targetName,
        exists: false,
        bucketId: null,
        bucketName: null,
        isPrivate: null,
        availableBuckets,
      };
    }

    return {
      configuredName: targetName,
      exists: true,
      bucketId: String(normalizedMatch.id || normalizedMatch.name),
      bucketName: String(normalizedMatch.name || normalizedMatch.id),
      isPrivate: normalizedMatch.public === false,
      availableBuckets,
    };
  } catch (err) {
    return {
      configuredName: targetName,
      exists: false,
      bucketId: null,
      bucketName: null,
      isPrivate: null,
      availableBuckets: [],
      error: err instanceof Error ? err.message.slice(0, 180) : 'Error consultando Supabase Storage.',
    };
  }
}

export interface SupabaseIntegrationProbeResult {
  bucket: string;
  bucketAccessible: boolean;
  bucketPrivate: boolean | null;
  tables: {
    tv_turns: { accessible: boolean; rowCount: number | null; error?: string };
    tv_reservations: { accessible: boolean; rowCount: number | null; error?: string };
  };
}

export function isSupabaseStoragePath(storagePath: string): boolean {
  const clean = storagePath.replace(/^\/+/, '');
  return clean.startsWith('users/') || clean.startsWith('admin/') || clean.startsWith('avatars/');
}

export interface SupabaseSignedUrlEvent {
  event: 'signed_url_cached' | 'signed_url_expired_renewed';
  bucket: string;
  path: string;
}

export interface SupabaseStorageAdapterOptions {
  preserveBucketName?: boolean;
  onSignedUrlEvent?: (evt: SupabaseSignedUrlEvent) => void;
}

export class SupabaseStorageAdapter implements StorageObjectAdapter {
  public readonly supabaseUrl: string;
  public readonly bucketName: string;
  public readonly client: SupabaseClient<any>;
  private readonly serviceRoleKey: string;
  private readonly publishableKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly onSignedUrlEvent?: (evt: SupabaseSignedUrlEvent) => void;
  private readonly signedUrlCache = new Map<string, { url: string; expiresAtMs: number }>();
  private readonly activeUploadLocks = new Set<string>();

  constructor(
    supabaseUrl: string,
    serviceRoleKey: string,
    bucketName = DEFAULT_SUPABASE_BUCKET,
    fetchImpl: typeof fetch = fetch,
    publishableKey = '',
    adapterOptions: SupabaseStorageAdapterOptions = {},
  ) {
    this.supabaseUrl = sanitizeSupabaseUrl(supabaseUrl);
    this.serviceRoleKey = serviceRoleKey.trim().replace(/^["']|["']$/g, '');
    this.publishableKey = publishableKey.trim().replace(/^["']|["']$/g, '');
    this.bucketName = adapterOptions.preserveBucketName
      ? bucketName.trim().replace(/^\/+|\/+$/g, '') || DEFAULT_SUPABASE_AVATAR_BUCKET
      : sanitizeSupabaseBucket(bucketName);
    this.fetchImpl = fetchImpl;
    this.onSignedUrlEvent = adapterOptions.onSignedUrlEvent;
    this.client = createClient(this.supabaseUrl, this.serviceRoleKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
      global: {
        fetch: this.fetchImpl,
      },
    });
  }

  public get hasPublishableKey(): boolean {
    return Boolean(this.publishableKey);
  }

  static fromEnv(): SupabaseStorageAdapter | null {
    const url = sanitizeSupabaseUrl(readEnvValue('SUPABASE_URL'));
    const rawSecret = readEnvValue('SUPABASE_SECRET_KEY');
    const rawServiceRole = readEnvValue('SUPABASE_SERVICE_ROLE_KEY');
    const validSecret = rawSecret && !isPublicSupabaseKey(rawSecret) ? rawSecret : '';
    const validServiceRole = rawServiceRole && !isPublicSupabaseKey(rawServiceRole) ? rawServiceRole : '';
    const effectiveKey = validSecret || validServiceRole;
    const publishableKey = readEnvValue('SUPABASE_PUBLISHABLE_KEY');
    const bucket = sanitizeSupabaseBucket(readEnvValue('SUPABASE_STORAGE_BUCKET'));
    if (!url) {
      return null;
    }
    if (!effectiveKey) {
      if ((rawSecret && isPublicSupabaseKey(rawSecret)) || (rawServiceRole && isPublicSupabaseKey(rawServiceRole))) {
        console.error(
          '[TELLTV-SUPABASE] SUPABASE_SECRET_KEY/SUPABASE_SERVICE_ROLE_KEY contiene una clave pública/publishable (anon). Se rechaza la inicialización del adaptador.',
        );
      }
      return null;
    }
    return new SupabaseStorageAdapter(url, effectiveKey, bucket, fetch, publishableKey);
  }

  static fromAvatarEnv(
    verifiedBucketId?: string,
    adapterOptions: SupabaseStorageAdapterOptions = {},
  ): SupabaseStorageAdapter | null {
    const url = sanitizeSupabaseUrl(readEnvValue('SUPABASE_URL'));
    const rawSecret = readEnvValue('SUPABASE_SECRET_KEY');
    const rawServiceRole = readEnvValue('SUPABASE_SERVICE_ROLE_KEY');
    const validSecret = rawSecret && !isPublicSupabaseKey(rawSecret) ? rawSecret : '';
    const validServiceRole = rawServiceRole && !isPublicSupabaseKey(rawServiceRole) ? rawServiceRole : '';
    const effectiveKey = validSecret || validServiceRole;
    const publishableKey = readEnvValue('SUPABASE_PUBLISHABLE_KEY');
    const videoBucket = sanitizeSupabaseBucket(readEnvValue('SUPABASE_STORAGE_BUCKET'));
    const rawAvatarBucket =
      verifiedBucketId ||
      readEnvValue('SUPABASE_AVATAR_BUCKET') ||
      DEFAULT_SUPABASE_AVATAR_BUCKET;
    const bucket = sanitizeSupabaseAvatarBucketInput(rawAvatarBucket, videoBucket);
    if (!url || !effectiveKey || bucket.toLowerCase() === videoBucket.toLowerCase()) {
      return null;
    }
    return new SupabaseStorageAdapter(url, effectiveKey, bucket, fetch, publishableKey, {
      ...adapterOptions,
      preserveBucketName: true,
    });
  }

  private async buildBucketDiagnosticSuffix(rawMessage: string, statusText: string): Promise<string> {
    if (isPublicSupabaseKey(this.serviceRoleKey)) {
      return ' SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon) en lugar de la clave Secret (sb_secret_... / service_role). Reemplázala en Settings > Secrets con la Secret key de Supabase.';
    }
    const lowerMsg = `${rawMessage} ${statusText}`.toLowerCase();
    const looksBucketOrPerm =
      lowerMsg.includes('bucket') ||
      lowerMsg.includes('not found') ||
      lowerMsg.includes('404') ||
      lowerMsg.includes('403') ||
      lowerMsg.includes('row-level security') ||
      lowerMsg.includes('unauthorized');
    if (!looksBucketOrPerm) return '';

    try {
      const { data: buckets, error: listErr } = await this.client.storage.listBuckets();
      if (listErr) {
        return ` (listBuckets: ${String(listErr.message || 'sin acceso').slice(0, 120)})`;
      }
      const available = Array.isArray(buckets) ? buckets.map((b) => b.name).filter(Boolean) : [];
      if (available.length > 0 && !available.includes(this.bucketName)) {
        return ` El bucket configurado "${this.bucketName}" no existe en Supabase Storage. Buckets existentes: ${available.join(', ')}.`;
      }
      if (available.length === 0 && (lowerMsg.includes('bucket') || lowerMsg.includes('404'))) {
        return ` Verifica que el bucket "${this.bucketName}" exista en el proyecto de SUPABASE_URL y que SUPABASE_SECRET_KEY corresponda al mismo proyecto con permisos de Storage.`;
      }
    } catch {
      // Ignore diagnostic probe errors
    }
    return '';
  }

  public async inspectVideoBucketLimits(): Promise<VideoBucketLimitInspection> {
    const tusEndpoint = deriveSupabaseTusEndpoint(this.supabaseUrl);
    try {
      const { data: bucketMeta, error } = await this.client.storage.getBucket(this.bucketName);
      if (!error && bucketMeta) {
        const rawLimit = (bucketMeta as { file_size_limit?: number | null }).file_size_limit;
        const rawMimes = (bucketMeta as { allowed_mime_types?: string[] | null }).allowed_mime_types;
        return {
          bucket: this.bucketName,
          accessible: true,
          isPrivate: bucketMeta.public === false,
          bucketFileSizeLimitBytes:
            typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null,
          allowedMimeTypes: Array.isArray(rawMimes) ? rawMimes : null,
          tusEndpoint,
          tusThresholdBytes: SUPABASE_TUS_THRESHOLD_BYTES,
          tusChunkSizeBytes: SUPABASE_TUS_CHUNK_SIZE_BYTES,
          freeTierGlobalLimitBytes: SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
        };
      }
      const { data: listData, error: listErr } = await this.client.storage.listBuckets();
      if (!listErr && Array.isArray(listData)) {
        const matched = listData.find(
          (b) =>
            String(b.id || '').toLowerCase() === this.bucketName.toLowerCase() ||
            String(b.name || '').toLowerCase() === this.bucketName.toLowerCase(),
        );
        if (matched) {
          const rawLimit = (matched as { file_size_limit?: number | null }).file_size_limit;
          const rawMimes = (matched as { allowed_mime_types?: string[] | null }).allowed_mime_types;
          return {
            bucket: this.bucketName,
            accessible: true,
            isPrivate: matched.public === false,
            bucketFileSizeLimitBytes:
              typeof rawLimit === 'number' && Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : null,
            allowedMimeTypes: Array.isArray(rawMimes) ? rawMimes : null,
            tusEndpoint,
            tusThresholdBytes: SUPABASE_TUS_THRESHOLD_BYTES,
            tusChunkSizeBytes: SUPABASE_TUS_CHUNK_SIZE_BYTES,
            freeTierGlobalLimitBytes: SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
          };
        }
      }
      return {
        bucket: this.bucketName,
        accessible: false,
        isPrivate: null,
        bucketFileSizeLimitBytes: null,
        allowedMimeTypes: null,
        tusEndpoint,
        tusThresholdBytes: SUPABASE_TUS_THRESHOLD_BYTES,
        tusChunkSizeBytes: SUPABASE_TUS_CHUNK_SIZE_BYTES,
        freeTierGlobalLimitBytes: SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
        error: String(error?.message || listErr?.message || 'No se pudo inspeccionar el bucket en Supabase.'),
      };
    } catch (err) {
      return {
        bucket: this.bucketName,
        accessible: false,
        isPrivate: null,
        bucketFileSizeLimitBytes: null,
        allowedMimeTypes: null,
        tusEndpoint,
        tusThresholdBytes: SUPABASE_TUS_THRESHOLD_BYTES,
        tusChunkSizeBytes: SUPABASE_TUS_CHUNK_SIZE_BYTES,
        freeTierGlobalLimitBytes: SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
        error: err instanceof Error ? err.message : 'Error consultando configuración del bucket.',
      };
    }
  }

  private async uploadFileViaTus(params: {
    localFilePath: string;
    cleanPath: string;
    resolvedMime: string;
    totalBytes: number;
    isAvatar: boolean;
    initialTusUploadUrl?: string;
    chunkSizeBytes?: number;
    retryDelays?: number[];
    ensureAuthorized?: () => Promise<void> | void;
    onProgress?: (info: {
      bytesUploaded: number;
      bytesTotal: number;
      percent: number;
      chunkIndex?: number;
      totalChunks?: number;
      protocol: 'tus';
    }) => void;
    onTusUrlCreated?: (tusUrl: string) => void;
  }): Promise<{
    path: string;
    sizeBytes: number;
    protocol: 'tus';
    tusUploadUrl?: string;
    attempts: number;
    chunksSent: number;
  }> {
    const endpoint = deriveSupabaseTusEndpoint(this.supabaseUrl);
    const chunkSize = Math.max(256 * 1024, Number(params.chunkSizeBytes || SUPABASE_TUS_CHUNK_SIZE_BYTES));
    const totalChunks = Math.max(1, Math.ceil(params.totalBytes / chunkSize));
    const retryDelays = params.retryDelays || [0, 1500, 3000, 6000];
    const cacheControl = params.isAvatar ? '300' : '0';

    const runSingleTusSession = (resumeUrl: string | undefined, baseAttempt: number) =>
      new Promise<{
        tusUploadUrl?: string;
        attempts: number;
        chunksSent: number;
      }>((resolve, reject) => {
        let attempts = baseAttempt + 1;
        let chunksSent = 0;
        let lastTusUrl = resumeUrl;
        let lastHttpStatus: number | undefined;
        let lastSupabaseBody = '';
        let lastStage: SupabaseUploadStage = resumeUrl ? 'tus_resume' : 'tus_create';

        const metadata: Record<string, string> = {
          bucketName: this.bucketName,
          objectName: params.cleanPath,
          contentType: params.resolvedMime,
          cacheControl,
        };

        const urlStorage = new MemoryTusUrlStorage(resumeUrl, params.totalBytes, metadata);
        const fingerprint = `telltv:${this.bucketName}:${params.cleanPath}:${params.totalBytes}`;
        const diskReader = createDiskTusFileReader(params.localFilePath, params.totalBytes);

        const upload = new TusUpload(Buffer.alloc(0), {
          endpoint,
          uploadUrl: resumeUrl || undefined,
          retryDelays,
          chunkSize,
          uploadSize: params.totalBytes,
          uploadDataDuringCreation: true,
          removeFingerprintOnSuccess: true,
          storeFingerprintForResuming: true,
          fingerprint: async () => fingerprint,
          urlStorage,
          fileReader: diskReader,
          httpStack: new FetchTusHttpStack(this.fetchImpl, params.ensureAuthorized),
          headers: {
            Authorization: `Bearer ${this.serviceRoleKey}`,
            apikey: this.serviceRoleKey || this.publishableKey,
            'x-upsert': 'false',
          },
          metadata,
          onUploadUrlAvailable: () => {
            if (upload.url) {
              lastTusUrl = upload.url;
              lastStage = 'tus_chunk';
              params.onTusUrlCreated?.(upload.url);
            }
          },
          onAfterResponse: (_req, res) => {
            const status = res.getStatus();
            lastHttpStatus = status;
            if (status >= 400) {
              lastSupabaseBody = res.getBody() || '';
            }
          },
          onChunkComplete: (chunkBytes, bytesAccepted, bytesTotal) => {
            chunksSent += 1;
            const pct = bytesTotal > 0 ? Math.min(100, Math.round((bytesAccepted / bytesTotal) * 100)) : 0;
            params.onProgress?.({
              bytesUploaded: bytesAccepted,
              bytesTotal,
              percent: pct,
              chunkIndex: chunksSent,
              totalChunks,
              protocol: 'tus',
            });
            void chunkBytes;
          },
          onProgress: (bytesUploaded, bytesTotal) => {
            const pct = bytesTotal > 0 ? Math.min(100, Math.round((bytesUploaded / bytesTotal) * 100)) : 0;
            params.onProgress?.({
              bytesUploaded,
              bytesTotal,
              percent: pct,
              chunkIndex: Math.min(totalChunks, Math.max(1, Math.ceil(bytesUploaded / chunkSize))),
              totalChunks,
              protocol: 'tus',
            });
          },
          onShouldRetry: (err, retryAttempt) => {
            const status = err.originalResponse?.getStatus();
            if (status) lastHttpStatus = status;
            attempts = baseAttempt + retryAttempt + 2;
            if (status === 400 || status === 401 || status === 403 || status === 413 || status === 422 || status === 423) {
              return false;
            }
            if (status === 404 || status === 410 || status === 412) {
              // TUS session expired on server -> stop retries here so outer caller restarts clean TUS session
              return false;
            }
            return true;
          },
          onSuccess: () => {
            void diskReader.closeNow().finally(() => {
              resolve({
                tusUploadUrl: upload.url || lastTusUrl,
                attempts,
                chunksSent: Math.max(1, chunksSent),
              });
            });
          },
          onError: (err) => {
            void diskReader.closeNow().finally(() => {
              const detailed = err as TusDetailedError;
              const status = detailed?.originalResponse?.getStatus() ?? lastHttpStatus;
              const body = detailed?.originalResponse?.getBody() || lastSupabaseBody || '';
              let parsedMsg = body || err.message || `HTTP ${status || 'network'}`;
              let parsedBodyCode = '';
              try {
                const parsed = JSON.parse(body) as { message?: string; error?: string; code?: string };
                if (parsed.message || parsed.error) {
                  parsedMsg = String(parsed.message || parsed.error);
                }
                if (typeof parsed.code === 'string') {
                  parsedBodyCode = parsed.code;
                }
              } catch {
                // Keep raw error message
              }
              reject(
                new SupabaseStorageUploadError({
                  message: status === 423 ? parsedMsg : `Supabase Storage TUS falló (${status || 'red'}): ${parsedMsg}`,
                  httpStatus: status,
                  code:
                    status === 423
                      ? parsedBodyCode || 'UPLOAD_QUEUE_WAITING'
                      : status === 413
                      ? 'SUPABASE_ENTITY_TOO_LARGE'
                      : status === 404 || status === 410 || status === 412
                      ? 'SUPABASE_TUS_SESSION_EXPIRED'
                      : status === 429
                      ? 'SUPABASE_RATE_LIMITED'
                      : 'SUPABASE_TUS_UPLOAD_FAILED',
                  supabaseMessage: parsedMsg,
                  stage: lastStage,
                  attempts,
                  recoveryState:
                    status === 400 || status === 401 || status === 403 || status === 413 || status === 422 || status === 423
                      ? 'terminal'
                      : lastTusUrl
                      ? 'resumable_preserved'
                      : 'retryable',
                  tusUploadUrl: upload.url || lastTusUrl,
                }),
              );
            });
          },
        });

        upload.start();
      });

    let tusOutcome: { tusUploadUrl?: string; attempts: number; chunksSent: number };
    try {
      tusOutcome = await runSingleTusSession(params.initialTusUploadUrl, 0);
    } catch (firstErr) {
      if (
        firstErr instanceof SupabaseStorageUploadError &&
        params.initialTusUploadUrl &&
        firstErr.code === 'SUPABASE_TUS_SESSION_EXPIRED'
      ) {
        // Previous TUS session expired on Supabase -> automatically restart cleanly once without losing local file
        tusOutcome = await runSingleTusSession(undefined, firstErr.attempts);
      } else if (firstErr instanceof SupabaseStorageUploadError && firstErr.httpStatus) {
        const diag = await this.buildBucketDiagnosticSuffix(firstErr.supabaseMessage, String(firstErr.httpStatus));
        if (diag) {
          throw new SupabaseStorageUploadError({
            ...firstErr,
            message: `${firstErr.message}${diag}`,
          });
        }
        throw firstErr;
      } else {
        throw firstErr;
      }
    }

    const confirmedMeta = await this.confirmRemoteObjectUploaded({
      cleanPath: params.cleanPath,
      expectedBytes: params.totalBytes,
      protocolLabel: 'TUS',
      attempts: tusOutcome.attempts,
      tusUploadUrl: tusOutcome.tusUploadUrl,
    });

    return {
      path: params.cleanPath,
      sizeBytes: confirmedMeta.sizeBytes,
      protocol: 'tus',
      tusUploadUrl: tusOutcome.tusUploadUrl,
      attempts: tusOutcome.attempts,
      chunksSent: tusOutcome.chunksSent,
    };
  }

  private assertSecretKeyNotPublic(): void {
    if (isPublicSupabaseKey(this.serviceRoleKey)) {
      throw new SupabaseStorageUploadError({
        message:
          'SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon) en lugar de la clave Secret (sb_secret_... / service_role). Operación rechazada.',
        httpStatus: 401,
        code: 'SUPABASE_INVALID_PUBLIC_KEY',
        supabaseMessage: 'Public/anon key rejected for privileged storage upload',
        stage: 'init',
        attempts: 1,
        recoveryState: 'terminal',
      });
    }
  }

  private async confirmRemoteObjectUploaded(params: {
    cleanPath: string;
    expectedBytes: number;
    protocolLabel: 'TUS' | 'standard' | 'buffer';
    attempts: number;
    tusUploadUrl?: string;
  }): Promise<StorageObjectMetadata> {
    let meta: StorageObjectMetadata | null;
    try {
      meta = await this.getObjectMetadata(params.cleanPath);
    } catch (metaErr) {
      const msg = metaErr instanceof Error ? metaErr.message : 'Error consultando metadata remota.';
      throw new SupabaseStorageUploadError({
        message: `Supabase Storage (${params.protocolLabel}) completó la transferencia pero falló la verificación remota de "${params.cleanPath}": ${msg}`,
        httpStatus: 424,
        code: 'SUPABASE_UPLOAD_UNCONFIRMED',
        supabaseMessage: msg.slice(0, 280),
        stage: 'confirm_metadata',
        attempts: params.attempts,
        recoveryState: 'resumable_preserved',
        tusUploadUrl: params.tusUploadUrl,
      });
    }
    if (!meta || meta.sizeBytes <= 0) {
      throw new SupabaseStorageUploadError({
        message: `Supabase Storage (${params.protocolLabel}) completó la transferencia pero no confirmó la presencia del objeto "${params.cleanPath}" (${meta ? `size=${meta.sizeBytes}` : '404'}).`,
        httpStatus: 424,
        code: 'SUPABASE_UPLOAD_UNCONFIRMED',
        supabaseMessage: meta ? `Invalid remote size: ${meta.sizeBytes}` : `Object not found after ${params.protocolLabel} upload`,
        stage: 'confirm_metadata',
        attempts: params.attempts,
        recoveryState: 'resumable_preserved',
        tusUploadUrl: params.tusUploadUrl,
      });
    }
    if (params.expectedBytes > 0 && meta.sizeBytes !== params.expectedBytes) {
      throw new SupabaseStorageUploadError({
        message: `Supabase Storage (${params.protocolLabel}) confirmó un tamaño distinto para "${params.cleanPath}" (remoto=${meta.sizeBytes} B, esperado=${params.expectedBytes} B).`,
        httpStatus: 424,
        code: 'SUPABASE_UPLOAD_SIZE_MISMATCH',
        supabaseMessage: `Remote size mismatch: remote=${meta.sizeBytes}, expected=${params.expectedBytes}`,
        stage: 'confirm_metadata',
        attempts: params.attempts,
        recoveryState: 'resumable_preserved',
        tusUploadUrl: params.tusUploadUrl,
      });
    }
    return meta;
  }

  public async uploadFile(
    localFilePath: string,
    storagePath: string,
    contentType: string,
    options?: {
      tusUploadUrl?: string;
      uploadSessionKey?: string;
      forceTus?: boolean;
      chunkSizeBytes?: number;
      retryDelays?: number[];
      ensureAuthorized?: () => Promise<void> | void;
      onProgress?: (info: {
        bytesUploaded: number;
        bytesTotal: number;
        percent: number;
        chunkIndex?: number;
        totalChunks?: number;
        protocol: 'tus' | 'standard';
      }) => void;
      onTusUrlCreated?: (tusUrl: string) => void;
    },
  ): Promise<{
    path: string;
    sizeBytes: number;
    protocol: 'tus' | 'standard';
    tusUploadUrl?: string;
    attempts: number;
    chunksSent: number;
  }> {
    this.assertSecretKeyNotPublic();
    const cleanPath = normalizeSupabaseObjectPath(storagePath, this.bucketName);
    const resolvedMime = normalizeUploadMimeType(contentType, cleanPath);
    const stat = await fs.promises.stat(localFilePath);
    if (!stat || stat.size <= 0) {
      throw new Error('No se puede subir un archivo vacío a Supabase Storage.');
    }

    if (options?.ensureAuthorized) {
      try {
        await options.ensureAuthorized();
      } catch (authErr) {
        const msg = authErr instanceof Error ? authErr.message : 'Tu turno aún está en la cola de espera para subir video.';
        const status =
          typeof authErr === 'object' && authErr !== null && 'httpStatus' in authErr
            ? Number((authErr as { httpStatus?: unknown }).httpStatus) || 423
            : 423;
        const code =
          typeof authErr === 'object' && authErr !== null && 'code' in authErr
            ? String((authErr as { code?: unknown }).code || 'UPLOAD_QUEUE_WAITING')
            : 'UPLOAD_QUEUE_WAITING';
        throw new SupabaseStorageUploadError({
          message: msg,
          httpStatus: status,
          code,
          supabaseMessage: msg,
          stage: 'init',
          attempts: 1,
          recoveryState: 'terminal',
        });
      }
    }

    const lockKey = options?.uploadSessionKey || `${this.bucketName}:${cleanPath}`;
    if (this.activeUploadLocks.has(lockKey)) {
      throw new SupabaseStorageUploadError({
        message: 'Ya existe una transferencia activa hacia Supabase para esta sesión de subida.',
        httpStatus: 409,
        code: 'CONCURRENT_UPLOAD_IN_PROGRESS',
        supabaseMessage: 'Concurrent upload lock active',
        stage: 'init',
        attempts: 1,
        recoveryState: 'retryable',
      });
    }
    this.activeUploadLocks.add(lockKey);

    try {
      const isAvatar = cleanPath.startsWith('avatars/');
      const shouldUseTus =
        !isAvatar && (Boolean(options?.forceTus) || stat.size > SUPABASE_TUS_THRESHOLD_BYTES);

      if (shouldUseTus) {
        return await this.uploadFileViaTus({
          localFilePath,
          cleanPath,
          resolvedMime,
          totalBytes: stat.size,
          isAvatar,
          initialTusUploadUrl: options?.tusUploadUrl,
          chunkSizeBytes: options?.chunkSizeBytes,
          retryDelays: options?.retryDelays,
          ensureAuthorized: options?.ensureAuthorized,
          onProgress: options?.onProgress,
          onTusUrlCreated: options?.onTusUrlCreated,
        });
      }

      const encodedBucket = encodeURIComponent(this.bucketName);
      const encodedPath = cleanPath
        .split('/')
        .filter(Boolean)
        .map((seg) => encodeURIComponent(seg))
        .join('/');
      const targetUrl = `${this.supabaseUrl}/storage/v1/object/${encodedBucket}/${encodedPath}`;
      const fileStream = fs.createReadStream(localFilePath);

      try {
        const webBody = Readable.toWeb(fileStream) as unknown as BodyInit;
        const resp = await this.fetchImpl(targetUrl, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.serviceRoleKey}`,
            apikey: this.serviceRoleKey || this.publishableKey,
            'Content-Type': resolvedMime,
            'Content-Length': String(stat.size),
            'x-upsert': 'false',
            'cache-control': isAvatar ? '300' : '0',
          },
          body: webBody,
          duplex: 'half',
        } as RequestInit);

        if (!resp.ok) {
          const rawErrText = await resp.text().catch(() => '');
          let rawMessage = rawErrText || `HTTP ${resp.status}`;
          try {
            const parsed = JSON.parse(rawErrText) as { message?: string; error?: string; statusCode?: string | number };
            rawMessage = String(parsed.message || parsed.error || rawMessage);
          } catch {
            // Use raw response text
          }
          const diagSuffix = await this.buildBucketDiagnosticSuffix(rawMessage, String(resp.status));
          throw new SupabaseStorageUploadError({
            message: `Supabase Storage upload falló (${resp.status}): ${rawMessage}${diagSuffix}`,
            httpStatus: resp.status,
            code:
              resp.status === 413
                ? 'SUPABASE_ENTITY_TOO_LARGE'
                : resp.status === 429
                ? 'SUPABASE_RATE_LIMITED'
                : 'SUPABASE_STANDARD_UPLOAD_FAILED',
            supabaseMessage: rawMessage,
            stage: 'standard_upload',
            attempts: 1,
            recoveryState:
              resp.status === 400 || resp.status === 401 || resp.status === 403 || resp.status === 413 || resp.status === 422
                ? 'terminal'
                : 'retryable',
          });
        }

        await resp.text().catch(() => '');
        const confirmedMeta = await this.confirmRemoteObjectUploaded({
          cleanPath,
          expectedBytes: stat.size,
          protocolLabel: 'standard',
          attempts: 1,
        });
        options?.onProgress?.({
          bytesUploaded: confirmedMeta.sizeBytes,
          bytesTotal: stat.size,
          percent: 100,
          chunkIndex: 1,
          totalChunks: 1,
          protocol: 'standard',
        });
        return { path: cleanPath, sizeBytes: confirmedMeta.sizeBytes, protocol: 'standard', attempts: 1, chunksSent: 1 };
      } catch (err) {
        fileStream.destroy();
        if (err instanceof SupabaseStorageUploadError) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : '';
        if (msg.startsWith('Supabase Storage upload falló')) {
          throw err;
        }
        // Fallback only if fetch implementation does not support streamed Readable bodies
        const buffer = await fs.promises.readFile(localFilePath);
        const res = await this.uploadBuffer(buffer, storagePath, contentType);
        options?.onProgress?.({
          bytesUploaded: res.sizeBytes,
          bytesTotal: res.sizeBytes,
          percent: 100,
          chunkIndex: 1,
          totalChunks: 1,
          protocol: 'standard',
        });
        return { ...res, protocol: 'standard', attempts: 1, chunksSent: 1 };
      }
    } finally {
      this.activeUploadLocks.delete(lockKey);
    }
  }

  public async uploadBuffer(
    buffer: Buffer,
    storagePath: string,
    contentType: string,
  ): Promise<{ path: string; sizeBytes: number }> {
    this.assertSecretKeyNotPublic();
    const cleanPath = normalizeSupabaseObjectPath(storagePath, this.bucketName);
    const resolvedMime = normalizeUploadMimeType(contentType, cleanPath);
    if (!buffer || buffer.length <= 0) {
      throw new Error('No se puede subir un archivo vacío a Supabase Storage.');
    }

    const fileBlob = new Blob([new Uint8Array(buffer)], { type: resolvedMime });
    const isAvatar = cleanPath.startsWith('avatars/');
    const { data, error } = await this.client.storage.from(this.bucketName).upload(cleanPath, fileBlob, {
      contentType: resolvedMime,
      upsert: false,
      cacheControl: isAvatar ? '300' : '0',
    });

    if (error) {
      const errObj = error as unknown as { statusCode?: unknown; status?: unknown; error?: unknown; message?: unknown };
      const statusVal =
        errObj.statusCode !== undefined
          ? String(errObj.statusCode)
          : errObj.status !== undefined
          ? String(errObj.status)
          : '';
      const statusPart = statusVal ? ` (${statusVal})` : '';
      const rawMessage = String(errObj.message || errObj.error || 'Error subiendo objeto a Supabase Storage').trim();
      const diagSuffix = await this.buildBucketDiagnosticSuffix(rawMessage, statusVal);
      throw new Error(`Supabase Storage upload falló${statusPart}: ${rawMessage}${diagSuffix}`);
    }

    const confirmedPath = String(data?.path || '').replace(/^\/+/, '');
    if (!confirmedPath) {
      throw new Error('Supabase Storage no devolvió confirmación de ruta para el archivo subido.');
    }
    const confirmedMeta = await this.confirmRemoteObjectUploaded({
      cleanPath: confirmedPath,
      expectedBytes: buffer.length,
      protocolLabel: 'buffer',
      attempts: 1,
    });
    return { path: confirmedPath, sizeBytes: confirmedMeta.sizeBytes };
  }

  public async createSignedUploadAuthorization(storagePath: string): Promise<{
    bucket: string;
    path: string;
    token: string;
    signedUrl: string;
  }> {
    const cleanPath = normalizeSupabaseObjectPath(storagePath, this.bucketName);
    const { data, error } = await this.client.storage
      .from(this.bucketName)
      .createSignedUploadUrl(cleanPath, { upsert: false });
    if (error || !data?.signedUrl || !data?.token) {
      const rawMsg = String(error?.message || 'sin respuesta').trim();
      const diagSuffix = await this.buildBucketDiagnosticSuffix(rawMsg, '');
      throw new Error(
        `No se pudo autorizar subida en Supabase Storage: ${rawMsg}${diagSuffix}`,
      );
    }
    return {
      bucket: this.bucketName,
      path: data.path || cleanPath,
      token: data.token,
      signedUrl: data.signedUrl,
    };
  }

  public async createSignedPlaybackUrl(storagePath: string, ttlSeconds = 300): Promise<string> {
    const cleanPath = normalizeSupabaseObjectPath(storagePath, this.bucketName);
    const { data, error } = await this.client.storage
      .from(this.bucketName)
      .createSignedUrl(cleanPath, ttlSeconds);
    if (error || !data?.signedUrl) {
      throw new Error(
        `No se pudo generar URL firmada en Supabase: ${String(error?.message || 'sin respuesta').trim()}`,
      );
    }
    return data.signedUrl;
  }

  public async fetchObjectStream(
    storagePath: string,
    rangeHeader?: string,
    abortSignal?: AbortSignal,
    method: 'GET' | 'HEAD' = 'GET',
  ): Promise<Response> {
    const cleanPath = normalizeSupabaseObjectPath(storagePath, this.bucketName);
    const now = Date.now();
    const cached = this.signedUrlCache.get(cleanPath);
    const hadExpiredCache = Boolean(cached && cached.expiresAtMs <= now + 10_000);
    let signedUrl = cached && cached.expiresAtMs > now + 10_000 ? cached.url : '';
    let usedCache = Boolean(signedUrl);

    if (!signedUrl) {
      signedUrl = await this.createSignedPlaybackUrl(cleanPath, 300);
      this.signedUrlCache.set(cleanPath, {
        url: signedUrl,
        expiresAtMs: now + 180_000,
      });
      this.onSignedUrlEvent?.({
        event: hadExpiredCache ? 'signed_url_expired_renewed' : 'signed_url_cached',
        bucket: this.bucketName,
        path: cleanPath,
      });
      if (this.signedUrlCache.size > 200) {
        for (const [key, entry] of this.signedUrlCache.entries()) {
          if (entry.expiresAtMs <= now) {
            this.signedUrlCache.delete(key);
          }
        }
      }
    }

    const fetchWithHeaderTimeout = async (targetUrl: string): Promise<Response> => {
      const controller = new AbortController();
      const onExternalAbort = () => controller.abort(abortSignal?.reason);
      if (abortSignal) {
        if (abortSignal.aborted) {
          controller.abort(abortSignal.reason);
        } else {
          abortSignal.addEventListener('abort', onExternalAbort, { once: true });
        }
      }
      // Timeout applies ONLY until response headers arrive; never kill an active 3-minute video stream mid-body
      const headerTimer = setTimeout(() => {
        controller.abort(new DOMException('Upstream storage header timeout', 'TimeoutError'));
      }, 30_000);
      headerTimer.unref?.();
      try {
        return await this.fetchImpl(targetUrl, {
          method,
          headers: rangeHeader ? { Range: rangeHeader } : {},
          signal: controller.signal,
        });
      } finally {
        clearTimeout(headerTimer);
      }
    };

    let response = await fetchWithHeaderTimeout(signedUrl);

    if (usedCache && (response.status === 400 || response.status === 401 || response.status === 403)) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream cancel error
      }
      this.signedUrlCache.delete(cleanPath);
      const freshUrl = await this.createSignedPlaybackUrl(cleanPath, 300);
      this.signedUrlCache.set(cleanPath, {
        url: freshUrl,
        expiresAtMs: Date.now() + 180_000,
      });
      this.onSignedUrlEvent?.({
        event: 'signed_url_expired_renewed',
        bucket: this.bucketName,
        path: cleanPath,
      });
      response = await fetchWithHeaderTimeout(freshUrl);
    }

    if (!response.ok && (response.status === 400 || response.status === 401 || response.status === 403 || response.status === 404)) {
      this.signedUrlCache.delete(cleanPath);
    }

    return response;
  }

  public async deleteObject(storagePath: string): Promise<void> {
    const rawClean = String(storagePath || '').replace(/^\/+/, '');
    if (!rawClean) return;
    const cleanPath = normalizeSupabaseObjectPath(rawClean, this.bucketName);
    this.signedUrlCache.delete(cleanPath);
    const { error } = await this.client.storage.from(this.bucketName).remove([cleanPath]);
    if (!error) return;
    const msg = String(error.message || '').toLowerCase();
    if (msg.includes('not found') || msg.includes('404')) return;
    throw new Error(`Supabase Storage DELETE ${cleanPath} falló: ${String(error.message || 'error').slice(0, 180)}`);
  }

  public async objectExists(storagePath: string): Promise<boolean> {
    const meta = await this.getObjectMetadata(storagePath);
    return Boolean(meta);
  }

  public async getObjectMetadata(storagePath: string): Promise<StorageObjectMetadata | null> {
    const rawClean = String(storagePath || '').replace(/^\/+/, '');
    if (!rawClean) return null;
    const cleanPath = normalizeSupabaseObjectPath(rawClean, this.bucketName);
    const { data, error } = await this.client.storage.from(this.bucketName).info(cleanPath);
    if (error) {
      const errObj = error as unknown as { statusCode?: unknown; status?: unknown; code?: unknown; message?: unknown };
      const status = Number(errObj.statusCode ?? errObj.status ?? 0);
      const rawMsg = String(errObj.message || '');
      const msg = rawMsg.toLowerCase();
      const isExplicitNotFound =
        status === 404 ||
        errObj.code === 'NoSuchKey' ||
        msg.includes('object not found') ||
        msg.includes('not_found') ||
        (status === 400 && msg.includes('not found'));
      if (isExplicitNotFound) {
        return null;
      }
      throw new Error(`Supabase Storage META ${cleanPath} falló (${status || 'error'}): ${rawMsg.slice(0, 180)}`);
    }
    if (!data) return null;
    const rec = data as unknown as {
      size?: number;
      contentType?: string;
      lastModified?: string;
      updatedAt?: string;
      metadata?: { size?: number; mimetype?: string };
    };
    return {
      sizeBytes: Number(rec.size ?? rec.metadata?.size ?? 0),
      contentType: String(rec.contentType || rec.metadata?.mimetype || 'video/mp4'),
      updatedAtMs:
        rec.lastModified || rec.updatedAt
          ? new Date(String(rec.lastModified || rec.updatedAt)).getTime()
          : undefined,
    };
  }

  public async listObjects(prefix: string): Promise<ListedStorageObject[]> {
    const cleanPrefix = prefix.replace(/^\/+/, '');
    const results: ListedStorageObject[] = [];

    const walk = async (currentPrefix: string, depth: number): Promise<void> => {
      if (depth > 4) return;
      const normalized = currentPrefix && !currentPrefix.endsWith('/') ? `${currentPrefix}/` : currentPrefix;
      const { data: items, error } = await this.client.storage.from(this.bucketName).list(normalized, {
        limit: 500,
        offset: 0,
      });
      if (error) {
        const msg = String(error.message || '').toLowerCase();
        if (msg.includes('not found') || msg.includes('404')) return;
        throw new Error(`Supabase Storage LIST ${normalized} falló: ${String(error.message || '').slice(0, 180)}`);
      }
      if (!Array.isArray(items)) return;
      for (const item of items) {
        if (!item?.name) continue;
        const fullPath = `${normalized}${item.name}`;
        if (item.id === null) {
          await walk(`${fullPath}/`, depth + 1);
        } else {
          results.push({
            path: fullPath,
            sizeBytes: Number((item.metadata as { size?: number } | undefined)?.size || 0),
            updatedAtMs: item.updated_at ? new Date(item.updated_at).getTime() : 0,
          });
        }
      }
    };

    await walk(cleanPrefix, 0);
    return results;
  }

  public async probeExistingIntegration(): Promise<SupabaseIntegrationProbeResult> {
    let bucketAccessible = false;
    let bucketPrivate: boolean | null = null;

    try {
      const { data: bucketMeta, error: bucketErr } = await this.client.storage.getBucket(this.bucketName);
      if (!bucketErr && bucketMeta) {
        bucketAccessible = true;
        bucketPrivate = bucketMeta.public === false;
      } else {
        const { error: listErr } = await this.client.storage.from(this.bucketName).list('', { limit: 1 });
        if (!listErr) {
          bucketAccessible = true;
        }
      }
    } catch {
      bucketAccessible = false;
    }

    const probeTable = async (tableName: 'tv_turns' | 'tv_reservations') => {
      try {
        const { count, error } = await this.client
          .from(tableName)
          .select('*', { count: 'exact', head: true });
        if (error) {
          return {
            accessible: false,
            rowCount: null,
            error: String(error.message || 'error').slice(0, 140),
          };
        }
        return {
          accessible: true,
          rowCount: typeof count === 'number' ? count : 0,
        };
      } catch (err) {
        return {
          accessible: false,
          rowCount: null,
          error: err instanceof Error ? err.message.slice(0, 140) : 'Error de red',
        };
      }
    };

    const [tvTurns, tvReservations] = await Promise.all([
      probeTable('tv_turns'),
      probeTable('tv_reservations'),
    ]);

    return {
      bucket: this.bucketName,
      bucketAccessible,
      bucketPrivate,
      tables: {
        tv_turns: tvTurns,
        tv_reservations: tvReservations,
      },
    };
  }
}

export class CompositeStorageAdapter implements StorageObjectAdapter {
  public readonly firebaseAdapter: StorageObjectAdapter;
  public readonly supabaseAdapter: SupabaseStorageAdapter | null;
  public readonly avatarSupabaseAdapter: SupabaseStorageAdapter | null;

  constructor(
    firebaseAdapter: StorageObjectAdapter,
    supabaseAdapter: SupabaseStorageAdapter | null = null,
    avatarSupabaseAdapter: SupabaseStorageAdapter | null = null,
  ) {
    this.firebaseAdapter = firebaseAdapter;
    this.supabaseAdapter = supabaseAdapter;
    this.avatarSupabaseAdapter = avatarSupabaseAdapter;
  }

  private pick(
    storagePath: string,
    providerHint?: string,
    bucketHint?: string,
  ): StorageObjectAdapter | null {
    const clean = storagePath.replace(/^\/+/, '');
    if (providerHint === 'supabase') {
      if (bucketHint && this.avatarSupabaseAdapter?.bucketName === bucketHint) {
        return this.avatarSupabaseAdapter;
      }
      if (clean.startsWith('avatars/')) {
        return this.avatarSupabaseAdapter;
      }
      return this.supabaseAdapter;
    }
    if (providerHint === 'firebase') {
      return this.firebaseAdapter;
    }
    if (clean.startsWith('avatars/')) {
      return this.avatarSupabaseAdapter;
    }
    if (clean.startsWith('users/') || clean.startsWith('admin/')) {
      return this.supabaseAdapter;
    }
    return this.firebaseAdapter;
  }

  public resolveProviderAndBucket(
    storagePath?: string,
    mediaUrl?: string,
    providerHint?: string,
    bucketHint?: string,
  ): { provider: 'supabase' | 'firebase' | 'local'; bucket?: string } {
    const clean = String(storagePath || '').replace(/^\/+/, '');
    if (!clean && mediaUrl?.startsWith('/api/media/')) {
      return { provider: 'local', bucket: 'local' };
    }
    if (providerHint === 'local') {
      return { provider: 'local', bucket: bucketHint || 'local' };
    }
    if (providerHint === 'firebase') {
      return { provider: 'firebase', bucket: bucketHint };
    }
    if (providerHint === 'supabase' || clean.startsWith('users/') || clean.startsWith('admin/') || clean.startsWith('avatars/')) {
      if (clean.startsWith('avatars/') || (bucketHint && this.avatarSupabaseAdapter?.bucketName === bucketHint)) {
        return {
          provider: 'supabase',
          bucket: bucketHint || this.avatarSupabaseAdapter?.bucketName || DEFAULT_SUPABASE_AVATAR_BUCKET,
        };
      }
      return {
        provider: 'supabase',
        bucket: bucketHint || this.supabaseAdapter?.bucketName || DEFAULT_SUPABASE_BUCKET,
      };
    }
    if (clean) {
      return { provider: 'firebase', bucket: bucketHint };
    }
    return { provider: 'local', bucket: 'local' };
  }

  public async deleteObject(
    storagePath: string,
    providerHint?: string,
    bucketHint?: string,
  ): Promise<void> {
    const adapter = this.pick(storagePath, providerHint, bucketHint);
    if (!adapter) return;
    await adapter.deleteObject(storagePath);
  }

  public async objectExists(
    storagePath: string,
    providerHint?: string,
    bucketHint?: string,
  ): Promise<boolean> {
    const adapter = this.pick(storagePath, providerHint, bucketHint);
    if (!adapter) return false;
    return adapter.objectExists(storagePath);
  }

  public async getObjectMetadata(
    storagePath: string,
    providerHint?: string,
    bucketHint?: string,
  ): Promise<StorageObjectMetadata | null> {
    const adapter = this.pick(storagePath, providerHint, bucketHint);
    if (!adapter || !adapter.getObjectMetadata) return null;
    return adapter.getObjectMetadata(storagePath);
  }

  public async listObjects(prefix: string): Promise<ListedStorageObject[]> {
    const adapter = this.pick(prefix);
    if (!adapter || !adapter.listObjects) return [];
    return adapter.listObjects(prefix);
  }
}

export interface AccountIdentityAdapter {
  deleteAuthUser(uid: string): Promise<void>;
  authUserExists(uid: string): Promise<boolean>;
  deleteFirestoreUserTree(
    uid: string,
    knownUsername?: string,
    knownFollowingTargetUids?: string[],
  ): Promise<void>;
  firestoreUserExists(uid: string): Promise<boolean>;
  deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void>;
  firestoreUsernameExists(username: string, expectedOwnerUid?: string): Promise<boolean>;
  deleteFirestoreNotifications?(uid: string): Promise<void>;
  firestoreNotificationsExist?(uid: string): Promise<boolean>;
  syncFirestoreUserPhoto?(uid: string, photoUrl: string): Promise<void>;
  syncFirestoreReservation?(reservation: ReservationRecord): Promise<void>;
  syncFirestoreVideoMetadata?(video: ServerVideoRecord, supabaseBucket?: string): Promise<void>;
  markFirestoreVideoBroadcastedOrDeleted?(params: {
    videoId: string;
    reservationId?: string;
    cycleId?: string;
    segmentNumber?: number;
    mode: 'broadcasted_admin' | 'delete';
  }): Promise<void>;
  deleteFirestoreCommentsForVideo?(videoId: string): Promise<{
    deletedComments: number;
    deletedReports: number;
  }>;
  deleteFirestoreCommentById?(commentId: string): Promise<void>;
  deleteFirestoreReservationAndSlot?(
    reservationId: string,
    cycleId?: string,
    segmentNumber?: number,
  ): Promise<void>;
  purgeExpiredFirestoreOperationalDocs?(
    cutoffCycleId: string,
    nowMs: number,
  ): Promise<{
    deletedReservations: number;
    deletedSlots: number;
    deletedVideos: number;
    deletedComments: number;
    deletedReports: number;
    deletedCycleLocks: number;
  }>;
}

export class FirebaseAdminIdentityAdapter implements AccountIdentityAdapter {
  private readonly projectId: string;
  private readonly storageBucket: string;
  private readonly firestoreDatabaseId?: string;

  constructor(projectId: string, storageBucket: string, firestoreDatabaseId?: string) {
    this.projectId = projectId;
    this.storageBucket = storageBucket;
    this.firestoreDatabaseId = firestoreDatabaseId;
  }

  private getAdminApp(): App {
    const state = initOrGetFirebaseAdminApp({
      projectId: this.projectId,
      storageBucket: this.storageBucket,
    });
    if (state.blocked || !state.app) {
      throw buildBlockedCredentialError(state);
    }
    return state.app;
  }

  private getFirestoreDb() {
    const app = this.getAdminApp();
    if (this.firestoreDatabaseId && this.firestoreDatabaseId !== '(default)') {
      return getFirestore(app, this.firestoreDatabaseId);
    }
    return getFirestore(app);
  }

  private async deleteQueryInBatches(
    buildQuery: () => FirebaseFirestore.Query<FirebaseFirestore.DocumentData>,
  ): Promise<number> {
    let totalDeleted = 0;
    while (true) {
      const snap = await buildQuery().limit(200).get();
      if (snap.empty) break;
      const firestore = this.getFirestoreDb();
      const batch = firestore.batch();
      for (const d of snap.docs) {
        batch.delete(d.ref);
      }
      await batch.commit();
      totalDeleted += snap.size;
      if (snap.size < 200) break;
    }
    return totalDeleted;
  }

  public async deleteAuthUser(uid: string): Promise<void> {
    try {
      await getAuth(this.getAdminApp()).deleteUser(uid);
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'auth/user-not-found') return;
      throw err;
    }
  }

  public async authUserExists(uid: string): Promise<boolean> {
    try {
      await getAuth(this.getAdminApp()).getUser(uid);
      return true;
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code)
          : '';
      if (code === 'auth/user-not-found') return false;
      throw err;
    }
  }

  private async removeOutgoingFollowEdge(targetUid: string, followerUid: string): Promise<void> {
    if (!targetUid || !followerUid || targetUid === followerUid) return;
    const firestore = this.getFirestoreDb();
    const followerRef = firestore.doc(`users/${targetUid}/followers/${followerUid}`);
    const targetUserRef = firestore.doc(`users/${targetUid}`);
    await firestore.runTransaction(async (tx) => {
      const fSnap = await tx.get(followerRef);
      if (!fSnap.exists) return;
      tx.delete(followerRef);
      const tSnap = await tx.get(targetUserRef);
      if (tSnap.exists) {
        const cur = Number(tSnap.data()?.followersCount || 0);
        tx.update(targetUserRef, {
          followersCount: Math.max(0, cur - 1),
        });
      }
    });
  }

  public async deleteFirestoreUserTree(
    uid: string,
    knownUsername?: string,
    knownFollowingTargetUids?: string[],
  ): Promise<void> {
    const firestore = this.getFirestoreDb();
    const userRef = firestore.doc(`users/${uid}`);
    const userSnap = await userRef.get();
    const docUsername =
      knownUsername ||
      (userSnap.exists && typeof userSnap.data()?.username === 'string'
        ? String(userSnap.data()?.username)
        : undefined);

    if (docUsername) {
      await this.deleteFirestoreUsername(docUsername, uid);
    }

    // Release any usernames doc still pointing to this UID (even if users/{uid} was partially deleted)
    await this.deleteQueryInBatches(() => firestore.collection('usernames').where('uid', '==', uid));

    // Remove outgoing follow edges (users/{targetUid}/followers/{uid}) and decrement target followersCount safely
    const discoveredTargets = new Set<string>(knownFollowingTargetUids || []);
    try {
      const outgoingSnap = await firestore
        .collectionGroup('followers')
        .where('followerId', '==', uid)
        .limit(500)
        .get();
      for (const fDoc of outgoingSnap.docs) {
        const parentUserRef = fDoc.ref.parent.parent;
        if (parentUserRef && parentUserRef.id !== uid) {
          discoveredTargets.add(parentUserRef.id);
        }
      }
    } catch {
      // Fallback gracefully to knownFollowingTargetUids when collectionGroup query is unavailable
    }
    for (const targetUid of discoveredTargets) {
      await this.removeOutgoingFollowEdge(targetUid, uid);
    }

    await this.deleteQueryInBatches(() => firestore.collection(`users/${uid}/private`));
    await this.deleteQueryInBatches(() => firestore.collection(`users/${uid}/notifications`));
    await this.deleteQueryInBatches(() => firestore.collection(`users/${uid}/followers`));
    await this.deleteQueryInBatches(() => firestore.collection('videos').where('ownerId', '==', uid));
    await this.deleteQueryInBatches(() => firestore.collection('comments').where('authorId', '==', uid));
    await this.deleteQueryInBatches(() => firestore.collection('comment_reports').where('reporterId', '==', uid));

    if (userSnap.exists) {
      await userRef.delete();
    }
  }

  public async firestoreUserExists(uid: string): Promise<boolean> {
    const firestore = this.getFirestoreDb();
    const [userSnap, privateSnap, subNotifSnap, followersSnap, usernamesSnap, videosSnap] = await Promise.all([
      firestore.doc(`users/${uid}`).get(),
      firestore.collection(`users/${uid}/private`).limit(1).get(),
      firestore.collection(`users/${uid}/notifications`).limit(1).get(),
      firestore.collection(`users/${uid}/followers`).limit(1).get(),
      firestore.collection('usernames').where('uid', '==', uid).limit(1).get(),
      firestore.collection('videos').where('ownerId', '==', uid).limit(1).get(),
    ]);
    return (
      userSnap.exists ||
      !privateSnap.empty ||
      !subNotifSnap.empty ||
      !followersSnap.empty ||
      !usernamesSnap.empty ||
      !videosSnap.empty
    );
  }

  public async deleteFirestoreUsername(username: string, expectedOwnerUid?: string): Promise<void> {
    const clean = username.trim().toLowerCase();
    if (!clean) return;
    const firestore = this.getFirestoreDb();
    const ref = firestore.doc(`usernames/${clean}`);
    const snap = await ref.get();
    if (!snap.exists) return;
    if (expectedOwnerUid && snap.data()?.uid !== expectedOwnerUid) {
      return;
    }
    await ref.delete();
  }

  public async firestoreUsernameExists(username: string, expectedOwnerUid?: string): Promise<boolean> {
    const clean = username.trim().toLowerCase();
    if (!clean) return false;
    const firestore = this.getFirestoreDb();
    const snap = await firestore.doc(`usernames/${clean}`).get();
    if (!snap.exists) return false;
    if (expectedOwnerUid && snap.data()?.uid !== expectedOwnerUid) return false;
    return true;
  }

  public async deleteFirestoreNotifications(uid: string): Promise<void> {
    const firestore = this.getFirestoreDb();
    await this.deleteQueryInBatches(() => firestore.collection('notifications').where('userId', '==', uid));
    await this.deleteQueryInBatches(() => firestore.collection(`users/${uid}/notifications`));
  }

  public async firestoreNotificationsExist(uid: string): Promise<boolean> {
    const firestore = this.getFirestoreDb();
    const [rootSnap, subSnap] = await Promise.all([
      firestore.collection('notifications').where('userId', '==', uid).limit(1).get(),
      firestore.collection(`users/${uid}/notifications`).limit(1).get(),
    ]);
    return !rootSnap.empty || !subSnap.empty;
  }

  public async syncFirestoreUserPhoto(uid: string, photoUrl: string): Promise<void> {
    try {
      const firestore = this.getFirestoreDb();
      const userRef = firestore.doc(`users/${uid}`);
      const snap = await userRef.get();
      if (!snap.exists) return;
      await userRef.set(
        {
          photoUrl,
          updatedAt: new Date(),
        },
        { merge: true },
      );
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }

  public async syncFirestoreReservation(reservation: ReservationRecord): Promise<void> {
    try {
      const firestore = this.getFirestoreDb();
      const batch = firestore.batch();
      const isActive =
        reservation.status !== 'cancelled' &&
        reservation.status !== 'rejected' &&
        reservation.status !== 'expired';
      const slot =
        reservation.cycleId && reservation.segmentNumber >= 1
          ? buildSlotDefinition(reservation.cycleId, reservation.segmentNumber)
          : null;

      const resvPayload: Record<string, unknown> = {
        reservationId: reservation.reservationId,
        cycleId: reservation.cycleId,
        blockNumber: reservation.blockNumber,
        segmentNumber: reservation.segmentNumber,
        slotInBlock: reservation.slotInBlock,
        segmentType: reservation.segmentType,
        ownerId: reservation.ownerId,
        username: reservation.username,
        channelName: reservation.channelName,
        status: reservation.status,
        isAdminReservation: Boolean(reservation.isAdminReservation),
        createdAt: reservation.createdAt,
        updatedAt: reservation.updatedAt,
      };
      if (reservation.videoId) resvPayload.videoId = reservation.videoId;
      if (reservation.videoTitle) resvPayload.videoTitle = reservation.videoTitle;
      if (reservation.mediaUrl) resvPayload.mediaUrl = reservation.mediaUrl;
      if (slot) {
        resvPayload.slotDateGt = slot.slotDateGt;
        resvPayload.startTimeGt = slot.startTimeGtLabel;
        resvPayload.endTimeGt = slot.endTimeGtLabel;
        resvPayload.startEpochMs = slot.startEpochMs;
        resvPayload.endEpochMs = slot.endEpochMs;
      }

      batch.set(firestore.doc(`reservations/${reservation.reservationId}`), resvPayload, { merge: true });

      if (slot) {
        const slotDocRef = firestore.doc(`slots/${reservation.cycleId}_seg_${reservation.segmentNumber}`);
        if (isActive) {
          const slotPayload: Record<string, unknown> = {
            slotId: `${reservation.cycleId}_seg_${reservation.segmentNumber}`,
            cycleId: reservation.cycleId,
            blockNumber: reservation.blockNumber,
            segmentNumber: reservation.segmentNumber,
            slotInBlock: reservation.slotInBlock,
            segmentType: reservation.segmentType,
            slotDateGt: slot.slotDateGt,
            startTimeGt: slot.startTimeGtLabel,
            endTimeGt: slot.endTimeGtLabel,
            startEpochMs: slot.startEpochMs,
            endEpochMs: slot.endEpochMs,
            reservationId: reservation.reservationId,
            ownerId: reservation.ownerId,
            username: reservation.username,
            status: reservation.status,
            updatedAt: reservation.updatedAt,
          };
          if (reservation.videoId) slotPayload.videoId = reservation.videoId;
          batch.set(slotDocRef, slotPayload, { merge: true });
        } else {
          batch.delete(slotDocRef);
        }
      }

      await batch.commit();
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }

  public async syncFirestoreVideoMetadata(
    video: ServerVideoRecord,
    supabaseBucket?: string,
  ): Promise<void> {
    try {
      const firestore = this.getFirestoreDb();
      const docRef = firestore.doc(`videos/${video.videoId}`);
      const payload: Record<string, unknown> = {
        videoId: video.videoId,
        ownerId: video.ownerId,
        username: video.username,
        channelName: video.channelName,
        title: video.title,
        mediaUrl: video.mediaUrl,
        mimeType: video.mimeType,
        fileSizeBytes: Math.max(1, Math.round(video.fileSizeBytes || 1)),
        durationSeconds: video.durationSeconds,
        aspectWidth: Math.max(1, Math.round(video.aspectWidth || 1080)),
        aspectHeight: Math.max(1, Math.round(video.aspectHeight || 1920)),
        orientation: video.orientation,
        fileHash: video.fileHash,
        segmentType: video.segmentType,
        cycleId: video.cycleId || '',
        segmentNumber: video.segmentNumber,
        blockNumber: video.blockNumber,
        status: video.status,
        isAdminManaged: Boolean(video.isAdminManaged),
        createdAt: new Date(video.createdAt),
        updatedAt: new Date(video.updatedAt),
      };
      if (video.storagePath) payload.storagePath = video.storagePath;
      if (video.storageProvider) payload.storageProvider = video.storageProvider;
      if (video.supabasePath) payload.supabasePath = video.supabasePath;
      if (supabaseBucket && (video.storageProvider === 'supabase' || video.supabasePath)) {
        payload.supabaseBucket = supabaseBucket;
      }
      if (video.scheduledDate) payload.scheduledDate = video.scheduledDate;
      if (video.reservationId) payload.reservationId = video.reservationId;
      if (typeof video.endEpochMs === 'number' && Number.isFinite(video.endEpochMs)) {
        payload.endEpochMs = Math.round(video.endEpochMs);
      }
      if (video.moderationDecision) payload.moderationDecision = video.moderationDecision;
      if (video.moderationSummary) payload.moderationSummary = video.moderationSummary;
      if (video.rejectionReason) payload.rejectionReason = video.rejectionReason;
      if (video.reviewedBy) payload.reviewedBy = video.reviewedBy;

      await docRef.set(payload, { merge: true });
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }

  public async deleteFirestoreCommentsForVideo(
    videoId: string,
  ): Promise<{ deletedComments: number; deletedReports: number }> {
    if (!videoId) return { deletedComments: 0, deletedReports: 0 };
    try {
      const firestore = this.getFirestoreDb();
      const deletedReports = await this.deleteQueryInBatches(() =>
        firestore.collection('comment_reports').where('videoId', '==', videoId),
      );
      const deletedComments = await this.deleteQueryInBatches(() =>
        firestore.collection('comments').where('videoId', '==', videoId),
      );
      return { deletedComments, deletedReports };
    } catch (err) {
      if (isIamOrPermissionError(err)) return { deletedComments: 0, deletedReports: 0 };
      throw err;
    }
  }

  public async deleteFirestoreCommentById(commentId: string): Promise<void> {
    if (!commentId) return;
    try {
      const firestore = this.getFirestoreDb();
      await this.deleteQueryInBatches(() =>
        firestore.collection('comment_reports').where('commentId', '==', commentId),
      );
      await firestore.doc(`comments/${commentId}`).delete().catch(() => {});
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }

  public async deleteFirestoreReservationAndSlot(
    reservationId: string,
    cycleId?: string,
    segmentNumber?: number,
  ): Promise<void> {
    try {
      const firestore = this.getFirestoreDb();
      const batch = firestore.batch();
      if (reservationId) {
        batch.delete(firestore.doc(`reservations/${reservationId}`));
      }
      if (cycleId && segmentNumber && segmentNumber >= 1) {
        batch.delete(firestore.doc(`slots/${cycleId}_seg_${segmentNumber}`));
      }
      await batch.commit();
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }

  public async purgeExpiredFirestoreOperationalDocs(
    cutoffCycleId: string,
    nowMs: number,
  ): Promise<{
    deletedReservations: number;
    deletedSlots: number;
    deletedVideos: number;
    deletedComments: number;
    deletedReports: number;
    deletedCycleLocks: number;
  }> {
    try {
      const firestore = this.getFirestoreDb();
      const deletedComments = await this.deleteQueryInBatches(() =>
        firestore.collection('comments').where('cycleId', '<', cutoffCycleId),
      );
      const deletedCycleLocks = await this.deleteQueryInBatches(() =>
        firestore.collection('user_cycle_locks').where('cycleId', '<', cutoffCycleId),
      );
      const deletedSlotsByCycle = await this.deleteQueryInBatches(() =>
        firestore.collection('slots').where('cycleId', '<', cutoffCycleId),
      );
      const deletedSlotsByTime = await this.deleteQueryInBatches(() =>
        firestore.collection('slots').where('endEpochMs', '<=', nowMs - 60_000),
      );
      const deletedResvByCycle = await this.deleteQueryInBatches(() =>
        firestore.collection('reservations').where('cycleId', '<', cutoffCycleId),
      );
      const deletedResvByStatus = await this.deleteQueryInBatches(() =>
        firestore.collection('reservations').where('status', 'in', ['cancelled', 'rejected', 'expired', 'broadcasted']),
      );
      const deletedVideosByCycle = await this.deleteQueryInBatches(() =>
        firestore
          .collection('videos')
          .where('cycleId', '!=', '')
          .where('cycleId', '<', cutoffCycleId),
      );
      // Clean orphaned comment reports older than 1 hour if cycle/video already purged
      const reportCutoffDate = new Date(nowMs - 60 * 60 * 1000);
      const deletedReports = await this.deleteQueryInBatches(() =>
        firestore.collection('comment_reports').where('createdAt', '<', reportCutoffDate),
      );
      // Clean stale notifications older than 7 days
      const notifCutoffDate = new Date(nowMs - 7 * 24 * 60 * 60 * 1000);
      await this.deleteQueryInBatches(() =>
        firestore.collection('notifications').where('createdAt', '<', notifCutoffDate),
      );

      return {
        deletedReservations: deletedResvByCycle + deletedResvByStatus,
        deletedSlots: deletedSlotsByCycle + deletedSlotsByTime,
        deletedVideos: deletedVideosByCycle,
        deletedComments,
        deletedReports,
        deletedCycleLocks,
      };
    } catch (err) {
      if (isIamOrPermissionError(err)) {
        return {
          deletedReservations: 0,
          deletedSlots: 0,
          deletedVideos: 0,
          deletedComments: 0,
          deletedReports: 0,
          deletedCycleLocks: 0,
        };
      }
      throw err;
    }
  }

  public async markFirestoreVideoBroadcastedOrDeleted(params: {
    videoId: string;
    reservationId?: string;
    cycleId?: string;
    segmentNumber?: number;
    mode: 'broadcasted_admin' | 'delete';
  }): Promise<void> {
    try {
      const firestore = this.getFirestoreDb();
      const batch = firestore.batch();
      const videoRef = firestore.doc(`videos/${params.videoId}`);
      if (params.mode === 'broadcasted_admin') {
        batch.set(
          videoRef,
          {
            status: 'broadcasted',
            mediaUrl: '',
            storagePath: '',
            supabasePath: '',
            updatedAt: new Date(),
          },
          { merge: true },
        );
      } else {
        batch.delete(videoRef);
      }
      if (params.reservationId) {
        // Minimal retention: delete finished/cancelled Firestore reservation doc instead of keeping stale metadata
        batch.delete(firestore.doc(`reservations/${params.reservationId}`));
      }
      if (params.cycleId && params.segmentNumber && params.segmentNumber >= 1) {
        batch.delete(firestore.doc(`slots/${params.cycleId}_seg_${params.segmentNumber}`));
      }
      await batch.commit();
      await this.deleteFirestoreCommentsForVideo(params.videoId).catch(() => {});
    } catch (err) {
      if (isIamOrPermissionError(err)) return;
      throw err;
    }
  }
}

export class UserScopedFirebaseRestCleaner {
  private readonly projectId: string;
  private readonly apiKey: string;
  private readonly storageBucket: string;
  private readonly firestoreDatabaseId: string;
  private readonly firestoreApiRoot: string;
  private readonly storageApiRoot: string;

  constructor(params: {
    projectId: string;
    apiKey: string;
    storageBucket: string;
    firestoreDatabaseId?: string;
    firestoreBaseUrl?: string;
    storageBaseUrl?: string;
  }) {
    this.projectId = params.projectId;
    this.apiKey = params.apiKey;
    this.storageBucket = params.storageBucket;
    this.firestoreDatabaseId =
      params.firestoreDatabaseId && params.firestoreDatabaseId !== '(default)'
        ? params.firestoreDatabaseId
        : '(default)';
    this.firestoreApiRoot = (params.firestoreBaseUrl || 'https://firestore.googleapis.com/v1').replace(/\/+$/, '');
    this.storageApiRoot = (params.storageBaseUrl || 'https://firebasestorage.googleapis.com/v0').replace(/\/+$/, '');
  }

  private get firestoreDocsBase(): string {
    return `${this.firestoreApiRoot}/projects/${encodeURIComponent(
      this.projectId,
    )}/databases/${encodeURIComponent(this.firestoreDatabaseId)}/documents`;
  }

  private get identityToolkitBase(): string {
    const emu = process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim();
    return emu
      ? `http://${emu}/identitytoolkit.googleapis.com/v1`
      : 'https://identitytoolkit.googleapis.com/v1';
  }

  private async getDocByPath(
    docPath: string,
    idToken: string,
  ): Promise<{ exists: boolean; fields?: Record<string, { stringValue?: string }> }> {
    const resp = await fetch(`${this.firestoreDocsBase}/${docPath}`, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 404) return { exists: false };
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Firestore REST GET ${docPath} falló (${resp.status}): ${txt.slice(0, 180)}`);
    }
    const json = (await resp.json()) as { fields?: Record<string, { stringValue?: string }> };
    return { exists: true, fields: json.fields };
  }

  private async deleteDocByResourceName(resourceName: string, idToken: string): Promise<void> {
    const resp = await fetch(`${this.firestoreApiRoot}/${resourceName.replace(/^\/+/, '')}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 404 || resp.ok) return;
    const txt = await resp.text().catch(() => '');
    throw new Error(`Firestore REST DELETE ${resourceName} falló (${resp.status}): ${txt.slice(0, 180)}`);
  }

  private async deleteDocByPath(docPath: string, idToken: string): Promise<void> {
    const resp = await fetch(`${this.firestoreDocsBase}/${docPath}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 404 || resp.ok) return;
    const txt = await resp.text().catch(() => '');
    throw new Error(`Firestore REST DELETE ${docPath} falló (${resp.status}): ${txt.slice(0, 180)}`);
  }

  private async listSubcollectionNames(
    parentPath: string,
    subcollectionId: string,
    idToken: string,
  ): Promise<string[]> {
    const names: string[] = [];
    let pageToken = '';
    while (true) {
      const url = new URL(`${this.firestoreDocsBase}/${parentPath}/${subcollectionId}`);
      url.searchParams.set('pageSize', '100');
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const resp = await fetch(url.toString(), {
        headers: { Authorization: `Bearer ${idToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (resp.status === 404) break;
      if (!resp.ok) {
        const txt = await resp.text().catch(() => '');
        throw new Error(
          `Firestore REST LIST ${parentPath}/${subcollectionId} falló (${resp.status}): ${txt.slice(0, 180)}`,
        );
      }
      const json = (await resp.json()) as {
        documents?: Array<{ name: string }>;
        nextPageToken?: string;
      };
      for (const d of json.documents || []) {
        if (d.name) names.push(d.name);
      }
      if (!json.nextPageToken) break;
      pageToken = json.nextPageToken;
    }
    return names;
  }

  private async runCollectionEqualsQuery(
    collectionId: string,
    fieldPath: string,
    uid: string,
    idToken: string,
    limit = 200,
  ): Promise<Array<{ name: string; fields?: Record<string, { stringValue?: string }> }>> {
    const resp = await fetch(`${this.firestoreDocsBase}:runQuery`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        structuredQuery: {
          from: [{ collectionId }],
          where: {
            fieldFilter: {
              field: { fieldPath },
              op: 'EQUAL',
              value: { stringValue: uid },
            },
          },
          limit,
        },
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Firestore REST QUERY ${collectionId} falló (${resp.status}): ${txt.slice(0, 180)}`);
    }
    const rows = (await resp.json()) as Array<{
      document?: { name: string; fields?: Record<string, { stringValue?: string }> };
    }>;
    return rows.map((r) => r.document).filter((d): d is NonNullable<typeof d> => Boolean(d?.name));
  }

  public async discoverUserResources(uid: string, idToken: string): Promise<{
    username?: string;
    storagePaths: string[];
  }> {
    const storagePaths: string[] = [];
    let username: string | undefined;
    try {
      const userDoc = await this.getDocByPath(`users/${uid}`, idToken);
      if (userDoc.exists && userDoc.fields) {
        const u = userDoc.fields.username?.stringValue;
        if (u) username = u.trim().toLowerCase();
        const photoUrl = userDoc.fields.photoUrl?.stringValue;
        const p = extractStoragePathFromUrl(photoUrl, this.storageBucket);
        if (p) storagePaths.push(p);
      }
    } catch {
      // Non-fatal discovery failure
    }
    try {
      const videos = await this.runCollectionEqualsQuery('videos', 'ownerId', uid, idToken, 200);
      for (const v of videos) {
        const sp = v.fields?.storagePath?.stringValue;
        if (sp) storagePaths.push(sp.replace(/^\/+/, ''));
        const mediaUrl = v.fields?.mediaUrl?.stringValue;
        const extracted = extractStoragePathFromUrl(mediaUrl, this.storageBucket);
        if (extracted) storagePaths.push(extracted);
      }
    } catch {
      // Non-fatal discovery failure
    }
    return { username, storagePaths: Array.from(new Set(storagePaths.filter(Boolean))) };
  }

  public async deleteFirestoreUsername(
    username: string,
    uid: string,
    idToken: string,
  ): Promise<void> {
    const clean = username.trim().toLowerCase();
    if (!clean) return;
    const existing = await this.getDocByPath(`usernames/${clean}`, idToken);
    if (!existing.exists) return;
    if (existing.fields?.uid?.stringValue && existing.fields.uid.stringValue !== uid) {
      return;
    }
    await this.deleteDocByPath(`usernames/${clean}`, idToken);
    const check = await this.getDocByPath(`usernames/${clean}`, idToken);
    if (check.exists) {
      throw new Error(`El identificador usernames/${clean} aún existe en Firestore.`);
    }
  }

  public async deleteFirestoreNotifications(uid: string, idToken: string): Promise<void> {
    while (true) {
      const docs = await this.runCollectionEqualsQuery('notifications', 'userId', uid, idToken, 100);
      if (docs.length === 0) break;
      for (const d of docs) {
        await this.deleteDocByResourceName(d.name, idToken);
      }
      if (docs.length < 100) break;
    }
    const subNames = await this.listSubcollectionNames(`users/${uid}`, 'notifications', idToken);
    for (const name of subNames) {
      await this.deleteDocByResourceName(name, idToken);
    }
    const [remainingRoot, remainingSub] = await Promise.all([
      this.runCollectionEqualsQuery('notifications', 'userId', uid, idToken, 1),
      this.listSubcollectionNames(`users/${uid}`, 'notifications', idToken),
    ]);
    if (remainingRoot.length > 0 || remainingSub.length > 0) {
      throw new Error(`Aún existen notificaciones en Firestore para ${uid}.`);
    }
  }

  private async getDocFullByPath(
    docPath: string,
    idToken: string,
  ): Promise<{ exists: boolean; name?: string; fields?: Record<string, { stringValue?: string; integerValue?: string }> }> {
    const resp = await fetch(`${this.firestoreDocsBase}/${docPath}`, {
      headers: { Authorization: `Bearer ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (resp.status === 404) return { exists: false };
    if (!resp.ok) {
      const txt = await resp.text().catch(() => '');
      throw new Error(`Firestore REST GET ${docPath} falló (${resp.status}): ${txt.slice(0, 180)}`);
    }
    const json = (await resp.json()) as {
      name?: string;
      fields?: Record<string, { stringValue?: string; integerValue?: string }>;
    };
    return { exists: true, name: json.name, fields: json.fields };
  }

  public async unfollowTargetAndDecrementCount(
    followerUid: string,
    targetUid: string,
    idToken: string,
  ): Promise<void> {
    if (!targetUid || !followerUid || targetUid === followerUid) return;
    const followerEdgePath = `users/${targetUid}/followers/${followerUid}`;
    const edgeDoc = await this.getDocFullByPath(followerEdgePath, idToken);
    if (!edgeDoc.exists) return;

    const targetUserDoc = await this.getDocFullByPath(`users/${targetUid}`, idToken);
    if (!targetUserDoc.exists) return;

    const currentCount = Number(targetUserDoc.fields?.followersCount?.integerValue || '0');
    const nextCount = Math.max(0, currentCount - 1);
    const dbPrefix = `projects/${this.projectId}/databases/${this.firestoreDatabaseId}/documents`;

    const resp = await fetch(`${this.firestoreDocsBase}:commit`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${idToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        writes: [
          {
            delete: edgeDoc.name || `${dbPrefix}/${followerEdgePath}`,
          },
          {
            update: {
              name: targetUserDoc.name || `${dbPrefix}/users/${targetUid}`,
              fields: {
                ...(targetUserDoc.fields || {}),
                followersCount: { integerValue: String(nextCount) },
              },
            },
            updateMask: { fieldPaths: ['followersCount', 'updatedAt'] },
            updateTransforms: [
              { fieldPath: 'updatedAt', setToServerValue: 'REQUEST_TIME' },
            ],
          },
        ],
      }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!resp.ok && resp.status !== 404) {
      const txt = await resp.text().catch(() => '');
      throw new Error(
        `Firestore REST COMMIT unfollow users/${targetUid}/followers/${followerUid} falló (${resp.status}): ${txt.slice(0, 180)}`,
      );
    }
  }

  public async deleteFirestoreUserTree(
    uid: string,
    idToken: string,
    knownUsername?: string,
    knownFollowingTargetUids?: string[],
  ): Promise<void> {
    const userDoc = await this.getDocByPath(`users/${uid}`, idToken);
    const uname = knownUsername || userDoc.fields?.username?.stringValue;
    if (uname) {
      await this.deleteFirestoreUsername(uname, uid, idToken);
    }

    for (const targetUid of Array.from(new Set(knownFollowingTargetUids || []))) {
      await this.unfollowTargetAndDecrementCount(uid, targetUid, idToken);
    }

    const privateNames = await this.listSubcollectionNames(`users/${uid}`, 'private', idToken);
    for (const name of privateNames) {
      await this.deleteDocByResourceName(name, idToken);
    }

    const subNotifNames = await this.listSubcollectionNames(`users/${uid}`, 'notifications', idToken);
    for (const name of subNotifNames) {
      await this.deleteDocByResourceName(name, idToken);
    }

    const followerNames = await this.listSubcollectionNames(`users/${uid}`, 'followers', idToken);
    for (const name of followerNames) {
      await this.deleteDocByResourceName(name, idToken);
    }

    while (true) {
      const videoDocs = await this.runCollectionEqualsQuery('videos', 'ownerId', uid, idToken, 100);
      if (videoDocs.length === 0) break;
      for (const d of videoDocs) {
        await this.deleteDocByResourceName(d.name, idToken);
      }
      if (videoDocs.length < 100) break;
    }

    if (userDoc.exists) {
      await this.deleteDocByPath(`users/${uid}`, idToken);
    }

    const [checkUser, checkPriv, checkFollowers, checkVideos] = await Promise.all([
      this.getDocByPath(`users/${uid}`, idToken),
      this.listSubcollectionNames(`users/${uid}`, 'private', idToken),
      this.listSubcollectionNames(`users/${uid}`, 'followers', idToken),
      this.runCollectionEqualsQuery('videos', 'ownerId', uid, idToken, 1),
    ]);
    if (
      checkUser.exists ||
      checkPriv.length > 0 ||
      checkFollowers.length > 0 ||
      checkVideos.length > 0
    ) {
      throw new Error(`Aún existen documentos en Firestore para users/${uid}.`);
    }
  }

  public async deleteStorageObject(storagePath: string, idToken: string): Promise<void> {
    const cleanPath = storagePath.replace(/^\/+/, '');
    if (!cleanPath) return;
    const objectUrl = `${this.storageApiRoot}/b/${encodeURIComponent(
      this.storageBucket,
    )}/o/${encodeURIComponent(cleanPath)}`;
    const delResp = await fetch(objectUrl, {
      method: 'DELETE',
      headers: { Authorization: `Firebase ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!delResp.ok && delResp.status !== 404) {
      const txt = await delResp.text().catch(() => '');
      throw new Error(`Storage REST DELETE ${cleanPath} falló (${delResp.status}): ${txt.slice(0, 180)}`);
    }
    const checkResp = await fetch(objectUrl, {
      method: 'GET',
      headers: { Authorization: `Firebase ${idToken}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (checkResp.status !== 404) {
      throw new Error(`Verificación post-eliminación fallida en Storage REST: ${cleanPath} aún existe.`);
    }
  }

  public async deleteAuthUserAndVerify(uid: string, idToken: string): Promise<void> {
    const delResp = await fetch(
      `${this.identityToolkitBase}/accounts:delete?key=${encodeURIComponent(this.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (!delResp.ok) {
      const errText = await delResp.text().catch(() => '');
      if (!errText.includes('USER_NOT_FOUND')) {
        throw new Error(`Firebase Auth accounts:delete falló (${delResp.status}): ${errText.slice(0, 180)}`);
      }
    }

    const lookupResp = await fetch(
      `${this.identityToolkitBase}/accounts:lookup?key=${encodeURIComponent(this.apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        signal: AbortSignal.timeout(10_000),
      },
    );
    if (lookupResp.ok) {
      const data = (await lookupResp.json()) as { users?: Array<{ localId?: string }> };
      if (data.users?.some((u) => u.localId === uid)) {
        throw new Error(`El usuario ${uid} aún existe en Firebase Authentication tras accounts:delete.`);
      }
    }
  }
}


export function extractStoragePathFromUrl(mediaUrl: string | undefined, bucketName: string): string | undefined {
  if (!mediaUrl) return undefined;
  const trimmed = mediaUrl.trim();
  const fbPrefix = `https://firebasestorage.googleapis.com/v0/b/${bucketName}/o/`;
  if (trimmed.startsWith(fbPrefix)) {
    const rest = trimmed.slice(fbPrefix.length).split('?')[0] || '';
    try {
      return decodeURIComponent(rest).replace(/^\/+/, '') || undefined;
    } catch {
      return undefined;
    }
  }
  const gcsPrefix = `https://storage.googleapis.com/${bucketName}/`;
  if (trimmed.startsWith(gcsPrefix)) {
    const rest = trimmed.slice(gcsPrefix.length).split('?')[0] || '';
    try {
      return decodeURIComponent(rest).replace(/^\/+/, '') || undefined;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function resolveLocalMediaPath(uploadsDir: string, mediaUrl?: string): string | null {
  if (!mediaUrl || !mediaUrl.startsWith('/api/media/')) return null;
  try {
    const rawName = decodeURIComponent(mediaUrl.slice('/api/media/'.length));
    const safeName = path.basename(rawName);
    const resolved = path.resolve(uploadsDir, safeName);
    if (resolved.startsWith(uploadsDir + path.sep)) {
      return resolved;
    }
  } catch {
    // Ignore malformed URLs
  }
  return null;
}

export function purgeLocalMediaFileSafe(uploadsDir: string, mediaUrl?: string): {
  deletedLocal: boolean;
  absent: boolean;
} {
  const localPath = resolveLocalMediaPath(uploadsDir, mediaUrl);
  if (!localPath) {
    return { deletedLocal: false, absent: true };
  }
  try {
    if (fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
      return { deletedLocal: true, absent: !fs.existsSync(localPath) };
    }
    return { deletedLocal: false, absent: true };
  } catch {
    return { deletedLocal: false, absent: !fs.existsSync(localPath) };
  }
}

export function computeBackoffDelayMs(attemptNumber: number): number {
  const clampedAttempt = Math.max(1, attemptNumber);
  return Math.min(30 * 60 * 1000, 15_000 * Math.pow(2, clampedAttempt - 1));
}

export function isSafeStorageObjectPath(storagePath: string): boolean {
  const clean = String(storagePath || '').trim().replace(/^\/+/, '');
  if (!clean) return false;
  if (clean.includes('..') || clean.includes('\\') || clean.includes('\0')) return false;
  return /^[a-zA-Z0-9._\-/]+$/.test(clean);
}

export function inferDeletionProviderAndBucket(
  storageAdapter: StorageObjectAdapter,
  storagePath: string | undefined,
  mediaUrl: string | undefined,
  defaultBucket: string,
  providerHint?: string,
  bucketHint?: string,
): { provider: 'supabase' | 'firebase' | 'local'; bucket?: string } {
  if (storageAdapter instanceof CompositeStorageAdapter) {
    return storageAdapter.resolveProviderAndBucket(storagePath, mediaUrl, providerHint, bucketHint);
  }
  if (storageAdapter instanceof SupabaseStorageAdapter) {
    return {
      provider: 'supabase',
      bucket: bucketHint || storageAdapter.bucketName || defaultBucket,
    };
  }
  const clean = String(storagePath || '').replace(/^\/+/, '');
  if (providerHint === 'local' || (!clean && mediaUrl?.startsWith('/api/media/'))) {
    return { provider: 'local', bucket: 'local' };
  }
  if (providerHint === 'supabase' || clean.startsWith('users/') || clean.startsWith('admin/') || clean.startsWith('avatars/')) {
    return {
      provider: 'supabase',
      bucket: bucketHint || (clean.startsWith('avatars/') ? DEFAULT_SUPABASE_AVATAR_BUCKET : defaultBucket),
    };
  }
  return { provider: 'firebase', bucket: bucketHint || defaultBucket };
}

export async function processSingleDeletionItem(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  uploadsDir: string,
  bucketName: string,
  item: VideoDeletionQueueRecord,
  nowMs = Date.now(),
  context?: {
    restCleaner?: UserScopedFirebaseRestCleaner;
    userIdToken?: string;
    identityAdapter?: AccountIdentityAdapter;
  },
): Promise<{
  verifiedDeleted: boolean;
  retrying: boolean;
  permanentFailure: boolean;
  bytesFreed?: number;
  error?: string;
}> {
  const attemptNumber = item.attempts + 1;
  const resolvedStoragePath =
    item.storagePath || extractStoragePathFromUrl(item.mediaUrl, bucketName);

  try {
    // 1. Path traversal & cross-user ownership safety guard
    if (resolvedStoragePath && !isSafeStorageObjectPath(resolvedStoragePath)) {
      throw new Error(`Ruta de almacenamiento insegura o inválida: ${resolvedStoragePath.slice(0, 120)}`);
    }
    if (
      resolvedStoragePath &&
      item.ownerId &&
      resolvedStoragePath.startsWith('users/') &&
      !resolvedStoragePath.startsWith(`users/${item.ownerId}/`)
    ) {
      throw new Error(
        `Operación rechazada: la ruta ${resolvedStoragePath} no pertenece al propietario ${item.ownerId}.`,
      );
    }

    // 2. Protection guard: never delete 'saved' library items, active/unended videos, active uploads, or shared references
    const isSyntheticTarget =
      item.videoId.startsWith('orphan_') ||
      item.videoId.startsWith('avatar_') ||
      item.videoId.startsWith('replaced_') ||
      item.videoId.startsWith('resv_');

    if (!isSyntheticTarget) {
      const video = db.getVideoById(item.videoId);
      if (video) {
        if (video.status === 'saved') {
          throw new Error(`Video protegido (${video.videoId}): pertenece a la biblioteca guardada.`);
        }
        if (item.reason === 'broadcast_finished') {
          const slot =
            video.cycleId && video.segmentNumber >= 1
              ? buildSlotDefinition(video.cycleId, video.segmentNumber)
              : null;
          const effectiveEndMs = video.endEpochMs || slot?.endEpochMs || 0;
          if (
            (effectiveEndMs > 0 && effectiveEndMs > nowMs) ||
            ((video.status === 'scheduled' || video.status === 'approved' || video.status === 'pending_broadcast') &&
              effectiveEndMs === 0)
          ) {
            throw new Error(
              `Video protegido (${video.videoId}): turno aún pendiente o en transmisión.`,
            );
          }
        }
      }
    }

    // Check active upload sessions / preparation files (< 6h) so ongoing transfers are never deleted prematurely
    const localPath = resolveLocalMediaPath(uploadsDir, item.mediaUrl);
    const activeUploadPaths = db.getActiveUploadSessionPaths(6 * 60 * 60 * 1000, nowMs);
    const activePrepPaths = db.getActivePreparationPaths(6 * 60 * 60 * 1000);
    if (localPath) {
      const resolvedLocal = path.resolve(localPath);
      if (activeUploadPaths.has(resolvedLocal) || activePrepPaths.has(resolvedLocal)) {
        throw new Error(`Archivo temporal protegido: pertenece a una subida o compresión en curso.`);
      }
    }

    // Never delete physical file if another non-terminal/saved video or active reservation still points to it
    const otherReferencingVideo = db
      .getAllVideos(2500)
      .find(
        (v) =>
          v.videoId !== item.videoId &&
          v.status !== 'cancelled' &&
          v.status !== 'rejected' &&
          v.status !== 'expired' &&
          v.status !== 'broadcasted' &&
          ((resolvedStoragePath && (v.supabasePath === resolvedStoragePath || v.storagePath === resolvedStoragePath)) ||
            (item.mediaUrl && !item.mediaUrl.startsWith('https://storage.googleapis.com/') && v.mediaUrl === item.mediaUrl)),
      );
    if (otherReferencingVideo) {
      throw new Error(
        `Archivo compartido protegido: referenciado por video activo ${otherReferencingVideo.videoId}.`,
      );
    }

    // 3. Measure real bytes before physical deletion
    let measuredBytesFreed = 0;
    if (localPath && fs.existsSync(localPath)) {
      try {
        measuredBytesFreed += fs.statSync(localPath).size;
      } catch {
        // Ignore stat error
      }
    }

    const providerCtx = inferDeletionProviderAndBucket(
      storageAdapter,
      resolvedStoragePath,
      item.mediaUrl,
      bucketName,
      item.storageProvider,
      item.bucket,
    );

    if (resolvedStoragePath) {
      try {
        const meta =
          storageAdapter instanceof CompositeStorageAdapter
            ? await storageAdapter.getObjectMetadata(
                resolvedStoragePath,
                providerCtx.provider,
                providerCtx.bucket,
              )
            : storageAdapter.getObjectMetadata
            ? await storageAdapter.getObjectMetadata(resolvedStoragePath)
            : null;
        if (meta && Number.isFinite(meta.sizeBytes) && meta.sizeBytes > 0) {
          measuredBytesFreed = Math.max(measuredBytesFreed, meta.sizeBytes);
        }
      } catch {
        // Metadata probe best-effort; deletion still proceeds below
      }
    }

    // 4. Delete local file and verify absence
    if (localPath) {
      db.deleteAvatarBlob(path.basename(localPath));
    }
    if (localPath && fs.existsSync(localPath)) {
      fs.unlinkSync(localPath);
    }
    if (localPath && fs.existsSync(localPath)) {
      throw new Error(`El archivo local aún existe tras unlink (${path.basename(localPath)}).`);
    }

    // 5. Delete remote object from authoritative provider (Supabase / Firebase) and verify absence
    if (resolvedStoragePath) {
      try {
        if (storageAdapter instanceof CompositeStorageAdapter) {
          await storageAdapter.deleteObject(
            resolvedStoragePath,
            providerCtx.provider,
            providerCtx.bucket,
          );
          const stillExists = await storageAdapter.objectExists(
            resolvedStoragePath,
            providerCtx.provider,
            providerCtx.bucket,
          );
          if (stillExists) {
            throw new Error(
              `Verificación post-eliminación fallida: ${resolvedStoragePath} aún existe en ${providerCtx.provider} (${providerCtx.bucket || bucketName}).`,
            );
          }
        } else {
          await storageAdapter.deleteObject(resolvedStoragePath);
          const stillExists = await storageAdapter.objectExists(resolvedStoragePath);
          if (stillExists) {
            throw new Error(
              `Verificación post-eliminación fallida: ${resolvedStoragePath} aún existe en Storage.`,
            );
          }
        }
      } catch (err) {
        if (
          context?.restCleaner &&
          context?.userIdToken &&
          storageAdapter instanceof FirebaseAdminStorageAdapter &&
          isIamOrPermissionError(err)
        ) {
          await context.restCleaner.deleteStorageObject(resolvedStoragePath, context.userIdToken);
        } else {
          throw err;
        }
      }
    }

    const nowIso = new Date(nowMs).toISOString();
    let firestoreSyncAction: {
      videoId: string;
      reservationId?: string;
      cycleId?: string;
      segmentNumber?: number;
      mode: 'broadcasted_admin' | 'delete';
    } | null = null;

    db.transaction(() => {
      db.markVideoDeletionVerified(item.id, attemptNumber, measuredBytesFreed);
      if (
        !item.videoId.startsWith('orphan_') &&
        !item.videoId.startsWith('avatar_') &&
        !item.videoId.startsWith('replaced_')
      ) {
        const video = db.getVideoById(item.videoId);
        if (video) {
          if (video.isAdminManaged && item.reason === 'broadcast_finished') {
            db.upsertVideo({
              ...video,
              status: 'broadcasted',
              mediaUrl: '',
              storagePath: undefined,
              supabasePath: undefined,
              updatedAt: nowIso,
            });
            firestoreSyncAction = {
              videoId: video.videoId,
              reservationId: video.reservationId || item.reservationId,
              cycleId: video.cycleId,
              segmentNumber: video.segmentNumber,
              mode: 'broadcasted_admin',
            };
          } else {
            db.deleteVideoById(item.videoId);
            firestoreSyncAction = {
              videoId: video.videoId,
              reservationId: video.reservationId || item.reservationId,
              cycleId: video.cycleId,
              segmentNumber: video.segmentNumber,
              mode: 'delete',
            };
          }
        }
        // Physical immediate deletion of comments & reports for the finished/deleted video
        db.purgeCommentsForVideo(item.videoId);
      }
      db.insertVideoDeletionLog({
        id: `vdlog_${crypto.randomUUID()}`,
        queueId: item.id,
        videoId: item.videoId,
        storagePath: resolvedStoragePath,
        mediaUrl: item.mediaUrl,
        reason: item.reason,
        attemptNumber,
        outcome: 'deleted_verified',
        createdAt: nowIso,
      });
      db.appendActivityLog(
        'system:auto-cleanup',
        'cleanup@telltv',
        `video_deleted_${item.reason}`,
        'video',
        item.videoId,
        `Eliminación verificada (${providerCtx.provider}:${resolvedStoragePath || item.mediaUrl}, ${measuredBytesFreed} bytes) en intento #${attemptNumber}`,
      );
    });

    if (firestoreSyncAction && context?.identityAdapter?.markFirestoreVideoBroadcastedOrDeleted) {
      await context.identityAdapter
        .markFirestoreVideoBroadcastedOrDeleted(firestoreSyncAction)
        .catch(() => {});
    }
    if (
      !item.videoId.startsWith('orphan_') &&
      !item.videoId.startsWith('avatar_') &&
      !item.videoId.startsWith('replaced_') &&
      context?.identityAdapter?.deleteFirestoreCommentsForVideo
    ) {
      await context.identityAdapter.deleteFirestoreCommentsForVideo(item.videoId).catch(() => {});
    }

    return {
      verifiedDeleted: true,
      retrying: false,
      permanentFailure: false,
      bytesFreed: measuredBytesFreed,
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Error eliminando video temporal.';
    const isSecurityRejection =
      errMsg.startsWith('Ruta de almacenamiento insegura') ||
      errMsg.startsWith('Operación rechazada:');
    const permanent = isSecurityRejection || attemptNumber >= item.maxAttempts;
    const nextRetryAtMs = permanent ? nowMs : nowMs + computeBackoffDelayMs(attemptNumber);
    const nowIso = new Date(nowMs).toISOString();

    db.transaction(() => {
      db.scheduleVideoDeletionRetry(item.id, attemptNumber, nextRetryAtMs, errMsg, permanent);
      db.insertVideoDeletionLog({
        id: `vdlog_${crypto.randomUUID()}`,
        queueId: item.id,
        videoId: item.videoId,
        storagePath: resolvedStoragePath,
        mediaUrl: item.mediaUrl,
        reason: item.reason,
        attemptNumber,
        outcome: permanent ? 'failed_permanent' : 'retry_scheduled',
        errorMessage: errMsg,
        createdAt: nowIso,
      });
      db.appendActivityLog(
        'system:auto-cleanup',
        'cleanup@telltv',
        permanent ? 'video_deletion_failed_permanent' : 'video_deletion_retry_scheduled',
        'video',
        item.videoId,
        `Intento #${attemptNumber} fallido (${item.reason}): ${errMsg.slice(0, 180)}`,
      );
    });

    return {
      verifiedDeleted: false,
      retrying: !permanent,
      permanentFailure: permanent,
      error: errMsg,
    };
  }
}

export async function enqueueAndProcessDeletion(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  uploadsDir: string,
  bucketName: string,
  params: {
    videoId: string;
    reservationId?: string;
    ownerId?: string;
    mediaUrl: string;
    storagePath?: string;
    storageProvider?: 'supabase' | 'firebase' | 'local';
    bucket?: string;
    reason: VideoDeletionReason;
    nowMs?: number;
  },
): Promise<{
  queueItem: VideoDeletionQueueRecord;
  verifiedDeleted: boolean;
  retrying: boolean;
  permanentFailure: boolean;
  bytesFreed?: number;
  error?: string;
}> {
  const storagePath = params.storagePath || extractStoragePathFromUrl(params.mediaUrl, bucketName);
  const providerInfo = inferDeletionProviderAndBucket(
    storageAdapter,
    storagePath,
    params.mediaUrl,
    bucketName,
    params.storageProvider,
    params.bucket,
  );
  const queueItem = db.enqueueVideoDeletion({
    videoId: params.videoId,
    reservationId: params.reservationId,
    ownerId: params.ownerId,
    mediaUrl: params.mediaUrl,
    storagePath,
    storageProvider: providerInfo.provider,
    bucket: providerInfo.bucket,
    reason: params.reason,
  });

  const outcome = await processSingleDeletionItem(
    db,
    storageAdapter,
    uploadsDir,
    bucketName,
    queueItem,
    params.nowMs ?? Date.now(),
  );
  return { queueItem, ...outcome };
}

export interface SweepOptions {
  nowMs?: number;
  graceMs?: number;
  orphanFileGraceMs?: number;
  partialGraceMs?: number;
  hlsGraceMs?: number;
  hlsTempCacheMaxBytes?: number;
  scanStorageOrphans?: boolean;
  identityAdapter?: AccountIdentityAdapter;
  workerId?: string;
  hasActiveP2pPeers?: (videoId: string) => boolean;
  onHlsCleaned?: (videoId: string, bytesFreed: number) => void;
}

export async function runVideoCleanupSweep(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  uploadsDir: string,
  bucketName: string,
  options: SweepOptions = {},
): Promise<{
  enqueuedCount: number;
  verifiedDeletedCount: number;
  retryingCount: number;
  permanentFailedCount: number;
  expiredReservationsCount: number;
  bytesFreed: number;
  hlsDirsCleaned: number;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const graceMs = options.graceMs ?? 2_000;
  const orphanFileGraceMs = options.orphanFileGraceMs ?? 30 * 60 * 1000;
  const partialGraceMs = options.partialGraceMs ?? 6 * 60 * 60 * 1000;
  const workerId = options.workerId || `sweep_${process.pid}`;

  let enqueuedCount = 0;
  let verifiedDeletedCount = 0;
  let retryingCount = 0;
  let permanentFailedCount = 0;
  let expiredReservationsCount = 0;
  let bytesFreed = 0;
  let hlsDirsCleaned = 0;

  try {
    // 0. Recover stale processing locks before discovering/claiming items
    db.recoverStaleDeletionLocks(120_000, nowMs);

    // 1. Broadcast-finished, rejected, cancelled, and SQLite-orphaned video rows
    const allVideos = db.getAllVideos(2500);
    for (const v of allVideos) {
      // Never auto-delete saved admin library videos or already-purged admin history records
      if (v.status === 'saved') continue;
      if (
        v.isAdminManaged &&
        (v.status === 'broadcasted' || v.status === 'cancelled' || v.status === 'expired') &&
        !v.mediaUrl &&
        !v.storagePath &&
        !v.supabasePath
      ) {
        continue;
      }

      const slot =
        v.cycleId && v.segmentNumber >= 1
          ? buildSlotDefinition(v.cycleId, v.segmentNumber)
          : null;
      const effectiveEndMs = v.endEpochMs || slot?.endEpochMs || 0;
      const isBroadcastFinished = effectiveEndMs > 0 && effectiveEndMs + graceMs <= nowMs;
      const linkedResv = v.reservationId ? db.getReservationById(v.reservationId) : null;

      let reason: VideoDeletionReason | null = null;
      if (isBroadcastFinished) {
        reason =
          v.status === 'pending_review' || v.status === 'uploading' || v.status === 'processing'
            ? 'reservation_expired'
            : 'broadcast_finished';
      } else if (v.status === 'rejected') {
        reason = 'moderation_rejected';
      } else if (v.status === 'cancelled') {
        reason = 'reservation_cancelled';
      } else if (v.status === 'expired' || v.status === 'broadcasted') {
        reason = v.status === 'broadcasted' ? 'broadcast_finished' : 'reservation_expired';
      } else if (
        (!v.isAdminManaged && !linkedResv) ||
        linkedResv?.status === 'cancelled' ||
        linkedResv?.status === 'rejected' ||
        linkedResv?.status === 'expired'
      ) {
        reason =
          linkedResv?.status === 'cancelled'
            ? 'reservation_cancelled'
            : linkedResv?.status === 'rejected'
            ? 'moderation_rejected'
            : 'orphan_detected';
      }

      if (!reason) continue;

      const resolvedStoragePath =
        v.supabasePath || v.storagePath || extractStoragePathFromUrl(v.mediaUrl, bucketName);
      const providerInfo = inferDeletionProviderAndBucket(
        storageAdapter,
        resolvedStoragePath,
        v.mediaUrl,
        bucketName,
        v.storageProvider,
      );
      db.transaction(() => {
        if (reason === 'broadcast_finished' && v.status !== 'broadcasted') {
          db.upsertVideo({ ...v, status: 'broadcasted', updatedAt: new Date(nowMs).toISOString() });
        } else if (reason === 'reservation_expired' && v.status !== 'expired') {
          db.upsertVideo({ ...v, status: 'expired', updatedAt: new Date(nowMs).toISOString() });
        }
        if (
          linkedResv &&
          linkedResv.status !== 'cancelled' &&
          linkedResv.status !== 'rejected' &&
          linkedResv.status !== 'expired' &&
          linkedResv.status !== 'broadcasted'
        ) {
          db.clearReservationMedia(
            linkedResv.reservationId,
            reason === 'broadcast_finished' ? 'broadcasted' : 'expired',
          );
        }
        const q = db.enqueueVideoDeletion({
          videoId: v.videoId,
          reservationId: v.reservationId,
          ownerId: v.ownerId,
          mediaUrl: v.mediaUrl,
          storagePath: resolvedStoragePath,
          storageProvider: providerInfo.provider,
          bucket: providerInfo.bucket,
          reason,
        });
        if (q.attempts === 0 && q.status === 'pending') {
          enqueuedCount += 1;
        }
      });
    }

    // 2. Reservations whose broadcast window ended without airing (never uploaded / never approved)
    const expiredOrBroadcastedReservations: ReservationRecord[] = [];
    const allReservations = db.getAllReservations(2500);
    for (const resv of allReservations) {
      if (
        resv.status !== 'reserved_pending_video' &&
        resv.status !== 'pending_review' &&
        resv.status !== 'scheduled' &&
        resv.status !== 'approved'
      ) {
        continue;
      }
      const slot = buildSlotDefinition(resv.cycleId, resv.segmentNumber);
      if (slot.endEpochMs + graceMs > nowMs) continue;

      const attachedVideos = db.getVideosByReservationId(resv.reservationId);
      const nextStatus: 'broadcasted' | 'expired' =
        resv.status === 'scheduled' || resv.status === 'approved' ? 'broadcasted' : 'expired';
      const delReason: VideoDeletionReason =
        nextStatus === 'broadcasted' ? 'broadcast_finished' : 'reservation_expired';

      db.transaction(() => {
        for (const vid of attachedVideos) {
          db.upsertVideo({ ...vid, status: nextStatus, updatedAt: new Date(nowMs).toISOString() });
          const sp = vid.supabasePath || vid.storagePath || extractStoragePathFromUrl(vid.mediaUrl, bucketName);
          const pi = inferDeletionProviderAndBucket(storageAdapter, sp, vid.mediaUrl, bucketName, vid.storageProvider);
          db.enqueueVideoDeletion({
            videoId: vid.videoId,
            reservationId: resv.reservationId,
            ownerId: resv.ownerId,
            mediaUrl: vid.mediaUrl,
            storagePath: sp,
            storageProvider: pi.provider,
            bucket: pi.bucket,
            reason: delReason,
          });
          enqueuedCount += 1;
        }
        if (resv.mediaUrl && attachedVideos.length === 0) {
          const sp = extractStoragePathFromUrl(resv.mediaUrl, bucketName);
          const pi = inferDeletionProviderAndBucket(storageAdapter, sp, resv.mediaUrl, bucketName);
          db.enqueueVideoDeletion({
            videoId: resv.videoId || `resv_${resv.reservationId}`,
            reservationId: resv.reservationId,
            ownerId: resv.ownerId,
            mediaUrl: resv.mediaUrl,
            storagePath: sp,
            storageProvider: pi.provider,
            bucket: pi.bucket,
            reason: delReason,
          });
          enqueuedCount += 1;
        }
        db.clearReservationMedia(resv.reservationId, nextStatus);
        expiredOrBroadcastedReservations.push({
          ...resv,
          status: nextStatus,
          mediaUrl: undefined,
          videoId: undefined,
          updatedAt: new Date(nowMs).toISOString(),
        });
        if (nextStatus === 'expired') {
          expiredReservationsCount += 1;
          db.appendActivityLog(
            'system:auto-cleanup',
            'cleanup@telltv',
            'reservation_expired_unused',
            'reservation',
            resv.reservationId,
            `Reserva expirada sin transmisión (Turno #${resv.segmentNumber} · ${resv.cycleId})`,
          );
        }
      });
    }

    for (const updatedResv of expiredOrBroadcastedReservations) {
      if (options.identityAdapter?.deleteFirestoreReservationAndSlot) {
        await options.identityAdapter
          .deleteFirestoreReservationAndSlot(
            updatedResv.reservationId,
            updatedResv.cycleId,
            updatedResv.segmentNumber,
          )
          .catch(() => {});
      } else if (options.identityAdapter?.syncFirestoreReservation) {
        await options.identityAdapter.syncFirestoreReservation(updatedResv).catch(() => {});
      }
    }

    // 3. Orphan local media files on disk & stale partials
    if (fs.existsSync(uploadsDir)) {
      const referencedUrls = new Set<string>();
      for (const v of db.getAllVideos(2500)) {
        if (v.mediaUrl) referencedUrls.add(v.mediaUrl);
        if (v.photoUrl) referencedUrls.add(v.photoUrl);
      }
      for (const r of db.getAllReservations(2500)) {
        if (r.mediaUrl) referencedUrls.add(r.mediaUrl);
        if (r.photoUrl) referencedUrls.add(r.photoUrl);
      }
      for (const u of db.getAllAuthEntries()) {
        if (u.photoUrl) referencedUrls.add(u.photoUrl);
      }
      const commentPhotoRows = db.db
        .prepare(
          "SELECT DISTINCT author_photo_url FROM comments WHERE status = 'active' AND author_photo_url IS NOT NULL AND author_photo_url != ''",
        )
        .all() as Array<{ author_photo_url: string }>;
      for (const row of commentPhotoRows) {
        if (row.author_photo_url) referencedUrls.add(row.author_photo_url);
      }
      for (const q of db.getVideoDeletionQueue(500)) {
        referencedUrls.add(q.mediaUrl);
      }

      const activeUploadPaths = db.getActiveUploadSessionPaths(partialGraceMs, nowMs);
      const entries = fs.readdirSync(uploadsDir);
      for (const name of entries) {
        if (name === 'partials' || name === 'hls') continue;
        const fullPath = path.resolve(uploadsDir, name);
        if (activeUploadPaths.has(fullPath)) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (!stat.isFile()) continue;
          const mediaUrl = `/api/media/${encodeURIComponent(name)}`;
          if (!referencedUrls.has(mediaUrl) && nowMs - stat.mtimeMs >= orphanFileGraceMs) {
            db.enqueueVideoDeletion({
              videoId: `orphan_local_${name}`,
              mediaUrl,
              storageProvider: 'local',
              bucket: 'local',
              reason: 'orphan_detected',
            });
            enqueuedCount += 1;
          }
        } catch {
          // Ignore individual stat issues
        }
      }

      const partialsDir = path.resolve(uploadsDir, 'partials');
      if (fs.existsSync(partialsDir)) {
        const protectedPartPaths = new Set<string>([
          ...db.getActivePreparationPaths(partialGraceMs),
          ...activeUploadPaths,
        ]);
        for (const name of fs.readdirSync(partialsDir)) {
          const fullPath = path.resolve(partialsDir, name);
          if (protectedPartPaths.has(fullPath)) continue;
          try {
            const stat = fs.statSync(fullPath);
            if (nowMs - stat.mtimeMs >= partialGraceMs) {
              fs.unlinkSync(fullPath);
            }
          } catch {
            // Ignore
          }
        }
      }
    }

    // 4. Optional Storage orphan scan (runs only when listObjects is supported & IAM permits)
    if (options.scanStorageOrphans && storageAdapter.listObjects) {
      const scanPrefixes = ['users/', 'videos/'];
      for (const prefix of scanPrefixes) {
        try {
          const objects = await storageAdapter.listObjects(prefix);
          const knownPaths = new Set<string>();
          for (const v of db.getAllVideos(2500)) {
            const p = v.supabasePath || v.storagePath || extractStoragePathFromUrl(v.mediaUrl, bucketName);
            if (p) knownPaths.add(p);
          }
          for (const q of db.getVideoDeletionQueue(500)) {
            if (q.storagePath) knownPaths.add(q.storagePath);
          }
          for (const obj of objects) {
            if (
              !knownPaths.has(obj.path) &&
              obj.updatedAtMs > 0 &&
              nowMs - obj.updatedAtMs >= orphanFileGraceMs
            ) {
              const pi = inferDeletionProviderAndBucket(storageAdapter, obj.path, undefined, bucketName);
              db.enqueueVideoDeletion({
                videoId: `orphan_storage_${crypto.createHash('sha1').update(obj.path).digest('hex').slice(0, 12)}`,
                mediaUrl:
                  pi.provider === 'supabase'
                    ? `supabase://${pi.bucket || bucketName}/${obj.path}`
                    : `https://storage.googleapis.com/${bucketName}/${obj.path}`,
                storagePath: obj.path,
                storageProvider: pi.provider,
                bucket: pi.bucket,
                reason: 'orphan_detected',
              });
              enqueuedCount += 1;
            }
          }
        } catch {
          // Storage listing requires IAM/service permissions; fail silently without crashing cleanup sweep
        }
      }
    }

    // 5. Atomically claim and execute due deletions + retries with physical verification
    const dueItems = db.claimNextDueVideoDeletions(workerId, nowMs, 100);
    for (const item of dueItems) {
      const outcome = await processSingleDeletionItem(
        db,
        storageAdapter,
        uploadsDir,
        bucketName,
        item,
        nowMs,
        { identityAdapter: options.identityAdapter },
      );
      if (outcome.verifiedDeleted) {
        verifiedDeletedCount += 1;
        bytesFreed += outcome.bytesFreed || 0;
      } else if (outcome.retrying) {
        retryingCount += 1;
      } else if (outcome.permanentFailure) {
        permanentFailedCount += 1;
      }
    }
    // 6. Temporal HLS manifests, segments (.ts), and FFmpeg HLS staging artifact cleanup
    const hlsRootDir = path.resolve(uploadsDir, 'hls');
    const hlsCleanupResult = cleanTemporalHlsBundles({
      hlsRootDir,
      nowMs,
      hlsGraceMs: options.hlsGraceMs ?? graceMs,
      maxCacheBytes: options.hlsTempCacheMaxBytes,
      getVideoRecord: (vidId) => {
        const rec = db.getVideoById(vidId);
        if (!rec) return null;
        const slot =
          rec.cycleId && rec.segmentNumber >= 1
            ? buildSlotDefinition(rec.cycleId, rec.segmentNumber)
            : null;
        return {
          status: rec.status,
          endEpochMs: rec.endEpochMs || slot?.endEpochMs,
        };
      },
      hasActivePeers: options.hasActiveP2pPeers,
      onCleaned: options.onHlsCleaned,
    });
    hlsDirsCleaned += hlsCleanupResult.cleanedDirs;
    bytesFreed += hlsCleanupResult.bytesFreed;
  } catch (err) {
    console.warn('Video cleanup sweep warning:', err);
  }

  return {
    enqueuedCount,
    verifiedDeletedCount,
    retryingCount,
    permanentFailedCount,
    expiredReservationsCount,
    bytesFreed,
    hlsDirsCleaned,
  };
}

export interface SystemDeletionContext {
  restCleaner?: UserScopedFirebaseRestCleaner;
  userIdToken?: string;
  knownUsername?: string;
  extraStoragePaths?: string[];
  knownFollowingTargetUids?: string[];
}

export async function processSingleSystemDeletionItem(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  identityAdapter: AccountIdentityAdapter,
  item: SystemDeletionQueueRecord,
  nowMs = Date.now(),
  context?: SystemDeletionContext,
): Promise<{ verifiedDeleted: boolean; retrying: boolean; permanentFailure: boolean; error?: string }> {
  const attemptNumber = item.attempts + 1;
  const canUseUserRestFallback = Boolean(
    context?.restCleaner &&
      context?.userIdToken &&
      (identityAdapter instanceof FirebaseAdminIdentityAdapter ||
        storageAdapter instanceof FirebaseAdminStorageAdapter),
  );

  try {
    switch (item.targetSystem) {
      case 'firebase_auth': {
        try {
          await identityAdapter.deleteAuthUser(item.uid);
          const stillExists = await identityAdapter.authUserExists(item.uid);
          if (stillExists) {
            throw new Error(`El usuario ${item.uid} aún existe en Firebase Authentication.`);
          }
        } catch (err) {
          if (
            canUseUserRestFallback &&
            identityAdapter instanceof FirebaseAdminIdentityAdapter &&
            isIamOrPermissionError(err)
          ) {
            await context!.restCleaner!.deleteAuthUserAndVerify(item.uid, context!.userIdToken!);
          } else {
            throw err;
          }
        }
        break;
      }
      case 'firestore_user':
      case 'firestore_private': {
        try {
          await identityAdapter.deleteFirestoreUserTree(
            item.uid,
            context?.knownUsername,
            context?.knownFollowingTargetUids,
          );
          const stillExists = await identityAdapter.firestoreUserExists(item.uid);
          if (stillExists) {
            throw new Error(`Aún existen documentos en Firestore para users/${item.uid}.`);
          }
        } catch (err) {
          if (
            canUseUserRestFallback &&
            identityAdapter instanceof FirebaseAdminIdentityAdapter &&
            isIamOrPermissionError(err)
          ) {
            await context!.restCleaner!.deleteFirestoreUserTree(
              item.uid,
              context!.userIdToken!,
              context?.knownUsername,
              context?.knownFollowingTargetUids,
            );
          } else {
            throw err;
          }
        }
        break;
      }
      case 'firestore_username': {
        try {
          await identityAdapter.deleteFirestoreUsername(item.targetRef, item.uid);
          const stillExists = await identityAdapter.firestoreUsernameExists(item.targetRef, item.uid);
          if (stillExists) {
            throw new Error(`El identificador usernames/${item.targetRef} aún existe en Firestore.`);
          }
        } catch (err) {
          if (
            canUseUserRestFallback &&
            identityAdapter instanceof FirebaseAdminIdentityAdapter &&
            isIamOrPermissionError(err)
          ) {
            await context!.restCleaner!.deleteFirestoreUsername(
              item.targetRef,
              item.uid,
              context!.userIdToken!,
            );
          } else {
            throw err;
          }
        }
        break;
      }
      case 'firestore_notifications': {
        try {
          if (identityAdapter.deleteFirestoreNotifications) {
            await identityAdapter.deleteFirestoreNotifications(item.uid);
          }
          if (identityAdapter.firestoreNotificationsExist) {
            const stillExists = await identityAdapter.firestoreNotificationsExist(item.uid);
            if (stillExists) {
              throw new Error(`Aún existen notificaciones en Firestore para ${item.uid}.`);
            }
          }
        } catch (err) {
          if (
            canUseUserRestFallback &&
            identityAdapter instanceof FirebaseAdminIdentityAdapter &&
            isIamOrPermissionError(err)
          ) {
            await context!.restCleaner!.deleteFirestoreNotifications(item.uid, context!.userIdToken!);
          } else {
            throw err;
          }
        }
        break;
      }
      case 'firebase_storage': {
        const target = item.targetRef.replace(/^\/+/, '');
        if (target.endsWith('/')) {
          try {
            if (storageAdapter.listObjects) {
              const objs = await storageAdapter.listObjects(target);
              for (const obj of objs) {
                await storageAdapter.deleteObject(obj.path);
              }
              const remaining = await storageAdapter.listObjects(target);
              if (remaining.length > 0) {
                throw new Error(
                  `Quedan ${remaining.length} archivo(s) en Firebase Storage bajo ${target}.`,
                );
              }
            }
          } catch (err) {
            if (
              canUseUserRestFallback &&
              storageAdapter instanceof FirebaseAdminStorageAdapter &&
              isIamOrPermissionError(err)
            ) {
              const matchingPaths = (context?.extraStoragePaths || []).filter((p) =>
                p.replace(/^\/+/, '').startsWith(target),
              );
              for (const p of matchingPaths) {
                await context!.restCleaner!.deleteStorageObject(p, context!.userIdToken!);
              }
            } else {
              throw err;
            }
          }
        } else if (target) {
          try {
            await storageAdapter.deleteObject(target);
            const stillExists = await storageAdapter.objectExists(target);
            if (stillExists) {
              throw new Error(`El objeto ${target} aún existe en Firebase Storage.`);
            }
          } catch (err) {
            if (
              canUseUserRestFallback &&
              storageAdapter instanceof FirebaseAdminStorageAdapter &&
              isIamOrPermissionError(err)
            ) {
              await context!.restCleaner!.deleteStorageObject(target, context!.userIdToken!);
            } else {
              throw err;
            }
          }
        }
        break;
      }
      case 'supabase_storage': {
        const target = item.targetRef.replace(/^\/+/, '');
        if (!target) break;
        if (
          target.startsWith('avatars/') &&
          storageAdapter instanceof CompositeStorageAdapter &&
          !storageAdapter.avatarSupabaseAdapter
        ) {
          throw new Error(`Bucket de perfiles Supabase no disponible para eliminar ${target}.`);
        }
        if (target.endsWith('/')) {
          if (storageAdapter.listObjects) {
            const objs = await storageAdapter.listObjects(target);
            for (const obj of objs) {
              await storageAdapter.deleteObject(obj.path);
            }
            const remaining = await storageAdapter.listObjects(target);
            if (remaining.length > 0) {
              throw new Error(
                `Quedan ${remaining.length} archivo(s) en Supabase Storage bajo ${target}.`,
              );
            }
          }
        } else {
          await storageAdapter.deleteObject(target);
          const stillExists = await storageAdapter.objectExists(target);
          if (stillExists) {
            throw new Error(`El objeto ${target} aún existe en Supabase Storage.`);
          }
        }
        break;
      }
      case 'local_media': {
        if (item.targetRef && fs.existsSync(item.targetRef)) {
          fs.unlinkSync(item.targetRef);
          if (fs.existsSync(item.targetRef)) {
            throw new Error(`No se pudo eliminar el archivo local ${path.basename(item.targetRef)}.`);
          }
        }
        break;
      }
      case 'sqlite_personal': {
        // SQLite personal records are purged atomically on request.
        break;
      }
    }

    db.markSystemDeletionVerified(item.id, attemptNumber);
    return { verifiedDeleted: true, retrying: false, permanentFailure: false };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : 'Error sincronizando eliminación externa.';
    const permanent = attemptNumber >= item.maxAttempts;
    const nextRetryAtMs = permanent ? nowMs : nowMs + computeBackoffDelayMs(attemptNumber);
    db.scheduleSystemDeletionRetry(item.id, attemptNumber, nextRetryAtMs, errMsg, permanent);
    return {
      verifiedDeleted: false,
      retrying: !permanent,
      permanentFailure: permanent,
      error: errMsg,
    };
  }
}

export function reconcileDeletedAccountStatus(
  db: TellTvDb,
  uid: string,
  nowMs = Date.now(),
): {
  status: 'in_progress' | 'partial_retrying' | 'completed';
  fullyDeleted: boolean;
  pendingSystems: string[];
  steps: Record<string, string>;
} {
  const sysItems = db.getSystemDeletionQueueByUid(uid);
  const vidItems = db.getVideoDeletionQueue(500).filter((v) => v.ownerId === uid);
  const existing = db.getDeletedAccount(uid);
  const steps: Record<string, string> = { ...(existing?.steps || {}), sqlite_personal: 'completed' };
  const pendingSystems: string[] = [];
  let latestError: string | undefined;

  const seenKeys = new Set<string>();
  for (const item of sysItems) {
    const key =
      item.targetSystem === 'firestore_username'
        ? `firestore_username:${item.targetRef}`
        : item.targetSystem === 'supabase_storage' && item.targetRef.startsWith('avatars/')
        ? 'supabase_avatars'
        : item.targetSystem;
    if (item.status === 'verified_deleted') {
      if (!seenKeys.has(key) || !steps[key] || steps[key] === 'pending' || steps[key] === 'completed') {
        steps[key] = 'completed';
      }
    } else {
      steps[key] = item.status;
      pendingSystems.push(key);
      if (item.lastError) latestError = item.lastError;
    }
    seenKeys.add(key);
  }
  for (const v of vidItems) {
    if (v.status !== 'verified_deleted') {
      pendingSystems.push(`video:${v.videoId}`);
      if (v.lastError) latestError = v.lastError;
    }
  }

  const nextStatus = pendingSystems.length === 0 ? 'completed' : 'partial_retrying';
  const nowIso = new Date(nowMs).toISOString();
  if (existing) {
    db.updateDeletedAccountProgress(uid, {
      status: nextStatus,
      steps,
      attempts: (existing.attempts || 0) + 1,
      nextRetryAtMs: pendingSystems.length === 0 ? 0 : nowMs + 15_000,
      lastError: pendingSystems.length === 0 ? null : latestError || 'Pendiente de sincronización externa.',
      completedAt: pendingSystems.length === 0 ? nowIso : null,
    });
  }

  return {
    status: nextStatus,
    fullyDeleted: pendingSystems.length === 0,
    pendingSystems: Array.from(new Set(pendingSystems)),
    steps,
  };
}

export async function runSystemAndRetentionSweep(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  identityAdapter: AccountIdentityAdapter,
  uploadsDir: string,
  bucketName: string,
  options: SweepOptions & { runRetention?: boolean } = {},
): Promise<{
  enqueuedCount: number;
  verifiedDeletedCount: number;
  retryingCount: number;
  permanentFailedCount: number;
  expiredReservationsCount: number;
  bytesFreed: number;
  hlsDirsCleaned: number;
  systemVerifiedCount: number;
  systemRetryingCount: number;
  commentsPurge: {
    deletedComments: number;
    deletedReports: number;
    purgedVideoIds: string[];
  };
  dailyGuatemalaPurge: ReturnType<TellTvDb['runDailyGuatemala1203Purge']>;
  retentionPurge?: ReturnType<TellTvDb['runRetentionPurge']>;
}> {
  const nowMs = options.nowMs ?? Date.now();
  const graceMs = options.graceMs ?? 2_000;
  const videoSummary = await runVideoCleanupSweep(db, storageAdapter, uploadsDir, bucketName, {
    ...options,
    identityAdapter,
  });

  // Purge comments & reports for any ended, cancelled, rejected, expired, or orphaned videos (SQLite + Firestore)
  const commentsCleanup = db.purgeEndedOrOrphanCommentsAndReports(nowMs, graceMs);
  if (identityAdapter.deleteFirestoreCommentsForVideo) {
    for (const pv of commentsCleanup.purgedVideos) {
      await identityAdapter.deleteFirestoreCommentsForVideo(pv.videoId).catch(() => {});
    }
  }

  // Daily 12:03 PM America/Guatemala reset: purge prior cycles' likes, cycle stats, daily rankings, grants, lottery logs, and prior-cycle ended reservations/videos
  const dailyGuatemalaPurge = db.runDailyGuatemala1203Purge(nowMs);

  let systemVerifiedCount = 0;
  let systemRetryingCount = 0;

  const dueSys = db.getDueSystemDeletions(nowMs, 100);
  const touchedUids = new Set<string>();
  for (const item of dueSys) {
    const out = await processSingleSystemDeletionItem(
      db,
      storageAdapter,
      identityAdapter,
      item,
      nowMs,
    );
    if (out.verifiedDeleted) systemVerifiedCount += 1;
    else systemRetryingCount += 1;
    if (item.uid) touchedUids.add(item.uid);
  }

  for (const acc of db.getDeletedAccounts(100)) {
    if (acc.status !== 'completed' || touchedUids.has(acc.uid)) {
      reconcileDeletedAccountStatus(db, acc.uid, nowMs);
    }
  }

  const retentionPurge = options.runRetention !== false ? db.runRetentionPurge(nowMs) : undefined;

  if (options.runRetention !== false && identityAdapter.purgeExpiredFirestoreOperationalDocs) {
    await identityAdapter
      .purgeExpiredFirestoreOperationalDocs(dailyGuatemalaPurge.cutoffCycleId, nowMs)
      .catch(() => {});
  }

  if (
    videoSummary.verifiedDeletedCount > 0 ||
    commentsCleanup.deletedComments > 0 ||
    dailyGuatemalaPurge.purgedLikes > 0 ||
    dailyGuatemalaPurge.purgedDailyRankings > 0 ||
    dailyGuatemalaPurge.purgedPriorReservations > 0
  ) {
    db.reclaimDiskSpace(false);
  }

  return {
    ...videoSummary,
    systemVerifiedCount,
    systemRetryingCount,
    commentsPurge: {
      deletedComments: commentsCleanup.deletedComments,
      deletedReports: commentsCleanup.deletedReports,
      purgedVideoIds: commentsCleanup.purgedVideos.map((v) => v.videoId),
    },
    dailyGuatemalaPurge,
    retentionPurge,
  };
}

export type DiagnosticQueueStatusLabel =
  | 'Pendiente'
  | 'En proceso'
  | 'Completada'
  | 'Fallida'
  | 'Requiere intervención';

export interface SubsystemHealthCheck {
  id:
    | 'express'
    | 'sqlite'
    | 'firebase_auth'
    | 'firestore'
    | 'firebase_storage'
    | 'supabase_storage'
    | 'supabase_avatars'
    | 'cloud_functions'
    | 'recurrente';
  label: string;
  status: 'healthy' | 'degraded' | 'unavailable';
  summary: string;
  checkedExternally: boolean;
}

export interface ConsistencyIssue {
  id: string;
  code:
    | 'duplicate_username'
    | 'duplicate_phone'
    | 'expired_otp_leftover'
    | 'stale_upload_session'
    | 'orphan_local_media'
    | 'orphan_partial_file'
    | 'orphan_video_record'
    | 'stale_active_reservation'
    | 'deleted_account_pii_leak'
    | 'permanent_deletion_failure'
    | 'wallet_ledger_mismatch'
    | 'sqlite_integrity_error';
  severity: 'low' | 'medium' | 'high' | 'critical';
  safeRepairable: boolean;
  requiresIntervention: boolean;
  targetType: string;
  targetId: string;
  description: string;
}

export interface DiagnosticsQueueBreakdown {
  pending: number;
  inProgress: number;
  completed: number;
  failed: number;
  requiresIntervention: number;
  items: Array<{
    id: string;
    kind: 'video' | 'system';
    target: string;
    rawStatus: string;
    statusLabel: DiagnosticQueueStatusLabel;
    attempts: number;
    maxAttempts: number;
    lastError?: string;
    updatedAt: string;
  }>;
}

export interface SystemDiagnosticsReport {
  generatedAt: string;
  env: string;
  overallStatus: 'healthy' | 'warning' | 'critical';
  subsystems: SubsystemHealthCheck[];
  issues: ConsistencyIssue[];
  queues: DiagnosticsQueueBreakdown;
  storageMetrics?: StorageCleanupMetrics;
  summaryCounts: {
    totalIssues: number;
    safeRepairableCount: number;
    requiresInterventionCount: number;
    deletedAccountsTotal: number;
    deletedAccountsPending: number;
  };
}

export interface SafeAutoRepairReport {
  repairedAt: string;
  actionsApplied: {
    purgedExpiredOtps: number;
    abortedStaleUploadSessions: number;
    removedOrphanPartials: number;
    expiredOrphanVideos: number;
    cleanedDeletedAccountLeaks: number;
    sweepSummary: Awaited<ReturnType<typeof runSystemAndRetentionSweep>>;
  };
  before: SystemDiagnosticsReport['summaryCounts'];
  after: SystemDiagnosticsReport;
}

function mapQueueStatusToDiagnosticLabel(
  rawStatus: string,
  attempts: number,
  lastError?: string,
): DiagnosticQueueStatusLabel {
  if (rawStatus === 'verified_deleted' || rawStatus === 'completed') return 'Completada';
  if (rawStatus === 'failed_permanent') return 'Requiere intervención';
  if (rawStatus === 'retrying') {
    if (lastError && isIamOrPermissionError(lastError)) return 'Requiere intervención';
    return attempts > 0 ? 'En proceso' : 'Pendiente';
  }
  if (rawStatus === 'processing' || rawStatus === 'in_progress' || rawStatus === 'partial_retrying') {
    return 'En proceso';
  }
  if (rawStatus === 'failed') return 'Fallida';
  return 'Pendiente';
}

export async function runSystemDiagnostics(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  identityAdapter: AccountIdentityAdapter,
  uploadsDir: string,
  bucketName: string,
  options: {
    nowMs?: number;
    orphanFileGraceMs?: number;
    probeExternal?: boolean;
    webhookSecretConfigured?: boolean;
  } = {},
): Promise<SystemDiagnosticsReport> {
  const nowMs = options.nowMs ?? Date.now();
  const orphanFileGraceMs = options.orphanFileGraceMs ?? 30 * 60 * 1000;
  const staleSessionCutoffMs = nowMs - 6 * 60 * 60 * 1000;
  const issues: ConsistencyIssue[] = [];

  // 1. SQLite integrity check
  let sqliteHealthy = true;
  let sqliteSummary = 'SQLite WAL operativo e íntegro';
  try {
    const qc = db.db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    if (!qc || qc.quick_check !== 'ok') {
      sqliteHealthy = false;
      sqliteSummary = `PRAGMA quick_check devolvió: ${qc?.quick_check || 'desconocido'}`;
      issues.push({
        id: 'issue_sqlite_integrity',
        code: 'sqlite_integrity_error',
        severity: 'critical',
        safeRepairable: false,
        requiresIntervention: true,
        targetType: 'database',
        targetId: 'sqlite',
        description: sqliteSummary,
      });
    }
  } catch (err) {
    sqliteHealthy = false;
    sqliteSummary = err instanceof Error ? err.message : 'Error consultando SQLite';
    issues.push({
      id: 'issue_sqlite_integrity',
      code: 'sqlite_integrity_error',
      severity: 'critical',
      safeRepairable: false,
      requiresIntervention: true,
      targetType: 'database',
      targetId: 'sqlite',
      description: sqliteSummary,
    });
  }

  // 2. Duplicate identifiers in active auth_index
  const dupUsernames = db.db
    .prepare(
      "SELECT username, COUNT(*) AS cnt FROM auth_index WHERE status != 'deleted' GROUP BY username HAVING cnt > 1",
    )
    .all() as Array<{ username: string; cnt: number }>;
  for (const d of dupUsernames) {
    issues.push({
      id: `dup_username_${d.username}`,
      code: 'duplicate_username',
      severity: 'high',
      safeRepairable: false,
      requiresIntervention: true,
      targetType: 'auth_index',
      targetId: d.username,
      description: `Nombre de usuario duplicado en cuentas activas (@${d.username}, ${d.cnt} registros).`,
    });
  }

  const dupPhones = db.db
    .prepare(
      "SELECT phone_e164, COUNT(*) AS cnt FROM auth_index WHERE status != 'deleted' AND phone_e164 IS NOT NULL AND phone_e164 != '' GROUP BY phone_e164 HAVING cnt > 1",
    )
    .all() as Array<{ phone_e164: string; cnt: number }>;
  for (const d of dupPhones) {
    issues.push({
      id: `dup_phone_${d.phone_e164}`,
      code: 'duplicate_phone',
      severity: 'high',
      safeRepairable: false,
      requiresIntervention: true,
      targetType: 'auth_index',
      targetId: d.phone_e164,
      description: `Teléfono duplicado en cuentas activas (${d.phone_e164}, ${d.cnt} registros).`,
    });
  }

  // 3. Expired/used OTP leftovers
  const expiredOtpCount = (
    db.db
      .prepare('SELECT COUNT(*) AS cnt FROM recovery_otps WHERE used = 1 OR expires_at_ms < ?')
      .get(nowMs) as { cnt: number }
  ).cnt;
  if (expiredOtpCount > 0) {
    issues.push({
      id: 'expired_otp_leftover',
      code: 'expired_otp_leftover',
      severity: 'low',
      safeRepairable: true,
      requiresIntervention: false,
      targetType: 'recovery_otps',
      targetId: 'expired',
      description: `${expiredOtpCount} código(s) OTP usados o expirados pendientes de limpieza.`,
    });
  }

  // 4. Stale upload sessions & orphan .part files
  const uploadRows = db.db
    .prepare("SELECT upload_id, part_path, status, updated_at FROM upload_sessions WHERE status = 'in_progress'")
    .all() as Array<{ upload_id: string; part_path: string; status: string; updated_at: string }>;
  const activePartPaths = new Set<string>();
  for (const row of uploadRows) {
    const updatedMs = new Date(row.updated_at).getTime();
    if (!Number.isFinite(updatedMs) || updatedMs <= staleSessionCutoffMs) {
      issues.push({
        id: `stale_upload_${row.upload_id}`,
        code: 'stale_upload_session',
        severity: 'low',
        safeRepairable: true,
        requiresIntervention: false,
        targetType: 'upload_session',
        targetId: row.upload_id,
        description: `Sesión de subida incompleta estancada (>6h): ${row.upload_id}.`,
      });
    } else if (row.part_path) {
      activePartPaths.add(path.resolve(row.part_path));
    }
  }

  const partialsDir = path.join(uploadsDir, 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const name of fs.readdirSync(partialsDir)) {
      const fullPath = path.resolve(partialsDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        if (!activePartPaths.has(fullPath) && nowMs - st.mtimeMs >= orphanFileGraceMs) {
          issues.push({
            id: `orphan_part_${name}`,
            code: 'orphan_partial_file',
            severity: 'low',
            safeRepairable: true,
            requiresIntervention: false,
            targetType: 'local_partial',
            targetId: name,
            description: `Archivo temporal parcial huérfano en disco: ${name}.`,
          });
        }
      } catch {
        // Ignore stat race
      }
    }
  }

  // 5. Orphan local files in uploadsDir (checked against videos, reservations, active avatars, active queue)
  const referencedMediaUrls = new Set<string>();
  const allVideos = db.getAllVideos(2500);
  const allReservations = db.getAllReservations(2500);
  const resvMap = new Map(allReservations.map((r) => [r.reservationId, r]));

  for (const v of allVideos) {
    if (v.mediaUrl) referencedMediaUrls.add(v.mediaUrl);
    if (v.photoUrl) referencedMediaUrls.add(v.photoUrl);
  }
  for (const r of allReservations) {
    if (r.mediaUrl) referencedMediaUrls.add(r.mediaUrl);
    if (r.photoUrl) referencedMediaUrls.add(r.photoUrl);
  }
  for (const u of db.getAllAuthEntries()) {
    if (u.status !== 'deleted' && u.photoUrl) referencedMediaUrls.add(u.photoUrl);
  }
  const activeCommentPhotos = db.db
    .prepare(
      "SELECT DISTINCT author_photo_url FROM comments WHERE status = 'active' AND author_photo_url IS NOT NULL AND author_photo_url != ''",
    )
    .all() as Array<{ author_photo_url: string }>;
  for (const row of activeCommentPhotos) {
    if (row.author_photo_url) referencedMediaUrls.add(row.author_photo_url);
  }
  const vidQueue = db.getVideoDeletionQueue(500);
  for (const q of vidQueue) {
    if (q.status === 'pending' || q.status === 'processing' || q.status === 'retrying') {
      referencedMediaUrls.add(q.mediaUrl);
    }
  }

  if (fs.existsSync(uploadsDir)) {
    for (const fileName of fs.readdirSync(uploadsDir)) {
      if (fileName === 'partials') continue;
      const fullPath = path.join(uploadsDir, fileName);
      try {
        const st = fs.statSync(fullPath);
        if (!st.isFile()) continue;
        const localUrl = `/api/media/${encodeURIComponent(fileName)}`;
        const rawUrl = `/api/media/${fileName}`;
        if (
          !referencedMediaUrls.has(localUrl) &&
          !referencedMediaUrls.has(rawUrl) &&
          nowMs - st.mtimeMs >= orphanFileGraceMs
        ) {
          issues.push({
            id: `orphan_local_${fileName}`,
            code: 'orphan_local_media',
            severity: 'medium',
            safeRepairable: true,
            requiresIntervention: false,
            targetType: 'local_media',
            targetId: fileName,
            description: `Archivo local sin referencia activa en BD: ${fileName}.`,
          });
        }
      } catch {
        // Ignore stat race
      }
    }
  }

  // 6. Orphan videos & stale reservations
  for (const v of allVideos) {
    if (
      v.status === 'rejected' ||
      v.status === 'expired' ||
      v.status === 'cancelled' ||
      v.status === 'saved'
    ) {
      continue;
    }
    if (v.isAdminManaged && v.status === 'broadcasted' && !v.mediaUrl && !v.supabasePath && !v.storagePath) {
      continue;
    }
    const linkedResv = resvMap.get(v.reservationId);
    const slotEnd =
      v.endEpochMs ||
      (v.cycleId && v.segmentNumber >= 1 ? buildSlotDefinition(v.cycleId, v.segmentNumber).endEpochMs : 0);
    if (
      (!v.isAdminManaged && !linkedResv) ||
      linkedResv?.status === 'cancelled' ||
      linkedResv?.status === 'rejected' ||
      linkedResv?.status === 'expired' ||
      (slotEnd > 0 && slotEnd <= nowMs)
    ) {
      issues.push({
        id: `orphan_video_${v.videoId}`,
        code: 'orphan_video_record',
        severity: 'medium',
        safeRepairable: true,
        requiresIntervention: false,
        targetType: 'video',
        targetId: v.videoId,
        description: `Video ${v.videoId} aún en estado '${v.status}' pese a reserva inactiva o turno finalizado.`,
      });
    }
  }

  for (const r of allReservations) {
    if (
      r.status === 'reserved_pending_video' ||
      r.status === 'pending_review' ||
      r.status === 'approved' ||
      r.status === 'scheduled'
    ) {
      const slot = buildSlotDefinition(r.cycleId, r.segmentNumber);
      if (slot.endEpochMs <= nowMs) {
        issues.push({
          id: `stale_resv_${r.reservationId}`,
          code: 'stale_active_reservation',
          severity: 'medium',
          safeRepairable: true,
          requiresIntervention: false,
          targetType: 'reservation',
          targetId: r.reservationId,
          description: `Reserva ${r.reservationId} (Turno #${r.segmentNumber} · ${r.cycleId}) superó su hora de emisión.`,
        });
      }
    }
  }

  // 7. Deleted account PII / residue checks
  const deletedAccounts = db.getDeletedAccounts(200);
  for (const acc of deletedAccounts) {
    const authRow = db.getAuthByUid(acc.uid);
    const vidCount = (
      db.db.prepare('SELECT COUNT(*) AS cnt FROM videos WHERE owner_id = ?').get(acc.uid) as { cnt: number }
    ).cnt;
    const openResvCount = (
      db.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM reservations WHERE owner_id = ? AND status IN ('reserved_pending_video', 'pending_review', 'approved', 'scheduled')",
        )
        .get(acc.uid) as { cnt: number }
    ).cnt;
    const unredactedPaymentCount = (
      db.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM payment_intents WHERE uid = ? AND email NOT LIKE 'redacted_%@deleted.local'",
        )
        .get(acc.uid) as { cnt: number }
    ).cnt;
    if (authRow || vidCount > 0 || openResvCount > 0 || unredactedPaymentCount > 0) {
      issues.push({
        id: `deleted_leak_${acc.uid}`,
        code: 'deleted_account_pii_leak',
        severity: 'high',
        safeRepairable: true,
        requiresIntervention: false,
        targetType: 'deleted_account',
        targetId: acc.uid,
        description: `Cuenta eliminada ${acc.uid} conserva residuos locales o PII sin anonimizar en SQLite.`,
      });
    }
  }

  // 8. Financial wallet vs token_ledger verification (read-only! NEVER auto-mutated)
  const ledgerAggRows = db.db
    .prepare(
      'SELECT uid, env, COALESCE(SUM(delta), 0) AS net_delta, COUNT(*) AS cnt FROM token_ledger GROUP BY uid, env',
    )
    .all() as Array<{ uid: string; env: string; net_delta: number; cnt: number }>;
  const ledgerMap = new Map<string, number>();
  for (const row of ledgerAggRows) {
    ledgerMap.set(`${row.uid}:${row.env || 'sandbox'}`, Number(row.net_delta || 0));
  }
  const walletRows = db.db
    .prepare('SELECT uid, balance, sandbox_balance, live_balance FROM wallets')
    .all() as Array<{ uid: string; balance: number; sandbox_balance: number; live_balance: number }>;
  for (const w of walletRows) {
    const expectedBalance = ledgerMap.get(`${w.uid}:${db.activeEnv}`);
    if (expectedBalance === undefined) continue;
    const storedBalance = db.activeEnv === 'live' ? Number(w.live_balance) : Number(w.sandbox_balance);
    if (storedBalance !== expectedBalance) {
      issues.push({
        id: `wallet_mismatch_${w.uid}_${db.activeEnv}`,
        code: 'wallet_ledger_mismatch',
        severity: 'critical',
        safeRepairable: false,
        requiresIntervention: true,
        targetType: 'wallet',
        targetId: w.uid,
        description: `Discrepancia financiera [${db.activeEnv}] en ${w.uid}: saldo en wallet=${storedBalance} vs suma de ledger=${expectedBalance}.`,
      });
    }
  }

  // 9. Deletion queues breakdown
  const sysQueue = db.getSystemDeletionQueue(500);
  const queueItems: DiagnosticsQueueBreakdown['items'] = [];
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  let failed = 0;
  let requiresIntervention = 0;

  for (const vq of vidQueue) {
    const label = mapQueueStatusToDiagnosticLabel(vq.status, vq.attempts, vq.lastError);
    if (label === 'Pendiente') pending += 1;
    else if (label === 'En proceso') inProgress += 1;
    else if (label === 'Completada') completed += 1;
    else if (label === 'Fallida') failed += 1;
    else requiresIntervention += 1;

    if (vq.status === 'failed_permanent') {
      issues.push({
        id: `perm_vid_fail_${vq.id}`,
        code: 'permanent_deletion_failure',
        severity: 'high',
        safeRepairable: false,
        requiresIntervention: true,
        targetType: 'video_deletion_queue',
        targetId: vq.id,
        description: `Fallo permanente eliminando media ${vq.videoId}: ${vq.lastError || 'sin detalle'}.`,
      });
    }

    queueItems.push({
      id: vq.id,
      kind: 'video',
      target: `${vq.videoId} (${vq.storagePath || vq.mediaUrl})`,
      rawStatus: vq.status,
      statusLabel: label,
      attempts: vq.attempts,
      maxAttempts: vq.maxAttempts,
      lastError: vq.lastError,
      updatedAt: vq.updatedAt,
    });
  }

  for (const sq of sysQueue) {
    const label = mapQueueStatusToDiagnosticLabel(sq.status, sq.attempts, sq.lastError);
    if (label === 'Pendiente') pending += 1;
    else if (label === 'En proceso') inProgress += 1;
    else if (label === 'Completada') completed += 1;
    else if (label === 'Fallida') failed += 1;
    else requiresIntervention += 1;

    if (sq.status === 'failed_permanent') {
      issues.push({
        id: `perm_sys_fail_${sq.id}`,
        code: 'permanent_deletion_failure',
        severity: 'high',
        safeRepairable: false,
        requiresIntervention: true,
        targetType: 'system_deletion_queue',
        targetId: sq.id,
        description: `Fallo permanente sincronizando ${sq.targetSystem} (${sq.targetRef}): ${sq.lastError || 'sin detalle'}.`,
      });
    }

    queueItems.push({
      id: sq.id,
      kind: 'system',
      target: `${sq.targetSystem}: ${sq.targetRef}`,
      rawStatus: sq.status,
      statusLabel: label,
      attempts: sq.attempts,
      maxAttempts: sq.maxAttempts,
      lastError: sq.lastError,
      updatedAt: sq.updatedAt,
    });
  }

  // 10. Subsystem checks
  const subsystems: SubsystemHealthCheck[] = [
    {
      id: 'express',
      label: 'Express Backend',
      status: 'healthy',
      summary: 'Servidor Express y endpoints API operativos',
      checkedExternally: false,
    },
    {
      id: 'sqlite',
      label: 'SQLite WAL',
      status: sqliteHealthy ? 'healthy' : 'unavailable',
      summary: sqliteSummary,
      checkedExternally: false,
    },
  ];

  const probeExternal = Boolean(options.probeExternal);
  if (probeExternal) {
    try {
      await identityAdapter.authUserExists('__telltv_diag_probe__');
      subsystems.push({
        id: 'firebase_auth',
        label: 'Firebase Authentication',
        status: 'healthy',
        summary: 'Admin SDK Auth verificado en línea',
        checkedExternally: true,
      });
    } catch (err) {
      const iam = isIamOrPermissionError(err);
      subsystems.push({
        id: 'firebase_auth',
        label: 'Firebase Authentication',
        status: 'degraded',
        summary: iam
          ? 'Admin SDK sin permisos IAM en este entorno; respaldo REST con token de usuario activo'
          : err instanceof Error
          ? err.message.slice(0, 140)
          : 'Error consultando Firebase Auth',
        checkedExternally: true,
      });
    }

    try {
      await identityAdapter.firestoreUserExists('__telltv_diag_probe__');
      subsystems.push({
        id: 'firestore',
        label: 'Cloud Firestore',
        status: 'healthy',
        summary: 'Admin SDK Firestore verificado en línea',
        checkedExternally: true,
      });
    } catch (err) {
      const iam = isIamOrPermissionError(err);
      subsystems.push({
        id: 'firestore',
        label: 'Cloud Firestore',
        status: 'degraded',
        summary: iam
          ? 'Admin SDK sin permisos IAM en este entorno; respaldo REST con token de usuario activo'
          : err instanceof Error
          ? err.message.slice(0, 140)
          : 'Error consultando Firestore',
        checkedExternally: true,
      });
    }

    try {
      await storageAdapter.objectExists('__telltv_diag_probe__.mp4');
      subsystems.push({
        id: 'firebase_storage',
        label: 'Firebase Storage',
        status: 'healthy',
        summary: `Bucket ${bucketName} accesible vía Admin SDK`,
        checkedExternally: true,
      });
    } catch (err) {
      const iam = isIamOrPermissionError(err);
      subsystems.push({
        id: 'firebase_storage',
        label: 'Firebase Storage',
        status: 'degraded',
        summary: iam
          ? 'Admin SDK Storage sin permisos IAM en este entorno; respaldo REST y almacenamiento local activos'
          : err instanceof Error
          ? err.message.slice(0, 140)
          : 'Error consultando Storage',
        checkedExternally: true,
      });
    }
  } else {
    const authQueueErr = sysQueue.find(
      (q) => q.targetSystem === 'firebase_auth' && q.status !== 'verified_deleted' && q.lastError,
    );
    const fsQueueErr = sysQueue.find(
      (q) =>
        q.targetSystem.startsWith('firestore_') && q.status !== 'verified_deleted' && q.lastError,
    );
    const stQueueErr = sysQueue.find(
      (q) => q.targetSystem === 'firebase_storage' && q.status !== 'verified_deleted' && q.lastError,
    );
    subsystems.push(
      {
        id: 'firebase_auth',
        label: 'Firebase Authentication',
        status: authQueueErr ? 'degraded' : 'healthy',
        summary: authQueueErr
          ? `Cola con error reciente: ${authQueueErr.lastError}`
          : 'Verificación de tokens y eliminación sincronizada operativa',
        checkedExternally: false,
      },
      {
        id: 'firestore',
        label: 'Cloud Firestore',
        status: fsQueueErr ? 'degraded' : 'healthy',
        summary: fsQueueErr
          ? `Cola con error reciente: ${fsQueueErr.lastError}`
          : 'Reglas endurecidas y sincronización de perfiles activa',
        checkedExternally: false,
      },
      {
        id: 'firebase_storage',
        label: 'Firebase Storage',
        status: stQueueErr ? 'degraded' : 'healthy',
        summary: stQueueErr
          ? `Cola con error reciente: ${stQueueErr.lastError}`
          : `Bucket ${bucketName} configurado con respaldo local`,
        checkedExternally: false,
      },
    );
  }

  const supabaseAdapter =
    storageAdapter instanceof CompositeStorageAdapter
      ? storageAdapter.supabaseAdapter
      : storageAdapter instanceof SupabaseStorageAdapter
      ? storageAdapter
      : SupabaseStorageAdapter.fromEnv();
  const sbEnv = getSupabaseEnvConfigStatus();
  if (!supabaseAdapter) {
    subsystems.push({
      id: 'supabase_storage',
      label: 'Supabase Storage (Videos)',
      status: 'degraded',
      summary: `Respaldo local activo (faltan en Secrets: ${sbEnv.missingSecrets.join(', ') || 'SUPABASE_URL, SUPABASE_SECRET_KEY'})`,
      checkedExternally: false,
    });
  } else if (probeExternal) {
    try {
      const probe = await supabaseAdapter.probeExistingIntegration();
      const bucketOk = probe.bucketAccessible;
      const tablesOk = probe.tables.tv_turns.accessible && probe.tables.tv_reservations.accessible;
      subsystems.push({
        id: 'supabase_storage',
        label: 'Supabase Storage (Videos)',
        status: bucketOk ? 'healthy' : 'degraded',
        summary: bucketOk
          ? `Bucket ${probe.bucketPrivate ? 'privado ' : ''}${probe.bucket} conectado · tv_turns=${probe.tables.tv_turns.accessible ? 'ok' : 'sin acceso'} · tv_reservations=${probe.tables.tv_reservations.accessible ? 'ok' : 'sin acceso'}`
          : `Bucket ${probe.bucket} no accesible o credenciales inválidas (${tablesOk ? 'tablas OK' : 'sin acceso a tablas'})`,
        checkedExternally: true,
      });
    } catch (err) {
      subsystems.push({
        id: 'supabase_storage',
        label: 'Supabase Storage (Videos)',
        status: 'degraded',
        summary: err instanceof Error ? err.message.slice(0, 140) : 'Error consultando Supabase Storage',
        checkedExternally: true,
      });
    }
  } else {
    const sbQueueErr = sysQueue.find(
      (q) => q.targetSystem === 'supabase_storage' && q.status !== 'verified_deleted' && q.lastError,
    );
    subsystems.push({
      id: 'supabase_storage',
      label: 'Supabase Storage (Videos)',
      status: sbQueueErr ? 'degraded' : 'healthy',
      summary: sbQueueErr
        ? `Cola Supabase con error reciente: ${sbQueueErr.lastError}`
        : `Bucket privado ${supabaseAdapter.bucketName} listo`,
      checkedExternally: false,
    });
  }

  const avatarSupabaseAdapter =
    storageAdapter instanceof CompositeStorageAdapter
      ? storageAdapter.avatarSupabaseAdapter
      : null;
  const authEntriesForAvatarStats = db.getAllAuthEntries().filter((a) => a.status !== 'deleted');
  const avatarSupabaseCount = authEntriesForAvatarStats.filter(
    (a) => Boolean(a.photoStoragePath && a.photoStoragePath.startsWith('avatars/')),
  ).length;
  const avatarLocalOrOauthCount = authEntriesForAvatarStats.filter(
    (a) => Boolean(a.photoUrl) && !(a.photoStoragePath && a.photoStoragePath.startsWith('avatars/')),
  ).length;

  if (avatarSupabaseAdapter) {
    if (probeExternal) {
      try {
        const inspect = await inspectSupabaseAvatarBucket(
          avatarSupabaseAdapter.client,
          avatarSupabaseAdapter.bucketName,
          supabaseAdapter?.bucketName || DEFAULT_SUPABASE_BUCKET,
        );
        subsystems.push({
          id: 'supabase_avatars',
          label: `Supabase Storage (${DEFAULT_SUPABASE_AVATAR_BUCKET})`,
          status: inspect.exists ? 'healthy' : 'degraded',
          summary: inspect.exists
            ? `Bucket ${inspect.isPrivate ? 'privado ' : 'público '}"${inspect.bucketName}" verificado · fotos en Supabase=${avatarSupabaseCount} · OAuth/local=${avatarLocalOrOauthCount}`
            : `Bucket "${inspect.configuredName}" no encontrado (${inspect.availableBuckets.join(', ') || 'sin buckets'}) · fotos locales/OAuth=${avatarLocalOrOauthCount}`,
          checkedExternally: true,
        });
      } catch (err) {
        subsystems.push({
          id: 'supabase_avatars',
          label: `Supabase Storage (${DEFAULT_SUPABASE_AVATAR_BUCKET})`,
          status: 'degraded',
          summary: err instanceof Error ? err.message.slice(0, 140) : 'Error verificando bucket de perfiles',
          checkedExternally: true,
        });
      }
    } else {
      subsystems.push({
        id: 'supabase_avatars',
        label: `Supabase Storage (${DEFAULT_SUPABASE_AVATAR_BUCKET})`,
        status: 'healthy',
        summary: `Bucket "${avatarSupabaseAdapter.bucketName}" enlazado · fotos en Supabase=${avatarSupabaseCount} · OAuth/local=${avatarLocalOrOauthCount}`,
        checkedExternally: false,
      });
    }
  } else {
    subsystems.push({
      id: 'supabase_avatars',
      label: `Supabase Storage (${DEFAULT_SUPABASE_AVATAR_BUCKET})`,
      status: 'degraded',
      summary: `Bucket "${sbEnv.avatarBucketConfigured}" pendiente de verificación o autorización · fotos locales/OAuth=${avatarLocalOrOauthCount}`,
      checkedExternally: false,
    });
  }

  const fnAuthMode = process.env.FUNCTIONS_AUTHORITATIVE_MODE === 'enabled';
  subsystems.push({
    id: 'cloud_functions',
    label: 'Cloud Functions',
    status: fnAuthMode ? 'healthy' : 'degraded',
    summary: fnAuthMode
      ? 'Modo autoritativo habilitado en Cloud Functions'
      : 'En espera (modo disabled_express_active; requiere plan Blaze para despliegue en producción)',
    checkedExternally: false,
  });

  const recPublic = Boolean(process.env.RECURRENTE_PUBLIC_KEY);
  const recSecret = Boolean(process.env.RECURRENTE_SECRET_KEY);
  const recWebhook = Boolean(
    options.webhookSecretConfigured || process.env.RECURRENTE_WEBHOOK_SECRET,
  );
  subsystems.push({
    id: 'recurrente',
    label: 'Pagos Recurrente',
    status: recPublic && recSecret && recWebhook ? 'healthy' : 'degraded',
    summary:
      recPublic && recSecret && recWebhook
        ? `Credenciales y webhook Svix activos (${db.activeEnv})`
        : `Faltan variables de entorno (${[
            !recPublic ? 'RECURRENTE_PUBLIC_KEY' : '',
            !recSecret ? 'RECURRENTE_SECRET_KEY' : '',
            !recWebhook ? 'RECURRENTE_WEBHOOK_SECRET' : '',
          ]
            .filter(Boolean)
            .join(', ')})`,
    checkedExternally: false,
  });

  const safeRepairableCount = issues.filter((i) => i.safeRepairable).length;
  const requiresInterventionCount = issues.filter((i) => i.requiresIntervention).length;
  const deletedAccountsPending = deletedAccounts.filter((a) => a.status !== 'completed').length;

  let overallStatus: SystemDiagnosticsReport['overallStatus'] = 'healthy';
  if (!sqliteHealthy || issues.some((i) => i.severity === 'critical')) {
    overallStatus = 'critical';
  } else if (issues.length > 0 || subsystems.some((s) => s.status !== 'healthy')) {
    overallStatus = 'warning';
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    env: db.activeEnv,
    overallStatus,
    subsystems,
    issues,
    queues: {
      pending,
      inProgress,
      completed,
      failed,
      requiresIntervention,
      items: queueItems.slice(0, 120),
    },
    storageMetrics: db.getStorageCleanupMetrics(),
    summaryCounts: {
      totalIssues: issues.length,
      safeRepairableCount,
      requiresInterventionCount,
      deletedAccountsTotal: deletedAccounts.length,
      deletedAccountsPending,
    },
  };
}

export async function runSafeAutoRepairs(
  db: TellTvDb,
  storageAdapter: StorageObjectAdapter,
  identityAdapter: AccountIdentityAdapter,
  uploadsDir: string,
  bucketName: string,
  options: {
    nowMs?: number;
    orphanFileGraceMs?: number;
    actorUid?: string;
    actorEmail?: string;
    scanStorageOrphans?: boolean;
    probeExternal?: boolean;
    webhookSecretConfigured?: boolean;
  } = {},
): Promise<SafeAutoRepairReport> {
  const nowMs = options.nowMs ?? Date.now();
  const orphanFileGraceMs = options.orphanFileGraceMs ?? 30 * 60 * 1000;
  const staleSessionCutoffMs = nowMs - 6 * 60 * 60 * 1000;

  const beforeReport = await runSystemDiagnostics(
    db,
    storageAdapter,
    identityAdapter,
    uploadsDir,
    bucketName,
    {
      nowMs,
      orphanFileGraceMs,
      probeExternal: false,
      webhookSecretConfigured: options.webhookSecretConfigured,
    },
  );

  let purgedExpiredOtps = 0;
  let abortedStaleUploadSessions = 0;
  let removedOrphanPartials = 0;
  let expiredOrphanVideos = 0;
  let cleanedDeletedAccountLeaks = 0;

  db.transaction(() => {
    const nowIso = new Date(nowMs).toISOString();

    // 1. Purge used/expired OTPs
    purgedExpiredOtps = Number(
      db.db
        .prepare('DELETE FROM recovery_otps WHERE used = 1 OR expires_at_ms < ?')
        .run(nowMs).changes || 0,
    );

    // 2. Abort stale in-progress upload sessions (>6h)
    const uploadRows = db.db
      .prepare("SELECT upload_id, updated_at FROM upload_sessions WHERE status = 'in_progress'")
      .all() as Array<{ upload_id: string; updated_at: string }>;
    for (const u of uploadRows) {
      const updatedMs = new Date(u.updated_at).getTime();
      if (!Number.isFinite(updatedMs) || updatedMs <= staleSessionCutoffMs) {
        db.db
          .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
          .run(nowIso, u.upload_id);
        abortedStaleUploadSessions += 1;
      }
    }

    // 3. Re-purge any SQLite leaks for UIDs recorded in deleted_accounts (never alters wallets/token_ledger)
    for (const acc of db.getDeletedAccounts(200)) {
      const hasAuth = Boolean(db.getAuthByUid(acc.uid));
      const hasVid =
        (
          db.db.prepare('SELECT COUNT(*) AS cnt FROM videos WHERE owner_id = ?').get(acc.uid) as {
            cnt: number;
          }
        ).cnt > 0;
      const hasUnredactedPay =
        (
          db.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM payment_intents WHERE uid = ? AND email NOT LIKE 'redacted_%@deleted.local'",
            )
            .get(acc.uid) as { cnt: number }
        ).cnt > 0;
      const hasOpenResv =
        (
          db.db
            .prepare(
              "SELECT COUNT(*) AS cnt FROM reservations WHERE owner_id = ? AND status IN ('reserved_pending_video', 'pending_review', 'approved', 'scheduled')",
            )
            .get(acc.uid) as { cnt: number }
        ).cnt > 0;

      if (hasAuth || hasVid || hasUnredactedPay || hasOpenResv) {
        db.purgeUserPersonalSqliteData(acc.uid);
        cleanedDeletedAccountLeaks += 1;
      }
    }

    // 4. Expire orphan video records whose reservation was cancelled/rejected/expired or past slot
    const allResvMap = new Map(db.getAllReservations(2500).map((r) => [r.reservationId, r]));
    for (const v of db.getAllVideos(2500)) {
      if (
        v.status === 'rejected' ||
        v.status === 'expired' ||
        v.status === 'cancelled' ||
        v.status === 'saved'
      ) {
        continue;
      }
      if (v.isAdminManaged && v.status === 'broadcasted' && !v.mediaUrl && !v.supabasePath && !v.storagePath) {
        continue;
      }
      const linked = allResvMap.get(v.reservationId);
      const slotEnd =
        v.endEpochMs ||
        (v.cycleId && v.segmentNumber >= 1 ? buildSlotDefinition(v.cycleId, v.segmentNumber).endEpochMs : 0);
      if (
        (!v.isAdminManaged && !linked) ||
        linked?.status === 'cancelled' ||
        linked?.status === 'rejected' ||
        linked?.status === 'expired' ||
        (slotEnd > 0 && slotEnd <= nowMs)
      ) {
        const nextStatus = slotEnd > 0 && slotEnd <= nowMs && v.isAdminManaged ? 'broadcasted' : 'expired';
        db.db
          .prepare('UPDATE videos SET status = ?, updated_at = ? WHERE video_id = ?')
          .run(nextStatus, nowIso, v.videoId);
        db.enqueueVideoDeletion({
          videoId: v.videoId,
          reservationId: v.reservationId,
          ownerId: v.ownerId,
          mediaUrl: v.mediaUrl,
          storagePath:
            v.supabasePath || v.storagePath || extractStoragePathFromUrl(v.mediaUrl, bucketName),
          reason: slotEnd > 0 && slotEnd <= nowMs ? 'broadcast_finished' : 'orphan_detected',
        });
        expiredOrphanVideos += 1;
      }
    }
  });

  // 5. Remove orphan .part files not bound to active <6h upload_sessions or active preparations
  const activeParts = new Set(
    (
      db.db
        .prepare("SELECT part_path FROM upload_sessions WHERE status = 'in_progress'")
        .all() as Array<{ part_path: string }>
    ).map((r) => path.resolve(r.part_path)),
  );
  for (const p of db.getActivePreparationPaths(60 * 60 * 1000)) {
    activeParts.add(p);
  }
  const partialsDir = path.join(uploadsDir, 'partials');
  if (fs.existsSync(partialsDir)) {
    for (const name of fs.readdirSync(partialsDir)) {
      const fullPath = path.resolve(partialsDir, name);
      try {
        const st = fs.statSync(fullPath);
        if (st.isFile() && !activeParts.has(fullPath) && nowMs - st.mtimeMs >= orphanFileGraceMs) {
          fs.unlinkSync(fullPath);
          removedOrphanPartials += 1;
        }
      } catch {
        // Ignore removal race
      }
    }
  }

  // 6. Execute cleanup & retention sweep (expires past slots, cleans orphan files, retries due queues)
  const sweepSummary = await runSystemAndRetentionSweep(
    db,
    storageAdapter,
    identityAdapter,
    uploadsDir,
    bucketName,
    {
      nowMs,
      orphanFileGraceMs,
      scanStorageOrphans: options.scanStorageOrphans,
      runRetention: true,
    },
  );

  // 7. Re-run diagnostics and log summary + open incident if critical/intervention issues remain
  const after = await runSystemDiagnostics(
    db,
    storageAdapter,
    identityAdapter,
    uploadsDir,
    bucketName,
    {
      nowMs,
      orphanFileGraceMs,
      probeExternal: options.probeExternal,
      webhookSecretConfigured: options.webhookSecretConfigured,
    },
  );

  db.transaction(() => {
    db.appendActivityLog(
      options.actorUid || 'system:diagnostics',
      options.actorEmail || 'diagnostics@telltv',
      'system_safe_repair_executed',
      'system',
      db.activeEnv,
      `Reparación segura: OTPs=${purgedExpiredOtps}, sesiones=${abortedStaleUploadSessions}, parciales=${removedOrphanPartials}, videos=${expiredOrphanVideos}, fugas=${cleanedDeletedAccountLeaks}, eliminacionesVerificadas=${sweepSummary.verifiedDeletedCount + sweepSummary.systemVerifiedCount}.`,
    );

    const interventionIssues = after.issues.filter((i) => i.requiresIntervention);
    if (interventionIssues.length > 0) {
      const existingOpen = db
        .getAllIncidents(50)
        .some(
          (inc) =>
            inc.status !== 'resolved' &&
            inc.title === 'Anomalías que requieren intervención manual',
        );
      if (!existingOpen) {
        const nowIso = new Date(nowMs).toISOString();
        db.insertIncident({
          id: `inc_diag_${crypto.randomUUID().slice(0, 12)}`,
          title: 'Anomalías que requieren intervención manual',
          category: 'system',
          severity: interventionIssues.some((i) => i.severity === 'critical') ? 'critical' : 'high',
          status: 'open',
          description: interventionIssues
            .slice(0, 4)
            .map((i) => i.description)
            .join(' | ')
            .slice(0, 600),
          createdBy: options.actorEmail || 'system:diagnostics',
          createdAt: nowIso,
          updatedAt: nowIso,
        });
      }
    }
  });

  return {
    repairedAt: new Date(nowMs).toISOString(),
    actionsApplied: {
      purgedExpiredOtps,
      abortedStaleUploadSessions,
      removedOrphanPartials,
      expiredOrphanVideos,
      cleanedDeletedAccountLeaks,
      sweepSummary,
    },
    before: beforeReport.summaryCounts,
    after,
  };
}


