import {
  P2P_DEFAULT_CHUNK_SIZE_BYTES,
  type P2pChunkManifest,
  type SeedLifecycleState,
  getExpectedChunkByteLength,
  isValidP2pManifest,
  normalizeHexSha256,
} from '../../shared/p2p';
import { resolveApiUrl } from '../runtimeConfig';

export interface StoredP2pSeed {
  videoId: string;
  fileHash: string;
  manifestHash: string;
  mimeType: string;
  durationSeconds: number;
  totalBytes: number;
  chunkSizeBytes: number;
  chunkHashes: string[];
  chunks: ArrayBuffer[];
  endEpochMs: number;
  createdAtMs: number;
  verifiedAtMs?: number;
  publishedAtMs?: number;
  expiresAtMs?: number;
  lifecycleState?: SeedLifecycleState;
  verifiedInIndexedDb?: boolean;
}

export class SeedPersistenceError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message);
    this.name = 'SeedPersistenceError';
    if (cause !== undefined) {
      (this as Error & { cause?: unknown }).cause = cause;
    }
  }
}

const DB_NAME = 'telltv_p2p_seed_v1';
const STORE_NAME = 'seeds';
const MAX_SEED_STORE_BYTES = 160 * 1024 * 1024; // 160 MiB safety cap

const memoryFallbackStore = new Map<string, StoredP2pSeed>();

function openSeedDb(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'videoId' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function sha256Hex(bytes: ArrayBuffer | Uint8Array): Promise<string> {
  if (typeof crypto === 'undefined' || !crypto.subtle) {
    throw new Error('WebCrypto SHA-256 unavailable');
  }
  let digestInput: BufferSource;
  if (bytes instanceof ArrayBuffer) {
    digestInput = bytes;
  } else if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    digestInput = bytes.buffer;
  } else {
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    digestInput = copy;
  }
  const digest = await crypto.subtle.digest('SHA-256', digestInput);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

async function computeManifestHashHex(
  videoId: string,
  totalBytes: number,
  chunkSizeBytes: number,
  chunkHashes: string[],
): Promise<string> {
  const raw = new TextEncoder().encode(
    `${videoId}|${totalBytes}|${chunkSizeBytes}|${chunkHashes.join(',')}`,
  );
  return sha256Hex(raw);
}

async function readSeedFromIndexedDbOnly(videoId: string): Promise<StoredP2pSeed | null> {
  const db = await openSeedDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(videoId);
      req.onsuccess = () => {
        db.close();
        resolve((req.result as StoredP2pSeed | undefined) || null);
      };
      req.onerror = () => {
        db.close();
        resolve(null);
      };
    } catch {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      resolve(null);
    }
  });
}

async function listAllEntries(): Promise<StoredP2pSeed[]> {
  const db = await openSeedDb();
  if (!db) return Array.from(memoryFallbackStore.values());
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        db.close();
        resolve((req.result as StoredP2pSeed[]) || []);
      };
      req.onerror = () => {
        db.close();
        resolve(Array.from(memoryFallbackStore.values()));
      };
    } catch {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      resolve(Array.from(memoryFallbackStore.values()));
    }
  });
}

export async function deleteSeedVideo(videoId: string): Promise<void> {
  memoryFallbackStore.delete(videoId);
  const db = await openSeedDb();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(videoId);
      tx.oncomplete = () => {
        db.close();
        resolve();
      };
      tx.onerror = () => {
        db.close();
        resolve();
      };
    } catch {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      resolve();
    }
  });
}

export async function purgeExpiredSeeds(nowMs = Date.now()): Promise<number> {
  const all = await listAllEntries();
  let removed = 0;
  let totalBytes = 0;
  const active: StoredP2pSeed[] = [];

  for (const item of all) {
    if (item.endEpochMs > 0 && item.endEpochMs + 10_000 <= nowMs) {
      await deleteSeedVideo(item.videoId);
      removed += 1;
    } else {
      totalBytes += item.totalBytes || 0;
      active.push(item);
    }
  }

  if (totalBytes > MAX_SEED_STORE_BYTES) {
    active.sort((a, b) => (a.createdAtMs || 0) - (b.createdAtMs || 0));
    for (const item of active) {
      if (totalBytes <= MAX_SEED_STORE_BYTES) break;
      await deleteSeedVideo(item.videoId);
      totalBytes -= item.totalBytes || 0;
      removed += 1;
    }
  }
  return removed;
}

export async function verifyStoredSeedIntegrity(
  seed: StoredP2pSeed | null | undefined,
  expectedManifest?: P2pChunkManifest,
  deepVerifyChunkHashes = false,
): Promise<{ valid: boolean; reason?: string }> {
  if (!seed) return { valid: false, reason: 'Semilla no encontrada.' };
  if (!seed.videoId || !Number.isFinite(seed.totalBytes) || seed.totalBytes <= 0) {
    return { valid: false, reason: 'Tamaño total inválido en semilla local.' };
  }
  if (!Array.isArray(seed.chunks) || seed.chunks.length === 0) {
    return { valid: false, reason: 'La semilla local no contiene fragmentos.' };
  }
  if (!Array.isArray(seed.chunkHashes) || seed.chunkHashes.length !== seed.chunks.length) {
    return { valid: false, reason: 'Cantidad de hashes y fragmentos inconsistente.' };
  }

  let accumulatedBytes = 0;
  for (let i = 0; i < seed.chunks.length; i += 1) {
    const buf = seed.chunks[i];
    if (!buf || buf.byteLength <= 0) {
      return { valid: false, reason: `Fragmento #${i} vacío o inexistente en semilla.` };
    }
    accumulatedBytes += buf.byteLength;
    const normHash = normalizeHexSha256(seed.chunkHashes[i]);
    if (!normHash) {
      return { valid: false, reason: `Hash inválido en fragmento #${i}.` };
    }
  }

  if (deepVerifyChunkHashes) {
    const HASH_BATCH_SIZE = 12;
    for (let startIdx = 0; startIdx < seed.chunks.length; startIdx += HASH_BATCH_SIZE) {
      const endIdx = Math.min(seed.chunks.length, startIdx + HASH_BATCH_SIZE);
      const checks = await Promise.all(
        Array.from({ length: endIdx - startIdx }, async (_, offset) => {
          const idx = startIdx + offset;
          const normHash = normalizeHexSha256(seed.chunkHashes[idx]);
          const actualHex = await sha256Hex(seed.chunks[idx]);
          return actualHex === normHash ? null : idx;
        }),
      );
      const badIdx = checks.find((v) => v !== null);
      if (badIdx !== undefined && badIdx !== null) {
        return { valid: false, reason: `Hash SHA-256 corrupto en fragmento #${badIdx}.` };
      }
    }
  }

  if (accumulatedBytes !== seed.totalBytes) {
    return { valid: false, reason: 'La suma de fragmentos no coincide con totalBytes.' };
  }

  if (expectedManifest) {
    if (!isValidP2pManifest(expectedManifest)) {
      return { valid: false, reason: 'El manifiesto P2P esperado es inválido.' };
    }
    if (expectedManifest.videoId !== seed.videoId) {
      return { valid: false, reason: 'videoId de la semilla no coincide con el manifiesto.' };
    }
    if (expectedManifest.totalBytes !== seed.totalBytes) {
      return { valid: false, reason: 'totalBytes de la semilla no coincide con el manifiesto.' };
    }
    if (expectedManifest.chunkCount !== seed.chunks.length) {
      return { valid: false, reason: 'chunkCount de la semilla no coincide con el manifiesto.' };
    }
    if (
      normalizeHexSha256(expectedManifest.manifestHash) !== normalizeHexSha256(seed.manifestHash)
    ) {
      return { valid: false, reason: 'manifestHash no coincide con el manifiesto autorizado.' };
    }
    for (let i = 0; i < expectedManifest.chunkCount; i += 1) {
      const expectedLen = getExpectedChunkByteLength(expectedManifest, i);
      if (seed.chunks[i].byteLength !== expectedLen) {
        return { valid: false, reason: `Tamaño inesperado en fragmento #${i}.` };
      }
      if (
        normalizeHexSha256(expectedManifest.chunkHashes[i]) !==
        normalizeHexSha256(seed.chunkHashes[i])
      ) {
        return { valid: false, reason: `chunkHashes[${i}] no coincide con el manifiesto.` };
      }
    }
    const expectedFileHash = normalizeHexSha256(expectedManifest.fileHash);
    if (expectedFileHash && deepVerifyChunkHashes) {
      const seedFileHash = normalizeHexSha256(seed.fileHash);
      if (seedFileHash && seedFileHash !== expectedFileHash) {
        return { valid: false, reason: 'Hash SHA-256 completo del archivo no coincide.' };
      }
      if (!seedFileHash) {
        const merged = new Uint8Array(seed.totalBytes);
        let off = 0;
        for (const buf of seed.chunks) {
          merged.set(new Uint8Array(buf), off);
          off += buf.byteLength;
        }
        const actualFileHash = await sha256Hex(merged);
        if (actualFileHash !== expectedFileHash) {
          return { valid: false, reason: 'Hash SHA-256 completo del archivo no coincide.' };
        }
      }
    }
  }

  return { valid: true };
}

export async function saveSeedVideoFromBlob(params: {
  videoId: string;
  blob: Blob;
  manifest?: P2pChunkManifest;
  mimeType?: string;
  durationSeconds?: number;
  fileHash?: string;
  endEpochMs?: number;
}): Promise<StoredP2pSeed> {
  const { videoId, blob, manifest } = params;
  if (!videoId) {
    throw new Error('videoId requerido para guardar semilla P2P.');
  }
  if (!blob || blob.size <= 0) {
    throw new Error('El blob del video está vacío y no puede usarse como semilla P2P.');
  }
  if (manifest && !isValidP2pManifest(manifest)) {
    throw new Error('Manifiesto P2P inválido o incompleto.');
  }
  if (manifest && manifest.videoId && manifest.videoId !== videoId) {
    throw new Error('El manifiesto P2P corresponde a otro videoId.');
  }
  if (manifest && manifest.totalBytes !== blob.size) {
    throw new Error(
      `El tamaño del archivo local (${blob.size} B) no coincide con el manifiesto P2P (${manifest.totalBytes} B).`,
    );
  }

  const chunkSizeBytes = manifest?.chunkSizeBytes || P2P_DEFAULT_CHUNK_SIZE_BYTES;
  const totalBytes = blob.size;
  const expectedChunkCount = Math.ceil(totalBytes / chunkSizeBytes);
  if (manifest && expectedChunkCount !== manifest.chunkCount) {
    throw new Error(
      `Cantidad de fragmentos inválida (${expectedChunkCount}/${manifest.chunkCount}).`,
    );
  }

  const chunks: ArrayBuffer[] = new Array(expectedChunkCount);
  const chunkHashes: string[] = new Array(expectedChunkCount);
  const HASH_BATCH_SIZE = 12;

  for (let startIdx = 0; startIdx < expectedChunkCount; startIdx += HASH_BATCH_SIZE) {
    const endIdx = Math.min(expectedChunkCount, startIdx + HASH_BATCH_SIZE);
    const jobs: Array<Promise<void>> = [];
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      const start = idx * chunkSizeBytes;
      const end = Math.min(totalBytes, start + chunkSizeBytes);
      jobs.push(
        blob.slice(start, end).arrayBuffer().then(async (slice) => {
          if (manifest) {
            const expectedLen = getExpectedChunkByteLength(manifest, idx);
            if (slice.byteLength !== expectedLen) {
              throw new Error(
                `Tamaño inválido en fragmento #${idx} (${slice.byteLength}/${expectedLen} B).`,
              );
            }
          }
          const hex = await sha256Hex(slice);
          if (manifest) {
            const expected = normalizeHexSha256(manifest.chunkHashes?.[idx]);
            if (!expected || expected !== hex) {
              throw new Error(`La copia local de semilla no coincide en el fragmento #${idx}.`);
            }
          }
          chunks[idx] = slice;
          chunkHashes[idx] = hex;
        }),
      );
    }
    await Promise.all(jobs);
  }

  const expectedFileHash = normalizeHexSha256(params.fileHash || manifest?.fileHash || '');
  const manifestVerifiedEveryChunk = Boolean(
    manifest &&
      manifest.chunkHashes.length === expectedChunkCount &&
      normalizeHexSha256(manifest.manifestHash) &&
      normalizeHexSha256(manifest.fileHash),
  );
  let computedFileHash = expectedFileHash;
  // Avoid allocating a redundant 40 MiB full-file Uint8Array copy when every 128 KiB chunk
  // and manifestHash already matched the server-verified manifest byte-for-byte.
  if (!manifestVerifiedEveryChunk && (expectedFileHash || chunks.length > 0)) {
    const merged = new Uint8Array(totalBytes);
    let writeOff = 0;
    for (const buf of chunks) {
      merged.set(new Uint8Array(buf), writeOff);
      writeOff += buf.byteLength;
    }
    const actualFileHash = await sha256Hex(merged);
    if (expectedFileHash && actualFileHash !== expectedFileHash) {
      throw new Error('El hash SHA-256 completo del archivo no coincide con el esperado.');
    }
    computedFileHash = actualFileHash;
  }

  const computedManifestHash = await computeManifestHashHex(
    videoId,
    totalBytes,
    chunkSizeBytes,
    chunkHashes,
  );
  if (manifest?.manifestHash) {
    const expectedManifestHash = normalizeHexSha256(manifest.manifestHash);
    if (expectedManifestHash && expectedManifestHash !== computedManifestHash) {
      throw new Error('El manifestHash calculado no coincide con el manifiesto P2P.');
    }
  }

  const nowMs = Date.now();
  const record: StoredP2pSeed = {
    videoId,
    fileHash: computedFileHash,
    manifestHash: manifest?.manifestHash || computedManifestHash,
    mimeType: params.mimeType || manifest?.mimeType || blob.type || 'video/mp4',
    durationSeconds: Number(params.durationSeconds || manifest?.durationSeconds || 0),
    totalBytes,
    chunkSizeBytes,
    chunkHashes,
    chunks,
    endEpochMs: Number(params.endEpochMs || 0),
    createdAtMs: nowMs,
    verifiedAtMs: nowMs,
    expiresAtMs: params.endEpochMs ? Number(params.endEpochMs) + 10_000 : undefined,
    lifecycleState: 'PREPARING',
    verifiedInIndexedDb: false,
  };

  await purgeExpiredSeeds();

  const db = await openSeedDb();
  if (db) {
    await new Promise<void>((resolve, reject) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        tx.objectStore(STORE_NAME).put({ ...record, lifecycleState: 'VERIFIED' });
        tx.oncomplete = () => {
          db.close();
          resolve();
        };
        tx.onerror = () => {
          const txErr = tx.error;
          db.close();
          reject(
            new SeedPersistenceError(
              txErr?.message || 'Error guardando semilla P2P en IndexedDB.',
              txErr,
            ),
          );
        };
        tx.onabort = () => {
          const txErr = tx.error;
          db.close();
          reject(
            new SeedPersistenceError(
              txErr?.message || 'Transacción IndexedDB abortada guardando semilla P2P.',
              txErr,
            ),
          );
        };
      } catch (err) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
        reject(
          new SeedPersistenceError(
            err instanceof Error ? err.message : 'Error accediendo a IndexedDB.',
            err,
          ),
        );
      }
    });

    const readback = await readSeedFromIndexedDbOnly(videoId);
    const integrity = await verifyStoredSeedIntegrity(readback, manifest, false);
    if (!integrity.valid) {
      await deleteSeedVideo(videoId);
      throw new SeedPersistenceError(
        integrity.reason || 'IndexedDB no pudo verificar la persistencia de la semilla P2P.',
      );
    }
    record.lifecycleState = 'VERIFIED';
    record.verifiedInIndexedDb = true;
    memoryFallbackStore.delete(videoId);
    return record;
  } else if (typeof indexedDB !== 'undefined') {
    throw new SeedPersistenceError(
      'IndexedDB disponible pero no pudo abrirse para almacenar la semilla P2P.',
    );
  }

  record.lifecycleState = 'VERIFIED';
  memoryFallbackStore.set(videoId, record);
  return record;
}

export async function markSeedLifecycleState(
  videoId: string,
  nextState: SeedLifecycleState,
  nowMs = Date.now(),
): Promise<boolean> {
  const existing = await getSeedVideo(videoId);
  if (!existing) return false;
  if (nextState === 'AVAILABLE' && existing.lifecycleState !== 'VERIFIED' && existing.lifecycleState !== 'AVAILABLE') {
    return false;
  }
  const updated: StoredP2pSeed = {
    ...existing,
    lifecycleState: nextState,
    ...(nextState === 'AVAILABLE' ? { publishedAtMs: nowMs } : {}),
    ...(nextState === 'EXPIRED' ? { expiresAtMs: nowMs } : {}),
  };
  const db = await openSeedDb();
  if (!db) {
    memoryFallbackStore.set(videoId, updated);
    return true;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(updated);
      tx.oncomplete = () => {
        db.close();
        memoryFallbackStore.delete(videoId);
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      resolve(false);
    }
  });
}

export async function updateSeedVideoSchedule(
  videoId: string,
  endEpochMs?: number,
): Promise<boolean> {
  const existing = await getSeedVideo(videoId);
  if (!existing) return false;
  const updated: StoredP2pSeed = {
    ...existing,
    endEpochMs: Number(endEpochMs || 0),
  };
  const db = await openSeedDb();
  if (!db) {
    memoryFallbackStore.set(videoId, updated);
    return true;
  }
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put(updated);
      tx.oncomplete = () => {
        db.close();
        memoryFallbackStore.delete(videoId);
        resolve(true);
      };
      tx.onerror = () => {
        db.close();
        resolve(false);
      };
    } catch {
      try {
        db.close();
      } catch {
        // Ignore close error
      }
      resolve(false);
    }
  });
}

export async function getSeedVideo(videoId: string): Promise<StoredP2pSeed | null> {
  const db = await openSeedDb();
  if (db) {
    const found = await new Promise<StoredP2pSeed | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const req = tx.objectStore(STORE_NAME).get(videoId);
        req.onsuccess = () => {
          db.close();
          resolve((req.result as StoredP2pSeed | undefined) || null);
        };
        req.onerror = () => {
          db.close();
          resolve(null);
        };
      } catch {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
        resolve(null);
      }
    });
    if (found) {
      found.verifiedInIndexedDb = true;
      memoryFallbackStore.delete(videoId);
      return found;
    }
  }

  return memoryFallbackStore.get(videoId) || null;
}

export async function listActiveSeedVideoIds(nowMs = Date.now()): Promise<string[]> {
  const all = await listAllEntries();
  return all
    .filter((item) => !item.endEpochMs || item.endEpochMs > nowMs)
    .map((item) => item.videoId);
}

export async function fetchSeedSyncBlobWithToken(
  seedSyncId: string,
  idToken: string,
): Promise<Blob | null> {
  if (!seedSyncId || !idToken) return null;
  const res = await fetch(
    resolveApiUrl(`/api/media/upload/seed-sync/${encodeURIComponent(seedSyncId)}`),
    {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    },
  );
  if (!res.ok) return null;
  const blob = await res.blob();
  return blob.size > 0 ? blob : null;
}

export async function fetchOwnerSeedVideoBlobWithToken(
  videoId: string,
  idToken: string,
): Promise<Blob | null> {
  if (!videoId || !idToken) return null;
  const res = await fetch(
    resolveApiUrl(`/api/media/upload/seed-sync-video/${encodeURIComponent(videoId)}`),
    {
      method: 'GET',
      credentials: 'same-origin',
      headers: {
        Authorization: `Bearer ${idToken}`,
      },
    },
  );
  if (!res.ok) return null;
  const blob = await res.blob();
  return blob.size > 0 ? blob : null;
}

export interface SyncUploadedVideoToSeedParams {
  videoId: string;
  localFile?: Blob | null;
  serverChangedBytes?: boolean;
  seedSyncId?: string | null;
  idToken: string;
  manifest?: P2pChunkManifest;
  mimeType?: string;
  durationSeconds?: number;
  fileHash?: string;
  endEpochMs?: number;
  fetchSeedSyncBlob?: (seedSyncId: string, idToken: string) => Promise<Blob | null>;
  fetchOwnerSeedVideoBlob?: (videoId: string, idToken: string) => Promise<Blob | null>;
  dispatchUpdateEvent?: boolean;
}

export interface SyncUploadedVideoToSeedResult {
  savedSeed: StoredP2pSeed;
  source: 'seed_sync' | 'local_file' | 'owner_fallback';
  recoveredFromError?: string;
}

function finalizeSeedSync(
  videoId: string,
  savedSeed: StoredP2pSeed,
  source: SyncUploadedVideoToSeedResult['source'],
  dispatchUpdateEvent: boolean,
  recoveredFromError?: string,
): SyncUploadedVideoToSeedResult {
  if (!savedSeed.verifiedInIndexedDb && typeof indexedDB !== 'undefined') {
    throw new SeedPersistenceError(
      'IndexedDB no confirmó la persistencia de los fragmentos P2P.',
    );
  }
  if (dispatchUpdateEvent && typeof window !== 'undefined') {
    window.dispatchEvent(
      new CustomEvent('telltv:p2p-seed-updated', {
        detail: {
          videoId,
          manifestHash: savedSeed.manifestHash,
          chunkCount: savedSeed.chunks.length,
          source,
        },
      }),
    );
  }
  return recoveredFromError
    ? { savedSeed, source, recoveredFromError }
    : { savedSeed, source };
}

/**
 * Stores an uploaded video as a verified local P2P seed without duplicating large files
 * in memory upfront. If reading the browser File/Blob throws (e.g. NotReadableError
 * after OS/gallery permissions expire) or fails validation against the manifest,
 * automatically recovers from the authenticated owner copy on the server.
 */
export async function syncUploadedVideoToSeedStore(
  params: SyncUploadedVideoToSeedParams,
): Promise<SyncUploadedVideoToSeedResult> {
  const {
    videoId,
    localFile,
    serverChangedBytes = false,
    seedSyncId,
    idToken,
    manifest,
    mimeType,
    durationSeconds,
    fileHash,
    endEpochMs,
    fetchSeedSyncBlob = fetchSeedSyncBlobWithToken,
    fetchOwnerSeedVideoBlob = fetchOwnerSeedVideoBlobWithToken,
    dispatchUpdateEvent = true,
  } = params;

  let firstError: string | undefined;
  let localTried = false;

  if (manifest && !isValidP2pManifest(manifest)) {
    throw new Error('Manifiesto P2P inválido o incompleto; no se puede preparar la semilla.');
  }

  // 1) Try remote synced copy first when server modified/compressed bytes.
  if (serverChangedBytes && seedSyncId) {
    try {
      const syncedBlob = await fetchSeedSyncBlob(seedSyncId, idToken);
      if (syncedBlob) {
        const savedSeed = await saveSeedVideoFromBlob({
          videoId,
          blob: syncedBlob,
          manifest,
          mimeType,
          durationSeconds,
          fileHash,
          endEpochMs,
        });
        return finalizeSeedSync(videoId, savedSeed, 'seed_sync', dispatchUpdateEvent);
      }
      firstError = 'Copia sincronizada remota vacía o no disponible.';
    } catch (err) {
      if (err instanceof SeedPersistenceError) throw err;
      firstError = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    }
  }

  // 2) Evaluate local copy ONLY if it passes strict size, chunk SHA-256, fileHash, and manifest checks.
  if (localFile) {
    localTried = true;
    try {
      const savedSeed = await saveSeedVideoFromBlob({
        videoId,
        blob: localFile,
        manifest,
        mimeType,
        durationSeconds,
        fileHash,
        endEpochMs,
      });
      return finalizeSeedSync(videoId, savedSeed, 'local_file', dispatchUpdateEvent);
    } catch (err) {
      if (err instanceof SeedPersistenceError) throw err;
      const localErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
      firstError = firstError ? `${firstError} | local: ${localErr}` : localErr;
    }
  }

  // 3) Recover exact authoritative copy from authenticated owner endpoint on server.
  const fallbackBlob = await fetchOwnerSeedVideoBlob(videoId, idToken).catch((err) => {
    const fallbackErr = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
    firstError = firstError ? `${firstError} | fallback: ${fallbackErr}` : fallbackErr;
    return null;
  });

  if (!fallbackBlob) {
    throw new Error(
      firstError
        ? `No se pudo preparar la semilla P2P (${firstError}).`
        : localTried
        ? 'No se pudo obtener la copia exacta del video para preparar la semilla P2P.'
        : 'No existe copia local ni remota verificable para preparar la semilla P2P.',
    );
  }

  const savedSeed = await saveSeedVideoFromBlob({
    videoId,
    blob: fallbackBlob,
    manifest,
    mimeType,
    durationSeconds,
    fileHash,
    endEpochMs,
  });

  return finalizeSeedSync(
    videoId,
    savedSeed,
    'owner_fallback',
    dispatchUpdateEvent,
    firstError,
  );
}
