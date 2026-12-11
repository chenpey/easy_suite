import assert from 'node:assert/strict';
import test from 'node:test';
import { ApiError, NetworkError, request } from '../src/client/api';
import { privateFileId, privateImageId } from '../src/client/markdownResources';
import { shareRoute } from '../src/client/shareRoute';

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

function responseWithAbortableBody(signal: AbortSignal): Response {
  return {
    ok: true,
    status: 200,
    text: () => new Promise<string>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason);
        return;
      }
      const fallback = realSetTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        reject(new Error('response body did not abort'));
      }, 250);
      const onAbort = () => {
        realClearTimeout(fallback);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }),
  } as Response;
}

test('request timeout aborts response body even with a caller signal', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  });
  t.mock.timers.enable();
  globalThis.fetch = ((_, init) => Promise.resolve(responseWithAbortableBody(init!.signal!))) as typeof fetch;

  const caller = new AbortController();
  const pending = request<{ ok: true }>('/api/slow', 'GET', undefined, caller.signal);
  await Promise.resolve();
  await Promise.resolve();
  t.mock.timers.tick(30_000);

  await assert.rejects(
    pending,
    (error: unknown) => error instanceof NetworkError &&
      error.message === 'GET /api/slow\nRequest timed out after 30 seconds.',
  );
  assert.equal(caller.signal.aborted, false);
});

test('caller cancellation keeps its original error', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  const caller = new AbortController();
  const reason = new Error('selection changed');
  globalThis.fetch = ((_, init) => Promise.resolve(responseWithAbortableBody(init!.signal!))) as typeof fetch;

  const pending = request<{ ok: true }>('/api/cancelled', 'GET', undefined, caller.signal);
  caller.abort(reason);

  await assert.rejects(pending, (error: unknown) => error === reason);
});


test('non-JSON service errors retain their status for bounded retries', async (t) => {
  const originalFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = originalFetch; });
  globalThis.fetch = (() => Promise.resolve(new Response('<h1>Unavailable</h1>', { status: 503 }))) as typeof fetch;
  await assert.rejects(request('/api/notes/test', 'PUT', {}), (error: unknown) => error instanceof ApiError && error.status === 503);
});

test('share routes separate a valid code from attempted or unrelated paths', () => {
  const code = 'Zx9Q2mBv7Kp1Td4A';
  assert.deepEqual(shareRoute(`/s/${code}`), { status: 'shared', code });
  for (const path of [`/s/${code.slice(1)}`, `/s/${code}X`, '/s', '/s/', `/s/${code}/`, `/s/${code}/extra`,
    '/shared/0123456789abcdef', `/S/${code}`]) {
    assert.deepEqual(shareRoute(path), { status: 'invalid' }, path);
  }
  for (const path of ['/', '/share-target', '/sw.js']) assert.equal(shareRoute(path), null, path);
});

test('shared resource paths resolve to stored ids only for the current code shape', () => {
  const id = '3f6a1c2e-0d4b-4a77-9c1e-5b8f7a2d6c30';
  const code = 'Zx9Q2mBv7Kp1Td4A';
  assert.equal(privateImageId(`/api/public/shares/${code}/images/${id}`), id);
  assert.equal(privateFileId(`/api/public/shares/${code}/files/${id}`), id);
  assert.equal(privateImageId(`/api/public/shares/${'a'.repeat(64)}/images/${id}`), null);
  assert.equal(privateFileId(`/api/public/shares/${'a'.repeat(64)}/files/${id}`), null);
});
