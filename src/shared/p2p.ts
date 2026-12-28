export const P2P_DEFAULT_CHUNK_SIZE_BYTES = 128 * 1024; // 128 KiB deterministic chunks

export const P2P_UNAVAILABLE_BLOCK_MESSAGE =
  'No se pudo reproducir este video. Estamos intentando solucionar el problema.';

export type P2pFailureReason =
  | 'no_seeders'
  | 'no_peers'
  | 'ws_disconnected'
  | 'ice_failed'
  | 'ice_timeout_checking'
  | 'datachannel_closed'
  | 'invalid_manifest'
  | 'missing_or_corrupt_chunks'
  | 'relay_forbidden'
  | 'webrtc_unsupported';

export const P2P_FAILURE_DIAGNOSTICS: Record<P2pFailureReason, string> = {
  no_seeders: 'Falta una fuente P2P: no hay emisores (seed) disponibles con el video en la sala.',
  no_peers: 'No hay espectadores o pares disponibles en la sala P2P.',
  ws_disconnected: 'WebSocket de señalización P2P desconectado o sin respuesta.',
  ice_failed: 'Negociación ICE WebRTC fallida (estado failed): no hay ruta directa STUN/host disponible.',
  ice_timeout_checking:
    'Negociación ICE WebRTC agotó el tiempo de espera durante checking sin alcanzar conexión directa.',
  datachannel_closed: 'RTCDataChannel cerrado o interrumpido durante la verificación o descarga.',
  invalid_manifest: 'Manifiesto P2P inválido, incompleto o credenciales de sala ausentes.',
  missing_or_corrupt_chunks: 'Fragmentos P2P inexistentes, incompletos o corruptos (SHA-256 inválido).',
  relay_forbidden: 'Ruta relay/TURN detectada y bloqueada; solo se permite P2P directo.',
  webrtc_unsupported: 'WebRTC directo no soportado o bloqueado en este navegador.',
};

export function getP2pFailureDiagnostic(reason: P2pFailureReason): string {
  return P2P_FAILURE_DIAGNOSTICS[reason];
}

export class P2pConnectionError extends Error {
  public readonly reason: P2pFailureReason;
  public readonly diagnosticMessage: string;

  constructor(
    reason: P2pFailureReason,
    diagnosticMessage?: string,
    userMessage: string = P2P_UNAVAILABLE_BLOCK_MESSAGE,
  ) {
    super(userMessage);
    this.name = 'P2pConnectionError';
    this.reason = reason;
    this.diagnosticMessage = diagnosticMessage || P2P_FAILURE_DIAGNOSTICS[reason];
  }
}

export type P2pVerifyStage =
  | 'idle'
  | 'signaling'
  | 'discovering_peers'
  | 'negotiating_webrtc'
  | 'verifying_ice_direct'
  | 'opening_datachannel'
  | 'pinging_peer'
  | 'verifying_fragments'
  | 'ready'
  | 'reconnecting'
  | 'blocked';

export interface P2pChunkManifest {
  videoId: string;
  totalBytes: number;
  chunkSizeBytes: number;
  chunkCount: number;
  fileHash: string;
  manifestHash: string;
  chunkHashes: string[];
  mimeType: string;
  durationSeconds: number;
}

export interface P2pResourceLimits {
  maxPeerConnections: number;
  maxConcurrentChunkRequests: number;
  maxConcurrentRequestsPerPeer: number;
  maxCacheBytes: number;
  maxUploadBytesPerSecond: number;
  maxDownloadBytesPerSecond: number;
  pingIntervalMs: number;
  pingTimeoutMs: number;
  iceVerifyTimeoutMs: number;
  peerConnectTimeoutMs: number;
  fragmentTimeoutMs: number;
  reconnectGraceMs: number;
}

export const DEFAULT_P2P_RESOURCE_LIMITS: P2pResourceLimits = {
  maxPeerConnections: 6,
  maxConcurrentChunkRequests: 6,
  maxConcurrentRequestsPerPeer: 3,
  maxCacheBytes: 48 * 1024 * 1024,
  maxUploadBytesPerSecond: 4 * 1024 * 1024,
  maxDownloadBytesPerSecond: 8 * 1024 * 1024,
  pingIntervalMs: 3_000,
  pingTimeoutMs: 2_000,
  iceVerifyTimeoutMs: 6_000,
  peerConnectTimeoutMs: 7_500,
  fragmentTimeoutMs: 8_000,
  reconnectGraceMs: 5_000,
};

export type SeedLifecycleState = 'PREPARING' | 'VERIFIED' | 'AVAILABLE' | 'EXPIRED';

export const P2P_MAX_CHUNK_COUNT = 4096;
export const P2P_BINARY_FRAME_VERSION = 1;
const P2P_FRAME_MAGIC_0 = 0x54; // 'T'
const P2P_FRAME_MAGIC_1 = 0x54; // 'T'
const P2P_FRAME_MAGIC_2 = 0x56; // 'V'
const P2P_FRAME_MAGIC_3 = 0x50; // 'P'

export interface DecodedChunkSliceFrame {
  requestId: string;
  idx: number;
  offset: number;
  expectedSize: number;
  payload: Uint8Array;
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

/**
 * Encodes a DataChannel binary slice with an unambiguous header:
 * [magic 'TTVP' (4B)][version (1B)][reqIdLen (1B)][idx uint32 (4B)][offset uint32 (4B)][expectedSize uint32 (4B)][reqId UTF-8][payload...]
 */
export function encodeChunkSliceFrame(params: {
  requestId: string;
  idx: number;
  offset: number;
  expectedSize: number;
  payload: Uint8Array;
}): ArrayBuffer {
  const reqIdBytes = utf8Encoder.encode(params.requestId);
  if (reqIdBytes.byteLength === 0 || reqIdBytes.byteLength > 128) {
    throw new Error('requestId inválido para trama binaria P2P.');
  }
  const headerLen = 18 + reqIdBytes.byteLength;
  const out = new Uint8Array(headerLen + params.payload.byteLength);
  const view = new DataView(out.buffer);
  out[0] = P2P_FRAME_MAGIC_0;
  out[1] = P2P_FRAME_MAGIC_1;
  out[2] = P2P_FRAME_MAGIC_2;
  out[3] = P2P_FRAME_MAGIC_3;
  out[4] = P2P_BINARY_FRAME_VERSION;
  out[5] = reqIdBytes.byteLength;
  view.setUint32(6, params.idx >>> 0, false);
  view.setUint32(10, params.offset >>> 0, false);
  view.setUint32(14, params.expectedSize >>> 0, false);
  out.set(reqIdBytes, 18);
  out.set(params.payload, headerLen);
  return out.buffer;
}

export function isChunkSliceFrame(bytes: Uint8Array): boolean {
  return (
    bytes.byteLength >= 18 &&
    bytes[0] === P2P_FRAME_MAGIC_0 &&
    bytes[1] === P2P_FRAME_MAGIC_1 &&
    bytes[2] === P2P_FRAME_MAGIC_2 &&
    bytes[3] === P2P_FRAME_MAGIC_3
  );
}

export function decodeChunkSliceFrame(bytes: Uint8Array): DecodedChunkSliceFrame | null {
  if (!isChunkSliceFrame(bytes)) return null;
  const version = bytes[4];
  if (version !== P2P_BINARY_FRAME_VERSION) return null;
  const reqIdLen = bytes[5];
  if (reqIdLen <= 0 || reqIdLen > 128) return null;
  const headerLen = 18 + reqIdLen;
  if (bytes.byteLength < headerLen) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const idx = view.getUint32(6, false);
  const offset = view.getUint32(10, false);
  const expectedSize = view.getUint32(14, false);
  const requestId = utf8Decoder.decode(bytes.subarray(18, headerLen));
  if (!requestId || expectedSize <= 0) return null;
  const payload = bytes.subarray(headerLen);
  return {
    requestId,
    idx,
    offset,
    expectedSize,
    payload,
  };
}

export function getExpectedChunkByteLength(
  manifest: Pick<P2pChunkManifest, 'totalBytes' | 'chunkSizeBytes' | 'chunkCount'>,
  idx: number,
): number {
  if (!Number.isInteger(idx) || idx < 0 || idx >= manifest.chunkCount) return 0;
  const start = idx * manifest.chunkSizeBytes;
  if (start >= manifest.totalBytes) return 0;
  return Math.min(manifest.chunkSizeBytes, manifest.totalBytes - start);
}

export function normalizeHexSha256(raw: unknown): string {
  const s = String(raw || '').trim().toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : '';
}

export function isValidP2pManifest(m: unknown): m is P2pChunkManifest {
  if (!m || typeof m !== 'object') return false;
  const obj = m as Partial<P2pChunkManifest>;
  if (!obj.videoId || typeof obj.videoId !== 'string' || !obj.videoId.trim()) return false;
  const totalBytes = Number(obj.totalBytes);
  const chunkSizeBytes = Number(obj.chunkSizeBytes);
  const chunkCount = Number(obj.chunkCount);
  if (!Number.isInteger(totalBytes) || totalBytes <= 0) return false;
  if (!Number.isInteger(chunkSizeBytes) || chunkSizeBytes <= 0) return false;
  if (!Number.isInteger(chunkCount) || chunkCount <= 0 || chunkCount > P2P_MAX_CHUNK_COUNT) {
    return false;
  }
  const expectedCount = Math.ceil(totalBytes / chunkSizeBytes);
  if (chunkCount !== expectedCount) return false;
  if (!Array.isArray(obj.chunkHashes) || obj.chunkHashes.length !== chunkCount) return false;
  if (!normalizeHexSha256(obj.manifestHash)) return false;
  if (obj.fileHash !== undefined && obj.fileHash !== '' && !normalizeHexSha256(obj.fileHash)) {
    return false;
  }
  for (const h of obj.chunkHashes) {
    if (!normalizeHexSha256(h)) return false;
  }
  return true;
}

export function extractIceCandidateType(
  candidateLine: unknown,
): 'host' | 'srflx' | 'prflx' | 'relay' | 'unknown' {
  const line = String(candidateLine || '').toLowerCase();
  const match = /\btyp\s+(host|srflx|prflx|relay)\b/i.exec(line);
  if (!match) return 'unknown';
  const kind = match[1].toLowerCase();
  if (kind === 'host' || kind === 'srflx' || kind === 'prflx' || kind === 'relay') {
    return kind;
  }
  return 'unknown';
}

export function containsRelayIceCandidate(candidateLine: unknown): boolean {
  return extractIceCandidateType(candidateLine) === 'relay';
}

export function sanitizeStunOnlyIceServers(
  rawServers: unknown,
): Array<{ urls: string | string[] }> {
  if (!Array.isArray(rawServers)) return [];
  const result: Array<{ urls: string | string[] }> = [];
  for (const entry of rawServers) {
    if (!entry || typeof entry !== 'object') continue;
    const rawUrls = (entry as { urls?: unknown }).urls;
    const list = Array.isArray(rawUrls) ? rawUrls : [rawUrls];
    const seen = new Set<string>();
    const stunOnly: string[] = [];
    for (const raw of list) {
      const u = String(raw || '').trim();
      if (!u || !/^stuns?:/i.test(u) || /^turns?:/i.test(u)) continue;
      const key = u.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      stunOnly.push(u);
    }
    if (stunOnly.length > 0) {
      result.push({
        urls: stunOnly.length === 1 ? stunOnly[0] : stunOnly,
      });
    }
  }
  return result;
}
