import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { createTellTvApp, type VerifiedFirebaseUser } from '../server.ts';
import type { StorageObjectAdapter, StorageObjectMetadata } from '../server-storage.ts';
import { shouldShowTutorial } from '../src/shared/tutorial.ts';

class MockStorageAdapter implements StorageObjectAdapter {
  public objects = new Map<string, { data: Buffer; metadata: StorageObjectMetadata }>();
  public async deleteObject(): Promise<void> {}
  public async objectExists(): Promise<boolean> {
    return false;
  }
  public async getObjectMetadata(): Promise<StorageObjectMetadata | null> {
    return null;
  }
  public async listObjects() {
    return [];
  }
}

async function startHttpApp(app: Parameters<typeof http.createServer>[0]) {
  const server = http.createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Bind failed');
  return { server, baseUrl: `http://127.0.0.1:${addr.port}` };
}

async function apiJson<T>(
  baseUrl: string,
  route: string,
  opts: { method?: string; token?: string; body?: unknown } = {},
): Promise<{ status: number; data: T }> {
  const headers: Record<string, string> = {};
  if (opts.token) headers.Authorization = `Bearer ${opts.token}`;
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const resp = await fetch(`${baseUrl}${route}`, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await resp.text();
  return { status: resp.status, data: (text ? JSON.parse(text) : {}) as T };
}

describe('Tell TV — Auth Profile Resilience & UID/Version Onboarding Tutorial Persistence', () => {
  let tmpDir: string;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'telltv-tut-'));
  });

  after(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('persists tutorial state per UID and version across restarts, enforces guest 401, and avoids repeats', async () => {
    const appDir = path.join(tmpDir, 'app');
    const storageAdapter = new MockStorageAdapter();
    const tokens = new Map<string, VerifiedFirebaseUser>([
      [
        'tok_a',
        { uid: 'uid_alpha', email: 'alpha@telltv.test', emailVerified: true, signInProvider: 'password', providerIds: ['password'] },
      ],
      [
        'tok_b',
        { uid: 'uid_beta', email: 'beta@telltv.test', emailVerified: true, signInProvider: 'password', providerIds: ['password'] },
      ],
    ]);
    const verifier = async (tok: string) => {
      const u = tokens.get(tok);
      if (!u) throw new Error('Unauthorized');
      return u;
    };

    let instance = await createTellTvApp({
      dataDir: appDir,
      env: 'sandbox',
      storageAdapter,
      verifyTokenOverride: verifier,
      enableAutoSweep: false,
      mountFrontend: false,
      disableHlsPrewarm: true,
    });
    let { server, baseUrl } = await startHttpApp(instance.app as unknown as Parameters<typeof http.createServer>[0]);

    try {
      const nowIso = new Date().toISOString();
      instance.db.upsertAuthIndex({
        uid: 'uid_alpha',
        username: 'alphauser',
        channelName: 'channelalphauser',
        email: 'alpha@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });
      instance.db.upsertAuthIndex({
        uid: 'uid_beta',
        username: 'betauser',
        channelName: 'channelbetauser',
        email: 'beta@telltv.test',
        status: 'active',
        updatedAt: nowIso,
      });

      // 1. Unauthenticated guests get 401 (never allowed to touch tutorial endpoints)
      const guestMe = await apiJson(baseUrl, '/api/profile/me');
      assert.equal(guestMe.status, 401);
      const guestTutGet = await apiJson(baseUrl, '/api/profile/tutorial');
      assert.equal(guestTutGet.status, 401);
      const guestTutPut = await apiJson(baseUrl, '/api/profile/tutorial', {
        method: 'PUT',
        body: { version: 1, status: 'completed', completedTours: ['turnos'] },
      });
      assert.equal(guestTutPut.status, 401);

      // 2. New accounts start with null tutorialState -> shouldShowTutorial = true
      const meA0 = await apiJson<{ tutorialState: null | { version: number; status: string } }>(
        baseUrl,
        '/api/profile/me',
        { token: 'tok_a' },
      );
      assert.equal(meA0.status, 200);
      assert.equal(meA0.data.tutorialState, null);
      assert.equal(shouldShowTutorial(null, 1), true);

      // 3. Invalid payload rejected with 400
      const badStatus = await apiJson(baseUrl, '/api/profile/tutorial', {
        method: 'PUT',
        token: 'tok_a',
        body: { version: 1, status: 'hacked', completedTours: [] },
      });
      assert.equal(badStatus.status, 400);

      // 4. User A completes v1 tutorial
      const saveA = await apiJson<{
        ok: boolean;
        tutorialState: { version: number; status: string; completedTours: string[] };
      }>(baseUrl, '/api/profile/tutorial', {
        method: 'PUT',
        token: 'tok_a',
        body: { version: 1, status: 'completed', completedTours: ['turnos', 'live', 'profile'] },
      });
      assert.equal(saveA.status, 200);
      assert.equal(saveA.data.tutorialState.version, 1);
      assert.equal(saveA.data.tutorialState.status, 'completed');
      assert.deepEqual(saveA.data.tutorialState.completedTours, ['turnos', 'live', 'profile']);

      // 5. User B skips v1 tutorial independently
      const saveB = await apiJson<{
        ok: boolean;
        tutorialState: { version: number; status: string; completedTours: string[] };
      }>(baseUrl, '/api/profile/tutorial', {
        method: 'PUT',
        token: 'tok_b',
        body: { version: 1, status: 'skipped', completedTours: [] },
      });
      assert.equal(saveB.status, 200);
      assert.equal(saveB.data.tutorialState.status, 'skipped');

      // 6. Full SQLite close + Express restart -> verify BOTH accounts stay persisted!
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));

      instance = await createTellTvApp({
        dataDir: appDir,
        env: 'sandbox',
        storageAdapter,
        verifyTokenOverride: verifier,
        enableAutoSweep: false,
        mountFrontend: false,
        disableHlsPrewarm: true,
      });
      ({ server, baseUrl } = await startHttpApp(instance.app as unknown as Parameters<typeof http.createServer>[0]));

      const meA1 = await apiJson<{
        tutorialState: { version: number; status: 'pending' | 'completed' | 'skipped'; completedTours: Array<'turnos' | 'live' | 'profile'> };
      }>(baseUrl, '/api/profile/me', { token: 'tok_a' });
      assert.equal(meA1.status, 200);
      assert.equal(meA1.data.tutorialState.status, 'completed');
      assert.equal(meA1.data.tutorialState.version, 1);
      assert.equal(shouldShowTutorial(meA1.data.tutorialState, 1), false, 'v1 completed must NOT repeat');
      assert.equal(shouldShowTutorial(meA1.data.tutorialState, 2), true, 'v2 bump must show once');

      const meB1 = await apiJson<{
        tutorialState: { version: number; status: 'pending' | 'completed' | 'skipped'; completedTours: Array<'turnos' | 'live' | 'profile'> };
      }>(baseUrl, '/api/profile/me', { token: 'tok_b' });
      assert.equal(meB1.status, 200);
      assert.equal(meB1.data.tutorialState.status, 'skipped');
      assert.equal(shouldShowTutorial(meB1.data.tutorialState, 1), false, 'v1 skipped must NOT repeat');
      assert.equal(shouldShowTutorial(meB1.data.tutorialState, 2), true, 'v2 bump must show once');
    } finally {
      instance.stopTimers();
      instance.db.db.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
