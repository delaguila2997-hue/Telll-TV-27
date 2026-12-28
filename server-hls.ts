import { execFileSync, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ffmpegStaticPath from 'ffmpeg-static';
import ffprobeStaticInfo from 'ffprobe-static';

export const DEFAULT_HLS_SEGMENT_DURATION_SECONDS = 2;
export const DEFAULT_MAX_HLS_TEMP_CACHE_BYTES = 512 * 1024 * 1024; // 512 MiB cap for ephemeral HLS segments

export interface HlsMetaRecord {
  videoId: string;
  endEpochMs?: number;
  createdAtMs: number;
  segmentCount: number;
  totalBytes: number;
  segmentFiles: string[];
  width?: number;
  height?: number;
  durationSeconds?: number;
}

export class HlsPreparationError extends Error {
  public readonly code:
    | 'FFMPEG_UNAVAILABLE'
    | 'SOURCE_NOT_FOUND'
    | 'HLS_GENERATION_FAILED'
    | 'HLS_INVALID_OUTPUT'
    | 'HLS_DISABLED_P2P_ONLY';
  public readonly httpStatus: number;

  constructor(
    code:
      | 'FFMPEG_UNAVAILABLE'
      | 'SOURCE_NOT_FOUND'
      | 'HLS_GENERATION_FAILED'
      | 'HLS_INVALID_OUTPUT'
      | 'HLS_DISABLED_P2P_ONLY',
    message: string,
    httpStatus = 500,
  ) {
    super(message);
    this.name = 'HlsPreparationError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function sanitizeHlsVideoId(videoId: string): string {
  const clean = String(videoId || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .slice(0, 128);
  if (!clean || clean === '.' || clean === '..') {
    throw new HlsPreparationError('SOURCE_NOT_FOUND', 'Identificador de video inválido para HLS.', 400);
  }
  return clean;
}

export function isValidHlsSegmentFilename(name: string): boolean {
  return /^seg_\d{3,6}\.ts$/.test(String(name || '').trim());
}

export function detectFfmpegAvailability(ffmpegOverride?: string | null): {
  available: boolean;
  binaryPath: string | null;
  reason?: string;
} {
  if (ffmpegOverride === null) {
    return {
      available: false,
      binaryPath: null,
      reason: 'FFmpeg no está disponible o fue deshabilitado en este servidor.',
    };
  }
  const candidates: string[] = [];
  if (typeof ffmpegOverride === 'string' && ffmpegOverride.trim()) {
    candidates.push(ffmpegOverride.trim());
  } else {
    if (typeof ffmpegStaticPath === 'string' && ffmpegStaticPath) {
      candidates.push(ffmpegStaticPath);
    }
    candidates.push('ffmpeg');
  }

  for (const bin of candidates) {
    try {
      if (bin.includes('/') || bin.includes('\\')) {
        if (!fs.existsSync(bin)) continue;
        fs.accessSync(bin, fs.constants.X_OK);
        return { available: true, binaryPath: bin };
      }
      execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 4000 });
      return { available: true, binaryPath: bin };
    } catch {
      // Try next candidate
    }
  }

  return {
    available: false,
    binaryPath: null,
    reason: 'No se encontró ningún binario ejecutable de FFmpeg (ni ffmpeg-static ni ffmpeg del sistema).',
  };
}

export function detectFfprobeBinary(ffprobeOverride?: string | null): string | null {
  if (ffprobeOverride === null) return null;
  if (typeof ffprobeOverride === 'string' && ffprobeOverride.trim()) {
    return ffprobeOverride.trim();
  }
  const staticPath = ffprobeStaticInfo?.path;
  if (typeof staticPath === 'string' && staticPath && fs.existsSync(staticPath)) {
    try {
      fs.accessSync(staticPath, fs.constants.X_OK);
      return staticPath;
    } catch {
      // Ignore non-executable bundled binary
    }
  }
  try {
    execFileSync('ffprobe', ['-version'], { stdio: 'ignore', timeout: 4000 });
    return 'ffprobe';
  } catch {
    return null;
  }
}

export function getDirectorySizeBytes(dirPath: string): number {
  if (!fs.existsSync(dirPath)) return 0;
  let total = 0;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    try {
      if (entry.isDirectory()) {
        total += getDirectorySizeBytes(full);
      } else if (entry.isFile()) {
        total += fs.statSync(full).size;
      }
    } catch {
      // Ignore racing unlink
    }
  }
  return total;
}

export function readHlsMeta(videoDir: string): HlsMetaRecord | null {
  const metaPath = path.join(videoDir, '.hls-meta.json');
  if (!fs.existsSync(metaPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as HlsMetaRecord;
    if (!parsed || typeof parsed.videoId !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

export function hasCompleteHlsBundle(hlsRootDir: string, videoId: string): boolean {
  try {
    const cleanId = sanitizeHlsVideoId(videoId);
    const dir = path.resolve(hlsRootDir, cleanId);
    const masterPath = path.join(dir, 'master.m3u8');
    const indexPath = path.join(dir, 'index.m3u8');
    if (!fs.existsSync(masterPath) || !fs.existsSync(indexPath)) return false;
    const rawIndex = fs.readFileSync(indexPath, 'utf8');
    if (!rawIndex.includes('#EXTM3U')) return false;
    const segNames = rawIndex
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => isValidHlsSegmentFilename(l));
    if (segNames.length === 0) return false;
    for (const seg of segNames) {
      const segPath = path.join(dir, seg);
      if (!fs.existsSync(segPath) || fs.statSync(segPath).size <= 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function rewriteM3u8WithToken(rawPlaylist: string, playbackToken?: string): string {
  const token = String(playbackToken || '').trim();
  if (!token) return rawPlaylist;
  const encoded = encodeURIComponent(token);
  return rawPlaylist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return line;
      if (trimmed === 'index.m3u8' || isValidHlsSegmentFilename(trimmed)) {
        const sep = trimmed.includes('?') ? '&' : '?';
        return `${trimmed}${sep}pt=${encoded}`;
      }
      return line;
    })
    .join('\n');
}

export function enforceHlsTempCacheBudget(
  hlsRootDir: string,
  maxBytes: number,
  protectedVideoIds: Set<string> = new Set(),
): { freedBytes: number; removedDirs: number } {
  if (!fs.existsSync(hlsRootDir) || maxBytes <= 0) {
    return { freedBytes: 0, removedDirs: 0 };
  }

  let totalBytes = 0;
  const candidates: Array<{ videoId: string; dirPath: string; sizeBytes: number; createdAtMs: number }> = [];

  for (const entry of fs.readdirSync(hlsRootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name.startsWith('.tmp_')) continue;
    const dirPath = path.join(hlsRootDir, entry.name);
    const sizeBytes = getDirectorySizeBytes(dirPath);
    totalBytes += sizeBytes;
    if (protectedVideoIds.has(entry.name)) continue;
    const meta = readHlsMeta(dirPath);
    const stat = fs.statSync(dirPath);
    candidates.push({
      videoId: entry.name,
      dirPath,
      sizeBytes,
      createdAtMs: meta?.createdAtMs || stat.mtimeMs,
    });
  }

  if (totalBytes <= maxBytes) {
    return { freedBytes: 0, removedDirs: 0 };
  }

  candidates.sort((a, b) => a.createdAtMs - b.createdAtMs);
  let freedBytes = 0;
  let removedDirs = 0;
  for (const c of candidates) {
    if (totalBytes - freedBytes <= maxBytes) break;
    try {
      fs.rmSync(c.dirPath, { recursive: true, force: true });
      freedBytes += c.sizeBytes;
      removedDirs += 1;
    } catch {
      // Ignore concurrent cleanup error
    }
  }
  return { freedBytes, removedDirs };
}

export async function generateTemporalHlsBundle(params: {
  videoId: string;
  inputMp4Path: string;
  hlsRootDir: string;
  endEpochMs?: number;
  width?: number;
  height?: number;
  durationSeconds?: number;
  hasAudio?: boolean;
  ffmpegBinaryOverride?: string | null;
  maxCacheBytes?: number;
  segmentDurationSeconds?: number;
  withSemaphore: <T>(fn: () => Promise<T>) => Promise<T>;
}): Promise<HlsMetaRecord> {
  const cleanVideoId = sanitizeHlsVideoId(params.videoId);
  const ffmpegStatus = detectFfmpegAvailability(params.ffmpegBinaryOverride);
  if (!ffmpegStatus.available || !ffmpegStatus.binaryPath) {
    throw new HlsPreparationError(
      'FFMPEG_UNAVAILABLE',
      ffmpegStatus.reason || 'FFmpeg no está disponible para preparar HLS.',
      503,
    );
  }

  if (!params.inputMp4Path || !fs.existsSync(params.inputMp4Path)) {
    throw new HlsPreparationError(
      'SOURCE_NOT_FOUND',
      'El archivo fuente MP4 no está disponible para generar segmentos HLS.',
      404,
    );
  }

  fs.mkdirSync(params.hlsRootDir, { recursive: true });
  const finalDir = path.resolve(params.hlsRootDir, cleanVideoId);

  if (hasCompleteHlsBundle(params.hlsRootDir, cleanVideoId)) {
    const existingMeta = readHlsMeta(finalDir);
    if (existingMeta) return existingMeta;
  }

  return params.withSemaphore(async () => {
    if (hasCompleteHlsBundle(params.hlsRootDir, cleanVideoId)) {
      const existingMeta = readHlsMeta(finalDir);
      if (existingMeta) return existingMeta;
    }

    const stagingDir = path.resolve(
      params.hlsRootDir,
      `.tmp_${cleanVideoId}_${Date.now()}_${crypto.randomUUID().slice(0, 8)}`,
    );
    fs.mkdirSync(stagingDir, { recursive: true });

    const segTime = Math.max(1, Math.min(6, Math.round(params.segmentDurationSeconds ?? DEFAULT_HLS_SEGMENT_DURATION_SECONDS)));
    const indexPath = path.join(stagingDir, 'index.m3u8');
    const segPattern = path.join(stagingDir, 'seg_%03d.ts');

    const args = [
      '-y',
      '-i',
      params.inputMp4Path,
      '-map',
      '0:v:0',
      ...(params.hasAudio === false ? ['-an'] : ['-map', '0:a:0?']),
      '-c:v',
      'libx264',
      '-profile:v',
      'baseline',
      '-level:v',
      '3.1',
      '-pix_fmt',
      'yuv420p',
      '-preset',
      'veryfast',
      '-crf',
      '23',
      '-g',
      String(segTime * 24),
      '-keyint_min',
      String(segTime * 24),
      '-sc_threshold',
      '0',
      '-force_key_frames',
      `expr:gte(t,n_forced*${segTime})`,
      ...(params.hasAudio === false
        ? []
        : ['-c:a', 'aac', '-ar', '44100', '-ac', '2', '-b:a', '96k']),
      '-f',
      'hls',
      '-hls_time',
      String(segTime),
      '-hls_playlist_type',
      'vod',
      '-hls_flags',
      'independent_segments',
      '-hls_segment_filename',
      segPattern,
      indexPath,
    ];

    try {
      await new Promise<void>((resolve, reject) => {
        const child = spawn(ffmpegStatus.binaryPath!, args, { stdio: ['ignore', 'ignore', 'pipe'] });
        let stderrTail = '';
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          try {
            child.kill('SIGKILL');
          } catch {
            // Ignore kill error
          }
          reject(
            new HlsPreparationError(
              'HLS_GENERATION_FAILED',
              'FFmpeg excedió el tiempo límite al preparar segmentos HLS.',
              504,
            ),
          );
        }, 120_000);

        child.stderr?.on('data', (chunk: Buffer) => {
          stderrTail = (stderrTail + chunk.toString('utf8')).slice(-1500);
        });
        child.on('error', (err) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(
            new HlsPreparationError(
              'HLS_GENERATION_FAILED',
              `Error ejecutando FFmpeg HLS: ${err.message}`,
              500,
            ),
          );
        });
        child.on('close', (code) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (code === 0) {
            resolve();
          } else {
            reject(
              new HlsPreparationError(
                'HLS_GENERATION_FAILED',
                `FFmpeg HLS finalizó con código ${code}: ${stderrTail.trim().slice(-240)}`,
                500,
              ),
            );
          }
        });
      });

      if (!fs.existsSync(indexPath)) {
        throw new HlsPreparationError('HLS_INVALID_OUTPUT', 'FFmpeg no generó index.m3u8.', 500);
      }

      const rawIndex = fs.readFileSync(indexPath, 'utf8');
      const segmentFiles = rawIndex
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => isValidHlsSegmentFilename(l));

      if (!rawIndex.includes('#EXTM3U') || segmentFiles.length === 0) {
        throw new HlsPreparationError(
          'HLS_INVALID_OUTPUT',
          'El manifiesto HLS generado no contiene segmentos válidos.',
          500,
        );
      }

      let totalBytes = fs.statSync(indexPath).size;
      for (const seg of segmentFiles) {
        const segPath = path.join(stagingDir, seg);
        if (!fs.existsSync(segPath)) {
          throw new HlsPreparationError(
            'HLS_INVALID_OUTPUT',
            `Falta el segmento HLS generado: ${seg}`,
            500,
          );
        }
        const sz = fs.statSync(segPath).size;
        if (sz <= 0) {
          throw new HlsPreparationError(
            'HLS_INVALID_OUTPUT',
            `Segmento HLS vacío: ${seg}`,
            500,
          );
        }
        totalBytes += sz;
      }

      const resW = params.width && params.width > 0 ? params.width : 720;
      const resH = params.height && params.height > 0 ? params.height : 1280;
      const safeDur = Math.max(1, params.durationSeconds || segmentFiles.length * segTime);
      const estBandwidth = Math.max(350_000, Math.min(4_500_000, Math.round((totalBytes * 8) / safeDur)));
      const masterContent = [
        '#EXTM3U',
        '#EXT-X-VERSION:3',
        '#EXT-X-INDEPENDENT-SEGMENTS',
        `#EXT-X-STREAM-INF:BANDWIDTH=${estBandwidth},RESOLUTION=${resW}x${resH},CODECS="avc1.42e01f${params.hasAudio === false ? '' : ',mp4a.40.2'}"`,
        'index.m3u8',
        '',
      ].join('\n');
      fs.writeFileSync(path.join(stagingDir, 'master.m3u8'), masterContent, 'utf8');
      totalBytes += Buffer.byteLength(masterContent, 'utf8');

      const meta: HlsMetaRecord = {
        videoId: cleanVideoId,
        endEpochMs: params.endEpochMs,
        createdAtMs: Date.now(),
        segmentCount: segmentFiles.length,
        totalBytes,
        segmentFiles,
        width: resW,
        height: resH,
        durationSeconds: params.durationSeconds,
      };
      fs.writeFileSync(path.join(stagingDir, '.hls-meta.json'), JSON.stringify(meta, null, 2), 'utf8');

      if (fs.existsSync(finalDir)) {
        fs.rmSync(finalDir, { recursive: true, force: true });
      }
      fs.renameSync(stagingDir, finalDir);

      enforceHlsTempCacheBudget(
        params.hlsRootDir,
        params.maxCacheBytes ?? DEFAULT_MAX_HLS_TEMP_CACHE_BYTES,
        new Set([cleanVideoId]),
      );

      return meta;
    } catch (err) {
      try {
        if (fs.existsSync(stagingDir)) {
          fs.rmSync(stagingDir, { recursive: true, force: true });
        }
      } catch {
        // Ignore staging cleanup error
      }
      throw err;
    }
  });
}

export function cleanTemporalHlsBundles(params: {
  hlsRootDir: string;
  nowMs?: number;
  hlsGraceMs?: number;
  maxCacheBytes?: number;
  getVideoRecord: (videoId: string) => {
    status: string;
    endEpochMs?: number;
  } | null;
  protectedVideoIds?: Set<string>;
  hasActivePeers?: (videoId: string) => boolean;
  onCleaned?: (videoId: string, bytesFreed: number) => void;
}): { cleanedDirs: number; bytesFreed: number } {
  const { hlsRootDir } = params;
  if (!fs.existsSync(hlsRootDir)) {
    return { cleanedDirs: 0, bytesFreed: 0 };
  }
  const nowMs = params.nowMs ?? Date.now();
  const hlsGraceMs = Math.max(0, params.hlsGraceMs ?? 2_000);
  let cleanedDirs = 0;
  let bytesFreed = 0;
  const activeProtected = new Set<string>(params.protectedVideoIds || []);

  for (const entry of fs.readdirSync(hlsRootDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const dirPath = path.join(hlsRootDir, entry.name);

    // 1. Clean abandoned .tmp_* FFmpeg staging dirs (> 5 minutes)
    if (entry.name.startsWith('.tmp_')) {
      try {
        const stat = fs.statSync(dirPath);
        if (nowMs - stat.mtimeMs >= 5 * 60 * 1000) {
          const sz = getDirectorySizeBytes(dirPath);
          fs.rmSync(dirPath, { recursive: true, force: true });
          cleanedDirs += 1;
          bytesFreed += sz;
        }
      } catch {
        // Ignore
      }
      continue;
    }

    const videoId = entry.name;
    if (activeProtected.has(videoId)) continue;

    const meta = readHlsMeta(dirPath);
    const vid = params.getVideoRecord(videoId);
    const effectiveEndMs = vid?.endEpochMs ?? meta?.endEpochMs ?? 0;

    // Determine whether this temporal HLS bundle is still needed
    let keep = false;
    if (vid) {
      const activeStatus =
        vid.status === 'scheduled' ||
        vid.status === 'approved' ||
        vid.status === 'pending_broadcast' ||
        vid.status === 'pending_review';
      if (activeStatus) {
        if (effectiveEndMs === 0 || effectiveEndMs + hlsGraceMs > nowMs) {
          keep = true;
        } else if (params.hasActivePeers?.(videoId) && nowMs < effectiveEndMs + 30_000) {
          // Small viewer tail protection (max 30s) so active connected watchers never get cut mid-tail
          keep = true;
        }
      } else if (vid.status === 'saved') {
        // Saved admin videos can regenerate HLS on demand; evict ephemeral HLS cache after 30 min idle
        const createdMs = meta?.createdAtMs || fs.statSync(dirPath).mtimeMs;
        if (nowMs - createdMs < 30 * 60 * 1000) {
          keep = true;
        }
      }
    } else if (effectiveEndMs > 0 && effectiveEndMs + hlsGraceMs > nowMs) {
      keep = true;
    }

    if (keep) {
      activeProtected.add(videoId);
      continue;
    }

    try {
      const sz = getDirectorySizeBytes(dirPath);
      fs.rmSync(dirPath, { recursive: true, force: true });
      cleanedDirs += 1;
      bytesFreed += sz;
      params.onCleaned?.(videoId, sz);
    } catch {
      // Ignore cleanup race
    }
  }

  const budgetResult = enforceHlsTempCacheBudget(
    hlsRootDir,
    params.maxCacheBytes ?? DEFAULT_MAX_HLS_TEMP_CACHE_BYTES,
    activeProtected,
  );
  cleanedDirs += budgetResult.removedDirs;
  bytesFreed += budgetResult.freedBytes;

  return { cleanedDirs, bytesFreed };
}
