import { auth, getAppCheckTokenHeader } from './firebase';
import { getStoredLanguage } from '../shared/i18n';
import { resolveApiUrl } from './runtimeConfig';

export function createUploadTraceId(): string {
  const rand =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 10)
      : Math.random().toString(36).slice(2, 12);
  return `up_${Date.now().toString(36)}_${rand}`;
}

export function isFileNotReadableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as { name?: unknown; code?: unknown; message?: unknown };
  const name = typeof e.name === 'string' ? e.name : '';
  const code = typeof e.code === 'string' ? e.code : '';
  const message = typeof e.message === 'string' ? e.message : '';
  if (name === 'NotReadableError' || code === 'FILE_REFERENCE_EXPIRED') {
    return true;
  }
  return /could not be read|permission problems.*reference to a file|notreadableerror|file_reference_expired/i.test(
    message,
  );
}

export function createFileReferenceExpiredError(): Error & { code: string } {
  const es = getStoredLanguage() === 'es';
  const err = new Error(
    es
      ? 'Se perdió el acceso al video seleccionado. Selecciona nuevamente el mismo video para continuar.'
      : 'Access to the selected video expired. Select the same video again to continue.',
  ) as Error & { code: string };
  err.name = 'NotReadableError';
  err.code = 'FILE_REFERENCE_EXPIRED';
  return err;
}

async function readChunkAsStableBlob(file: File, offset: number, end: number): Promise<Blob> {
  try {
    const buffer = await file.slice(offset, end).arrayBuffer();
    return new Blob([buffer], { type: 'application/octet-stream' });
  } catch (err) {
    if (isFileNotReadableError(err)) {
      throw createFileReferenceExpiredError();
    }
    throw err;
  }
}

const DEFAULT_API_TIMEOUT_MS = 15_000;
const TRANSIENT_RETRY_STATUSES = new Set([502, 503, 504]);

function withTimeoutPromise<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return promise;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timed out after ${timeoutMs}ms`) as Error & { code?: string };
      err.code = 'REQUEST_TIMEOUT';
      reject(err);
    }, timeoutMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function createFetchSignalWithTimeout(
  externalSignal: AbortSignal | null | undefined,
  timeoutMs: number,
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const timer =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer) clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    },
  };
}

export async function apiRequest<T>(
  path: string,
  options: RequestInit & {
    requireAuth?: boolean;
    uploadTraceId?: string;
    timeoutMs?: number;
    retries?: number;
  } = {},
): Promise<T> {
  const {
    requireAuth = false,
    uploadTraceId,
    timeoutMs = DEFAULT_API_TIMEOUT_MS,
    retries,
    headers: customHeaders,
    signal: externalSignal,
    ...rest
  } = options;
  const headers = new Headers(customHeaders);

  if (uploadTraceId) {
    headers.set('X-TellTV-Upload-Trace', uploadTraceId);
  }
  if (!headers.has('Accept')) {
    headers.set('Accept', 'application/json');
  }

  if (!headers.has('X-TellTV-Lang')) {
    headers.set('X-TellTV-Lang', getStoredLanguage());
  }

  if (requireAuth || auth.currentUser) {
    const user = auth.currentUser;
    if (user) {
      const idToken = await withTimeoutPromise(
        user.getIdToken(),
        Math.min(10_000, Math.max(4_000, timeoutMs)),
        'Auth token',
      );
      headers.set('Authorization', `Bearer ${idToken}`);
    } else if (requireAuth) {
      throw new Error(
        getStoredLanguage() === 'es'
          ? 'Debes iniciar sesión para realizar esta operación.'
          : 'You must sign in to perform this action.',
      );
    }
  }

  try {
    const appCheckToken = await withTimeoutPromise(getAppCheckTokenHeader(), 4_000, 'AppCheck');
    if (appCheckToken) {
      headers.set('X-Firebase-AppCheck', appCheckToken);
    }
  } catch {
    // Non-blocking: proceed without AppCheck header if timed out transiently
  }

  if (rest.body && !(rest.body instanceof FormData) && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }

  const method = String(rest.method || 'GET').toUpperCase();
  const maxRetries = typeof retries === 'number' ? Math.max(0, Math.min(2, retries)) : method === 'GET' ? 1 : 0;
  const resolvedUrl = resolveApiUrl(path);

  const executeFetch = async (): Promise<Response> => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const { signal, cleanup, didTimeout } = createFetchSignalWithTimeout(externalSignal, timeoutMs);
      try {
        const response = await fetch(resolvedUrl, {
          credentials: 'same-origin',
          ...rest,
          headers,
          signal,
        });
        cleanup();
        if (
          attempt < maxRetries &&
          method === 'GET' &&
          TRANSIENT_RETRY_STATUSES.has(response.status)
        ) {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        return response;
      } catch (err) {
        cleanup();
        lastError = err;
        const abortedByCaller = Boolean(externalSignal?.aborted);
        if (abortedByCaller) {
          throw err;
        }
        const isTimeout = didTimeout();
        if (attempt < maxRetries && method === 'GET') {
          await new Promise((r) => setTimeout(r, 350 * (attempt + 1)));
          continue;
        }
        if (isTimeout) {
          const es = getStoredLanguage() === 'es';
          const timeoutErr = new Error(
            es
              ? 'La conexión tardó demasiado. Inténtalo de nuevo.'
              : 'The request took too long. Please try again.',
          ) as Error & { code?: string; status?: number; endpoint?: string };
          timeoutErr.code = 'REQUEST_TIMEOUT';
          timeoutErr.status = 408;
          timeoutErr.endpoint = `${method} ${path}`;
          throw timeoutErr;
        }
        throw lastError;
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Network request failed.');
  };

  const res = await executeFetch();

  const resolvedTraceId = res.headers.get('x-telltv-upload-trace') || uploadTraceId || '';
  const responseContentType = res.headers.get('content-type') || '';

  if (res.status === 204) {
    return undefined as T;
  }

  let rawText = await res.text();
  let payload: Record<string, unknown> | null = null;

  if (rawText.trim().length > 0) {
    try {
      const parsed: unknown = JSON.parse(rawText);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      } else if (Array.isArray(parsed)) {
        return parsed as unknown as T;
      }
    } catch {
      if (res.ok && method === 'GET') {
        await new Promise((r) => setTimeout(r, 350));
        const retryRes = await fetch(resolvedUrl, { credentials: 'same-origin', ...rest, headers });
        if (retryRes.status === 204) return undefined as T;
        rawText = await retryRes.text();
        try {
          const retryParsed: unknown = JSON.parse(rawText);
          if (retryParsed && typeof retryParsed === 'object' && !Array.isArray(retryParsed)) {
            payload = retryParsed as Record<string, unknown>;
          } else if (Array.isArray(retryParsed)) {
            return retryParsed as unknown as T;
          }
        } catch {
          const retryCt = retryRes.headers.get('content-type') || '';
          const retryTrace = retryRes.headers.get('x-telltv-upload-trace') || resolvedTraceId;
          const refPart = retryTrace ? ` [Ref: ${retryTrace}]` : '';
          throw new Error(
            getStoredLanguage() === 'es'
              ? `No se pudo obtener JSON válido en ${method} ${path} (HTTP ${retryRes.status}, ${retryCt || 'sin content-type'}).${refPart}`
              : `Could not parse valid JSON from ${method} ${path} (HTTP ${retryRes.status}, ${retryCt || 'no content-type'}).${refPart}`,
          );
        }
      } else {
        const trimmed = rawText.trimStart();
        const looksHtml =
          responseContentType.toLowerCase().includes('text/html') ||
          trimmed.startsWith('<') ||
          res.url.includes('__cookie_check');
        const safeResponseUrl = (() => {
          try {
            const u = new URL(res.url, window.location.origin);
            return u.pathname;
          } catch {
            return '';
          }
        })();
        console.error('[TELLTV-API-NONJSON]', {
          traceId: resolvedTraceId || undefined,
          method,
          path,
          status: res.status,
          redirected: res.redirected,
          responsePath: safeResponseUrl,
          contentType: responseContentType || 'none',
          bodyPreview: trimmed.replace(/\s+/g, ' ').slice(0, 120),
        });
        const refPart = resolvedTraceId ? ` [Ref: ${resolvedTraceId}]` : '';
        const es = getStoredLanguage() === 'es';
        const errMsg = looksHtml
          ? es
            ? `La petición ${method} ${path} recibió HTML (HTTP ${res.status}${res.redirected ? `, redirigido a ${safeResponseUrl || 'otra ruta'}` : ''}, tipo ${responseContentType || 'text/html'}) en lugar de JSON. Recarga la ventana de vista previa e intenta nuevamente.${refPart}`
            : `Request ${method} ${path} received HTML (HTTP ${res.status}${res.redirected ? `, redirected to ${safeResponseUrl || 'another route'}` : ''}, type ${responseContentType || 'text/html'}) instead of JSON. Reload and try again.${refPart}`
          : es
          ? `El servidor devolvió una respuesta no JSON en ${method} ${path} (HTTP ${res.status}, tipo ${responseContentType || 'desconocido'}).${refPart}`
          : `Server returned a non-JSON response for ${method} ${path} (HTTP ${res.status}, type ${responseContentType || 'unknown'}).${refPart}`;
        const err = new Error(errMsg) as Error & {
          status?: number;
          traceId?: string;
          endpoint?: string;
          contentType?: string;
          redirected?: boolean;
          nonJson?: boolean;
        };
        err.status = res.status;
        err.traceId = resolvedTraceId || undefined;
        err.endpoint = `${method} ${path}`;
        err.contentType = responseContentType;
        err.redirected = res.redirected;
        err.nonJson = true;
        throw err;
      }
    }
  }

  if (!res.ok) {
    const message =
      (payload && typeof payload.error === 'string' && payload.error) ||
      `HTTP Error ${res.status} on ${method} ${path}`;
    const err = new Error(message) as Error & {
      code?: string;
      status?: number;
      payload?: unknown;
      traceId?: string;
      endpoint?: string;
      diagnostics?: Record<string, unknown>;
    };
    err.code = payload && typeof payload.code === 'string' ? payload.code : undefined;
    err.status = res.status;
    err.payload = payload;
    err.traceId = resolvedTraceId || undefined;
    err.endpoint = `${method} ${path}`;
    err.diagnostics =
      payload && payload.diagnostics && typeof payload.diagnostics === 'object'
        ? (payload.diagnostics as Record<string, unknown>)
        : undefined;
    throw err;
  }

  if (!payload) {
    const refPart = resolvedTraceId ? ` [Ref: ${resolvedTraceId}]` : '';
    throw new Error(
      getStoredLanguage() === 'es'
        ? `El servidor devolvió una respuesta vacía en ${method} ${path} (HTTP ${res.status}).${refPart}`
        : `The server returned an empty response for ${method} ${path} (HTTP ${res.status}).${refPart}`,
    );
  }

  return payload as T;
}

export function uploadWithProgress(
  url: string,
  formData: FormData,
  idToken: string,
  onProgress: (percent: number) => void,
  appCheckToken?: string | null,
  uploadTraceId?: string,
): Promise<{
  ok: boolean;
  mediaUrl: string;
  previewUrl?: string;
  storageProvider?: 'supabase' | 'local';
  supabasePath?: string;
  storagePath?: string;
  fileHash: string;
  mimeType: string;
  fileSizeBytes: number;
}> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', resolveApiUrl(url), true);
    xhr.withCredentials = true;
    xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
    xhr.setRequestHeader('Accept', 'application/json');
    if (uploadTraceId) {
      xhr.setRequestHeader('X-TellTV-Upload-Trace', uploadTraceId);
    }
    if (appCheckToken) {
      xhr.setRequestHeader('X-Firebase-AppCheck', appCheckToken);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const pct = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress(pct);
      }
    };

    xhr.onload = () => {
      const traceHeader = xhr.getResponseHeader('x-telltv-upload-trace') || uploadTraceId || '';
      const ct = xhr.getResponseHeader('content-type') || '';
      const es = getStoredLanguage() === 'es';
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          onProgress(100);
          resolve(data);
        } else {
          const err = new Error(
            data.error || (es ? `Error subiendo archivo (${xhr.status})` : `File upload error (${xhr.status})`),
          ) as Error & {
            code?: string;
            payload?: unknown;
            traceId?: string;
            status?: number;
          };
          err.code = typeof data.code === 'string' ? data.code : undefined;
          err.payload = data;
          err.traceId = traceHeader || undefined;
          err.status = xhr.status;
          reject(err);
        }
      } catch {
        const refPart = traceHeader ? ` [Ref: ${traceHeader}]` : '';
        reject(
          new Error(
            es
              ? `Respuesta inválida del servidor durante la subida (HTTP ${xhr.status}, ${ct || 'sin content-type'}).${refPart}`
              : `Invalid server response during upload (HTTP ${xhr.status}, ${ct || 'no content-type'}).${refPart}`,
          ),
        );
      }
    };

    xhr.onerror = () =>
      reject(
        new Error(
          getStoredLanguage() === 'es'
            ? 'Conexión interrumpida durante la subida. Puedes reintentar.'
            : 'Connection interrupted during upload. You can retry.',
        ),
      );
    xhr.onabort = () =>
      reject(new Error(getStoredLanguage() === 'es' ? 'Subida cancelada.' : 'Upload cancelled.'));
    xhr.send(formData);
  });
}

function sendChunkXhr(
  url: string,
  chunk: Blob,
  idToken: string,
  onChunkProgress: (loadedInChunk: number) => void,
  appCheckToken?: string | null,
  uploadTraceId?: string,
): Promise<{ receivedBytes: number; totalBytes: number }> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('PUT', resolveApiUrl(url), true);
    xhr.timeout = 90000;
    xhr.withCredentials = true;
    xhr.setRequestHeader('Authorization', `Bearer ${idToken}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.setRequestHeader('Accept', 'application/json');
    if (uploadTraceId) {
      xhr.setRequestHeader('X-TellTV-Upload-Trace', uploadTraceId);
    }
    if (appCheckToken) {
      xhr.setRequestHeader('X-Firebase-AppCheck', appCheckToken);
    }

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) {
        onChunkProgress(event.loaded);
      }
    };

    xhr.onload = () => {
      const traceHeader = xhr.getResponseHeader('x-telltv-upload-trace') || uploadTraceId || '';
      const ct = xhr.getResponseHeader('content-type') || '';
      const es = getStoredLanguage() === 'es';
      try {
        const data = JSON.parse(xhr.responseText || '{}');
        if (xhr.status >= 200 && xhr.status < 300) {
          resolve({ receivedBytes: data.receivedBytes, totalBytes: data.totalBytes });
        } else {
          const err = new Error(
            data.error || (es ? `Error subiendo fragmento (${xhr.status})` : `Chunk upload error (${xhr.status})`),
          ) as Error & {
            expectedOffset?: number;
            traceId?: string;
            status?: number;
          };
          err.expectedOffset = data.expectedOffset;
          err.traceId = traceHeader || undefined;
          err.status = xhr.status;
          reject(err);
        }
      } catch {
        const refPart = traceHeader ? ` [Ref: ${traceHeader}]` : '';
        reject(
          new Error(
            es
              ? `Respuesta inválida del servidor al recibir fragmento (HTTP ${xhr.status}, ${ct || 'sin content-type'}).${refPart}`
              : `Invalid server response receiving chunk (HTTP ${xhr.status}, ${ct || 'no content-type'}).${refPart}`,
          ),
        );
      }
    };

    xhr.ontimeout = () => {
      const err = new Error(
        getStoredLanguage() === 'es'
          ? 'Tiempo de espera agotado enviando fragmento. Puedes reanudar desde donde quedó.'
          : 'Timed out sending chunk. You can resume from saved progress.',
      ) as Error & { code?: string };
      err.code = 'UPLOAD_CONNECTION_INTERRUPTED';
      reject(err);
    };
    xhr.onerror = () => {
      const err = new Error(
        getStoredLanguage() === 'es'
          ? 'Conexión interrumpida durante la subida. Puedes reanudar sin empezar de cero.'
          : 'Connection interrupted during upload. You can resume without starting over.',
      ) as Error & { code?: string };
      err.code = 'UPLOAD_CONNECTION_INTERRUPTED';
      reject(err);
    };
    xhr.onabort = () =>
      reject(new Error(getStoredLanguage() === 'es' ? 'Subida cancelada.' : 'Upload cancelled.'));
    xhr.send(chunk);
  });
}

export interface UploadStageInfo {
  stage: 'uploading' | 'verifying' | 'compressing' | 'uploading_storage' | 'preparing_p2p' | 'completed';
  uploadPercent: number;
  compressionPercent: number;
  storagePercent?: number;
  compressionPass?: number;
  totalPasses?: number;
  compressedBytes?: number;
  message?: string;
  resumedFromOffset?: number;
}

export interface UploadTimingMetrics {
  probeMs?: number;
  hashAndManifestMs?: number;
  supabaseAndConfirmMs?: number;
  totalFinalizeMs?: number;
  clientTransferMs?: number;
  clientFinalizeWaitMs?: number;
  clientTotalMs?: number;
  fileSizeBytes?: number;
  chunkCount?: number;
  chunkSizeBytes?: number;
  protocol?: 'tus' | 'standard' | 'local';
}

export interface UploadedVideoPayload {
  ok: boolean;
  mediaUrl: string;
  previewUrl?: string;
  storageProvider: 'supabase' | 'local';
  uploadProtocol?: 'tus' | 'standard' | 'local';
  supabasePath?: string;
  storagePath?: string;
  fileHash: string;
  mimeType: string;
  fileSizeBytes: number;
  originalFileSizeBytes?: number;
  wasCompressed?: boolean;
  wasModified?: boolean;
  seedSyncId?: string;
  p2pManifest?: import('../shared/p2p').P2pChunkManifest;
  durationSeconds?: number;
  aspectWidth?: number;
  aspectHeight?: number;
  uploadTraceId?: string;
  timings?: UploadTimingMetrics;
}

interface UploadCompleteOrPendingPayload extends Partial<UploadedVideoPayload> {
  ok?: boolean;
  pending?: boolean;
  recoverable?: boolean;
  uploadId?: string;
  status?: 'compressing' | 'uploading_storage' | 'completed' | 'failed' | 'interrupted_recoverable';
  compressionPercent?: number;
  storagePercent?: number;
  compressionPass?: number;
  totalPasses?: number;
  compressedBytes?: number;
  httpStatus?: number;
  diagnostics?: Record<string, unknown>;
  message?: string;
  error?: string;
  code?: string;
  traceId?: string;
  result?: UploadedVideoPayload;
}

export async function resumableVideoUpload(params: {
  file: File;
  reservationId: string;
  cycleId: string;
  segmentType: 'paid' | 'free';
  durationSeconds: number;
  isAdminLibrary?: boolean;
  uploadTraceId?: string;
  onProgress: (percent: number, resumedFromOffset?: number) => void;
  onStageProgress?: (info: UploadStageInfo) => void;
}): Promise<UploadedVideoPayload> {
  const {
    file,
    reservationId,
    cycleId,
    segmentType,
    durationSeconds,
    isAdminLibrary,
    onProgress,
    onStageProgress,
  } = params;
  const traceId = params.uploadTraceId || createUploadTraceId();
  const user = auth.currentUser;
  if (!user) {
    throw new Error(
      getStoredLanguage() === 'es'
        ? 'Sesión expirada. Inicia sesión nuevamente.'
        : 'Session expired. Please sign in again.',
    );
  }

  const fileFingerprint = `${file.name}:${file.size}:${file.lastModified}`;
  const initRes = await apiRequest<{
    ok: boolean;
    uploadId: string;
    offset: number;
    chunkSize: number;
    resumed: boolean;
  }>('/api/media/upload/init', {
    method: 'POST',
    requireAuth: true,
    uploadTraceId: traceId,
    body: JSON.stringify({
      reservationId,
      cycleId,
      segmentType,
      isAdminLibrary: Boolean(isAdminLibrary),
      fileName: file.name,
      mimeType: file.type || '',
      totalBytes: file.size,
      fileFingerprint,
      durationSeconds,
    }),
  });

  const clientStartMs = Date.now();
  let offset = initRes.offset;
  const chunkSize = initRes.chunkSize || 5 * 1024 * 1024;
  if (initRes.resumed && offset > 0) {
    const pct = Math.min(99, Math.round((offset / file.size) * 100));
    onProgress(pct, offset);
    onStageProgress?.({
      stage: 'uploading',
      uploadPercent: pct,
      compressionPercent: 0,
      resumedFromOffset: offset,
    });
  }

  let transientRetries = 0;
  let cachedChunk: { offset: number; end: number; blob: Blob } | null = null;
  while (offset < file.size) {
    const end = Math.min(file.size, offset + chunkSize);
    const chunkBlob: Blob =
      cachedChunk && cachedChunk.offset === offset && cachedChunk.end === end
        ? cachedChunk.blob
        : await readChunkAsStableBlob(file, offset, end);
    cachedChunk = { offset, end, blob: chunkBlob };

    const idToken = await user.getIdToken();
    const appCheckToken = await getAppCheckTokenHeader();

    try {
      const res = await sendChunkXhr(
        `/api/media/upload/chunk/${encodeURIComponent(initRes.uploadId)}?offset=${offset}`,
        chunkBlob,
        idToken,
        (loaded) => {
          const totalLoaded = Math.min(file.size, offset + loaded);
          const pct = Math.min(99, Math.round((totalLoaded / file.size) * 100));
          onProgress(pct);
          onStageProgress?.({
            stage: 'uploading',
            uploadPercent: pct,
            compressionPercent: 0,
          });
        },
        appCheckToken,
        traceId,
      );
      offset = res.receivedBytes;
      cachedChunk = null;
      transientRetries = 0;
      const pct = Math.min(99, Math.round((offset / file.size) * 100));
      onProgress(pct);
      onStageProgress?.({
        stage: 'uploading',
        uploadPercent: pct,
        compressionPercent: 0,
      });
    } catch (err) {
      if (isFileNotReadableError(err)) {
        throw createFileReferenceExpiredError();
      }
      const e = err as Error & { expectedOffset?: number };
      if (typeof e.expectedOffset === 'number' && e.expectedOffset >= 0 && e.expectedOffset <= file.size) {
        offset = e.expectedOffset;
        cachedChunk = null;
        continue;
      }
      if (transientRetries < 4) {
        transientRetries += 1;
        const backoffMs = Math.min(3000, 600 * transientRetries);
        await new Promise((r) => setTimeout(r, backoffMs));
        try {
          const syncRes = await apiRequest<{ offset?: number }>('/api/media/upload/init', {
            method: 'POST',
            requireAuth: true,
            uploadTraceId: traceId,
            body: JSON.stringify({
              reservationId,
              cycleId,
              segmentType,
              isAdminLibrary: Boolean(isAdminLibrary),
              fileName: file.name,
              mimeType: file.type || '',
              totalBytes: file.size,
              fileFingerprint,
              durationSeconds,
            }),
          });
          if (typeof syncRes?.offset === 'number' && syncRes.offset >= 0 && syncRes.offset <= file.size) {
            if (syncRes.offset !== offset) {
              cachedChunk = null;
            }
            offset = syncRes.offset;
          }
        } catch {
          // Keep current offset for retry
        }
        continue;
      }
      throw err;
    }
  }

  const clientTransferMs = Date.now() - clientStartMs;
  const finalizeWaitStartMs = Date.now();
  onProgress(100);
  onStageProgress?.({
    stage: 'verifying',
    uploadPercent: 100,
    compressionPercent: 100,
  });

  const initialComplete = await apiRequest<UploadCompleteOrPendingPayload>(
    `/api/media/upload/complete/${encodeURIComponent(initRes.uploadId)}?async=1`,
    {
      method: 'POST',
      requireAuth: true,
      uploadTraceId: traceId,
    },
  );

  let completeRes: UploadedVideoPayload | undefined;

  if (initialComplete?.pending) {
    onStageProgress?.({
      stage:
        typeof initialComplete.storagePercent === 'number'
          ? 'uploading_storage'
          : 'verifying',
      uploadPercent: 100,
      compressionPercent: 100,
      storagePercent: initialComplete.storagePercent,
      compressionPass: initialComplete.compressionPass,
      totalPasses: initialComplete.totalPasses,
      compressedBytes: initialComplete.compressedBytes,
      message: initialComplete.message,
    });

    const maxWaitMs = 15 * 60_000;
    const startedAtMs = Date.now();
    let consecutiveErrors = 0;
    let recoveryAttempted = false;

    while (Date.now() - startedAtMs < maxWaitMs) {
      await new Promise((r) => setTimeout(r, 450));
      let statusRes: UploadCompleteOrPendingPayload;
      try {
        statusRes = await apiRequest<UploadCompleteOrPendingPayload>(
          `/api/media/upload/status/${encodeURIComponent(initRes.uploadId)}`,
          {
            method: 'GET',
            requireAuth: true,
            uploadTraceId: traceId,
          },
        );
        consecutiveErrors = 0;
      } catch (pollErr) {
        consecutiveErrors += 1;
        if (consecutiveErrors >= 6) {
          throw pollErr;
        }
        continue;
      }

      if (statusRes.status === 'interrupted_recoverable') {
        if (!recoveryAttempted) {
          recoveryAttempted = true;
          const resumedComplete = await apiRequest<UploadCompleteOrPendingPayload>(
            `/api/media/upload/complete/${encodeURIComponent(initRes.uploadId)}?async=1`,
            {
              method: 'POST',
              requireAuth: true,
              uploadTraceId: traceId,
            },
          );
          if (!resumedComplete?.pending) {
            completeRes = resumedComplete as UploadedVideoPayload;
            break;
          }
          continue;
        }
        throw new Error(
          getStoredLanguage() === 'es'
            ? `No se pudo completar la subida. Inténtalo nuevamente. [Ref: ${traceId}]`
            : `Could not complete the upload. Please try again. [Ref: ${traceId}]`,
        );
      }

      if (statusRes.status === 'failed') {
        const errMsg =
          statusRes.error ||
          statusRes.message ||
          (getStoredLanguage() === 'es'
            ? 'No se pudo completar la subida del video.'
            : 'Could not complete the video upload.');
        const statusPart =
          typeof statusRes.httpStatus === 'number' && !errMsg.includes(`HTTP ${statusRes.httpStatus}`)
            ? ` (HTTP ${statusRes.httpStatus})`
            : '';
        const withRef = errMsg.includes('[Ref:')
          ? errMsg
          : `${errMsg}${statusPart} [Ref: ${statusRes.traceId || traceId}]`;
        const failErr = new Error(withRef) as Error & {
          code?: string;
          status?: number;
          diagnostics?: Record<string, unknown>;
          traceId?: string;
        };
        failErr.code = statusRes.code;
        failErr.status = statusRes.httpStatus;
        failErr.diagnostics = statusRes.diagnostics;
        failErr.traceId = statusRes.traceId || traceId;
        throw failErr;
      }

      if (statusRes.status === 'completed') {
        if (statusRes.result) {
          completeRes = statusRes.result;
          break;
        }
        throw new Error(
          getStoredLanguage() === 'es'
            ? `No se pudo confirmar la subida. Vuelve a intentarlo. [Ref: ${traceId}]`
            : `Could not confirm the upload. Please try again. [Ref: ${traceId}]`,
        );
      }

      const hasStorageProgress = typeof statusRes.storagePercent === 'number';
      onStageProgress?.({
        stage: hasStorageProgress ? 'uploading_storage' : 'verifying',
        uploadPercent: 100,
        compressionPercent: 100,
        storagePercent: hasStorageProgress
          ? Math.max(0, Math.min(100, statusRes.storagePercent!))
          : undefined,
        compressionPass: statusRes.compressionPass,
        totalPasses: statusRes.totalPasses,
        compressedBytes: statusRes.compressedBytes,
        message: statusRes.message,
      });
    }

    if (!completeRes) {
      throw new Error(
        getStoredLanguage() === 'es'
          ? `Tiempo de espera agotado subiendo el video. [Ref: ${traceId}]`
          : `Timed out uploading the video. [Ref: ${traceId}]`,
      );
    }
  } else {
    completeRes = initialComplete as UploadedVideoPayload;
  }

  if (!completeRes?.ok || !completeRes.mediaUrl) {
    throw new Error(
      getStoredLanguage() === 'es'
        ? `No se pudo confirmar la subida del video. [Ref: ${traceId}]`
        : `Could not confirm the video upload. [Ref: ${traceId}]`,
    );
  }
  if (completeRes.storageProvider === 'supabase' && !completeRes.supabasePath) {
    throw new Error(
      getStoredLanguage() === 'es'
        ? `No se pudo guardar el video. Inténtalo nuevamente. [Ref: ${traceId}]`
        : `Could not save the video. Please try again. [Ref: ${traceId}]`,
    );
  }

  const clientFinalizeWaitMs = Date.now() - finalizeWaitStartMs;
  const mergedTimings: UploadTimingMetrics = {
    ...(completeRes.timings || {}),
    clientTransferMs,
    clientFinalizeWaitMs,
    clientTotalMs: Date.now() - clientStartMs,
    chunkSizeBytes: chunkSize,
    fileSizeBytes: completeRes.fileSizeBytes,
  };
  onStageProgress?.({
    stage: 'preparing_p2p',
    uploadPercent: 100,
    compressionPercent: 100,
    storagePercent: 100,
    compressedBytes: completeRes.fileSizeBytes,
  });
  onProgress(100);
  return {
    ...completeRes,
    storageProvider: completeRes.storageProvider === 'supabase' ? 'supabase' : 'local',
    uploadTraceId: traceId,
    timings: mergedTimings,
  };
}

async function computeFileSha256Hex(file: File): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle) {
    // Sample head, middle, and tail slices (<= 1.5 MB total in RAM) so 100 MB - 2 GB files never bloat memory
    const SAMPLE_BYTES = 512 * 1024;
    const slices: Uint8Array[] = [];
    const size = Math.max(0, Number(file.size) || 0);
    slices.push(new TextEncoder().encode(`telltv_v2:${size}:${file.name}:${file.lastModified}:`));

    try {
      if (size <= SAMPLE_BYTES * 3) {
        const buf = await file.arrayBuffer();
        slices.push(new Uint8Array(buf));
      } else {
        const headBuf = await file.slice(0, SAMPLE_BYTES).arrayBuffer();
        const midStart = Math.max(0, Math.floor(size / 2) - Math.floor(SAMPLE_BYTES / 2));
        const midBuf = await file.slice(midStart, midStart + SAMPLE_BYTES).arrayBuffer();
        const tailBuf = await file.slice(Math.max(0, size - SAMPLE_BYTES), size).arrayBuffer();
        slices.push(new Uint8Array(headBuf), new Uint8Array(midBuf), new Uint8Array(tailBuf));
      }
    } catch (err) {
      if (isFileNotReadableError(err)) {
        throw createFileReferenceExpiredError();
      }
      throw err;
    }

    const totalLen = slices.reduce((acc, s) => acc + s.byteLength, 0);
    const combined = new Uint8Array(totalLen);
    let cursor = 0;
    for (const s of slices) {
      combined.set(s, cursor);
      cursor += s.byteLength;
    }

    const hashBuffer = await crypto.subtle.digest('SHA-256', combined);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }
  return `fallback_${file.size}_${file.lastModified}_${file.name.replace(/[^a-zA-Z0-9]/g, '')}`.slice(0, 64);
}

export async function uploadTempVideoToStorageOrServer(params: {
  file: File;
  videoId?: string;
  reservationId: string;
  cycleId: string;
  segmentType?: 'paid' | 'free';
  durationSeconds: number;
  isAdminLibrary?: boolean;
  uploadTraceId?: string;
  onProgress: (percent: number, resumedFromOffset?: number) => void;
  onStageProgress?: (info: UploadStageInfo) => void;
}): Promise<UploadedVideoPayload> {
  const {
    file,
    reservationId,
    cycleId,
    segmentType = 'free',
    durationSeconds,
    isAdminLibrary = false,
    onProgress,
    onStageProgress,
  } = params;
  const traceId = params.uploadTraceId || createUploadTraceId();
  const user = auth.currentUser;
  if (!user) {
    throw new Error(
      getStoredLanguage() === 'es'
        ? 'Sesión expirada. Inicia sesión nuevamente.'
        : 'Session expired. Please sign in again.',
    );
  }

  const fileHash = await computeFileSha256Hex(file);

  if (!isAdminLibrary && cycleId) {
    const dupCheck = await apiRequest<{ duplicate?: boolean }>(
      `/api/videos/check-duplicate?cycleId=${encodeURIComponent(cycleId)}&fileHash=${encodeURIComponent(fileHash)}`,
      { requireAuth: true, uploadTraceId: traceId },
    ).catch(() => ({ duplicate: false }));

    if (dupCheck?.duplicate) {
      throw new Error(
        getStoredLanguage() === 'es'
          ? 'Este archivo de video ya fue subido en el ciclo actual (prevención de duplicados).'
          : 'This video file was already uploaded in the current cycle (duplicate prevention).',
      );
    }
  }

  // Upload untouched original video (<= 40 MB) via resumable endpoints
  const serverRes = await resumableVideoUpload({
    file,
    reservationId,
    cycleId,
    segmentType,
    durationSeconds,
    isAdminLibrary,
    uploadTraceId: traceId,
    onProgress,
    onStageProgress,
  });
  return {
    ...serverRes,
    fileHash: serverRes.fileHash || fileHash,
    uploadTraceId: traceId,
  };
}

export async function fetchUploadQueueStatus(lang?: 'en' | 'es') {
  const qs = lang ? `?lang=${encodeURIComponent(lang)}` : '';
  return apiRequest<import('../types/telltv').UploadQueueSnapshot>(`/api/upload-queue/status${qs}`, {
    requireAuth: true,
  });
}

export async function setUploadQueueNotificationPreference(enabled: boolean) {
  return apiRequest<{ ok: boolean; notificationsEnabled: boolean }>(
    '/api/upload-queue/notifications/preference',
    {
      method: 'POST',
      requireAuth: true,
      body: JSON.stringify({ enabled }),
    },
  );
}

export async function ackUploadQueueNotification(reservationId?: string) {
  return apiRequest<{ ok: boolean; acknowledged: number }>(
    '/api/upload-queue/notifications/ack',
    {
      method: 'POST',
      requireAuth: true,
      body: JSON.stringify(reservationId ? { reservationId } : {}),
    },
  );
}

export async function fetchFcmPushStatus() {
  return apiRequest<{
    ok: boolean;
    notificationsEnabled: boolean;
    registeredDevicesCount: number;
    platforms: Array<'web' | 'android' | 'ios'>;
    serverConfigured: boolean;
  }>('/api/push/fcm-status', {
    requireAuth: true,
  });
}

export async function registerFcmPushToken(params: {
  token: string;
  platform: 'web' | 'android' | 'ios';
}) {
  return apiRequest<{
    ok: boolean;
    registeredDevicesCount: number;
    serverConfigured: boolean;
  }>('/api/push/fcm-token', {
    method: 'POST',
    requireAuth: true,
    body: JSON.stringify(params),
  });
}

export async function unregisterFcmPushToken(params: { token?: string; all?: boolean }) {
  return apiRequest<{
    ok: boolean;
    removed: number;
    registeredDevicesCount: number;
  }>('/api/push/fcm-token', {
    method: 'DELETE',
    requireAuth: true,
    body: JSON.stringify(params),
  });
}


export async function toggleVideoLike(videoId: string) {
  return apiRequest<{
    ok: boolean;
    videoId: string;
    liked: boolean;
    totalLikes: number;
    cycleId: string;
    ownerId: string;
  }>(`/api/videos/${encodeURIComponent(videoId)}/like`, {
    method: 'POST',
    requireAuth: true,
  });
}

export async function fetchVideoLikes(videoId: string) {
  return apiRequest<import('../types/telltv').VideoLikesSummary>(
    `/api/videos/${encodeURIComponent(videoId)}/likes`,
  );
}

export async function fetchDailyRankings(cycleId?: string) {
  const qs = cycleId ? `?cycleId=${encodeURIComponent(cycleId)}` : '';
  return apiRequest<{
    ok: boolean;
    ranking: import('../types/telltv').DailyWinnerRanking | null;
    latestRanking: import('../types/telltv').DailyWinnerRanking | null;
  }>(`/api/rankings/daily${qs}`);
}

export interface P2pSeedSessionDescriptor {
  videoId: string;
  cycleId: string;
  segmentNumber: number;
  startEpochMs: number;
  endEpochMs: number;
  p2pManifest: import('../shared/p2p').P2pChunkManifest;
  p2pSignalToken: string;
}

export async function fetchP2pSeedSessions() {
  return apiRequest<{
    ok: boolean;
    p2pOnly: true;
    iceServers: Array<{ urls: string | string[] }>;
    sessions: P2pSeedSessionDescriptor[];
  }>('/api/p2p/seed-sessions', {
    requireAuth: true,
  });
}




