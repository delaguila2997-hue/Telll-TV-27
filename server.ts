import 'dotenv/config';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import express, { type Express, type NextFunction, type Request, type Response } from 'express';
import ffmpegStaticPath from 'ffmpeg-static';
import ffprobeStaticInfo from 'ffprobe-static';
import multer from 'multer';
import { GoogleGenAI, Type } from '@google/genai';
import { getAuth } from 'firebase-admin/auth';
import { getMessaging, type MulticastMessage } from 'firebase-admin/messaging';
import {
  addDaysToCycleId,
  buildCycleSchedule,
  buildSlotDefinition,
  compareCycleIds,
  computeBroadcastClock,
  FREE_SEGMENT_DURATION_SECONDS,
  getCurrentMonthGt,
  getGuatemalaMonthDays,
  isValidCycleId,
  PAID_SEGMENT_DURATION_SECONDS,
  TOTAL_DAILY_BLOCKS,
  TOTAL_DAILY_SEGMENTS,
} from './src/shared/schedule.ts';
import {
  TellTvDb,
  type AuthIndexEntry,
  type DailyWinnerRankingRecord,
  type IncidentRecord,
  type PaymentEnvironment,
  type PaymentIntentRecord,
  type ReservationRecord,
  type ServerVideoRecord,
  type UploadSessionRecord,
} from './server-db.ts';
import {
  createMuxAdapterFromEnv,
  getMuxEnvConfigStatus,
  runMuxCleanupSweep,
} from './server-mux.ts';
import {
  creditPaymentAtomically,
  markPaymentFailedAtomically,
  parseRecurrenteWebhookEvent,
  reconcileCheckoutFromRecurrenteApi,
  signSvixPayload,
  TOKEN_PRICE_CENTS,
  TOKEN_PRICE_USD,
  verifySvixSignature,
} from './server-payments.ts';
import {
  CompositeStorageAdapter,
  DEFAULT_SUPABASE_AVATAR_BUCKET,
  DEFAULT_SUPABASE_BUCKET,
  enqueueAndProcessDeletion,
  extractStoragePathFromUrl,
  FirebaseAdminIdentityAdapter,
  FirebaseAdminStorageAdapter,
  getSupabaseEnvConfigStatus,
  initOrGetFirebaseAdminApp,
  inspectSupabaseAvatarBucket,
  isIamOrPermissionError,
  isSupabaseStoragePath,
  normalizeSupabaseObjectPath,
  processSingleDeletionItem,
  processSingleSystemDeletionItem,
  reconcileDeletedAccountStatus,
  resolveLocalMediaPath,
  runSafeAutoRepairs,
  runSystemAndRetentionSweep,
  runSystemDiagnostics,
  sanitizeStoragePathSegment,
  sanitizeSupabaseAvatarBucketInput,
  SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
  SUPABASE_TUS_CHUNK_SIZE_BYTES,
  SUPABASE_TUS_THRESHOLD_BYTES,
  SupabaseStorageAdapter,
  SupabaseStorageUploadError,
  UserScopedFirebaseRestCleaner,
  type AccountIdentityAdapter,
  type StorageObjectAdapter,
  type StorageObjectMetadata,
  type SupabaseAvatarBucketInspection,
} from './server-storage.ts';
import {
  DEFAULT_MAX_HLS_TEMP_CACHE_BYTES,
  HlsPreparationError,
  detectFfmpegAvailability,
  generateTemporalHlsBundle,
  hasCompleteHlsBundle,
  isValidHlsSegmentFilename,
  rewriteM3u8WithToken,
  sanitizeHlsVideoId,
} from './server-hls.ts';
import {
  P2pMetricsTracker,
  P2pSignalingCoordinator,
  type VerifySignalJoinFn,
  getP2pIceServers,
} from './server-p2p.ts';
import {
  P2P_DEFAULT_CHUNK_SIZE_BYTES,
  type P2pChunkManifest,
  isValidP2pManifest,
  normalizeHexSha256,
} from './src/shared/p2p.ts';

const execFileAsync = promisify(execFile);

const PORT = Math.max(1, Number(process.env.PORT || 3000) || 3000);
const AUTHORIZED_CREATOR_EMAILS = new Set([
  'delaguila2997@gmail.com',
  'josedelmm97@gmail.com',
]);
const TOKENS_SYSTEM_ENABLED = false;
const VIDEO_MODERATION_ENABLED = false;
const MAX_VIDEO_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB streaming raw intake safety ceiling (compressed before Supabase)
const RECOMMENDED_STORED_VIDEO_BYTES = Math.max(
  2 * 1024 * 1024,
  Math.min(
    40 * 1024 * 1024,
    Number(process.env.RECOMMENDED_STORED_VIDEO_BYTES || 8 * 1024 * 1024) || 8 * 1024 * 1024,
  ),
); // 8 MiB optimal target from FFmpeg PSNR/SSIM benchmark (env-configurable up to 40 MiB)
const MAX_CLIENT_OPTIMIZED_VIDEO_BYTES = 40 * 1024 * 1024; // 40 MiB hard ceiling (no video compression)
const MAX_STORED_VIDEO_BYTES = MAX_CLIENT_OPTIMIZED_VIDEO_BYTES; // 40 MiB ceiling across all upload/submit routes
const DEFAULT_RESERVATION_WINDOW_MS = Math.min(
  2000,
  Math.max(20, Number(process.env.RESERVATION_LOTTERY_WINDOW_MS || 180) || 180),
);
const MAX_DAILY_UPLOAD_BYTES = 750 * 1024 * 1024; // 750 MB / 24h / user (measured on compressed stored bytes)
const MAX_DAILY_MODERATION_CALLS = 10; // 10 Gemini calls / 24h / user
const MAX_DAILY_PAYMENT_CHECKOUTS = 20; // 20 checkouts / 24h / user
const CHUNK_SIZE_BYTES = 5 * 1024 * 1024; // 5 MiB chunks (strictly under Express 6 MiB raw limit) — cuts 40 MiB requests from 20 to 8

export function resolveFfmpegBinary(): string {
  if (typeof ffmpegStaticPath === 'string' && ffmpegStaticPath && fs.existsSync(ffmpegStaticPath)) {
    try {
      fs.accessSync(ffmpegStaticPath, fs.constants.X_OK);
      return ffmpegStaticPath;
    } catch {
      // Fall back to system ffmpeg if bundled binary is not executable
    }
  }
  return 'ffmpeg';
}

export function resolveFfprobeBinary(): string {
  const staticPath = ffprobeStaticInfo?.path;
  if (typeof staticPath === 'string' && staticPath && fs.existsSync(staticPath)) {
    try {
      fs.accessSync(staticPath, fs.constants.X_OK);
      return staticPath;
    } catch {
      // Fall back to system ffprobe if bundled binary is not executable
    }
  }
  return 'ffprobe';
}

export interface VerifiedFirebaseUser {
  uid: string;
  email: string;
  emailVerified: boolean;
  phoneNumber?: string;
  displayName?: string;
  authTimeSec?: number;
  signInProvider?: string;
  providerIds?: string[];
}

export interface VideoProbeResult {
  durationSeconds: number;
  width: number;
  height: number;
  hasVideoStream: boolean;
  hasAudioStream: boolean;
  videoCodec: string;
  videoPixFmt?: string;
  videoProfile?: string;
  videoLevel?: number;
  videoCodecTag?: string;
  audioCodec: string;
  audioSampleRate?: number;
  audioChannels?: number;
  bitRate: number;
  formatName: string;
  fileSizeBytes: number;
  fps?: number;
  rotationDegrees?: number;
}

function parseFractionFps(rawRate?: string): number | undefined {
  const val = String(rawRate || '').trim();
  if (!val || val === '0/0') return undefined;
  if (val.includes('/')) {
    const [numStr, denStr] = val.split('/');
    const num = Number(numStr);
    const den = Number(denStr);
    if (Number.isFinite(num) && Number.isFinite(den) && den > 0 && num > 0) {
      return num / den;
    }
    return undefined;
  }
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export async function probeVideoFile(filePath: string): Promise<VideoProbeResult> {
  const stat = fs.statSync(filePath);
  const { stdout } = await execFileAsync(
    resolveFfprobeBinary(),
    ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath],
    { timeout: 20_000, maxBuffer: 4 * 1024 * 1024 },
  );
  const parsed = JSON.parse(stdout || '{}') as {
    format?: { duration?: string | number; format_name?: string; size?: string | number; bit_rate?: string | number };
    streams?: Array<{
      codec_type?: string;
      codec_name?: string;
      codec_tag_string?: string;
      pix_fmt?: string;
      profile?: string;
      level?: number;
      width?: number;
      height?: number;
      sample_rate?: string | number;
      channels?: number;
      duration?: string | number;
      avg_frame_rate?: string;
      r_frame_rate?: string;
      tags?: Record<string, string>;
      side_data_list?: Array<{ rotation?: number | string }>;
    }>;
  };
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video');
  const audioStream = streams.find((s) => s.codec_type === 'audio');
  const rawDuration = Number(parsed.format?.duration ?? videoStream?.duration ?? 0);

  let rotationDegrees = 0;
  const tagRot = Number(videoStream?.tags?.rotate || 0);
  if (Number.isFinite(tagRot) && tagRot !== 0) {
    rotationDegrees = tagRot;
  } else if (Array.isArray(videoStream?.side_data_list)) {
    for (const sd of videoStream.side_data_list) {
      const sdRot = Number(sd?.rotation || 0);
      if (Number.isFinite(sdRot) && sdRot !== 0) {
        rotationDegrees = sdRot;
        break;
      }
    }
  }
  const rawWidth = Number(videoStream?.width || 0);
  const rawHeight = Number(videoStream?.height || 0);
  const quarterTurn = Math.abs(Math.round(rotationDegrees)) % 180 === 90;
  const displayWidth = quarterTurn ? rawHeight : rawWidth;
  const displayHeight = quarterTurn ? rawWidth : rawHeight;
  const fps = parseFractionFps(videoStream?.avg_frame_rate) || parseFractionFps(videoStream?.r_frame_rate);
  const rawSampleRate = Number(audioStream?.sample_rate || 0);
  const rawLevel = Number(videoStream?.level || 0);

  return {
    durationSeconds: Number.isFinite(rawDuration) && rawDuration > 0 ? rawDuration : 0,
    width: displayWidth,
    height: displayHeight,
    hasVideoStream: Boolean(videoStream),
    hasAudioStream: Boolean(audioStream),
    videoCodec: String(videoStream?.codec_name || '').toLowerCase(),
    videoPixFmt: videoStream?.pix_fmt ? String(videoStream.pix_fmt).toLowerCase() : undefined,
    videoProfile: videoStream?.profile ? String(videoStream.profile).toLowerCase() : undefined,
    videoLevel: Number.isFinite(rawLevel) && rawLevel > 0 ? rawLevel : undefined,
    videoCodecTag: videoStream?.codec_tag_string ? String(videoStream.codec_tag_string).toLowerCase() : undefined,
    audioCodec: String(audioStream?.codec_name || '').toLowerCase(),
    audioSampleRate: Number.isFinite(rawSampleRate) && rawSampleRate > 0 ? rawSampleRate : undefined,
    audioChannels: typeof audioStream?.channels === 'number' ? audioStream.channels : undefined,
    bitRate: Number(parsed.format?.bit_rate || 0),
    formatName: String(parsed.format?.format_name || '').toLowerCase(),
    fileSizeBytes: Number(parsed.format?.size || stat.size || 0),
    fps,
    rotationDegrees,
  };
}

class VideoOptimizationError extends Error {
  public readonly httpStatus: number;
  public readonly code: string;

  constructor(message: string, code = 'VIDEO_OPTIMIZATION_FAILED', httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

const MAX_AVATAR_RAW_BYTES = 10 * 1024 * 1024;
const MAX_AVATAR_OPTIMIZED_BYTES = 2 * 1024 * 1024;
const MAX_AVATAR_LONG_EDGE_PX = 512;
const MAX_AVATAR_SOURCE_DIMENSION_PX = 8192;

function isTemporarySupabaseSignedUrl(rawUrl: string): boolean {
  const clean = String(rawUrl || '').trim();
  if (!clean) return false;
  if (/\/storage\/v1\/object\/sign\//i.test(clean)) return true;
  if (/supabase\.co\/storage\/v1\//i.test(clean) && /[?&]token=/i.test(clean)) return true;
  return false;
}

function isAllowedGoogleAvatarUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'lh3.googleusercontent.com' || host.endsWith('.googleusercontent.com');
  } catch {
    return false;
  }
}

function isExternalOAuthAvatarUrl(rawUrl?: string): boolean {
  if (!rawUrl) return false;
  const clean = rawUrl.trim();
  return /^https?:\/\//i.test(clean) && !clean.startsWith('/api/media/');
}

function detectBufferMagicExtension(buf: Buffer): '.jpg' | '.png' | '.webp' | null {
  if (!buf || buf.length < 4) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buf.subarray(8, 12).toString('ascii') === 'WEBP'
  ) {
    return '.webp';
  }
  return null;
}

async function optimizeProfileAvatarImage(
  inputPath: string,
  tempDir: string,
  detectedExt: '.jpg' | '.png' | '.webp',
): Promise<{
  outputPath: string;
  ext: '.jpg' | '.png' | '.webp';
  mimeType: 'image/jpeg' | 'image/png' | 'image/webp';
  sizeBytes: number;
  width?: number;
  height?: number;
  wasCompressed: boolean;
  cleanupPaths: string[];
}> {
  const initialStat = fs.statSync(inputPath);
  const cleanupPaths: string[] = [];
  const mimeForExt = (e: '.jpg' | '.png' | '.webp') =>
    e === '.png' ? 'image/png' : e === '.webp' ? 'image/webp' : 'image/jpeg';

  let width: number | undefined;
  let height: number | undefined;
  try {
    const { stdout } = await execFileAsync(
      resolveFfprobeBinary(),
      ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'json', inputPath],
      { timeout: 8_000, maxBuffer: 512 * 1024 },
    );
    const parsed = JSON.parse(stdout || '{}') as {
      streams?: Array<{ width?: number; height?: number }>;
    };
    const stream = Array.isArray(parsed.streams) ? parsed.streams[0] : undefined;
    if (
      stream &&
      typeof stream.width === 'number' &&
      typeof stream.height === 'number' &&
      stream.width > 0 &&
      stream.height > 0
    ) {
      width = stream.width;
      height = stream.height;
    }
  } catch {
    // Minimal synthetic headers in unit tests may not decode via ffprobe; inspect size below
  }

  if (
    typeof width === 'number' &&
    typeof height === 'number' &&
    (width > MAX_AVATAR_SOURCE_DIMENSION_PX || height > MAX_AVATAR_SOURCE_DIMENSION_PX)
  ) {
    throw new VideoOptimizationError(
      `Las dimensiones de la fotografía (${width}x${height}) superan el límite máximo (${MAX_AVATAR_SOURCE_DIMENSION_PX}px).`,
      'AVATAR_DIMENSIONS_INVALID',
      400,
    );
  }

  const dimensionsKnown = typeof width === 'number' && typeof height === 'number';
  const fitsDimensions = dimensionsKnown && Math.max(width!, height!) <= MAX_AVATAR_LONG_EDGE_PX;
  const alreadyCompact =
    initialStat.size <= 300 * 1024 && (fitsDimensions || (!dimensionsKnown && initialStat.size <= 4096));

  if (alreadyCompact) {
    return {
      outputPath: inputPath,
      ext: detectedExt,
      mimeType: mimeForExt(detectedExt),
      sizeBytes: initialStat.size,
      width,
      height,
      wasCompressed: false,
      cleanupPaths,
    };
  }

  const outWebp = path.resolve(tempDir, `opt_avatar_${Date.now()}_${crypto.randomUUID()}.webp`);
  cleanupPaths.push(outWebp);
  try {
    await execFileAsync(
      resolveFfmpegBinary(),
      [
        '-y',
        '-i',
        inputPath,
        '-vf',
        `scale='min(${MAX_AVATAR_LONG_EDGE_PX},iw)':'min(${MAX_AVATAR_LONG_EDGE_PX},ih)':force_original_aspect_ratio=decrease`,
        '-map_metadata',
        '-1',
        '-c:v',
        'libwebp',
        '-quality',
        '82',
        '-frames:v',
        '1',
        outWebp,
      ],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
    );
    if (fs.existsSync(outWebp)) {
      const sz = fs.statSync(outWebp).size;
      if (sz > 0 && sz <= MAX_AVATAR_OPTIMIZED_BYTES) {
        return {
          outputPath: outWebp,
          ext: '.webp',
          mimeType: 'image/webp',
          sizeBytes: sz,
          width: width ? Math.min(width, MAX_AVATAR_LONG_EDGE_PX) : undefined,
          height: height ? Math.min(height, MAX_AVATAR_LONG_EDGE_PX) : undefined,
          wasCompressed: true,
          cleanupPaths,
        };
      }
    }
  } catch {
    // Fall back to resized JPEG pass if libwebp fails for any source image
  }

  const outJpg = path.resolve(tempDir, `opt_avatar_${Date.now()}_${crypto.randomUUID()}.jpg`);
  cleanupPaths.push(outJpg);
  try {
    await execFileAsync(
      resolveFfmpegBinary(),
      [
        '-y',
        '-i',
        inputPath,
        '-vf',
        `scale='min(${MAX_AVATAR_LONG_EDGE_PX},iw)':'min(${MAX_AVATAR_LONG_EDGE_PX},ih)':force_original_aspect_ratio=decrease`,
        '-map_metadata',
        '-1',
        '-c:v',
        'mjpeg',
        '-q:v',
        '4',
        '-frames:v',
        '1',
        outJpg,
      ],
      { timeout: 15_000, maxBuffer: 1024 * 1024 },
    );
    if (fs.existsSync(outJpg)) {
      const sz = fs.statSync(outJpg).size;
      if (sz > 0 && sz <= MAX_AVATAR_OPTIMIZED_BYTES) {
        return {
          outputPath: outJpg,
          ext: '.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: sz,
          width: width ? Math.min(width, MAX_AVATAR_LONG_EDGE_PX) : undefined,
          height: height ? Math.min(height, MAX_AVATAR_LONG_EDGE_PX) : undefined,
          wasCompressed: true,
          cleanupPaths,
        };
      }
    }
  } catch {
    // Fall through to size validation on original file
  }

  if (initialStat.size <= MAX_AVATAR_OPTIMIZED_BYTES) {
    return {
      outputPath: inputPath,
      ext: detectedExt,
      mimeType: mimeForExt(detectedExt),
      sizeBytes: initialStat.size,
      width,
      height,
      wasCompressed: false,
      cleanupPaths,
    };
  }

  throw new VideoOptimizationError(
    'No se pudo optimizar la fotografía dentro del límite de 2 MB.',
    'AVATAR_TOO_LARGE',
    400,
  );
}

function isMp4FaststartBeforeMdat(filePath: string): boolean {
  let fd: number | null = null;
  try {
    const stat = fs.statSync(filePath);
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(16);
    let offset = 0;
    let seenBoxes = 0;
    while (offset + 8 <= stat.size && seenBoxes < 64) {
      const readBytes = fs.readSync(fd, header, 0, 16, offset);
      if (readBytes < 8) break;
      const boxSize32 = header.readUInt32BE(0);
      const boxType = header.subarray(4, 8).toString('ascii');
      if (boxType === 'moov') return true;
      if (boxType === 'mdat') return false;
      let nextSize = boxSize32;
      if (boxSize32 === 1) {
        if (readBytes < 16) break;
        const bigSize = Number(header.readBigUInt64BE(8));
        if (!Number.isFinite(bigSize) || bigSize < 16) break;
        nextSize = bigSize;
      } else if (boxSize32 === 0) {
        break;
      } else if (boxSize32 < 8) {
        break;
      }
      offset += nextSize;
      seenBoxes += 1;
    }
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failure
      }
    }
  }
  return false;
}


interface FirebaseAppletConfig {
  apiKey: string;
  projectId: string;
  authDomain?: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

const FIREBASE_CONFIG_PATH = path.resolve(process.cwd(), 'firebase-applet-config.json');
let cachedFbConfig: { mtimeMs: number; value: FirebaseAppletConfig } | null = null;

function getFirebaseConfig(): FirebaseAppletConfig {
  try {
    const stat = fs.statSync(FIREBASE_CONFIG_PATH);
    if (cachedFbConfig && cachedFbConfig.mtimeMs === stat.mtimeMs) {
      return cachedFbConfig.value;
    }
    const parsed = JSON.parse(fs.readFileSync(FIREBASE_CONFIG_PATH, 'utf8')) as FirebaseAppletConfig;
    cachedFbConfig = { mtimeMs: stat.mtimeMs, value: parsed };
    return parsed;
  } catch {
    if (cachedFbConfig) return cachedFbConfig.value;
    throw new Error('No se pudo leer firebase-applet-config.json.');
  }
}

let cachedAppCheckJwks: { keys: Array<Record<string, unknown>>; expiresAtMs: number } | null = null;

async function verifyFirebaseAppCheckToken(
  token: string,
): Promise<{ valid: boolean; sub?: string; reason?: string }> {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) {
      return { valid: false, reason: 'Formato de token App Check inválido.' };
    }
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
      kid?: string;
      alg?: string;
    };
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
      iss?: string;
      aud?: string[];
      exp?: number;
      sub?: string;
    };

    const fbCfg = getFirebaseConfig();
    const projectNumber = String(fbCfg.messagingSenderId || '828712367991').trim();
    const nowSec = Math.floor(Date.now() / 1000);
    if (!payload.exp || payload.exp < nowSec) {
      return { valid: false, reason: 'Token de App Check expirado.' };
    }
    const expectedIss = `https://firebaseappcheck.googleapis.com/${projectNumber}`;
    if (payload.iss !== expectedIss) {
      return { valid: false, reason: 'Emisor de App Check no coincide con el proyecto.' };
    }
    const audList = Array.isArray(payload.aud) ? payload.aud : [];
    if (!audList.includes(`projects/${projectNumber}`) && !audList.includes(`projects/${fbCfg.projectId}`)) {
      return { valid: false, reason: 'Audiencia de App Check inválida.' };
    }

    if (!cachedAppCheckJwks || cachedAppCheckJwks.expiresAtMs <= Date.now()) {
      const jwksResp = await fetch('https://firebaseappcheck.googleapis.com/v1/jwks', {
        signal: AbortSignal.timeout(8000),
      });
      if (!jwksResp.ok) {
        return { valid: false, reason: 'No se pudo consultar JWKS de App Check.' };
      }
      const jwksJson = (await jwksResp.json()) as { keys?: Array<Record<string, unknown>> };
      cachedAppCheckJwks = {
        keys: Array.isArray(jwksJson.keys) ? jwksJson.keys : [],
        expiresAtMs: Date.now() + 60 * 60 * 1000,
      };
    }

    const jwk = cachedAppCheckJwks.keys.find((k) => k.kid === header.kid);
    if (!jwk) {
      return { valid: false, reason: 'Clave pública de App Check no encontrada.' };
    }

    const publicKey = crypto.createPublicKey({ key: jwk as crypto.JsonWebKey, format: 'jwk' });
    const verified = crypto.verify(
      'RSA-SHA256',
      Buffer.from(`${parts[0]}.${parts[1]}`),
      publicKey,
      Buffer.from(parts[2], 'base64url'),
    );
    if (!verified) {
      return { valid: false, reason: 'Firma criptográfica de App Check inválida.' };
    }
    return { valid: true, sub: payload.sub };
  } catch (err) {
    return { valid: false, reason: err instanceof Error ? err.message : 'Error verificando App Check.' };
  }
}

const ALLOWED_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.qt',
  '.m4v',
  '.webm',
  '.3gp',
  '.3gpp',
  '.3g2',
  '.mkv',
  '.avi',
  '.mpeg',
  '.mpg',
  '.ogv',
  '.ts',
  '.mts',
]);

const ALLOWED_IMAGE_EXTENSIONS = new Set(['.jpg', '.jpeg', '.png', '.webp', '.heic', '.heif']);

function isAllowedUploadFile(mimetype: string, originalname: string, allowExtensionlessVideo = false): boolean {
  const mime = String(mimetype || '').toLowerCase().trim();
  const ext = path.extname(String(originalname || '')).toLowerCase();

  if (mime.startsWith('video/')) return true;
  if (mime.startsWith('image/')) return true;
  if (mime === 'application/mp4' || mime === 'application/x-matroska') return true;
  if (!mime || mime === 'application/octet-stream' || mime === 'binary/octet-stream') {
    if (ALLOWED_VIDEO_EXTENSIONS.has(ext) || ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
      return true;
    }
    if (allowExtensionlessVideo && !ext) {
      return true;
    }
  }
  return false;
}

function atomicWriteBufferSync(targetPath: string, data: Buffer): void {
  if (!Buffer.isBuffer(data) || data.length <= 0) {
    throw new Error('Se rechazó escritura vacía (0 bytes) para proteger la integridad del archivo.');
  }
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(targetPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(tmpPath, 'w');
    fs.writeSync(fd, data, 0, data.length);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    const st = fs.statSync(tmpPath);
    if (st.size !== data.length || st.size <= 0) {
      throw new Error(`Escritura temporal incompleta (${st.size}/${data.length} bytes).`);
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
    throw err;
  }
}

function atomicCopyFileSync(srcPath: string, destPath: string): void {
  const srcStat = fs.statSync(srcPath);
  if (!srcStat.isFile() || srcStat.size <= 0) {
    throw new Error('El archivo origen está vacío (0 bytes) y no puede copiarse.');
  }
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(dir, `.${path.basename(destPath)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    fs.copyFileSync(srcPath, tmpPath);
    const dstStat = fs.statSync(tmpPath);
    if (dstStat.size !== srcStat.size || dstStat.size <= 0) {
      throw new Error(`Copia temporal incompleta (${dstStat.size}/${srcStat.size} bytes).`);
    }
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch { /* ignore */ }
    throw err;
  }
}

function detectMediaMagicExtension(filePath: string): string | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(512);
    const bytesRead = fs.readSync(fd, buf, 0, 512, 0);
    fs.closeSync(fd);
    if (bytesRead < 4) return null;

    const ftypIdx = buf.subarray(0, bytesRead).indexOf('ftyp');
    if (ftypIdx >= 4 && ftypIdx + 8 <= bytesRead) {
      const brand = buf.subarray(ftypIdx + 4, ftypIdx + 8).toString('ascii').toLowerCase();
      if (brand.startsWith('qt')) return '.mov';
      if (brand.startsWith('3gp')) return '.3gp';
      return '.mp4';
    }
    if (buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
      return '.webm';
    }
    if (
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'AVI '
    ) {
      return '.avi';
    }
    if (buf.subarray(0, 4).toString('ascii') === 'OggS') return '.ogv';
    if (buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && (buf[3] === 0xba || buf[3] === 0xb3)) {
      return '.mpg';
    }
    if (buf[0] === 0x47) return '.ts';
    if (bytesRead >= 8 && ['moov', 'mdat', 'wide', 'free'].includes(buf.subarray(4, 8).toString('ascii'))) {
      return '.mov';
    }
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
    if (
      bytesRead >= 12 &&
      buf.subarray(0, 4).toString('ascii') === 'RIFF' &&
      buf.subarray(8, 12).toString('ascii') === 'WEBP'
    ) {
      return '.webp';
    }
    return null;
  } catch {
    return null;
  }
}

function resolveExtension(fileName: string, mimeType: string, detectedExt?: string | null): string {
  const ext = path.extname(fileName || '').toLowerCase().replace(/[^a-z0-9.]/g, '');
  if (ALLOWED_VIDEO_EXTENSIONS.has(ext) || ALLOWED_IMAGE_EXTENSIONS.has(ext)) {
    return ext;
  }
  if (detectedExt && (ALLOWED_VIDEO_EXTENSIONS.has(detectedExt) || ALLOWED_IMAGE_EXTENSIONS.has(detectedExt))) {
    return detectedExt;
  }
  const mime = String(mimeType || '').toLowerCase();
  if (mime.includes('webm')) return '.webm';
  if (mime.includes('quicktime')) return '.mov';
  if (mime.includes('3gpp')) return '.3gp';
  if (mime.includes('matroska')) return '.mkv';
  if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
  if (mime.includes('png')) return '.png';
  if (mime.includes('webp')) return '.webp';
  return '.mp4';
}

interface AuthenticatedRequest extends Request {
  authUser?: VerifiedFirebaseUser;
  authIdToken?: string;
  uploadTraceId?: string;
  uploadTraceStartMs?: number;
  authMethod?: string;
}

function isUserAdmin(user: VerifiedFirebaseUser): boolean {
  return Boolean(
    user.emailVerified &&
      user.email &&
      AUTHORIZED_CREATOR_EMAILS.has(user.email.trim().toLowerCase()),
  );
}

function getExemptUidAllowlist(): Set<string> {
  const raw = String(process.env.UPLOAD_QUEUE_EXEMPT_UIDS || '').trim();
  if (!raw) return new Set();
  return new Set(
    raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
}

function isUploadQueueExemptUser(user: VerifiedFirebaseUser): boolean {
  if (isUserAdmin(user)) return true;
  if (getExemptUidAllowlist().has(user.uid)) return true;
  return false;
}

function isVerifiedIdentity(user: VerifiedFirebaseUser): boolean {
  return Boolean(
    user.emailVerified ||
      user.phoneNumber ||
      user.signInProvider === 'phone' ||
      user.providerIds?.includes('phone'),
  );
}

function createGeminiClient(): GoogleGenAI | null {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey || apiKey === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function computeFileSha256(filePath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function computeBufferSha256(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function evaluateVideoModeration(
  title: string,
  segmentType: 'paid' | 'free',
  durationSeconds: number,
  framesBase64: string[],
): Promise<{
  decision: 'clean' | 'flagged' | 'rejected';
  confidence: number;
  reasons: string[];
  summary: string;
}> {
  const ai = createGeminiClient();
  if (!ai) {
    return {
      decision: 'flagged',
      confidence: 0.5,
      reasons: ['Revisión humana requerida (GEMINI_API_KEY no configurada en entorno)'],
      summary: 'Video enviado a revisión previa en TELL TV CREATOR antes de emitir.',
    };
  }

  try {
    const parts: Array<{ text: string } | { inlineData: { mimeType: string; data: string } }> = [
      {
        text: `Analiza este video candidato a transmisión mundial en TELL TV.
Título: "${String(title).slice(0, 140)}"
Tipo de turno: ${segmentType === 'paid' ? '1 minuto' : '1 minuto'}
Duración: ${Number(durationSeconds).toFixed(1)}s.
Evalúa si los fotogramas y el título cumplen las normas de TELL TV (sin violencia gráfica, contenido sexual explícito, desnudez, acoso, odio, actividades peligrosas ilegales ni estafas).
- Si el contenido es claramente seguro y apto para todo público, devuelve decision="clean".
- Si hay elementos dudosos o ambiguos que requieren confirmación humana en TELL TV CREATOR, devuelve decision="flagged".
- Si viola claramente las políticas, devuelve decision="rejected".`,
      },
    ];

    const safeFrames = Array.isArray(framesBase64) ? framesBase64.slice(0, 3) : [];
    for (const frame of safeFrames) {
      const cleaned = frame.replace(/^data:image\/[a-z]+;base64,/, '');
      if (cleaned.length > 100 && cleaned.length < 3_000_000) {
        parts.push({ inlineData: { mimeType: 'image/jpeg', data: cleaned } });
      }
    }

    const aiResp = await Promise.race([
      ai.models.generateContent({
        model: 'gemini-4-hydrogen',
        contents: { parts },
        config: {
          responseMimeType: 'application/json',
          responseSchema: {
            type: Type.OBJECT,
            properties: {
              decision: { type: Type.STRING, description: 'clean, flagged, or rejected' },
              confidence: { type: Type.NUMBER, description: 'Confidence 0 to 1' },
              reasons: { type: Type.ARRAY, items: { type: Type.STRING } },
              summary: { type: Type.STRING, description: 'Brief Spanish moderation summary' },
            },
          },
        },
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('Tiempo agotado en moderación')), 10_000),
      ),
    ]);

    const parsed = JSON.parse((aiResp.text || '{}').trim()) as {
      decision?: string;
      confidence?: number;
      reasons?: string[];
      summary?: string;
    };
    const decision: 'clean' | 'flagged' | 'rejected' =
      parsed.decision === 'clean' || parsed.decision === 'flagged' || parsed.decision === 'rejected'
        ? parsed.decision
        : 'flagged';
    return {
      decision,
      confidence: Number(parsed.confidence || 0.8),
      reasons: Array.isArray(parsed.reasons) ? parsed.reasons.slice(0, 6) : [],
      summary: parsed.summary
        ? String(parsed.summary).slice(0, 580)
        : decision === 'clean'
        ? 'Aprobado automáticamente y programado para transmisión.'
        : decision === 'rejected'
        ? 'Contenido rechazado por políticas de TELL TV.'
        : 'Contenido marcado como dudoso; pendiente de revisión en TELL TV CREATOR.',
    };
  } catch (err) {
    return {
      decision: 'flagged',
      confidence: 0.4,
      reasons: ['Contenido dudoso o análisis automático no concluyente'],
      summary: `Enviado a revisión humana en TELL TV CREATOR (${
        err instanceof Error ? err.message.slice(0, 120) : 'verificación manual'
      }).`,
    };
  }
}

export interface TellTvAppOptions {
  dataDir?: string;
  dbPath?: string;
  uploadsDir?: string;
  legacyStorePath?: string;
  env?: PaymentEnvironment;
  storageAdapter?: StorageObjectAdapter;
  supabaseAdapter?: SupabaseStorageAdapter | null;
  avatarSupabaseAdapter?: SupabaseStorageAdapter | null;
  allowLocalAvatarFallback?: boolean;
  identityAdapter?: AccountIdentityAdapter;
  webhookSecretOverride?: string;
  verifyTokenOverride?: (token: string) => Promise<VerifiedFirebaseUser>;
  recentAuthWindowSeconds?: number;
  moderationOverride?: (
    title: string,
    segmentType: 'paid' | 'free',
    durationSeconds: number,
    framesBase64: string[],
  ) => Promise<{
    decision: 'clean' | 'flagged' | 'rejected';
    confidence: number;
    reasons: string[];
    summary: string;
  }>;
  enableAutoSweep?: boolean;
  mountFrontend?: boolean;
  reservationWindowMs?: number;
  presenceTtlMs?: number;
  stalledUploadSlotReleaseMs?: number;
  cleanupIntervalMs?: number;
  ffmpegPathOverride?: string | null;
  hlsTempCacheMaxBytes?: number;
  hlsGraceMs?: number;
  disableHlsPrewarm?: boolean;
  playbackDeliveryMode?: 'hybrid_http_p2p' | 'p2p_only';
  nowProvider?: () => number;
  sendFcmOverride?: (payload: {
    tokens: string[];
    notification: { title: string; body: string };
    data: Record<string, string>;
    android: { priority: 'high'; notification: { channelId: string; tag: string; clickAction: string } };
    webpush: {
      headers: Record<string, string>;
      fcmOptions: { link: string };
      notification: {
        title: string;
        body: string;
        icon: string;
        badge: string;
        tag: string;
        renotify: boolean;
      };
    };
  }) => Promise<{
    successCount: number;
    failureCount: number;
    responses: Array<{ success: boolean; errorCode?: string; errorMessage?: string }>;
  }>;
}

export async function createTellTvApp(options: TellTvAppOptions = {}): Promise<{
  app: Express;
  db: TellTvDb;
  uploadsDir: string;
  activeEnv: PaymentEnvironment;
  storageAdapter: StorageObjectAdapter;
  identityAdapter: AccountIdentityAdapter;
  bucketName: string;
  p2pSignaling: P2pSignalingCoordinator;
  p2pMetrics: P2pMetricsTracker;
  attachWebSocketUpgrade: (httpServer: http.Server) => void;
  ensureVideoHlsPrepared: (videoId: string) => Promise<void>;
  runCleanupSweep: (opts?: {
    nowMs?: number;
    graceMs?: number;
    orphanFileGraceMs?: number;
    scanStorageOrphans?: boolean;
    runRetention?: boolean;
    workerId?: string;
  }) => Promise<{
    enqueuedCount: number;
    verifiedDeletedCount: number;
    retryingCount: number;
    permanentFailedCount: number;
    expiredReservationsCount: number;
    bytesFreed?: number;
    hlsDirsCleaned?: number;
    systemVerifiedCount: number;
    systemRetryingCount: number;
    commentsPurge?: {
      deletedComments: number;
      deletedReports: number;
      purgedVideoIds: string[];
    };
    dailyGuatemalaPurge?: ReturnType<TellTvDb['runDailyGuatemala1203Purge']>;
    retentionPurge?: ReturnType<TellTvDb['runRetentionPurge']>;
  }>;
  stopTimers: () => void;
}> {
  const getServerNowMs = (): number =>
    options.nowProvider ? Number(options.nowProvider()) : Date.now();
  const dataDir = options.dataDir || path.resolve(process.cwd(), '.telltv-server');
  const uploadsDir = options.uploadsDir || path.resolve(dataDir, 'uploads');
  const partialsDir = path.resolve(uploadsDir, 'partials');
  const hlsRootDir = path.resolve(uploadsDir, 'hls');
  const legacyStorePath = options.legacyStorePath ?? path.resolve(dataDir, 'store.json');
  const sqliteDbPath = options.dbPath || path.resolve(dataDir, 'telltv.db');
  const activeEnv: PaymentEnvironment =
    options.env || (process.env.RECURRENTE_ENV === 'live' ? 'live' : 'sandbox');
  const isProductionRuntime =
    process.env.NODE_ENV === 'production' ||
    process.env.RENDER === 'true' ||
    Boolean(process.env.K_SERVICE);
  const requestedPlaybackMode: 'hybrid_http_p2p' | 'p2p_only' =
    options.playbackDeliveryMode ||
    (process.env.PLAYBACK_DELIVERY_MODE === 'hybrid_http_p2p' ? 'hybrid_http_p2p' : 'p2p_only');
  if (isProductionRuntime && !options.playbackDeliveryMode && requestedPlaybackMode !== 'p2p_only') {
    console.warn(
      '[TELLTV-P2P] PLAYBACK_DELIVERY_MODE=hybrid_http_p2p ignored in production; enforcing strict p2p_only.',
    );
  }
  const activePlaybackMode: 'hybrid_http_p2p' | 'p2p_only' =
    isProductionRuntime && !options.playbackDeliveryMode ? 'p2p_only' : requestedPlaybackMode;
  const isP2pOnlyMode = activePlaybackMode === 'p2p_only';
  const effectiveMaxUploadBytes = MAX_CLIENT_OPTIMIZED_VIDEO_BYTES;

  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(partialsDir, { recursive: true });
  fs.mkdirSync(hlsRootDir, { recursive: true });
  let verifySignalJoinHandler: VerifySignalJoinFn = async () => ({
    authorized: false,
    reason: 'Coordinador P2P inicializando.',
  });
  const p2pSignaling = new P2pSignalingCoordinator({
    path: '/api/p2p/signal',
    verifySignalJoin: (params) => verifySignalJoinHandler(params),
  });
  const p2pMetrics = new P2pMetricsTracker();

  const fbCfg = getFirebaseConfig();
  const bucketName = fbCfg.storageBucket || `${fbCfg.projectId}.firebasestorage.app`;
  const tellDb = new TellTvDb(sqliteDbPath, legacyStorePath, activeEnv);
  // Recover any stale deletion locks left in 'processing' by an earlier process/crash
  tellDb.recoverStaleDeletionLocks(0);
  const firebaseAdminState = initOrGetFirebaseAdminApp({
    projectId: fbCfg.projectId,
    storageBucket: bucketName,
  });
  const adminApp = firebaseAdminState.app;
  let fcmLastRealSendVerified = false;
  const isFcmServerCredentialsConfigured = (): boolean =>
    Boolean(options.sendFcmOverride || (firebaseAdminState.initialized && firebaseAdminState.hasExplicitCredential));
  const getFcmReadinessState = ():
    | 'override_test'
    | 'credentials_present_unverified'
    | 'credentials_invalid'
    | 'adc_unverified'
    | 'missing_credentials' => {
    if (options.sendFcmOverride) return 'override_test';
    if (firebaseAdminState.blocked) return 'credentials_invalid';
    if (firebaseAdminState.hasExplicitCredential && firebaseAdminState.initialized) {
      return 'credentials_present_unverified';
    }
    if (firebaseAdminState.mode === 'adc_default') return 'adc_unverified';
    return 'missing_credentials';
  };
  if (options.mountFrontend !== false) {
    console.info(
      `[TELLTV-FIREBASE-ADMIN] mode=${firebaseAdminState.mode} projectId=${fbCfg.projectId} projectIdMatches=${String(firebaseAdminState.projectIdMatches)} initialized=${String(firebaseAdminState.initialized)} errorCode=${firebaseAdminState.errorCode || 'NONE'}`,
    );
    if (firebaseAdminState.mode === 'missing') {
      console.warn(
        '[TELLTV-FIREBASE-ADMIN] Sin credenciales explícitas (configura FIREBASE_SERVICE_ACCOUNT_JSON o GOOGLE_APPLICATION_CREDENTIALS).',
      );
    } else if (firebaseAdminState.mode === 'adc_default') {
      console.warn(
        '[TELLTV-FIREBASE-ADMIN] Usando ADC del entorno; verifica permisos sobre el proyecto telltv-138e6 o configura credenciales explícitas para FCM/Firestore.',
      );
    }
  }
  const baseFirebaseAdapter =
    options.storageAdapter || new FirebaseAdminStorageAdapter(fbCfg.projectId, bucketName);
  const supabaseAdapter =
    options.supabaseAdapter !== undefined
      ? options.supabaseAdapter
      : SupabaseStorageAdapter.fromEnv();
  const supabaseEnvStartup = getSupabaseEnvConfigStatus();
  if (!supabaseAdapter && isProductionRuntime && options.mountFrontend !== false) {
    const reasonMsg = supabaseEnvStartup.secretKeyInvalidPublic
      ? 'SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon); se requiere la clave Secret (sb_secret_... / service_role).'
      : `Faltan variables requeridas: ${supabaseEnvStartup.missingSecrets.join(', ') || 'SUPABASE_URL / SUPABASE_SECRET_KEY'}.`;
    console.error(
      `[TELLTV-SUPABASE] Almacenamiento local de videos DESHABILITADO en producción. ${reasonMsg}`,
    );
  } else if (
    options.mountFrontend !== false &&
    !supabaseAdapter &&
    (supabaseEnvStartup.missingSecrets.length > 0 || supabaseEnvStartup.secretKeyInvalidPublic)
  ) {
    const waitDetail = supabaseEnvStartup.secretKeyInvalidPublic
      ? 'SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon).'
      : `agrega en Secrets: ${supabaseEnvStartup.missingSecrets.join(', ')}`;
    console.warn(`[TELL TV] Supabase Storage en espera; ${waitDetail}`);
  }

  interface AvatarTraceEvent {
    ts: string;
    traceId: string;
    event:
      | 'avatar_upload_ok'
      | 'avatar_upload_failed'
      | 'avatar_fetch_ok'
      | 'avatar_signed_url_expired'
      | 'avatar_missing'
      | 'avatar_deletion_pending'
      | 'avatar_sync_error'
      | 'avatar_migration';
    uid?: string;
    bucket?: string;
    objectPath?: string;
    storageProvider?: 'supabase' | 'local' | 'external_oauth';
    confirmed?: boolean;
    error?: string;
    details?: Record<string, unknown>;
  }
  const avatarTraceBuffer: AvatarTraceEvent[] = [];
  const recordAvatarTrace = (evt: Omit<AvatarTraceEvent, 'ts'>): void => {
    const cleanErr = evt.error
      ? evt.error
          .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
          .replace(/sb_(secret|publishable)_[A-Za-z0-9._-]+/gi, 'sb_$1_[REDACTED]')
          .replace(/eyJ[A-Za-z0-9._-]{12,}/g, '[JWT_REDACTED]')
          .slice(0, 300)
      : undefined;
    const entry: AvatarTraceEvent = {
      ts: new Date().toISOString(),
      ...evt,
      ...(cleanErr ? { error: cleanErr } : {}),
    };
    avatarTraceBuffer.push(entry);
    const traceCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    while (avatarTraceBuffer.length > 0 && (avatarTraceBuffer.length > 120 || avatarTraceBuffer[0].ts < traceCutoffIso)) {
      avatarTraceBuffer.shift();
    }
    const line = `[TELLTV-AVATAR-TRACE] ${JSON.stringify(entry)}`;
    if (
      evt.event === 'avatar_upload_failed' ||
      evt.event === 'avatar_missing' ||
      evt.event === 'avatar_sync_error'
    ) {
      console.error(line);
    } else if (options.mountFrontend !== false) {
      console.info(line);
    }
  };

  let cachedAvatarResolution: {
    expiresAtMs: number;
    adapter: SupabaseStorageAdapter | null;
    inspection: SupabaseAvatarBucketInspection;
  } | null = null;

  const resolveAvatarBucketAdapter = async (
    forceRefresh = false,
  ): Promise<{
    adapter: SupabaseStorageAdapter | null;
    inspection: SupabaseAvatarBucketInspection;
  }> => {
    if (options.avatarSupabaseAdapter !== undefined) {
      const fixed = options.avatarSupabaseAdapter;
      if (fixed && supabaseAdapter && fixed.bucketName.toLowerCase() === supabaseAdapter.bucketName.toLowerCase()) {
        throw new Error(
          `Configuración inválida: el bucket de perfiles ("${fixed.bucketName}") no puede ser igual al bucket de videos ("${supabaseAdapter.bucketName}").`,
        );
      }
      return {
        adapter: fixed,
        inspection: {
          configuredName: fixed?.bucketName || DEFAULT_SUPABASE_AVATAR_BUCKET,
          exists: Boolean(fixed),
          bucketId: fixed?.bucketName || null,
          bucketName: fixed?.bucketName || null,
          isPrivate: fixed ? true : null,
          availableBuckets: fixed ? [fixed.bucketName] : [],
        },
      };
    }

    const now = Date.now();
    if (!forceRefresh && cachedAvatarResolution && cachedAvatarResolution.expiresAtMs > now) {
      return {
        adapter: cachedAvatarResolution.adapter,
        inspection: cachedAvatarResolution.inspection,
      };
    }

    const envProbeAdapter = SupabaseStorageAdapter.fromAvatarEnv(undefined, {
      onSignedUrlEvent: (sEvt) => {
        if (sEvt.event === 'signed_url_expired_renewed') {
          recordAvatarTrace({
            traceId: `av_sig_${Date.now().toString(36)}`,
            event: 'avatar_signed_url_expired',
            bucket: sEvt.bucket,
            objectPath: sEvt.path,
            storageProvider: 'supabase',
          });
        }
      },
    });
    const probeClient = envProbeAdapter?.client || supabaseAdapter?.client || null;
    const videoBucket = supabaseAdapter?.bucketName || supabaseEnvStartup.bucket || DEFAULT_SUPABASE_BUCKET;
    const configuredAvatarBucket = sanitizeSupabaseAvatarBucketInput(
      process.env.SUPABASE_AVATAR_BUCKET || '',
      videoBucket,
    );

    if (!probeClient) {
      const inspection: SupabaseAvatarBucketInspection = {
        configuredName: configuredAvatarBucket,
        exists: false,
        bucketId: null,
        bucketName: null,
        isPrivate: null,
        availableBuckets: [],
        error: 'Faltan credenciales de Supabase en Secrets.',
      };
      cachedAvatarResolution = { expiresAtMs: now + 15_000, adapter: null, inspection };
      return { adapter: null, inspection };
    }

    const inspection = await inspectSupabaseAvatarBucket(
      probeClient,
      configuredAvatarBucket,
      videoBucket,
    );
    let resolvedAdapter: SupabaseStorageAdapter | null = null;
    if (inspection.exists && inspection.bucketId) {
      resolvedAdapter = SupabaseStorageAdapter.fromAvatarEnv(inspection.bucketId, {
        onSignedUrlEvent: (sEvt) => {
          if (sEvt.event === 'signed_url_expired_renewed') {
            recordAvatarTrace({
              traceId: `av_sig_${Date.now().toString(36)}`,
              event: 'avatar_signed_url_expired',
              bucket: sEvt.bucket,
              objectPath: sEvt.path,
              storageProvider: 'supabase',
            });
          }
        },
      });
    }
    cachedAvatarResolution = {
      expiresAtMs: now + (resolvedAdapter ? 60_000 : 15_000),
      adapter: resolvedAdapter,
      inspection,
    };
    return { adapter: resolvedAdapter, inspection };
  };

  const initialStaticAvatarAdapter =
    options.avatarSupabaseAdapter !== undefined
      ? options.avatarSupabaseAdapter
      : SupabaseStorageAdapter.fromAvatarEnv(undefined, {
          onSignedUrlEvent: (sEvt) => {
            if (sEvt.event === 'signed_url_expired_renewed') {
              recordAvatarTrace({
                traceId: `av_sig_${Date.now().toString(36)}`,
                event: 'avatar_signed_url_expired',
                bucket: sEvt.bucket,
                objectPath: sEvt.path,
                storageProvider: 'supabase',
              });
            }
          },
        });

  const allowLocalAvatarFallback =
    options.allowLocalAvatarFallback ??
    (options.mountFrontend === false &&
      options.avatarSupabaseAdapter === undefined &&
      !supabaseAdapter &&
      !process.env.SUPABASE_URL);

  const storageAdapter = new CompositeStorageAdapter(
    baseFirebaseAdapter,
    supabaseAdapter,
    initialStaticAvatarAdapter,
  );
  const identityAdapter =
    options.identityAdapter ||
    new FirebaseAdminIdentityAdapter(fbCfg.projectId, bucketName, fbCfg.firestoreDatabaseId);
  const restCleaner = new UserScopedFirebaseRestCleaner({
    projectId: fbCfg.projectId,
    apiKey: fbCfg.apiKey,
    storageBucket: bucketName,
    firestoreDatabaseId: fbCfg.firestoreDatabaseId,
  });
  const serverSecretSalt = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
  if (process.env.NODE_ENV === 'production' && !process.env.SESSION_SECRET) {
    console.warn(
      '[TELLTV-SECURITY] SESSION_SECRET is not set; using ephemeral in-memory key. Signed tokens will reset on container restart.',
    );
  }
  const reservationWindowMs = Math.min(
    2000,
    Math.max(20, Number(options.reservationWindowMs ?? DEFAULT_RESERVATION_WINDOW_MS) || 180),
  );
  const activeAvatarUploadsByUid = new Set<string>();
  const avatarUploadIdempotencyCache = new Map<string, { expiresAtMs: number; payload: Record<string, unknown> }>();
  const avatarExistenceCache = new Map<string, { exists: boolean; expiresAtMs: number }>();

  interface UploadTraceEvent {
    ts: string;
    traceId: string;
    stage: string;
    method: string;
    endpoint: string;
    status: 'info' | 'ok' | 'failed';
    httpStatus?: number;
    responseContentType?: string;
    uid?: string;
    authMethod?: string;
    bucket?: string;
    objectPath?: string;
    durationMs?: number;
    error?: string;
    details?: Record<string, unknown>;
  }

  const uploadTraceBuffer: UploadTraceEvent[] = [];
  const legacyUploadTraceLogPath = path.resolve(dataDir, 'upload-traces.log');
  try {
    if (fs.existsSync(legacyUploadTraceLogPath)) {
      fs.unlinkSync(legacyUploadTraceLogPath);
    }
  } catch {
    // Non-fatal cleanup of legacy trace log
  }

  const sanitizeTraceError = (err: unknown): string | undefined => {
    if (!err) return undefined;
    const raw = err instanceof Error ? err.message : String(err);
    return raw
      .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
      .replace(/sb_(secret|publishable)_[A-Za-z0-9._-]+/gi, 'sb_$1_[REDACTED]')
      .replace(/eyJ[A-Za-z0-9._-]{12,}/g, '[JWT_REDACTED]')
      .slice(0, 320);
  };

  const recordUploadTrace = (
    req: AuthenticatedRequest,
    stage: string,
    status: 'info' | 'ok' | 'failed',
    extra: Partial<Omit<UploadTraceEvent, 'ts' | 'traceId' | 'stage' | 'method' | 'endpoint' | 'status'>> = {},
  ): void => {
    if (!req.uploadTraceId) return;
    const entry: UploadTraceEvent = {
      ts: new Date().toISOString(),
      traceId: req.uploadTraceId,
      stage,
      method: req.method,
      endpoint: req.path,
      status,
      ...(req.authUser?.uid ? { uid: req.authUser.uid } : {}),
      ...(req.authMethod ? { authMethod: req.authMethod } : {}),
      ...extra,
      ...(extra.error ? { error: sanitizeTraceError(extra.error) } : {}),
    };
    uploadTraceBuffer.push(entry);
    const traceCutoffIso = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    while (uploadTraceBuffer.length > 0 && (uploadTraceBuffer.length > 150 || uploadTraceBuffer[0].ts < traceCutoffIso)) {
      uploadTraceBuffer.shift();
    }

    const logLine = `[TELLTV-UPLOAD-TRACE] ${JSON.stringify(entry)}`;
    if (status === 'failed') {
      console.error(logLine);
    } else if (options.mountFrontend !== false) {
      console.info(logLine);
    }
    // Minimal retention: upload traces are kept only short-TTL in memory and NEVER accumulated on disk.
  };

  const buildUniqueVideoObjectPath = (params: {
    uid: string;
    cycleId?: string;
    ext: string;
    isAdminUpload: boolean;
  }): string => {
    const safeUid = sanitizeStoragePathSegment(params.uid, 'user');
    const safeCycle = sanitizeStoragePathSegment(
      params.cycleId || '',
      params.isAdminUpload ? 'bank' : 'current',
    );
    const cleanExt = /^\.[a-z0-9]{1,8}$/i.test(params.ext) ? params.ext.toLowerCase() : '.mp4';
    const uniqueFileName = `${Date.now()}_${crypto.randomUUID()}${cleanExt}`;
    return params.isAdminUpload
      ? `admin/${safeCycle}/${uniqueFileName}`
      : `users/${safeUid}/${safeCycle}/${uniqueFileName}`;
  };

  const resolveCanonicalSupabasePath = (
    rawPath: string | null | undefined,
    targetBucket?: string,
  ): string | undefined => {
    const raw = String(rawPath || '').trim();
    if (!raw) return undefined;
    try {
      const effectiveBucket = targetBucket || supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket;
      const normalized = normalizeSupabaseObjectPath(raw, effectiveBucket);
      return isSupabaseStoragePath(normalized) ? normalized : undefined;
    } catch {
      return undefined;
    }
  };

  const signPlaybackToken = (targetKey: string, ttlSeconds = 7200, fixedExpSec?: number): string => {
    const exp =
      typeof fixedExpSec === 'number' && Number.isFinite(fixedExpSec) && fixedExpSec > 0
        ? Math.floor(fixedExpSec)
        : Math.floor(Date.now() / 1000) + ttlSeconds;
    const sig = crypto
      .createHmac('sha256', serverSecretSalt)
      .update(`${targetKey}:${exp}`)
      .digest('base64url');
    return `${exp}.${sig}`;
  };

  const verifyPlaybackToken = (targetKey: string, token: string): boolean => {
    if (!token || !targetKey) return false;
    const [expRaw, sig] = String(token).split('.');
    const exp = Number(expRaw);
    if (!sig || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
      return false;
    }
    const expected = crypto
      .createHmac('sha256', serverSecretSalt)
      .update(`${targetKey}:${exp}`)
      .digest('base64url');
    if (expected.length !== sig.length) return false;
    return crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
  };

  const signP2pSignalToken = (
    videoId: string,
    role: 'seed' | 'peer',
    fixedExpSec?: number,
  ): string => {
    const exp =
      typeof fixedExpSec === 'number' && Number.isFinite(fixedExpSec) && fixedExpSec > 0
        ? Math.floor(fixedExpSec)
        : Math.floor(Date.now() / 1000) + 7200;
    const sig = crypto
      .createHmac('sha256', serverSecretSalt)
      .update(`p2p_sig:${videoId}:${role}:${exp}`)
      .digest('base64url');
    return `${role}.${exp}.${sig}`;
  };

  const verifyP2pSignalToken = (
    videoId: string,
    token: string,
  ): { valid: boolean; role?: 'seed' | 'peer' } => {
    if (!videoId || !token) return { valid: false };
    const [roleRaw, expRaw, sig] = String(token).split('.');
    const role: 'seed' | 'peer' | null =
      roleRaw === 'seed' ? 'seed' : roleRaw === 'peer' ? 'peer' : null;
    const exp = Number(expRaw);
    if (!role || !sig || !Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
      return { valid: false };
    }
    const expected = crypto
      .createHmac('sha256', serverSecretSalt)
      .update(`p2p_sig:${videoId}:${role}:${exp}`)
      .digest('base64url');
    if (expected.length !== sig.length) return { valid: false };
    const ok = crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(sig));
    return ok ? { valid: true, role } : { valid: false };
  };

  const computeP2pManifestHash = (
    videoId: string,
    totalBytes: number,
    chunkSizeBytes: number,
    chunkHashes: string[],
  ): string => {
    return crypto
      .createHash('sha256')
      .update(`${videoId}|${totalBytes}|${chunkSizeBytes}|${chunkHashes.join(',')}`)
      .digest('hex');
  };

  const computeP2pChunkHashesFromFile = async (
    filePath: string,
    mimeType: string,
    durationSeconds: number,
    _callerFileHash?: string,
    videoId = 'draft',
  ): Promise<P2pChunkManifest> => {
    const stat = fs.statSync(filePath);
    const totalBytes = Math.max(0, Number(stat.size || 0));
    const chunkSizeBytes = P2P_DEFAULT_CHUNK_SIZE_BYTES;
    const chunkHashes: string[] = [];
    const fullHash = crypto.createHash('sha256');
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.allocUnsafe(chunkSizeBytes);
    try {
      let offset = 0;
      while (offset < totalBytes) {
        const toRead = Math.min(chunkSizeBytes, totalBytes - offset);
        let filled = 0;
        while (filled < toRead) {
          const bytesRead = fs.readSync(fd, buf, filled, toRead - filled, offset + filled);
          if (bytesRead <= 0) {
            throw new Error(
              `Lectura incompleta del archivo de video (${offset + filled}/${totalBytes} B).`,
            );
          }
          filled += bytesRead;
        }
        const chunkView = buf.subarray(0, filled);
        fullHash.update(chunkView);
        chunkHashes.push(crypto.createHash('sha256').update(chunkView).digest('hex'));
        offset += filled;
      }
      if (offset !== totalBytes) {
        throw new Error(`Tamaño inconsistente al leer el video (${offset}/${totalBytes} B).`);
      }
    } finally {
      fs.closeSync(fd);
    }
    const resolvedFileHash = fullHash.digest('hex');
    return {
      videoId,
      totalBytes,
      chunkSizeBytes,
      chunkCount: chunkHashes.length,
      fileHash: resolvedFileHash,
      manifestHash: computeP2pManifestHash(videoId, totalBytes, chunkSizeBytes, chunkHashes),
      chunkHashes,
      mimeType: mimeType || 'video/mp4',
      durationSeconds: Number(durationSeconds || 0),
    };
  };

  const bindP2pManifestToVideo = (
    raw: unknown,
    videoId: string,
    fallback: {
      mimeType?: string;
      durationSeconds?: number;
      fileHash?: string;
      fileSizeBytes?: number;
    } = {},
  ): P2pChunkManifest | null => {
    if (!raw || typeof raw !== 'object') return null;
    const obj = raw as Partial<P2pChunkManifest>;
    if (!Array.isArray(obj.chunkHashes) || obj.chunkHashes.length === 0) return null;
    const cleanHashes: string[] = [];
    for (const h of obj.chunkHashes) {
      const n = normalizeHexSha256(h);
      if (!n) return null;
      cleanHashes.push(n);
    }
    const chunkSizeBytes = Number(obj.chunkSizeBytes || P2P_DEFAULT_CHUNK_SIZE_BYTES);
    const manifestTotalBytes = Number(obj.totalBytes || fallback.fileSizeBytes || 0);
    const expectedTotalBytes = Number(fallback.fileSizeBytes || 0);
    if (
      !Number.isFinite(chunkSizeBytes) ||
      chunkSizeBytes <= 0 ||
      !Number.isFinite(manifestTotalBytes) ||
      manifestTotalBytes <= 0
    ) {
      return null;
    }
    if (expectedTotalBytes > 0 && manifestTotalBytes !== expectedTotalBytes) {
      return null;
    }
    const manifestFileHash = normalizeHexSha256(obj.fileHash);
    const fallbackFileHash = normalizeHexSha256(fallback.fileHash);
    if (manifestFileHash && fallbackFileHash && manifestFileHash !== fallbackFileHash) {
      return null;
    }
    const resolvedFileHash = manifestFileHash || fallbackFileHash || '';
    const bound: P2pChunkManifest = {
      videoId,
      totalBytes: manifestTotalBytes,
      chunkSizeBytes,
      chunkCount: cleanHashes.length,
      fileHash: resolvedFileHash,
      manifestHash: computeP2pManifestHash(videoId, manifestTotalBytes, chunkSizeBytes, cleanHashes),
      chunkHashes: cleanHashes,
      mimeType: String(obj.mimeType || fallback.mimeType || 'video/mp4'),
      durationSeconds: Number(obj.durationSeconds || fallback.durationSeconds || 0),
    };
    return isValidP2pManifest(bound) ? bound : null;
  };

  const seedSyncFiles = new Map<string, { path: string; uid: string; expiresAtMs: number }>();

  const parseStoredManifest = (v: ServerVideoRecord): P2pChunkManifest | null => {
    if (!v.p2pManifestJson) return null;
    try {
      const parsed = JSON.parse(v.p2pManifestJson) as unknown;
      return isValidP2pManifest(parsed) && parsed.videoId === v.videoId ? parsed : null;
    } catch {
      return null;
    }
  };

  const getSpanishVideoStatusLabel = (v: ServerVideoRecord, nowMs = Date.now()): string => {
    if (v.status === 'saved') return 'Guardado';
    if (v.status === 'broadcasted') return 'Transmitido';
    if (v.status === 'cancelled') return 'Cancelado';
    if (v.status === 'expired') return 'Expirado';
    if (v.status === 'rejected') return 'Cancelado';
    if (v.status === 'pending_broadcast') return 'Pendiente de transmisión';
    if (v.status === 'scheduled' || v.status === 'approved') {
      const slot = v.cycleId && v.segmentNumber >= 1 ? buildSlotDefinition(v.cycleId, v.segmentNumber) : null;
      if (slot && slot.startEpochMs <= nowMs && slot.endEpochMs > nowMs) {
        return 'En transmisión';
      }
      if (slot && slot.startEpochMs - nowMs <= 15 * 60 * 1000 && slot.startEpochMs > nowMs) {
        return 'Pendiente de transmisión';
      }
      return 'Programado';
    }
    return 'Pendiente de transmisión';
  };

  const enrichVideoPlayback = (
    v: ServerVideoRecord,
    ttlSeconds = 7200,
    includeAdminModerationPreview = false,
  ): ServerVideoRecord & {
    playbackUrl?: string;
    hlsUrl?: string;
    moderationPreviewUrl?: string;
    p2pOnly: boolean;
    p2pManifest?: P2pChunkManifest;
    displayStatusLabel: string;
  } => {
    const hasMedia = Boolean(v.mediaUrl || v.supabasePath || v.storagePath);
    const adminModToken =
      includeAdminModerationPreview && hasMedia
        ? signPlaybackToken(`admin_mod:${v.videoId}`, ttlSeconds)
        : '';
    const moderationPreviewUrl =
      includeAdminModerationPreview && hasMedia
        ? `/api/creator/moderation-media/${encodeURIComponent(v.videoId)}?at=${adminModToken}`
        : undefined;
    const parsedManifest = parseStoredManifest(v) || undefined;
    return {
      ...v,
      playbackUrl: undefined,
      hlsUrl: undefined,
      moderationPreviewUrl,
      p2pOnly: isP2pOnlyMode,
      ...(parsedManifest ? { p2pManifest: parsedManifest } : {}),
      displayStatusLabel: getSpanishVideoStatusLabel(v),
    };
  };

  const getMimeTypeFromPath = (nameOrPath: string): string => {
    const ext = path.extname(String(nameOrPath || '')).toLowerCase();
    const mimeMap: Record<string, string> = {
      '.mp4': 'video/mp4',
      '.m4v': 'video/mp4',
      '.webm': 'video/webm',
      '.mov': 'video/quicktime',
      '.qt': 'video/quicktime',
      '.3gp': 'video/3gpp',
      '.3gpp': 'video/3gpp',
      '.3g2': 'video/3gpp2',
      '.mkv': 'video/x-matroska',
      '.avi': 'video/x-msvideo',
      '.mpeg': 'video/mpeg',
      '.mpg': 'video/mpeg',
      '.ogv': 'video/ogg',
      '.ts': 'video/mp2t',
      '.mts': 'video/mp2t',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.png': 'image/png',
      '.webp': 'image/webp',
      '.heic': 'image/heic',
      '.heif': 'image/heif',
    };
    return mimeMap[ext] || 'application/octet-stream';
  };

  const resolveSafeStreamContentType = (rawType: string | null | undefined, fallbackMime: string): string => {
    const cleanRaw = String(rawType || '').split(';')[0].trim().toLowerCase();
    const cleanFallback = String(fallbackMime || '').split(';')[0].trim().toLowerCase();
    if (
      cleanRaw &&
      cleanRaw !== 'application/octet-stream' &&
      cleanRaw !== 'binary/octet-stream' &&
      (cleanRaw.startsWith('video/') || cleanRaw.startsWith('image/'))
    ) {
      return cleanRaw;
    }
    if (cleanFallback && (cleanFallback.startsWith('video/') || cleanFallback.startsWith('image/'))) {
      return cleanFallback;
    }
    return 'video/mp4';
  };

  const streamLocalMediaFile = (req: Request, res: Response, filePath: string, contentType: string): void => {
    const stat = fs.statSync(filePath);
    const etag = `W/"${stat.size}-${Math.floor(stat.mtimeMs)}"`;
    const safeContentType = resolveSafeStreamContentType(contentType, getMimeTypeFromPath(filePath));
    const presetDisposition = res.getHeader('Content-Disposition');
    const commonHeaders = {
      'Accept-Ranges': 'bytes',
      'Content-Type': safeContentType,
      'Content-Disposition':
        typeof presetDisposition === 'string' && presetDisposition ? presetDisposition : 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=120',
      ETag: etag,
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };
    const isHead = req.method === 'HEAD';
    const range = req.headers.range;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/i.exec(range.trim());
      if (!match) {
        res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
        return;
      }
      const startRaw = match[1];
      const endRaw = match[2];
      let start = startRaw ? parseInt(startRaw, 10) : 0;
      let end = endRaw ? parseInt(endRaw, 10) : stat.size - 1;
      if (!startRaw && endRaw) {
        const suffixLen = parseInt(endRaw, 10);
        start = Math.max(0, stat.size - suffixLen);
        end = stat.size - 1;
      }
      if (end >= stat.size) end = stat.size - 1;
      if (Number.isNaN(start) || Number.isNaN(end) || start < 0 || start > end || start >= stat.size) {
        res.status(416).setHeader('Content-Range', `bytes */${stat.size}`).end();
        return;
      }
      const chunkSize = end - start + 1;
      res.writeHead(206, {
        ...commonHeaders,
        'Content-Range': `bytes ${start}-${end}/${stat.size}`,
        'Content-Length': chunkSize,
      });
      if (isHead) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath, { start, end });
      const onClose = () => stream.destroy();
      res.on('close', onClose);
      res.once('finish', () => res.off('close', onClose));
      stream.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      stream.pipe(res);
    } else {
      res.writeHead(200, {
        ...commonHeaders,
        'Content-Length': stat.size,
      });
      if (isHead) {
        res.end();
        return;
      }
      const stream = fs.createReadStream(filePath);
      const onClose = () => stream.destroy();
      res.on('close', onClose);
      res.once('finish', () => res.off('close', onClose));
      stream.on('error', () => {
        if (!res.destroyed) res.destroy();
      });
      stream.pipe(res);
    }
  };

  const logPlaybackDiagnostic = (req: Request, status: number, reason: string, extra?: Record<string, unknown>) => {
    if (options.mountFrontend === false && status < 500) return;
    const payload = {
      ts: new Date().toISOString(),
      method: req.method,
      path: req.path,
      status,
      range: req.headers.range || undefined,
      reason: sanitizeTraceError(reason),
      ...extra,
    };
    console.warn(`[TELLTV-PLAYBACK] ${JSON.stringify(payload)}`);
  };

  const streamSupabaseMediaFile = async (
    req: Request,
    res: Response,
    supabasePath: string,
    fallbackMime: string,
  ): Promise<void> => {
    if (!supabaseAdapter) {
      logPlaybackDiagnostic(req, 424, 'Supabase adapter not configured', { objectPath: supabasePath });
      res.status(424).json({ error: 'El servicio de videos no está disponible en este momento.' });
      return;
    }

    const abortController = new AbortController();
    const onClientClose = () => {
      if (!res.writableEnded) {
        abortController.abort();
      }
    };
    res.on('close', onClientClose);
    res.once('finish', () => res.off('close', onClientClose));

    const isHead = req.method === 'HEAD';
    const upstreamMethod: 'GET' | 'HEAD' = isHead ? 'HEAD' : 'GET';
    let sbResp: globalThis.Response | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        sbResp = await supabaseAdapter.fetchObjectStream(
          supabasePath,
          req.headers.range,
          abortController.signal,
          upstreamMethod,
        );
      } catch (err) {
        if (abortController.signal.aborted || res.destroyed || res.writableEnded) {
          return;
        }
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 200));
          continue;
        }
        logPlaybackDiagnostic(
          req,
          424,
          err instanceof Error ? err.message : 'Error conectando con Supabase Storage',
          { objectPath: supabasePath },
        );
        throw err;
      }

      if (isHead && (sbResp.status === 405 || sbResp.status === 400)) {
        try {
          await sbResp.body?.cancel();
        } catch {
          // Ignore body cancel
        }
        sbResp = await supabaseAdapter.fetchObjectStream(
          supabasePath,
          req.headers.range || 'bytes=0-0',
          abortController.signal,
          'GET',
        );
        break;
      }

      if (attempt === 0 && (sbResp.status === 502 || sbResp.status === 503 || sbResp.status === 504)) {
        try {
          await sbResp.body?.cancel();
        } catch {
          // Ignore body cancel
        }
        await new Promise((r) => setTimeout(r, 200));
        continue;
      }
      break;
    }

    if (!sbResp) {
      res.status(424).json({ error: 'No se recibió respuesta de almacenamiento privado.' });
      return;
    }

    if (res.destroyed || res.writableEnded) {
      try {
        await sbResp.body?.cancel();
      } catch {
        // Ignore cancel failure
      }
      return;
    }

    if (sbResp.status === 416) {
      const contentRange416 = sbResp.headers.get('content-range');
      try {
        await sbResp.body?.cancel();
      } catch {
        // Ignore cancel failure
      }
      if (contentRange416) {
        res.setHeader('Content-Range', contentRange416);
      }
      logPlaybackDiagnostic(req, 416, 'Range not satisfiable', {
        objectPath: supabasePath,
        contentRange: contentRange416 || undefined,
      });
      res.status(416).end();
      return;
    }

    if (!sbResp.ok && sbResp.status !== 206) {
      let upstreamText = '';
      try {
        upstreamText = (await sbResp.text()).slice(0, 1024);
      } catch {
        // Ignore read error
      }
      let upstreamReason = upstreamText || `HTTP ${sbResp.status}`;
      try {
        const parsedErr = JSON.parse(upstreamText) as { message?: string; error?: string };
        upstreamReason = String(parsedErr.message || parsedErr.error || upstreamReason);
      } catch {
        // Keep raw upstream text
      }
      const lowerReason = upstreamReason.toLowerCase();
      const isExplicitNotFound =
        sbResp.status === 404 ||
        lowerReason.includes('object not found') ||
        lowerReason.includes('not_found') ||
        lowerReason.includes('nosuchkey') ||
        (sbResp.status === 400 && lowerReason.includes('not found'));
      const mappedStatus = isExplicitNotFound ? 404 : 424;
      logPlaybackDiagnostic(
        req,
        mappedStatus,
        `Upstream Supabase HTTP ${sbResp.status}: ${upstreamReason}`,
        {
          objectPath: supabasePath,
          upstreamStatus: sbResp.status,
        },
      );
      res.status(mappedStatus).json({
        error: isExplicitNotFound
          ? 'Video no disponible en almacenamiento privado.'
          : 'Error de ruta o firma al acceder al video en almacenamiento privado.',
        upstreamStatus: sbResp.status,
      });
      return;
    }

    const safeMime = resolveSafeStreamContentType(sbResp.headers.get('content-type'), fallbackMime);
    const headers: Record<string, string> = {
      'Accept-Ranges': sbResp.headers.get('accept-ranges') || 'bytes',
      'Content-Type': safeMime,
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, max-age=120',
      'Cross-Origin-Resource-Policy': 'cross-origin',
    };
    const sbEtag = sbResp.headers.get('etag');
    if (sbEtag) headers.ETag = sbEtag;
    const contentLen = sbResp.headers.get('content-length');
    const contentRange = sbResp.headers.get('content-range');

    if (isHead && sbResp.status === 206 && contentRange && !req.headers.range) {
      // If HEAD fell back to GET bytes=0-0, report full length from Content-Range total
      const totalMatch = /\/(\d+)$/.exec(contentRange);
      if (totalMatch?.[1]) {
        headers['Content-Length'] = totalMatch[1];
      } else if (contentLen) {
        headers['Content-Length'] = contentLen;
      }
      res.writeHead(200, headers);
      try {
        await sbResp.body?.cancel();
      } catch {
        // Ignore cancel failure
      }
      res.end();
      return;
    }

    if (contentLen) headers['Content-Length'] = contentLen;
    if (contentRange) headers['Content-Range'] = contentRange;

    res.writeHead(sbResp.status === 206 ? 206 : 200, headers);
    if (isHead) {
      try {
        await sbResp.body?.cancel();
      } catch {
        // Ignore cancel failure
      }
      res.end();
      return;
    }

    if (sbResp.body) {
      const nodeStream = Readable.fromWeb(sbResp.body as unknown as import('node:stream/web').ReadableStream);
      const destroyUpstream = () => {
        if (!nodeStream.destroyed) nodeStream.destroy();
      };
      res.on('close', destroyUpstream);
      res.once('finish', () => res.off('close', destroyUpstream));
      nodeStream.on('error', (streamErr) => {
        if (!abortController.signal.aborted) {
          logPlaybackDiagnostic(
            req,
            502,
            streamErr instanceof Error ? streamErr.message : 'Mid-stream upstream abort',
            { objectPath: supabasePath },
          );
        }
        // Destroy socket on mid-stream error so client detects incomplete body instead of truncated 200/206
        if (!res.destroyed) {
          res.destroy();
        }
      });
      nodeStream.pipe(res);
    } else {
      const ab = await sbResp.arrayBuffer();
      if (!res.destroyed && !res.writableEnded) {
        res.end(Buffer.from(ab));
      }
    }
  };

  const decodeJwtClaimsUnsafe = (idToken: string): {
    auth_time?: number;
    firebase?: { sign_in_provider?: string; identities?: Record<string, unknown> };
  } => {
    try {
      const parts = idToken.split('.');
      if (parts.length < 2) return {};
      return JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {
        auth_time?: number;
        firebase?: { sign_in_provider?: string; identities?: Record<string, unknown> };
      };
    } catch {
      return {};
    }
  };

  const verifiedTokenCache = new Map<
    string,
    { user: VerifiedFirebaseUser; authMethod: string; expiresAtMs: number }
  >();
  async function verifyFirebaseIdTokenWithMeta(
    idToken: string,
    bypassCache = false,
  ): Promise<{ user: VerifiedFirebaseUser; authMethod: string }> {
    if (options.verifyTokenOverride) {
      const user = await options.verifyTokenOverride(idToken);
      return { user, authMethod: 'override' };
    }
    const tokenHash = crypto.createHash('sha256').update(idToken).digest('hex');
    if (!bypassCache) {
      const cached = verifiedTokenCache.get(tokenHash);
      if (cached && cached.expiresAtMs > Date.now()) {
        return { user: cached.user, authMethod: cached.authMethod };
      }
    }

    try {
      if (!adminApp) {
        throw new Error('firebase_admin_unavailable');
      }
      const decoded = await getAuth(adminApp).verifyIdToken(idToken);
      const identities =
        decoded.firebase &&
        typeof decoded.firebase.identities === 'object' &&
        decoded.firebase.identities
          ? Object.keys(decoded.firebase.identities)
          : [];
      const signInProvider =
        typeof decoded.firebase?.sign_in_provider === 'string'
          ? decoded.firebase.sign_in_provider
          : identities[0];
      const verified: VerifiedFirebaseUser = {
        uid: decoded.uid,
        email: typeof decoded.email === 'string' ? decoded.email : '',
        emailVerified: Boolean(decoded.email_verified),
        phoneNumber: typeof decoded.phone_number === 'string' ? decoded.phone_number : undefined,
        displayName: typeof decoded.name === 'string' ? decoded.name : undefined,
        authTimeSec: typeof decoded.auth_time === 'number' ? decoded.auth_time : undefined,
        signInProvider,
        providerIds: identities.length > 0 ? identities : signInProvider ? [signInProvider] : [],
      };
      if (!bypassCache) {
        if (verifiedTokenCache.size > 500) verifiedTokenCache.clear();
        verifiedTokenCache.set(tokenHash, {
          user: verified,
          authMethod: 'admin_sdk',
          expiresAtMs: Date.now() + 60_000,
        });
      }
      return { user: verified, authMethod: 'admin_sdk' };
    } catch {
      // Fallback to Identity Toolkit accounts:lookup (respecting FIREBASE_AUTH_EMULATOR_HOST if set)
      const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim();
      const lookupBase = authHost
        ? `http://${authHost}/identitytoolkit.googleapis.com/v1`
        : 'https://identitytoolkit.googleapis.com/v1';

      const resp = await fetch(
        `${lookupBase}/accounts:lookup?key=${encodeURIComponent(fbCfg.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken }),
          signal: AbortSignal.timeout(10000),
        },
      );
      if (!resp.ok) {
        verifiedTokenCache.delete(tokenHash);
        throw new Error('Token de autenticación inválido o expirado.');
      }
      const data = (await resp.json()) as {
        users?: Array<{
          localId: string;
          email?: string;
          emailVerified?: boolean;
          phoneNumber?: string;
          displayName?: string;
          providerUserInfo?: Array<{ providerId?: string }>;
        }>;
      };
      const user = data.users?.[0];
      if (!user || !user.localId) {
        throw new Error('No se pudo verificar la identidad del usuario.');
      }
      const jwtClaims = decodeJwtClaimsUnsafe(idToken);
      const providerIds = Array.isArray(user.providerUserInfo)
        ? user.providerUserInfo.map((p) => String(p.providerId || '')).filter(Boolean)
        : [];
      const signInProvider =
        typeof jwtClaims.firebase?.sign_in_provider === 'string'
          ? jwtClaims.firebase.sign_in_provider
          : providerIds[0];

      const verified: VerifiedFirebaseUser = {
        uid: user.localId,
        email: user.email || '',
        emailVerified: Boolean(user.emailVerified),
        phoneNumber: user.phoneNumber,
        displayName: user.displayName,
        authTimeSec: typeof jwtClaims.auth_time === 'number' ? jwtClaims.auth_time : undefined,
        signInProvider,
        providerIds:
          providerIds.length > 0 ? providerIds : signInProvider ? [signInProvider] : [],
      };
      if (!bypassCache) {
        if (verifiedTokenCache.size > 500) verifiedTokenCache.clear();
        verifiedTokenCache.set(tokenHash, {
          user: verified,
          authMethod: 'identity_toolkit',
          expiresAtMs: Date.now() + 60_000,
        });
      }
      return { user: verified, authMethod: 'identity_toolkit' };
    }
  }

  async function verifyFirebaseIdToken(
    idToken: string,
    bypassCache = false,
  ): Promise<VerifiedFirebaseUser> {
    const res = await verifyFirebaseIdTokenWithMeta(idToken, bypassCache);
    return res.user;
  }

  async function requireAuth(req: AuthenticatedRequest, res: Response, next: NextFunction): Promise<void> {
    try {
      const authHeader = req.headers.authorization;
      if (!authHeader || !authHeader.startsWith('Bearer ')) {
        recordUploadTrace(req, 'auth_result', 'failed', {
          httpStatus: 401,
          error: 'Missing Bearer Authorization header',
        });
        res.status(401).json({ error: 'Autenticación requerida.' });
        return;
      }
      const token = authHeader.slice(7).trim();
      if (!token) {
        recordUploadTrace(req, 'auth_result', 'failed', {
          httpStatus: 401,
          error: 'Empty Bearer token',
        });
        res.status(401).json({ error: 'Token vacío.' });
        return;
      }
      const bypassCache = req.path.startsWith('/api/account/');
      const verifiedMeta = await verifyFirebaseIdTokenWithMeta(token, bypassCache);
      req.authUser = verifiedMeta.user;
      req.authIdToken = token;
      req.authMethod = verifiedMeta.authMethod;
      recordUploadTrace(req, 'auth_result', 'ok', {
        uid: verifiedMeta.user.uid,
        authMethod: verifiedMeta.authMethod,
        details: {
          emailVerified: verifiedMeta.user.emailVerified,
          hasPhone: Boolean(verifiedMeta.user.phoneNumber),
          signInProvider: verifiedMeta.user.signInProvider || 'unknown',
        },
      });
      next();
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Sesión inválida.';
      recordUploadTrace(req, 'auth_result', 'failed', {
        httpStatus: 401,
        error: msg,
      });
      res.status(401).json({ error: msg });
    }
  }

  async function verifyAppCheckIfConfigured(
    req: AuthenticatedRequest,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    const token = String(req.headers['x-firebase-appcheck'] || '').trim();
    const strictlyRequired = process.env.FIREBASE_APP_CHECK_REQUIRED === 'true';

    if (!token) {
      if (strictlyRequired) {
        recordUploadTrace(req, 'app_check_result', 'failed', {
          httpStatus: 401,
          error: 'APP_CHECK_REQUIRED',
        });
        res.status(401).json({
          code: 'APP_CHECK_REQUIRED',
          error: 'No se pudo verificar la seguridad de la solicitud. Inténtalo nuevamente.',
        });
        return;
      }
      recordUploadTrace(req, 'app_check_result', 'info', {
        details: { appCheck: 'not_sent_optional' },
      });
      next();
      return;
    }

    const check = await verifyFirebaseAppCheckToken(token);
    if (!check.valid) {
      recordUploadTrace(req, 'app_check_result', 'failed', {
        httpStatus: 401,
        error: check.reason || 'APP_CHECK_INVALID',
      });
      res.status(401).json({
        code: 'APP_CHECK_INVALID',
        error: check.reason || 'Token de App Check inválido.',
      });
      return;
    }
    recordUploadTrace(req, 'app_check_result', 'ok');
    next();
  }

  function requireAdmin(req: AuthenticatedRequest, res: Response, next: NextFunction): void {
    const user = req.authUser;
    if (!user || !isUserAdmin(user)) {
      res.status(403).json({
        error: 'Acceso denegado. TELL TV CREATOR es exclusivo para la cuenta administradora autorizada.',
      });
      return;
    }
    next();
  }

  const rateBuckets = new Map<string, { count: number; resetAt: number }>();
  function checkRateLimit(key: string, maxRequests: number, windowMs: number): boolean {
    const now = Date.now();
    const current = rateBuckets.get(key);
    if (!current || current.resetAt <= now) {
      rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
      return true;
    }
    if (current.count >= maxRequests) {
      return false;
    }
    current.count += 1;
    return true;
  }

  const uploadStorage = multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadsDir),
    filename: (_req, file, cb) => {
      const ext = resolveExtension(file.originalname, file.mimetype);
      cb(null, `${Date.now()}_${crypto.randomUUID()}${ext}`);
    },
  });

  const uploadMiddleware = multer({
    storage: uploadStorage,
    limits: {
      fileSize: MAX_VIDEO_BYTES,
    },
    fileFilter: (_req, file, cb) => {
      if (!isAllowedUploadFile(file.mimetype, file.originalname, true)) {
        cb(
          new Error(
            'Formato no compatible. Selecciona un video de tu galería (MP4, MOV, M4V, WebM, 3GP, MKV, AVI) o imagen (JPG, PNG, WebP).',
          ),
        );
        return;
      }
      cb(null, true);
    },
  });

  const MAX_CONCURRENT_UPLOAD_SLOTS = Math.max(
    1,
    Math.min(6, Number(process.env.UPLOAD_QUEUE_WINDOW_SIZE || 6) || 6),
  );
  const stalledUploadSlotReleaseMs = Math.max(
    200,
    Number(options.stalledUploadSlotReleaseMs ?? 15 * 60_000) || 15 * 60_000,
  );
  const activeUploadReservationIds = new Set<string>();
  const uploadQueueSseClients = new Set<{ res: Response; uid: string }>();

  const isUploadQueueExemptUid = (uid: string): boolean => {
    if (!uid) return false;
    if (getExemptUidAllowlist().has(uid)) return true;
    const entry = tellDb.getAuthByUid(uid);
    if (!entry || entry.status === 'deleted') return false;
    return AUTHORIZED_CREATOR_EMAILS.has(entry.email.trim().toLowerCase());
  };

  const isSlotStillValidForQueue = (cycleId: string, segmentNumber: number, nowMsOverride?: number): boolean => {
    try {
      const slot = buildSlotDefinition(cycleId, segmentNumber);
      return slot.endEpochMs > (nowMsOverride ?? getServerNowMs());
    } catch {
      return false;
    }
  };

  let lastUploadQueueBroadcastSignature = '';

  const syncAndBroadcastUploadQueue = (nowMsOverride?: number) => {
    const nowMs = nowMsOverride ?? getServerNowMs();
    tellDb.releaseStalledUploadSlots({
      stalledAfterMs: stalledUploadSlotReleaseMs,
      nowMs,
      activeReservationIds: activeUploadReservationIds,
    });

    const result = tellDb.reconcileUploadQueueGrants({
      maxConcurrent: MAX_CONCURRENT_UPLOAD_SLOTS,
      nowMs,
      isExemptUid: isUploadQueueExemptUid,
      isSlotStillValid: (c, s) => isSlotStillValidForQueue(c, s, nowMs),
    });

    const newlyNotified: Array<{
      reservationId: string;
      uid: string;
      cycleId: string;
      segmentNumber: number;
      grantedAt: string;
    }> = [];

    for (const grant of result.newlyGranted) {
      if (tellDb.markUploadQueueGrantNotified(grant.reservationId)) {
        newlyNotified.push(grant);
      }
    }

    const stateSignature = [
      result.activeCycleId,
      result.lastCompletedTurn,
      result.windowStart,
      result.windowEnd,
      result.windowSize,
      result.activeGrants
        .map((g) => `${g.reservationId}:${g.cycleId}:${g.segmentNumber}:${g.grantedAt}`)
        .join(','),
    ].join('|');
    const stateChanged = stateSignature !== lastUploadQueueBroadcastSignature;
    if (stateChanged) {
      lastUploadQueueBroadcastSignature = stateSignature;
    }

    if (uploadQueueSseClients.size > 0 && (stateChanged || newlyNotified.length > 0)) {
      const broadcastPayload = `data: ${JSON.stringify({
        type: 'queue_update',
        activeCycleId: result.activeCycleId,
        lastCompletedTurn: result.lastCompletedTurn,
        windowStart: result.windowStart,
        windowEnd: result.windowEnd,
        activeSlotsUsed: result.activeGrants.length,
        maxConcurrentUploads: result.windowSize,
        newlyGrantedReservationIds: newlyNotified.map((g) => g.reservationId),
        ts: nowMs,
      })}\n\n`;
      const notifiedByUid = new Map<string, (typeof newlyNotified)[number][]>();
      for (const n of newlyNotified) {
        const arr = notifiedByUid.get(n.uid) || [];
        arr.push(n);
        notifiedByUid.set(n.uid, arr);
      }

      for (const client of Array.from(uploadQueueSseClients)) {
        try {
          if (client.res.writableEnded || client.res.destroyed) {
            uploadQueueSseClients.delete(client);
            continue;
          }
          client.res.write(broadcastPayload);
          const userGrants = notifiedByUid.get(client.uid);
          if (userGrants && userGrants.length > 0) {
            for (const ug of userGrants) {
              client.res.write(
                `data: ${JSON.stringify({
                  type: 'upload_authorized',
                  reservationId: ug.reservationId,
                  segmentNumber: ug.segmentNumber,
                  cycleId: ug.cycleId,
                  grantedAt: ug.grantedAt,
                  message: '¡Ya puedes subir tu video! Tu turno está habilitado.',
                })}\n\n`,
              );
            }
          }
        } catch {
          uploadQueueSseClients.delete(client);
        }
      }
    }

    if (newlyNotified.length > 0) {
      for (const grant of newlyNotified) {
        void dispatchFcmUploadReadyPush(grant).catch((err) => {
          console.warn(
            '[TELLTV-FCM] Error inesperado al despachar push FIFO:',
            err instanceof Error ? err.message : String(err),
          );
        });
      }
    }

    return result;
  };

  const INVALID_FCM_TOKEN_ERROR_CODES = new Set([
    'messaging/registration-token-not-registered',
    'messaging/invalid-registration-token',
    'messaging/mismatched-credential',
    'messaging/invalid-argument',
  ]);

  const dispatchFcmUploadReadyPush = async (grant: {
    reservationId: string;
    uid: string;
    cycleId: string;
    segmentNumber: number;
    grantedAt: string;
  }): Promise<void> => {
    const claimed = tellDb.claimFcmPushDeliverySlot({
      reservationId: grant.reservationId,
      uid: grant.uid,
      cycleId: grant.cycleId,
      segmentNumber: grant.segmentNumber,
    });
    if (!claimed) {
      // Already processed or claimed for this reservation: guarantee zero duplicate pushes
      return;
    }

    if (!tellDb.getUploadNotificationsEnabled(grant.uid)) {
      tellDb.updateFcmPushDeliveryResult({
        reservationId: grant.reservationId,
        status: 'skipped_disabled',
      });
      return;
    }

    const deviceRecords = tellDb.getFcmDeviceTokensByUid(grant.uid);
    const tokens = deviceRecords.map((r) => r.token);
    if (tokens.length === 0) {
      tellDb.updateFcmPushDeliveryResult({
        reservationId: grant.reservationId,
        status: 'skipped_no_tokens',
      });
      return;
    }

    if (!isFcmServerCredentialsConfigured()) {
      tellDb.updateFcmPushDeliveryResult({
        reservationId: grant.reservationId,
        status: 'skipped_unconfigured',
        tokensTargeted: tokens.length,
        lastError: 'Missing server Firebase credentials (GOOGLE_APPLICATION_CREDENTIALS or FIREBASE_SERVICE_ACCOUNT_JSON).',
      });
      return;
    }

    const userLang: 'es' | 'en' = tellDb.getAuthByUid(grant.uid)?.language === 'es' ? 'es' : 'en';
    const slotLabel = `#${String(grant.segmentNumber).padStart(3, '0')}`;
    const title =
      userLang === 'es'
        ? '¡Ya puedes subir tu video a Tell TV!'
        : 'You can now upload your video to Tell TV!';
    const body =
      userLang === 'es'
        ? `Tu turno ${slotLabel} está habilitado. Toca para abrir y subir tu video.`
        : `Your slot ${slotLabel} is enabled. Tap to open and upload your video.`;
    const deepLinkPath = `/?tab=turnos&upload=${encodeURIComponent(grant.reservationId)}`;
    const tag = `telltv_turn_${grant.reservationId}`;

    const messagePayload = {
      tokens,
      notification: { title, body },
      data: {
        type: 'upload_authorized',
        reservationId: grant.reservationId,
        cycleId: grant.cycleId,
        segmentNumber: String(grant.segmentNumber),
        url: deepLinkPath,
        tag,
        title,
        body,
      },
      android: {
        priority: 'high' as const,
        notification: {
          channelId: 'telltv_upload_ready',
          tag,
          clickAction: 'FCM_PLUGIN_ACTIVITY',
        },
      },
      webpush: {
        headers: {
          Urgency: 'high',
          TTL: '3600',
        },
        fcmOptions: {
          link: deepLinkPath,
        },
        notification: {
          title,
          body,
          icon: '/assets/telltv-logo-transparent.png',
          badge: '/assets/telltv-logo-transparent.png',
          tag,
          renotify: false,
        },
      },
      apns: {
        headers: {
          'apns-priority': '10',
        },
      },
    };

    try {
      let successCount = 0;
      let failureCount = 0;
      let lastError: string | null = null;
      const invalidTokens: string[] = [];

      if (options.sendFcmOverride) {
        const result = await options.sendFcmOverride(messagePayload);
        successCount = Number(result.successCount || 0);
        failureCount = Number(result.failureCount || 0);
        result.responses.forEach((resp, idx) => {
          if (!resp.success) {
            const code = String(resp.errorCode || '');
            lastError = code || resp.errorMessage || 'fcm_send_failed';
            if (INVALID_FCM_TOKEN_ERROR_CODES.has(code) && tokens[idx]) {
              invalidTokens.push(tokens[idx]);
            }
          }
        });
      } else if (adminApp) {
        const batchResponse = await getMessaging(adminApp).sendEachForMulticast(
          messagePayload as MulticastMessage,
        );
        successCount = batchResponse.successCount;
        failureCount = batchResponse.failureCount;
        if (successCount > 0) {
          fcmLastRealSendVerified = true;
        }
        batchResponse.responses.forEach((resp, idx) => {
          if (!resp.success) {
            const errCode = String(resp.error?.code || '');
            lastError = errCode || resp.error?.message || 'fcm_send_failed';
            if (INVALID_FCM_TOKEN_ERROR_CODES.has(errCode) && tokens[idx]) {
              invalidTokens.push(tokens[idx]);
            }
          }
        });
      } else {
        throw new Error(firebaseAdminState.error || 'Firebase Admin no inicializado.');
      }

      const prunedCount =
        invalidTokens.length > 0 ? tellDb.deleteFcmTokensByValues(invalidTokens) : 0;

      tellDb.updateFcmPushDeliveryResult({
        reservationId: grant.reservationId,
        status: successCount > 0 ? 'sent' : 'failed',
        tokensTargeted: tokens.length,
        tokensSent: successCount,
        tokensFailed: failureCount,
        tokensPruned: prunedCount,
        lastError: successCount > 0 ? null : lastError,
      });
    } catch (err) {
      tellDb.updateFcmPushDeliveryResult({
        reservationId: grant.reservationId,
        status: 'failed',
        tokensTargeted: tokens.length,
        tokensSent: 0,
        tokensFailed: tokens.length,
        tokensPruned: 0,
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
  };

  // Notify only the primary creator account when a participant video enters the broadcast queue.
  // Reuses the existing FCM registry and Firebase Admin credentials; no client-supplied role is trusted.
  const notifyPrimaryCreatorVideoQueued = async (video: ServerVideoRecord): Promise<void> => {
    try {
      if (!isFcmServerCredentialsConfigured()) return;
      const creatorRow = tellDb.db
        .prepare('SELECT uid FROM auth_index WHERE lower(email) = ? LIMIT 1')
        .get('delaguila2997@gmail.com') as { uid?: string } | undefined;
      const creatorUid = String(creatorRow?.uid || '').trim();
      if (!creatorUid || creatorUid === video.ownerId) return;

      const tokens = tellDb.getFcmDeviceTokensByUid(creatorUid).map((device) => device.token);
      if (tokens.length === 0) return;

      const title = '¡Hay un video en cola en Tell TV!';
      const body =
        'Entra al sitio web de Tell TV, sube tu video y enséñalo en el en vivo. ' +
        'Puedes descargar la aplicación o ingresar a Tell TV desde la web. ' +
        'Toca esta notificación para regresar a Tell TV.';
      const tag = `telltv_creator_video_${video.videoId}`;
      const deepLink = 'https://telll-tv-27.onrender.com/';
      const payload = {
        tokens,
        notification: { title, body },
        data: {
          type: 'creator_video_queued',
          videoId: video.videoId,
          cycleId: video.cycleId || '',
          segmentNumber: String(video.segmentNumber || ''),
          url: '/',
          tag,
          title,
          body,
        },
        android: {
          priority: 'high' as const,
          notification: {
            channelId: 'telltv_upload_ready',
            tag,
            clickAction: 'FCM_PLUGIN_ACTIVITY',
          },
        },
        webpush: {
          headers: { Urgency: 'high', TTL: '3600' },
          fcmOptions: { link: deepLink },
          notification: {
            title,
            body,
            icon: '/assets/telltv-logo-transparent.png',
            badge: '/assets/telltv-logo-transparent.png',
            tag,
            renotify: false,
          },
        },
        apns: { headers: { 'apns-priority': '10' } },
      };

      if (options.sendFcmOverride) {
        await options.sendFcmOverride(payload);
      } else if (adminApp) {
        const result = await getMessaging(adminApp).sendEachForMulticast(payload as MulticastMessage);
        const invalidTokens: string[] = [];
        result.responses.forEach((response, index) => {
          const code = String(response.error?.code || '');
          if (!response.success && INVALID_FCM_TOKEN_ERROR_CODES.has(code)) {
            invalidTokens.push(tokens[index]);
          }
        });
        if (invalidTokens.length > 0) tellDb.deleteFcmTokensByValues(invalidTokens);
        if (result.successCount > 0) fcmLastRealSendVerified = true;
      }
    } catch (error) {
      console.warn('[TELLTV-CREATOR-PUSH] No se pudo enviar el aviso privado:', error);
    }
  };

  const assertReservationUploadAuthorized = (
    authUser: VerifiedFirebaseUser,
    reservationId: string,
    _opts?: { allowVerifiedCompletedUpload?: boolean },
  ): ReservationRecord => {
    const nowMs = getServerNowMs();
    const isAdmin = isUserAdmin(authUser);
    const resv = tellDb.getReservationById(reservationId);
    if (
      !resv ||
      (resv.ownerId !== authUser.uid && !isAdmin) ||
      resv.status === 'cancelled' ||
      resv.status === 'rejected' ||
      resv.status === 'expired'
    ) {
      throw Object.assign(new Error('No tienes una reserva activa para subir este video.'), {
        httpStatus: 404,
        code: 'RESERVATION_NOT_FOUND',
      });
    }
    if (resv.status !== 'reserved_pending_video') {
      throw Object.assign(new Error('Esta reserva ya tiene un video asignado o programado.'), {
        httpStatus: 409,
        code: 'RESERVATION_ALREADY_FULFILLED',
      });
    }
    const slot = buildSlotDefinition(resv.cycleId, resv.segmentNumber);
    if (slot.endEpochMs <= nowMs) {
      throw Object.assign(new Error('El turno seleccionado ya finalizó y no admite nuevos videos.'), {
        httpStatus: 409,
        code: 'SLOT_EXPIRED',
      });
    }
    if (!resv.isAdminReservation && !isUploadQueueExemptUser(authUser)) {
      const queueState = syncAndBroadcastUploadQueue(nowMs);
      const inConsecutiveWindow =
        queueState.windowStart <= queueState.windowEnd &&
        resv.cycleId === queueState.activeCycleId &&
        resv.segmentNumber >= queueState.windowStart &&
        resv.segmentNumber <= queueState.windowEnd;
      const hasGrant = queueState.activeGrants.some((g) => g.reservationId === resv.reservationId);
      if (!inConsecutiveWindow || !hasGrant) {
        const waiting = tellDb.getWaitingQueueForPendingUploads({
          nowMs,
          windowSize: MAX_CONCURRENT_UPLOAD_SLOTS,
          isExemptUid: isUploadQueueExemptUid,
          isSlotStillValid: (c, s) => isSlotStillValidForQueue(c, s, nowMs),
        });
        const item = waiting.find((w) => w.reservationId === resv.reservationId);
        const queuePosition = item?.queuePosition ?? waiting.length + 1;
        const winLabel =
          queueState.windowStart <= queueState.windowEnd
            ? `#${String(queueState.windowStart).padStart(3, '0')}–#${String(queueState.windowEnd).padStart(3, '0')}`
            : 'ninguno';
        throw Object.assign(
          new Error(
            `Tu turno #${String(resv.segmentNumber).padStart(3, '0')} todavía está en espera (${winLabel}). Posición en espera: #${queuePosition}.`,
          ),
          {
            httpStatus: 423,
            code: 'UPLOAD_QUEUE_WAITING',
            queuePosition,
            activeCycleId: queueState.activeCycleId,
            lastCompletedTurn: queueState.lastCompletedTurn,
            windowStart: queueState.windowStart,
            windowEnd: queueState.windowEnd,
            activeSlotsUsed: queueState.activeGrants.length,
            maxConcurrentUploads: MAX_CONCURRENT_UPLOAD_SLOTS,
          },
        );
      }
    }
    return resv;
  };

  // Reconcile initial upload queue grants on server startup without altering existing reservations
  syncAndBroadcastUploadQueue();

  let isCleanupSweepRunning = false;
  let ensureClosedCycleFinalizedHook: ((nowMs?: number) => DailyWinnerRankingRecord | null) | null = null;
  let prewarmVideoHlsHook: ((videoId: string) => void) | null = null;
  let broadcastChannelEventHook: ((event: Record<string, unknown>) => void) | null = null;
  let lastResetDailyCycleId = (() => {
    const bootClock = computeBroadcastClock(Date.now());
    return bootClock.phase === 'live' ? bootClock.cycleId : '';
  })();

  const pruneInMemoryOperationalCaches = (nowMs: number): void => {
    for (const [k, v] of avatarUploadIdempotencyCache.entries()) {
      if (v.expiresAtMs <= nowMs) avatarUploadIdempotencyCache.delete(k);
    }
    for (const [k, v] of avatarExistenceCache.entries()) {
      if (v.expiresAtMs <= nowMs) avatarExistenceCache.delete(k);
    }
    for (const [k, v] of verifiedTokenCache.entries()) {
      if (v.expiresAtMs <= nowMs) verifiedTokenCache.delete(k);
    }
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= nowMs) rateBuckets.delete(k);
    }
    const traceCutoffIso = new Date(nowMs - 30 * 60 * 1000).toISOString();
    while (uploadTraceBuffer.length > 0 && uploadTraceBuffer[0].ts < traceCutoffIso) {
      uploadTraceBuffer.shift();
    }
    while (avatarTraceBuffer.length > 0 && avatarTraceBuffer[0].ts < traceCutoffIso) {
      avatarTraceBuffer.shift();
    }
    for (const [syncId, entry] of seedSyncFiles.entries()) {
      if (entry.expiresAtMs <= nowMs) {
        seedSyncFiles.delete(syncId);
        try {
          if (fs.existsSync(entry.path)) fs.unlinkSync(entry.path);
        } catch {
          // Ignore temp seed-sync unlink error
        }
      }
    }
  };

  // Synchronous minimal startup hygiene so expired/closed-cycle operational data does not survive server reboot
  const startupNowMs = getServerNowMs();
  tellDb.runDailyGuatemala1203Purge(startupNowMs);
  tellDb.purgeEndedOrOrphanCommentsAndReports(startupNowMs, 2_000);
  tellDb.runRetentionPurge(startupNowMs);

  const muxAdapter = createMuxAdapterFromEnv();

  const runCleanupSweep = async (
    opts: {
      nowMs?: number;
      graceMs?: number;
      orphanFileGraceMs?: number;
      scanStorageOrphans?: boolean;
      runRetention?: boolean;
      workerId?: string;
    } = {},
  ) => {
    const effectiveNowMs = opts.nowMs ?? Date.now();
    const res = await runSystemAndRetentionSweep(
      tellDb,
      storageAdapter,
      identityAdapter,
      uploadsDir,
      bucketName,
      {
        ...opts,
        graceMs: opts.graceMs ?? 2_000,
        hlsGraceMs: options.hlsGraceMs ?? opts.graceMs ?? 2_000,
        hlsTempCacheMaxBytes: options.hlsTempCacheMaxBytes ?? DEFAULT_MAX_HLS_TEMP_CACHE_BYTES,
        hasActiveP2pPeers: (videoId) => p2pSignaling.hasActivePeers(videoId),
        onHlsCleaned: (videoId) => {
          p2pSignaling.closeRoom(videoId, 'broadcast_finished');
        },
      },
    );
    const clockAfter = computeBroadcastClock(effectiveNowMs);
    if (clockAfter.phase === 'live' && clockAfter.cycleId !== lastResetDailyCycleId) {
      lastResetDailyCycleId = clockAfter.cycleId;
      p2pMetrics.reset();
      broadcastChannelEventHook?.({
        type: 'daily_cycle_reset',
        cycleId: clockAfter.cycleId,
      });
    }
    pruneInMemoryOperationalCaches(effectiveNowMs);
    p2pSignaling.closeFinishedRooms((vidId) => {
      const rec = tellDb.getVideoById(vidId);
      if (!rec) return true;
      if (
        rec.status === 'broadcasted' ||
        rec.status === 'cancelled' ||
        rec.status === 'rejected' ||
        rec.status === 'expired'
      ) {
        return true;
      }
      const slot =
        rec.cycleId && rec.segmentNumber >= 1
          ? buildSlotDefinition(rec.cycleId, rec.segmentNumber)
          : null;
      const endMs = rec.endEpochMs || slot?.endEpochMs || 0;
      return endMs > 0 && endMs + (opts.graceMs ?? 2_000) <= effectiveNowMs;
    });
    if (muxAdapter) {
      await runMuxCleanupSweep({
        db: tellDb,
        muxAdapter,
        nowMs: effectiveNowMs,
        scanOrphans: Boolean(opts.scanStorageOrphans),
      }).catch(() => {});
    }
    ensureClosedCycleFinalizedHook?.(effectiveNowMs);
    syncAndBroadcastUploadQueue(effectiveNowMs);
    return res;
  };

  const app = express();
  app.set('trust proxy', 1);

  // Strict CORS allowlist for Capacitor Android and configured web origins (never wildcard on authenticated routes)
  const allowedCorsOrigins = new Set<string>([
    'https://localhost',
    'http://localhost',
    'capacitor://localhost',
    'http://127.0.0.1:3000',
  ]);
  const addAllowedOrigin = (raw?: string) => {
    const clean = String(raw || '').trim();
    if (!clean) return;
    try {
      allowedCorsOrigins.add(new URL(clean).origin);
    } catch {
      // Ignore malformed origin entry
    }
  };
  addAllowedOrigin(process.env.APP_URL);
  for (const entry of String(process.env.ALLOWED_ORIGINS || '').split(',')) {
    addAllowedOrigin(entry);
  }
  app.use((req: Request, res: Response, next: NextFunction) => {
    const origin = String(req.headers.origin || '').trim();
    if (origin && allowedCorsOrigins.has(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Vary', 'Origin');
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader(
        'Access-Control-Allow-Headers',
        'Authorization, Content-Type, Accept, X-TellTV-Lang, X-TellTV-Upload-Trace, X-Firebase-AppCheck, X-Upload-Offset, X-Idempotency-Key',
      );
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
      res.setHeader('Access-Control-Expose-Headers', 'X-TellTV-Upload-Trace');
    }
    if (req.method === 'OPTIONS') {
      res.status(origin && allowedCorsOrigins.has(origin) ? 204 : 403).end();
      return;
    }
    next();
  });

  // Lightweight Cloud Run liveness/startup probe (no external network dependencies)
  app.get('/healthz', (_req, res) => {
    res.status(200).json({
      ok: true,
      service: 'telltv-backend',
      storage: 'sqlite-wal',
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  // Forensic upload request tracer (no secrets, tokens, passwords, or PII logged)
  app.use((req: AuthenticatedRequest, res: Response, next: NextFunction) => {
    const isMutationMethod = req.method !== 'GET' && req.method !== 'HEAD';
    const isUploadRelated =
      isMutationMethod &&
      (req.path.startsWith('/api/media/') ||
        req.path.startsWith('/api/videos/') ||
        req.path.startsWith('/api/creator/scheduled-videos'));
    if (!isUploadRelated) {
      next();
      return;
    }

    const rawHeaderTrace = String(req.headers['x-telltv-upload-trace'] || '')
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 64);
    const traceId = rawHeaderTrace || `srv_${crypto.randomUUID().slice(0, 12)}`;
    req.uploadTraceId = traceId;
    req.uploadTraceStartMs = Date.now();
    res.setHeader('X-TellTV-Upload-Trace', traceId);

    recordUploadTrace(req, 'request_start', 'info', {
      details: {
        hasAuthHeader: Boolean(req.headers.authorization?.startsWith('Bearer ')),
        hasAppCheckHeader: Boolean(req.headers['x-firebase-appcheck']),
        requestContentType: String(req.headers['content-type'] || '').split(';')[0] || 'none',
        requestContentLength: req.headers['content-length'] ? Number(req.headers['content-length']) : undefined,
      },
    });

    let finalized = false;
    res.on('finish', () => {
      if (finalized) return;
      finalized = true;
      recordUploadTrace(req, 'response_end', res.statusCode >= 400 ? 'failed' : 'ok', {
        httpStatus: res.statusCode,
        responseContentType: String(res.getHeader('content-type') || ''),
        durationMs: req.uploadTraceStartMs ? Date.now() - req.uploadTraceStartMs : undefined,
        details: { completed: true },
      });
    });
    res.on('close', () => {
      if (finalized) return;
      finalized = true;
      recordUploadTrace(req, 'response_end', res.writableEnded ? 'ok' : 'failed', {
        httpStatus: res.statusCode,
        responseContentType: String(res.getHeader('content-type') || ''),
        durationMs: req.uploadTraceStartMs ? Date.now() - req.uploadTraceStartMs : undefined,
        error: res.writableEnded ? undefined : 'Client/proxy closed connection before response completed',
        details: { completed: res.writableEnded, abortedEarly: !res.writableEnded },
      });
    });

    next();
  });

  // 1. Raw body parser exclusively for Recurrente Svix webhook signature verification
  app.post('/api/webhooks/recurrente', express.raw({ type: '*/*', limit: '2mb' }), (req, res) => {
    const webhookSecret = options.webhookSecretOverride || process.env.RECURRENTE_WEBHOOK_SECRET;
    if (!webhookSecret) {
      res.status(503).json({
        error: 'RECURRENTE_WEBHOOK_SECRET no está configurado en el servidor.',
      });
      return;
    }

    if (!Buffer.isBuffer(req.body)) {
      res.status(400).json({ error: 'Cuerpo de webhook inválido.' });
      return;
    }

    let verifiedPayload: Record<string, unknown>;
    try {
      verifiedPayload = verifySvixSignature(
        req.body,
        req.headers as Record<string, string | string[] | undefined>,
        webhookSecret,
      );
    } catch (err) {
      res.status(401).json({
        error: err instanceof Error ? err.message : 'Firma Svix inválida o expirada.',
      });
      return;
    }

    const svixId = String(req.headers['svix-id'] || '').trim();
    const parsed = parseRecurrenteWebhookEvent(verifiedPayload, svixId);

    if (parsed.isFailureEvent) {
      markPaymentFailedAtomically(tellDb, {
        eventId: parsed.eventId,
        svixId: parsed.svixId,
        eventType: parsed.eventType,
        checkoutId: parsed.checkoutId,
        paymentIntentId: parsed.paymentIntentId,
        newStatus: parsed.status === 'cancelled' ? 'cancelled' : 'failed',
        env: activeEnv,
      });
      tellDb.appendActivityLog(
        'system:recurrente',
        'recurrente@webhook',
        'payment_webhook_failed',
        'payment',
        parsed.paymentIntentId || parsed.checkoutId || parsed.eventId,
        `Evento de fallo/cancelación (${parsed.eventType || parsed.status})`,
      );
      res.json({ ok: true, ignored: true, status: parsed.status });
      return;
    }

    if (!parsed.isSuccessEvent) {
      res.json({ ok: true, ignored: true, eventType: parsed.eventType });
      return;
    }

    const result = creditPaymentAtomically(tellDb, {
      eventId: parsed.eventId,
      svixId: parsed.svixId,
      eventType: parsed.eventType,
      checkoutId: parsed.checkoutId,
      paymentIntentId: parsed.paymentIntentId,
      uid: parsed.uid,
      amountInCents: parsed.amountInCents,
      currency: parsed.currency,
      sourceLabel: 'Compra verificada por webhook Svix de Recurrente',
      env: activeEnv,
    });

    res.json({ ok: true, ...result });
  });

  // 2. Raw binary body parser for chunked resumable gallery uploads & local compression prep (before express.json)
  app.put(
    '/api/media/prepare/chunk/:prepId',
    requireAuth,
    express.raw({ type: '*/*', limit: '6mb' }),
    (req: AuthenticatedRequest, res) => {
      const authUser = req.authUser!;
      if (!checkRateLimit(`prep_chunk:${authUser.uid}`, 600, 60_000)) {
        res.status(429).json({ error: 'Demasiados fragmentos por minuto. Espera un momento y reanuda.' });
        return;
      }
      const prepId = String(req.params.prepId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const offset = Number(req.query.offset ?? req.headers['x-upload-offset'] ?? -1);
      const chunk = req.body;

      if (!prepId || !Buffer.isBuffer(chunk) || chunk.length === 0 || !Number.isInteger(offset) || offset < 0) {
        res.status(400).json({ error: 'Fragmento o desplazamiento inválido para preparación.' });
        return;
      }

      try {
        const result = tellDb.transaction(() => {
          const row = tellDb.getUploadPreparationById(prepId);
          if (!row || row.uid !== authUser.uid) {
            throw Object.assign(new Error('Sesión de preparación no encontrada.'), { httpStatus: 404 });
          }
          if (row.status !== 'uploading_raw') {
            throw Object.assign(new Error('La sesión de preparación ya fue procesada o cerrada.'), {
              httpStatus: 409,
            });
          }
          if (offset !== row.receivedBytes) {
            throw Object.assign(
              new Error(`Desplazamiento desincronizado (esperado ${row.receivedBytes}, recibido ${offset}).`),
              { httpStatus: 409, expectedOffset: row.receivedBytes },
            );
          }
          if (offset + chunk.length > row.originalBytes) {
            throw Object.assign(new Error('El fragmento excede el tamaño original declarado del video.'), {
              httpStatus: 400,
            });
          }

          const fd = fs.openSync(row.partPath, fs.existsSync(row.partPath) ? 'r+' : 'w+');
          try {
            fs.writeSync(fd, chunk, 0, chunk.length, offset);
          } finally {
            fs.closeSync(fd);
          }

          const nextReceived = offset + chunk.length;
          tellDb.db
            .prepare('UPDATE upload_preparations SET received_bytes = ?, updated_at = ? WHERE prep_id = ?')
            .run(nextReceived, new Date().toISOString(), prepId);

          return { receivedBytes: nextReceived, totalBytes: row.originalBytes };
        });

        res.json({ ok: true, prepId, ...result });
      } catch (err) {
        const e = err as Error & { httpStatus?: number; expectedOffset?: number };
        res.status(e.httpStatus || 500).json({
          error: e.message || 'Error guardando parte del archivo de video.',
          expectedOffset: e.expectedOffset,
        });
      }
    },
  );

  app.put(
    '/api/media/upload/chunk/:uploadId',
    requireAuth,
    express.raw({ type: '*/*', limit: '6mb' }),
    (req: AuthenticatedRequest, res) => {
      const authUser = req.authUser!;
      if (!checkRateLimit(`upload_chunk:${authUser.uid}`, 600, 60_000)) {
        res.status(429).json({ error: 'Demasiados fragmentos por minuto. Espera un momento y reanuda.' });
        return;
      }
      const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const offset = Number(req.query.offset ?? req.headers['x-upload-offset'] ?? -1);
      const chunk = req.body;

      if (!uploadId || !Buffer.isBuffer(chunk) || chunk.length === 0 || !Number.isInteger(offset) || offset < 0) {
        res.status(400).json({ error: 'Fragmento o desplazamiento de subida inválido.' });
        return;
      }

      try {
        const preRow = tellDb.db
          .prepare('SELECT uid, reservation_id, status FROM upload_sessions WHERE upload_id = ?')
          .get(uploadId) as
          | { uid: string; reservation_id: string; status: string }
          | undefined;

        if (!preRow || preRow.uid !== authUser.uid) {
          throw Object.assign(new Error('Sesión de subida no encontrada.'), { httpStatus: 404 });
        }
        if (preRow.status !== 'in_progress') {
          throw Object.assign(new Error('La sesión de subida ya fue finalizada o cancelada.'), {
            httpStatus: 409,
          });
        }
        if (preRow.reservation_id !== 'admin_bank') {
          assertReservationUploadAuthorized(authUser, preRow.reservation_id);
        } else if (!isUserAdmin(authUser)) {
          throw Object.assign(new Error('Solo la cuenta administradora puede subir a la biblioteca privada.'), {
            httpStatus: 403,
          });
        }

        const result = tellDb.transaction(() => {
          const row = tellDb.db
            .prepare('SELECT * FROM upload_sessions WHERE upload_id = ?')
            .get(uploadId) as
            | {
                upload_id: string;
                uid: string;
                reservation_id: string;
                total_bytes: number;
                received_bytes: number;
                part_path: string;
                status: string;
              }
            | undefined;

          if (!row || row.uid !== authUser.uid) {
            throw Object.assign(new Error('Sesión de subida no encontrada.'), { httpStatus: 404 });
          }
          if (row.status !== 'in_progress') {
            throw Object.assign(new Error('La sesión de subida ya fue finalizada o cancelada.'), {
              httpStatus: 409,
            });
          }

          if (offset !== row.received_bytes) {
            throw Object.assign(
              new Error(`Desplazamiento desincronizado (esperado ${row.received_bytes}, recibido ${offset}).`),
              { httpStatus: 409, expectedOffset: row.received_bytes },
            );
          }
          if (offset + chunk.length > row.total_bytes) {
            throw Object.assign(new Error('El fragmento excede el tamaño total declarado del video.'), {
              httpStatus: 400,
            });
          }

          const fd = fs.openSync(row.part_path, fs.existsSync(row.part_path) ? 'r+' : 'w+');
          try {
            fs.writeSync(fd, chunk, 0, chunk.length, offset);
          } finally {
            fs.closeSync(fd);
          }

          const nextReceived = offset + chunk.length;
          const nowIsoChunk = new Date(getServerNowMs()).toISOString();
          tellDb.db
            .prepare(
              `UPDATE upload_sessions
               SET received_bytes = ?, lifecycle_state = 'uploading', last_heartbeat_at = ?, updated_at = ?
               WHERE upload_id = ?`,
            )
            .run(nextReceived, nowIsoChunk, nowIsoChunk, uploadId);

          return { receivedBytes: nextReceived, totalBytes: row.total_bytes };
        });

        res.json({ ok: true, uploadId, ...result });
      } catch (err) {
        const e = err as Error & {
          httpStatus?: number;
          expectedOffset?: number;
          code?: string;
          queuePosition?: number;
        };
        res.status(e.httpStatus || 500).json({
          error: e.message || 'Error guardando fragmento de video.',
          expectedOffset: e.expectedOffset,
          code: e.code,
          queuePosition: e.queuePosition,
        });
      }
    },
  );

  app.use(express.json({ limit: '12mb' }));

  // --- Health & Readiness (including Firebase + App Check diagnostics) ---
  app.get('/api/health', async (_req, res) => {
    const clock = computeBroadcastClock(Date.now());
    const recurrenteReady = Boolean(
      process.env.RECURRENTE_PUBLIC_KEY &&
        process.env.RECURRENTE_SECRET_KEY &&
        process.env.RECURRENTE_WEBHOOK_SECRET,
    );
    const geminiReady = Boolean(
      process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY',
    );

    let firestoreReachable = false;
    try {
      const fbResp = await fetch(
        `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(fbCfg.projectId)}/databases/(default)/documents/test/connection`,
        { signal: AbortSignal.timeout(4000) },
      );
      firestoreReachable = fbResp.ok || fbResp.status === 403 || fbResp.status === 404;
    } catch {
      firestoreReachable = false;
    }

    const appCheckSiteKey = String(
      process.env.VITE_FIREBASE_APP_CHECK_SITE_KEY || process.env.VITE_RECAPTCHA_SITE_KEY || '',
    ).trim();
    const deletionQueue = tellDb.getVideoDeletionQueue(200);
    const sbEnv = getSupabaseEnvConfigStatus();

    res.json({
      ok: true,
      clock,
      storage: 'sqlite-wal',
      integrations: {
        firebaseProjectId: fbCfg.projectId,
        firebaseStorageBucket: bucketName,
        firestoreReachable,
        supabaseConfigured: Boolean(supabaseAdapter),
        supabaseBucket: supabaseAdapter?.bucketName || sbEnv.bucket || DEFAULT_SUPABASE_BUCKET,
        supabaseEnv: sbEnv,
        tokensSystemEnabled: TOKENS_SYSTEM_ENABLED,
        videoModerationEnabled: VIDEO_MODERATION_ENABLED,
        appCheckClientConfigured: Boolean(appCheckSiteKey && appCheckSiteKey !== 'MY_RECAPTCHA_SITE_KEY'),
        appCheckServerEnforced: process.env.FIREBASE_APP_CHECK_REQUIRED === 'true',
        recurrenteConfigured: recurrenteReady,
        recurrenteEnv: activeEnv,
        geminiModerationConfigured: geminiReady,
        smsRecoveryConfigured: Boolean(process.env.SMS_RECOVERY_WEBHOOK_URL),
        deletionQueuePending: deletionQueue.filter((q) => q.status === 'pending').length,
        deletionQueueRetrying: deletionQueue.filter((q) => q.status === 'retrying').length,
        maxStoredVideoBytes: MAX_STORED_VIDEO_BYTES,
        maxRawUploadBytes: MAX_VIDEO_BYTES,
        reservationWindowMs,
      },
    });
  });

  let lastPurgeRunMs = 0;

  const presenceTtlMs = Math.max(50, Number(options.presenceTtlMs ?? 35_000) || 35_000);
  const activeViewersMap = new Map<string, { viewerKey: string; sessions: Map<string, number> }>();
  const viewerSseClients = new Set<{ res: Response; boundViewerKey?: string; boundSessionId?: string }>();
  let lastBroadcastViewerCount = -1;

  const pruneExpiredViewers = (nowMs = Date.now()): number => {
    for (const [viewerKey, entry] of activeViewersMap.entries()) {
      for (const [sid, exp] of entry.sessions.entries()) {
        if (exp <= nowMs) {
          entry.sessions.delete(sid);
        }
      }
      if (entry.sessions.size === 0) {
        activeViewersMap.delete(viewerKey);
      }
    }
    return activeViewersMap.size;
  };

  const broadcastChannelEvent = (event: Record<string, unknown>): void => {
    const payload = `data: ${JSON.stringify({ ...event, ts: Date.now() })}\n\n`;
    for (const client of Array.from(viewerSseClients)) {
      try {
        if (client.res.writableEnded || client.res.destroyed) {
          viewerSseClients.delete(client);
          continue;
        }
        client.res.write(payload);
      } catch {
        viewerSseClients.delete(client);
      }
    }
  };

  broadcastChannelEventHook = broadcastChannelEvent;

  const ensureClosedCycleFinalized = (nowMs = Date.now()): DailyWinnerRankingRecord | null => {
    const clock = computeBroadcastClock(nowMs);
    // Minimal retention: only materialize/expose daily podium during the 12:00-12:03 PM transition window.
    // Once 12:03 PM GT (phase === 'live') arrives, prior-day rankings/likes/stats are purged daily without accumulating history.
    if (clock.phase !== 'transition' || !clock.previousCycleId) {
      return null;
    }

    const cid = clock.previousCycleId;
    const already = tellDb.getDailyWinnerRanking(cid);
    if (already) {
      return already;
    }
    const finalized = tellDb.finalizeDailyRankingsForCycle(
      cid,
      'system:daily-close',
      new Date(nowMs).toISOString(),
    );
    broadcastChannelEvent({
      type: 'daily_podium_finalized',
      ranking: finalized,
    });
    return finalized;
  };
  ensureClosedCycleFinalizedHook = ensureClosedCycleFinalized;
  ensureClosedCycleFinalized(Date.now());

  const broadcastViewerCount = (force = false): number => {
    const count = pruneExpiredViewers(Date.now());
    if (!force && count === lastBroadcastViewerCount) {
      return count;
    }
    lastBroadcastViewerCount = count;
    broadcastChannelEvent({ type: 'viewers', activeViewers: count });
    return count;
  };

  const resolveViewerIdentity = async (
    req: Request,
    rawSessionId: string,
  ): Promise<{ viewerKey: string; sessionId: string; uid?: string } | null> => {
    const cleanSid = String(rawSessionId || '')
      .trim()
      .replace(/[^a-zA-Z0-9_-]/g, '')
      .slice(0, 128);
    let uid: string | undefined;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          const verified = await verifyFirebaseIdToken(token);
          uid = verified.uid;
        } catch {
          uid = undefined;
        }
      }
    }
    if (!cleanSid && !uid) return null;
    const sessionId = cleanSid || `uid_${uid}`;
    const viewerKey = uid ? `uid:${uid}` : `sid:${sessionId}`;
    return { viewerKey, sessionId, uid };
  };

  const upsertViewerPresence = (viewerKey: string, sessionId: string, nowMs = Date.now()): number => {
    let entry = activeViewersMap.get(viewerKey);
    if (!entry) {
      entry = { viewerKey, sessions: new Map<string, number>() };
      activeViewersMap.set(viewerKey, entry);
    }
    entry.sessions.set(sessionId, nowMs + presenceTtlMs);
    return broadcastViewerCount();
  };

  const removeViewerSession = (viewerKey: string | undefined, sessionId: string): number => {
    if (viewerKey) {
      const entry = activeViewersMap.get(viewerKey);
      if (entry) {
        entry.sessions.delete(sessionId);
        if (entry.sessions.size === 0) {
          activeViewersMap.delete(viewerKey);
        }
      }
    }
    if (sessionId) {
      for (const [k, entry] of activeViewersMap.entries()) {
        if (entry.sessions.has(sessionId)) {
          entry.sessions.delete(sessionId);
          if (entry.sessions.size === 0) {
            activeViewersMap.delete(k);
          }
        }
      }
    }
    return broadcastViewerCount();
  };

  const respondViewerCountersDisabled = (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'FEATURE_DISABLED',
      error: 'El contador de visualizaciones ha sido desactivado.',
    });
  };
  app.post('/api/channel/presence/heartbeat', respondViewerCountersDisabled);
  app.post('/api/channel/presence/leave', respondViewerCountersDisabled);
  app.get('/api/channel/viewers', respondViewerCountersDisabled);
  app.get('/api/channel/viewers/stream', respondViewerCountersDisabled);

  // --- Official Authoritative Broadcast Clock & Owner-Only Private Video Feed ---
  app.get('/api/schedule/now', async (req, res) => {
    const nowMs = Date.now();
    if (nowMs - lastPurgeRunMs > 5_000) {
      lastPurgeRunMs = nowMs;
      void runCleanupSweep({ nowMs }).catch((err) => {
        console.error('[TELLTV-CLEANUP]', err);
      });
    }

    let callerUser: VerifiedFirebaseUser | null = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          callerUser = await verifyFirebaseIdToken(token);
        } catch {
          callerUser = null;
        }
      }
    }

    const isOwner = Boolean(callerUser && isUserAdmin(callerUser));
    const callerUid = callerUser?.uid || null;
    const clock = computeBroadcastClock(nowMs);

    // Strict owner-only gate: non-owners and unauthenticated callers never receive private video metadata, URLs, manifests, or tokens.
    if (!isOwner) {
      res.json({
        clock,
        ownerOnly: true,
        currentReservation: null,
        currentVideo: null,
        nextVideo: null,
        likes: null,
        dailyPodium: null,
        playbackDeliveryMode: activePlaybackMode,
        p2pOnly: isP2pOnlyMode,
        muxEnabled: false,
      });
      return;
    }

    const finalizedRanking = ensureClosedCycleFinalized(nowMs);
    const cycleReservations = tellDb.getActiveReservationsByCycle(clock.cycleId);
    const bySeg = new Map<number, ReservationRecord>();
    for (const r of cycleReservations) {
      bySeg.set(r.segmentNumber, r);
    }

    const isPlayableVideo = (v: ServerVideoRecord | null): v is ServerVideoRecord => {
      if (!v) return false;
      if (v.status !== 'approved' && v.status !== 'scheduled' && v.status !== 'pending_broadcast') return false;
      if (!v.mediaUrl && !v.supabasePath && !v.storagePath) return false;
      const slot = buildSlotDefinition(v.cycleId, v.segmentNumber);
      return (v.endEpochMs || slot.endEpochMs) > nowMs;
    };

    const currentReservationRaw =
      clock.phase === 'live' ? bySeg.get(clock.currentSegmentNumber) || null : null;

    const candidateVideo =
      currentReservationRaw && currentReservationRaw.videoId
        ? tellDb.getVideoById(currentReservationRaw.videoId)
        : null;
    const currentVideoRaw = isPlayableVideo(candidateVideo) ? candidateVideo : null;

    const resolveOptionalMuxUrl = (v: ServerVideoRecord, fixedExpSec: number): string | undefined => {
      if (!muxAdapter) return undefined;
      try {
        const muxRec = tellDb.getMuxAssetByVideoId(v.videoId);
        if (!muxRec || muxRec.status !== 'ready' || !muxRec.playbackId || muxRec.confirmedDeleted) {
          return undefined;
        }
        return muxAdapter.buildPlaybackUrl(muxRec.playbackId, muxRec.playbackPolicy, fixedExpSec);
      } catch {
        return undefined;
      }
    };

    const resolveScheduleManifestFast = async (v: ServerVideoRecord) => {
      const stored = parseStoredManifest(v);
      if (stored) return stored;
      // Fast local-disk-only computation (never block /api/schedule/now downloading 40 MiB from Supabase)
      if (v.mediaUrl.startsWith('/api/media/') && !v.mediaUrl.startsWith('/api/media/object')) {
        const localPath = resolveLocalMediaPath(uploadsDir, v.mediaUrl);
        if (localPath && fs.existsSync(localPath)) {
          const computed = await computeP2pChunkHashesFromFile(
            localPath,
            v.mimeType || 'video/mp4',
            v.durationSeconds || 0,
            v.fileHash,
            v.videoId,
          ).catch(() => null);
          if (computed) {
            tellDb.upsertVideo({
              ...v,
              p2pManifestJson: JSON.stringify(computed),
              updatedAt: new Date().toISOString(),
            });
            return computed;
          }
        }
      }
      console.warn(
        JSON.stringify({
          ts: new Date(nowMs).toISOString(),
          event: 'telltv_diag_server',
          stage: 'schedule_now_manifest_missing',
          videoId: v.videoId,
          cycleId: v.cycleId,
          segmentNumber: v.segmentNumber,
          reason: 'missing_stored_manifest',
        }),
      );
      void ensureVideoP2pManifest(v).catch(() => {});
      return null;
    };

    const currentVideo = currentVideoRaw
      ? await (async () => {
          const slot = buildSlotDefinition(currentVideoRaw.cycleId, currentVideoRaw.segmentNumber);
          const fixedExpSec = Math.ceil((currentVideoRaw.endEpochMs || slot.endEpochMs) / 1000) + 180;
          const p2pManifest = await resolveScheduleManifestFast(currentVideoRaw);
          const p2pSignalToken = signP2pSignalToken(currentVideoRaw.videoId, 'peer', fixedExpSec);
          const playbackUrl = `/api/media/video/${encodeURIComponent(currentVideoRaw.videoId)}?pt=${signPlaybackToken(`owner_video:${currentVideoRaw.videoId}`, 180, fixedExpSec)}`;
          const muxPlaybackUrl = resolveOptionalMuxUrl(currentVideoRaw, fixedExpSec);
          return {
            videoId: currentVideoRaw.videoId,
            ownerId: currentVideoRaw.ownerId,
            username: currentVideoRaw.username,
            channelName: currentVideoRaw.channelName,
            photoUrl: currentVideoRaw.photoUrl,
            title: currentVideoRaw.title,
            mediaUrl: playbackUrl || '',
            ...(playbackUrl ? { playbackUrl } : {}),
            ...(muxPlaybackUrl ? { muxPlaybackUrl } : {}),
            p2pOnly: isP2pOnlyMode,
            manifestStatus: p2pManifest ? ('ready' as const) : ('missing' as const),
            ...(p2pManifest ? { p2pManifest } : {}),
            p2pSignalToken,
            mimeType: currentVideoRaw.mimeType,
            durationSeconds: currentVideoRaw.durationSeconds,
            aspectWidth: currentVideoRaw.aspectWidth,
            aspectHeight: currentVideoRaw.aspectHeight,
            orientation: currentVideoRaw.orientation,
            segmentType: currentVideoRaw.segmentType,
            cycleId: currentVideoRaw.cycleId,
            segmentNumber: currentVideoRaw.segmentNumber,
            blockNumber: currentVideoRaw.blockNumber,
            startEpochMs: slot.startEpochMs,
            endEpochMs: currentVideoRaw.endEpochMs || slot.endEpochMs,
            status: currentVideoRaw.status,
          };
        })()
      : null;

    // Anticipatory prefetch payload ONLY for the immediately upcoming 60s slot (strictly bounded, manifest must already exist)
    const nextSegNumber =
      clock.phase === 'live' && clock.currentSegmentNumber < TOTAL_DAILY_SEGMENTS
        ? clock.currentSegmentNumber + 1
        : 0;
    const nextReservationRaw = nextSegNumber > 0 ? bySeg.get(nextSegNumber) || null : null;
    const nextCandidateVideo =
      nextReservationRaw && nextReservationRaw.videoId
        ? tellDb.getVideoById(nextReservationRaw.videoId)
        : null;
    const nextVideoRaw = isPlayableVideo(nextCandidateVideo) ? nextCandidateVideo : null;
    const nextVideo = nextVideoRaw
      ? (() => {
          const nextManifest = parseStoredManifest(nextVideoRaw);
          if (!nextManifest) {
            void ensureVideoP2pManifest(nextVideoRaw).catch(() => {});
            return null;
          }
          const nextSlot = buildSlotDefinition(nextVideoRaw.cycleId, nextVideoRaw.segmentNumber);
          const fixedExpSec = Math.ceil((nextVideoRaw.endEpochMs || nextSlot.endEpochMs) / 1000) + 180;
          const nextSignalToken = signP2pSignalToken(nextVideoRaw.videoId, 'peer', fixedExpSec);
          const nextMuxPlaybackUrl = resolveOptionalMuxUrl(nextVideoRaw, fixedExpSec);
          return {
            videoId: nextVideoRaw.videoId,
            cycleId: nextVideoRaw.cycleId,
            segmentNumber: nextVideoRaw.segmentNumber,
            startEpochMs: nextSlot.startEpochMs,
            endEpochMs: nextVideoRaw.endEpochMs || nextSlot.endEpochMs,
            durationSeconds: nextVideoRaw.durationSeconds,
            mimeType: nextVideoRaw.mimeType,
            p2pManifest: nextManifest,
            p2pSignalToken: nextSignalToken,
            ...(nextMuxPlaybackUrl ? { muxPlaybackUrl: nextMuxPlaybackUrl } : {}),
          };
        })()
      : null;

    const currentReservation = currentReservationRaw
      ? {
          reservationId: currentReservationRaw.reservationId,
          cycleId: currentReservationRaw.cycleId,
          blockNumber: currentReservationRaw.blockNumber,
          segmentNumber: currentReservationRaw.segmentNumber,
          slotInBlock: currentReservationRaw.slotInBlock,
          segmentType: currentReservationRaw.segmentType,
          ownerId: currentReservationRaw.ownerId,
          username: currentReservationRaw.username,
          channelName: currentReservationRaw.channelName,
          photoUrl: currentReservationRaw.photoUrl,
          videoId: currentVideo ? currentVideo.videoId : undefined,
          videoTitle: currentVideo ? currentVideo.title : undefined,
          status: currentReservationRaw.status,
        }
      : null;

    const likes = currentVideo
      ? tellDb.getVideoLikesSummary(currentVideo.videoId, callerUid)
      : null;
    const dailyPodium =
      clock.phase === 'transition'
        ? finalizedRanking || tellDb.getDailyWinnerRanking(clock.previousCycleId)
        : null;

    res.json({
      clock,
      ownerOnly: false,
      currentReservation,
      currentVideo,
      nextVideo,
      likes,
      dailyPodium,
      playbackDeliveryMode: activePlaybackMode,
      p2pOnly: isP2pOnlyMode,
      p2pIceServers: getP2pIceServers().iceServers,
      muxEnabled: Boolean(muxAdapter),
    });
  });

  // Public-safe today's available slots endpoint (only unreserved future slots of active today cycle)
  app.get('/api/schedule/today', async (req, res) => {
    const serverTimeMs = Date.now();
    const clock = computeBroadcastClock(serverTimeMs);
    const cycleId = clock.cycleId;

    let callerUid: string | null = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          const verified = await verifyFirebaseIdToken(token);
          callerUid = verified.uid;
        } catch {
          callerUid = null;
        }
      }
    }

    const activeReservations = tellDb.getActiveReservationsByCycle(cycleId);
    const occupiedSegments = new Set<number>(activeReservations.map((r) => r.segmentNumber));
    const myActiveReservation = callerUid
      ? activeReservations.find((r) => r.ownerId === callerUid && !r.isAdminReservation) || null
      : null;

    const allSlots = buildCycleSchedule(cycleId);
    const availableSlots =
      clock.phase === 'live'
        ? allSlots
            .filter((slot) => slot.endEpochMs > serverTimeMs && !occupiedSegments.has(slot.segmentNumber))
            .map((slot) => ({
              cycleId: slot.cycleId,
              blockNumber: slot.blockNumber,
              segmentNumber: slot.segmentNumber,
              slotInBlock: slot.slotInBlock,
              segmentType: slot.segmentType,
              durationSeconds: slot.durationSeconds,
              startEpochMs: slot.startEpochMs,
              endEpochMs: slot.endEpochMs,
              slotDateGt: slot.slotDateGt,
              startTimeGt: slot.startTimeGtLabel,
              endTimeGt: slot.endTimeGtLabel,
              startTimeGtLabel: slot.startTimeGtLabel,
              endTimeGtLabel: slot.endTimeGtLabel,
              isLiveNow: slot.segmentNumber === clock.currentSegmentNumber,
            }))
        : [];

    const rangeDefs = [
      { start: 1, end: 200 },
      { start: 201, end: 400 },
      { start: 401, end: 600 },
      { start: 601, end: 800 },
      { start: 801, end: 1000 },
      { start: 1001, end: 1200 },
      { start: 1201, end: TOTAL_DAILY_SEGMENTS },
    ];
    const ranges = rangeDefs.map((r) => ({
      ...r,
      availableCount: availableSlots.filter((s) => s.segmentNumber >= r.start && s.segmentNumber <= r.end).length,
    }));

    res.json({
      cycleId,
      periodLabel: '12:03 PM – 12:00 PM (+1d)',
      serverTimeMs,
      clock,
      totalBlocks: TOTAL_DAILY_BLOCKS,
      totalSegments: TOTAL_DAILY_SEGMENTS,
      hasMyReservationToday: Boolean(myActiveReservation),
      cycleSummary: {
        totalSegments: TOTAL_DAILY_SEGMENTS,
        totalAvailable: availableSlots.length,
        firstAvailableSegment: availableSlots[0]?.segmentNumber ?? null,
        ranges,
      },
      availableSlots,
    });
  });

  // Full cycle schedule is STRICTLY PRIVATE to the authorized administrator
  app.get('/api/schedule/cycle/:cycleId', requireAuth, requireAdmin, (req, res) => {
    const cycleId = String(req.params.cycleId || '').replace(/[^0-9-]/g, '');
    if (!isValidCycleId(cycleId)) {
      res.status(400).json({ error: 'Formato o fecha de ciclo inválido (YYYY-MM-DD).' });
      return;
    }

    const serverTimeMs = Date.now();
    const clock = computeBroadcastClock(serverTimeMs);
    const blockStart = Math.max(1, Math.min(TOTAL_DAILY_BLOCKS, Number(req.query.blockStart || 1)));
    const blockEnd = Math.max(
      blockStart,
      Math.min(TOTAL_DAILY_BLOCKS, Number(req.query.blockEnd || TOTAL_DAILY_BLOCKS)),
    );
    const allSlots = buildCycleSchedule(cycleId);
    const activeReservations = tellDb.getActiveReservationsByCycle(cycleId);
    const bySeg = new Map(activeReservations.map((r) => [r.segmentNumber, r]));

    const rangeDefs = [
      { start: 1, end: 200 },
      { start: 201, end: 400 },
      { start: 401, end: 600 },
      { start: 601, end: 800 },
      { start: 801, end: 1000 },
      { start: 1001, end: 1200 },
      { start: 1201, end: TOTAL_DAILY_BLOCKS },
    ];
    const ranges = rangeDefs.map((r) => ({
      ...r,
      availableCount: 0,
      reservedCount: 0,
      expiredCount: 0,
    }));

    let totalAvailable = 0;
    let totalReserved = 0;
    let totalExpired = 0;
    let firstAvailableBlock: number | null = null;
    let firstAvailableSegment: number | null = null;

    for (const slot of allSlots) {
      const resv = bySeg.get(slot.segmentNumber);
      const isPast = slot.endEpochMs <= serverTimeMs;
      const rangeObj = ranges.find((r) => slot.blockNumber >= r.start && slot.blockNumber <= r.end);
      if (resv) {
        totalReserved += 1;
        if (rangeObj) rangeObj.reservedCount += 1;
      } else if (isPast) {
        totalExpired += 1;
        if (rangeObj) rangeObj.expiredCount += 1;
      } else {
        totalAvailable += 1;
        if (rangeObj) rangeObj.availableCount += 1;
        if (firstAvailableBlock === null) {
          firstAvailableBlock = slot.blockNumber;
          firstAvailableSegment = slot.segmentNumber;
        }
      }
    }

    const filtered = allSlots
      .filter((s) => s.blockNumber >= blockStart && s.blockNumber <= blockEnd)
      .map((slot) => {
        const resv = bySeg.get(slot.segmentNumber) || null;
        return {
          ...slot,
          reservation: resv
            ? {
                reservationId: resv.reservationId,
                ownerId: resv.ownerId,
                username: resv.username,
                channelName: resv.channelName,
                status: resv.status,
                isAdminReservation: Boolean(resv.isAdminReservation),
                videoId: resv.videoId,
                videoTitle: resv.videoTitle,
              }
            : null,
        };
      });

    res.json({
      cycleId,
      periodLabel: '12:03 PM – 12:00 PM (+1d)',
      serverTimeMs,
      clock,
      totalBlocks: TOTAL_DAILY_BLOCKS,
      totalSegments: TOTAL_DAILY_SEGMENTS,
      cycleSummary: {
        totalSegments: TOTAL_DAILY_SEGMENTS,
        totalAvailable,
        totalReserved,
        totalExpired,
        firstAvailableBlock,
        firstAvailableSegment,
        ranges,
      },
      slots: filtered,
    });
  });

  // --- Secure Auth Identifier Sync & Login Resolution ---
  app.post('/api/auth/sync-index', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({
        code: 'ACCOUNT_DELETED',
        error:
          'Esta cuenta fue eliminada y su UID quedó bloqueado. Si deseas regresar, regístrate como usuario nuevo.',
      });
      return;
    }
    if (!checkRateLimit(`sync_idx:${authUser.uid}`, 20, 5 * 60_000)) {
      res.status(429).json({ error: 'Demasiadas actualizaciones de perfil en poco tiempo. Espera unos minutos.' });
      return;
    }
    const { username, phoneE164, photoUrl, photoStoragePath, bio, language, clearPhoto } =
      req.body as {
        username?: string;
        phoneE164?: string;
        fullName?: string;
        location?: string;
        photoUrl?: string;
        photoStoragePath?: string;
        bio?: string;
        language?: 'en' | 'es';
        clearPhoto?: boolean;
      };

    const cleanUsername = String(username || '')
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
      res
        .status(400)
        .json({ error: 'El nombre de usuario debe tener 3-30 caracteres alfanuméricos o guión bajo.' });
      return;
    }

    const cleanPhone = phoneE164 ? String(phoneE164).trim() : undefined;
    if (cleanPhone && !/^\+[1-9][0-9]{5,15}$/.test(cleanPhone)) {
      res.status(400).json({ error: 'Número telefónico internacional inválido.' });
      return;
    }

    const normalizedIncomingPhoto =
      typeof photoUrl === 'string' ? photoUrl.trim().slice(0, 1000) : undefined;
    if (normalizedIncomingPhoto && isTemporarySupabaseSignedUrl(normalizedIncomingPhoto)) {
      res.status(400).json({
        code: 'SIGNED_URL_NOT_ALLOWED',
        error: 'No se permite guardar enlaces temporales como foto de perfil.',
      });
      return;
    }

    const { adapter: resolvedAvatarAdapter } = await resolveAvatarBucketAdapter();
    const cleanIncomingStoragePath =
      typeof photoStoragePath === 'string' && photoStoragePath.trim()
        ? photoStoragePath.trim().replace(/^\/+/, '')
        : undefined;
    const safeUidSeg = sanitizeStoragePathSegment(authUser.uid, 'user');
    if (cleanIncomingStoragePath && !cleanIncomingStoragePath.startsWith(`avatars/${safeUidSeg}/`) && !cleanIncomingStoragePath.startsWith(`avatars/${authUser.uid}/`)) {
      res.status(403).json({
        code: 'FORBIDDEN_AVATAR_PATH',
        error: 'No tienes permiso para asociar una fotografía de otro usuario.',
      });
      return;
    }

    try {
      const txResult = tellDb.transaction(() => {
        const allUsers = tellDb.getAllAuthEntries();
        for (const row of allUsers) {
          if (row.uid !== authUser.uid && row.status !== 'deleted') {
            if (row.username === cleanUsername) {
              throw new Error('Ese nombre de usuario ya está ocupado.');
            }
            if (cleanPhone && row.phoneE164 && row.phoneE164 === cleanPhone) {
              throw new Error('Ese número telefónico ya está registrado en otra cuenta.');
            }
          }
        }

        const existing = tellDb.getAuthByUid(authUser.uid);
        if (existing?.status === 'deleted') {
          throw new Error('Esta cuenta fue eliminada.');
        }
        const previousUsername =
          existing?.username && existing.username !== cleanUsername ? existing.username : undefined;
        const previousPhone =
          existing?.phoneE164 && existing.phoneE164 !== cleanPhone ? existing.phoneE164 : undefined;

        const existingHasSupabaseAvatar = Boolean(
          existing?.photoUrl &&
            existing.photoUrl.startsWith('/api/media/') &&
            existing.photoStoragePath?.startsWith('avatars/'),
        );
        const incomingIsExternalOAuth = isExternalOAuthAvatarUrl(normalizedIncomingPhoto);
        const shouldPreserveExistingSupabasePhoto =
          !clearPhoto &&
          existingHasSupabaseAvatar &&
          !cleanIncomingStoragePath &&
          (!normalizedIncomingPhoto || incomingIsExternalOAuth);

        const nextPhotoUrl = clearPhoto
          ? undefined
          : shouldPreserveExistingSupabasePhoto
          ? existing?.photoUrl
          : normalizedIncomingPhoto && normalizedIncomingPhoto.length > 0
          ? normalizedIncomingPhoto
          : existing?.photoUrl;

        const nextPhotoStoragePath = clearPhoto
          ? undefined
          : shouldPreserveExistingSupabasePhoto
          ? existing?.photoStoragePath
          : cleanIncomingStoragePath
          ? cleanIncomingStoragePath
          : normalizedIncomingPhoto && normalizedIncomingPhoto !== existing?.photoUrl
          ? undefined
          : existing?.photoStoragePath;

        const nextPhotoBucket = clearPhoto
          ? undefined
          : nextPhotoStoragePath?.startsWith('avatars/')
          ? resolvedAvatarAdapter?.bucketName || existing?.photoBucket || DEFAULT_SUPABASE_AVATAR_BUCKET
          : nextPhotoUrl && nextPhotoUrl !== existing?.photoUrl
          ? undefined
          : existing?.photoBucket;

        const previousPhotoUrl =
          existing?.photoUrl && nextPhotoUrl !== existing.photoUrl ? existing.photoUrl : undefined;
        const previousPhotoStoragePath =
          existing?.photoStoragePath && previousPhotoUrl ? existing.photoStoragePath : undefined;

        const nextBio =
          typeof bio === 'string'
            ? bio.trim().slice(0, 300)
            : typeof existing?.bio === 'string'
            ? existing.bio
            : '';
        const nextLanguage: 'en' | 'es' =
          language === 'es' || language === 'en'
            ? language
            : existing?.language === 'es'
            ? 'es'
            : 'en';

        const record: AuthIndexEntry = {
          uid: authUser.uid,
          username: cleanUsername,
          channelName: `channel${cleanUsername}`,
          email: authUser.email,
          phoneE164: cleanPhone ?? existing?.phoneE164,
          bio: nextBio,
          language: nextLanguage,
          photoUrl: nextPhotoUrl,
          photoStoragePath: nextPhotoStoragePath,
          photoBucket: nextPhotoBucket,
          status: existing?.status === 'suspended' ? 'suspended' : 'active',
          updatedAt: new Date().toISOString(),
        };
        tellDb.upsertAuthIndex(record);
        tellDb.getOrCreateWallet(authUser.uid, activeEnv);

        tellDb.db
          .prepare('UPDATE reservations SET username = ?, channel_name = ?, photo_url = COALESCE(?, photo_url) WHERE owner_id = ?')
          .run(record.username, record.channelName, record.photoUrl || null, authUser.uid);
        tellDb.db
          .prepare('UPDATE videos SET username = ?, channel_name = ?, photo_url = COALESCE(?, photo_url) WHERE owner_id = ?')
          .run(record.username, record.channelName, record.photoUrl || null, authUser.uid);
        tellDb.db
          .prepare('UPDATE comments SET author_username = ?, author_photo_url = COALESCE(?, author_photo_url) WHERE author_id = ?')
          .run(record.username, record.photoUrl || null, authUser.uid);
        tellDb.db
          .prepare('UPDATE moderation_logs SET username = ? WHERE owner_id = ?')
          .run(record.username, authUser.uid);

        return { record, previousUsername, previousPhone, previousPhotoUrl, previousPhotoStoragePath };
      });

      let previousPhotoPurged = false;
      if (txResult.previousPhotoUrl && txResult.previousPhotoUrl.startsWith('/api/media/')) {
        const refByAuth = (
          tellDb.db
            .prepare("SELECT COUNT(*) AS cnt FROM auth_index WHERE photo_url = ? AND uid != ? AND status != 'deleted'")
            .get(txResult.previousPhotoUrl, authUser.uid) as { cnt: number }
        ).cnt;
        const refByVideo = (
          tellDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM videos WHERE media_url = ?')
            .get(txResult.previousPhotoUrl) as { cnt: number }
        ).cnt;
        const refByResv = (
          tellDb.db
            .prepare('SELECT COUNT(*) AS cnt FROM reservations WHERE media_url = ?')
            .get(txResult.previousPhotoUrl) as { cnt: number }
        ).cnt;
        if (refByAuth === 0 && refByVideo === 0 && refByResv === 0) {
          const prevStoragePath = txResult.previousPhotoStoragePath;
          const prevStorageTarget =
            prevStoragePath && prevStoragePath.startsWith('avatars/')
              ? resolvedAvatarAdapter || storageAdapter
              : storageAdapter;
          const outcome = await enqueueAndProcessDeletion(tellDb, prevStorageTarget, uploadsDir, bucketName, {
            videoId: `avatar_prev_${authUser.uid}_${Date.now()}`,
            ownerId: authUser.uid,
            mediaUrl: txResult.previousPhotoUrl,
            storagePath: prevStoragePath,
            reason: 'orphan_detected',
          });
          previousPhotoPurged = outcome.verifiedDeleted;
        }
      }

      if (clearPhoto && identityAdapter.syncFirestoreUserPhoto) {
        await identityAdapter.syncFirestoreUserPhoto(authUser.uid, '').catch(() => {});
      } else if (txResult.record.photoUrl && normalizedIncomingPhoto && txResult.record.photoUrl === normalizedIncomingPhoto && identityAdapter.syncFirestoreUserPhoto) {
        await identityAdapter.syncFirestoreUserPhoto(authUser.uid, txResult.record.photoUrl).catch(() => {});
      }

      let firestoreReleased = true;
      if (txResult.previousUsername) {
        try {
          await identityAdapter.deleteFirestoreUsername(txResult.previousUsername, authUser.uid);
          const stillExists = await identityAdapter.firestoreUsernameExists(
            txResult.previousUsername,
            authUser.uid,
          );
          if (stillExists) {
            throw new Error(`El identificador anterior usernames/${txResult.previousUsername} aún existe en Firestore.`);
          }
        } catch (fsErr) {
          let resolvedViaUserRest = false;
          if (
            req.authIdToken &&
            identityAdapter instanceof FirebaseAdminIdentityAdapter &&
            isIamOrPermissionError(fsErr)
          ) {
            try {
              await restCleaner.deleteFirestoreUsername(
                txResult.previousUsername,
                authUser.uid,
                req.authIdToken,
              );
              resolvedViaUserRest = true;
            } catch {
              resolvedViaUserRest = false;
            }
          }
          if (!resolvedViaUserRest) {
            firestoreReleased = false;
            tellDb.enqueueSystemDeletion({
              uid: authUser.uid,
              targetSystem: 'firestore_username',
              targetRef: txResult.previousUsername,
            });
          }
        }
      }

      res.json({
        ok: true,
        username: txResult.record.username,
        channelName: txResult.record.channelName,
        bio: txResult.record.bio || '',
        language: txResult.record.language || 'en',
        photoUrl: txResult.record.photoUrl || '',
        photoStoragePath: txResult.record.photoStoragePath || null,
        photoBucket: txResult.record.photoBucket || null,
        isAdmin: isUserAdmin(authUser),
        releasedUsername: txResult.previousUsername || null,
        releasedPhone: txResult.previousPhone || null,
        previousPhotoPurged,
        firestoreReleased,
      });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Conflicto de identificador.' });
    }
  });

  const resolvePhotoStorageStatus = async (
    entry: AuthIndexEntry,
  ): Promise<'supabase_verified' | 'local_fallback' | 'external_oauth' | 'missing' | 'none'> => {
    if (!entry.photoUrl) return 'none';
    if (entry.photoStoragePath && entry.photoStoragePath.startsWith('avatars/')) {
      const now = Date.now();
      const cacheKey = `${entry.photoBucket || ''}:${entry.photoStoragePath}`;
      const cached = avatarExistenceCache.get(cacheKey);
      if (cached && cached.expiresAtMs > now) {
        return cached.exists ? 'supabase_verified' : 'missing';
      }
      try {
        const { adapter } = await resolveAvatarBucketAdapter();
        if (adapter) {
          const exists = await adapter.objectExists(entry.photoStoragePath);
          avatarExistenceCache.set(cacheKey, { exists, expiresAtMs: now + 30_000 });
          return exists ? 'supabase_verified' : 'missing';
        }
      } catch {
        // Fall through to local cache check if transient network error
      }
      const localPath = resolveLocalMediaPath(uploadsDir, entry.photoUrl);
      const hasCache = Boolean(
        (localPath && fs.existsSync(localPath)) ||
          (localPath && tellDb.getAvatarBlob(path.basename(localPath))),
      );
      return hasCache ? 'local_fallback' : 'missing';
    }
    if (entry.photoUrl.startsWith('/api/media/')) return 'local_fallback';
    if (/^https?:\/\//i.test(entry.photoUrl)) return 'external_oauth';
    return 'none';
  };

  const withServerTimeout = <T,>(promise: Promise<T>, timeoutMs: number, fallback: T): Promise<T> =>
    new Promise<T>((resolve) => {
      const timer = setTimeout(() => resolve(fallback), timeoutMs);
      promise.then(
        (value) => {
          clearTimeout(timer);
          resolve(value);
        },
        () => {
          clearTimeout(timer);
          resolve(fallback);
        },
      );
    });

  // --- Authoritative Profile, Biography, Photo & Language Persistence ---
  app.get('/api/profile/me', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const tutorialState = tellDb.getUserTutorialState(authUser.uid);
    const entry = tellDb.getAuthByUid(authUser.uid);
    if (!entry) {
      res.json({ ok: true, profile: null, language: 'en', tutorialState });
      return;
    }
    const fallbackPhotoStatus: 'local_fallback' | 'external_oauth' | 'none' = !entry.photoUrl
      ? 'none'
      : entry.photoUrl.startsWith('/api/media/')
      ? 'local_fallback'
      : /^https?:\/\//i.test(entry.photoUrl)
      ? 'external_oauth'
      : 'none';
    const photoStorageStatus = await withServerTimeout(
      resolvePhotoStorageStatus(entry),
      2_500,
      fallbackPhotoStatus,
    );
    res.json({
      ok: true,
      language: entry.language || 'en',
      tutorialState,
      profile: {
        uid: entry.uid,
        username: entry.username,
        channelName: entry.channelName,
        email: entry.email,
        phoneE164: entry.phoneE164 || '',
        fullName: '',
        location: '',
        bio: entry.bio || '',
        language: entry.language || 'en',
        photoUrl: entry.photoUrl || '',
        photoStorageStatus,
        photoBucket: entry.photoBucket || null,
        status: entry.status,
        updatedAt: entry.updatedAt,
      },
    });
  });

  app.get('/api/profile/tutorial', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const tutorialState = tellDb.getUserTutorialState(authUser.uid);
    res.json({ ok: true, tutorialState });
  });

  app.put('/api/profile/tutorial', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      version?: unknown;
      status?: unknown;
      completedTours?: unknown;
    };
    const versionNum = Number(body.version);
    if (!Number.isFinite(versionNum) || versionNum < 0 || versionNum > 1000) {
      res.status(400).json({ error: 'Invalid tutorial version.' });
      return;
    }
    const rawStatus = String(body.status || '');
    if (rawStatus !== 'pending' && rawStatus !== 'completed' && rawStatus !== 'skipped') {
      res.status(400).json({ error: 'Invalid tutorial status.' });
      return;
    }
    const rawTours = Array.isArray(body.completedTours) ? body.completedTours : [];
    const completedTours = rawTours.filter(
      (t): t is 'turnos' | 'live' | 'profile' => t === 'turnos' || t === 'live' || t === 'profile',
    );
    const saved = tellDb.upsertUserTutorialState({
      uid: authUser.uid,
      version: Math.floor(versionNum),
      status: rawStatus,
      completedTours,
    });
    res.json({ ok: true, tutorialState: saved });
  });

  app.get('/api/profile/public/:uid', async (req, res) => {
    const targetUid = String(req.params.uid || '').trim();
    if (!targetUid) {
      res.status(400).json({ error: 'UID requerido.' });
      return;
    }
    const entry = tellDb.getAuthByUid(targetUid);
    if (!entry || entry.status === 'deleted') {
      res.status(404).json({ error: 'Perfil no encontrado.' });
      return;
    }
    const photoStorageStatus = await resolvePhotoStorageStatus(entry);
    res.json({
      ok: true,
      profile: {
        uid: entry.uid,
        username: entry.username,
        channelName: entry.channelName,
        bio: entry.bio || '',
        photoUrl: entry.photoUrl || '',
        photoStorageStatus,
        photoBucket: entry.photoBucket || null,
        location: '',
        termsAcceptedVersion: '2026-01',
        status: entry.status,
        updatedAt: entry.updatedAt,
      },
    });
  });

  app.patch('/api/profile/photo', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const existing = tellDb.getAuthByUid(authUser.uid);
    if (!existing) {
      res.status(404).json({ error: 'Perfil no encontrado.' });
      return;
    }
    const body = (req.body || {}) as {
      photoUrl?: string;
      photoStoragePath?: string;
      clearPhoto?: boolean;
    };
    const clearPhoto = Boolean(body.clearPhoto);
    const incomingUrl = typeof body.photoUrl === 'string' ? body.photoUrl.trim().slice(0, 1000) : '';
    const incomingPath =
      typeof body.photoStoragePath === 'string'
        ? body.photoStoragePath.trim().replace(/^\/+/, '')
        : undefined;

    if (!clearPhoto && !incomingUrl) {
      res.status(400).json({ error: 'Debes indicar photoUrl o clearPhoto: true.' });
      return;
    }
    if (incomingUrl && isTemporarySupabaseSignedUrl(incomingUrl)) {
      res.status(400).json({
        code: 'SIGNED_URL_NOT_ALLOWED',
        error: 'No se permite guardar URLs firmadas temporales como referencia permanente.',
      });
      return;
    }
    const safeUidSeg = sanitizeStoragePathSegment(authUser.uid, 'user');
    if (
      incomingPath &&
      !incomingPath.startsWith(`avatars/${safeUidSeg}/`) &&
      !incomingPath.startsWith(`avatars/${authUser.uid}/`)
    ) {
      res.status(403).json({
        code: 'FORBIDDEN_AVATAR_PATH',
        error: 'No tienes permiso para asociar una fotografía de otro usuario.',
      });
      return;
    }

    const { adapter: resolvedAvatarAdapter } = await resolveAvatarBucketAdapter();
    if (!clearPhoto && incomingPath?.startsWith('avatars/')) {
      if (!resolvedAvatarAdapter) {
        res.status(424).json({
          code: 'AVATAR_BUCKET_NOT_FOUND',
          error: `El bucket de perfiles "${DEFAULT_SUPABASE_AVATAR_BUCKET}" no está disponible.`,
        });
        return;
      }
      const verified = await resolvedAvatarAdapter.objectExists(incomingPath);
      if (!verified) {
        res.status(424).json({
          code: 'AVATAR_NOT_CONFIRMED_IN_SUPABASE',
          error: 'No se encontró la fotografía de perfil. Intenta subirla nuevamente.',
        });
        return;
      }
    }

    const previousPhotoUrl = existing.photoUrl;
    const previousStoragePath = existing.photoStoragePath;
    const nextPhotoUrl = clearPhoto ? null : incomingUrl;
    const nextStoragePath = clearPhoto ? null : incomingPath || null;
    const nextBucket = clearPhoto
      ? null
      : nextStoragePath?.startsWith('avatars/')
      ? resolvedAvatarAdapter?.bucketName || DEFAULT_SUPABASE_AVATAR_BUCKET
      : null;

    const updated = tellDb.transaction(() => {
      const row = tellDb.updateUserPhoto(authUser.uid, {
        photoUrl: nextPhotoUrl,
        photoStoragePath: nextStoragePath,
        photoBucket: nextBucket,
      });
      tellDb.db
        .prepare('UPDATE reservations SET photo_url = ? WHERE owner_id = ?')
        .run(nextPhotoUrl, authUser.uid);
      tellDb.db
        .prepare('UPDATE videos SET photo_url = ? WHERE owner_id = ?')
        .run(nextPhotoUrl, authUser.uid);
      tellDb.db
        .prepare('UPDATE comments SET author_photo_url = ? WHERE author_id = ?')
        .run(nextPhotoUrl, authUser.uid);
      return row;
    });

    if (identityAdapter.syncFirestoreUserPhoto) {
      await identityAdapter
        .syncFirestoreUserPhoto(authUser.uid, nextPhotoUrl || '')
        .catch((err) => {
          recordAvatarTrace({
            traceId: `av_sync_${Date.now().toString(36)}`,
            event: 'avatar_sync_error',
            uid: authUser.uid,
            error: err instanceof Error ? err.message : 'Firestore photo sync failed',
          });
        });
    }

    let previousPhotoPurged = false;
    if (previousPhotoUrl && previousPhotoUrl !== nextPhotoUrl && previousPhotoUrl.startsWith('/api/media/')) {
      const refByAuth = (
        tellDb.db
          .prepare("SELECT COUNT(*) AS cnt FROM auth_index WHERE photo_url = ? AND uid != ? AND status != 'deleted'")
          .get(previousPhotoUrl, authUser.uid) as { cnt: number }
      ).cnt;
      if (refByAuth === 0) {
        const targetDelAdapter =
          previousStoragePath && previousStoragePath.startsWith('avatars/')
            ? resolvedAvatarAdapter || storageAdapter
            : storageAdapter;
        const outcome = await enqueueAndProcessDeletion(tellDb, targetDelAdapter, uploadsDir, bucketName, {
          videoId: `avatar_prev_${authUser.uid}_${Date.now()}`,
          ownerId: authUser.uid,
          mediaUrl: previousPhotoUrl,
          storagePath: previousStoragePath,
          reason: 'orphan_detected',
        });
        previousPhotoPurged = outcome.verifiedDeleted;
      }
    }

    res.json({
      ok: true,
      photoUrl: updated?.photoUrl || '',
      photoStoragePath: updated?.photoStoragePath || null,
      photoBucket: updated?.photoBucket || null,
      previousPhotoPurged,
    });
  });

  app.delete('/api/profile/photo', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const existing = tellDb.getAuthByUid(authUser.uid);
    if (!existing) {
      res.status(404).json({ error: 'Perfil no encontrado.' });
      return;
    }
    const { adapter: resolvedAvatarAdapter } = await resolveAvatarBucketAdapter();
    const prevUrl = existing.photoUrl;
    const prevPath = existing.photoStoragePath;

    tellDb.transaction(() => {
      tellDb.updateUserPhoto(authUser.uid, {
        photoUrl: null,
        photoStoragePath: null,
        photoBucket: null,
      });
      tellDb.db.prepare('UPDATE reservations SET photo_url = NULL WHERE owner_id = ?').run(authUser.uid);
      tellDb.db.prepare('UPDATE videos SET photo_url = NULL WHERE owner_id = ?').run(authUser.uid);
      tellDb.db.prepare('UPDATE comments SET author_photo_url = NULL WHERE author_id = ?').run(authUser.uid);
    });

    if (identityAdapter.syncFirestoreUserPhoto) {
      await identityAdapter.syncFirestoreUserPhoto(authUser.uid, '').catch(() => {});
    }

    let previousPhotoPurged = false;
    if (prevUrl && prevUrl.startsWith('/api/media/')) {
      const targetDelAdapter =
        prevPath && prevPath.startsWith('avatars/')
          ? resolvedAvatarAdapter || storageAdapter
          : storageAdapter;
      const outcome = await enqueueAndProcessDeletion(tellDb, targetDelAdapter, uploadsDir, bucketName, {
        videoId: `avatar_del_${authUser.uid}_${Date.now()}`,
        ownerId: authUser.uid,
        mediaUrl: prevUrl,
        storagePath: prevPath,
        reason: 'orphan_detected',
      });
      previousPhotoPurged = outcome.verifiedDeleted;
    }

    res.json({ ok: true, photoUrl: '', previousPhotoPurged });
  });

  app.patch('/api/profile/bio', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const existing = tellDb.getAuthByUid(authUser.uid);
    if (!existing) {
      res.status(404).json({ error: 'Perfil no encontrado.' });
      return;
    }
    const { bio } = (req.body || {}) as { bio?: unknown };
    if (typeof bio !== 'string') {
      res.status(400).json({ error: 'Formato de biografía inválido.' });
      return;
    }
    const updated = tellDb.updateUserBio(authUser.uid, bio);
    res.json({
      ok: true,
      bio: updated?.bio || '',
      updatedAt: updated?.updatedAt || new Date().toISOString(),
    });
  });

  app.patch('/api/profile/preferences', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Account deleted.' });
      return;
    }
    const { language } = (req.body || {}) as { language?: unknown };
    if (language !== 'en' && language !== 'es') {
      res.status(400).json({ error: 'Idioma no válido (usa en o es).' });
      return;
    }
    const existing = tellDb.getAuthByUid(authUser.uid);
    if (!existing) {
      res.json({ ok: true, language });
      return;
    }
    const updated = tellDb.updateUserLanguage(authUser.uid, language);
    res.json({
      ok: true,
      language: updated?.language || language,
    });
  });

  const respondFollowersDisabled = (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'FEATURE_DISABLED',
      error: 'El sistema de seguidores ha sido desactivado.',
    });
  };
  app.post('/api/social/follow', respondFollowersDisabled);
  app.post('/api/social/follow-active-turn', respondFollowersDisabled);
  app.get('/api/social/follow-status/:targetUid', respondFollowersDisabled);
  app.get('/api/social/followers/:targetUid', respondFollowersDisabled);

  app.get('/api/auth/check-username/:username', async (req, res) => {
    const clientIp = req.ip || 'unknown';
    if (!checkRateLimit(`chk_user:${clientIp}`, 60, 60_000)) {
      res.status(429).json({ available: false, reason: 'Demasiadas consultas de disponibilidad.' });
      return;
    }
    const clean = String(req.params.username || '')
      .trim()
      .toLowerCase();
    if (!/^[a-z0-9_]{3,30}$/.test(clean)) {
      res.json({ available: false, reason: 'Formato inválido (usa 3-30 letras minúsculas, números o _).' });
      return;
    }

    let viewerUid: string | null = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          const verified = await verifyFirebaseIdToken(token);
          viewerUid = verified.uid;
        } catch {
          viewerUid = null;
        }
      }
    }

    const row = tellDb.db
      .prepare("SELECT uid FROM auth_index WHERE username = ? AND status != 'deleted' LIMIT 1")
      .get(clean) as { uid: string } | undefined;
    const available = !row || Boolean(viewerUid && row.uid === viewerUid);
    res.json({
      available,
      channelName: `channel${clean}`,
    });
  });

  app.post('/api/auth/login-with-identifier', async (req, res) => {
    const clientIp = req.ip || 'unknown';
    if (!checkRateLimit(`login:${clientIp}`, 12, 5 * 60 * 1000)) {
      res.status(429).json({ error: 'Demasiados intentos. Espera unos minutos antes de reintentar.' });
      return;
    }

    const { identifier, identifierType, password } = req.body as {
      identifier?: string;
      identifierType?: 'username' | 'phone';
      password?: string;
    };

    const rawId = String(identifier || '').trim();
    if (!rawId || !password) {
      res.status(400).json({ error: 'Completa el identificador y la contraseña.' });
      return;
    }

    const row = (
      identifierType === 'phone'
        ? tellDb.db
            .prepare("SELECT email FROM auth_index WHERE phone_e164 = ? AND status = 'active' LIMIT 1")
            .get(rawId)
        : tellDb.db
            .prepare("SELECT email FROM auth_index WHERE username = ? AND status = 'active' LIMIT 1")
            .get(rawId.toLowerCase())
    ) as { email: string } | undefined;

    if (!row) {
      res.status(401).json({ error: 'Credenciales inválidas.' });
      return;
    }

    try {
      const fbCfg = getFirebaseConfig();
      const fbRes = await fetch(
        `https://identitytoolkit.googleapis.com/v1/accounts:signInWithPassword?key=${encodeURIComponent(fbCfg.apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email: row.email,
            password,
            returnSecureToken: true,
          }),
        },
      );
      if (!fbRes.ok) {
        res.status(401).json({ error: 'Credenciales inválidas.' });
        return;
      }
      res.json({ ok: true, email: row.email });
    } catch {
      res.status(424).json({ error: 'Error conectando con el servicio de autenticación.' });
    }
  });

  app.post('/api/auth/recovery/request', async (req, res) => {
    const clientIp = req.ip || 'unknown';
    if (!checkRateLimit(`rec_req:${clientIp}`, 5, 10 * 60 * 1000)) {
      res.status(429).json({ error: 'Límite de solicitudes alcanzado. Intenta en 10 minutos.' });
      return;
    }

    const { method, target } = req.body as { method?: 'email' | 'phone'; target?: string };
    const cleanTarget = String(target || '').trim();
    if (!cleanTarget || (method !== 'email' && method !== 'phone')) {
      res.status(400).json({ error: 'Método o destino inválido.' });
      return;
    }

    if (method === 'email') {
      res.json({ ok: true, mode: 'firebase_email_reset' });
      return;
    }

    const smsWebhook = process.env.SMS_RECOVERY_WEBHOOK_URL;
    if (!smsWebhook) {
      res.status(424).json({
        error:
          'La recuperación por SMS telefónico requiere configurar SMS_RECOVERY_WEBHOOK_URL (o Firebase Phone Auth con reCAPTCHA en Firebase Console). Usa recuperación por correo electrónico mientras tanto.',
        requiresSmsConfig: true,
      });
      return;
    }

    const entry = tellDb.db
      .prepare("SELECT email FROM auth_index WHERE status = 'active' AND phone_e164 = ? LIMIT 1")
      .get(cleanTarget) as { email: string } | undefined;

    if (!entry) {
      res.json({ ok: true, message: 'Si el número está registrado, enviaremos un código de un solo uso.' });
      return;
    }

    const otp = String(crypto.randomInt(100000, 999999));
    const salt = crypto.randomBytes(16).toString('hex');
    const otpHash = crypto.createHmac('sha256', `${serverSecretSalt}:${salt}`).update(otp).digest('hex');

    tellDb.transaction(() => {
      tellDb.db
        .prepare(
          `INSERT INTO recovery_otps (target, otp_hash, salt, method, email, expires_at_ms, attempts, used)
           VALUES (?, ?, ?, 'phone', ?, ?, 0, 0)
           ON CONFLICT(target) DO UPDATE SET
             otp_hash = excluded.otp_hash,
             salt = excluded.salt,
             email = excluded.email,
             expires_at_ms = excluded.expires_at_ms,
             attempts = 0,
             used = 0`,
        )
        .run(cleanTarget, otpHash, salt, entry.email, Date.now() + 10 * 60 * 1000);
    });

    await fetch(smsWebhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        to: cleanTarget,
        message: `TELL TV: Tu código de recuperación es ${otp}. Válido por 10 minutos.`,
      }),
    });

    res.json({ ok: true, message: 'Si el número está registrado, enviaremos un código de un solo uso.' });
  });

  app.post('/api/auth/recovery/verify', async (req, res) => {
    const clientIp = req.ip || 'unknown';
    if (!checkRateLimit(`rec_ver:${clientIp}`, 10, 10 * 60 * 1000)) {
      res.status(429).json({ error: 'Demasiados intentos de verificación.' });
      return;
    }

    const { target, otp } = req.body as { target?: string; otp?: string };
    const cleanTarget = String(target || '').trim();
    const cleanOtp = String(otp || '').trim();

    if (!cleanTarget || !/^\d{6}$/.test(cleanOtp)) {
      res.status(400).json({ error: 'Código de verificación inválido.' });
      return;
    }

    const verified = tellDb.transaction(() => {
      const record = tellDb.db
        .prepare('SELECT * FROM recovery_otps WHERE target = ?')
        .get(cleanTarget) as
        | {
            otp_hash: string;
            salt: string;
            email: string;
            expires_at_ms: number;
            attempts: number;
            used: number;
          }
        | undefined;
      if (!record || record.used || record.expires_at_ms < Date.now() || record.attempts >= 5) {
        return { ok: false, reason: 'Código expirado, usado o bloqueado por intentos.' };
      }
      tellDb.db
        .prepare('UPDATE recovery_otps SET attempts = attempts + 1 WHERE target = ?')
        .run(cleanTarget);

      const computed = crypto
        .createHmac('sha256', `${serverSecretSalt}:${record.salt}`)
        .update(cleanOtp)
        .digest('hex');
      const match =
        computed.length === record.otp_hash.length &&
        crypto.timingSafeEqual(Buffer.from(computed), Buffer.from(record.otp_hash));
      if (!match) {
        return { ok: false, reason: 'Código incorrecto.' };
      }
      tellDb.db.prepare('UPDATE recovery_otps SET used = 1 WHERE target = ?').run(cleanTarget);
      return { ok: true, email: record.email };
    });

    if (!verified.ok || !verified.email) {
      res.status(400).json({ error: verified.reason || 'Verificación fallida.' });
      return;
    }

    await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:sendOobCode?key=${encodeURIComponent(getFirebaseConfig().apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ requestType: 'PASSWORD_RESET', email: verified.email }),
      },
    );

    res.json({
      ok: true,
      message: 'Identidad verificada. Se envió el enlace seguro de nueva contraseña al correo vinculado.',
    });
  });

  // --- Synchronized Account Deletion & Minimum Legal Retention ---
  async function checkAuthUserStillExists(uid: string, idToken?: string): Promise<boolean> {
    try {
      return await identityAdapter.authUserExists(uid);
    } catch {
      if (!idToken) return true;
      const authHost = process.env.FIREBASE_AUTH_EMULATOR_HOST?.trim();
      const lookupBase = authHost
        ? `http://${authHost}/identitytoolkit.googleapis.com/v1`
        : 'https://identitytoolkit.googleapis.com/v1';
      try {
        const resp = await fetch(
          `${lookupBase}/accounts:lookup?key=${encodeURIComponent(fbCfg.apiKey)}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ idToken }),
            signal: AbortSignal.timeout(8000),
          },
        );
        if (!resp.ok) return false;
        const data = (await resp.json()) as { users?: Array<{ localId?: string }> };
        return Boolean(data.users?.some((u) => u.localId === uid));
      } catch {
        return true;
      }
    }
  }

  app.get('/api/account/pending-deletion', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const tombstone = tellDb.getDeletedAccount(authUser.uid);
    if (!tombstone) {
      res.json({
        ok: true,
        pending: false,
        status: 'none',
        pendingSystems: [],
        signInProvider: authUser.signInProvider || 'password',
        providerIds: authUser.providerIds || [],
      });
      return;
    }

    const summary = reconcileDeletedAccountStatus(tellDb, authUser.uid, Date.now());
    let pendingSystems = [...summary.pendingSystems];
    let effectiveStatus = summary.status;

    if (effectiveStatus === 'completed') {
      const authStillPresent = await withServerTimeout(
        checkAuthUserStillExists(authUser.uid, req.authIdToken),
        3_000,
        false,
      );
      if (authStillPresent) {
        tellDb.enqueueSystemDeletion({
          uid: authUser.uid,
          targetSystem: 'firebase_auth',
          targetRef: authUser.uid,
        });
        pendingSystems = ['firebase_auth'];
        effectiveStatus = 'partial_retrying';
      }
    }

    res.json({
      ok: true,
      pending: effectiveStatus !== 'completed',
      status: effectiveStatus,
      fullyDeleted: effectiveStatus === 'completed',
      pendingSystems,
      steps: summary.steps,
      signInProvider: authUser.signInProvider || 'password',
      providerIds: authUser.providerIds || [],
    });
  });

  async function handleAccountDeletion(req: AuthenticatedRequest, res: Response): Promise<void> {
    const authUser = req.authUser!;
    const authIdToken = req.authIdToken;
    const body = (req.body && typeof req.body === 'object' ? req.body : {}) as {
      uid?: unknown;
      targetUid?: unknown;
      username?: unknown;
      followingTargets?: unknown;
    };

    const bodyFollowingTargets = Array.isArray(body.followingTargets)
      ? body.followingTargets
          .map((t) => (typeof t === 'string' ? t.trim() : ''))
          .filter((t) => Boolean(t) && t !== authUser.uid)
      : [];

    const requestedUid =
      typeof body.uid === 'string' && body.uid.trim()
        ? body.uid.trim()
        : typeof body.targetUid === 'string' && body.targetUid.trim()
        ? body.targetUid.trim()
        : undefined;

    if (requestedUid && requestedUid !== authUser.uid) {
      res.status(403).json({
        ok: false,
        code: 'UID_MISMATCH',
        error: 'El UID solicitado no coincide con el usuario autenticado en el token verificado.',
      });
      return;
    }

    const existingTombstone = tellDb.getDeletedAccount(authUser.uid);
    if (existingTombstone?.status === 'completed') {
      const authStillExists = await checkAuthUserStillExists(authUser.uid, authIdToken);
      if (!authStillExists) {
        res.json({
          ok: true,
          alreadyDeleted: true,
          uid: authUser.uid,
          status: 'completed',
          fullyDeleted: true,
          pendingSystems: [],
          steps: existingTombstone.steps,
          releasedIdentifiers: { username: null, phoneE164: null },
          retainedLegalRecords: [
            'wallets (saldo y contadores financieros sin PII)',
            'token_ledger (movimientos contables de 5 años)',
            'payment_intents (correo anonimizado)',
            'moderation_logs (nombre de usuario anonimizado)',
          ],
          message: 'Tu cuenta ya fue eliminada y verificada en todos los sistemas.',
        });
        return;
      }
    }

    const maxAgeSec = options.recentAuthWindowSeconds ?? 300;
    const nowSec = Math.floor(Date.now() / 1000);
    const missingAuthTimeWhenRequired =
      !options.verifyTokenOverride && typeof authUser.authTimeSec !== 'number';
    const isStaleSession =
      typeof authUser.authTimeSec === 'number' && nowSec - authUser.authTimeSec > maxAgeSec;

    if (missingAuthTimeWhenRequired || isStaleSession) {
      res.status(428).json({
        ok: false,
        code: 'REQUIRES_RECENT_LOGIN',
        requiresRecentLogin: true,
        signInProvider: authUser.signInProvider || 'password',
        providerIds:
          authUser.providerIds && authUser.providerIds.length > 0
            ? authUser.providerIds
            : authUser.signInProvider
            ? [authUser.signInProvider]
            : ['password'],
        authAgeSeconds:
          typeof authUser.authTimeSec === 'number' ? Math.max(0, nowSec - authUser.authTimeSec) : null,
        maxAgeSeconds: maxAgeSec,
        error:
          'Por seguridad, confirma nuevamente tu identidad antes de eliminar definitivamente tu cuenta.',
      });
      return;
    }

    const knownUsernameFromBody =
      typeof body.username === 'string' ? body.username.trim().toLowerCase() : undefined;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();

    // Discover Firestore-only media/username BEFORE deleting Firestore docs (when using real Firebase)
    let discoveredUsername: string | undefined;
    let discoveredStoragePaths: string[] = [];
    if (authIdToken && identityAdapter instanceof FirebaseAdminIdentityAdapter) {
      const discovered = await restCleaner.discoverUserResources(authUser.uid, authIdToken);
      discoveredUsername = discovered.username;
      discoveredStoragePaths = discovered.storagePaths;
    }

    const { adapter: resolvedAvatarAdapterForDeletion } = await resolveAvatarBucketAdapter();
    const deletionStorageAdapter =
      resolvedAvatarAdapterForDeletion !== storageAdapter.avatarSupabaseAdapter
        ? new CompositeStorageAdapter(baseFirebaseAdapter, supabaseAdapter, resolvedAvatarAdapterForDeletion)
        : storageAdapter;

    const prep = tellDb.transaction(() => {
      const existingAuthRow = tellDb.getAuthByUid(authUser.uid);
      const alreadyPurgedSqlite = Boolean(existingTombstone) && !existingAuthRow;

      let effectiveUsername = existingAuthRow?.username || knownUsernameFromBody || discoveredUsername;
      let releasedPhone: string | undefined = existingAuthRow?.phoneE164;
      let emailHash = existingTombstone?.emailHash || '';
      let anonymizedEmail = `redacted_${authUser.uid.slice(0, 8)}@deleted.local`;
      const videoQueueIds: string[] = [];
      const extraStoragePaths = [...discoveredStoragePaths];
      const avatarPathsToPurge: string[] = [];
      const followedTargetUids = new Set<string>(bodyFollowingTargets);

      if (!alreadyPurgedSqlite) {
        const purged = tellDb.purgeUserPersonalSqliteData(authUser.uid, authUser.email);
        for (const t of purged.followedTargetUids) followedTargetUids.add(t);
        effectiveUsername = purged.username || knownUsernameFromBody || discoveredUsername;
        releasedPhone = purged.phoneE164;
        emailHash = purged.emailHash;
        anonymizedEmail = purged.anonymizedEmail;
        for (const avPath of purged.avatarStoragePaths || []) {
          if (avPath && avPath.startsWith('avatars/')) {
            avatarPathsToPurge.push(avPath);
          }
        }
        const safeUidSeg = sanitizeStoragePathSegment(authUser.uid, 'user');
        const hasAvatarBucketWork = Boolean(resolvedAvatarAdapterForDeletion || avatarPathsToPurge.length > 0);

        tellDb.recordDeletedAccountTombstone({
          uid: authUser.uid,
          emailHash,
          status: 'in_progress',
          requestedBy: authUser.uid,
          steps: {
            sqlite_personal: 'completed',
            firebase_auth: 'pending',
            firestore_user: 'pending',
            firestore_private: 'pending',
            firestore_notifications: 'pending',
            ...(effectiveUsername ? { [`firestore_username:${effectiveUsername}`]: 'pending' } : {}),
            firebase_storage: 'pending',
            ...(supabaseAdapter ? { supabase_storage: 'pending' } : {}),
            ...(hasAvatarBucketWork ? { supabase_avatars: 'pending' } : {}),
          },
          attempts: 0,
          maxAttempts: 12,
          nextRetryAtMs: 0,
          requestedAt: nowIso,
        });

        for (const v of purged.videos) {
          const sp = v.storagePath || extractStoragePathFromUrl(v.mediaUrl, bucketName);
          if (sp) extraStoragePaths.push(sp);
          const q = tellDb.enqueueVideoDeletion({
            videoId: v.videoId,
            reservationId: v.reservationId,
            ownerId: authUser.uid,
            mediaUrl: v.mediaUrl,
            storagePath: sp,
            reason: 'reservation_cancelled',
          });
          videoQueueIds.push(q.id);
        }
        for (const rm of purged.reservationMedia) {
          const sp = extractStoragePathFromUrl(rm.mediaUrl, bucketName);
          if (sp) extraStoragePaths.push(sp);
          const q = tellDb.enqueueVideoDeletion({
            videoId: rm.videoId || `resv_${rm.reservationId}`,
            reservationId: rm.reservationId,
            ownerId: authUser.uid,
            mediaUrl: rm.mediaUrl,
            storagePath: sp,
            reason: 'reservation_cancelled',
          });
          videoQueueIds.push(q.id);
        }
        if (purged.photoUrl) {
          const photoStoragePath =
            purged.photoStoragePath || extractStoragePathFromUrl(purged.photoUrl, bucketName);
          if (photoStoragePath) {
            if (photoStoragePath.startsWith('avatars/')) {
              avatarPathsToPurge.push(photoStoragePath);
            } else {
              extraStoragePaths.push(photoStoragePath);
            }
          }
          if (purged.photoUrl.startsWith('/api/media/') || photoStoragePath) {
            const q = tellDb.enqueueVideoDeletion({
              videoId: `avatar_${authUser.uid}`,
              ownerId: authUser.uid,
              mediaUrl: purged.photoUrl,
              storagePath: photoStoragePath,
              reason: 'reservation_cancelled',
            });
            videoQueueIds.push(q.id);
          }
        }
        for (const partPath of purged.uploadPartPaths) {
          tellDb.enqueueSystemDeletion({
            uid: authUser.uid,
            targetSystem: 'local_media',
            targetRef: partPath,
          });
        }

        if (hasAvatarBucketWork) {
          for (const avPath of Array.from(new Set(avatarPathsToPurge))) {
            tellDb.enqueueSystemDeletion({
              uid: authUser.uid,
              targetSystem: 'supabase_storage',
              targetRef: avPath,
            });
          }
          tellDb.enqueueSystemDeletion({
            uid: authUser.uid,
            targetSystem: 'supabase_storage',
            targetRef: `avatars/${safeUidSeg}/`,
          });
          if (safeUidSeg !== authUser.uid) {
            tellDb.enqueueSystemDeletion({
              uid: authUser.uid,
              targetSystem: 'supabase_storage',
              targetRef: `avatars/${authUser.uid}/`,
            });
          }
        }

        tellDb.appendActivityLog(
          authUser.uid,
          anonymizedEmail,
          'account_deleted',
          'user',
          authUser.uid,
          'Solicitud de eliminación sincronizada; identificadores liberados y ledger económico/moderación anonimizado.',
        );
      } else {
        for (const q of tellDb.getVideoDeletionQueue(500)) {
          if (q.ownerId === authUser.uid && q.status !== 'verified_deleted') {
            videoQueueIds.push(q.id);
            if (q.storagePath) extraStoragePaths.push(q.storagePath);
          }
        }
      }

      // Ensure all mandatory external targets are queued (idempotent)
      for (const sp of discoveredStoragePaths) {
        tellDb.enqueueSystemDeletion({
          uid: authUser.uid,
          targetSystem: isSupabaseStoragePath(sp) ? 'supabase_storage' : 'firebase_storage',
          targetRef: sp,
        });
      }
      if (supabaseAdapter) {
        tellDb.enqueueSystemDeletion({
          uid: authUser.uid,
          targetSystem: 'supabase_storage',
          targetRef: `users/${authUser.uid}/`,
        });
      }
      if (resolvedAvatarAdapterForDeletion) {
        const safeUidSeg = sanitizeStoragePathSegment(authUser.uid, 'user');
        tellDb.enqueueSystemDeletion({
          uid: authUser.uid,
          targetSystem: 'supabase_storage',
          targetRef: `avatars/${safeUidSeg}/`,
        });
      }
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firebase_storage',
        targetRef: `videos/${authUser.uid}/`,
      });
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firebase_storage',
        targetRef: `uploads/${authUser.uid}/`,
      });
      if (effectiveUsername) {
        tellDb.enqueueSystemDeletion({
          uid: authUser.uid,
          targetSystem: 'firestore_username',
          targetRef: effectiveUsername,
        });
      }
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firestore_notifications',
        targetRef: `notifications/${authUser.uid}`,
      });
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firestore_private',
        targetRef: `users/${authUser.uid}/private/info`,
      });
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firestore_user',
        targetRef: `users/${authUser.uid}`,
      });
      tellDb.enqueueSystemDeletion({
        uid: authUser.uid,
        targetSystem: 'firebase_auth',
        targetRef: authUser.uid,
      });

      return {
        effectiveUsername,
        releasedPhone,
        videoQueueIds,
        extraStoragePaths: Array.from(new Set(extraStoragePaths)),
        followedTargetUids: Array.from(followedTargetUids),
      };
    });

    tellDb.releaseUserFromLegacyStore(legacyStorePath, authUser.uid);
    verifiedTokenCache.clear();

    // 1. Process due video/avatar deletions for this user
    const vidQueueMap = new Map(tellDb.getVideoDeletionQueue(500).map((q) => [q.id, q]));
    for (const qId of prep.videoQueueIds) {
      const qItem = vidQueueMap.get(qId);
      if (qItem && (qItem.status === 'pending' || qItem.status === 'retrying')) {
        await processSingleDeletionItem(
          tellDb,
          deletionStorageAdapter,
          uploadsDir,
          bucketName,
          qItem,
          nowMs,
          { restCleaner, userIdToken: authIdToken },
        );
      }
    }

    // 2. Process non-Auth external targets first, then Firebase Auth LAST (so idToken stays valid for REST fallback)
    const executionOrder: Record<string, number> = {
      sqlite_personal: 0,
      local_media: 1,
      supabase_storage: 2,
      firebase_storage: 3,
      firestore_username: 4,
      firestore_user: 5,
      firestore_private: 6,
      firestore_notifications: 7,
      firebase_auth: 99,
    };
    const pendingSysItems = tellDb
      .getSystemDeletionQueueByUid(authUser.uid)
      .filter((q) => q.status === 'pending' || q.status === 'retrying')
      .sort(
        (a, b) =>
          (executionOrder[a.targetSystem] ?? 50) - (executionOrder[b.targetSystem] ?? 50),
      );

    for (const sItem of pendingSysItems) {
      const outcome = await processSingleSystemDeletionItem(
        tellDb,
        deletionStorageAdapter,
        identityAdapter,
        sItem,
        nowMs,
        {
          restCleaner,
          userIdToken: authIdToken,
          knownUsername: prep.effectiveUsername,
          extraStoragePaths: prep.extraStoragePaths,
          knownFollowingTargetUids: prep.followedTargetUids,
        },
      );
      if (!outcome.verifiedDeleted && sItem.targetSystem === 'supabase_storage' && sItem.targetRef.startsWith('avatars/')) {
        recordAvatarTrace({
          traceId: `av_del_${Date.now().toString(36)}`,
          event: 'avatar_deletion_pending',
          uid: authUser.uid,
          bucket: resolvedAvatarAdapterForDeletion?.bucketName || DEFAULT_SUPABASE_AVATAR_BUCKET,
          objectPath: sItem.targetRef,
          error: outcome.error,
        });
      }
    }

    const summary = reconcileDeletedAccountStatus(tellDb, authUser.uid, nowMs);
    res.json({
      ok: true,
      uid: authUser.uid,
      status: summary.status,
      fullyDeleted: summary.fullyDeleted,
      pendingSystems: summary.pendingSystems,
      steps: summary.steps,
      releasedIdentifiers: {
        username: prep.effectiveUsername || null,
        phoneE164: prep.releasedPhone || null,
      },
      retainedLegalRecords: [
        'wallets (saldo y contadores financieros sin PII)',
        'token_ledger (movimientos contables de 5 años)',
        'payment_intents (correo anonimizado)',
        'moderation_logs (nombre de usuario anonimizado)',
      ],
      message: summary.fullyDeleted
        ? 'Tu cuenta, perfil, identificadores y videos fueron eliminados y verificados en todos los sistemas.'
        : `No se pudo completar la eliminación total en todos los sistemas; siguen pendientes: ${summary.pendingSystems.join(
            ', ',
          )}.`,
    });
  }

  app.delete('/api/account/delete', requireAuth, (req: AuthenticatedRequest, res) => {
    void handleAccountDeletion(req, res);
  });

  app.post('/api/account/delete', requireAuth, (req: AuthenticatedRequest, res) => {
    void handleAccountDeletion(req, res);
  });

  app.get('/api/account/deletion-status/:uid', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const targetUid = String(req.params.uid || '').trim();
    if (authUser.uid !== targetUid && !isUserAdmin(authUser)) {
      res.status(403).json({ error: 'No autorizado.' });
      return;
    }
    const tombstone = tellDb.getDeletedAccount(targetUid);
    if (!tombstone) {
      res.status(404).json({ error: 'No existe registro de eliminación para esa cuenta.' });
      return;
    }
    res.json({
      ok: true,
      tombstone,
      queue: tellDb.getSystemDeletionQueueByUid(targetUid),
    });
  });

  // --- Signed Private Bucket Upload Authorization (Supabase Storage) ---
  app.post('/api/media/authorize-upload', requireAuth, verifyAppCheckIfConfigured, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!isVerifiedIdentity(authUser)) {
      res.status(403).json({
        error: 'Verifica tu correo electrónico o número telefónico para subir videos.',
      });
      return;
    }
    if (!checkRateLimit(`auth_upl:${authUser.uid}`, 20, 10 * 60_000)) {
      res.status(429).json({ error: 'Demasiadas autorizaciones de subida seguidas. Espera unos minutos.' });
      return;
    }

    const sbEnv = getSupabaseEnvConfigStatus();
    if (!supabaseAdapter) {
      res.status(424).json({
        code: 'SUPABASE_NOT_CONFIGURED',
        error: `Supabase Storage no está configurado en el servidor. Agrega en Secrets: ${sbEnv.missingSecrets.join(', ') || 'SUPABASE_URL, SUPABASE_SECRET_KEY'}.`,
        missingSecrets: sbEnv.missingSecrets,
      });
      return;
    }

    const {
      reservationId,
      cycleId,
      isAdminLibrary,
      fileName,
      mimeType,
      totalBytes,
      durationSeconds,
    } = (req.body || {}) as {
      reservationId?: string;
      cycleId?: string;
      isAdminLibrary?: boolean;
      fileName?: string;
      mimeType?: string;
      totalBytes?: number;
      durationSeconds?: number;
    };

    const isAdmin = isUserAdmin(authUser);
    const adminLibMode = Boolean(isAdminLibrary) || String(reservationId || '').trim() === 'admin_bank';
    if (adminLibMode && !isAdmin) {
      res.status(403).json({ error: 'Solo la cuenta administradora puede subir videos a la biblioteca privada.' });
      return;
    }

    const cleanResvId = adminLibMode
      ? String(reservationId || 'admin_bank').trim()
      : String(reservationId || '').trim();
    const cleanName = String(fileName || 'video.mp4').slice(0, 200);
    const cleanMime = String(mimeType || '').slice(0, 80);
    const size = Number(totalBytes || 0);
    const dur = Number(durationSeconds || 0);

    if ((!adminLibMode && !cleanResvId) || !Number.isInteger(size) || size <= 0) {
      res.status(400).json({ error: 'Tamaño de archivo inválido (no puede estar vacío / 0 bytes).' });
      return;
    }
    if (size > effectiveMaxUploadBytes) {
      res.status(413).json({
        code: 'VIDEO_EXCEEDS_40MB_LIMIT',
        maxBytes: effectiveMaxUploadBytes,
        error: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      });
      return;
    }
    if (!isAllowedUploadFile(cleanMime, cleanName, true)) {
      res.status(400).json({
        error: 'Formato de video no compatible. Usa MP4, MOV, M4V, WebM, 3GP, MKV o AVI.',
      });
      return;
    }
    if (dur > 0 && dur > FREE_SEGMENT_DURATION_SECONDS + 1.5) {
      res.status(400).json({
        error: `El video dura ${Math.ceil(dur)}s y excede el máximo del turno (1 minuto / 60s).`,
      });
      return;
    }

    if (!isAdmin) {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const uploaded24h = tellDb.sumUploadedBytesSince(authUser.uid, since24h);
      const expectedStoredFootprint = Math.min(size, RECOMMENDED_STORED_VIDEO_BYTES);
      if (uploaded24h + expectedStoredFootprint > MAX_DAILY_UPLOAD_BYTES) {
        res.status(429).json({
          code: 'DAILY_UPLOAD_QUOTA_EXCEEDED',
          error: 'Alcanzaste el límite diario de transferencia de video (750 MB / 24h) para proteger la plataforma.',
        });
        return;
      }
    }

    let resolvedCycleId = String(cycleId || '').replace(/[^0-9a-zA-Z_-]/g, '');
    if (!adminLibMode) {
      try {
        const resv = assertReservationUploadAuthorized(authUser, cleanResvId);
        resolvedCycleId = resv.cycleId;
      } catch (authErr) {
        const e = authErr as Error & {
          httpStatus?: number;
          code?: string;
          queuePosition?: number;
          activeCycleId?: string;
          lastCompletedTurn?: number;
          windowStart?: number;
          windowEnd?: number;
          activeSlotsUsed?: number;
          maxConcurrentUploads?: number;
        };
        res.status(e.httpStatus || 423).json({
          code: e.code,
          queuePosition: e.queuePosition,
          activeCycleId: e.activeCycleId,
          lastCompletedTurn: e.lastCompletedTurn,
          windowStart: e.windowStart,
          windowEnd: e.windowEnd,
          activeSlotsUsed: e.activeSlotsUsed,
          maxConcurrentUploads: e.maxConcurrentUploads,
          error: e.message,
        });
        return;
      }
    }

    const ext = resolveExtension(cleanName, cleanMime);
    const targetPath = buildUniqueVideoObjectPath({
      uid: authUser.uid,
      cycleId: resolvedCycleId,
      ext,
      isAdminUpload: adminLibMode || isAdmin,
    });
    recordUploadTrace(req, 'authorization_result', 'ok', {
      objectPath: targetPath,
      details: { adminLibMode, cleanResvId, size },
    });

    const sbStartMs = Date.now();
    recordUploadTrace(req, 'supabase_result', 'info', {
      bucket: supabaseAdapter.bucketName,
      objectPath: targetPath,
      details: { operation: 'createSignedUploadAuthorization' },
    });
    try {
      const signed = await supabaseAdapter.createSignedUploadAuthorization(targetPath);
      recordUploadTrace(req, 'supabase_result', 'ok', {
        bucket: signed.bucket,
        objectPath: signed.path,
        durationMs: Date.now() - sbStartMs,
      });
      res.json({
        ok: true,
        bucket: signed.bucket,
        storagePath: signed.path,
        signedUrl: signed.signedUrl,
        token: signed.token,
        reservationId: cleanResvId,
        cycleId: resolvedCycleId,
        maxBytes: MAX_VIDEO_BYTES,
        maxDurationSeconds: FREE_SEGMENT_DURATION_SECONDS,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'No se pudo autorizar la subida privada en Supabase.';
      recordUploadTrace(req, 'supabase_result', 'failed', {
        httpStatus: 424,
        bucket: supabaseAdapter.bucketName,
        objectPath: targetPath,
        durationMs: Date.now() - sbStartMs,
        error: msg,
      });
      res.status(424).json({
        error: msg,
        supabaseError: true,
        traceId: req.uploadTraceId,
      });
    }
  });

  // --- Chunked Resumable Gallery Upload Endpoints (Part 1) ---
  app.get('/api/media/upload/limits', requireAuth, async (_req: AuthenticatedRequest, res) => {
    const sbEnv = getSupabaseEnvConfigStatus();
    const bucketInspection = supabaseAdapter ? await supabaseAdapter.inspectVideoBucketLimits() : null;
    res.json({
      ok: true,
      maxRawUploadBytes: MAX_CLIENT_OPTIMIZED_VIDEO_BYTES,
      maxClientOptimizedBytes: MAX_CLIENT_OPTIMIZED_VIDEO_BYTES,
      serverTranscodeEnabled: false,
      maxStoredVideoBytes: MAX_CLIENT_OPTIMIZED_VIDEO_BYTES,
      clientChunkSizeBytes: CHUNK_SIZE_BYTES,
      supabase: {
        configured: Boolean(supabaseAdapter),
        bucket: supabaseAdapter?.bucketName || sbEnv.bucket || DEFAULT_SUPABASE_BUCKET,
        tusThresholdBytes: SUPABASE_TUS_THRESHOLD_BYTES,
        tusChunkSizeBytes: SUPABASE_TUS_CHUNK_SIZE_BYTES,
        freeTierGlobalLimitBytes: SUPABASE_FREE_TIER_GLOBAL_LIMIT_BYTES,
        inspection: bucketInspection,
      },
    });
  });

  app.post('/api/media/upload/init', requireAuth, verifyAppCheckIfConfigured, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (!checkRateLimit(`upload_init:${authUser.uid}`, 20, 10 * 60_000)) {
      res.status(429).json({ error: 'Has iniciado demasiadas subidas seguidas. Espera unos minutos.' });
      return;
    }

    const {
      reservationId,
      cycleId,
      segmentType,
      isAdminLibrary,
      fileName,
      mimeType,
      totalBytes,
      fileFingerprint,
      durationSeconds,
    } = req.body as {
      reservationId?: string;
      cycleId?: string;
      segmentType?: 'paid' | 'free';
      isAdminLibrary?: boolean;
      fileName?: string;
      mimeType?: string;
      totalBytes?: number;
      fileFingerprint?: string;
      durationSeconds?: number;
    };

    const isAdmin = isUserAdmin(authUser);
    const adminLibMode = Boolean(isAdminLibrary) || String(reservationId || '').trim() === 'admin_bank';
    if (adminLibMode && !isAdmin) {
      res.status(403).json({ error: 'Solo la cuenta administradora puede subir videos a la biblioteca privada.' });
      return;
    }

    const cleanResvId = adminLibMode
      ? String(reservationId || 'admin_bank').trim()
      : String(reservationId || '').trim();
    const cleanName = String(fileName || 'video.mp4').slice(0, 200);
    const cleanMime = String(mimeType || '').slice(0, 80);
    const size = Number(totalBytes || 0);
    const fingerprint = String(fileFingerprint || `${cleanName}:${size}`).slice(0, 180);
    const dur = Number(durationSeconds || 0);

    if ((!adminLibMode && !cleanResvId) || !Number.isInteger(size) || size <= 0) {
      res.status(400).json({ error: 'Tamaño de archivo inválido (no puede estar vacío / 0 bytes).' });
      return;
    }
    if (size > effectiveMaxUploadBytes) {
      res.status(413).json({
        code: 'VIDEO_EXCEEDS_40MB_LIMIT',
        maxBytes: effectiveMaxUploadBytes,
        error: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
      });
      return;
    }

    if (!isAdmin) {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const uploaded24h = tellDb.sumUploadedBytesSince(authUser.uid, since24h);
      const expectedStoredFootprint = Math.min(size, MAX_STORED_VIDEO_BYTES);
      if (uploaded24h + expectedStoredFootprint > MAX_DAILY_UPLOAD_BYTES) {
        res.status(429).json({
          code: 'DAILY_UPLOAD_QUOTA_EXCEEDED',
          error: 'Alcanzaste el límite diario de transferencia de video (750 MB / 24h) para proteger la plataforma.',
        });
        return;
      }
    }

    if (!isAllowedUploadFile(cleanMime, cleanName, true)) {
      res.status(400).json({
        error:
          'Formato de video no compatible. Usa MP4, MOV, M4V, WebM, 3GP, MKV o AVI desde la galería.',
      });
      return;
    }

    let resolvedCycleId = sanitizeStoragePathSegment(String(cycleId || ''), adminLibMode ? 'bank' : '');
    if (!adminLibMode) {
      try {
        const resv = assertReservationUploadAuthorized(authUser, cleanResvId);
        resolvedCycleId = resolvedCycleId || resv.cycleId;
      } catch (authErr) {
        const e = authErr as Error & {
          httpStatus?: number;
          code?: string;
          queuePosition?: number;
          activeCycleId?: string;
          lastCompletedTurn?: number;
          windowStart?: number;
          windowEnd?: number;
          activeSlotsUsed?: number;
          maxConcurrentUploads?: number;
        };
        res.status(e.httpStatus || 423).json({
          code: e.code,
          queuePosition: e.queuePosition,
          activeCycleId: e.activeCycleId,
          lastCompletedTurn: e.lastCompletedTurn,
          windowStart: e.windowStart,
          windowEnd: e.windowEnd,
          activeSlotsUsed: e.activeSlotsUsed,
          maxConcurrentUploads: e.maxConcurrentUploads,
          error: e.message,
        });
        return;
      }
    }

    const maxDur = FREE_SEGMENT_DURATION_SECONDS;
    if (dur > 0 && dur > maxDur + 1.5) {
      res.status(400).json({
        error: `El video dura ${Math.ceil(dur)}s y excede el máximo del turno (1 minuto / 60s).`,
      });
      return;
    }

    const sessionResult = tellDb.transaction(() => {
      const existing = tellDb.db
        .prepare(
          `SELECT * FROM upload_sessions
           WHERE uid = ? AND reservation_id = ? AND file_fingerprint = ? AND status IN ('in_progress', 'interrupted_stalled')
           ORDER BY created_at DESC LIMIT 1`,
        )
        .get(authUser.uid, cleanResvId, fingerprint) as
        | {
            upload_id: string;
            total_bytes: number;
            received_bytes: number;
            part_path: string;
            status: string;
          }
        | undefined;

      const nowIsoInit = new Date(getServerNowMs()).toISOString();
      if (existing && existing.total_bytes === size && fs.existsSync(existing.part_path)) {
        const diskBytes = Math.min(size, fs.statSync(existing.part_path).size);
        tellDb.db
          .prepare(
            `UPDATE upload_sessions
             SET received_bytes = ?, status = 'in_progress', lifecycle_state = 'uploading', last_heartbeat_at = ?, updated_at = ?
             WHERE upload_id = ?`,
          )
          .run(diskBytes, nowIsoInit, nowIsoInit, existing.upload_id);
        return {
          uploadId: existing.upload_id,
          offset: diskBytes,
          chunkSize: CHUNK_SIZE_BYTES,
          resumed: diskBytes > 0,
        };
      }

      if (cleanResvId !== 'admin_bank') {
        tellDb.db
          .prepare(
            `UPDATE upload_sessions
             SET status = 'aborted', lifecycle_state = 'aborted', updated_at = ?
             WHERE uid = ? AND reservation_id = ? AND status = 'interrupted_stalled'`,
          )
          .run(nowIsoInit, authUser.uid, cleanResvId);
      }

      const uploadId = `upl_${crypto.randomUUID()}`;
      const partPath = path.resolve(partialsDir, `${uploadId}.part`);
      fs.writeFileSync(partPath, Buffer.alloc(0));
      const nowIso = nowIsoInit;

      const rec: UploadSessionRecord = {
        uploadId,
        uid: authUser.uid,
        reservationId: cleanResvId,
        cycleId: resolvedCycleId,
        segmentType: 'free',
        fileName: cleanName,
        mimeType: cleanMime || 'video/mp4',
        fileFingerprint: fingerprint,
        totalBytes: size,
        receivedBytes: 0,
        durationSeconds: dur,
        partPath,
        status: 'in_progress',
        createdAt: nowIso,
        updatedAt: nowIso,
      };

      tellDb.db
        .prepare(
          `INSERT INTO upload_sessions
           (upload_id, uid, reservation_id, cycle_id, segment_type, file_name, mime_type, file_fingerprint, total_bytes, received_bytes, duration_seconds, part_path, status, lifecycle_state, last_heartbeat_at, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?)`,
        )
        .run(
          rec.uploadId,
          rec.uid,
          rec.reservationId,
          rec.cycleId,
          rec.segmentType,
          rec.fileName,
          rec.mimeType,
          rec.fileFingerprint,
          rec.totalBytes,
          0,
          rec.durationSeconds,
          rec.partPath,
          'in_progress',
          nowIso,
          nowIso,
          nowIso,
        );

      return {
        uploadId,
        offset: 0,
        chunkSize: CHUNK_SIZE_BYTES,
        resumed: false,
      };
    });

    recordUploadTrace(req, 'authorization_result', 'ok', {
      details: {
        stage: 'upload_init',
        uploadId: sessionResult.uploadId,
        offset: sessionResult.offset,
        resumed: sessionResult.resumed,
        totalBytes: size,
        adminLibMode,
      },
    });
    res.json({ ok: true, ...sessionResult });
  });

  app.post('/api/media/upload/heartbeat/:uploadId', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const row = tellDb.db
      .prepare('SELECT upload_id, uid, reservation_id, status FROM upload_sessions WHERE upload_id = ?')
      .get(uploadId) as
      | { upload_id: string; uid: string; reservation_id: string; status: string }
      | undefined;
    if (!row || row.uid !== authUser.uid) {
      res.status(404).json({ error: 'Sesión de subida no encontrada.' });
      return;
    }
    if (row.status !== 'in_progress') {
      res.status(409).json({ error: 'La sesión de subida ya no está activa.' });
      return;
    }
    if (row.reservation_id !== 'admin_bank') {
      try {
        assertReservationUploadAuthorized(authUser, row.reservation_id);
      } catch (authErr) {
        const e = authErr as Error & {
          httpStatus?: number;
          code?: string;
          queuePosition?: number;
          windowStart?: number;
          windowEnd?: number;
          lastCompletedTurn?: number;
        };
        res.status(e.httpStatus || 423).json({
          code: e.code,
          queuePosition: e.queuePosition,
          windowStart: e.windowStart,
          windowEnd: e.windowEnd,
          lastCompletedTurn: e.lastCompletedTurn,
          error: e.message,
        });
        return;
      }
    } else if (!isUserAdmin(authUser)) {
      res.status(403).json({ error: 'Solo la cuenta administradora puede operar en la biblioteca privada.' });
      return;
    }
    const nowIso = new Date(getServerNowMs()).toISOString();
    tellDb.db
      .prepare('UPDATE upload_sessions SET last_heartbeat_at = ?, updated_at = ? WHERE upload_id = ?')
      .run(nowIso, nowIso, uploadId);
    res.json({ ok: true, uploadId, lastHeartbeatAt: nowIso });
  });

  interface UploadCompressionJobState {
    uploadId: string;
    uid: string;
    reservationId: string;
    status: 'compressing' | 'uploading_storage' | 'completed' | 'failed';
    compressionPercent: number;
    compressionPass: number;
    totalPasses: number;
    rawBytes: number;
    compressedBytes?: number;
    storagePercent?: number;
    message: string;
    httpStatus?: number;
    error?: string;
    code?: string;
    supabaseError?: boolean;
    traceId?: string;
    diagnostics?: Record<string, unknown>;
    result?: Record<string, unknown>;
    updatedAtMs: number;
  }
  const uploadCompressionJobs = new Map<string, UploadCompressionJobState>();
  const inFlightFinalizePromises = new Map<
    string,
    Promise<{ httpStatus: number; body: Record<string, unknown> }>
  >();
  const inFlightFinalizeReservations = new Map<string, string>();

  const pruneUploadCompressionJobs = () => {
    const cutoff = Date.now() - 30 * 60_000;
    for (const [k, job] of uploadCompressionJobs.entries()) {
      if ((job.status === 'completed' || job.status === 'failed') && job.updatedAtMs < cutoff) {
        uploadCompressionJobs.delete(k);
      }
    }
  };

  app.get('/api/media/upload/status/:uploadId', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const job = uploadCompressionJobs.get(uploadId);
    if (job) {
      if (job.uid !== authUser.uid) {
        res.status(404).json({ error: 'Sesión de subida no encontrada.' });
        return;
      }
      res.json({
        ok: true,
        uploadId: job.uploadId,
        status: job.status,
        compressionPercent: job.compressionPercent,
        compressionPass: job.compressionPass,
        totalPasses: job.totalPasses,
        rawBytes: job.rawBytes,
        compressedBytes: job.compressedBytes,
        storagePercent: job.storagePercent,
        message: job.message,
        httpStatus: job.httpStatus,
        error: job.error,
        code: job.code,
        supabaseError: job.supabaseError,
        traceId: job.traceId,
        diagnostics: job.diagnostics,
        result: job.result,
      });
      return;
    }

    const row = tellDb.db
      .prepare('SELECT upload_id, uid, status, total_bytes, received_bytes, part_path FROM upload_sessions WHERE upload_id = ?')
      .get(uploadId) as
      | {
          upload_id: string;
          uid: string;
          status: string;
          total_bytes: number;
          received_bytes: number;
          part_path: string;
        }
      | undefined;
    if (!row || row.uid !== authUser.uid) {
      res.status(404).json({ error: 'Sesión de subida no encontrada.' });
      return;
    }
    if (row.status === 'aborted') {
      res.json({
        ok: true,
        uploadId: row.upload_id,
        status: 'failed',
        compressionPercent: 0,
        compressionPass: 1,
        totalPasses: 1,
        rawBytes: row.total_bytes,
        error: 'La sesión de subida fue cancelada o rechazada durante la validación.',
        message: 'La sesión de subida fue cancelada o rechazada.',
      });
      return;
    }
    if (row.status === 'in_progress') {
      const canRecover = Boolean(
        row.part_path && fs.existsSync(row.part_path) && row.received_bytes === row.total_bytes,
      );
      res.json({
        ok: true,
        uploadId: row.upload_id,
        status: canRecover ? 'interrupted_recoverable' : 'failed',
        recoverable: canRecover,
        compressionPercent: 0,
        compressionPass: 1,
        totalPasses: 1,
        rawBytes: row.total_bytes,
        error: canRecover
          ? undefined
          : 'El procesamiento se interrumpió y el archivo temporal ya no está disponible.',
        message: canRecover
          ? 'Procesamiento interrumpido; reanudando automáticamente...'
          : 'Procesamiento interrumpido.',
      });
      return;
    }
    res.json({
      ok: true,
      uploadId: row.upload_id,
      status: 'completed',
      compressionPercent: 100,
      compressionPass: 1,
      totalPasses: 1,
      rawBytes: row.total_bytes,
      message: 'Procesamiento completado.',
    });
  });

  app.post('/api/media/upload/complete/:uploadId', requireAuth, async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const isAdmin = isUserAdmin(authUser);
      const uploadId = String(req.params.uploadId || '').replace(/[^a-zA-Z0-9_-]/g, '');
      const asyncMode =
        String(req.query.async || '') === '1' ||
        Boolean((req.body as { async?: boolean } | undefined)?.async);

      const inFlightSameUpload = inFlightFinalizePromises.get(uploadId);
      const existingJob = uploadCompressionJobs.get(uploadId);
      if (inFlightSameUpload) {
        if (
          asyncMode &&
          existingJob &&
          existingJob.uid === authUser.uid &&
          (existingJob.status === 'compressing' || existingJob.status === 'uploading_storage')
        ) {
          res.status(202).json({
            ok: true,
            pending: true,
            uploadId,
            status: existingJob.status,
            compressionPercent: existingJob.compressionPercent,
            message: existingJob.message,
          });
          return;
        }
        const sharedOutcome = await inFlightSameUpload;
        res.status(sharedOutcome.httpStatus).json(sharedOutcome.body);
        return;
      }

      if (existingJob && existingJob.uid === authUser.uid) {
        if (existingJob.status === 'completed' && existingJob.result) {
          res.status(200).json(existingJob.result);
          return;
        }
        if (
          asyncMode &&
          (existingJob.status === 'compressing' || existingJob.status === 'uploading_storage')
        ) {
          res.status(202).json({
            ok: true,
            pending: true,
            uploadId,
            status: existingJob.status,
            compressionPercent: existingJob.compressionPercent,
            message: existingJob.message,
          });
          return;
        }
      }

      const row = tellDb.db
        .prepare('SELECT * FROM upload_sessions WHERE upload_id = ?')
        .get(uploadId) as
        | {
            upload_id: string;
            uid: string;
            reservation_id: string;
            cycle_id: string;
            segment_type: 'paid' | 'free';
            file_name: string;
            mime_type: string;
            total_bytes: number;
            received_bytes: number;
            part_path: string;
            status: string;
            tus_upload_url?: string | null;
            optimized_path?: string | null;
            target_supabase_path?: string | null;
            retry_count?: number | null;
          }
        | undefined;

      if (!row || row.uid !== authUser.uid) {
        res.status(404).json({ error: 'Sesión de subida no encontrada.' });
        return;
      }
      if (row.status !== 'in_progress') {
        res.status(409).json({ error: 'Esta sesión de subida ya fue completada o cancelada.' });
        return;
      }

      if (row.reservation_id !== 'admin_bank') {
        try {
          assertReservationUploadAuthorized(authUser, row.reservation_id);
        } catch (authErr) {
          const e = authErr as Error & {
            httpStatus?: number;
            code?: string;
            queuePosition?: number;
            windowStart?: number;
            windowEnd?: number;
            lastCompletedTurn?: number;
          };
          res.status(e.httpStatus || 423).json({
            code: e.code,
            queuePosition: e.queuePosition,
            windowStart: e.windowStart,
            windowEnd: e.windowEnd,
            lastCompletedTurn: e.lastCompletedTurn,
            error: e.message,
          });
          return;
        }
        const activeOtherUpload = inFlightFinalizeReservations.get(row.reservation_id);
        if (activeOtherUpload && activeOtherUpload !== uploadId) {
          res.status(409).json({
            code: 'CONCURRENT_RESERVATION_UPLOAD',
            error: 'Ya existe una subida activa en curso para este turno.',
          });
          return;
        }
      } else if (!isAdmin) {
        res.status(403).json({ error: 'Solo la cuenta administradora puede subir a la biblioteca privada.' });
        return;
      }

      if (!fs.existsSync(row.part_path) || row.received_bytes !== row.total_bytes) {
        res.status(400).json({
          error: `Subida incompleta (${row.received_bytes} de ${row.total_bytes} bytes). Reanuda la subida.`,
          receivedBytes: row.received_bytes,
        });
        return;
      }

      pruneUploadCompressionJobs();
      const job: UploadCompressionJobState = {
        uploadId,
        uid: authUser.uid,
        reservationId: row.reservation_id,
        status: 'uploading_storage',
        compressionPercent: 100,
        compressionPass: 1,
        totalPasses: 1,
        rawBytes: row.total_bytes,
        message: 'Verificando video...',
        traceId: req.uploadTraceId,
        updatedAtMs: Date.now(),
      };
      uploadCompressionJobs.set(uploadId, job);

      const cleanupPartFile = () => {
        if (row.part_path && fs.existsSync(row.part_path)) {
          try {
            fs.unlinkSync(row.part_path);
          } catch {
            // Ignore part cleanup failure
          }
        }
      };

      const runFinalize = async (): Promise<{
        httpStatus: number;
        body: Record<string, unknown>;
      }> => {
        try {
          const finalizeStartedAtMs = Date.now();
          const detectedExt = detectMediaMagicExtension(row.part_path);
          const hasKnownNameExt = ALLOWED_VIDEO_EXTENSIONS.has(path.extname(row.file_name || '').toLowerCase());
          const hasVideoMime = String(row.mime_type || '').toLowerCase().startsWith('video/');
          if (!hasKnownNameExt && !hasVideoMime && (!detectedExt || !ALLOWED_VIDEO_EXTENSIONS.has(detectedExt))) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 400,
              body: {
                error: 'El archivo seleccionado no es un contenedor de video compatible (MP4, MOV, WebM, 3GP, MKV, AVI).',
              },
            };
          }

          // Real server-side inspection with ffprobe
          job.message = 'Verificando video...';
          job.updatedAtMs = Date.now();
          const probeStartedAtMs = Date.now();
          let probe: VideoProbeResult;
          try {
            probe = await probeVideoFile(row.part_path);
          } catch {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 400,
              body: {
                error: 'El archivo de video está dañado o no se puede reproducir.',
              },
            };
          }
          const probeMs = Date.now() - probeStartedAtMs;

          if (!probe.hasVideoStream || probe.durationSeconds <= 0) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 400,
              body: {
                error: 'No se detectó una pista de video válida con duración positiva.',
              },
            };
          }

          const maxDur = FREE_SEGMENT_DURATION_SECONDS;
          if (probe.durationSeconds > maxDur + 1.5) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 400,
              body: {
                error: `Duración real verificada (${probe.durationSeconds.toFixed(1)}s) excede el máximo de tu turno (1 minuto / 60s).`,
              },
            };
          }

          if (probe.fileSizeBytes <= 0) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 400,
              body: { code: 'EMPTY_VIDEO_FILE', error: 'El archivo de video está vacío.' },
            };
          }
          if (probe.fileSizeBytes > MAX_CLIENT_OPTIMIZED_VIDEO_BYTES) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 413,
              body: {
                code: 'VIDEO_EXCEEDS_40MB_LIMIT',
                error: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
              },
            };
          }

          const optimizedPath = row.part_path;
          const optProbe = probe;
          const wasCompressed = false;
          const wasModified = false;
          const strategy = 'client_direct' as const;
          const ffmpegProcessingMs = 0;
          const cleanupOptimizationTemps = () => {};

          const rawExt = path.extname(row.file_name || '').toLowerCase();
          const ext = ALLOWED_VIDEO_EXTENSIONS.has(rawExt)
            ? rawExt
            : detectedExt && ALLOWED_VIDEO_EXTENSIONS.has(detectedExt)
            ? detectedExt
            : '.mp4';
          const mimeMap: Record<string, string> = {
            '.mp4': 'video/mp4',
            '.m4v': 'video/mp4',
            '.mov': 'video/quicktime',
            '.qt': 'video/quicktime',
            '.webm': 'video/webm',
            '.3gp': 'video/3gpp',
            '.3gpp': 'video/3gpp',
            '.3g2': 'video/3gpp2',
            '.mkv': 'video/x-matroska',
            '.avi': 'video/x-msvideo',
            '.mpeg': 'video/mpeg',
            '.mpg': 'video/mpeg',
            '.ogv': 'video/ogg',
            '.ts': 'video/mp2t',
            '.mts': 'video/mp2t',
          };
          const incomingMime = String(row.mime_type || '').toLowerCase().trim();
          const effectiveMime = incomingMime.startsWith('video/')
            ? incomingMime
            : mimeMap[ext] || 'video/mp4';

          // SINGLE-PASS READ: computes full SHA-256 + every 128 KiB P2P chunk SHA-256 + manifestHash together
          const hashStartedAtMs = Date.now();
          const p2pManifestDraft = await computeP2pChunkHashesFromFile(
            optimizedPath,
            effectiveMime,
            optProbe.durationSeconds,
            undefined,
            uploadId,
          );
          const hashAndManifestMs = Date.now() - hashStartedAtMs;
          const rawFileHash = p2pManifestDraft.fileHash;
          const finalFileHash = rawFileHash;

          if (
            !isAdmin &&
            row.cycle_id &&
            tellDb.hasDuplicateVideoHash(authUser.uid, row.cycle_id, rawFileHash)
          ) {
            cleanupPartFile();
            tellDb.db
              .prepare("UPDATE upload_sessions SET status = 'aborted', updated_at = ? WHERE upload_id = ?")
              .run(new Date().toISOString(), uploadId);
            return {
              httpStatus: 409,
              body: {
                error: 'Este archivo de video ya fue subido en el ciclo actual (prevención de duplicados).',
              },
            };
          }

          const seedSyncId: string | undefined = undefined;
          const stashSeedSyncIfCompressed = (_srcPath: string) => {};

          job.status = 'uploading_storage';
          job.compressionPercent = 100;
          job.compressedBytes = optProbe.fileSizeBytes;
          job.storagePercent = 0;
          job.message = 'Guardando en almacenamiento...';
          job.updatedAtMs = Date.now();

          const finalName = `${Date.now()}_${crypto.randomUUID()}${ext}`;

          let mediaUrl = `/api/media/${encodeURIComponent(finalName)}`;
          let previewUrl = `${mediaUrl}?pt=${signPlaybackToken(finalName, 7200)}`;
          let storageProvider: 'supabase' | 'local' = 'local';
          let supabasePath: string | undefined;
          let uploadProtocol: 'tus' | 'standard' | 'local' = 'local';

          if (supabaseAdapter) {
            const isBankUpload = row.reservation_id === 'admin_bank' || isAdmin;
            const targetSubPath =
              row.target_supabase_path ||
              buildUniqueVideoObjectPath({
                uid: authUser.uid,
                cycleId: row.cycle_id,
                ext,
                isAdminUpload: isBankUpload,
              });
            tellDb.db
              .prepare('UPDATE upload_sessions SET target_supabase_path = ?, updated_at = ? WHERE upload_id = ?')
              .run(targetSubPath, new Date().toISOString(), uploadId);

            recordUploadTrace(req, 'authorization_result', 'ok', {
              objectPath: targetSubPath,
              details: {
                stage: 'upload_complete_pre_supabase',
                uploadId,
                durationSeconds: optProbe!.durationSeconds,
                rawBytes: row.total_bytes,
                compressedBytes: optProbe!.fileSizeBytes,
                wasCompressed,
                strategy,
                ffmpegProcessingMs,
                effectiveMime,
                usingTus: optProbe!.fileSizeBytes > SUPABASE_TUS_THRESHOLD_BYTES,
              },
            });
            const sbStartMs = Date.now();
            recordUploadTrace(req, 'supabase_result', 'info', {
              bucket: supabaseAdapter.bucketName,
              objectPath: targetSubPath,
              details: {
                operation: optProbe!.fileSizeBytes > SUPABASE_TUS_THRESHOLD_BYTES ? 'uploadFileViaTus' : 'uploadFile',
                uploadId,
                resumingTus: Boolean(row.tus_upload_url),
              },
            });
            let uploaded: Awaited<ReturnType<typeof supabaseAdapter.uploadFile>>;
            try {
              uploaded = await supabaseAdapter.uploadFile(optimizedPath, targetSubPath, effectiveMime, {
                tusUploadUrl: row.tus_upload_url || undefined,
                uploadSessionKey: uploadId,
                ensureAuthorized: () => {
                  if (row.reservation_id !== 'admin_bank') {
                    assertReservationUploadAuthorized(authUser, row.reservation_id);
                  } else if (!isAdmin) {
                    throw Object.assign(new Error('No autorizado para biblioteca privada.'), {
                      httpStatus: 403,
                      code: 'ADMIN_REQUIRED',
                    });
                  }
                },
                onTusUrlCreated: (tusUrl) => {
                  try {
                    tellDb.db
                      .prepare('UPDATE upload_sessions SET tus_upload_url = ?, updated_at = ? WHERE upload_id = ?')
                      .run(tusUrl, new Date().toISOString(), uploadId);
                  } catch {
                    // Ignore non-fatal tus URL cache error
                  }
                },
                onProgress: (pInfo) => {
                  job.storagePercent = pInfo.percent;
                  job.message = `Subiendo video (${pInfo.percent}%)...`;
                  job.updatedAtMs = Date.now();
                },
              });
              if (!uploaded?.path || !Number.isFinite(uploaded.sizeBytes) || uploaded.sizeBytes <= 0) {
                throw new Error('Supabase Storage no devolvió confirmación válida del archivo subido.');
              }
            } catch (sbErr) {
              // Preserve BOTH row.part_path and optimizedPath/tus_upload_url when resumable/retryable!
              const sbDetailed = sbErr instanceof SupabaseStorageUploadError ? sbErr : null;
              const upstreamHttpStatus = sbDetailed?.httpStatus;
              const rawMsg = sbErr instanceof Error ? sbErr.message : 'Error subiendo video a Supabase Storage.';
              const diag = {
                traceId: req.uploadTraceId,
                uploadId,
                fileSizeBytes: optProbe!.fileSizeBytes,
                stage: sbDetailed?.stage || 'storage_upload',
                httpStatus: upstreamHttpStatus ?? 424,
                supabaseMessage: sbDetailed?.supabaseMessage || rawMsg.slice(0, 280),
                attempts: (sbDetailed?.attempts || 1) + Number(row.retry_count || 0),
                recoveryState: sbDetailed?.recoveryState || 'resumable_preserved',
              };

              if (diag.recoveryState === 'terminal' && upstreamHttpStatus === 413) {
                cleanupOptimizationTemps();
              }
              try {
                tellDb.db
                  .prepare(
                    `UPDATE upload_sessions
                     SET retry_count = COALESCE(retry_count, 0) + 1,
                         tus_upload_url = COALESCE(?, tus_upload_url),
                         last_error_stage = ?,
                         last_error_status = ?,
                         last_error_message = ?,
                         updated_at = ?
                     WHERE upload_id = ?`,
                  )
                  .run(
                    sbDetailed?.tusUploadUrl || null,
                    diag.stage,
                    diag.httpStatus,
                    diag.supabaseMessage.slice(0, 350),
                    new Date().toISOString(),
                    uploadId,
                  );
              } catch {
                // Ignore diagnostic column update failure
              }

              console.error(JSON.stringify({ ts: new Date().toISOString(), event: 'telltv_supabase_upload_error', ...diag }));
              recordUploadTrace(req, 'supabase_result', 'failed', {
                httpStatus: diag.httpStatus,
                bucket: supabaseAdapter.bucketName,
                objectPath: targetSubPath,
                durationMs: Date.now() - sbStartMs,
                error: rawMsg,
                details: diag,
              });

              const responseHttpStatus =
                upstreamHttpStatus === 400 ||
                upstreamHttpStatus === 413 ||
                upstreamHttpStatus === 416 ||
                upstreamHttpStatus === 422 ||
                upstreamHttpStatus === 429 ||
                upstreamHttpStatus === 500
                  ? upstreamHttpStatus
                  : 424;

              return {
                httpStatus: responseHttpStatus,
                body: {
                  error: rawMsg,
                  code: sbDetailed?.code || 'SUPABASE_STORAGE_FAILED',
                  supabaseError: true,
                  httpStatus: responseHttpStatus,
                  upstreamStatus: upstreamHttpStatus,
                  diagnostics: diag,
                  traceId: req.uploadTraceId,
                },
              };
            }

            uploadProtocol = uploaded.protocol;
            recordUploadTrace(req, 'supabase_result', 'ok', {
              bucket: supabaseAdapter.bucketName,
              objectPath: uploaded.path,
              durationMs: Date.now() - sbStartMs,
              details: { sizeBytes: uploaded.sizeBytes, protocol: uploaded.protocol, chunksSent: uploaded.chunksSent },
            });
            stashSeedSyncIfCompressed(optimizedPath);
            cleanupOptimizationTemps();
            storageProvider = 'supabase';
            supabasePath = uploaded.path;
            mediaUrl = `/api/media/object?path=${encodeURIComponent(uploaded.path)}`;
            previewUrl = '';
          } else {
            if (isProductionRuntime) {
              const sbStatus = getSupabaseEnvConfigStatus();
              const isInvalidPublic = sbStatus.secretKeyInvalidPublic;
              const errCode = isInvalidPublic
                ? 'SUPABASE_INVALID_PUBLIC_KEY'
                : 'SUPABASE_STORAGE_REQUIRED_IN_PRODUCTION';
              const errMsg = isInvalidPublic
                ? 'Supabase Storage rechazó la clave configurada: SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon). No se permite almacenamiento local en producción.'
                : `Supabase Storage no está configurado en producción (${sbStatus.missingSecrets.join(', ') || 'SUPABASE_URL / SUPABASE_SECRET_KEY'}). No se permite fallback a almacenamiento local.`;
              try {
                tellDb.db
                  .prepare(
                    `UPDATE upload_sessions
                     SET last_error_stage = ?,
                         last_error_status = ?,
                         last_error_message = ?,
                         updated_at = ?
                     WHERE upload_id = ?`,
                  )
                  .run('supabase_config', 503, errMsg.slice(0, 350), new Date().toISOString(), uploadId);
              } catch {
                // Ignore diagnostic update failure
              }
              recordUploadTrace(req, 'supabase_result', 'failed', {
                httpStatus: 503,
                error: errMsg,
                details: { operation: 'local_fallback_blocked_in_production', code: errCode, uploadId },
              });
              console.error(
                JSON.stringify({
                  ts: new Date().toISOString(),
                  event: 'telltv_supabase_required_blocked',
                  traceId: req.uploadTraceId,
                  uploadId,
                  code: errCode,
                }),
              );
              return {
                httpStatus: 503,
                body: {
                  error: errMsg,
                  code: errCode,
                  supabaseError: true,
                  httpStatus: 503,
                  traceId: req.uploadTraceId,
                },
              };
            }
            const finalPath = path.resolve(uploadsDir, finalName);
            fs.renameSync(optimizedPath, finalPath);
            stashSeedSyncIfCompressed(finalPath);
            cleanupOptimizationTemps();
            previewUrl = '';
            recordUploadTrace(req, 'supabase_result', 'info', {
              details: { operation: 'skipped_local_fallback', uploadId },
            });
          }

          const supabaseStartedAtMs = storageProvider === 'supabase' ? Date.now() : 0;
          const completedNowIso = new Date(getServerNowMs()).toISOString();
          tellDb.db
            .prepare(
              `UPDATE upload_sessions
               SET status = 'completed', lifecycle_state = 'completed', transfer_verified = 1, duration_seconds = ?, optimized_path = NULL, tus_upload_url = NULL, last_heartbeat_at = ?, updated_at = ?
               WHERE upload_id = ?`,
            )
            .run(optProbe!.durationSeconds, completedNowIso, completedNowIso, uploadId);
          cleanupPartFile();
          syncAndBroadcastUploadQueue();
          const totalFinalizeMs = Date.now() - finalizeStartedAtMs;
          const timings = {
            probeMs,
            hashAndManifestMs,
            supabaseAndConfirmMs: Math.max(0, totalFinalizeMs - probeMs - hashAndManifestMs),
            totalFinalizeMs,
            fileSizeBytes: optProbe!.fileSizeBytes,
            chunkCount: p2pManifestDraft.chunkCount,
            protocol: uploadProtocol,
          };
          void supabaseStartedAtMs;
          console.info(
            JSON.stringify({
              ts: completedNowIso,
              event: 'telltv_upload_finalize_timing',
              traceId: req.uploadTraceId,
              uploadId,
              ...timings,
            }),
          );

          return {
            httpStatus: 200,
            body: {
              ok: true,
              mediaUrl,
              previewUrl,
              storageProvider,
              uploadProtocol,
              supabasePath,
              storagePath: supabasePath,
              fileHash: finalFileHash,
              mimeType: effectiveMime,
              fileSizeBytes: optProbe!.fileSizeBytes,
              originalFileSizeBytes: row.total_bytes,
              wasCompressed,
              wasModified,
              ...(seedSyncId ? { seedSyncId } : {}),
              p2pManifest: p2pManifestDraft,
              compressionStrategy: strategy,
              ffmpegProcessingMs,
              durationSeconds: optProbe!.durationSeconds,
              aspectWidth: optProbe!.width || undefined,
              aspectHeight: optProbe!.height || undefined,
              timings,
            },
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Error finalizando archivo.';
          recordUploadTrace(req, 'authorization_result', 'failed', {
            httpStatus: 500,
            error: msg,
            details: { stage: 'upload_complete_catch', uploadId },
          });
          return {
            httpStatus: 500,
            body: { error: msg },
          };
        }
      };

      const responseStatusFromOutcome = (outcome: { httpStatus: number; body: Record<string, unknown> }) =>
        outcome.httpStatus;

      const startHeartbeatIso = new Date(getServerNowMs()).toISOString();
      tellDb.db
        .prepare("UPDATE upload_sessions SET lifecycle_state = 'processing', last_heartbeat_at = ?, updated_at = ? WHERE upload_id = ?")
        .run(startHeartbeatIso, startHeartbeatIso, uploadId);

      if (row.reservation_id !== 'admin_bank') {
        inFlightFinalizeReservations.set(row.reservation_id, uploadId);
        activeUploadReservationIds.add(row.reservation_id);
      }
      const finalizePromise = runFinalize().finally(() => {
        inFlightFinalizePromises.delete(uploadId);
        if (inFlightFinalizeReservations.get(row.reservation_id) === uploadId) {
          inFlightFinalizeReservations.delete(row.reservation_id);
        }
        activeUploadReservationIds.delete(row.reservation_id);
      });
      inFlightFinalizePromises.set(uploadId, finalizePromise);

      if (asyncMode) {
        void finalizePromise
          .then((outcome) => {
            if (outcome.httpStatus >= 200 && outcome.httpStatus < 300) {
              job.status = 'completed';
              job.compressionPercent = 100;
              job.storagePercent = 100;
              job.compressedBytes = Number(outcome.body.fileSizeBytes || job.compressedBytes || 0) || undefined;
              job.message = 'Video listo para su emisión.';
              job.httpStatus = outcome.httpStatus;
              job.result = outcome.body;
              job.updatedAtMs = Date.now();
            } else {
              job.status = 'failed';
              job.httpStatus = outcome.httpStatus;
              job.error = String(outcome.body.error || 'Error procesando el video.');
              job.code = typeof outcome.body.code === 'string' ? outcome.body.code : undefined;
              job.supabaseError = Boolean(outcome.body.supabaseError);
              job.diagnostics =
                outcome.body.diagnostics && typeof outcome.body.diagnostics === 'object'
                  ? (outcome.body.diagnostics as Record<string, unknown>)
                  : undefined;
              job.message = job.error;
              job.updatedAtMs = Date.now();
            }
          })
          .catch((err) => {
            job.status = 'failed';
            job.httpStatus = 500;
            job.error = err instanceof Error ? err.message : 'Error procesando el video.';
            job.message = job.error;
            job.updatedAtMs = Date.now();
          });

        res.status(202).json({
          ok: true,
          pending: true,
          uploadId,
          status: job.status,
          compressionPercent: job.compressionPercent,
          message: job.message,
        });
        return;
      }

      const outcome = await finalizePromise;
      if (outcome.httpStatus >= 200 && outcome.httpStatus < 300) {
        job.status = 'completed';
        job.compressionPercent = 100;
        job.storagePercent = 100;
        job.result = outcome.body;
      } else {
        job.status = 'failed';
        job.httpStatus = outcome.httpStatus;
        job.error = String(outcome.body.error || 'Error procesando el video.');
        job.diagnostics =
          outcome.body.diagnostics && typeof outcome.body.diagnostics === 'object'
            ? (outcome.body.diagnostics as Record<string, unknown>)
            : undefined;
      }
      job.updatedAtMs = Date.now();
      res.status(responseStatusFromOutcome(outcome)).json(outcome.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({ error: err instanceof Error ? err.message : 'Error finalizando subida.' });
      }
    }
  });

  app.get('/api/media/upload/seed-sync/:seedSyncId', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const seedSyncId = String(req.params.seedSyncId || '').replace(/[^a-zA-Z0-9_-]/g, '');
    const entry = seedSyncFiles.get(seedSyncId);
    if (!entry || entry.uid !== authUser.uid || entry.expiresAtMs <= Date.now()) {
      res.status(404).json({ error: 'Copia temporal no encontrada o expirada.' });
      return;
    }
    if (!fs.existsSync(entry.path)) {
      seedSyncFiles.delete(seedSyncId);
      res.status(404).json({ error: 'Archivo temporal ya eliminado.' });
      return;
    }
    const buf = fs.readFileSync(entry.path);
    seedSyncFiles.delete(seedSyncId);
    try {
      fs.unlinkSync(entry.path);
    } catch {
      // Ignore cleanup error
    }
    res.status(200);
    res.setHeader('Content-Type', 'video/mp4');
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buf);
  });

  // Owner/admin-only P2P seed bootstrap recovery: never usable by viewers for playback.
  app.get('/api/media/upload/seed-sync-video/:videoId', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const videoId = String(req.params.videoId || '').trim();
    const video = tellDb.getVideoById(videoId);
    if (!video) {
      res.status(404).json({ error: 'Video no encontrado.' });
      return;
    }
    if (video.ownerId !== authUser.uid && !isUserAdmin(authUser)) {
      res.status(403).json({
        error: 'No tienes permiso para acceder a este video.',
        code: 'SEED_SYNC_OWNER_REQUIRED',
      });
      return;
    }
    const localPath = resolveLocalMediaPath(uploadsDir, video.mediaUrl);
    if (localPath && fs.existsSync(localPath)) {
      res.status(200);
      res.setHeader('Content-Type', video.mimeType || 'video/mp4');
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.sendFile(localPath);
      return;
    }
    const sbTarget = resolveVideoSupabaseTarget(video);
    if (sbTarget && supabaseAdapter) {
      try {
        const sbResp = await supabaseAdapter.fetchObjectStream(sbTarget);
        if (!sbResp.ok) {
          try {
            await sbResp.body?.cancel();
          } catch {
            // Ignore cancel failure
          }
          res.status(404).json({ error: 'El video todavía no está disponible.' });
          return;
        }
        const ab = await sbResp.arrayBuffer();
        res.status(200);
        res.setHeader('Content-Type', video.mimeType || 'video/mp4');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(Buffer.from(ab));
        return;
      } catch {
        res.status(502).json({ error: 'No se pudo preparar el video. Inténtalo nuevamente.' });
        return;
      }
    }
    res.status(404).json({ error: 'El video todavía no está disponible.' });
  });

  // Single-request upload endpoint (kept for images & fallback compatibility)
  app.post(
    '/api/media/upload',
    requireAuth,
    uploadMiddleware.single('file'),
    async (req: AuthenticatedRequest, res) => {
      const authUser = req.authUser!;
      const isAdmin = isUserAdmin(authUser);
      const file = req.file;
      if (!file) {
        res.status(400).json({ error: 'No se recibió ningún archivo.' });
        return;
      }

      if (!checkRateLimit(`upload_single:${authUser.uid}`, 20, 10 * 60_000)) {
        if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
        res.status(429).json({ error: 'Demasiadas subidas en poco tiempo. Espera unos minutos.' });
        return;
      }

      const kind = String(req.body.kind || 'video');
      const cycleId = String(req.body.cycleId || '');
      const reservationId = String(req.body.reservationId || '').trim();
      const isAdminLibrary = req.body.isAdminLibrary === 'true' || req.body.isAdminLibrary === true;

      if (kind === 'video') {
        const adminLibMode = isAdminLibrary || reservationId === 'admin_bank';
        if (adminLibMode) {
          if (!isAdmin) {
            if (fs.existsSync(file.path)) {
              try {
                fs.unlinkSync(file.path);
              } catch {
                // Ignore temp cleanup
              }
            }
            res.status(403).json({ error: 'Solo la cuenta administradora puede subir a la biblioteca privada.' });
            return;
          }
        } else if (!reservationId) {
          if (fs.existsSync(file.path)) {
            try {
              fs.unlinkSync(file.path);
            } catch {
              // Ignore temp cleanup
            }
          }
          res.status(400).json({
            code: 'RESERVATION_ID_REQUIRED',
            error: 'Se requiere reservationId válido para subir videos de turno.',
          });
          return;
        } else {
          try {
            assertReservationUploadAuthorized(authUser, reservationId);
          } catch (authErr) {
            if (fs.existsSync(file.path)) {
              try {
                fs.unlinkSync(file.path);
              } catch {
                // Ignore temp cleanup
              }
            }
            const e = authErr as Error & {
              httpStatus?: number;
              code?: string;
              queuePosition?: number;
              windowStart?: number;
              windowEnd?: number;
              lastCompletedTurn?: number;
            };
            res.status(e.httpStatus || 423).json({
              code: e.code,
              queuePosition: e.queuePosition,
              windowStart: e.windowStart,
              windowEnd: e.windowEnd,
              lastCompletedTurn: e.lastCompletedTurn,
              error: e.message,
            });
            return;
          }
        }
      }

      try {
        if (!isAdmin) {
          const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
          const uploaded24h = tellDb.sumUploadedBytesSince(authUser.uid, since24h);
          if (uploaded24h + file.size > MAX_DAILY_UPLOAD_BYTES) {
            fs.unlinkSync(file.path);
            res.status(429).json({
              code: 'DAILY_UPLOAD_QUOTA_EXCEEDED',
              error: 'Alcanzaste el límite diario de transferencia (750 MB / 24h).',
            });
            return;
          }
        }

        let fileHash = kind === 'video' ? '' : await computeFileSha256(file.path);
        let singleP2pManifest: P2pChunkManifest | undefined;

        let effectiveMime = file.mimetype || 'video/mp4';
        let finalFilePath = file.path;
        let finalFileName = file.filename;
        let finalFileSize = file.size;
        let originalFileSize = file.size;
        let wasCompressed = false;
        let wasModified = false;
        let cleanupOptPaths: string[] = [];
        let probedDuration: number | undefined;
        let probedWidth: number | undefined;
        let probedHeight: number | undefined;
        let mediaUrl = `/api/media/${encodeURIComponent(finalFileName)}`;
        let previewUrl = `${mediaUrl}?pt=${signPlaybackToken(finalFileName, 7200)}`;
        let storageProvider: 'supabase' | 'local' = 'local';
        let supabasePath: string | undefined;

        if (kind === 'video') {
          const detectedExt = detectMediaMagicExtension(file.path);
          const hasKnownExt = ALLOWED_VIDEO_EXTENSIONS.has(path.extname(file.originalname || '').toLowerCase());
          const hasVideoMime = String(file.mimetype || '').toLowerCase().startsWith('video/');
          if (!hasKnownExt && !hasVideoMime && (!detectedExt || !ALLOWED_VIDEO_EXTENSIONS.has(detectedExt))) {
            fs.unlinkSync(file.path);
            res.status(400).json({
              error: 'El archivo seleccionado no es un contenedor de video compatible (MP4, MOV, WebM, 3GP, MKV, AVI).',
            });
            return;
          }

          if (file.size <= 0) {
            fs.unlinkSync(file.path);
            res.status(400).json({ error: 'El archivo de video está vacío.' });
            return;
          }
          if (file.size > MAX_CLIENT_OPTIMIZED_VIDEO_BYTES) {
            fs.unlinkSync(file.path);
            res.status(413).json({
              code: 'VIDEO_EXCEEDS_40MB_LIMIT',
              maxBytes: MAX_CLIENT_OPTIMIZED_VIDEO_BYTES,
              error: 'Por ahora, solo puedes subir videos de hasta 40 MB.',
            });
            return;
          }

          let probe: VideoProbeResult;
          try {
            probe = await probeVideoFile(file.path);
          } catch {
            fs.unlinkSync(file.path);
            res.status(400).json({
              error: 'El archivo de video está dañado o no se puede reproducir.',
            });
            return;
          }

          if (!probe.hasVideoStream || probe.durationSeconds <= 0) {
            fs.unlinkSync(file.path);
            res.status(400).json({
              error: 'El archivo no contiene una pista de video válida.',
            });
            return;
          }

          const maxDuration = FREE_SEGMENT_DURATION_SECONDS;
          if (probe.durationSeconds > maxDuration + 1.5) {
            fs.unlinkSync(file.path);
            res.status(400).json({
              error: `El video dura ${probe.durationSeconds.toFixed(1)}s y supera el máximo permitido de 1 minuto (60s).`,
            });
            return;
          }

          effectiveMime =
            String(file.mimetype || '').toLowerCase().startsWith('video/')
              ? file.mimetype
              : 'video/mp4';
          probedDuration = probe.durationSeconds;
          probedWidth = probe.width || undefined;
          probedHeight = probe.height || undefined;

          // SINGLE-PASS READ for video uploads: computes full SHA-256 + 128 KiB P2P manifest together
          singleP2pManifest = await computeP2pChunkHashesFromFile(
            file.path,
            effectiveMime,
            probe.durationSeconds,
            undefined,
            'draft',
          );
          fileHash = singleP2pManifest.fileHash;

          if (!isAdmin && cycleId && tellDb.hasDuplicateVideoHash(authUser.uid, cycleId, fileHash)) {
            fs.unlinkSync(file.path);
            res.status(409).json({
              error: 'Este video ya fue subido en la programación actual.',
            });
            return;
          }

          cleanupOptPaths = [];
          finalFilePath = file.path;
          finalFileSize = file.size;
          wasCompressed = false;
          wasModified = false;
        } else if (kind === 'avatar') {
          const avatarTraceId = req.uploadTraceId || `av_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
          const rawIdemKey = String(req.header('x-idempotency-key') || req.body?.idempotencyKey || '').trim().slice(0, 120);
          const idemCacheKey = rawIdemKey ? `${authUser.uid}:${rawIdemKey}` : '';
          if (idemCacheKey) {
            const cachedResp = avatarUploadIdempotencyCache.get(idemCacheKey);
            if (cachedResp && cachedResp.expiresAtMs > Date.now()) {
              if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
              res.json(cachedResp.payload);
              return;
            }
          }

          if (activeAvatarUploadsByUid.has(authUser.uid)) {
            if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
            res.status(409).json({
              code: 'AVATAR_UPLOAD_IN_PROGRESS',
              error: 'Ya hay una actualización de fotografía de perfil en curso. Espera un momento.',
            });
            return;
          }

          if (file.size > MAX_AVATAR_RAW_BYTES) {
            fs.unlinkSync(file.path);
            res.status(400).json({
              error: 'La fotografía de perfil supera el máximo permitido (10 MB).',
            });
            return;
          }
          const detectedExt = detectMediaMagicExtension(file.path);
          if (detectedExt !== '.jpg' && detectedExt !== '.png' && detectedExt !== '.webp') {
            fs.unlinkSync(file.path);
            recordAvatarTrace({
              traceId: avatarTraceId,
              event: 'avatar_upload_failed',
              uid: authUser.uid,
              error: 'Imagen inválida o dañada (magic bytes no coinciden con JPG, PNG o WebP).',
            });
            res.status(400).json({
              error: 'Imagen inválida o dañada. Solo se permiten fotografías reales JPG, PNG o WebP.',
            });
            return;
          }

          activeAvatarUploadsByUid.add(authUser.uid);
          try {
            let optAvatar: Awaited<ReturnType<typeof optimizeProfileAvatarImage>>;
            try {
              optAvatar = await optimizeProfileAvatarImage(file.path, partialsDir, detectedExt);
            } catch (optErr) {
              if (fs.existsSync(file.path)) fs.unlinkSync(file.path);
              const optMsg =
                optErr instanceof Error ? optErr.message : 'La fotografía no pudo ser validada u optimizada.';
              recordAvatarTrace({
                traceId: avatarTraceId,
                event: 'avatar_upload_failed',
                uid: authUser.uid,
                error: optMsg,
              });
              res.status(optErr instanceof VideoOptimizationError ? optErr.httpStatus : 400).json({
                code: optErr instanceof VideoOptimizationError ? optErr.code : 'AVATAR_INVALID',
                error: optMsg,
              });
              return;
            }

            if (optAvatar.outputPath !== file.path && fs.existsSync(file.path)) {
              try {
                fs.unlinkSync(file.path);
              } catch {
                // Ignore temp cleanup failure
              }
            }
            cleanupOptPaths = optAvatar.cleanupPaths;
            finalFilePath = optAvatar.outputPath;
            effectiveMime = optAvatar.mimeType;
            finalFileSize = optAvatar.sizeBytes;
            wasCompressed = optAvatar.wasCompressed;
            probedWidth = optAvatar.width;
            probedHeight = optAvatar.height;
            fileHash = await computeFileSha256(finalFilePath);

            const baseFileName = `${path.basename(file.filename, path.extname(file.filename))}${optAvatar.ext}`;
            finalFileName = baseFileName;
            mediaUrl = `/api/media/${encodeURIComponent(finalFileName)}`;
            previewUrl = `${mediaUrl}?pt=${signPlaybackToken(finalFileName, 7200)}`;

            const { adapter: avatarAdapter, inspection: bucketInspection } = await resolveAvatarBucketAdapter();
            if (!avatarAdapter && !allowLocalAvatarFallback) {
              for (const p of cleanupOptPaths) {
                if (fs.existsSync(p)) fs.unlinkSync(p);
              }
              if (fs.existsSync(finalFilePath)) {
                try {
                  fs.unlinkSync(finalFilePath);
                } catch {
                  // Ignore cleanup
                }
              }
              const bucketErrMsg =
                bucketInspection.error ||
                `El bucket de perfiles "${bucketInspection.configuredName}" no existe en Supabase Storage (${DEFAULT_SUPABASE_AVATAR_BUCKET}). Solicita autorización para crearlo antes de subir nuevas fotografías de perfil.`;
              recordAvatarTrace({
                traceId: avatarTraceId,
                event: 'avatar_upload_failed',
                uid: authUser.uid,
                bucket: bucketInspection.configuredName,
                error: bucketErrMsg,
                details: { availableBuckets: bucketInspection.availableBuckets },
              });
              res.status(424).json({
                code: 'AVATAR_BUCKET_NOT_FOUND',
                bucket: bucketInspection.configuredName,
                availableBuckets: bucketInspection.availableBuckets,
                error: bucketErrMsg,
              });
              return;
            }

            const avatarBytes = fs.readFileSync(finalFilePath);
            let avatarStoragePath: string | undefined;
            let confirmedInSupabase = false;
            let resolvedAvatarBucketName: string | undefined;

            if (avatarAdapter) {
              if (supabaseAdapter && avatarAdapter.bucketName.toLowerCase() === supabaseAdapter.bucketName.toLowerCase()) {
                throw new Error(
                  `Aislamiento violado: el bucket de perfiles no puede coincidir con ${supabaseAdapter.bucketName}.`,
                );
              }
              resolvedAvatarBucketName = avatarAdapter.bucketName;
              const safeUid = sanitizeStoragePathSegment(authUser.uid, 'user');
              const existingHashMatch = tellDb.getAvatarBlobByUidAndHash(authUser.uid, fileHash);
              let reusedExisting = false;
              if (
                existingHashMatch?.storagePath &&
                existingHashMatch.storagePath.startsWith('avatars/') &&
                existingHashMatch.bucketName === avatarAdapter.bucketName
              ) {
                try {
                  const stillInSupabase = await avatarAdapter.objectExists(existingHashMatch.storagePath);
                  if (stillInSupabase) {
                    avatarStoragePath = existingHashMatch.storagePath;
                    finalFileName = existingHashMatch.fileName;
                    mediaUrl = `/api/media/${encodeURIComponent(finalFileName)}`;
                    previewUrl = `${mediaUrl}?pt=${signPlaybackToken(finalFileName, 7200)}`;
                    storageProvider = 'supabase';
                    supabasePath = avatarStoragePath;
                    confirmedInSupabase = true;
                    reusedExisting = true;
                  }
                } catch {
                  reusedExisting = false;
                }
              }

              if (!reusedExisting) {
                const targetAvatarPath = `avatars/${safeUid}/${finalFileName}`;
                try {
                  const uploadedAvatar = await avatarAdapter.uploadBuffer(
                    avatarBytes,
                    targetAvatarPath,
                    effectiveMime,
                  );
                  const confirmed = await avatarAdapter.objectExists(uploadedAvatar.path);
                  if (!confirmed) {
                    throw new Error(
                      `Supabase Storage no confirmó la existencia del objeto tras subir ${uploadedAvatar.path} en "${avatarAdapter.bucketName}".`,
                    );
                  }
                  avatarStoragePath = uploadedAvatar.path;
                  storageProvider = 'supabase';
                  supabasePath = uploadedAvatar.path;
                  confirmedInSupabase = true;
                  avatarExistenceCache.set(`${avatarAdapter.bucketName}:${uploadedAvatar.path}`, {
                    exists: true,
                    expiresAtMs: Date.now() + 30_000,
                  });
                } catch (sbAvatarErr) {
                  cachedAvatarResolution = null;
                  for (const p of cleanupOptPaths) {
                    if (fs.existsSync(p)) fs.unlinkSync(p);
                  }
                  if (fs.existsSync(finalFilePath)) {
                    try {
                      fs.unlinkSync(finalFilePath);
                    } catch {
                      // Ignore cleanup
                    }
                  }
                  const errMsg =
                    sbAvatarErr instanceof Error
                      ? sbAvatarErr.message
                      : 'Error subiendo fotografía al bucket de perfiles en Supabase Storage.';
                  recordAvatarTrace({
                    traceId: avatarTraceId,
                    event: 'avatar_upload_failed',
                    uid: authUser.uid,
                    bucket: avatarAdapter.bucketName,
                    objectPath: targetAvatarPath,
                    storageProvider: 'supabase',
                    confirmed: false,
                    error: errMsg,
                  });
                  res.status(424).json({
                    code: 'SUPABASE_AVATAR_UPLOAD_FAILED',
                    bucket: avatarAdapter.bucketName,
                    error: errMsg,
                    traceId: avatarTraceId,
                  });
                  return;
                }
              }
            }

            // Persist local cache file with final extension and SQLite backup blob
            const finalLocalCachePath = path.resolve(uploadsDir, finalFileName);
            if (finalFilePath !== finalLocalCachePath) {
              atomicWriteBufferSync(finalLocalCachePath, avatarBytes);
              if (fs.existsSync(finalFilePath)) {
                try {
                  fs.unlinkSync(finalFilePath);
                } catch {
                  // Ignore temp removal
                }
              }
            }

            tellDb.upsertAvatarBlob({
              fileName: finalFileName,
              uid: authUser.uid,
              mimeType: effectiveMime,
              data: avatarBytes,
              storagePath: avatarStoragePath,
              bucketName: resolvedAvatarBucketName,
              fileHash,
            });

            const applyToProfile = req.body?.applyToProfile === 'true' || req.body?.applyToProfile === true;
            if (applyToProfile) {
              const prevEntry = tellDb.getAuthByUid(authUser.uid);
              if (prevEntry) {
                const prevUrl = prevEntry.photoUrl;
                const prevPath = prevEntry.photoStoragePath;
                tellDb.transaction(() => {
                  tellDb.updateUserPhoto(authUser.uid, {
                    photoUrl: mediaUrl,
                    photoStoragePath: avatarStoragePath || null,
                    photoBucket: resolvedAvatarBucketName || null,
                  });
                  tellDb.db
                    .prepare('UPDATE reservations SET photo_url = ? WHERE owner_id = ?')
                    .run(mediaUrl, authUser.uid);
                  tellDb.db
                    .prepare('UPDATE videos SET photo_url = ? WHERE owner_id = ?')
                    .run(mediaUrl, authUser.uid);
                  tellDb.db
                    .prepare('UPDATE comments SET author_photo_url = ? WHERE author_id = ?')
                    .run(mediaUrl, authUser.uid);
                });
                if (identityAdapter.syncFirestoreUserPhoto) {
                  await identityAdapter.syncFirestoreUserPhoto(authUser.uid, mediaUrl).catch((fsErr) => {
                    recordAvatarTrace({
                      traceId: avatarTraceId,
                      event: 'avatar_sync_error',
                      uid: authUser.uid,
                      bucket: resolvedAvatarBucketName,
                      objectPath: avatarStoragePath,
                      error: fsErr instanceof Error ? fsErr.message : 'Firestore sync error',
                    });
                  });
                }
                if (prevUrl && prevUrl !== mediaUrl && prevUrl.startsWith('/api/media/')) {
                  const refCount = (
                    tellDb.db
                      .prepare("SELECT COUNT(*) AS cnt FROM auth_index WHERE photo_url = ? AND uid != ? AND status != 'deleted'")
                      .get(prevUrl, authUser.uid) as { cnt: number }
                  ).cnt;
                  if (refCount === 0) {
                    const prevTargetAdapter =
                      prevPath && prevPath.startsWith('avatars/')
                        ? avatarAdapter || storageAdapter
                        : storageAdapter;
                    await enqueueAndProcessDeletion(tellDb, prevTargetAdapter, uploadsDir, bucketName, {
                      videoId: `avatar_prev_${authUser.uid}_${Date.now()}`,
                      ownerId: authUser.uid,
                      mediaUrl: prevUrl,
                      storagePath: prevPath,
                      reason: 'orphan_detected',
                    }).catch(() => {});
                  }
                }
              }
            }

            recordAvatarTrace({
              traceId: avatarTraceId,
              event: 'avatar_upload_ok',
              uid: authUser.uid,
              bucket: resolvedAvatarBucketName || 'local',
              objectPath: avatarStoragePath || finalFileName,
              storageProvider,
              confirmed: confirmedInSupabase || storageProvider === 'local',
              details: {
                sizeBytes: finalFileSize,
                wasCompressed,
                mimeType: effectiveMime,
                appliedToProfile: applyToProfile,
              },
            });

            const successPayload = {
              ok: true,
              mediaUrl,
              previewUrl,
              storageProvider,
              supabasePath,
              storagePath: supabasePath,
              bucket: resolvedAvatarBucketName || null,
              confirmed: confirmedInSupabase || storageProvider === 'local',
              fileHash,
              mimeType: effectiveMime,
              fileSizeBytes: finalFileSize,
              originalFileSizeBytes: originalFileSize,
              wasCompressed,
              durationSeconds: probedDuration,
              aspectWidth: probedWidth,
              aspectHeight: probedHeight,
            };
            if (idemCacheKey) {
              avatarUploadIdempotencyCache.set(idemCacheKey, {
                expiresAtMs: Date.now() + 5 * 60_000,
                payload: successPayload,
              });
            }
            res.json(successPayload);
            return;
          } finally {
            activeAvatarUploadsByUid.delete(authUser.uid);
          }
        }

        let singleSeedSyncId: string | undefined;
        if (kind === 'video' && fs.existsSync(finalFilePath)) {
          if (!singleP2pManifest) {
            singleP2pManifest = await computeP2pChunkHashesFromFile(
              finalFilePath,
              effectiveMime,
              probedDuration || 0,
              undefined,
              'draft',
            );
            fileHash = singleP2pManifest.fileHash;
          }
          if (wasCompressed || wasModified) {
            const syncKey = `ss_${Date.now().toString(36)}_${crypto.randomUUID().slice(0, 8)}`;
            const syncDest = path.resolve(uploadsDir, `.seed_sync_${syncKey}.mp4`);
            try {
              atomicCopyFileSync(finalFilePath, syncDest);
              seedSyncFiles.set(syncKey, {
                path: syncDest,
                uid: authUser.uid,
                expiresAtMs: Date.now() + 600_000,
              });
              singleSeedSyncId = syncKey;
            } catch {
              // Non-fatal seed sync stash failure
            }
          }
        }

        if (kind === 'video' && supabaseAdapter) {
          const singleVideoExt = resolveExtension(file.originalname, effectiveMime);
          const targetSubPath = buildUniqueVideoObjectPath({
            uid: authUser.uid,
            cycleId,
            ext: ALLOWED_VIDEO_EXTENSIONS.has(singleVideoExt) ? singleVideoExt : '.mp4',
            isAdminUpload: isAdminLibrary || isAdmin,
          });
          const sbStartMs = Date.now();
          recordUploadTrace(req, 'supabase_result', 'info', {
            bucket: supabaseAdapter.bucketName,
            objectPath: targetSubPath,
            details: { operation: 'uploadFile_single', fileSizeBytes: finalFileSize, originalFileSize },
          });
          let uploaded: { path: string; sizeBytes: number };
          try {
            uploaded = await supabaseAdapter.uploadFile(finalFilePath, targetSubPath, effectiveMime, {
              ensureAuthorized: () => {
                if (!isAdminLibrary && reservationId !== 'admin_bank') {
                  assertReservationUploadAuthorized(authUser, reservationId);
                }
              },
            });
          } catch (sbErr) {
            for (const p of cleanupOptPaths) {
              if (fs.existsSync(p)) fs.unlinkSync(p);
            }
            const sbDetailed = sbErr instanceof SupabaseStorageUploadError ? sbErr : null;
            const upstreamHttpStatus = sbDetailed?.httpStatus;
            const sbMsg =
              sbErr instanceof Error
                ? sbErr.message
                : 'Error subiendo video a Supabase Storage.';
            const responseHttpStatus =
              upstreamHttpStatus === 400 ||
              upstreamHttpStatus === 413 ||
              upstreamHttpStatus === 416 ||
              upstreamHttpStatus === 422 ||
              upstreamHttpStatus === 429 ||
              upstreamHttpStatus === 500
                ? upstreamHttpStatus
                : 424;
            const diag = {
              traceId: req.uploadTraceId,
              fileSizeBytes: finalFileSize,
              stage: sbDetailed?.stage || 'storage_upload_single',
              httpStatus: upstreamHttpStatus ?? responseHttpStatus,
              supabaseMessage: sbDetailed?.supabaseMessage || sbMsg.slice(0, 280),
              attempts: sbDetailed?.attempts || 1,
              recoveryState: sbDetailed?.recoveryState || 'retryable',
            };
            recordUploadTrace(req, 'supabase_result', 'failed', {
              httpStatus: diag.httpStatus,
              bucket: supabaseAdapter.bucketName,
              objectPath: targetSubPath,
              durationMs: Date.now() - sbStartMs,
              error: sbMsg,
              details: diag,
            });
            res.status(responseHttpStatus).json({
              error: sbMsg,
              code: sbDetailed?.code || 'SUPABASE_STORAGE_FAILED',
              supabaseError: true,
              httpStatus: responseHttpStatus,
              upstreamStatus: upstreamHttpStatus,
              diagnostics: diag,
              traceId: req.uploadTraceId,
            });
            return;
          }
          recordUploadTrace(req, 'supabase_result', 'ok', {
            bucket: supabaseAdapter.bucketName,
            objectPath: uploaded.path,
            durationMs: Date.now() - sbStartMs,
          });
          for (const p of cleanupOptPaths) {
            if (fs.existsSync(p)) fs.unlinkSync(p);
          }
          storageProvider = 'supabase';
          supabasePath = uploaded.path;
          mediaUrl = `/api/media/object?path=${encodeURIComponent(uploaded.path)}`;
          previewUrl = '';
        } else if (kind === 'video') {
          if (isProductionRuntime) {
            for (const p of cleanupOptPaths) {
              if (fs.existsSync(p)) fs.unlinkSync(p);
            }
            if (fs.existsSync(finalFilePath)) {
              try {
                fs.unlinkSync(finalFilePath);
              } catch {
                // Ignore temp cleanup error
              }
            }
            const sbStatus = getSupabaseEnvConfigStatus();
            const isInvalidPublic = sbStatus.secretKeyInvalidPublic;
            const errCode = isInvalidPublic
              ? 'SUPABASE_INVALID_PUBLIC_KEY'
              : 'SUPABASE_STORAGE_REQUIRED_IN_PRODUCTION';
            const errMsg = isInvalidPublic
              ? 'Supabase Storage rechazó la clave configurada: SUPABASE_SECRET_KEY contiene una clave pública/publishable (anon). No se permite almacenamiento local en producción.'
              : `Supabase Storage no está configurado en producción (${sbStatus.missingSecrets.join(', ') || 'SUPABASE_URL / SUPABASE_SECRET_KEY'}). No se permite fallback a almacenamiento local.`;
            recordUploadTrace(req, 'supabase_result', 'failed', {
              httpStatus: 503,
              error: errMsg,
              details: { operation: 'local_fallback_blocked_in_production_single', code: errCode },
            });
            res.status(503).json({
              error: errMsg,
              code: errCode,
              supabaseError: true,
              httpStatus: 503,
              traceId: req.uploadTraceId,
            });
            return;
          }
          finalFileName = `${Date.now()}_${crypto.randomUUID()}.mp4`;
          const finalLocalDest = path.resolve(uploadsDir, finalFileName);
          fs.renameSync(finalFilePath, finalLocalDest);
          for (const p of cleanupOptPaths) {
            if (p !== finalFilePath && fs.existsSync(p)) fs.unlinkSync(p);
          }
          mediaUrl = `/api/media/${encodeURIComponent(finalFileName)}`;
          previewUrl = '';
        }

        res.json({
          ok: true,
          mediaUrl,
          previewUrl,
          storageProvider,
          supabasePath,
          storagePath: supabasePath,
          fileHash,
          mimeType: effectiveMime,
          fileSizeBytes: finalFileSize,
          originalFileSizeBytes: originalFileSize,
          wasCompressed,
          wasModified,
          ...(singleSeedSyncId ? { seedSyncId: singleSeedSyncId } : {}),
          ...(singleP2pManifest ? { p2pManifest: singleP2pManifest } : {}),
          durationSeconds: probedDuration,
          aspectWidth: probedWidth,
          aspectHeight: probedHeight,
        });
      } catch (err) {
        if (fs.existsSync(file.path)) {
          try {
            fs.unlinkSync(file.path);
          } catch {
            // Ignore cleanup failure
          }
        }
        const msg = err instanceof Error ? err.message : 'Error guardando archivo.';
        recordUploadTrace(req, 'authorization_result', 'failed', {
          httpStatus: 500,
          error: msg,
          details: { stage: 'upload_single_catch' },
        });
        res.status(500).json({ error: msg });
      }
    },
  );

  // Viewer HTTP object streaming disabled: Tell TV serves broadcast video strictly via direct P2P WebRTC.
  app.get('/api/media/object', (_req, res) => {
    res.status(410).json({
      error: 'El video no está disponible en este momento.',
      code: 'HTTP_VIEWER_STREAMING_DISABLED',
    });
  });

  const inFlightManifestComputations = new Map<string, Promise<P2pChunkManifest | null>>();

  const resolveVideoSupabaseTarget = (video: ServerVideoRecord): string | undefined => {
    let extractedUrlPath: string | undefined;
    if (video.mediaUrl && video.mediaUrl.startsWith('/api/media/object')) {
      try {
        const parsedUrl = new URL(`http://localhost${video.mediaUrl}`);
        const p = parsedUrl.searchParams.get('path')?.replace(/^\/+/, '');
        extractedUrlPath = resolveCanonicalSupabasePath(p);
      } catch {
        // Ignore URL parse issue
      }
    }
    return (
      resolveCanonicalSupabasePath(video.supabasePath) ||
      resolveCanonicalSupabasePath(video.storagePath) ||
      extractedUrlPath
    );
  };

  const ensureVideoP2pManifest = async (video: ServerVideoRecord): Promise<P2pChunkManifest | null> => {
    const existing = parseStoredManifest(video);
    if (existing) return existing;

    const inflight = inFlightManifestComputations.get(video.videoId);
    if (inflight) return inflight;

    const task = (async (): Promise<P2pChunkManifest | null> => {
      const localPath = resolveLocalMediaPath(uploadsDir, video.mediaUrl);
      if (localPath && fs.existsSync(localPath)) {
        const computed = await computeP2pChunkHashesFromFile(
          localPath,
          video.mimeType || 'video/mp4',
          video.durationSeconds || 0,
          video.fileHash,
          video.videoId,
        );
        tellDb.upsertVideo({
          ...video,
          p2pManifestJson: JSON.stringify(computed),
          updatedAt: new Date().toISOString(),
        });
        return computed;
      }

      const sbTarget = resolveVideoSupabaseTarget(video);
      if (sbTarget && supabaseAdapter) {
        let tempPath: string | null = null;
        try {
          const sbResp = await supabaseAdapter.fetchObjectStream(sbTarget);
          if (!sbResp.ok) {
            try {
              await sbResp.body?.cancel();
            } catch {
              // Ignore cancel failure
            }
            return null;
          }
          const ab = await sbResp.arrayBuffer();
          const buf = Buffer.from(ab);
          if (buf.length <= 0) {
            return null;
          }
          const staging = path.resolve(
            uploadsDir,
            `.manifest_tmp_${video.videoId.replace(/[^a-zA-Z0-9_-]/g, '_')}_${Date.now()}.mp4`,
          );
          atomicWriteBufferSync(staging, buf);
          tempPath = staging;
          const computed = await computeP2pChunkHashesFromFile(
            staging,
            video.mimeType || 'video/mp4',
            video.durationSeconds || 0,
            video.fileHash,
            video.videoId,
          );
          tellDb.upsertVideo({
            ...video,
            p2pManifestJson: JSON.stringify(computed),
            updatedAt: new Date().toISOString(),
          });
          return computed;
        } catch {
          return null;
        } finally {
          if (tempPath && fs.existsSync(tempPath)) {
            try {
              fs.unlinkSync(tempPath);
            } catch {
              // Ignore temp delete failure
            }
          }
        }
      }
      return null;
    })();

    inFlightManifestComputations.set(video.videoId, task);
    try {
      return await task;
    } finally {
      inFlightManifestComputations.delete(video.videoId);
    }
  };

  verifySignalJoinHandler = async ({ videoId, signalToken, requestedRole }) => {
    const video = tellDb.getVideoById(videoId);
    if (!video) {
      return { authorized: false, reason: 'Video no encontrado o expirado.' };
    }
    if (
      video.status === 'cancelled' ||
      video.status === 'rejected' ||
      video.status === 'expired' ||
      video.status === 'broadcasted'
    ) {
      return { authorized: false, reason: 'Esta transmisión ya finalizó o fue cancelada.' };
    }
    const nowMs = Date.now();
    const slot =
      video.cycleId && video.segmentNumber >= 1
        ? buildSlotDefinition(video.cycleId, video.segmentNumber)
        : null;
    const endMs = video.endEpochMs || slot?.endEpochMs || 0;
    if (endMs > 0 && endMs <= nowMs - 10_000) {
      return { authorized: false, reason: 'El turno de este video ya terminó.' };
    }

    const signed = verifyP2pSignalToken(video.videoId, signalToken);
    if (signed.valid && signed.role) {
      if (requestedRole === 'seed' && signed.role !== 'seed') {
        return { authorized: false, reason: 'Token de espectador no puede registrarse como semilla.' };
      }
      return { authorized: true, role: signed.role };
    }

    if (signalToken && signalToken.split('.').length === 3) {
      try {
        const verified = await verifyFirebaseIdToken(signalToken);
        const isAdmin = isUserAdmin(verified);
        const isUploaderSeed = requestedRole === 'seed' && verified.uid === video.ownerId;
        if (isAdmin) {
          return { authorized: true, role: requestedRole };
        }
        if (isUploaderSeed) {
          return { authorized: true, role: 'seed' };
        }
        return {
          authorized: false,
          reason: 'La reproducción privada está reservada exclusivamente al propietario.',
        };
      } catch {
        // Fall through to unauthorized
      }
    }

    return { authorized: false, reason: 'Credencial de señalización P2P inválida o expirada.' };
  };

  const ensureVideoHlsPrepared = async (_videoId: string): Promise<void> => {
    throw new HlsPreparationError(
      'HLS_DISABLED_P2P_ONLY',
      'HLS deshabilitado: Tell TV distribuye video exclusivamente mediante WebRTC P2P directo.',
      410,
    );
  };
  prewarmVideoHlsHook = null;

  // HLS disabled: P2P direct WebRTC chunk distribution only (no HLS manifests or .ts segments).
  const respondHlsDisabled = (_req: Request, res: Response) => {
    res.status(410).json({
      error: 'El video no está disponible en este momento.',
      code: 'HLS_DISABLED_P2P_ONLY',
    });
  };
  app.get('/api/media/hls/:videoId/master.m3u8', respondHlsDisabled);
  app.get('/api/media/hls/:videoId/playlist.m3u8', respondHlsDisabled);
  app.get('/api/media/hls/:videoId/index.m3u8', respondHlsDisabled);
  app.get('/api/media/hls/:videoId/:segmentName', respondHlsDisabled);

  app.get('/api/p2p/config', (_req, res) => {
    const ice = getP2pIceServers();
    res.json({
      ok: true,
      playbackDeliveryMode: activePlaybackMode,
      p2pOnly: isP2pOnlyMode,
      httpFallbackAvailable: !isP2pOnlyMode,
      signalPath: p2pSignaling.signalPath,
      iceServers: ice.iceServers,
      usesPublicBestEffortStun: ice.usesPublicBestEffortStun,
      turnConfigured: false,
      hlsAvailable: false,
    });
  });

  app.get('/api/p2p/seed-sessions', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const isAdmin = isUserAdmin(authUser);
    const nowMs = Date.now();
    const candidates = isAdmin
      ? tellDb.getAllVideos(500)
      : tellDb.getVideosByUid(authUser.uid, 100);

    const active = candidates
      .map((v) => {
        if (v.status !== 'scheduled' && v.status !== 'approved' && v.status !== 'pending_broadcast') {
          return null;
        }
        if (!v.cycleId || v.segmentNumber < 1) return null;
        const slot = buildSlotDefinition(v.cycleId, v.segmentNumber);
        const endMs = v.endEpochMs || slot.endEpochMs;
        if (endMs <= nowMs) return null;
        // Return active or upcoming within the next 60 minutes (prioritizing live/earliest slots first)
        if (slot.startEpochMs > nowMs + 60 * 60 * 1000) return null;
        return { v, slot };
      })
      .filter((item): item is { v: ServerVideoRecord; slot: ReturnType<typeof buildSlotDefinition> } => Boolean(item))
      .sort((a, b) => a.slot.startEpochMs - b.slot.startEpochMs)
      .slice(0, 10)
      .map((item) => item.v);

    const sessions = await Promise.all(
      active.map(async (v) => {
        const slot = buildSlotDefinition(v.cycleId, v.segmentNumber);
        const endEpochMs = v.endEpochMs || slot.endEpochMs;
        const fixedExpSec = Math.ceil(endEpochMs / 1000) + 180;
        const p2pManifest = await ensureVideoP2pManifest(v);
        return {
          videoId: v.videoId,
          cycleId: v.cycleId,
          segmentNumber: v.segmentNumber,
          startEpochMs: slot.startEpochMs,
          endEpochMs,
          p2pManifest: p2pManifest || undefined,
          p2pSignalToken: signP2pSignalToken(v.videoId, 'seed', fixedExpSec),
        };
      }),
    );

    res.json({
      ok: true,
      p2pOnly: true,
      iceServers: getP2pIceServers().iceServers,
      sessions: sessions.filter((s) => Boolean(s.p2pManifest)),
    });
  });

  app.get('/api/p2p/metrics', (_req, res) => {
    res.json({
      ok: true,
      metrics: p2pMetrics.getSnapshot(p2pSignaling.getStats()),
    });
  });

  app.post('/api/p2p/metrics', (req, res) => {
    const ipKey = String(req.ip || 'unknown').slice(0, 64);
    if (!checkRateLimit(`p2p_metrics:${ipKey}`, 120, 60_000)) {
      res.status(429).json({ error: 'Demasiadas solicitudes. Espera un momento.' });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const clampDelta = (raw: unknown, max: number) => {
      const n = Number(raw || 0);
      if (!Number.isFinite(n) || n <= 0) return 0;
      return Math.min(max, Math.floor(n));
    };
    p2pMetrics.recordClientReport({
      originBytesDelta: clampDelta(body.originBytesDelta, 500 * 1024 * 1024),
      p2pBytesReceivedDelta: clampDelta(body.p2pBytesReceivedDelta, 500 * 1024 * 1024),
      p2pBytesUploadedDelta: clampDelta(body.p2pBytesUploadedDelta, 500 * 1024 * 1024),
      segmentsFromOriginDelta: clampDelta(body.segmentsFromOriginDelta, 5000),
      segmentsFromP2pDelta: clampDelta(body.segmentsFromP2pDelta, 5000),
      peerConnectionsOpenedDelta: clampDelta(body.peerConnectionsOpenedDelta, 500),
      peerFailuresDelta: clampDelta(body.peerFailuresDelta, 500),
      reconnectsDelta: clampDelta(body.reconnectsDelta, 500),
      playbackErrorsDelta: clampDelta(body.playbackErrorsDelta, 500),
    });
    res.json({ ok: true });
  });

  // Private structured playback diagnostics (never surfaces secrets or tokens, logs server-side for ops analysis)
  app.post('/api/p2p/diagnostics', (req, res) => {
    const ipKey = String(req.ip || 'unknown').slice(0, 64);
    if (!checkRateLimit(`p2p_diag:${ipKey}`, 60, 60_000)) {
      res.status(429).json({ ok: false });
      return;
    }
    const body = (req.body || {}) as Record<string, unknown>;
    const cleanStr = (v: unknown, max = 120) => String(v || '').replace(/[\r\n\t]+/g, ' ').slice(0, max);
    const cleanNum = (v: unknown) => {
      const n = Number(v);
      return Number.isFinite(n) ? Math.max(0, Math.round(n)) : undefined;
    };
    const cleanStrList = (v: unknown, maxItems = 6, maxLen = 32): string[] | undefined => {
      if (!Array.isArray(v)) return undefined;
      const out = v
        .slice(0, maxItems)
        .map((item) => cleanStr(item, maxLen))
        .filter(Boolean);
      return out.length > 0 ? out : undefined;
    };
    const rawCounts =
      body.iceCandidateCounts && typeof body.iceCandidateCounts === 'object' && !Array.isArray(body.iceCandidateCounts)
        ? (body.iceCandidateCounts as Record<string, unknown>)
        : null;
    const iceCandidateCounts = rawCounts
      ? {
          localHost: cleanNum(rawCounts.localHost) ?? 0,
          localSrflx: cleanNum(rawCounts.localSrflx) ?? 0,
          remoteHost: cleanNum(rawCounts.remoteHost) ?? 0,
          remoteSrflx: cleanNum(rawCounts.remoteSrflx) ?? 0,
        }
      : undefined;
    console.info(
      JSON.stringify({
        ts: new Date().toISOString(),
        event: 'telltv_diag_playback',
        slotId: cleanStr(body.slotId, 64) || undefined,
        videoId: cleanStr(body.videoId, 120) || undefined,
        stage: cleanStr(body.stage, 48) || undefined,
        reason: cleanStr(body.reason, 64) || undefined,
        elapsedMs: cleanNum(body.elapsedMs),
        discoveryMs: cleanNum(body.discoveryMs),
        iceConnectMs: cleanNum(body.iceConnectMs),
        downloadTotalMs: cleanNum(body.downloadTotalMs),
        firstFrameMs: cleanNum(body.firstFrameMs),
        retries: cleanNum(body.retries),
        recoveryResult: cleanStr(body.recoveryResult, 48) || undefined,
        deliverySource: cleanStr(body.deliverySource, 32) || undefined,
        prefetched: Boolean(body.prefetched),
        localSeedUsed: Boolean(body.localSeedUsed),
        roomSize: cleanNum(body.roomSize),
        seedersCount: cleanNum(body.seedersCount),
        chunksVerified: cleanNum(body.chunksVerified),
        chunksTotal: cleanNum(body.chunksTotal),
        hashErrors: cleanNum(body.hashErrors),
        iceStates: cleanStrList(body.iceStates),
        iceGatheringStates: cleanStrList(body.iceGatheringStates),
        signalingStates: cleanStrList(body.signalingStates),
        dcStates: cleanStrList(body.dcStates),
        iceCandidateCounts,
        iceFailedCount: cleanNum(body.iceFailedCount),
        iceCheckingTimeoutCount: cleanNum(body.iceCheckingTimeoutCount),
      }),
    );
    res.json({ ok: true });
  });

  // Admin-only Mux fallback status (never leaks credentials)
  app.get('/api/creator/mux/status', requireAuth, (req: AuthenticatedRequest, res) => {
    if (!isUserAdmin(req.authUser!)) {
      res.status(403).json({ error: 'Acceso restringido.' });
      return;
    }
    const envStatus = getMuxEnvConfigStatus();
    const assets = tellDb.listAllMuxAssets(100);
    res.json({
      ok: true,
      config: envStatus,
      assetsSummary: {
        totalTracked: assets.length,
        ready: assets.filter((a) => a.status === 'ready').length,
        pendingDeletion: assets.filter((a) => !a.confirmedDeleted && a.status !== 'deleted').length,
        deletedConfirmed: assets.filter((a) => a.confirmedDeleted).length,
        deleteFailed: assets.filter((a) => a.status === 'delete_failed' || a.status === 'delete_failed_permanent').length,
      },
      recentAssets: assets.slice(0, 20),
    });
  });

  // Creator-only administrative moderation preview stream (NOT available to broadcast viewers)
  app.get('/api/creator/moderation-media/:videoId', async (req, res) => {
    try {
      const videoId = String(req.params.videoId || '').trim();
      const video = videoId ? tellDb.getVideoById(videoId) : null;
      if (!video) {
        res.status(404).json({ error: 'Video no encontrado.' });
        return;
      }
      const at = String(req.query.at || '');
      let authorizedAdmin = verifyPlaybackToken(`admin_mod:${video.videoId}`, at);
      if (!authorizedAdmin) {
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
          try {
            const verified = await verifyFirebaseIdToken(authHeader.slice(7).trim());
            authorizedAdmin = isUserAdmin(verified);
          } catch {
            authorizedAdmin = false;
          }
        }
      }
      if (!authorizedAdmin) {
        res.status(403).json({ error: 'Solo la administración de Tell TV puede previsualizar medios de moderación.' });
        return;
      }
      const supabaseTarget = resolveVideoSupabaseTarget(video);
      if (supabaseTarget) {
        await streamSupabaseMediaFile(
          req,
          res,
          supabaseTarget,
          video.mimeType || getMimeTypeFromPath(supabaseTarget),
        );
        return;
      }
      const localFilePath = resolveLocalMediaPath(uploadsDir, video.mediaUrl);
      if (!localFilePath || !fs.existsSync(localFilePath)) {
        res.status(404).json({ error: 'Archivo fuente de video no encontrado.' });
        return;
      }
      streamLocalMediaFile(
        req,
        res,
        localFilePath,
        video.mimeType || getMimeTypeFromPath(localFilePath),
      );
    } catch (err) {
      if (!res.headersSent) {
        res.status(424).json({ error: err instanceof Error ? err.message : 'Error cargando vista previa admin.' });
      }
    }
  });

  // Owner-only HTTP/MP4 playback stream (requires verified owner Bearer token OR short-lived owner_video token from /api/schedule/now)
  app.get('/api/media/video/:videoId', async (req, res) => {
    try {
      const videoId = String(req.params.videoId || '').trim();
      const pt = String(req.query.pt || '').trim();
      let authorizedOwner = Boolean(videoId && verifyPlaybackToken(`owner_video:${videoId}`, pt));
      let sawAuthAttempt = Boolean(pt);

      if (!authorizedOwner) {
        const authHeader = req.headers.authorization;
        if (authHeader && authHeader.startsWith('Bearer ')) {
          sawAuthAttempt = true;
          const token = authHeader.slice(7).trim();
          if (token) {
            try {
              const verified = await verifyFirebaseIdToken(token);
              authorizedOwner = isUserAdmin(verified);
            } catch {
              authorizedOwner = false;
            }
          }
        }
      }

      if (!authorizedOwner) {
        res.status(sawAuthAttempt ? 403 : 401).json({
          error: sawAuthAttempt
            ? 'Acceso denegado. La reproducción de videos es exclusiva del propietario autorizado.'
            : 'Autenticación requerida para acceder a la pantalla privada.',
          code: sawAuthAttempt ? 'OWNER_ONLY_PLAYBACK' : 'AUTH_REQUIRED',
        });
        return;
      }
      const video = tellDb.getVideoById(videoId);
      if (!video) {
        res.status(404).json({ error: 'Video no encontrado.' });
        return;
      }
      if (
        video.status !== 'approved' &&
        video.status !== 'scheduled' &&
        video.status !== 'pending_broadcast'
      ) {
        res.status(404).json({ error: 'Video no disponible para emisión.' });
        return;
      }
      const slot = buildSlotDefinition(video.cycleId, video.segmentNumber);
      const nowMs = Date.now();
      const endMs = video.endEpochMs || slot.endEpochMs;
      if (nowMs > endMs + 60_000) {
        res.status(410).json({ error: 'El turno de este video ya finalizó.' });
        return;
      }
      const supabaseTarget = resolveVideoSupabaseTarget(video);
      if (supabaseTarget) {
        await streamSupabaseMediaFile(
          req,
          res,
          supabaseTarget,
          video.mimeType || getMimeTypeFromPath(supabaseTarget),
        );
        return;
      }
      const localFilePath = resolveLocalMediaPath(uploadsDir, video.mediaUrl);
      if (!localFilePath || !fs.existsSync(localFilePath)) {
        res.status(404).json({ error: 'Archivo de video no encontrado.' });
        return;
      }
      const stat = fs.statSync(localFilePath);
      if (stat.size <= 0) {
        res.status(404).json({ error: 'Archivo de video vacío.' });
        return;
      }
      streamLocalMediaFile(
        req,
        res,
        localFilePath,
        video.mimeType || getMimeTypeFromPath(localFilePath),
      );
    } catch (err) {
      if (!res.headersSent) {
        res.status(424).json({
          error: err instanceof Error ? err.message : 'Error transmitiendo video.',
        });
      }
    }
  });

  app.get('/api/media/:filename', async (req, res) => {
    const rawName = String(req.params.filename || '');
    const safeName = path.basename(rawName);
    const resolved = path.resolve(uploadsDir, safeName);
    const ext = path.extname(safeName).toLowerCase();
    const isAvatarImageExt =
      ext === '.jpg' || ext === '.jpeg' || ext === '.png' || ext === '.webp';
    const mediaPathEncoded = `/api/media/${encodeURIComponent(safeName)}`;
    const mediaPathRaw = `/api/media/${safeName}`;
    const forceRemoteRefresh = req.query.refresh === '1';

    if (isAvatarImageExt && resolved.startsWith(uploadsDir + path.sep)) {
      if (!forceRemoteRefresh && fs.existsSync(resolved)) {
        const cachedBytes = fs.readFileSync(resolved);
        const cachedHash = computeBufferSha256(cachedBytes);
        const etag = `W/"av-${cachedBytes.length}-${cachedHash.slice(0, 16)}"`;
        if (req.headers['if-none-match'] === etag) {
          res.status(304).end();
          return;
        }
        res.status(200);
        res.setHeader('Content-Type', getMimeTypeFromPath(safeName));
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('ETag', etag);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.send(cachedBytes);
        return;
      }

      if (!forceRemoteRefresh) {
        const avatarBlob = tellDb.getAvatarBlob(safeName);
        if (avatarBlob && avatarBlob.data.length > 0) {
          const blobHash = computeBufferSha256(avatarBlob.data);
          const etag = `W/"av-${avatarBlob.data.length}-${blobHash.slice(0, 16)}"`;
          if (req.headers['if-none-match'] === etag) {
            res.status(304).end();
            return;
          }
          try {
            fs.mkdirSync(uploadsDir, { recursive: true });
            atomicWriteBufferSync(resolved, avatarBlob.data);
          } catch {
            // Serve directly from memory buffer if local restore fails
          }
          res.status(200);
          res.setHeader('Content-Type', avatarBlob.mimeType || getMimeTypeFromPath(safeName));
          res.setHeader('Cache-Control', 'public, max-age=300');
          res.setHeader('ETag', etag);
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
          res.send(avatarBlob.data);
          return;
        }
      }

      // Recover across devices/restarts from dedicated Supabase profile bucket (tell-tv-profiles)
      const authAvatarRow = tellDb.db
        .prepare(
          "SELECT uid, photo_storage_path, photo_bucket FROM auth_index WHERE photo_url IN (?, ?) AND photo_storage_path IS NOT NULL AND status != 'deleted' LIMIT 1",
        )
        .get(mediaPathEncoded, mediaPathRaw) as
        | { uid: string; photo_storage_path?: string; photo_bucket?: string }
        | undefined;
      const fallbackBlobMeta = !authAvatarRow?.photo_storage_path ? tellDb.getAvatarBlob(safeName) : null;
      const supabaseAvatarPath =
        authAvatarRow?.photo_storage_path ||
        (fallbackBlobMeta?.storagePath?.startsWith('avatars/') ? fallbackBlobMeta.storagePath : undefined);

      if (supabaseAvatarPath && supabaseAvatarPath.startsWith('avatars/')) {
        const { adapter: avatarAdapter } = await resolveAvatarBucketAdapter();
        if (avatarAdapter) {
          try {
            const sbResp = await avatarAdapter.fetchObjectStream(supabaseAvatarPath);
            if (sbResp.ok) {
              const recoveredBytes = Buffer.from(await sbResp.arrayBuffer());
              if (recoveredBytes.length <= 0) {
                throw new Error('Upstream returned empty avatar response (0 bytes).');
              }
              const resolvedMime =
                sbResp.headers.get('content-type')?.split(';')[0].trim() ||
                getMimeTypeFromPath(safeName);
              const recoveredHash = computeBufferSha256(recoveredBytes);
              const etag = `W/"av-${recoveredBytes.length}-${recoveredHash.slice(0, 16)}"`;
              if (authAvatarRow?.uid) {
                tellDb.upsertAvatarBlob({
                  fileName: safeName,
                  uid: authAvatarRow.uid,
                  mimeType: resolvedMime,
                  data: recoveredBytes,
                  storagePath: supabaseAvatarPath,
                  bucketName: avatarAdapter.bucketName,
                  fileHash: recoveredHash,
                });
              }
              try {
                atomicWriteBufferSync(resolved, recoveredBytes);
              } catch {
                // Non-fatal cache restore failure
              }
              recordAvatarTrace({
                traceId: `av_get_${Date.now().toString(36)}`,
                event: 'avatar_fetch_ok',
                uid: authAvatarRow?.uid,
                bucket: avatarAdapter.bucketName,
                objectPath: supabaseAvatarPath,
                storageProvider: 'supabase',
                confirmed: true,
                details: { sizeBytes: recoveredBytes.length, recoveredFromSupabase: true },
              });
              res.status(200);
              res.setHeader('Content-Type', resolvedMime);
              res.setHeader('Cache-Control', 'public, max-age=300');
              res.setHeader('ETag', etag);
              res.setHeader('X-Content-Type-Options', 'nosniff');
              res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
              res.send(recoveredBytes);
              return;
            }
            recordAvatarTrace({
              traceId: `av_miss_${Date.now().toString(36)}`,
              event: 'avatar_missing',
              uid: authAvatarRow?.uid,
              bucket: avatarAdapter.bucketName,
              objectPath: supabaseAvatarPath,
              storageProvider: 'supabase',
              error: `Supabase returned HTTP ${sbResp.status}`,
            });
          } catch (err) {
            recordAvatarTrace({
              traceId: `av_miss_${Date.now().toString(36)}`,
              event: 'avatar_missing',
              uid: authAvatarRow?.uid,
              bucket: avatarAdapter.bucketName,
              objectPath: supabaseAvatarPath,
              storageProvider: 'supabase',
              error: err instanceof Error ? err.message : 'Error recuperando avatar desde Supabase',
            });
          }
        }
        res.status(404).json({ error: 'Fotografía de perfil no encontrada.' });
        return;
      }

      const videoRef = tellDb.db
        .prepare('SELECT 1 FROM videos WHERE media_url IN (?, ?) LIMIT 1')
        .get(mediaPathEncoded, mediaPathRaw);
      if (!videoRef) {
        const fallbackAvatarSvg =
          '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" fill="none">' +
          '<rect width="96" height="96" rx="48" fill="#27272A"/>' +
          '<circle cx="48" cy="37" r="16" fill="#71717A"/>' +
          '<path d="M20 82c3-16 14-24 28-24s25 8 28 24" fill="#71717A"/>' +
          '</svg>';
        res.status(200);
        res.setHeader('Content-Type', 'image/svg+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.send(fallbackAvatarSvg);
        return;
      }
      res.status(404).json({ error: 'Archivo multimedia no encontrado.' });
      return;
    }

    // Direct HTTP streaming of video/non-avatar files is strictly prohibited in P2P-only mode.
    res.status(410).json({
      error: 'El video no está disponible en este momento.',
      code: 'HTTP_VIEWER_STREAMING_DISABLED',
    });
  });

  const buildUserUploadQueueSnapshot = (authUser: VerifiedFirebaseUser, lang: 'en' | 'es' = 'en') => {
    const nowMs = getServerNowMs();
    const queueState = syncAndBroadcastUploadQueue(nowMs);
    const isExempt = isUploadQueueExemptUser(authUser);
    const activeGrants = queueState.activeGrants;

    const waitingQueue = tellDb.getWaitingQueueForPendingUploads({
      nowMs,
      windowSize: MAX_CONCURRENT_UPLOAD_SLOTS,
      isExemptUid: isUploadQueueExemptUid,
      isSlotStillValid: (c, s) => isSlotStillValidForQueue(c, s, nowMs),
    });

    const activeInFlightReservationIds = new Set<string>();
    for (const j of uploadCompressionJobs.values()) {
      if (j.status === 'compressing' || j.status === 'uploading_storage') {
        activeInFlightReservationIds.add(j.reservationId);
      }
    }
    const dbInFlight = tellDb.db
      .prepare(
        `SELECT DISTINCT reservation_id FROM upload_sessions
         WHERE uid = ? AND status = 'in_progress' AND received_bytes > 0`,
      )
      .all(authUser.uid) as Array<{ reservation_id: string }>;
    for (const r of dbInFlight) {
      if (r.reservation_id) activeInFlightReservationIds.add(r.reservation_id);
    }

    const grantByResvId = new Map(activeGrants.map((g) => [g.reservationId, g]));
    const waitingByResvId = new Map(waitingQueue.map((w) => [w.reservationId, w]));
    const myReservations = tellDb.getReservationsByUid(authUser.uid, 50);

    const statusLabelFor = (
      status: 'AVAILABLE' | 'WAITING' | 'UPLOADING' | 'UPLOADED',
    ): string => {
      if (lang === 'es') {
        if (status === 'AVAILABLE') return 'TU SUBIDA ESTÁ DISPONIBLE';
        if (status === 'WAITING') return 'EN ESPERA';
        if (status === 'UPLOADING') return 'SUBIDA EN PROCESO';
        return 'VIDEO SUBIDO';
      }
      if (status === 'AVAILABLE') return 'YOUR UPLOAD IS AVAILABLE';
      if (status === 'WAITING') return 'WAITING';
      if (status === 'UPLOADING') return 'UPLOAD IN PROGRESS';
      return 'VIDEO UPLOADED';
    };

    const items = myReservations
      .filter((r) => r.status !== 'cancelled' && r.status !== 'rejected' && r.status !== 'expired')
      .map((r) => {
        if (
          r.status === 'scheduled' ||
          r.status === 'pending_review' ||
          r.status === 'approved' ||
          r.status === 'broadcasted'
        ) {
          return {
            reservationId: r.reservationId,
            cycleId: r.cycleId,
            segmentNumber: r.segmentNumber,
            status: 'UPLOADED' as const,
            label: statusLabelFor('UPLOADED'),
            queuePosition: null,
            aheadCount: 0,
            isExempt,
          };
        }

        const grant = grantByResvId.get(r.reservationId);
        const waitInfo = waitingByResvId.get(r.reservationId);
        const inWindow =
          queueState.windowStart <= queueState.windowEnd &&
          r.cycleId === queueState.activeCycleId &&
          r.segmentNumber >= queueState.windowStart &&
          r.segmentNumber <= queueState.windowEnd;
        const canUpload = isExempt || (inWindow && Boolean(grant));

        if (canUpload && activeInFlightReservationIds.has(r.reservationId)) {
          return {
            reservationId: r.reservationId,
            cycleId: r.cycleId,
            segmentNumber: r.segmentNumber,
            status: 'UPLOADING' as const,
            label: statusLabelFor('UPLOADING'),
            queuePosition: null,
            aheadCount: 0,
            isExempt,
            grantedAt: grant?.grantedAt,
          };
        }

        if (canUpload) {
          return {
            reservationId: r.reservationId,
            cycleId: r.cycleId,
            segmentNumber: r.segmentNumber,
            status: 'AVAILABLE' as const,
            label: statusLabelFor('AVAILABLE'),
            queuePosition: null,
            aheadCount: 0,
            isExempt,
            grantedAt: grant?.grantedAt,
          };
        }

        const pos = waitInfo?.queuePosition ?? waitingQueue.length + 1;
        return {
          reservationId: r.reservationId,
          cycleId: r.cycleId,
          segmentNumber: r.segmentNumber,
          status: 'WAITING' as const,
          label: statusLabelFor('WAITING'),
          queuePosition: pos,
          aheadCount: Math.max(0, pos - 1),
          isExempt: false,
        };
      });

    const unreadNotifications = activeGrants
      .filter((g) => g.uid === authUser.uid && !g.notificationReadAt)
      .map((g) => ({
        id: `qnotif_${g.reservationId}`,
        reservationId: g.reservationId,
        segmentNumber: g.segmentNumber,
        cycleId: g.cycleId,
        title:
          lang === 'es'
            ? '¡Ya puedes subir tu video! Tu turno está habilitado.'
            : 'You can now upload your video! Your turn is enabled.',
        body:
          lang === 'es'
            ? '¡Ya puedes subir tu video! Tu turno está habilitado.'
            : 'You can now upload your video! Your turn is enabled.',
        grantedAt: g.grantedAt,
        read: false,
      }));

    return {
      ok: true,
      isExempt,
      activeCycleId: queueState.activeCycleId,
      lastCompletedTurn: queueState.lastCompletedTurn,
      windowStart: queueState.windowStart,
      windowEnd: queueState.windowEnd,
      maxConcurrentUploads: MAX_CONCURRENT_UPLOAD_SLOTS,
      activeSlotsUsed: activeGrants.length,
      totalWaitingCount: waitingQueue.length,
      notificationsEnabled: tellDb.getUploadNotificationsEnabled(authUser.uid),
      unreadNotificationsCount: unreadNotifications.length,
      unreadNotifications,
      reservations: items,
    };
  };

  app.get('/api/upload-queue/status', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    const rawLang = String(req.headers['x-telltv-lang'] || req.query.lang || 'en').toLowerCase();
    const lang: 'en' | 'es' = rawLang === 'es' ? 'es' : 'en';
    res.json(buildUserUploadQueueSnapshot(authUser, lang));
  });

  app.get('/api/upload-queue/stream', async (req, res) => {
    const authHeader = req.headers.authorization;
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    const token =
      authHeader && authHeader.startsWith('Bearer ')
        ? authHeader.slice(7).trim()
        : queryToken;
    if (!token) {
      res.status(401).json({ error: 'Token requerido para suscripción de cola.' });
      return;
    }
    let authUser: VerifiedFirebaseUser;
    try {
      authUser = await verifyFirebaseIdToken(token);
    } catch {
      res.status(401).json({ error: 'Token inválido o expirado.' });
      return;
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const snap = buildUserUploadQueueSnapshot(
      authUser,
      String(req.query.lang || 'en').toLowerCase() === 'es' ? 'es' : 'en',
    );
    const client = { res, uid: authUser.uid };
    uploadQueueSseClients.add(client);
    res.write(`data: ${JSON.stringify({ type: 'snapshot', ...snap })}\n\n`);

    const keepAlive = setInterval(() => {
      try {
        if (!res.writableEnded && !res.destroyed) {
          res.write(`: keepalive ${Date.now()}\n\n`);
        }
      } catch {
        // Ignore write error
      }
    }, 25_000);
    keepAlive.unref?.();

    req.on('close', () => {
      clearInterval(keepAlive);
      uploadQueueSseClients.delete(client);
    });
  });

  app.post('/api/upload-queue/notifications/preference', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const enabled = Boolean((req.body as { enabled?: unknown } | undefined)?.enabled);
    const saved = tellDb.setUploadNotificationsEnabled(authUser.uid, enabled);
    res.json({ ok: true, notificationsEnabled: saved });
  });

  app.post('/api/upload-queue/notifications/ack', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const reservationId =
      typeof (req.body as { reservationId?: unknown } | undefined)?.reservationId === 'string'
        ? String((req.body as { reservationId?: string }).reservationId).trim()
        : undefined;
    const acknowledged = tellDb.acknowledgeUploadQueueNotifications(authUser.uid, reservationId);
    res.json({ ok: true, acknowledged });
  });

  // --- Firebase Cloud Messaging (FCM) Device Token Registry ---
  const isValidFcmToken = (value: unknown): value is string => {
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return trimmed.length >= 20 && trimmed.length <= 4096 && !/\s/.test(trimmed);
  };

  app.get('/api/push/fcm-status', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    const devices = tellDb.getFcmDeviceTokensByUid(authUser.uid);
    const platforms = Array.from(new Set(devices.map((d) => d.platform)));
    res.json({
      ok: true,
      notificationsEnabled: tellDb.getUploadNotificationsEnabled(authUser.uid),
      registeredDevicesCount: devices.length,
      platforms,
      serverConfigured: isFcmServerCredentialsConfigured(),
      adminInitialized: firebaseAdminState.initialized,
      adminCredentialMode: firebaseAdminState.mode,
      adminProjectIdMatches: firebaseAdminState.projectIdMatches,
      fcmReadiness: getFcmReadinessState(),
      fcmOperationalVerified: fcmLastRealSendVerified,
    });
  });

  app.post('/api/push/fcm-token', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!checkRateLimit(`fcm_reg:${authUser.uid}`, 40, 10 * 60_000)) {
      res.status(429).json({ error: 'Demasiadas solicitudes. Intenta nuevamente en unos minutos.' });
      return;
    }
    const body = (req.body || {}) as { token?: unknown; platform?: unknown };
    if (!isValidFcmToken(body.token)) {
      res.status(400).json({ error: 'Token FCM inválido.' });
      return;
    }
    const rawPlatform = typeof body.platform === 'string' ? body.platform.trim().toLowerCase() : 'web';
    const platform: 'web' | 'android' | 'ios' =
      rawPlatform === 'android' || rawPlatform === 'ios' ? rawPlatform : 'web';
    tellDb.upsertFcmDeviceToken({
      uid: authUser.uid,
      token: body.token.trim(),
      platform,
      userAgent: typeof req.headers['user-agent'] === 'string' ? req.headers['user-agent'] : null,
    });
    res.json({
      ok: true,
      registeredDevicesCount: tellDb.countFcmDeviceTokensByUid(authUser.uid),
      serverConfigured: isFcmServerCredentialsConfigured(),
    });
  });

  app.delete('/api/push/fcm-token', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!checkRateLimit(`fcm_del:${authUser.uid}`, 40, 10 * 60_000)) {
      res.status(429).json({ error: 'Demasiadas solicitudes. Intenta nuevamente en unos minutos.' });
      return;
    }
    const body = (req.body || {}) as { token?: unknown; all?: unknown };
    const queryToken = typeof req.query.token === 'string' ? req.query.token.trim() : '';
    if (body.all === true) {
      const removed = tellDb.purgeFcmTokensForUser(authUser.uid);
      res.json({
        ok: true,
        removed,
        registeredDevicesCount: tellDb.countFcmDeviceTokensByUid(authUser.uid),
      });
      return;
    }
    const candidate = typeof body.token === 'string' ? body.token.trim() : queryToken;
    if (!isValidFcmToken(candidate)) {
      res.status(400).json({ error: 'Token FCM inválido.' });
      return;
    }
    const removed = tellDb.deleteFcmDeviceToken(authUser.uid, candidate);
    res.json({
      ok: true,
      removed,
      registeredDevicesCount: tellDb.countFcmDeviceTokensByUid(authUser.uid),
    });
  });

  // --- Reservations & Private User Data (Tokens Disabled Temporarily) ---
  app.get('/api/reservations/my', requireAuth, (req: AuthenticatedRequest, res) => {
    const uid = req.authUser!.uid;
    if (tellDb.isAccountDeleted(uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    const rawLang = String(req.headers['x-telltv-lang'] || req.query.lang || 'en').toLowerCase();
    const lang: 'en' | 'es' = rawLang === 'es' ? 'es' : 'en';
    const queueSnapshot = buildUserUploadQueueSnapshot(req.authUser!, lang);
    const reservations = tellDb.getReservationsByUid(uid, 100);
    const videos = tellDb.getVideosByUid(uid, 100).map((v) => enrichVideoPlayback(v));
    res.json({
      ok: true,
      tokensSystemEnabled: TOKENS_SYSTEM_ENABLED,
      videoModerationEnabled: VIDEO_MODERATION_ENABLED,
      reservations,
      videos,
      uploadQueue: queueSnapshot,
    });
  });

  app.get('/api/wallet/me', requireAuth, (req: AuthenticatedRequest, res) => {
    const uid = req.authUser!.uid;
    if (tellDb.isAccountDeleted(uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    const wallet = tellDb.getOrCreateWallet(uid, activeEnv);
    const ledger = tellDb.getLedgerByUid(uid, 100);
    const reservations = tellDb.getReservationsByUid(uid, 100);
    const paymentIntents = tellDb.getPaymentsByUid(uid, 50);
    const videos = tellDb.getVideosByUid(uid, 100).map((v) => enrichVideoPlayback(v));
    res.json({
      tokensSystemEnabled: TOKENS_SYSTEM_ENABLED,
      videoModerationEnabled: VIDEO_MODERATION_ENABLED,
      wallet,
      env: activeEnv,
      tokenPriceUsd: TOKEN_PRICE_USD,
      ledger,
      reservations,
      paymentIntents,
      videos,
    });
  });

  interface LotteryCandidate {
    uid: string;
    email: string;
    isAdmin: boolean;
    username: string;
    channelName: string;
    photoUrl?: string;
    primaryIdempotencyKey: string;
  }

  type LotteryWaiterOutcome =
    | {
        ok: true;
        reservation: ReservationRecord;
        idempotent: boolean;
        lottery?: {
          lotteryId: string;
          won: true;
          competitorsCount: number;
          totalRequests: number;
          windowMs: number;
        };
      }
    | {
        ok: false;
        httpStatus: number;
        code: string;
        error: string;
        lottery?: {
          lotteryId: string;
          won: false;
          competitorsCount: number;
          totalRequests: number;
          windowMs: number;
        };
      };

  interface LotteryWaiter {
    uid: string;
    idempotencyKey: string;
    connected: boolean;
    resolve: (outcome: LotteryWaiterOutcome) => void;
  }

  interface SlotLotteryBatch {
    slotKey: string;
    cycleId: string;
    segmentNumber: number;
    slot: ReturnType<typeof buildSlotDefinition>;
    candidatesByUid: Map<string, LotteryCandidate>;
    waiters: LotteryWaiter[];
    timer: ReturnType<typeof setTimeout>;
    closed: boolean;
  }

  const activeSlotLotteryBatches = new Map<string, SlotLotteryBatch>();

  const finalizeSlotLotteryBatch = async (batch: SlotLotteryBatch): Promise<void> => {
    batch.closed = true;
    if (activeSlotLotteryBatches.get(batch.slotKey) === batch) {
      activeSlotLotteryBatches.delete(batch.slotKey);
    }

    const totalRequests = batch.waiters.length;
    const connectedUids = new Set(batch.waiters.filter((w) => w.connected).map((w) => w.uid));
    const uniqueCandidates = Array.from(batch.candidatesByUid.values()).filter((c) => connectedUids.has(c.uid));

    if (uniqueCandidates.length === 0) {
      for (const w of batch.waiters) {
        w.resolve({
          ok: false,
          httpStatus: 409,
          code: 'LOTTERY_NO_CANDIDATES',
          error: 'La solicitud se canceló antes de completar el sorteo del turno.',
        });
      }
      return;
    }

    const lotteryId = `lot_${crypto.randomUUID()}`;
    const nowIso = new Date().toISOString();

    let txResult: {
      status: 'awarded' | 'slot_taken' | 'empty';
      winnerUid?: string;
      reservation?: ReservationRecord;
      eligibleCount: number;
      ineligibleUids: Map<string, { code: string; message: string }>;
    };

    try {
      txResult = tellDb.transaction(() => {
        const ineligibleUids = new Map<string, { code: string; message: string }>();

        const slotTaken = tellDb.db
          .prepare(
            "SELECT 1 FROM reservations WHERE cycle_id = ? AND segment_number = ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
          )
          .get(batch.cycleId, batch.segmentNumber);

        if (slotTaken) {
          tellDb.insertLotteryLog({
            lotteryId,
            cycleId: batch.cycleId,
            segmentNumber: batch.segmentNumber,
            windowMs: reservationWindowMs,
            totalRequests,
            uniqueCandidates: uniqueCandidates.length,
            status: 'slot_taken',
            detailsJson: JSON.stringify({ reason: 'slot_already_occupied' }),
            createdAt: nowIso,
          });
          return {
            status: 'slot_taken',
            eligibleCount: 0,
            ineligibleUids,
          };
        }

        const eligible: LotteryCandidate[] = [];
        for (const candidate of uniqueCandidates) {
          const freshUser = tellDb.getAuthByUid(candidate.uid);
          if (!freshUser || freshUser.status !== 'active') {
            ineligibleUids.set(candidate.uid, {
              code: 'PROFILE_INACTIVE',
              message: 'Completa tu perfil antes de reservar turnos.',
            });
            continue;
          }
          if (!candidate.isAdmin) {
            const cycleCnt = tellDb.db
              .prepare(
                "SELECT COUNT(*) AS cnt FROM reservations WHERE owner_id = ? AND cycle_id = ? AND is_admin_reservation = 0 AND status NOT IN ('cancelled', 'rejected', 'expired')",
              )
              .get(candidate.uid, batch.cycleId) as { cnt: number };
            if (cycleCnt.cnt >= 1) {
              ineligibleUids.set(candidate.uid, {
                code: 'DAILY_LIMIT_REACHED',
                message: 'Ya tienes una reserva activa de 1 minuto en el ciclo de hoy.',
              });
              continue;
            }
          }
          eligible.push({
            ...candidate,
            username: freshUser.username,
            channelName: freshUser.channelName,
            photoUrl: freshUser.photoUrl,
          });
        }

        if (eligible.length === 0) {
          tellDb.insertLotteryLog({
            lotteryId,
            cycleId: batch.cycleId,
            segmentNumber: batch.segmentNumber,
            windowMs: reservationWindowMs,
            totalRequests,
            uniqueCandidates: 0,
            status: 'empty',
            detailsJson: JSON.stringify({ reason: 'no_eligible_candidates' }),
            createdAt: nowIso,
          });
          return {
            status: 'empty',
            eligibleCount: 0,
            ineligibleUids,
          };
        }

        const winnerIndex = crypto.randomInt(eligible.length);
        const winner = eligible[winnerIndex];
        const reservationId = `${batch.cycleId}_seg_${batch.segmentNumber}_${crypto.randomUUID().slice(0, 8)}`;

        const reservation: ReservationRecord = {
          reservationId,
          cycleId: batch.cycleId,
          blockNumber: batch.slot.blockNumber,
          segmentNumber: batch.segmentNumber,
          slotInBlock: batch.slot.slotInBlock,
          segmentType: 'free',
          ownerId: winner.uid,
          username: winner.username,
          channelName: winner.channelName,
          photoUrl: winner.photoUrl,
          status: 'reserved_pending_video',
          idempotencyKey: winner.primaryIdempotencyKey,
          isAdminReservation: winner.isAdmin,
          env: activeEnv,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        tellDb.insertReservation(reservation);

        tellDb.appendActivityLog(
          winner.uid,
          winner.email,
          'reservation_created',
          'reservation',
          reservation.reservationId,
          `Reserva ${winner.isAdmin ? '(Admin) ' : ''}(1 min) asignada${eligible.length > 1 ? ` por selección aleatoria (${eligible.length} competidores)` : ''} para Turno #${batch.segmentNumber} (${batch.cycleId})`,
        );

        tellDb.insertLotteryLog({
          lotteryId,
          cycleId: batch.cycleId,
          segmentNumber: batch.segmentNumber,
          windowMs: reservationWindowMs,
          totalRequests,
          uniqueCandidates: eligible.length,
          winnerUid: winner.uid,
          reservationId: reservation.reservationId,
          status: 'awarded',
          detailsJson: JSON.stringify({
            winnerIndex,
            competitorsCount: eligible.length,
            totalRequests,
          }),
          createdAt: nowIso,
        });

        const seenAttempts = new Set<string>();
        for (const w of batch.waiters) {
          if (!w.connected) continue;
          const attemptKey = `${w.uid}:${w.idempotencyKey}`;
          if (seenAttempts.has(attemptKey)) continue;
          seenAttempts.add(attemptKey);

          const inelig = ineligibleUids.get(w.uid);
          if (w.uid === winner.uid) {
            tellDb.insertLotteryAttempt({
              ownerId: w.uid,
              idempotencyKey: w.idempotencyKey,
              lotteryId,
              cycleId: batch.cycleId,
              segmentNumber: batch.segmentNumber,
              outcome: 'won',
              reservationId: reservation.reservationId,
              createdAt: nowIso,
            });
          } else {
            tellDb.insertLotteryAttempt({
              ownerId: w.uid,
              idempotencyKey: w.idempotencyKey,
              lotteryId,
              cycleId: batch.cycleId,
              segmentNumber: batch.segmentNumber,
              outcome: 'lost',
              errorCode: inelig?.code || 'LOTTERY_NOT_SELECTED',
              errorMessage:
                inelig?.message ||
                'No fuiste seleccionado en este turno porque otro usuario ganó la asignación aleatoria. Intenta con otro turno disponible.',
              createdAt: nowIso,
            });
          }
        }

        return {
          status: 'awarded',
          winnerUid: winner.uid,
          reservation,
          eligibleCount: eligible.length,
          ineligibleUids,
        };
      });
    } catch (err) {
      const msg =
        err instanceof Error && err.message.includes('UNIQUE constraint failed')
          ? 'Conflicto concurrente detectado: el turno ya fue ocupado o ya cuentas con una reserva activa hoy.'
          : err instanceof Error
          ? err.message
          : 'No se pudo completar la reserva.';
      for (const w of batch.waiters) {
        w.resolve({
          ok: false,
          httpStatus: 409,
          code: 'RESERVATION_CONFLICT',
          error: msg,
        });
      }
      return;
    }

    if (txResult.status === 'awarded' && txResult.reservation) {
      if (identityAdapter.syncFirestoreReservation) {
        await identityAdapter.syncFirestoreReservation(txResult.reservation).catch(() => {});
      }
      const winnerCountByUid = new Map<string, number>();
      for (const w of batch.waiters) {
        if (!w.connected) continue;
        if (w.uid === txResult.winnerUid) {
          const seen = winnerCountByUid.get(w.uid) || 0;
          winnerCountByUid.set(w.uid, seen + 1);
          w.resolve({
            ok: true,
            reservation: txResult.reservation,
            idempotent: seen > 0,
            lottery: {
              lotteryId,
              won: true,
              competitorsCount: txResult.eligibleCount,
              totalRequests,
              windowMs: reservationWindowMs,
            },
          });
        } else {
          const inelig = txResult.ineligibleUids.get(w.uid);
          w.resolve({
            ok: false,
            httpStatus: 409,
            code: inelig?.code || 'LOTTERY_NOT_SELECTED',
            error:
              inelig?.message ||
              'No fuiste seleccionado en este turno porque otro usuario ganó la asignación aleatoria. Intenta con otro turno disponible.',
            lottery: {
              lotteryId,
              won: false,
              competitorsCount: txResult.eligibleCount,
              totalRequests,
              windowMs: reservationWindowMs,
            },
          });
        }
      }
      return;
    }

    if (txResult.status === 'slot_taken') {
      for (const w of batch.waiters) {
        w.resolve({
          ok: false,
          httpStatus: 409,
          code: 'SLOT_TAKEN',
          error: 'Este turno ya fue reservado.',
        });
      }
      return;
    }

    for (const w of batch.waiters) {
      const inelig = txResult.ineligibleUids.get(w.uid);
      w.resolve({
        ok: false,
        httpStatus: 409,
        code: inelig?.code || 'LOTTERY_NOT_SELECTED',
        error: inelig?.message || 'No se pudo completar la reserva en este turno.',
      });
    }
  };

  const enqueueSlotLotteryRequest = (
    req: Request,
    res: Response,
    params: {
      cycleId: string;
      segmentNumber: number;
      slot: ReturnType<typeof buildSlotDefinition>;
      candidate: LotteryCandidate;
      idempotencyKey: string;
    },
  ): Promise<LotteryWaiterOutcome> => {
    const slotKey = `${params.cycleId}:${params.segmentNumber}`;
    let batch = activeSlotLotteryBatches.get(slotKey);
    if (!batch || batch.closed) {
      const newBatch: SlotLotteryBatch = {
        slotKey,
        cycleId: params.cycleId,
        segmentNumber: params.segmentNumber,
        slot: params.slot,
        candidatesByUid: new Map(),
        waiters: [],
        closed: false,
        timer: setTimeout(() => {
          void finalizeSlotLotteryBatch(newBatch);
        }, reservationWindowMs),
      };
      newBatch.timer.unref?.();
      activeSlotLotteryBatches.set(slotKey, newBatch);
      batch = newBatch;
    }

    if (!batch.candidatesByUid.has(params.candidate.uid)) {
      batch.candidatesByUid.set(params.candidate.uid, params.candidate);
    }

    return new Promise<LotteryWaiterOutcome>((resolve) => {
      const waiter: LotteryWaiter = {
        uid: params.candidate.uid,
        idempotencyKey: params.idempotencyKey,
        connected: true,
        resolve,
      };
      batch!.waiters.push(waiter);
      res.on('close', () => {
        if (!res.writableFinished) {
          waiter.connected = false;
        }
      });
    });
  };

  app.post('/api/reservations/create', requireAuth, verifyAppCheckIfConfigured, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!isVerifiedIdentity(authUser)) {
      res.status(403).json({
        error: 'Verifica tu correo electrónico o número telefónico antes de reservar un turno.',
      });
      return;
    }

    const isAdmin = isUserAdmin(authUser);
    const clientIp = req.ip || 'unknown';
    if (
      !isAdmin &&
      (!checkRateLimit(`resv_create_uid:${authUser.uid}`, 15, 60_000) ||
        !checkRateLimit(`resv_create_ip:${clientIp}`, 2500, 60_000))
    ) {
      res.status(429).json({ error: 'Demasiadas solicitudes de reserva. Espera un minuto.' });
      return;
    }

    const { cycleId, segmentNumber, idempotencyKey } = req.body as {
      cycleId?: string;
      segmentNumber?: number;
      idempotencyKey?: string;
    };

    const segNum = Number(segmentNumber);
    if (
      !cycleId ||
      !isValidCycleId(cycleId) ||
      !Number.isInteger(segNum) ||
      segNum < 1 ||
      segNum > TOTAL_DAILY_SEGMENTS
    ) {
      res.status(400).json({ error: 'Ciclo o número de turno inválido (1-1437).' });
      return;
    }
    const cleanIdem = String(idempotencyKey || crypto.randomUUID()).slice(0, 128);

    const clock = computeBroadcastClock(Date.now());
    if (!isAdmin) {
      if (clock.phase === 'transition') {
        res.status(409).json({
          error:
            'El ciclo diario cerró a las 12:00 p. m. Las reservas del nuevo ciclo abren a las 12:03 p. m.',
        });
        return;
      }
      if (cycleId !== clock.cycleId) {
        res.status(403).json({
          error: `Solo puedes reservar turnos disponibles dentro del ciclo actual de hoy (${clock.cycleId}).`,
        });
        return;
      }
    } else if (compareCycleIds(cycleId, clock.cycleId) < 0) {
      res.status(409).json({ error: 'No se pueden reservar fechas anteriores al ciclo vigente.' });
      return;
    }

    const slot = buildSlotDefinition(cycleId, segNum);
    if (slot.endEpochMs <= Date.now()) {
      res.status(409).json({ error: 'Este turno ya finalizó según la hora oficial del canal.' });
      return;
    }

    // 1. Idempotency fast-path (both active reservation & completed lottery attempt)
    const existingByIdem = tellDb.db
      .prepare(
        "SELECT reservation_id FROM reservations WHERE owner_id = ? AND idempotency_key = ? AND status NOT IN ('cancelled', 'expired')",
      )
      .get(authUser.uid, cleanIdem) as { reservation_id: string } | undefined;
    if (existingByIdem) {
      const existingResv = tellDb.getReservationById(existingByIdem.reservation_id);
      if (existingResv) {
        res.json({ ok: true, reservation: existingResv, idempotent: true });
        return;
      }
    }

    const priorAttempt = tellDb.getLotteryAttempt(authUser.uid, cleanIdem);
    if (priorAttempt) {
      if (priorAttempt.outcome === 'won' && priorAttempt.reservationId) {
        const wonResv = tellDb.getReservationById(priorAttempt.reservationId);
        if (wonResv && wonResv.status !== 'cancelled' && wonResv.status !== 'expired') {
          res.json({
            ok: true,
            reservation: wonResv,
            idempotent: true,
            lottery: { lotteryId: priorAttempt.lotteryId, won: true },
          });
          return;
        }
      } else if (priorAttempt.outcome === 'lost') {
        res.status(409).json({
          code: priorAttempt.errorCode || 'LOTTERY_NOT_SELECTED',
          error:
            priorAttempt.errorMessage ||
            'No fuiste seleccionado en este turno porque otro usuario ganó la asignación aleatoria. Intenta con otro turno disponible.',
          idempotent: true,
          lottery: { lotteryId: priorAttempt.lotteryId, won: false },
        });
        return;
      }
    }

    // 2. Fast eligibility check before joining the concurrency window
    const userEntry = tellDb.getAuthByUid(authUser.uid);
    if (!userEntry || userEntry.status !== 'active') {
      res.status(409).json({ code: 'PROFILE_INACTIVE', error: 'Completa tu perfil antes de reservar turnos.' });
      return;
    }

    const slotTaken = tellDb.db
      .prepare(
        "SELECT 1 FROM reservations WHERE cycle_id = ? AND segment_number = ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
      )
      .get(cycleId, segNum);
    if (slotTaken) {
      res.status(409).json({ code: 'SLOT_TAKEN', error: 'Este turno ya fue reservado.' });
      return;
    }

    if (!isAdmin) {
      const userCycleCount = tellDb.db
        .prepare(
          "SELECT COUNT(*) AS cnt FROM reservations WHERE owner_id = ? AND cycle_id = ? AND is_admin_reservation = 0 AND status NOT IN ('cancelled', 'rejected', 'expired')",
        )
        .get(authUser.uid, cycleId) as { cnt: number };
      if (userCycleCount.cnt >= 1) {
        res.status(409).json({
          code: 'DAILY_LIMIT_REACHED',
          error: 'Ya tienes una reserva activa de 1 minuto en el ciclo de hoy.',
        });
        return;
      }
    }

    // 3. Join brief concurrency window for this slot -> single random winner selected on server
    const outcome = await enqueueSlotLotteryRequest(req, res, {
      cycleId,
      segmentNumber: segNum,
      slot,
      idempotencyKey: cleanIdem,
      candidate: {
        uid: authUser.uid,
        email: authUser.email,
        isAdmin,
        username: userEntry.username,
        channelName: userEntry.channelName,
        photoUrl: userEntry.photoUrl,
        primaryIdempotencyKey: cleanIdem,
      },
    });

    if (res.writableEnded) return;
    if (outcome.ok) {
      syncAndBroadcastUploadQueue();
      const rawLang = String(req.headers['x-telltv-lang'] || 'en').toLowerCase();
      const lang: 'en' | 'es' = rawLang === 'es' ? 'es' : 'en';
      const uploadQueue = buildUserUploadQueueSnapshot(authUser, lang);
      res.json({
        ok: true,
        reservation: outcome.reservation,
        idempotent: outcome.idempotent,
        uploadQueue,
        ...(outcome.lottery ? { lottery: outcome.lottery } : {}),
      });
    } else {
      res.status(outcome.httpStatus || 409).json({
        code: outcome.code,
        error: outcome.error,
        ...(outcome.lottery ? { lottery: outcome.lottery } : {}),
      });
    }
  });

  app.post('/api/reservations/cancel', requireAuth, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (!checkRateLimit(`resv_cancel:${authUser.uid}`, 10, 60_000)) {
      res.status(429).json({ error: 'Demasiadas cancelaciones en poco tiempo. Espera un minuto.' });
      return;
    }

    const { reservationId } = req.body as { reservationId?: string };
    if (!reservationId) {
      res.status(400).json({ error: 'Falta reservationId.' });
      return;
    }

    try {
      const result = tellDb.transaction(() => {
        const resv = tellDb.getReservationById(reservationId);
        if (!resv) throw new Error('Reserva no encontrada.');
        if (resv.ownerId !== authUser.uid && !isUserAdmin(authUser)) {
          throw new Error('No autorizado para cancelar esta reserva.');
        }
        if (resv.status === 'cancelled' || resv.status === 'broadcasted' || resv.status === 'expired') {
          throw new Error('La reserva ya no puede cancelarse.');
        }

        const linkedVideos = tellDb.getVideosByReservationId(resv.reservationId);
        const deletionTargets: Array<{
          videoId: string;
          mediaUrl: string;
          storagePath?: string;
        }> = [];
        for (const v of linkedVideos) {
          const objPathFromUrl =
            v.mediaUrl.startsWith('/api/media/object')
              ? new URL(`http://localhost${v.mediaUrl}`).searchParams.get('path')?.replace(/^\/+/, '')
              : undefined;
          deletionTargets.push({
            videoId: v.videoId,
            mediaUrl: v.mediaUrl,
            storagePath:
              v.supabasePath ||
              v.storagePath ||
              objPathFromUrl ||
              extractStoragePathFromUrl(v.mediaUrl, bucketName),
          });
          tellDb.upsertVideo({ ...v, status: 'cancelled', updatedAt: new Date().toISOString() });
        }
        if (
          resv.mediaUrl &&
          !deletionTargets.some((t) => t.mediaUrl === resv.mediaUrl)
        ) {
          const resvObjPath =
            resv.mediaUrl.startsWith('/api/media/object')
              ? new URL(`http://localhost${resv.mediaUrl}`).searchParams.get('path')?.replace(/^\/+/, '')
              : undefined;
          deletionTargets.push({
            videoId: resv.videoId || `resv_${resv.reservationId}`,
            mediaUrl: resv.mediaUrl,
            storagePath: resvObjPath || extractStoragePathFromUrl(resv.mediaUrl, bucketName),
          });
        }

        const slot = buildSlotDefinition(resv.cycleId, resv.segmentNumber);
        const nowIso = new Date().toISOString();
        resv.status = 'cancelled';
        resv.videoId = undefined;
        resv.mediaUrl = undefined;
        resv.updatedAt = nowIso;
        tellDb.updateReservation(resv);

        const walletEnv = resv.env || activeEnv;
        const wallet = tellDb.getOrCreateWallet(resv.ownerId, walletEnv);
        if (
          slot.startEpochMs > Date.now() &&
          tellDb.hasLedgerReference(resv.reservationId, 'reservation_debit') &&
          !tellDb.hasLedgerReference(resv.reservationId, 'reservation_refund')
        ) {
          wallet.balance += 1;
          if (walletEnv === 'live') wallet.liveBalance = wallet.balance;
          else wallet.sandboxBalance = wallet.balance;
          wallet.totalRefunded += 1;
          wallet.updatedAt = nowIso;
          tellDb.saveWallet(wallet, walletEnv);

          tellDb.insertLedger({
            id: `led_refund_${resv.reservationId}`,
            uid: resv.ownerId,
            type: 'reservation_refund',
            delta: 1,
            balanceAfter: wallet.balance,
            referenceId: resv.reservationId,
            reason: `Devolución automática por cancelación previa a emisión (${resv.reservationId})`,
            actorUid: authUser.uid,
            env: walletEnv,
            createdAt: nowIso,
          });
        }

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'reservation_cancelled',
          'reservation',
          resv.reservationId,
          `Reserva cancelada (${resv.segmentType})`,
        );

        return { reservation: resv, wallet, deletionTargets };
      });

      const deletionResults = [];
      for (const target of result.deletionTargets) {
        const outcome = await enqueueAndProcessDeletion(
          tellDb,
          storageAdapter,
          uploadsDir,
          bucketName,
          {
            videoId: target.videoId,
            reservationId: result.reservation.reservationId,
            ownerId: result.reservation.ownerId,
            mediaUrl: target.mediaUrl,
            storagePath: target.storagePath,
            reason: 'reservation_cancelled',
          },
        );
        if (outcome.verifiedDeleted && identityAdapter.markFirestoreVideoBroadcastedOrDeleted) {
          await identityAdapter
            .markFirestoreVideoBroadcastedOrDeleted({
              videoId: target.videoId,
              reservationId: result.reservation.reservationId,
              cycleId: result.reservation.cycleId,
              segmentNumber: result.reservation.segmentNumber,
              mode: 'delete',
            })
            .catch(() => {});
        }
        deletionResults.push({
          videoId: target.videoId,
          verifiedDeleted: outcome.verifiedDeleted,
          retrying: outcome.retrying,
          error: outcome.error,
        });
      }

      if (identityAdapter.syncFirestoreReservation) {
        await identityAdapter.syncFirestoreReservation(result.reservation).catch(() => {});
      }

      syncAndBroadcastUploadQueue();

      res.json({
        ok: true,
        reservation: result.reservation,
        wallet: result.wallet,
        deletionResults,
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error cancelando reserva.' });
    }
  });

  app.get('/api/videos/check-duplicate', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const cycleId = String(req.query.cycleId || '').trim();
    const fileHash = String(req.query.fileHash || '').trim();
    if (!cycleId || !fileHash) {
      res.json({ duplicate: false });
      return;
    }
    const duplicate = tellDb.hasDuplicateVideoHash(authUser.uid, cycleId, fileHash);
    res.json({ duplicate });
  });

  // --- Video Registration with Pre-Moderation, Auto-Scheduling & Storage Cleanup ---
  app.post('/api/videos/submit', requireAuth, verifyAppCheckIfConfigured, async (req: AuthenticatedRequest, res) => {
    try {
      const authUser = req.authUser!;
      if (tellDb.isAccountDeleted(authUser.uid)) {
        res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
        return;
      }
      if (!isVerifiedIdentity(authUser)) {
        res.status(403).json({
          error: 'Verifica tu correo electrónico o número telefónico antes de publicar videos.',
        });
        return;
      }

      if (!checkRateLimit(`video_submit:${authUser.uid}`, 8, 10 * 60_000)) {
        res.status(429).json({ error: 'Demasiados envíos de video seguidos. Espera unos minutos.' });
        return;
      }

      const {
        videoId,
        reservationId,
        title,
        mediaUrl,
        storagePath,
        storageProvider,
        supabasePath,
        mimeType,
        fileSizeBytes,
        durationSeconds,
        aspectWidth,
        aspectHeight,
        orientation,
        fileHash,
        p2pManifest,
        framesBase64,
      } = req.body as {
        videoId?: string;
        reservationId?: string;
        title?: string;
        mediaUrl?: string;
        storagePath?: string;
        storageProvider?: 'supabase' | 'local';
        supabasePath?: string;
        mimeType?: string;
        fileSizeBytes?: number;
        durationSeconds?: number;
        aspectWidth?: number;
        aspectHeight?: number;
        orientation?: 'vertical' | 'horizontal' | 'square';
        fileHash?: string;
        p2pManifest?: unknown;
        framesBase64?: string[];
      };

      const cleanVideoId = String(videoId || '').trim();
      if (!/^[a-zA-Z0-9_-]{4,120}$/.test(cleanVideoId) || !reservationId || !title || !mediaUrl || !fileHash) {
        res.status(400).json({ error: 'Faltan datos obligatorios o el identificador del video es inválido.' });
        return;
      }

      const existingVideoConflict = tellDb.getVideoById(cleanVideoId);
      if (
        existingVideoConflict &&
        (existingVideoConflict.ownerId !== authUser.uid ||
          existingVideoConflict.reservationId !== reservationId)
      ) {
        res.status(409).json({ error: 'El identificador de video ya está asignado a otra operación.' });
        return;
      }

      const isAdmin = isUserAdmin(authUser);
      const resv = tellDb.getReservationById(reservationId);
      if (
        !resv ||
        (resv.ownerId !== authUser.uid && !isAdmin) ||
        resv.status === 'cancelled' ||
        resv.status === 'rejected' ||
        resv.status === 'expired'
      ) {
        res.status(404).json({ error: 'Reserva válida no encontrada.' });
        return;
      }

      const existingResvVideos = tellDb
        .getVideosByReservationId(resv.reservationId)
        .filter((v) => v.status !== 'cancelled' && v.status !== 'rejected' && v.status !== 'expired');
      if (
        (resv.videoId && resv.videoId !== cleanVideoId) ||
        existingResvVideos.some((v) => v.videoId !== cleanVideoId)
      ) {
        res.status(409).json({
          code: 'DUPLICATE_RESERVATION_VIDEO',
          error: 'Esta reserva ya tiene un video asignado o programado.',
        });
        return;
      }

      const slot = buildSlotDefinition(resv.cycleId, resv.segmentNumber);
      if (slot.endEpochMs <= getServerNowMs()) {
        res.status(409).json({ error: 'El turno seleccionado ya finalizó y no admite nuevos videos.' });
        return;
      }

      try {
        assertReservationUploadAuthorized(authUser, resv.reservationId);
      } catch (authErr) {
        const e = authErr as Error & {
          httpStatus?: number;
          code?: string;
          queuePosition?: number;
          windowStart?: number;
          windowEnd?: number;
          lastCompletedTurn?: number;
        };
        res.status(e.httpStatus || 423).json({
          code: e.code,
          queuePosition: e.queuePosition,
          windowStart: e.windowStart,
          windowEnd: e.windowEnd,
          lastCompletedTurn: e.lastCompletedTurn,
          error: e.message,
        });
        return;
      }

      const isValidMediaUrl =
        mediaUrl.startsWith('/api/media/') ||
        mediaUrl.startsWith(`https://firebasestorage.googleapis.com/v0/b/${bucketName}/`) ||
        mediaUrl.startsWith(`https://storage.googleapis.com/${bucketName}/`);

      if (!isValidMediaUrl) {
        res.status(400).json({ error: 'Origen de video no autorizado. Sube el archivo desde la galería en Tell TV.' });
        return;
      }

      let extractedObjPath: string | undefined;
      if (mediaUrl.startsWith('/api/media/object')) {
        try {
          const parsed = new URL(`http://localhost${mediaUrl}`);
          const p = parsed.searchParams.get('path')?.replace(/^\/+/, '');
          if (p) extractedObjPath = p;
        } catch {
          // Ignore
        }
      }

      if ((supabasePath && !resolveCanonicalSupabasePath(supabasePath)) || (extractedObjPath && !resolveCanonicalSupabasePath(extractedObjPath))) {
        res.status(400).json({ error: 'Ruta de objeto en Storage inválida.' });
        return;
      }

      const effectiveSupabasePath =
        resolveCanonicalSupabasePath(supabasePath) || resolveCanonicalSupabasePath(extractedObjPath);
      const effectiveStoragePath =
        effectiveSupabasePath ||
        resolveCanonicalSupabasePath(storagePath) ||
        storagePath?.replace(/^\/+/, '') ||
        extractStoragePathFromUrl(mediaUrl, bucketName);

      if (effectiveStoragePath) {
        const ownsPath =
          effectiveStoragePath.startsWith(`users/${authUser.uid}/`) ||
          effectiveStoragePath.startsWith(`videos/${authUser.uid}/`) ||
          effectiveStoragePath.startsWith(`uploads/${authUser.uid}/`) ||
          (isAdmin && effectiveStoragePath.startsWith('admin/'));
        if (!ownsPath) {
          res.status(403).json({ error: 'Ruta de almacenamiento no pertenece al usuario autenticado.' });
          return;
        }
      }

      recordUploadTrace(req, 'authorization_result', 'ok', {
        objectPath: effectiveSupabasePath || effectiveStoragePath,
        details: { stage: 'video_submit_authorized', videoId: cleanVideoId, reservationId: resv.reservationId },
      });

      const maxDur = FREE_SEGMENT_DURATION_SECONDS;

      let verifiedDuration = Number(durationSeconds || 0);
      let verifiedWidth = Number(aspectWidth || 1080);
      let verifiedHeight = Number(aspectHeight || 1920);
      let verifiedSizeBytes = Number(fileSizeBytes || 0);
      let verifiedMime = String(mimeType || 'video/mp4').slice(0, 64);

      if (effectiveSupabasePath && supabaseAdapter) {
        const sbMetaStartMs = Date.now();
        let meta: StorageObjectMetadata | null;
        try {
          meta = await supabaseAdapter.getObjectMetadata(effectiveSupabasePath);
        } catch (sbMetaErr) {
          const msg =
            sbMetaErr instanceof Error
              ? sbMetaErr.message
              : 'Error consultando metadata del video en Supabase Storage.';
          recordUploadTrace(req, 'supabase_result', 'failed', {
            httpStatus: 424,
            bucket: supabaseAdapter.bucketName,
            objectPath: effectiveSupabasePath,
            durationMs: Date.now() - sbMetaStartMs,
            error: msg,
          });
          res.status(424).json({ error: msg, supabaseError: true, traceId: req.uploadTraceId });
          return;
        }
        if (!meta) {
          recordUploadTrace(req, 'supabase_result', 'failed', {
            httpStatus: 404,
            bucket: supabaseAdapter.bucketName,
            objectPath: effectiveSupabasePath,
            durationMs: Date.now() - sbMetaStartMs,
            error: 'Object not found during /api/videos/submit verification',
          });
          res.status(404).json({ error: 'El video no está disponible.' });
          return;
        }
        recordUploadTrace(req, 'supabase_result', 'ok', {
          bucket: supabaseAdapter.bucketName,
          objectPath: effectiveSupabasePath,
          durationMs: Date.now() - sbMetaStartMs,
          details: { operation: 'getObjectMetadata', sizeBytes: meta.sizeBytes },
        });
        if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_STORED_VIDEO_BYTES) {
          await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
            videoId: cleanVideoId,
            reservationId: resv.reservationId,
            ownerId: authUser.uid,
            mediaUrl,
            storagePath: effectiveSupabasePath,
            reason: 'orphan_detected',
          });
          res.status(400).json({ error: 'El video excede el límite técnico máximo de 50 MB en almacenamiento privado.' });
          return;
        }
        verifiedSizeBytes = meta.sizeBytes;
        if (meta.contentType && meta.contentType.startsWith('video/')) {
          verifiedMime = meta.contentType.slice(0, 64);
        }
    } else if (isProductionRuntime) {
      const sbStatus = getSupabaseEnvConfigStatus();
      const errCode = !supabaseAdapter
        ? sbStatus.secretKeyInvalidPublic
          ? 'SUPABASE_INVALID_PUBLIC_KEY'
          : 'SUPABASE_STORAGE_REQUIRED_IN_PRODUCTION'
        : 'REMOTE_SUPABASE_CONFIRMATION_REQUIRED';
      const errMsg = !supabaseAdapter
        ? 'Supabase Storage no está disponible en producción; no se puede confirmar ni registrar el video.'
        : 'En producción cada video debe estar confirmado en Supabase Storage antes de registrarse.';
      recordUploadTrace(req, 'supabase_result', 'failed', {
        httpStatus: !supabaseAdapter ? 503 : 400,
        error: errMsg,
        details: { operation: 'submit_rejected_unconfirmed_remote', code: errCode },
      });
      res.status(!supabaseAdapter ? 503 : 400).json({
        error: errMsg,
        code: errCode,
        supabaseError: true,
        traceId: req.uploadTraceId,
      });
      return;
    } else if (mediaUrl.startsWith('/api/media/') && !mediaUrl.startsWith('/api/media/object')) {
      const localPath = resolveLocalMediaPath(uploadsDir, mediaUrl);
      if (!localPath || !fs.existsSync(localPath)) {
        res.status(404).json({ error: 'El archivo de video subido no existe o ya expiró.' });
        return;
      }
      let probe: VideoProbeResult;
      try {
        probe = await probeVideoFile(localPath);
      } catch {
        await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
          videoId: cleanVideoId,
          reservationId: resv.reservationId,
          ownerId: authUser.uid,
          mediaUrl,
          reason: 'orphan_detected',
        });
        res.status(400).json({ error: 'El archivo de video está dañado o no se puede reproducir.' });
        return;
      }
      if (!probe.hasVideoStream || probe.durationSeconds <= 0) {
        await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
          videoId: cleanVideoId,
          reservationId: resv.reservationId,
          ownerId: authUser.uid,
          mediaUrl,
          reason: 'orphan_detected',
        });
        res.status(400).json({ error: 'El archivo no contiene pista de video válida.' });
        return;
      }
      if (probe.durationSeconds > maxDur + 1.5 || probe.fileSizeBytes > MAX_STORED_VIDEO_BYTES) {
        await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
          videoId: cleanVideoId,
          reservationId: resv.reservationId,
          ownerId: authUser.uid,
          mediaUrl,
          reason: 'orphan_detected',
        });
        res.status(400).json({ error: 'La duración o tamaño final del video excede los límites permitidos (1 min / 50 MB).' });
        return;
      }
      verifiedDuration = Math.min(probe.durationSeconds, maxDur);
      if (probe.width > 0) verifiedWidth = probe.width;
      if (probe.height > 0) verifiedHeight = probe.height;
      verifiedSizeBytes = probe.fileSizeBytes;
    } else if (effectiveStoragePath && storageAdapter.getObjectMetadata) {
      try {
        const meta = await storageAdapter.getObjectMetadata(effectiveStoragePath);
        if (!meta) {
          res.status(404).json({ error: 'El archivo no se encontró en el almacenamiento.' });
          return;
        }
        if (meta.ownerId && meta.ownerId !== authUser.uid && !isAdmin) {
          res.status(403).json({ error: 'El objeto pertenece a otra cuenta.' });
          return;
        }
        if (meta.sizeBytes <= 0 || meta.sizeBytes > MAX_STORED_VIDEO_BYTES || !meta.contentType.startsWith('video/')) {
          await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
            videoId: cleanVideoId,
            reservationId: resv.reservationId,
            ownerId: authUser.uid,
            mediaUrl,
            storagePath: effectiveStoragePath,
            reason: 'orphan_detected',
          });
          res.status(400).json({ error: 'Tipo o tamaño inválido en almacenamiento (máximo técnico 50 MB).' });
          return;
        }
        verifiedSizeBytes = meta.sizeBytes;
        verifiedMime = meta.contentType.slice(0, 64);
      } catch {
        // Fallback safely
      }
    }

    if (verifiedSizeBytes > MAX_STORED_VIDEO_BYTES) {
      res.status(400).json({ error: 'El archivo de video excede el tamaño técnico máximo almacenado de 50 MB.' });
      return;
    }

    if (verifiedDuration > maxDur + 1.5) {
      await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
        videoId: cleanVideoId,
        reservationId: resv.reservationId,
        ownerId: authUser.uid,
        mediaUrl,
        storagePath: effectiveStoragePath,
        reason: 'orphan_detected',
      });
      res.status(400).json({ error: 'La duración del video excede el tiempo asignado del turno (1 minuto).' });
      return;
    }
    const safeDuration = verifiedDuration > 0 ? Math.min(verifiedDuration, maxDur) : maxDur;

    let modResult: {
      decision: 'clean' | 'flagged' | 'rejected';
      confidence: number;
      reasons: string[];
      summary: string;
    };

    if (!VIDEO_MODERATION_ENABLED) {
      modResult = {
        decision: 'clean',
        confidence: 1,
        reasons: [],
        summary: 'Programado directamente para emisión (revisión previa desactivada temporalmente).',
      };
    } else {
      const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
      const moderationCount24h = tellDb.countModerationCallsSince(authUser.uid, since24h);
      if (moderationCount24h >= MAX_DAILY_MODERATION_CALLS) {
        res.status(429).json({
          code: 'DAILY_MODERATION_QUOTA_EXCEEDED',
          error: 'Alcanzaste el límite diario de moderación automática (10 análisis / 24h).',
        });
        return;
      }
      const modFn = options.moderationOverride || evaluateVideoModeration;
      modResult = await modFn(
        title,
        'free',
        safeDuration,
        Array.isArray(framesBase64) ? framesBase64 : [],
      );
    }

    const nowIso = new Date().toISOString();
    const userEntry = tellDb.getAuthByUid(authUser.uid);

    const nextStatus: ServerVideoRecord['status'] =
      modResult.decision === 'clean'
        ? 'scheduled'
        : modResult.decision === 'rejected'
        ? 'rejected'
        : 'pending_review';

    const resolvedStorageProvider: 'supabase' | 'local' =
      storageProvider === 'supabase' || Boolean(effectiveSupabasePath) ? 'supabase' : 'local';

    let boundManifest = bindP2pManifestToVideo(p2pManifest, cleanVideoId, {
      mimeType: verifiedMime,
      durationSeconds: safeDuration,
      fileHash,
      fileSizeBytes: verifiedSizeBytes,
    });
    if (!boundManifest && mediaUrl.startsWith('/api/media/') && !mediaUrl.startsWith('/api/media/object')) {
      const lp = resolveLocalMediaPath(uploadsDir, mediaUrl);
      if (lp && fs.existsSync(lp)) {
        boundManifest = await computeP2pChunkHashesFromFile(
          lp,
          verifiedMime,
          safeDuration,
          fileHash,
          cleanVideoId,
        ).catch(() => null);
      }
    }

    const videoRecord: ServerVideoRecord = {
      videoId: cleanVideoId,
      ownerId: authUser.uid,
      username: userEntry?.username || resv.username,
      channelName: userEntry?.channelName || resv.channelName,
      photoUrl: userEntry?.photoUrl || resv.photoUrl,
      title: String(title).trim().slice(0, 140),
      mediaUrl,
      storagePath: effectiveStoragePath || undefined,
      storageProvider: resolvedStorageProvider,
      supabasePath: effectiveSupabasePath || undefined,
      mimeType: verifiedMime,
      fileSizeBytes: verifiedSizeBytes,
      durationSeconds: safeDuration,
      aspectWidth: verifiedWidth,
      aspectHeight: verifiedHeight,
      orientation:
        orientation ||
        (verifiedWidth === verifiedHeight
          ? 'square'
          : verifiedWidth > verifiedHeight
          ? 'horizontal'
          : 'vertical'),
      fileHash,
      ...(boundManifest ? { p2pManifestJson: JSON.stringify(boundManifest) } : {}),
      segmentType: 'free',
      cycleId: resv.cycleId,
      segmentNumber: resv.segmentNumber,
      blockNumber: resv.blockNumber,
      endEpochMs: slot.endEpochMs,
      reservationId: resv.reservationId,
      isAdminManaged: Boolean(resv.isAdminReservation || isAdmin),
      scheduledDate: resv.cycleId,
      status: nextStatus,
      moderationDecision: modResult.decision,
      moderationConfidence: modResult.confidence,
      moderationReasons: modResult.reasons,
      moderationSummary: modResult.summary,
      rejectionReason: nextStatus === 'rejected' ? modResult.summary : undefined,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    const updatedResv = tellDb.transaction(() => {
      if (nextStatus === 'rejected') {
        tellDb.upsertVideo(videoRecord);
        resv.status = 'rejected';
        resv.videoId = undefined;
        resv.mediaUrl = undefined;
        resv.updatedAt = nowIso;
        tellDb.updateReservation(resv);
      } else {
        tellDb.upsertVideo(videoRecord);
        tellDb.upsertCycleVideoStats({
          videoId: videoRecord.videoId,
          cycleId: videoRecord.cycleId,
          segmentNumber: videoRecord.segmentNumber,
          ownerId: videoRecord.ownerId,
          username: videoRecord.username,
          channelName: videoRecord.channelName,
          photoUrl: videoRecord.photoUrl,
          title: videoRecord.title,
          createdAt: videoRecord.createdAt,
          updatedAt: videoRecord.updatedAt,
        });
        resv.videoId = videoRecord.videoId;
        resv.videoTitle = videoRecord.title;
        resv.mediaUrl = `/api/media/video/${encodeURIComponent(videoRecord.videoId)}`;
        resv.durationSeconds = videoRecord.durationSeconds;
        resv.aspectWidth = videoRecord.aspectWidth;
        resv.aspectHeight = videoRecord.aspectHeight;
        resv.orientation = videoRecord.orientation;
        resv.status = nextStatus === 'scheduled' ? 'scheduled' : 'pending_review';
        resv.updatedAt = nowIso;
        tellDb.updateReservation(resv);
      }

      if (VIDEO_MODERATION_ENABLED) {
        tellDb.insertModerationLog({
          id: `mod_${crypto.randomUUID()}`,
          videoId: videoRecord.videoId,
          ownerId: videoRecord.ownerId,
          username: videoRecord.username,
          title: videoRecord.title,
          source: 'gemini_auto',
          decision: modResult.decision,
          summary: modResult.summary,
          actorUid: 'system:gemini-moderation',
          actorEmail: 'moderation@telltv',
          createdAt: nowIso,
        });
      }

      tellDb.appendActivityLog(
        authUser.uid,
        authUser.email,
        nextStatus === 'scheduled'
          ? 'video_auto_scheduled'
          : nextStatus === 'rejected'
          ? 'video_auto_rejected'
          : 'video_flagged_for_review',
        'video',
        videoRecord.videoId,
        `Video programado directamente — Turno #${resv.segmentNumber} (${resv.cycleId})`,
      );
      return resv;
    });

    if (nextStatus !== 'rejected') {
      void notifyPrimaryCreatorVideoQueued(videoRecord);
    }

    const supabaseBucketRef =
      resolvedStorageProvider === 'supabase'
        ? supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket
        : undefined;

    if (nextStatus !== 'rejected' && !videoRecord.p2pManifestJson) {
      void ensureVideoP2pManifest(videoRecord).catch(() => {});
    }

    if (nextStatus === 'rejected') {
      await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
        videoId: videoRecord.videoId,
        reservationId: resv.reservationId,
        ownerId: authUser.uid,
        mediaUrl: videoRecord.mediaUrl,
        storagePath: effectiveStoragePath,
        reason: 'moderation_rejected',
      });
      if (identityAdapter.markFirestoreVideoBroadcastedOrDeleted) {
        await identityAdapter
          .markFirestoreVideoBroadcastedOrDeleted({
            videoId: videoRecord.videoId,
            reservationId: resv.reservationId,
            cycleId: resv.cycleId,
            segmentNumber: resv.segmentNumber,
            mode: 'delete',
          })
          .catch(() => {});
      }
    } else {
      if (identityAdapter.syncFirestoreVideoMetadata) {
        await identityAdapter
          .syncFirestoreVideoMetadata(videoRecord, supabaseBucketRef)
          .catch(() => {});
      }
      if (identityAdapter.syncFirestoreReservation) {
        await identityAdapter.syncFirestoreReservation(updatedResv).catch(() => {});
      }
    }

      syncAndBroadcastUploadQueue();

      res.json({
        ok: true,
        video: {
          ...enrichVideoPlayback(videoRecord),
          ...(supabaseBucketRef ? { supabaseBucket: supabaseBucketRef } : {}),
        },
        reservation: updatedResv,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error registrando el video en la programación.';
      recordUploadTrace(req, 'authorization_result', 'failed', {
        httpStatus: 500,
        error: msg,
        details: { stage: 'video_submit_catch' },
      });
      res.status(500).json({ error: msg });
    }
  });

  app.get('/api/videos/:videoId/status', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const videoId = String(req.params.videoId || '');
    const video = tellDb.getVideoById(videoId);
    if (!video || (video.ownerId !== authUser.uid && !isUserAdmin(authUser))) {
      res.status(404).json({ error: 'Video no encontrado.' });
      return;
    }
    res.json({ ok: true, video: enrichVideoPlayback(video) });
  });

  // --- Video Likes & Daily Top-3 Winners Podium API ---
  app.get('/api/videos/:videoId/likes', async (req, res) => {
    const videoId = String(req.params.videoId || '').trim().slice(0, 128);
    if (!videoId) {
      res.status(400).json({ error: 'Falta videoId.' });
      return;
    }
    let viewerUid: string | null = null;
    const authHeader = req.headers.authorization;
    if (authHeader && authHeader.startsWith('Bearer ')) {
      const token = authHeader.slice(7).trim();
      if (token) {
        try {
          const verified = await verifyFirebaseIdToken(token);
          viewerUid = verified.uid;
        } catch {
          viewerUid = null;
        }
      }
    }
    const summary = tellDb.getVideoLikesSummary(videoId, viewerUid);
    res.json({ ok: true, ...summary });
  });

  app.post('/api/videos/:videoId/like', requireAuth, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!isVerifiedIdentity(authUser)) {
      res.status(403).json({
        error: 'Verifica tu cuenta para dar me gusta a los videos en Tell TV.',
      });
      return;
    }
    if (!checkRateLimit(`video_like:${authUser.uid}`, 120, 60_000)) {
      res.status(429).json({ error: 'Demasiados clics seguidos. Espera unos segundos.' });
      return;
    }

    const videoId = String(req.params.videoId || '').trim().slice(0, 128);
    if (!videoId) {
      res.status(400).json({ error: 'Falta videoId.' });
      return;
    }

    try {
      const nowMs = Date.now();
      const clock = computeBroadcastClock(nowMs);
      const vid = tellDb.getVideoById(videoId);
      const statRow = tellDb.db
        .prepare('SELECT cycle_id FROM cycle_video_stats WHERE video_id = ?')
        .get(videoId) as { cycle_id?: string } | undefined;
      const targetCycle = vid?.cycleId || statRow?.cycle_id;
      if (!targetCycle) {
        res.status(404).json({ error: 'Video no encontrado o sin ciclo activo.' });
        return;
      }
      if (compareCycleIds(targetCycle, clock.cycleId) < 0 || tellDb.getDailyWinnerRanking(targetCycle)) {
        res.status(409).json({
          code: 'CYCLE_RANKING_FINALIZED',
          error: 'El ciclo de este video ya cerró a las 12:00 p. m. y su puntuación quedó bloqueada.',
        });
        return;
      }

      const result = tellDb.toggleVideoLike({
        videoId,
        likerUid: authUser.uid,
        nowIso: new Date(nowMs).toISOString(),
      });

      broadcastChannelEvent({
        type: 'video_like_update',
        videoId: result.videoId,
        totalLikes: result.totalLikes,
        cycleId: result.cycleId,
        ownerId: result.ownerId,
      });

      res.json({
        ok: true,
        videoId: result.videoId,
        liked: result.liked,
        totalLikes: result.totalLikes,
        viewerHasLiked: result.liked,
        cycleId: result.cycleId,
      });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'No se pudo actualizar el me gusta.' });
    }
  });

  app.get('/api/rankings/daily', (req, res) => {
    const nowMs = Date.now();
    const clock = computeBroadcastClock(nowMs);
    const latestFinalized = ensureClosedCycleFinalized(nowMs);
    const rawCycleId = String(req.query.cycleId || '').trim();

    let requestedRanking: DailyWinnerRankingRecord | null = null;
    if (rawCycleId) {
      if (!isValidCycleId(rawCycleId)) {
        res.status(400).json({ error: 'Formato de fecha de ciclo inválido (YYYY-MM-DD).' });
        return;
      }
      if (clock.phase === 'transition' && rawCycleId === clock.previousCycleId) {
        requestedRanking =
          tellDb.getDailyWinnerRanking(rawCycleId) ||
          tellDb.finalizeDailyRankingsForCycle(rawCycleId, 'system:daily-close', new Date(nowMs).toISOString());
      } else {
        // Minimal retention: do not materialize/resurrect historical closed-day rankings past 12:03 PM GT
        requestedRanking = tellDb.getDailyWinnerRanking(rawCycleId);
      }
    } else if (clock.phase === 'transition') {
      requestedRanking =
        tellDb.getDailyWinnerRanking(clock.previousCycleId) ||
        tellDb.finalizeDailyRankingsForCycle(clock.previousCycleId, 'system:daily-close', new Date(nowMs).toISOString());
    } else {
      requestedRanking = latestFinalized;
    }

    const activeCycleBoard =
      clock.phase === 'live' ? tellDb.getCycleOwnerLeaderboard(clock.cycleId) : null;

    res.json({
      ok: true,
      clock,
      ranking: requestedRanking,
      latestFinalized: latestFinalized || tellDb.getLatestDailyWinnerRanking(),
      activeCycleBoard,
    });
  });

  // --- Broadcast Comments Disabled (Non-destructive: SQLite tables preserved) ---
  const respondCommentsDisabled = (_req: Request, res: Response) => {
    res.status(410).json({
      code: 'FEATURE_DISABLED',
      error: 'Los comentarios han sido desactivados.',
    });
  };
  app.get('/api/comments/:videoId', respondCommentsDisabled);
  app.post('/api/comments', respondCommentsDisabled);
  app.delete('/api/comments/:commentId', respondCommentsDisabled);
  app.post('/api/comments/:commentId/report', respondCommentsDisabled);

  // --- Real Recurrente Payments Endpoints (Recoverable; Temporarily Disabled) ---
  app.get('/api/payments/config', (_req, res) => {
    const publicKey = process.env.RECURRENTE_PUBLIC_KEY;
    const secretKey = process.env.RECURRENTE_SECRET_KEY;
    const webhookSecret = options.webhookSecretOverride || process.env.RECURRENTE_WEBHOOK_SECRET;
    res.json({
      tokensSystemEnabled: TOKENS_SYSTEM_ENABLED,
      videoModerationEnabled: VIDEO_MODERATION_ENABLED,
      provider: 'recurrente',
      tokenPriceUsd: TOKEN_PRICE_USD,
      currency: 'USD',
      supportedCards: ['Visa', 'Mastercard'],
      configured: Boolean(publicKey && secretKey),
      webhookConfigured: Boolean(webhookSecret),
      env: activeEnv,
      missingEnvVars: [
        ...(!publicKey ? ['RECURRENTE_PUBLIC_KEY'] : []),
        ...(!secretKey ? ['RECURRENTE_SECRET_KEY'] : []),
        ...(!webhookSecret ? ['RECURRENTE_WEBHOOK_SECRET'] : []),
      ],
    });
  });

  app.post('/api/payments/create-checkout', requireAuth, verifyAppCheckIfConfigured, async (req: AuthenticatedRequest, res) => {
    if (!TOKENS_SYSTEM_ENABLED) {
      res.status(410).json({
        code: 'TOKENS_TEMPORARILY_DISABLED',
        error: 'El sistema de tokens y pagos está desactivado temporalmente en Tell TV.',
      });
      return;
    }
    const authUser = req.authUser!;
    if (tellDb.isAccountDeleted(authUser.uid)) {
      res.status(410).json({ code: 'ACCOUNT_DELETED', error: 'Esta cuenta fue eliminada.' });
      return;
    }
    if (!checkRateLimit(`pay_checkout:${authUser.uid}`, 6, 10 * 60_000)) {
      res.status(429).json({ error: 'Demasiados intentos de pago seguidos. Espera unos minutos.' });
      return;
    }

    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    if (
      tellDb.countActivityActionsSince(authUser.uid, 'payment_checkout_created', since24h) >=
      MAX_DAILY_PAYMENT_CHECKOUTS
    ) {
      res.status(429).json({
        code: 'DAILY_CHECKOUT_QUOTA_EXCEEDED',
        error: 'Alcanzaste el límite diario de creación de checkouts (20 / 24h).',
      });
      return;
    }

    const secretKey = process.env.RECURRENTE_SECRET_KEY;
    const publicKey = process.env.RECURRENTE_PUBLIC_KEY;
    const { idempotencyKey } = req.body as { idempotencyKey?: string };
    const cleanIdem = String(idempotencyKey || crypto.randomUUID()).slice(0, 128);

    if (!secretKey || !publicKey) {
      res.status(503).json({
        code: 'RECURRENTE_NOT_CONFIGURED',
        error:
          'Pagos reales con Recurrente preparados pero aún no activados. Configura RECURRENTE_PUBLIC_KEY, RECURRENTE_SECRET_KEY y RECURRENTE_WEBHOOK_SECRET en Settings > Secrets.',
      });
      return;
    }

    const intentId = `pay_${crypto.randomUUID()}`;
    const fwdProto = String(req.headers['x-forwarded-proto'] || req.protocol || 'https').split(',')[0].trim();
    const fwdHost = String(req.headers['x-forwarded-host'] || req.get('host') || '').split(',')[0].trim();
    const appUrl =
      process.env.APP_URL && process.env.APP_URL !== 'MY_APP_URL'
        ? process.env.APP_URL.replace(/\/$/, '')
        : `${fwdProto}://${fwdHost}`;

    try {
      // Step 1: Lock/register pending intent BEFORE calling external Recurrente API
      const preCheck = tellDb.transaction(() => {
        const existing = tellDb.getPaymentByIdempotency(authUser.uid, cleanIdem);
        if (existing) {
          const ageMs = Date.now() - new Date(existing.updatedAt).getTime();
          if (existing.status === 'creating' && ageMs < 30_000) {
            return { conflict: true, existing };
          }
          if (existing.status === 'pending' && existing.checkoutUrl) {
            return { reused: true, existing };
          }
          if (existing.status === 'paid') {
            return { reused: true, existing };
          }
        }
        const nowIso = new Date().toISOString();
        const placeholder: PaymentIntentRecord = {
          id: existing?.id || intentId,
          uid: authUser.uid,
          email: authUser.email,
          provider: 'recurrente',
          amountUsd: TOKEN_PRICE_USD,
          currency: 'USD',
          quantity: 1,
          status: 'creating',
          recurrenteCheckoutId: '',
          idempotencyKey: cleanIdem,
          env: activeEnv,
          createdAt: existing?.createdAt || nowIso,
          updatedAt: nowIso,
        };
        tellDb.upsertPaymentIntent(placeholder);
        return { createdLock: placeholder };
      });

      if (preCheck.conflict) {
        res.status(409).json({
          error: 'Ya hay una solicitud de pago en progreso para esta operación. Espera unos segundos.',
        });
        return;
      }
      if (preCheck.reused && preCheck.existing) {
        res.json({ ok: true, paymentIntent: preCheck.existing, reused: true });
        return;
      }

      const activeIntent = preCheck.createdLock!;

      // Step 2: Call real Recurrente Checkout API
      const recRes = await fetch('https://app.recurrente.com/api/checkouts/', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-PUBLIC-KEY': publicKey,
          'X-SECRET-KEY': secretKey,
        },
        body: JSON.stringify({
          items: [
            {
              name: 'TELL TV — 1 Token de Transmisión',
              currency: 'USD',
              amount_in_cents: TOKEN_PRICE_CENTS,
              quantity: 1,
            },
          ],
          success_url: `${appUrl}/?tab=wallet&checkout=pending`,
          cancel_url: `${appUrl}/?tab=wallet&checkout=cancelled`,
          metadata: {
            uid: authUser.uid,
            paymentIntentId: activeIntent.id,
            env: activeEnv,
          },
        }),
        signal: AbortSignal.timeout(15000),
      });

      const rawText = await recRes.text().catch(() => '');
      if (!recRes.ok) {
        let recErrMsg = rawText.slice(0, 200);
        try {
          const parsedErr = rawText ? (JSON.parse(rawText) as Record<string, unknown>) : null;
          if (parsedErr) {
            recErrMsg = String(
              parsedErr.error ||
                parsedErr.message ||
                parsedErr.detail ||
                (Array.isArray(parsedErr.errors) ? parsedErr.errors.join(', ') : '') ||
                recErrMsg,
            );
          }
        } catch {
          // Keep raw slice
        }
        tellDb.transaction(() => {
          tellDb.upsertPaymentIntent({
            ...activeIntent,
            status: 'failed',
            updatedAt: new Date().toISOString(),
          });
          tellDb.appendActivityLog(
            authUser.uid,
            authUser.email,
            'payment_checkout_rejected',
            'payment',
            activeIntent.id,
            `Recurrente HTTP ${recRes.status}: ${recErrMsg}`,
          );
        });
        res.status(424).json({
          error: `Recurrente rechazó la creación del checkout (HTTP ${recRes.status}): ${recErrMsg || 'sin detalle'}`,
        });
        return;
      }

      let parsedData: unknown = null;
      try {
        parsedData = rawText ? JSON.parse(rawText) : null;
      } catch {
        parsedData = null;
      }

      const recObj =
        parsedData && typeof parsedData === 'object' && !Array.isArray(parsedData)
          ? (parsedData as Record<string, unknown>)
          : null;
      const checkoutObj =
        recObj?.checkout && typeof recObj.checkout === 'object'
          ? (recObj.checkout as Record<string, unknown>)
          : null;

      const checkoutId = String(recObj?.id ?? checkoutObj?.id ?? '').trim();
      const checkoutUrl = String(
        recObj?.checkout_url ?? recObj?.url ?? checkoutObj?.checkout_url ?? checkoutObj?.url ?? '',
      ).trim();

      if (!checkoutId || !checkoutUrl) {
        tellDb.transaction(() => {
          tellDb.upsertPaymentIntent({
            ...activeIntent,
            status: 'failed',
            updatedAt: new Date().toISOString(),
          });
        });
        res.status(424).json({
          error: 'Recurrente respondió sin identificador o enlace de checkout válido.',
        });
        return;
      }

      const finalIntent: PaymentIntentRecord = {
        ...activeIntent,
        status: 'pending',
        recurrenteCheckoutId: checkoutId,
        checkoutUrl,
        env: activeEnv,
        updatedAt: new Date().toISOString(),
      };

      tellDb.transaction(() => {
        tellDb.upsertPaymentIntent(finalIntent);
        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'payment_checkout_created',
          'payment',
          finalIntent.id,
          `Checkout Recurrente [${activeEnv}] creado (${finalIntent.recurrenteCheckoutId})`,
        );
      });

      res.json({ ok: true, paymentIntent: finalIntent });
    } catch (err) {
      tellDb.transaction(() => {
        const locked = tellDb.getPaymentByIdempotency(authUser.uid, cleanIdem);
        if (locked && locked.status === 'creating') {
          tellDb.upsertPaymentIntent({
            ...locked,
            status: 'failed',
            updatedAt: new Date().toISOString(),
          });
        }
      });
      res.status(500).json({ error: err instanceof Error ? err.message : 'Error creando checkout Recurrente.' });
    }
  });

  // Part 6E: Direct payment reconciliation querying Recurrente checkout status
  app.post('/api/payments/reconcile', requireAuth, verifyAppCheckIfConfigured, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    if (!checkRateLimit(`pay_reconcile:${authUser.uid}`, 12, 60_000)) {
      res.status(429).json({ error: 'Demasiadas verificaciones de estado seguidas. Espera un minuto.' });
      return;
    }
    const publicKey = process.env.RECURRENTE_PUBLIC_KEY;
    const secretKey = process.env.RECURRENTE_SECRET_KEY;
    if (!publicKey || !secretKey) {
      res.status(503).json({
        code: 'RECURRENTE_NOT_CONFIGURED',
        error: 'Recurrente no está configurado en el servidor para reconciliar pagos.',
      });
      return;
    }

    const { paymentIntentId } = (req.body || {}) as { paymentIntentId?: string };
    const candidates = paymentIntentId
      ? [tellDb.findPaymentIntent(paymentIntentId)].filter(
          (p): p is PaymentIntentRecord => Boolean(p && p.uid === authUser.uid),
        )
      : tellDb
          .getPaymentsByUid(authUser.uid, 20)
          .filter((p) => p.status === 'pending' && Boolean(p.recurrenteCheckoutId));

    const results: Array<{
      paymentIntentId: string;
      status: string;
      credited: boolean;
      details: string;
    }> = [];

    try {
      for (const intent of candidates) {
        const r = await reconcileCheckoutFromRecurrenteApi(tellDb, intent, publicKey, secretKey);
        results.push({
          paymentIntentId: intent.id,
          status: r.status,
          credited: r.credited,
          details: r.details,
        });
      }

      const wallet = tellDb.getOrCreateWallet(authUser.uid, activeEnv);
      res.json({ ok: true, wallet, results });
    } catch (err) {
      res.status(424).json({
        error: err instanceof Error ? err.message : 'Error consultando el estado en Recurrente.',
      });
    }
  });

  // --- Protected Sandbox Payment Simulator (Blocked in Live Mode, Admin-Only, Real Svix Pipeline) ---
  app.post('/api/payments/sandbox/simulate', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    if (activeEnv === 'live') {
      res.status(403).json({
        error: 'Simulador bloqueado en entorno live. Solo permitido en Sandbox.',
      });
      return;
    }

    const authUser = req.authUser!;
    const {
      scenario,
      targetUid,
      paymentIntentId,
      checkoutId,
    } = (req.body || {}) as {
      scenario?:
        | 'approved'
        | 'rejected'
        | 'pending'
        | 'failed'
        | 'duplicate_webhook'
        | 'repeated_confirmation'
        | 'invalid_amount'
        | 'wrong_currency';
      targetUid?: string;
      paymentIntentId?: string;
      checkoutId?: string;
    };

    const allowedScenarios = new Set([
      'approved',
      'rejected',
      'pending',
      'failed',
      'duplicate_webhook',
      'repeated_confirmation',
      'invalid_amount',
      'wrong_currency',
    ]);
    if (!scenario || !allowedScenarios.has(scenario)) {
      res.status(400).json({ error: 'Escenario Sandbox inválido.' });
      return;
    }

    const uid = String(targetUid || authUser.uid).trim();
    const webhookSecret =
      options.webhookSecretOverride ||
      process.env.RECURRENTE_WEBHOOK_SECRET ||
      `whsec_${Buffer.from('telltv-sandbox-local-svix-secret-01').toString('base64')}`;

    const nowIso = new Date().toISOString();
    let intent =
      (paymentIntentId || checkoutId ? tellDb.findPaymentIntent(paymentIntentId, checkoutId) : null) ||
      null;
    if (!intent) {
      const id = paymentIntentId || `pay_sbx_${crypto.randomUUID()}`;
      const chkId = checkoutId || `ch_sbx_${crypto.randomUUID().slice(0, 12)}`;
      intent = {
        id,
        uid,
        email: tellDb.getAuthByUid(uid)?.email || authUser.email,
        provider: 'recurrente',
        amountUsd: TOKEN_PRICE_USD,
        currency: 'USD',
        quantity: 1,
        status: 'pending',
        recurrenteCheckoutId: chkId,
        checkoutUrl: `https://sandbox.recurrente.local/checkout/${chkId}`,
        idempotencyKey: `sbx_${id}`,
        env: 'sandbox',
        createdAt: nowIso,
        updatedAt: nowIso,
      };
      tellDb.upsertPaymentIntent(intent);
    }

    if (scenario === 'pending') {
      res.json({
        ok: true,
        scenario,
        env: 'sandbox',
        paymentIntent: intent,
        wallet: tellDb.getOrCreateWallet(uid, 'sandbox'),
        creditResult: { duplicate: false, credited: false, ignored: true, status: 'pending' },
      });
      return;
    }

    const buildAndProcessSvix = (eventType: string, amountCents: number, currency: string, svixId: string) => {
      const payloadObj = {
        id: `evt_sbx_${crypto.randomUUID().slice(0, 10)}`,
        event_type: eventType,
        data: {
          id: intent!.recurrenteCheckoutId,
          checkout_id: intent!.recurrenteCheckoutId,
          amount_in_cents: amountCents,
          currency,
          status:
            eventType.includes('succeeded') || eventType.includes('paid')
              ? 'paid'
              : eventType.includes('cancelled')
              ? 'cancelled'
              : 'failed',
          metadata: {
            uid: intent!.uid,
            paymentIntentId: intent!.id,
            env: 'sandbox',
          },
        },
      };
      const rawBody = JSON.stringify(payloadObj);
      const headers = signSvixPayload(rawBody, webhookSecret, svixId, new Date());
      const verified = verifySvixSignature(rawBody, headers, webhookSecret);
      const parsed = parseRecurrenteWebhookEvent(verified, svixId);

      if (parsed.isFailureEvent) {
        markPaymentFailedAtomically(tellDb, {
          eventId: parsed.eventId,
          svixId: parsed.svixId,
          eventType: parsed.eventType,
          checkoutId: parsed.checkoutId,
          paymentIntentId: parsed.paymentIntentId,
          newStatus: parsed.status === 'cancelled' ? 'cancelled' : 'failed',
          env: 'sandbox',
        });
        return { duplicate: false, credited: false, ignored: true, status: parsed.status };
      }
      return creditPaymentAtomically(tellDb, {
        eventId: parsed.eventId,
        svixId: parsed.svixId,
        eventType: parsed.eventType,
        checkoutId: parsed.checkoutId,
        paymentIntentId: parsed.paymentIntentId,
        uid: parsed.uid,
        amountInCents: parsed.amountInCents,
        currency: parsed.currency,
        sourceLabel: `Simulación Sandbox (${scenario})`,
        env: 'sandbox',
      });
    };

    if (scenario === 'duplicate_webhook') {
      const sharedSvixId = `msg_sbx_dup_${crypto.randomUUID().slice(0, 10)}`;
      const firstAttempt = buildAndProcessSvix('payment_intent.succeeded', TOKEN_PRICE_CENTS, 'USD', sharedSvixId);
      const duplicateAttempt = buildAndProcessSvix('payment_intent.succeeded', TOKEN_PRICE_CENTS, 'USD', sharedSvixId);
      res.json({
        ok: true,
        scenario,
        env: 'sandbox',
        paymentIntent: tellDb.findPaymentIntent(intent.id),
        wallet: tellDb.getOrCreateWallet(uid, 'sandbox'),
        firstAttempt,
        duplicateAttempt,
      });
      return;
    }

    if (scenario === 'repeated_confirmation') {
      const firstAttempt = buildAndProcessSvix(
        'payment_intent.succeeded',
        TOKEN_PRICE_CENTS,
        'USD',
        `msg_sbx_1_${crypto.randomUUID().slice(0, 8)}`,
      );
      const repeatedAttempt = buildAndProcessSvix(
        'checkout.paid',
        TOKEN_PRICE_CENTS,
        'USD',
        `msg_sbx_2_${crypto.randomUUID().slice(0, 8)}`,
      );
      res.json({
        ok: true,
        scenario,
        env: 'sandbox',
        paymentIntent: tellDb.findPaymentIntent(intent.id),
        wallet: tellDb.getOrCreateWallet(uid, 'sandbox'),
        firstAttempt,
        repeatedAttempt,
      });
      return;
    }

    const eventType =
      scenario === 'rejected' || scenario === 'failed'
        ? 'payment_intent.failed'
        : 'payment_intent.succeeded';
    const amountCents = scenario === 'invalid_amount' ? 100 : TOKEN_PRICE_CENTS;
    const currency = scenario === 'wrong_currency' ? 'GTQ' : 'USD';
    const creditResult = buildAndProcessSvix(
      eventType,
      amountCents,
      currency,
      `msg_sbx_${crypto.randomUUID().slice(0, 12)}`,
    );

    res.json({
      ok: true,
      scenario,
      env: 'sandbox',
      paymentIntent: tellDb.findPaymentIntent(intent.id),
      wallet: tellDb.getOrCreateWallet(uid, 'sandbox'),
      creditResult,
    });
  });

  // --- TELL TV CREATOR Admin API (Part 5: Strictly Exclusive to delaguila2997@gmail.com) ---
  app.get('/api/creator/overview', requireAuth, requireAdmin, (_req, res) => {
    const clock = computeBroadcastClock(Date.now());
    const cycleReservations = tellDb.getActiveReservationsByCycle(clock.cycleId);
    const videos = tellDb.getAllVideos(2500).map((v) => enrichVideoPlayback(v, 7200, true));
    const adminScheduledVideos = tellDb
      .getAdminScheduledVideos(2500)
      .map((v) => enrichVideoPlayback(v, 7200, true));
    const pendingVideos = videos.filter((v) => v.status === 'pending_review');
    const approvedVideos = videos.filter(
      (v) => v.status === 'approved' || v.status === 'scheduled' || v.status === 'broadcasted',
    );
    const rejectedVideos = videos.filter((v) => v.status === 'rejected');
    const users = tellDb.getAllAuthEntries();
    const walletsMap = tellDb.getAllWalletsMap(activeEnv);
    const incidents = tellDb.getAllIncidents(200);
    const openIncidents = incidents.filter((i) => i.status !== 'resolved');
    const deletionQueue = tellDb.getVideoDeletionQueue(200);
    const deletionLogs = tellDb.getVideoDeletionLogs(200);
    const systemDeletionQueue = tellDb.getSystemDeletionQueue(200);
    const deletedAccounts = tellDb.getDeletedAccounts(100);

    const sbEnvOverview = getSupabaseEnvConfigStatus();
    res.json({
      clock,
      env: activeEnv,
      tokensSystemEnabled: TOKENS_SYSTEM_ENABLED,
      videoModerationEnabled: VIDEO_MODERATION_ENABLED,
      supabaseConfigured: Boolean(supabaseAdapter),
      supabaseBucket: supabaseAdapter?.bucketName || sbEnvOverview.bucket || DEFAULT_SUPABASE_BUCKET,
      supabaseEnv: sbEnvOverview,
      stats: {
        totalUsers: users.length,
        activeUsers: users.filter((u) => u.status === 'active').length,
        pendingModeration: pendingVideos.length,
        approvedVideos: approvedVideos.length,
        rejectedVideos: rejectedVideos.length,
        cycleReservations: cycleReservations.length,
        cyclePaidReservations: 0,
        cycleFreeReservations: cycleReservations.length,
        adminScheduledCount: adminScheduledVideos.filter(
          (v) => v.status === 'scheduled' || v.status === 'pending_broadcast' || v.status === 'saved',
        ).length,
        openIncidents: openIncidents.length,
        totalTokensInCirculation: Object.values(walletsMap).reduce((sum, w) => sum + w.balance, 0),
        pendingDeletions:
          deletionQueue.filter((q) => q.status === 'pending' || q.status === 'retrying').length +
          systemDeletionQueue.filter((q) => q.status === 'pending' || q.status === 'retrying').length,
        verifiedDeletions: deletionQueue.filter((q) => q.status === 'verified_deleted').length,
      },
      videos,
      adminScheduledVideos,
      reservations: tellDb.getAllReservations(2500),
      users: users.map((u) => ({
        ...u,
        wallet: walletsMap[u.uid] || {
          uid: u.uid,
          balance: 0,
          sandboxBalance: 0,
          liveBalance: 0,
          totalPurchased: 0,
          totalSpent: 0,
          totalRefunded: 0,
          extraPaidSlotsByCycle: {},
          updatedAt: u.updatedAt,
        },
      })),
      moderationLogs: tellDb.getModerationLogs(200),
      paymentIntents: tellDb.getAllPayments(200),
      tokenLedger: tellDb.getAllLedger(300),
      incidents,
      activityLogs: tellDb.getActivityLogs(200),
      commentReports: tellDb.getCommentReports(100),
      deletionQueue,
      deletionLogs,
      systemDeletionQueue,
      deletedAccounts,
      costControls: {
        maxVideoBytes: MAX_VIDEO_BYTES,
        maxStoredVideoBytes: MAX_STORED_VIDEO_BYTES,
        maxDailyUploadBytes: MAX_DAILY_UPLOAD_BYTES,
        maxDailyModerationCalls: MAX_DAILY_MODERATION_CALLS,
        maxDailyPaymentCheckouts: MAX_DAILY_PAYMENT_CHECKOUTS,
        reservationWindowMs,
      },
    });
  });

  // --- Admin Private Monthly Calendar & 1,437 Daily Slots ---
  app.get('/api/creator/calendar', requireAuth, requireAdmin, (req, res) => {
    const nowMs = Date.now();
    const clock = computeBroadcastClock(nowMs);
    const requestedMonth = String(req.query.month || '').trim() || getCurrentMonthGt(nowMs);
    const requestedDate = String(req.query.date || '').trim() || clock.cycleId;

    if (!/^\d{4}-\d{2}$/.test(requestedMonth)) {
      res.status(400).json({ error: 'Formato de mes inválido (YYYY-MM).' });
      return;
    }
    if (!isValidCycleId(requestedDate)) {
      res.status(400).json({ error: 'Fecha seleccionada inválida (YYYY-MM-DD).' });
      return;
    }

    const monthDates = getGuatemalaMonthDays(requestedMonth);
    const firstDate = monthDates[0] || `${requestedMonth}-01`;
    const lastDate = monthDates[monthDates.length - 1] || `${requestedMonth}-28`;
    const monthReservations = tellDb.getReservationsByCycleRange(firstDate, lastDate);
    const activeByCycle = new Map<string, ReservationRecord[]>();
    for (const r of monthReservations) {
      if (r.status === 'cancelled' || r.status === 'rejected' || r.status === 'expired') continue;
      const list = activeByCycle.get(r.cycleId) || [];
      list.push(r);
      activeByCycle.set(r.cycleId, list);
    }

    const days = monthDates.map((cycleId) => {
      const list = activeByCycle.get(cycleId) || [];
      const daySlots = buildCycleSchedule(cycleId);
      let availableCount = 0;
      const occupiedSegs = new Set(list.map((r) => r.segmentNumber));
      for (const s of daySlots) {
        if (s.endEpochMs > nowMs && !occupiedSegs.has(s.segmentNumber)) {
          availableCount += 1;
        }
      }
      return {
        cycleId,
        reservedCount: list.length,
        adminReservedCount: list.filter((r) => r.isAdminReservation).length,
        availableCount,
        isToday: cycleId === clock.cycleId,
        isPast: compareCycleIds(cycleId, clock.cycleId) < 0,
      };
    });

    const selectedReservations = tellDb.getActiveReservationsByCycle(requestedDate);
    const selectedResvMap = new Map(selectedReservations.map((r) => [r.segmentNumber, r]));
    const selectedVideos = tellDb.getVideosByCycle(requestedDate);
    const selectedVidMap = new Map(selectedVideos.map((v) => [v.videoId, v]));

    const slots = buildCycleSchedule(requestedDate).map((slot) => {
      const resv = selectedResvMap.get(slot.segmentNumber) || null;
      const vid = resv?.videoId ? selectedVidMap.get(resv.videoId) || tellDb.getVideoById(resv.videoId) : null;
      return {
        ...slot,
        isPast: slot.endEpochMs <= nowMs,
        reservation: resv
          ? {
              reservationId: resv.reservationId,
              ownerId: resv.ownerId,
              username: resv.username,
              channelName: resv.channelName,
              status: resv.status,
              isAdminReservation: Boolean(resv.isAdminReservation),
              videoId: resv.videoId,
              videoTitle: resv.videoTitle,
              moderationPreviewUrl: vid ? enrichVideoPlayback(vid, 7200, true).moderationPreviewUrl : undefined,
              videoStatusLabel: vid ? getSpanishVideoStatusLabel(vid, nowMs) : undefined,
            }
          : null,
      };
    });

    res.json({
      ok: true,
      clock,
      month: requestedMonth,
      selectedDate: requestedDate,
      periodLabel: '12:03 PM – 12:00 PM (+1d)',
      days,
      slots,
    });
  });

  app.post('/api/creator/reservations', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const { cycleId, segmentNumber } = (req.body || {}) as {
      cycleId?: string;
      segmentNumber?: number;
    };
    const segNum = Number(segmentNumber);
    if (!cycleId || !isValidCycleId(cycleId) || !Number.isInteger(segNum) || segNum < 1 || segNum > TOTAL_DAILY_SEGMENTS) {
      res.status(400).json({ error: 'Fecha o turno inválido (1-1437).' });
      return;
    }
    const clock = computeBroadcastClock(Date.now());
    if (compareCycleIds(cycleId, clock.cycleId) < 0) {
      res.status(409).json({ error: 'No se pueden crear reservas en fechas pasadas.' });
      return;
    }
    const slot = buildSlotDefinition(cycleId, segNum);
    if (slot.endEpochMs <= Date.now()) {
      res.status(409).json({ error: 'Ese turno ya finalizó según la hora oficial del canal.' });
      return;
    }

    try {
      const reservation = tellDb.transaction(() => {
        const occupied = tellDb.db
          .prepare(
            "SELECT 1 FROM reservations WHERE cycle_id = ? AND segment_number = ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
          )
          .get(cycleId, segNum);
        if (occupied) {
          throw new Error('Ese turno ya está ocupado en esa fecha.');
        }

        const adminEntry = tellDb.getAuthByUid(authUser.uid);
        const nowIso = new Date().toISOString();
        const rec: ReservationRecord = {
          reservationId: `${cycleId}_adm_${segNum}_${crypto.randomUUID().slice(0, 8)}`,
          cycleId,
          blockNumber: slot.blockNumber,
          segmentNumber: segNum,
          slotInBlock: 1,
          segmentType: 'free',
          ownerId: authUser.uid,
          username: adminEntry?.username || 'telltv_admin',
          channelName: adminEntry?.channelName || 'TELL TV Oficial',
          photoUrl: adminEntry?.photoUrl,
          status: 'reserved_pending_video',
          idempotencyKey: `adm_${crypto.randomUUID()}`,
          isAdminReservation: true,
          env: activeEnv,
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        tellDb.insertReservation(rec);
        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'admin_reservation_created',
          'reservation',
          rec.reservationId,
          `Reserva privada admin creada para ${cycleId} · Turno #${segNum}`,
        );
        return rec;
      });
      if (identityAdapter.syncFirestoreReservation) {
        await identityAdapter.syncFirestoreReservation(reservation).catch(() => {});
      }
      res.json({ ok: true, reservation });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'No se pudo reservar el turno.' });
    }
  });

  app.patch('/api/creator/reservations/:reservationId', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const reservationId = String(req.params.reservationId || '').trim();
    const { cycleId, segmentNumber } = (req.body || {}) as {
      cycleId?: string;
      segmentNumber?: number;
    };
    const segNum = Number(segmentNumber);
    if (!cycleId || !isValidCycleId(cycleId) || !Number.isInteger(segNum) || segNum < 1 || segNum > TOTAL_DAILY_SEGMENTS) {
      res.status(400).json({ error: 'Nueva fecha o número de turno inválido.' });
      return;
    }
    const targetSlot = buildSlotDefinition(cycleId, segNum);
    if (targetSlot.endEpochMs <= Date.now()) {
      res.status(409).json({ error: 'No puedes reprogramar hacia un turno que ya finalizó.' });
      return;
    }

    try {
      const updated = tellDb.transaction(() => {
        const resv = tellDb.getReservationById(reservationId);
        if (!resv) throw new Error('Reserva no encontrada.');
        if (resv.status === 'cancelled' || resv.status === 'broadcasted' || resv.status === 'expired') {
          throw new Error('Esta reserva ya finalizó o fue cancelada.');
        }
        const collision = tellDb.db
          .prepare(
            "SELECT 1 FROM reservations WHERE cycle_id = ? AND segment_number = ? AND reservation_id != ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
          )
          .get(cycleId, segNum, reservationId);
        if (collision) {
          throw new Error(`El Turno #${segNum} del ${cycleId} ya está ocupado.`);
        }

        const nowIso = new Date().toISOString();
        resv.cycleId = cycleId;
        resv.segmentNumber = segNum;
        resv.blockNumber = targetSlot.blockNumber;
        resv.slotInBlock = 1;
        resv.updatedAt = nowIso;
        tellDb.updateReservation(resv);

        let updatedVid: ServerVideoRecord | undefined;
        if (resv.videoId) {
          const vid = tellDb.getVideoById(resv.videoId);
          if (vid) {
            vid.cycleId = cycleId;
            vid.segmentNumber = segNum;
            vid.blockNumber = targetSlot.blockNumber;
            vid.endEpochMs = targetSlot.endEpochMs;
            vid.scheduledDate = cycleId;
            vid.updatedAt = nowIso;
            tellDb.upsertVideo(vid);
            updatedVid = vid;
          }
        }

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'admin_reservation_rescheduled',
          'reservation',
          resv.reservationId,
          `Reprogramada a ${cycleId} · Turno #${segNum}`,
        );
        return { resv, updatedVid };
      });
      if (identityAdapter.syncFirestoreReservation) {
        await identityAdapter.syncFirestoreReservation(updated.resv).catch(() => {});
      }
      if (updated.updatedVid && identityAdapter.syncFirestoreVideoMetadata) {
        await identityAdapter
          .syncFirestoreVideoMetadata(
            updated.updatedVid,
            updated.updatedVid.storageProvider === 'supabase'
              ? supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket
              : undefined,
          )
          .catch(() => {});
      }
      res.json({ ok: true, reservation: updated.resv });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Error reprogramando reserva.' });
    }
  });

  // --- Admin VIDEOS PROGRAMADOS (Bank + Future Scheduling) ---
  app.get('/api/creator/scheduled-videos', requireAuth, requireAdmin, (_req, res) => {
    const videos = tellDb.getAdminScheduledVideos(2500).map((v) => enrichVideoPlayback(v, 7200, true));
    res.json({ ok: true, videos });
  });

  app.post('/api/creator/scheduled-videos', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const {
      videoId,
      title,
      mediaUrl,
      storagePath,
      storageProvider,
      supabasePath,
      mimeType,
      fileSizeBytes,
      durationSeconds,
      aspectWidth,
      aspectHeight,
      orientation,
      fileHash,
      p2pManifest,
      cycleId,
      segmentNumber,
    } = (req.body || {}) as {
      videoId?: string;
      title?: string;
      mediaUrl?: string;
      storagePath?: string;
      storageProvider?: 'supabase' | 'local';
      supabasePath?: string;
      mimeType?: string;
      fileSizeBytes?: number;
      durationSeconds?: number;
      aspectWidth?: number;
      aspectHeight?: number;
      orientation?: 'vertical' | 'horizontal' | 'square';
      fileHash?: string;
      p2pManifest?: unknown;
      cycleId?: string;
      segmentNumber?: number;
    };

    if (!title || !mediaUrl || !fileHash) {
      res.status(400).json({ error: 'Título, archivo de video y hash son obligatorios.' });
      return;
    }
    if (Number(fileSizeBytes || 0) > MAX_STORED_VIDEO_BYTES) {
      res.status(400).json({ error: 'El archivo de video excede el límite técnico máximo almacenado de 50 MB.' });
      return;
    }

    const assignSchedule = Boolean(cycleId && segmentNumber !== undefined && segmentNumber !== null && Number(segmentNumber) > 0);
    const cleanCycle = cycleId ? String(cycleId).trim() : '';
    const cleanSeg = Number(segmentNumber || 0);

    let targetSlot: ReturnType<typeof buildSlotDefinition> | null = null;
    if (assignSchedule) {
      if (!isValidCycleId(cleanCycle) || !Number.isInteger(cleanSeg) || cleanSeg < 1 || cleanSeg > TOTAL_DAILY_SEGMENTS) {
        res.status(400).json({ error: 'Fecha o turno asignado inválido (1-1437).' });
        return;
      }
      targetSlot = buildSlotDefinition(cleanCycle, cleanSeg);
      if (targetSlot.endEpochMs <= Date.now()) {
        res.status(409).json({ error: 'No puedes programar un video en un turno que ya finalizó.' });
        return;
      }
    }

    const cleanVideoId = videoId && /^[a-zA-Z0-9_-]{4,120}$/.test(videoId) ? videoId : `adm_vid_${crypto.randomUUID()}`;
    let extractedObjPath: string | undefined;
    if (mediaUrl.startsWith('/api/media/object')) {
      try {
        const parsed = new URL(`http://localhost${mediaUrl}`);
        const p = parsed.searchParams.get('path')?.replace(/^\/+/, '');
        if (p) extractedObjPath = p;
      } catch {
        // Ignore
      }
    }
    const effectiveSupabasePath =
      resolveCanonicalSupabasePath(supabasePath) || resolveCanonicalSupabasePath(extractedObjPath);
    const effectiveStoragePath =
      effectiveSupabasePath ||
      resolveCanonicalSupabasePath(storagePath) ||
      storagePath?.replace(/^\/+/, '') ||
      extractStoragePathFromUrl(mediaUrl, bucketName);

    const adminEntry = tellDb.getAuthByUid(authUser.uid);
    const nowIso = new Date().toISOString();
    const safeDur = Math.min(FREE_SEGMENT_DURATION_SECONDS, Math.max(1, Number(durationSeconds || 1)));
    const w = Number(aspectWidth || 1080);
    const h = Number(aspectHeight || 1920);

    try {
      const created = tellDb.transaction(() => {
        let reservationId = '';
        if (targetSlot) {
          const occupied = tellDb.db
            .prepare(
              "SELECT 1 FROM reservations WHERE cycle_id = ? AND segment_number = ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
            )
            .get(cleanCycle, cleanSeg);
          if (occupied) {
            throw new Error(`El Turno #${cleanSeg} del ${cleanCycle} ya está ocupado.`);
          }
          reservationId = `${cleanCycle}_adm_${cleanSeg}_${crypto.randomUUID().slice(0, 8)}`;
          const resv: ReservationRecord = {
            reservationId,
            cycleId: cleanCycle,
            blockNumber: targetSlot.blockNumber,
            segmentNumber: cleanSeg,
            slotInBlock: 1,
            segmentType: 'free',
            ownerId: authUser.uid,
            username: adminEntry?.username || 'telltv_admin',
            channelName: adminEntry?.channelName || 'TELL TV Oficial',
            photoUrl: adminEntry?.photoUrl,
            videoId: cleanVideoId,
            videoTitle: String(title).trim().slice(0, 140),
            mediaUrl: `/api/media/video/${encodeURIComponent(cleanVideoId)}`,
            durationSeconds: safeDur,
            aspectWidth: w,
            aspectHeight: h,
            orientation: orientation || (w === h ? 'square' : w > h ? 'horizontal' : 'vertical'),
            status: 'scheduled',
            idempotencyKey: `adm_vid_${cleanVideoId}`,
            isAdminReservation: true,
            env: activeEnv,
            createdAt: nowIso,
            updatedAt: nowIso,
          };
          tellDb.insertReservation(resv);
        }

        const boundAdminManifest = bindP2pManifestToVideo(p2pManifest, cleanVideoId, {
          mimeType: String(mimeType || 'video/mp4').slice(0, 64),
          durationSeconds: safeDur,
          fileHash: String(fileHash),
          fileSizeBytes: Number(fileSizeBytes || 0),
        });

        const vid: ServerVideoRecord = {
          videoId: cleanVideoId,
          ownerId: authUser.uid,
          username: adminEntry?.username || 'telltv_admin',
          channelName: adminEntry?.channelName || 'TELL TV Oficial',
          photoUrl: adminEntry?.photoUrl,
          title: String(title).trim().slice(0, 140),
          mediaUrl,
          storagePath: effectiveStoragePath,
          storageProvider:
            storageProvider === 'supabase' || Boolean(effectiveSupabasePath) ? 'supabase' : 'local',
          supabasePath: effectiveSupabasePath,
          mimeType: String(mimeType || 'video/mp4').slice(0, 64),
          fileSizeBytes: Number(fileSizeBytes || 0),
          durationSeconds: safeDur,
          aspectWidth: w,
          aspectHeight: h,
          orientation: orientation || (w === h ? 'square' : w > h ? 'horizontal' : 'vertical'),
          fileHash: String(fileHash),
          ...(boundAdminManifest ? { p2pManifestJson: JSON.stringify(boundAdminManifest) } : {}),
          segmentType: 'free',
          cycleId: targetSlot ? cleanCycle : '',
          segmentNumber: targetSlot ? cleanSeg : 0,
          blockNumber: targetSlot ? targetSlot.blockNumber : 0,
          endEpochMs: targetSlot ? targetSlot.endEpochMs : undefined,
          reservationId,
          isAdminManaged: true,
          scheduledDate: targetSlot ? cleanCycle : undefined,
          status: targetSlot ? 'scheduled' : 'saved',
          moderationDecision: 'clean',
          moderationConfidence: 1,
          moderationReasons: [],
          moderationSummary: targetSlot
            ? `Programado en ${cleanCycle} · Turno #${cleanSeg}`
            : 'Guardado en biblioteca privada de VIDEOS PROGRAMADOS.',
          createdAt: nowIso,
          updatedAt: nowIso,
        };
        tellDb.upsertVideo(vid);
        if (targetSlot) {
          tellDb.upsertCycleVideoStats({
            videoId: vid.videoId,
            cycleId: vid.cycleId,
            segmentNumber: vid.segmentNumber,
            ownerId: vid.ownerId,
            username: vid.username,
            channelName: vid.channelName,
            photoUrl: vid.photoUrl,
            title: vid.title,
            createdAt: vid.createdAt,
            updatedAt: vid.updatedAt,
          });
        }

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          targetSlot ? 'admin_video_scheduled' : 'admin_video_saved',
          'video',
          vid.videoId,
          targetSlot
            ? `Video programado (${vid.title}) para ${cleanCycle} · Turno #${cleanSeg}`
            : `Video guardado en biblioteca privada (${vid.title})`,
        );

        return vid;
      });

      if (identityAdapter.syncFirestoreVideoMetadata) {
        await identityAdapter
          .syncFirestoreVideoMetadata(
            created,
            created.storageProvider === 'supabase'
              ? supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket
              : undefined,
          )
          .catch(() => {});
      }
      if (created.reservationId && identityAdapter.syncFirestoreReservation) {
        const syncedResv = tellDb.getReservationById(created.reservationId);
        if (syncedResv) {
          await identityAdapter.syncFirestoreReservation(syncedResv).catch(() => {});
        }
      }

      res.json({ ok: true, video: enrichVideoPlayback(created, 7200, true) });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Error guardando video programado.' });
    }
  });

  app.patch('/api/creator/scheduled-videos/:videoId', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const videoId = String(req.params.videoId || '').trim();
    const existing = tellDb.getVideoById(videoId);
    if (!existing) {
      res.status(404).json({ error: 'Video no encontrado.' });
      return;
    }

    const {
      title,
      cycleId,
      segmentNumber,
      unassign,
      mediaUrl,
      storagePath,
      storageProvider,
      supabasePath,
      mimeType,
      fileSizeBytes,
      durationSeconds,
      aspectWidth,
      aspectHeight,
      orientation,
      fileHash,
      p2pManifest,
    } = (req.body || {}) as {
      title?: string;
      cycleId?: string;
      segmentNumber?: number;
      unassign?: boolean;
      mediaUrl?: string;
      storagePath?: string;
      storageProvider?: 'supabase' | 'local';
      supabasePath?: string;
      mimeType?: string;
      fileSizeBytes?: number;
      durationSeconds?: number;
      aspectWidth?: number;
      aspectHeight?: number;
      orientation?: 'vertical' | 'horizontal' | 'square';
      fileHash?: string;
      p2pManifest?: unknown;
    };

    const wantsMediaReplace = Boolean(mediaUrl && mediaUrl !== existing.mediaUrl);
    if (wantsMediaReplace && Number(fileSizeBytes || 0) > MAX_STORED_VIDEO_BYTES) {
      res.status(400).json({ error: 'El archivo de video excede el límite técnico máximo almacenado de 50 MB.' });
      return;
    }
    const wantsReschedule = Boolean(cycleId && Number(segmentNumber || 0) > 0);

    if (wantsReschedule) {
      if (
        !isValidCycleId(String(cycleId)) ||
        !Number.isInteger(Number(segmentNumber)) ||
        Number(segmentNumber) < 1 ||
        Number(segmentNumber) > TOTAL_DAILY_SEGMENTS
      ) {
        res.status(400).json({ error: 'Fecha o turno inválido (1-1437).' });
        return;
      }
      const nextSlot = buildSlotDefinition(String(cycleId), Number(segmentNumber));
      if (nextSlot.endEpochMs <= Date.now()) {
        res.status(409).json({ error: 'No se puede programar en un turno que ya finalizó.' });
        return;
      }
    }

    let oldMediaToDelete: { mediaUrl: string; storagePath?: string } | null = null;
    if (wantsMediaReplace && existing.mediaUrl) {
      oldMediaToDelete = {
        mediaUrl: existing.mediaUrl,
        storagePath:
          existing.supabasePath ||
          existing.storagePath ||
          extractStoragePathFromUrl(existing.mediaUrl, bucketName),
      };
    }

    let extractedObjPath: string | undefined;
    if (wantsMediaReplace && mediaUrl!.startsWith('/api/media/object')) {
      try {
        const parsed = new URL(`http://localhost${mediaUrl}`);
        const p = parsed.searchParams.get('path')?.replace(/^\/+/, '');
        if (p) extractedObjPath = p;
      } catch {
        // Ignore
      }
    }

    try {
      const updated = tellDb.transaction(() => {
        const nowIso = new Date().toISOString();
        const adminEntry = tellDb.getAuthByUid(authUser.uid);

        const nextTitle = title ? String(title).trim().slice(0, 140) : existing.title;
        let nextMediaUrl = existing.mediaUrl;
        let nextStoragePath = existing.storagePath;
        let nextSupabasePath = existing.supabasePath;
        let nextStorageProvider = existing.storageProvider;
        let nextMimeType = existing.mimeType;
        let nextSizeBytes = existing.fileSizeBytes;
        let nextDuration = existing.durationSeconds;
        let nextW = existing.aspectWidth;
        let nextH = existing.aspectHeight;
        let nextOrientation = existing.orientation;
        let nextHash = existing.fileHash;

        if (wantsMediaReplace && mediaUrl) {
          nextMediaUrl = mediaUrl;
          nextSupabasePath =
            resolveCanonicalSupabasePath(supabasePath) || resolveCanonicalSupabasePath(extractedObjPath);
          nextStoragePath =
            nextSupabasePath ||
            resolveCanonicalSupabasePath(storagePath) ||
            storagePath?.replace(/^\/+/, '') ||
            extractStoragePathFromUrl(mediaUrl, bucketName);
          nextStorageProvider =
            storageProvider === 'supabase' || Boolean(nextSupabasePath) ? 'supabase' : 'local';
          if (mimeType) nextMimeType = String(mimeType).slice(0, 64);
          if (fileSizeBytes) nextSizeBytes = Number(fileSizeBytes);
          if (durationSeconds) nextDuration = Math.min(FREE_SEGMENT_DURATION_SECONDS, Number(durationSeconds));
          if (aspectWidth) nextW = Number(aspectWidth);
          if (aspectHeight) nextH = Number(aspectHeight);
          if (orientation) nextOrientation = orientation;
          if (fileHash) nextHash = String(fileHash);
        }

        let nextCycle = existing.cycleId;
        let nextSeg = existing.segmentNumber;
        let nextBlock = existing.blockNumber;
        let nextEndMs = existing.endEpochMs;
        let nextResvId = existing.reservationId;
        let nextStatus = existing.status;
        let nextScheduledDate = existing.scheduledDate;

        if (unassign) {
          if (existing.reservationId) {
            const oldResv = tellDb.getReservationById(existing.reservationId);
            if (oldResv && oldResv.status !== 'cancelled' && oldResv.status !== 'broadcasted') {
              oldResv.status = 'cancelled';
              oldResv.videoId = undefined;
              oldResv.mediaUrl = undefined;
              oldResv.updatedAt = nowIso;
              tellDb.updateReservation(oldResv);
            }
          }
          nextCycle = '';
          nextSeg = 0;
          nextBlock = 0;
          nextEndMs = undefined;
          nextResvId = '';
          nextScheduledDate = undefined;
          nextStatus = 'saved';
        } else if (wantsReschedule) {
          const cleanCycle = String(cycleId);
          const cleanSeg = Number(segmentNumber);
          const targetSlot = buildSlotDefinition(cleanCycle, cleanSeg);

          const collision = tellDb.db
            .prepare(
              "SELECT reservation_id FROM reservations WHERE cycle_id = ? AND segment_number = ? AND reservation_id != ? AND status NOT IN ('cancelled', 'rejected', 'expired') LIMIT 1",
            )
            .get(cleanCycle, cleanSeg, existing.reservationId || '__none__');
          if (collision) {
            throw new Error(`El Turno #${cleanSeg} del ${cleanCycle} ya está ocupado.`);
          }

          if (existing.reservationId) {
            const oldResv = tellDb.getReservationById(existing.reservationId);
            if (oldResv && oldResv.status !== 'cancelled' && oldResv.status !== 'broadcasted') {
              oldResv.cycleId = cleanCycle;
              oldResv.segmentNumber = cleanSeg;
              oldResv.blockNumber = targetSlot.blockNumber;
              oldResv.slotInBlock = 1;
              oldResv.videoId = existing.videoId;
              oldResv.videoTitle = nextTitle;
              oldResv.mediaUrl = `/api/media/video/${encodeURIComponent(existing.videoId)}`;
              oldResv.durationSeconds = nextDuration;
              oldResv.aspectWidth = nextW;
              oldResv.aspectHeight = nextH;
              oldResv.orientation = nextOrientation;
              oldResv.status = 'scheduled';
              oldResv.updatedAt = nowIso;
              tellDb.updateReservation(oldResv);
              nextResvId = oldResv.reservationId;
            } else {
              nextResvId = '';
            }
          }

          if (!nextResvId) {
            nextResvId = `${cleanCycle}_adm_${cleanSeg}_${crypto.randomUUID().slice(0, 8)}`;
            tellDb.insertReservation({
              reservationId: nextResvId,
              cycleId: cleanCycle,
              blockNumber: targetSlot.blockNumber,
              segmentNumber: cleanSeg,
              slotInBlock: 1,
              segmentType: 'free',
              ownerId: authUser.uid,
              username: adminEntry?.username || existing.username,
              channelName: adminEntry?.channelName || existing.channelName,
              photoUrl: adminEntry?.photoUrl || existing.photoUrl,
              videoId: existing.videoId,
              videoTitle: nextTitle,
              mediaUrl: `/api/media/video/${encodeURIComponent(existing.videoId)}`,
              durationSeconds: nextDuration,
              aspectWidth: nextW,
              aspectHeight: nextH,
              orientation: nextOrientation,
              status: 'scheduled',
              idempotencyKey: `adm_resch_${existing.videoId}_${Date.now()}`,
              isAdminReservation: true,
              env: activeEnv,
              createdAt: nowIso,
              updatedAt: nowIso,
            });
          }

          nextCycle = cleanCycle;
          nextSeg = cleanSeg;
          nextBlock = targetSlot.blockNumber;
          nextEndMs = targetSlot.endEpochMs;
          nextScheduledDate = cleanCycle;
          nextStatus = 'scheduled';
        } else if (existing.reservationId) {
          const curResv = tellDb.getReservationById(existing.reservationId);
          if (curResv && curResv.status !== 'cancelled' && curResv.status !== 'broadcasted') {
            curResv.videoTitle = nextTitle;
            curResv.durationSeconds = nextDuration;
            curResv.aspectWidth = nextW;
            curResv.aspectHeight = nextH;
            curResv.orientation = nextOrientation;
            curResv.updatedAt = nowIso;
            tellDb.updateReservation(curResv);
          }
        }

        const nextBoundManifest = wantsMediaReplace
          ? bindP2pManifestToVideo(p2pManifest, existing.videoId, {
              mimeType: nextMimeType,
              durationSeconds: nextDuration,
              fileHash: nextHash,
              fileSizeBytes: nextSizeBytes,
            })
          : null;

        const nextVid: ServerVideoRecord = {
          ...existing,
          title: nextTitle,
          mediaUrl: nextMediaUrl,
          storagePath: nextStoragePath,
          storageProvider: nextStorageProvider,
          supabasePath: nextSupabasePath,
          mimeType: nextMimeType,
          fileSizeBytes: nextSizeBytes,
          durationSeconds: nextDuration,
          aspectWidth: nextW,
          aspectHeight: nextH,
          orientation: nextOrientation,
          fileHash: nextHash,
          ...(wantsMediaReplace
            ? { p2pManifestJson: nextBoundManifest ? JSON.stringify(nextBoundManifest) : undefined }
            : {}),
          cycleId: nextCycle,
          segmentNumber: nextSeg,
          blockNumber: nextBlock,
          endEpochMs: nextEndMs,
          reservationId: nextResvId,
          isAdminManaged: true,
          scheduledDate: nextScheduledDate,
          status: nextStatus,
          updatedAt: nowIso,
        };
        tellDb.upsertVideo(nextVid, { clearP2pManifest: wantsMediaReplace });
        if (nextVid.cycleId && nextVid.segmentNumber > 0) {
          tellDb.upsertCycleVideoStats({
            videoId: nextVid.videoId,
            cycleId: nextVid.cycleId,
            segmentNumber: nextVid.segmentNumber,
            ownerId: nextVid.ownerId,
            username: nextVid.username,
            channelName: nextVid.channelName,
            photoUrl: nextVid.photoUrl,
            title: nextVid.title,
            createdAt: nextVid.createdAt,
            updatedAt: nextVid.updatedAt,
          });
        }

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'admin_video_updated',
          'video',
          nextVid.videoId,
          `Video actualizado (${nextVid.title}) -> ${nextVid.status}${nextCycle ? ` (${nextCycle} #${nextSeg})` : ''}`,
        );
        return nextVid;
      });

      if (oldMediaToDelete) {
        await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
          videoId: `replaced_${videoId}_${Date.now()}`,
          ownerId: authUser.uid,
          mediaUrl: oldMediaToDelete.mediaUrl,
          storagePath: oldMediaToDelete.storagePath,
          reason: 'orphan_detected',
        });
      }

      if (identityAdapter.syncFirestoreVideoMetadata) {
        await identityAdapter
          .syncFirestoreVideoMetadata(
            updated,
            updated.storageProvider === 'supabase'
              ? supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket
              : undefined,
          )
          .catch(() => {});
      }
      if (updated.reservationId && identityAdapter.syncFirestoreReservation) {
        const syncedResv = tellDb.getReservationById(updated.reservationId);
        if (syncedResv) {
          await identityAdapter.syncFirestoreReservation(syncedResv).catch(() => {});
        }
      }

      res.json({ ok: true, video: enrichVideoPlayback(updated, 7200, true) });
    } catch (err) {
      res.status(409).json({ error: err instanceof Error ? err.message : 'Error actualizando video programado.' });
    }
  });

  app.delete('/api/creator/scheduled-videos/:videoId', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const videoId = String(req.params.videoId || '').trim();
    p2pSignaling.closeRoom(videoId, 'admin_deleted');
    const existing = tellDb.getVideoById(videoId);
    if (!existing) {
      res.status(404).json({ error: 'Video no encontrado.' });
      return;
    }

    const storageTarget =
      existing.supabasePath ||
      existing.storagePath ||
      extractStoragePathFromUrl(existing.mediaUrl, bucketName);
    const hasMedia = Boolean(existing.mediaUrl || storageTarget);

    tellDb.transaction(() => {
      if (existing.reservationId) {
        const resv = tellDb.getReservationById(existing.reservationId);
        if (resv && resv.status !== 'cancelled' && resv.status !== 'broadcasted') {
          resv.status = 'cancelled';
          resv.videoId = undefined;
          resv.mediaUrl = undefined;
          resv.updatedAt = new Date().toISOString();
          tellDb.updateReservation(resv);
        }
      }

      if (hasMedia) {
        tellDb.upsertVideo({
          ...existing,
          status: 'cancelled',
          updatedAt: new Date().toISOString(),
        });
      } else {
        tellDb.deleteVideoById(existing.videoId);
      }

      tellDb.appendActivityLog(
        authUser.uid,
        authUser.email,
        'admin_video_deleted',
        'video',
        existing.videoId,
        `Video eliminado desde VIDEOS PROGRAMADOS (${existing.title})`,
      );
    });

    let verifiedDeleted = true;
    if (hasMedia) {
      const outcome = await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
        videoId: existing.videoId,
        reservationId: existing.reservationId,
        ownerId: existing.ownerId,
        mediaUrl: existing.mediaUrl || '',
        storagePath: storageTarget,
        reason: 'reservation_cancelled',
      });
      verifiedDeleted = outcome.verifiedDeleted;
    }

    if (identityAdapter.markFirestoreVideoBroadcastedOrDeleted) {
      await identityAdapter
        .markFirestoreVideoBroadcastedOrDeleted({
          videoId: existing.videoId,
          reservationId: existing.reservationId || undefined,
          cycleId: existing.cycleId || undefined,
          segmentNumber: existing.segmentNumber || undefined,
          mode: 'delete',
        })
        .catch(() => {});
    }

    res.json({ ok: true, videoId: existing.videoId, verifiedDeleted });
  });

  app.get('/api/creator/deletions', requireAuth, requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      metrics: tellDb.getStorageCleanupMetrics(),
      queue: tellDb.getVideoDeletionQueue(200),
      logs: tellDb.getVideoDeletionLogs(200),
      systemQueue: tellDb.getSystemDeletionQueue(200),
      deletedAccounts: tellDb.getDeletedAccounts(100),
    });
  });

  app.get('/api/creator/storage-metrics', requireAuth, requireAdmin, (_req, res) => {
    res.json({
      ok: true,
      metrics: tellDb.getStorageCleanupMetrics(),
      queue: tellDb.getVideoDeletionQueue(200),
      logs: tellDb.getVideoDeletionLogs(200),
    });
  });

  app.post('/api/creator/deletions/run', requireAuth, requireAdmin, async (_req, res) => {
    const summary = await runCleanupSweep({ scanStorageOrphans: true, runRetention: true });
    res.json({
      ok: true,
      summary,
      metrics: tellDb.getStorageCleanupMetrics(),
      queue: tellDb.getVideoDeletionQueue(100),
      systemQueue: tellDb.getSystemDeletionQueue(100),
      deletedAccounts: tellDb.getDeletedAccounts(100),
    });
  });

  app.post('/api/creator/retention/run', requireAuth, requireAdmin, async (_req, res) => {
    const summary = await runCleanupSweep({ scanStorageOrphans: true, runRetention: true });
    res.json({
      ok: true,
      summary,
    });
  });

  app.get('/api/creator/upload-traces', requireAuth, requireAdmin, (req, res) => {
    const traceFilter = String(req.query.traceId || '').trim();
    const limit = Math.min(350, Math.max(1, Number(req.query.limit || 120)));
    const filtered = traceFilter
      ? uploadTraceBuffer.filter((e) => e.traceId === traceFilter)
      : uploadTraceBuffer;
    res.json({
      ok: true,
      totalBuffered: uploadTraceBuffer.length,
      traces: filtered.slice(-limit),
    });
  });

  app.get('/api/creator/avatar-traces', requireAuth, requireAdmin, (req, res) => {
    const uidFilter = String(req.query.uid || '').trim();
    const limit = Math.min(200, Math.max(1, Number(req.query.limit || 80)));
    const filtered = uidFilter
      ? avatarTraceBuffer.filter((e) => e.uid === uidFilter)
      : avatarTraceBuffer;
    res.json({
      ok: true,
      count: filtered.length,
      traces: filtered.slice(-limit),
    });
  });

  app.get('/api/creator/avatars/status', requireAuth, requireAdmin, async (_req, res) => {
    const { adapter: avatarAdapter, inspection } = await resolveAvatarBucketAdapter(true);
    const activeEntries = tellDb.getAllAuthEntries().filter((a) => a.status !== 'deleted');

    let supabaseCount = 0;
    let localOnlyCount = 0;
    let externalOAuthCount = 0;
    let noneCount = 0;

    const users = activeEntries.map((entry) => {
      const hasSupabaseAvatar = Boolean(
        entry.photoStoragePath && entry.photoStoragePath.startsWith('avatars/'),
      );
      const hasLocalOnly = Boolean(
        !hasSupabaseAvatar && entry.photoUrl && entry.photoUrl.startsWith('/api/media/'),
      );
      const hasExternalOAuth = Boolean(
        !hasSupabaseAvatar && entry.photoUrl && isExternalOAuthAvatarUrl(entry.photoUrl),
      );
      let state: 'supabase' | 'local_only' | 'external_oauth' | 'none' = 'none';
      if (hasSupabaseAvatar) {
        state = 'supabase';
        supabaseCount += 1;
      } else if (hasLocalOnly) {
        state = 'local_only';
        localOnlyCount += 1;
      } else if (hasExternalOAuth) {
        state = 'external_oauth';
        externalOAuthCount += 1;
      } else {
        noneCount += 1;
      }
      return {
        uid: entry.uid,
        username: entry.username,
        state,
        photoBucket: entry.photoBucket || null,
        hasStoragePath: hasSupabaseAvatar,
      };
    });

    res.json({
      ok: true,
      videoBucket: supabaseAdapter?.bucketName || DEFAULT_SUPABASE_BUCKET,
      avatarBucket: {
        configuredName: inspection.configuredName,
        exists: inspection.exists,
        bucketId: inspection.bucketId,
        bucketName: inspection.bucketName,
        isPrivate: inspection.isPrivate,
        availableBuckets: inspection.availableBuckets,
        readyForUpload: Boolean(avatarAdapter && inspection.exists),
        error: inspection.error || null,
      },
      summary: {
        totalActiveUsers: activeEntries.length,
        supabaseCount,
        localOnlyCount,
        externalOAuthCount,
        noneCount,
        recoverableCount: localOnlyCount,
      },
      users: users.slice(0, 200),
    });
  });

  app.post('/api/creator/avatars/migrate', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const body = (req.body || {}) as { includeOAuth?: boolean; dryRun?: boolean };
    const includeOAuth = Boolean(body.includeOAuth);
    const dryRun = Boolean(body.dryRun);
    const { adapter: avatarAdapter, inspection } = await resolveAvatarBucketAdapter(true);

    if (!avatarAdapter || !inspection.exists) {
      res.status(424).json({
        code: 'AVATAR_BUCKET_NOT_FOUND',
        bucket: inspection.configuredName,
        availableBuckets: inspection.availableBuckets,
        error:
          inspection.error ||
          `El bucket de perfiles "${inspection.configuredName}" no existe en Supabase Storage. No se modificó ningún registro ni se usará el bucket de videos.`,
      });
      return;
    }

    if (supabaseAdapter && avatarAdapter.bucketName.toLowerCase() === supabaseAdapter.bucketName.toLowerCase()) {
      res.status(409).json({
        error: `Aislamiento bloqueado: el bucket de perfiles no puede coincidir con ${supabaseAdapter.bucketName}.`,
      });
      return;
    }

    const activeEntries = tellDb.getAllAuthEntries().filter((a) => a.status !== 'deleted');
    const results: Array<{
      uid: string;
      username: string;
      action: 'migrated' | 'already_supabase' | 'preserved_oauth' | 'skipped_no_bytes' | 'failed';
      storagePath?: string;
      reason?: string;
    }> = [];

    for (const entry of activeEntries) {
      if (entry.photoStoragePath && entry.photoStoragePath.startsWith('avatars/')) {
        try {
          const existsInBucket = await avatarAdapter.objectExists(entry.photoStoragePath);
          if (existsInBucket) {
            results.push({
              uid: entry.uid,
              username: entry.username,
              action: 'already_supabase',
              storagePath: entry.photoStoragePath,
            });
            continue;
          }
        } catch {
          // Proceed to attempt recovery from SQLite/local blob below
        }
      }

      if (!entry.photoUrl) {
        continue;
      }

      let sourceBytes: Buffer | null = null;
      let sourceExt: '.jpg' | '.png' | '.webp' | null = null;

      if (entry.photoUrl.startsWith('/api/media/')) {
        const localPath = resolveLocalMediaPath(uploadsDir, entry.photoUrl);
        if (localPath && fs.existsSync(localPath)) {
          sourceBytes = fs.readFileSync(localPath);
        } else if (localPath) {
          const blob = tellDb.getAvatarBlob(path.basename(localPath));
          if (blob && blob.data.length > 0) sourceBytes = blob.data;
        }
        if (!sourceBytes) {
          const latestUserBlob = tellDb.getAvatarBlobsByUid(entry.uid)[0];
          if (latestUserBlob && latestUserBlob.data.length > 0) sourceBytes = latestUserBlob.data;
        }
      } else if (isExternalOAuthAvatarUrl(entry.photoUrl)) {
        if (!includeOAuth || !isAllowedGoogleAvatarUrl(entry.photoUrl)) {
          results.push({
            uid: entry.uid,
            username: entry.username,
            action: 'preserved_oauth',
            reason: includeOAuth ? 'URL externa fuera de lista permitida Google OAuth' : 'URL externa OAuth preservada',
          });
          continue;
        }
        try {
          const extResp = await fetch(entry.photoUrl, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(8_000),
          });
          if (!extResp.ok) {
            throw new Error(`HTTP ${extResp.status}`);
          }
          const ab = await extResp.arrayBuffer();
          if (ab.byteLength > 0 && ab.byteLength <= MAX_AVATAR_RAW_BYTES) {
            sourceBytes = Buffer.from(ab);
          }
        } catch (extErr) {
          results.push({
            uid: entry.uid,
            username: entry.username,
            action: 'preserved_oauth',
            reason: `URL OAuth preservada sin cambios (${extErr instanceof Error ? extErr.message : 'fetch fallido'})`,
          });
          continue;
        }
      }

      if (!sourceBytes || sourceBytes.length === 0) {
        results.push({
          uid: entry.uid,
          username: entry.username,
          action: 'skipped_no_bytes',
          reason: 'No hay archivo local ni blob en SQLite para migrar.',
        });
        continue;
      }

      sourceExt = detectBufferMagicExtension(sourceBytes);
      if (!sourceExt) {
        results.push({
          uid: entry.uid,
          username: entry.username,
          action: 'failed',
          reason: 'El archivo recuperado no tiene firma válida JPG/PNG/WebP.',
        });
        continue;
      }

      if (dryRun) {
        results.push({
          uid: entry.uid,
          username: entry.username,
          action: 'migrated',
          reason: 'dry_run',
        });
        continue;
      }

      const tempInputPath = path.resolve(partialsDir, `mig_${Date.now()}_${crypto.randomUUID()}${sourceExt}`);
      let optCleanup: string[] = [];
      try {
        fs.writeFileSync(tempInputPath, sourceBytes);
        const opt = await optimizeProfileAvatarImage(tempInputPath, partialsDir, sourceExt);
        optCleanup = opt.cleanupPaths;
        const optBytes = fs.readFileSync(opt.outputPath);
        const optHash = await computeBufferSha256(optBytes);
        const safeUid = sanitizeStoragePathSegment(entry.uid, 'user');
        const newFileName = `mig_${Date.now()}_${crypto.randomUUID()}${opt.ext}`;
        const targetPath = `avatars/${safeUid}/${newFileName}`;

        const uploaded = await avatarAdapter.uploadBuffer(optBytes, targetPath, opt.mimeType);
        const confirmed = await avatarAdapter.objectExists(uploaded.path);
        if (!confirmed) {
          throw new Error('No se pudo confirmar la copia migrada en Supabase Storage.');
        }

        const newMediaUrl = `/api/media/${encodeURIComponent(newFileName)}`;
        const localCacheDest = path.resolve(uploadsDir, newFileName);
        atomicWriteBufferSync(localCacheDest, optBytes);

        tellDb.transaction(() => {
          tellDb.upsertAvatarBlob({
            fileName: newFileName,
            uid: entry.uid,
            mimeType: opt.mimeType,
            data: optBytes,
            storagePath: uploaded.path,
            bucketName: avatarAdapter.bucketName,
            fileHash: optHash,
          });
          tellDb.updateUserPhoto(entry.uid, {
            photoUrl: newMediaUrl,
            photoStoragePath: uploaded.path,
            photoBucket: avatarAdapter.bucketName,
          });
          tellDb.db
            .prepare('UPDATE reservations SET photo_url = ? WHERE owner_id = ?')
            .run(newMediaUrl, entry.uid);
          tellDb.db
            .prepare('UPDATE videos SET photo_url = ? WHERE owner_id = ?')
            .run(newMediaUrl, entry.uid);
          tellDb.db
            .prepare('UPDATE comments SET author_photo_url = ? WHERE author_id = ?')
            .run(newMediaUrl, entry.uid);
        });

        if (identityAdapter.syncFirestoreUserPhoto) {
          await identityAdapter.syncFirestoreUserPhoto(entry.uid, newMediaUrl).catch(() => {});
        }

        recordAvatarTrace({
          traceId: `av_mig_${Date.now().toString(36)}`,
          event: 'avatar_migration',
          uid: entry.uid,
          bucket: avatarAdapter.bucketName,
          objectPath: uploaded.path,
          storageProvider: 'supabase',
          confirmed: true,
        });

        results.push({
          uid: entry.uid,
          username: entry.username,
          action: 'migrated',
          storagePath: uploaded.path,
        });
      } catch (migErr) {
        results.push({
          uid: entry.uid,
          username: entry.username,
          action: 'failed',
          reason: migErr instanceof Error ? migErr.message.slice(0, 180) : 'Error migrando fotografía',
        });
      } finally {
        if (fs.existsSync(tempInputPath)) {
          try {
            fs.unlinkSync(tempInputPath);
          } catch {
            // Ignore cleanup error
          }
        }
        for (const p of optCleanup) {
          if (fs.existsSync(p)) {
            try {
              fs.unlinkSync(p);
            } catch {
              // Ignore cleanup error
            }
          }
        }
      }
    }

    tellDb.appendActivityLog(
      req.authUser!.uid,
      req.authUser!.email,
      'avatar_migration_executed',
      'system',
      avatarAdapter.bucketName,
      `Migración segura de fotografías hacia "${avatarAdapter.bucketName}": migradas=${results.filter((r) => r.action === 'migrated').length}, fallidas=${results.filter((r) => r.action === 'failed').length}`,
    );

    res.json({
      ok: true,
      dryRun,
      bucket: avatarAdapter.bucketName,
      migratedCount: results.filter((r) => r.action === 'migrated').length,
      alreadySupabaseCount: results.filter((r) => r.action === 'already_supabase').length,
      preservedOAuthCount: results.filter((r) => r.action === 'preserved_oauth').length,
      skippedCount: results.filter((r) => r.action === 'skipped_no_bytes').length,
      failedCount: results.filter((r) => r.action === 'failed').length,
      results,
    });
  });

  app.get('/api/creator/diagnostics', requireAuth, requireAdmin, async (req, res) => {
    const probeExternal = req.query.probeExternal === 'true';
    const { adapter: resolvedAvatarAdapter } = await resolveAvatarBucketAdapter(probeExternal);
    const diagStorageAdapter =
      resolvedAvatarAdapter !== storageAdapter.avatarSupabaseAdapter
        ? new CompositeStorageAdapter(baseFirebaseAdapter, supabaseAdapter, resolvedAvatarAdapter)
        : storageAdapter;
    const report = await runSystemDiagnostics(
      tellDb,
      diagStorageAdapter,
      identityAdapter,
      uploadsDir,
      bucketName,
      {
        probeExternal,
        webhookSecretConfigured: Boolean(
          options.webhookSecretOverride || process.env.RECURRENTE_WEBHOOK_SECRET,
        ),
      },
    );
    res.json({ ok: true, report });
  });

  app.post('/api/creator/diagnostics/repair', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const probeExternal = Boolean((req.body as { probeExternal?: boolean } | undefined)?.probeExternal);
    const { adapter: resolvedAvatarAdapter } = await resolveAvatarBucketAdapter(probeExternal);
    const repairStorageAdapter =
      resolvedAvatarAdapter !== storageAdapter.avatarSupabaseAdapter
        ? new CompositeStorageAdapter(baseFirebaseAdapter, supabaseAdapter, resolvedAvatarAdapter)
        : storageAdapter;
    const repair = await runSafeAutoRepairs(
      tellDb,
      repairStorageAdapter,
      identityAdapter,
      uploadsDir,
      bucketName,
      {
        actorUid: authUser.uid,
        actorEmail: authUser.email,
        scanStorageOrphans: true,
        probeExternal,
        webhookSecretConfigured: Boolean(
          options.webhookSecretOverride || process.env.RECURRENTE_WEBHOOK_SECRET,
        ),
      },
    );
    res.json({ ok: true, repair });
  });

  app.post('/api/creator/comments/reports/:reportId/resolve', requireAuth, requireAdmin, (_req: AuthenticatedRequest, res) => {
    res.status(410).json({
      code: 'FEATURE_DISABLED',
      error: 'Los comentarios han sido desactivados.',
    });
  });

  app.post('/api/creator/videos/:videoId/review', requireAuth, requireAdmin, async (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const videoId = String(req.params.videoId || '');
    const { action, rejectionReason } = req.body as {
      action?: 'approve' | 'reject';
      rejectionReason?: string;
    };

    if (action !== 'approve' && action !== 'reject') {
      res.status(400).json({ error: 'Acción inválida (usa approve o reject).' });
      return;
    }
    if (action === 'reject' && (!rejectionReason || rejectionReason.trim().length < 4)) {
      res.status(400).json({ error: 'Debes registrar el motivo del rechazo.' });
      return;
    }

    try {
      const updated = tellDb.transaction(() => {
        const video = tellDb.getVideoById(videoId);
        if (!video) throw new Error('Video no encontrado.');
        const nowIso = new Date().toISOString();

        video.status = action === 'approve' ? 'scheduled' : 'rejected';
        video.reviewedBy = authUser.email;
        video.reviewedAt = nowIso;
        video.updatedAt = nowIso;
        if (action === 'reject') {
          video.rejectionReason = String(rejectionReason).trim().slice(0, 400);
          video.moderationDecision = 'rejected';
        } else {
          video.rejectionReason = undefined;
          video.moderationDecision = 'clean';
        }
        tellDb.upsertVideo(video);

        const resv = tellDb.getReservationById(video.reservationId);
        if (resv) {
          resv.status = action === 'approve' ? 'scheduled' : 'rejected';
          if (action === 'reject') {
            resv.mediaUrl = undefined;
            resv.videoId = undefined;
          }
          resv.updatedAt = nowIso;
          tellDb.updateReservation(resv);

          if (action === 'reject') {
            const slot = buildSlotDefinition(resv.cycleId, resv.segmentNumber);
            const walletEnv = resv.env || activeEnv;
            if (
              slot.startEpochMs > Date.now() &&
              tellDb.hasLedgerReference(resv.reservationId, 'reservation_debit') &&
              !tellDb.hasLedgerReference(resv.reservationId, 'reservation_refund')
            ) {
              const wallet = tellDb.getOrCreateWallet(resv.ownerId, walletEnv);
              wallet.balance += 1;
              if (walletEnv === 'live') wallet.liveBalance = wallet.balance;
              else wallet.sandboxBalance = wallet.balance;
              wallet.totalRefunded += 1;
              wallet.updatedAt = nowIso;
              tellDb.saveWallet(wallet, walletEnv);
              tellDb.insertLedger({
                id: `led_refund_${resv.reservationId}`,
                uid: resv.ownerId,
                type: 'reservation_refund',
                delta: 1,
                balanceAfter: wallet.balance,
                referenceId: resv.reservationId,
                reason: `Devolución por rechazo en moderación (${video.rejectionReason})`,
                actorUid: authUser.uid,
                env: walletEnv,
                createdAt: nowIso,
              });
            }
          }
        }

        tellDb.insertModerationLog({
          id: `mod_${crypto.randomUUID()}`,
          videoId: video.videoId,
          ownerId: video.ownerId,
          username: video.username,
          title: video.title,
          source: 'human_creator',
          decision: action === 'approve' ? 'approved' : 'rejected',
          summary:
            action === 'approve'
              ? `Aprobado y programado en Turno #${video.segmentNumber} (${video.cycleId})`
              : `Rechazado: ${video.rejectionReason}`,
          actorUid: authUser.uid,
          actorEmail: authUser.email,
          createdAt: nowIso,
        });

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          action === 'approve' ? 'video_approved' : 'video_rejected',
          'video',
          video.videoId,
          action === 'approve'
            ? `Aprobado para Turno #${video.segmentNumber}`
            : `Rechazado: ${video.rejectionReason}`,
        );

        return video;
      });

      if (action === 'reject') {
        await enqueueAndProcessDeletion(tellDb, storageAdapter, uploadsDir, bucketName, {
          videoId: updated.videoId,
          reservationId: updated.reservationId,
          ownerId: updated.ownerId,
          mediaUrl: updated.mediaUrl,
          storagePath: updated.storagePath || extractStoragePathFromUrl(updated.mediaUrl, bucketName),
          reason: 'moderation_rejected',
        });
        if (identityAdapter.markFirestoreVideoBroadcastedOrDeleted) {
          await identityAdapter
            .markFirestoreVideoBroadcastedOrDeleted({
              videoId: updated.videoId,
              reservationId: updated.reservationId,
              cycleId: updated.cycleId,
              segmentNumber: updated.segmentNumber,
              mode: 'delete',
            })
            .catch(() => {});
        }
      } else {
        if (identityAdapter.syncFirestoreVideoMetadata) {
          await identityAdapter
            .syncFirestoreVideoMetadata(
              updated,
              updated.storageProvider === 'supabase'
                ? supabaseAdapter?.bucketName || getSupabaseEnvConfigStatus().bucket
                : undefined,
            )
            .catch(() => {});
        }
        const syncedResv = updated.reservationId ? tellDb.getReservationById(updated.reservationId) : null;
        if (syncedResv && identityAdapter.syncFirestoreReservation) {
          await identityAdapter.syncFirestoreReservation(syncedResv).catch(() => {});
        }
      }

      res.json({ ok: true, video: updated });
    } catch (err) {
      res.status(404).json({ error: err instanceof Error ? err.message : 'Error revisando video.' });
    }
  });

  app.post('/api/creator/tokens/override', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const { uid, tokenDelta, reason } = req.body as {
      uid?: string;
      tokenDelta?: number;
      reason?: string;
    };

    if (!uid || !reason || reason.trim().length < 4 || typeof tokenDelta !== 'number' || tokenDelta === 0) {
      res.status(400).json({ error: 'Usuario, ajuste distinto de 0 y motivo de auditoría son obligatorios.' });
      return;
    }

    try {
      const wallet = tellDb.transaction(() => {
        const w = tellDb.getOrCreateWallet(uid, activeEnv);
        const nowIso = new Date().toISOString();
        const nextBalance = w.balance + tokenDelta;
        if (nextBalance < 0) {
          throw new Error('Operación rechazada: no se permiten saldos negativos.');
        }
        w.balance = nextBalance;
        if (activeEnv === 'live') w.liveBalance = nextBalance;
        else w.sandboxBalance = nextBalance;
        w.updatedAt = nowIso;
        tellDb.saveWallet(w, activeEnv);

        tellDb.insertLedger({
          id: `led_${crypto.randomUUID()}`,
          uid,
          type: 'admin_adjustment',
          delta: tokenDelta,
          balanceAfter: w.balance,
          referenceId: `adm_${Date.now()}`,
          reason: `Ajuste administrativo [${activeEnv}]: ${reason.trim()}`,
          actorUid: authUser.uid,
          env: activeEnv,
          createdAt: nowIso,
        });

        tellDb.appendActivityLog(
          authUser.uid,
          authUser.email,
          'admin_token_adjustment',
          'wallet',
          uid,
          `Delta [${activeEnv}] ${tokenDelta > 0 ? `+${tokenDelta}` : tokenDelta} tokens — ${reason}`,
        );
        return w;
      });
      res.json({ ok: true, wallet });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : 'Error aplicando ajuste.' });
    }
  });

  app.post('/api/creator/users/:uid/status', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const targetUid = String(req.params.uid || '');
    const { status } = req.body as { status?: 'active' | 'suspended' };
    if (status !== 'active' && status !== 'suspended') {
      res.status(400).json({ error: 'Estado inválido.' });
      return;
    }

    tellDb.transaction(() => {
      tellDb.db
        .prepare('UPDATE auth_index SET status = ?, updated_at = ? WHERE uid = ?')
        .run(status, new Date().toISOString(), targetUid);
      tellDb.appendActivityLog(
        authUser.uid,
        authUser.email,
        'user_status_changed',
        'user',
        targetUid,
        `Estado de cuenta actualizado a ${status}`,
      );
    });
    res.json({ ok: true });
  });

  app.post('/api/creator/incidents', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const { title, category, severity, description } = req.body as {
      title?: string;
      category?: IncidentRecord['category'];
      severity?: IncidentRecord['severity'];
      description?: string;
    };

    if (!title || !description) {
      res.status(400).json({ error: 'Título y descripción son obligatorios.' });
      return;
    }

    const nowIso = new Date().toISOString();
    const incident: IncidentRecord = {
      id: `inc_${crypto.randomUUID()}`,
      title: String(title).trim().slice(0, 140),
      category: category || 'system',
      severity: severity || 'medium',
      status: 'open',
      description: String(description).trim().slice(0, 600),
      createdBy: authUser.email,
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    tellDb.transaction(() => {
      tellDb.insertIncident(incident);
      tellDb.appendActivityLog(authUser.uid, authUser.email, 'incident_created', 'incident', incident.id, incident.title);
    });
    res.json({ ok: true, incident });
  });

  app.patch('/api/creator/incidents/:id', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const id = String(req.params.id || '');
    const { status } = req.body as { status?: IncidentRecord['status'] };
    if (status !== 'open' && status !== 'investigating' && status !== 'resolved') {
      res.status(400).json({ error: 'Estado inválido.' });
      return;
    }

    const updated = tellDb.transaction(() => {
      const existing = tellDb.db.prepare('SELECT * FROM incidents WHERE id = ?').get(id) as
        | { id: string }
        | undefined;
      if (!existing) return null;
      const nowIso = new Date().toISOString();
      tellDb.db
        .prepare(
          `UPDATE incidents
           SET status = ?, updated_at = ?, resolved_by = CASE WHEN ? = 'resolved' THEN ? ELSE resolved_by END,
               resolved_at = CASE WHEN ? = 'resolved' THEN ? ELSE resolved_at END
           WHERE id = ?`,
        )
        .run(status, nowIso, status, authUser.email, status, nowIso, id);
      tellDb.appendActivityLog(authUser.uid, authUser.email, 'incident_updated', 'incident', id, `Estado: ${status}`);
      return tellDb.getAllIncidents(200).find((i) => i.id === id) || null;
    });

    if (!updated) {
      res.status(404).json({ error: 'Incidencia no encontrada.' });
      return;
    }
    res.json({ ok: true, incident: updated });
  });

  app.post('/api/creator/log-action', requireAuth, requireAdmin, (req: AuthenticatedRequest, res) => {
    const authUser = req.authUser!;
    const { action, targetType, targetId, details } = req.body as {
      action?: string;
      targetType?: string;
      targetId?: string;
      details?: string;
    };
    tellDb.transaction(() => {
      tellDb.appendActivityLog(
        authUser.uid,
        authUser.email,
        String(action || 'admin_action').slice(0, 60),
        String(targetType || 'system').slice(0, 40),
        String(targetId || 'general').slice(0, 128),
        String(details || '').slice(0, 400),
      );
    });
    res.json({ ok: true });
  });

  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'Ruta de API no encontrada.' });
  });

  // Error handler for multer, JSON parsing & unexpected API errors
  app.use((err: unknown, req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const errObj = err as { status?: number; statusCode?: number; code?: string; type?: string; message?: string };
    let status = Number(errObj?.statusCode || errObj?.status || 0);
    if (!status || status < 400 || status > 599) {
      if (errObj?.code === 'LIMIT_FILE_SIZE') status = 413;
      else if (errObj?.type === 'entity.parse.failed') status = 400;
      else status = 500;
    }
    const message =
      errObj?.code === 'LIMIT_FILE_SIZE'
        ? 'El archivo excede el tamaño máximo permitido.'
        : err instanceof Error
        ? err.message
        : 'Error interno del servidor.';
    if (req.path.startsWith('/api')) {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
    }
    res.status(status).json({ error: message });
  });

  if (options.mountFrontend !== false) {
    if (process.env.NODE_ENV !== 'production') {
      const { createServer: createViteServer } = await import('vite');
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      app.use(vite.middlewares);
    } else {
      const distDir = path.resolve(process.cwd(), 'dist');
      app.use(express.static(distDir));
      app.get('*', (_req, res) => {
        res.sendFile(path.resolve(distDir, 'index.html'));
      });
    }
  }

  let cleanupTimer: ReturnType<typeof setInterval> | null = null;
  if (options.enableAutoSweep !== false) {
    const cleanupIntervalMs = Math.max(250, Number(options.cleanupIntervalMs ?? 2_500) || 2_500);
    cleanupTimer = setInterval(() => {
      if (isCleanupSweepRunning) return;
      isCleanupSweepRunning = true;
      void runCleanupSweep()
        .catch(() => {})
        .finally(() => {
          isCleanupSweepRunning = false;
        });
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();
  }

  let presenceTimer: ReturnType<typeof setInterval> | null = null;

  return {
    app,
    db: tellDb,
    uploadsDir,
    activeEnv,
    storageAdapter,
    identityAdapter,
    bucketName,
    p2pSignaling,
    p2pMetrics,
    attachWebSocketUpgrade: (httpServer: http.Server) => {
      p2pSignaling.attachToHttpServer(httpServer);
    },
    ensureVideoHlsPrepared,
    runCleanupSweep,
    stopTimers: () => {
      if (cleanupTimer) {
        clearInterval(cleanupTimer);
        cleanupTimer = null;
      }
      if (presenceTimer) {
        clearInterval(presenceTimer);
        presenceTimer = null;
      }
      for (const client of Array.from(viewerSseClients)) {
        try {
          if (!client.res.writableEnded) {
            client.res.end();
          }
        } catch {
          // Ignore closing error
        }
      }
      viewerSseClients.clear();
      activeViewersMap.clear();
      for (const batch of activeSlotLotteryBatches.values()) {
        clearTimeout(batch.timer);
      }
      activeSlotLotteryBatches.clear();
      p2pSignaling.shutdown();
    },
  };
}

async function startServer(): Promise<void> {
  const { app, db, attachWebSocketUpgrade, stopTimers } = await createTellTvApp({
    mountFrontend: true,
    enableAutoSweep: true,
  });
  const httpServer = http.createServer(app);
  attachWebSocketUpgrade(httpServer);

  let isShuttingDown = false;
  const gracefulShutdown = (signal: string) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    console.log(`TELL TV received ${signal}, starting graceful shutdown...`);
    let dbClosed = false;
    const closeDbOnce = () => {
      if (dbClosed) return;
      dbClosed = true;
      try {
        db.close();
      } catch {
        // Ignore checkpoint/close race during termination
      }
    };
    const forceExitTimer = setTimeout(() => {
      closeDbOnce();
      console.error('Graceful shutdown timed out; exiting after SQLite checkpoint.');
      process.exit(0);
    }, 2_500);
    forceExitTimer.unref?.();

    stopTimers();
    try {
      httpServer.closeAllConnections?.();
    } catch {
      // Ignore unsupported runtime method
    }
    httpServer.close(() => {
      closeDbOnce();
      clearTimeout(forceExitTimer);
      console.log('TELL TV shutdown complete.');
      process.exit(0);
    });
  };

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  httpServer.listen(PORT, '0.0.0.0', () => {
    console.log(
      `TELL TV server listening on http://0.0.0.0:${PORT} (env=${process.env.NODE_ENV || 'development'}, storage=sqlite-wal-single-instance)`,
    );
  });
}

const isEntryScript =
  Boolean(process.argv[1]) &&
  import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;

if (isEntryScript) {
  process.on('unhandledRejection', (reason) => {
    console.error('[TELLTV-UNHANDLED-REJECTION]', reason);
  });
  startServer().catch((err) => {
    console.error('Failed to start TELL TV server:', err);
    process.exit(1);
  });
}
