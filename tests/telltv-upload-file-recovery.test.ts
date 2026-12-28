import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

// Verify i18n strings and API helpers directly without browser runtime dependencies.
const root = process.cwd();
const apiSource = fs.readFileSync(path.join(root, 'src/lib/api.ts'), 'utf8');
const modalSource = fs.readFileSync(path.join(root, 'src/components/turnos/VideoUploadModal.tsx'), 'utf8');
const i18nSource = fs.readFileSync(path.join(root, 'src/shared/i18n.ts'), 'utf8');

async function run() {
  // 1. Structural & safety assertions on upload snapshot and recovery wiring.
  assert.match(modalSource, /new File\(\[bytes\], chosen\.name/, 'VideoUploadModal must snapshot chosen <=40 MiB file into heap memory');
  assert.match(modalSource, /isFileNotReadableError/, 'VideoUploadModal must detect expired file handles');
  assert.match(modalSource, /reselectSameVideoBtn/, 'VideoUploadModal must offer one-tap re-select when file access expires');
  assert.match(modalSource, /setSelectedFile\(null\)/, 'VideoUploadModal must release memory snapshot once seed setup finishes');

  assert.match(apiSource, /export function isFileNotReadableError/, 'api.ts must export isFileNotReadableError');
  assert.match(apiSource, /readChunkAsStableBlob/, 'api.ts must materialize slices into stable Blobs before XHR send');
  assert.match(apiSource, /cachedChunk/, 'api.ts must reuse materialized chunk Blob across transient retries');
  assert.match(apiSource, /UPLOAD_CONNECTION_INTERRUPTED/, 'api.ts must tag XHR network/timeout errors cleanly');
  assert.match(apiSource, /FILE_REFERENCE_EXPIRED/, 'api.ts must throw FILE_REFERENCE_EXPIRED immediately without wasting retries');

  // 2. Ensure new ES/EN copy is strictly jargon-free.
  const newCopyMatches =
    i18nSource.match(/(?:fileReferenceExpiredErr|reselectSameVideoBtn):[^\n]*(?:\n\s*'[^']*')?/g) || [];
  assert.ok(newCopyMatches.length >= 6, 'Both EN and ES translations plus interface must define expired-file recovery copy');
  const forbiddenRe = /\b(p2p|webrtc|ice|sha-256|sha256|mp4|notreadableerror|domexception|manifest|chunk|supabase|xhr|content:\/\/)\b/i;
  for (const snippet of newCopyMatches) {
    assert.ok(!forbiddenRe.test(snippet), `Public upload copy contains jargon: ${snippet}`);
  }

  // 3. Behavioral test of isFileNotReadableError & resumableVideoUpload via esbuild with stubbed firebase auth.
  const store = new Map<string, string>();
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      location: { origin: 'http://localhost:3000', protocol: 'http:', host: 'localhost:3000' },
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => store.set(k, v),
      },
      navigator: { userAgent: 'node-test' },
    },
  });

  const esbuild = await import('esbuild');
  const os = await import('node:os');
  const { pathToFileURL } = await import('node:url');
  const outFile = path.join(os.tmpdir(), `telltv-api-test-${Date.now()}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(root, 'src/lib/api.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: outFile,
    define: { 'import.meta.env': '{}' },
    plugins: [
      {
        name: 'stub-firebase-and-runtime',
        setup(build) {
          build.onResolve({ filter: /^\.\/firebase$/ }, () => ({
            path: 'firebase-stub',
            namespace: 'stub',
          }));
          build.onResolve({ filter: /^\.\/runtimeConfig$/ }, () => ({
            path: 'runtime-stub',
            namespace: 'stub',
          }));
          build.onLoad({ filter: /^firebase-stub$/, namespace: 'stub' }, () => ({
            contents: `
              export const auth = { currentUser: { uid: 'u_test', getIdToken: async () => 'fake-token' } };
              export const getAppCheckTokenHeader = async () => null;
            `,
            loader: 'js',
          }));
          build.onLoad({ filter: /^runtime-stub$/, namespace: 'stub' }, () => ({
            contents: `export const resolveApiUrl = (p) => 'http://localhost:3000' + p;`,
            loader: 'js',
          }));
        },
      },
    ],
  });

  const apiMod = await import(pathToFileURL(outFile).href);
  const { isFileNotReadableError, createFileReferenceExpiredError, resumableVideoUpload } = apiMod;

  // 3a. Exact DOMException error reported by user
  const realError1 = {
    name: 'NotReadableError',
    code: 0,
    message:
      'The requested file could not be read, typically due to permission problems that have occurred after a reference to a file was acquired.',
  };
  assert.equal(isFileNotReadableError(realError1), true);
  assert.equal(isFileNotReadableError({ message: 'Network failed' }), false);
  assert.equal(isFileNotReadableError({ name: 'AbortError', code: 0, message: 'Aborted' }), false);

  const expiredErr = createFileReferenceExpiredError();
  assert.equal(expiredErr.code, 'FILE_REFERENCE_EXPIRED');
  assert.ok(!forbiddenRe.test(expiredErr.message), `Expired error message leaked jargon: ${expiredErr.message}`);

  const origFetch = globalThis.fetch;
  const origXhr = (globalThis as Record<string, unknown>).XMLHttpRequest;

  try {
    // 3b. NotReadableError during slice read must fail IMMEDIATELY after 1 init call (no retry waste).
    let initCallsA = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/api/media/upload/init')) {
        initCallsA += 1;
        return new Response(
          JSON.stringify({ ok: true, uploadId: 'up_test_a', offset: 0, chunkSize: 4, resumed: false }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    }) as typeof fetch;

    const expiredFile = {
      name: 'clip.mp4',
      type: 'video/mp4',
      size: 8,
      lastModified: 1700000000000,
      slice: () => ({
        arrayBuffer: async () => {
          throw realError1;
        },
      }),
    } as unknown as File;

    await assert.rejects(
      () =>
        resumableVideoUpload({
          file: expiredFile,
          reservationId: 'res_1',
          cycleId: '2026-12-21',
          segmentType: 'free',
          durationSeconds: 10,
          onProgress: () => {},
        }),
      (err: unknown) => (err as { code?: string }).code === 'FILE_REFERENCE_EXPIRED',
    );
    assert.equal(initCallsA, 1, 'Must NOT run extra /api/media/upload/init retries after NotReadableError');

    // 3c. Transient XHR error must reuse materialized chunk Blob without re-reading File and recover cleanly.
    let initCallsB = 0;
    let sliceReadsB = 0;
    let xhrAttemptsB = 0;
    let serverOffsetB = 0;

    globalThis.fetch = (async (url: string | URL | Request) => {
      const u = String(url);
      if (u.includes('/api/media/upload/init')) {
        initCallsB += 1;
        return new Response(
          JSON.stringify({ ok: true, uploadId: 'up_test_b', offset: serverOffsetB, chunkSize: 4, resumed: serverOffsetB > 0 }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (u.includes('/api/media/upload/complete/up_test_b')) {
        return new Response(
          JSON.stringify({
            ok: true,
            mediaUrl: '/media/ok.mp4',
            storageProvider: 'local',
            fileHash: 'abc123',
            mimeType: 'video/mp4',
            fileSizeBytes: 4,
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      throw new Error(`Unexpected fetch URL: ${u}`);
    }) as typeof fetch;

    class MockXHR {
      timeout = 0;
      withCredentials = false;
      status = 200;
      responseText = '';
      upload: { onprogress: ((ev: { lengthComputable: boolean; loaded: number }) => void) | null } = { onprogress: null };
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      ontimeout: (() => void) | null = null;
      onabort: (() => void) | null = null;
      open() {}
      setRequestHeader() {}
      getResponseHeader(name: string) {
        return name.toLowerCase() === 'content-type' ? 'application/json' : null;
      }
      send(body: Blob) {
        xhrAttemptsB += 1;
        assert.ok(body instanceof Blob, 'Chunk sent over XHR must be a materialized Blob');
        setTimeout(() => {
          if (xhrAttemptsB === 1) {
            this.onerror?.();
            return;
          }
          serverOffsetB = 4;
          this.status = 200;
          this.responseText = JSON.stringify({ receivedBytes: 4, totalBytes: 4 });
          this.onload?.();
        }, 5);
      }
    }
    (globalThis as Record<string, unknown>).XMLHttpRequest = MockXHR;

    const stableSource = new Uint8Array([1, 2, 3, 4]);
    const flakyFile = {
      name: 'clip.mp4',
      type: 'video/mp4',
      size: 4,
      lastModified: 1700000000000,
      slice: () => ({
        arrayBuffer: async () => {
          sliceReadsB += 1;
          return stableSource.buffer.slice(0);
        },
      }),
    } as unknown as File;

    const uploaded = await resumableVideoUpload({
      file: flakyFile,
      reservationId: 'res_2',
      cycleId: '2026-12-21',
      segmentType: 'free',
      durationSeconds: 10,
      onProgress: () => {},
    });

    assert.equal(uploaded.ok, true);
    assert.equal(xhrAttemptsB, 2, 'Expected 1 failed XHR attempt + 1 recovered retry');
    assert.equal(initCallsB, 2, 'Expected initial init + 1 offset sync after transient error');
    assert.equal(sliceReadsB, 1, 'Must reuse cached materialized chunk Blob instead of re-reading File');
  } finally {
    globalThis.fetch = origFetch;
    if (origXhr === undefined) {
      delete (globalThis as Record<string, unknown>).XMLHttpRequest;
    } else {
      (globalThis as Record<string, unknown>).XMLHttpRequest = origXhr;
    }
    fs.rmSync(outFile, { force: true });
  }

  console.log('PASS telltv-upload-file-recovery.test.ts (3/3 assertions groups)');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
