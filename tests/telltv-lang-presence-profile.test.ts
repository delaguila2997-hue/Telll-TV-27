import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import type { StorageObjectAdapter, StorageObjectMetadata } from '../server-storage.ts';
import {
  DEFAULT_LANGUAGE,
  getStoredLanguage,
  TRANSLATIONS,
  translateReservationStatus,
  translateVideoStatusLabel,
} from '../src/shared/i18n.ts';
import { getTellTvTerms } from '../src/shared/terms.ts';

class MemoryStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();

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

async function startHttpApp(app: import('express').Express): Promise<{
  server: http.Server;
  baseUrl: string;
}> {
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === 'string') {
    throw new Error('Failed to bind ephemeral port.');
  }
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T = Record<string, unknown>>(
  baseUrl: string,
  urlPath: string,
  options: {
    method?: string;
    token?: string;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (options.token) {
    headers.Authorization = `Bearer ${options.token}`;
  }
  let bodyStr: string | undefined;
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
    bodyStr = JSON.stringify(options.body);
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method: options.method || 'GET',
    headers,
    body: bodyStr,
  });
  const text = await resp.text();
  let data: T;
  try {
    data = JSON.parse(text) as T;
  } catch {
    data = { raw: text } as unknown as T;
  }
  return { status: resp.status, data };
}

// Valid 1x1 transparent PNG (68 bytes)
const VALID_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
);

function collectLeafPaths(obj: unknown, prefix = ''): Map<string, string> {
  const map = new Map<string, string>();
  if (typeof obj === 'string') {
    map.set(prefix, obj);
    return map;
  }
  if (Array.isArray(obj)) {
    obj.forEach((item, idx) => {
      for (const [k, v] of collectLeafPaths(item, `${prefix}[${idx}]`)) {
        map.set(k, v);
      }
    });
    return map;
  }
  if (obj && typeof obj === 'object') {
    for (const [key, val] of Object.entries(obj)) {
      const nextPrefix = prefix ? `${prefix}.${key}` : key;
      for (const [k, v] of collectLeafPaths(val, nextPrefix)) {
        map.set(k, v);
      }
    }
  }
  return map;
}

describe('TELL TV — EN/ES Language Support, Live Viewer Presence, Profile Bio/Avatar Persistence & GT Removal', () => {
  let tmpDir = '';
  let httpServer: http.Server | null = null;
  let stopTimers: (() => void) | null = null;
  let baseUrl = '';
  let uploadsDir = '';

  const tokenMap = new Map<string, VerifiedFirebaseUser>([
    [
      'tok_user_1',
      {
        uid: 'uid_profile_1',
        email: 'creator1@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
    [
      'tok_user_2',
      {
        uid: 'uid_viewer_2',
        email: 'viewer2@telltv.test',
        emailVerified: true,
        authTimeSec: Math.floor(Date.now() / 1000),
      },
    ],
  ]);

  before(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-lang-presence-'));
    const result = await createTellTvApp({
      dataDir: tmpDir,
      uploadsDir: path.join(tmpDir, 'uploads'),
      storageAdapter: new MemoryStorageAdapter(),
      supabaseAdapter: null,
      enableAutoSweep: false,
      mountFrontend: false,
      presenceTtlMs: 500,
      verifyTokenOverride: async (token) => {
        const match = tokenMap.get(token);
        if (!match) throw new Error('Invalid test token');
        return match;
      },
    });
    stopTimers = result.stopTimers;
    uploadsDir = result.uploadsDir;
    const started = await startHttpApp(result.app);
    httpServer = started.server;
    baseUrl = started.baseUrl;
  });

  after(async () => {
    stopTimers?.();
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
    }
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('defaults to English (en) and persists account language preference across sessions and re-syncs', async () => {
    assert.equal(DEFAULT_LANGUAGE, 'en');
    assert.equal(getStoredLanguage(), 'en');

    const syncRes = await apiJson<{
      ok: boolean;
      language: string;
      bio: string;
    }>(baseUrl, '/api/auth/sync-index', {
      method: 'POST',
      token: 'tok_user_1',
      body: {
        username: 'lang_tester',
        fullName: 'Alex Rivera',
        location: 'Madrid',
      },
    });
    assert.equal(syncRes.status, 200);
    assert.equal(syncRes.data.language, 'en');

    const meDefault = await apiJson<{
      ok: boolean;
      language: string;
      profile: { language: string; bio: string };
    }>(baseUrl, '/api/profile/me', {
      token: 'tok_user_1',
    });
    assert.equal(meDefault.status, 200);
    assert.equal(meDefault.data.language, 'en');
    assert.equal(meDefault.data.profile.language, 'en');

    const invalidPref = await apiJson(baseUrl, '/api/profile/preferences', {
      method: 'PATCH',
      token: 'tok_user_1',
      body: { language: 'fr' },
    });
    assert.equal(invalidPref.status, 400);

    const setEs = await apiJson<{ ok: boolean; language: string }>(baseUrl, '/api/profile/preferences', {
      method: 'PATCH',
      token: 'tok_user_1',
      body: { language: 'es' },
    });
    assert.equal(setEs.status, 200);
    assert.equal(setEs.data.language, 'es');

    // Re-sync without explicit language field must NOT overwrite saved Spanish preference
    const resyncPartial = await apiJson<{ ok: boolean; language: string }>(baseUrl, '/api/auth/sync-index', {
      method: 'POST',
      token: 'tok_user_1',
      body: {
        username: 'lang_tester',
      },
    });
    assert.equal(resyncPartial.status, 200);
    assert.equal(resyncPartial.data.language, 'es');

    // Fresh profile fetch preserves 'es'
    const meAfterRelogin = await apiJson<{ ok: boolean; language: string; profile: { language: string } }>(
      baseUrl,
      '/api/profile/me',
      { token: 'tok_user_1' },
    );
    assert.equal(meAfterRelogin.status, 200);
    assert.equal(meAfterRelogin.data.language, 'es');
    assert.equal(meAfterRelogin.data.profile.language, 'es');

    // Switch back to 'en'
    const setEn = await apiJson<{ ok: boolean; language: string }>(baseUrl, '/api/profile/preferences', {
      method: 'PATCH',
      token: 'tok_user_1',
      body: { language: 'en' },
    });
    assert.equal(setEn.status, 200);
    assert.equal(setEn.data.language, 'en');
  });

  it('tracks real-time active channel viewers via heartbeat, UID/session deduplication, SSE stream, leave beacon, and TTL expiry', async () => {
    const initialRes = await apiJson<{ ok: boolean; activeViewers: number }>(baseUrl, '/api/channel/viewers');
    assert.equal(initialRes.status, 200);
    assert.equal(initialRes.data.activeViewers, 0);

    // Anonymous viewer session 1 joins
    const hb1 = await apiJson<{ ok: boolean; activeViewers: number }>(
      baseUrl,
      '/api/channel/presence/heartbeat',
      {
        method: 'POST',
        body: { sessionId: 'anon_sess_alpha' },
      },
    );
    assert.equal(hb1.status, 200);
    assert.equal(hb1.data.activeViewers, 1);

    // Duplicate heartbeat from same anonymous session stays 1
    const hb1Dup = await apiJson<{ ok: boolean; activeViewers: number }>(
      baseUrl,
      '/api/channel/presence/heartbeat',
      {
        method: 'POST',
        body: { sessionId: 'anon_sess_alpha' },
      },
    );
    assert.equal(hb1Dup.status, 200);
    assert.equal(hb1Dup.data.activeViewers, 1);

    // Authenticated viewer 2 opens two browser tabs -> counts as 1 viewer (UID deduplicated) -> total 2
    const hb2a = await apiJson<{ ok: boolean; activeViewers: number }>(
      baseUrl,
      '/api/channel/presence/heartbeat',
      {
        method: 'POST',
        token: 'tok_user_2',
        body: { sessionId: 'auth_tab_1' },
      },
    );
    assert.equal(hb2a.status, 200);
    assert.equal(hb2a.data.activeViewers, 2);

    const hb2b = await apiJson<{ ok: boolean; activeViewers: number }>(
      baseUrl,
      '/api/channel/presence/heartbeat',
      {
        method: 'POST',
        token: 'tok_user_2',
        body: { sessionId: 'auth_tab_2' },
      },
    );
    assert.equal(hb2b.status, 200);
    assert.equal(hb2b.data.activeViewers, 2);

    // /api/schedule/now exposes accurate activeViewers
    const nowRes = await apiJson<{ activeViewers: number }>(baseUrl, '/api/schedule/now');
    assert.equal(nowRes.status, 200);
    assert.equal(nowRes.data.activeViewers, 2);

    // Open SSE stream to verify initial payload + live updates
    const sseEvents: number[] = [];
    const sseAbort = new AbortController();
    const sseResp = await fetch(`${baseUrl}/api/channel/viewers/stream`, {
      signal: sseAbort.signal,
    });
    assert.equal(sseResp.status, 200);
    assert.ok(sseResp.body);
    const reader = sseResp.body.getReader();
    const decoder = new TextDecoder();

    const readEventsUntil = async (predicate: () => boolean, timeoutMs = 1500) => {
      const deadline = Date.now() + timeoutMs;
      let buffer = '';
      while (!predicate() && Date.now() < deadline) {
        const chunkPromise = reader.read();
        const timeoutPromise = new Promise<{ done: true; value: undefined }>((resolve) =>
          setTimeout(() => resolve({ done: true, value: undefined }), Math.max(20, deadline - Date.now())),
        );
        const { done, value } = await Promise.race([chunkPromise, timeoutPromise]);
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            const line = frame
              .split('\n')
              .find((l) => l.startsWith('data:'));
            if (line) {
              const payload = JSON.parse(line.slice(5).trim()) as { type?: string; activeViewers?: number };
              if (payload.type === 'viewers' && typeof payload.activeViewers === 'number') {
                sseEvents.push(payload.activeViewers);
              }
            }
          }
        }
        if (done) break;
      }
    };

    await readEventsUntil(() => sseEvents.length >= 1);
    assert.equal(sseEvents[0], 2);

    // Anonymous viewer leaves cleanly via sendBeacon text/plain payload
    const leaveResp = await fetch(`${baseUrl}/api/channel/presence/leave`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ sessionId: 'anon_sess_alpha' }),
    });
    assert.equal(leaveResp.status, 200);
    const leaveData = (await leaveResp.json()) as { ok: boolean; activeViewers: number };
    assert.equal(leaveData.activeViewers, 1);

    await readEventsUntil(() => sseEvents.includes(1));
    assert.ok(sseEvents.includes(1), `Expected SSE events to include 1, got ${JSON.stringify(sseEvents)}`);

    // Wait past presenceTtlMs (500ms) for remaining sessions to expire to 0
    await new Promise((r) => setTimeout(r, 620));
    const afterExpiry = await apiJson<{ ok: boolean; activeViewers: number }>(
      baseUrl,
      '/api/channel/viewers',
    );
    assert.equal(afterExpiry.status, 200);
    assert.equal(afterExpiry.data.activeViewers, 0);

    sseAbort.abort();
    await reader.cancel().catch(() => {});
  });

  it('persists user biography verbatim without auto-translation and restores profile avatars from SQLite across file cleanup', async () => {
    const rawBio = 'Grabando historias reales desde mi ciudad cada semana. 🎥';
    const bioRes = await apiJson<{ ok: boolean; bio: string }>(baseUrl, '/api/profile/bio', {
      method: 'PATCH',
      token: 'tok_user_1',
      body: { bio: rawBio },
    });
    assert.equal(bioRes.status, 200);
    assert.equal(bioRes.data.bio, rawBio);

    // Partial sync-index without bio must preserve existing bio
    const partialSync = await apiJson<{ ok: boolean; bio: string }>(baseUrl, '/api/auth/sync-index', {
      method: 'POST',
      token: 'tok_user_1',
      body: { username: 'lang_tester' },
    });
    assert.equal(partialSync.status, 200);
    assert.equal(partialSync.data.bio, rawBio);

    // Public profile serves raw untranslated bio
    const publicRes = await apiJson<{
      ok: boolean;
      profile: { bio: string; username: string };
    }>(baseUrl, '/api/profile/public/uid_profile_1');
    assert.equal(publicRes.status, 200);
    assert.equal(publicRes.data.profile.bio, rawBio);

    // Upload avatar image (multipart/form-data)
    const form = new FormData();
    form.append('kind', 'avatar');
    form.append('file', new Blob([VALID_PNG_BYTES], { type: 'image/png' }), 'avatar.png');

    const uploadResp = await fetch(`${baseUrl}/api/media/upload`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok_user_1' },
      body: form,
    });
    assert.equal(uploadResp.status, 200);
    const uploadJson = (await uploadResp.json()) as {
      ok: boolean;
      mediaUrl: string;
      mimeType: string;
    };
    assert.equal(uploadJson.ok, true);
    assert.ok(uploadJson.mediaUrl.startsWith('/api/media/'));
    assert.equal(uploadJson.mimeType, 'image/png');

    // Persist avatar URL in auth_index
    const savePhoto = await apiJson<{ ok: boolean; photoUrl: string; bio: string }>(
      baseUrl,
      '/api/auth/sync-index',
      {
        method: 'POST',
        token: 'tok_user_1',
        body: {
          username: 'lang_tester',
          photoUrl: uploadJson.mediaUrl,
        },
      },
    );
    assert.equal(savePhoto.status, 200);
    assert.equal(savePhoto.data.photoUrl, uploadJson.mediaUrl);
    assert.equal(savePhoto.data.bio, rawBio);

    // Fetch avatar normally
    const avatarFetch1 = await fetch(`${baseUrl}${uploadJson.mediaUrl}`);
    assert.equal(avatarFetch1.status, 200);
    assert.equal(avatarFetch1.headers.get('content-type'), 'image/png');
    const bytes1 = Buffer.from(await avatarFetch1.arrayBuffer());
    assert.deepEqual(bytes1, VALID_PNG_BYTES);

    // Delete local file from uploadsDir to simulate ephemeral filesystem reset/restart
    const avatarFileName = decodeURIComponent(uploadJson.mediaUrl.replace('/api/media/', ''));
    const localAvatarPath = path.join(uploadsDir, avatarFileName);
    assert.ok(fs.existsSync(localAvatarPath));
    fs.unlinkSync(localAvatarPath);
    assert.ok(!fs.existsSync(localAvatarPath));

    // Fetch avatar again -> must restore from SQLite avatar_blobs and return exact PNG bytes (NOT SVG fallback)
    const avatarFetch2 = await fetch(`${baseUrl}${uploadJson.mediaUrl}`);
    assert.equal(avatarFetch2.status, 200);
    assert.equal(avatarFetch2.headers.get('content-type'), 'image/png');
    const bytes2 = Buffer.from(await avatarFetch2.arrayBuffer());
    assert.deepEqual(bytes2, VALID_PNG_BYTES);
    assert.ok(fs.existsSync(localAvatarPath));

    // Syncing empty photoUrl without clearPhoto:true preserves saved photo
    const syncEmptyPhoto = await apiJson<{ ok: boolean; photoUrl: string }>(
      baseUrl,
      '/api/auth/sync-index',
      {
        method: 'POST',
        token: 'tok_user_1',
        body: {
          username: 'lang_tester',
          photoUrl: '',
        },
      },
    );
    assert.equal(syncEmptyPhoto.status, 200);
    assert.equal(syncEmptyPhoto.data.photoUrl, uploadJson.mediaUrl);

    // Public & private profile both retain photoUrl and bio
    const meFinal = await apiJson<{
      ok: boolean;
      profile: { photoUrl: string; bio: string };
    }>(baseUrl, '/api/profile/me', { token: 'tok_user_1' });
    assert.equal(meFinal.status, 200);
    assert.equal(meFinal.data.profile.photoUrl, uploadJson.mediaUrl);
    assert.equal(meFinal.data.profile.bio, rawBio);

    // Explicit clearPhoto:true clears it cleanly
    const cleared = await apiJson<{ ok: boolean; photoUrl: string }>(
      baseUrl,
      '/api/auth/sync-index',
      {
        method: 'POST',
        token: 'tok_user_1',
        body: {
          username: 'lang_tester',
          clearPhoto: true,
        },
      },
    );
    assert.equal(cleared.status, 200);
    assert.equal(cleared.data.photoUrl, '');
  });

  it('maintains full EN/ES dictionary parity and removes visible GT/Guatemala schedule labels from UI views', () => {
    const enLeaves = collectLeafPaths(TRANSLATIONS.en);
    const esLeaves = collectLeafPaths(TRANSLATIONS.es);

    assert.equal(
      enLeaves.size,
      esLeaves.size,
      `EN (${enLeaves.size}) and ES (${esLeaves.size}) dictionary key counts must match`,
    );

    for (const [key, enVal] of enLeaves.entries()) {
      assert.ok(esLeaves.has(key), `Missing ES translation key: ${key}`);
      assert.ok(enVal.trim().length > 0, `Empty EN translation value at ${key}`);
      assert.ok((esLeaves.get(key) || '').trim().length > 0, `Empty ES translation value at ${key}`);
    }

    assert.equal(translateVideoStatusLabel('scheduled', 'Programado', 'en'), 'Scheduled');
    assert.equal(translateVideoStatusLabel('scheduled', 'Programado', 'es'), 'Programado');
    assert.equal(translateReservationStatus('reserved_pending_video', 'en'), 'Pending video upload');
    assert.equal(translateReservationStatus('reserved_pending_video', 'es'), 'Falta subir video');

    for (const lang of ['en', 'es'] as const) {
      const terms = getTellTvTerms(lang);
      assert.ok(!/\bGT\b/i.test(terms.content), `Terms (${lang}) must not contain GT label`);
      assert.ok(!/Guatemala/i.test(terms.content), `Terms (${lang}) must not contain Guatemala label`);
    }

    const uiFilesToAudit = [
      'index.html',
      'src/components/broadcast/LiveBroadcastView.tsx',
      'src/components/turnos/TurnosView.tsx',
      'src/components/profile/SettingsModal.tsx',
      'src/components/auth/SplashAndWelcome.tsx',
      'src/components/creator/CreatorApp.tsx',
    ];
    for (const relPath of uiFilesToAudit) {
      const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
      const cleaned = src
        .replace(/guatemalaTimeLabel/g, '')
        .replace(/\.replace\(\/\\s\*GT\\b\/gi,\s*''\)/g, '');
      assert.ok(!/Hora oficial/i.test(cleaned), `${relPath} must not contain 'Hora oficial'`);
      assert.ok(!/Guatemala/i.test(cleaned), `${relPath} must not contain 'Guatemala'`);
      assert.ok(!/\bGT\b/.test(cleaned), `${relPath} must not contain visible 'GT' label`);
    }
  });
});
