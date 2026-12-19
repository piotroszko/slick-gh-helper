import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlickFetch } from '$slick';
import { lookupPr } from './bridge.ts';

const request = {
  host: 'github.com',
  owner: 'acme',
  repo: 'app',
  number: 12,
  account: 'alice',
};

function fakeFetch(
  handler: (url: string, init?: RequestInit) => Promise<{ status: number; body: string }>,
) {
  const calls: { url: string; init?: RequestInit }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as SlickFetch;
  return { fetchFn, calls };
}

test('lookupPr posts the request and parses a successful status', async () => {
  const { fetchFn, calls } = fakeFetch(() =>
    Promise.resolve({
      status: 200,
      body: JSON.stringify({
        ok: true,
        account: 'alice',
        status: {
          state: 'open',
          merged: false,
          approvals: 2,
          branch: 'qa',
          sourceBranch: 'feature/foo',
        },
      }),
    }),
  );
  const result = await lookupPr(fetchFn, 'http://127.0.0.1:47821/', request);
  assert.deepEqual(result, {
    kind: 'ok',
    account: 'alice',
    status: {
      state: 'open',
      merged: false,
      approvals: 2,
      branch: 'qa',
      sourceBranch: 'feature/foo',
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://127.0.0.1:47821/pr');
  assert.equal(calls[0]!.init?.method, 'POST');
  const headers = calls[0]!.init?.headers;
  let contentType: string | null | undefined;
  if (headers instanceof Headers) contentType = headers.get('content-type');
  else if (Array.isArray(headers)) contentType = headers.find(([name]) => name === 'content-type')?.[1];
  else if (headers) contentType = headers['content-type'];
  assert.equal(contentType, 'application/json');
  assert.equal(typeof calls[0]!.init?.body, 'string');
  assert.deepEqual(JSON.parse(calls[0]!.init?.body as string), request);
});

test('lookupPr reports no-access and unavailable responses separately', async () => {
  const noAccess = fakeFetch(() =>
    Promise.resolve({ status: 200, body: JSON.stringify({ ok: false, reason: 'no-access' }) }),
  );
  assert.deepEqual(await lookupPr(noAccess.fetchFn, 'http://127.0.0.1:47821', request), {
    kind: 'no-access',
  });

  const unavailable = fakeFetch(() =>
    Promise.resolve({
      status: 502,
      body: JSON.stringify({ ok: false, reason: 'unavailable', message: 'gh CLI not found on PATH.' }),
    }),
  );
  assert.deepEqual(await lookupPr(unavailable.fetchFn, 'http://127.0.0.1:47821', request), {
    kind: 'unavailable',
    message: 'gh CLI not found on PATH.',
  });
});

test('lookupPr treats network errors, invalid JSON, and malformed statuses as unavailable', async () => {
  const offline = fakeFetch(() => Promise.reject(new Error('connect ECONNREFUSED')));
  assert.deepEqual(await lookupPr(offline.fetchFn, 'http://127.0.0.1:47821', request), {
    kind: 'unavailable',
    message: 'connect ECONNREFUSED',
  });

  const badJson = fakeFetch(() => Promise.resolve({ status: 500, body: '<html>oops</html>' }));
  assert.equal((await lookupPr(badJson.fetchFn, 'http://127.0.0.1:47821', request)).kind, 'unavailable');

  for (const status of [
    { state: 'open', merged: false, approvals: -1 },
    { state: 'open', merged: false, approvals: 1.5 },
    { state: 'weird', merged: false, approvals: 1 },
    { state: 'open', merged: 'yes', approvals: 1 },
    { state: 'open', merged: false, approvals: 1, sourceBranch: 4 },
    { state: 'open', merged: false, approvals: 1, sourceBranch: ' ' },
  ]) {
    const badStatus = fakeFetch(() =>
      Promise.resolve({
        status: 200,
        body: JSON.stringify({ ok: true, account: 'alice', status }),
      }),
    );
    assert.equal(
      (await lookupPr(badStatus.fetchFn, 'http://127.0.0.1:47821', request)).kind,
      'unavailable',
    );
  }
});

test('lookupPr accepts statuses without a branch from older bridges', async () => {
  const { fetchFn } = fakeFetch(() =>
    Promise.resolve({
      status: 200,
      body: JSON.stringify({
        ok: true,
        account: 'alice',
        status: { state: 'open', merged: false, approvals: 1 },
      }),
    }),
  );
  assert.deepEqual(await lookupPr(fetchFn, 'http://127.0.0.1:47821', request), {
    kind: 'ok',
    account: 'alice',
    status: { state: 'open', merged: false, approvals: 1 },
  });
});

test('lookupPr rejects invalid bridge URLs without calling fetch', async () => {
  const { fetchFn, calls } = fakeFetch(() => Promise.resolve({ status: 200, body: '{}' }));
  for (const url of ['', 'not a url', 'ftp://localhost:1234']) {
    const result = await lookupPr(fetchFn, url, request);
    assert.deepEqual(result, { kind: 'unavailable', message: 'Invalid bridge URL.' });
  }
  assert.equal(calls.length, 0);
});
