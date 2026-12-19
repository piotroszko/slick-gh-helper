import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlickFetch } from '$slick';
import { lookupServerPrs } from './server.ts';
import type { PrRef } from './pr.ts';

function pr(owner: string, repo: string, number: number, host = 'github.com'): PrRef {
  return {
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
    host,
    owner,
    repo,
    number,
    key: `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}#${number}`,
    repoKey: `${host}/${owner.toLowerCase()}/${repo.toLowerCase()}`,
  };
}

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

test('lookupServerPrs sends all PRs in one authenticated request and parses statuses', async () => {
  const { fetchFn, calls } = fakeFetch((_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as {
      prs: { owner: string; repo: string; number: number }[];
    };
    assert.deepEqual(body.prs, [
      { host: 'github.com', owner: 'acme', repo: 'app', number: 1 },
      { host: 'github.com', owner: 'other', repo: 'repo', number: 2 },
    ]);
    return Promise.resolve({
      status: 200,
      body: JSON.stringify({
        ok: true,
        statuses: {
          'github.com/acme/app#1': {
            state: 'open',
            merged: false,
            approvals: 2,
            branch: 'main',
            sourceBranch: 'feature/foo',
          },
          'github.com/other/repo#2': {
            state: 'merged',
            merged: true,
            approvals: 0,
          },
        },
      }),
    });
  });

  const result = await lookupServerPrs(
    fetchFn,
    'http://localhost:47822/',
    'secret-token',
    [pr('acme', 'app', 1), pr('other', 'repo', 2)],
  );
  assert.deepEqual(result, {
    kind: 'ok',
    statuses: {
      'github.com/acme/app#1': {
        state: 'open',
        merged: false,
        approvals: 2,
        branch: 'main',
        sourceBranch: 'feature/foo',
      },
      'github.com/other/repo#2': {
        state: 'merged',
        merged: true,
        approvals: 0,
      },
    },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, 'http://localhost:47822/status');
  assert.equal(calls[0]!.init?.method, 'POST');
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer secret-token');
  assert.equal(headers['content-type'], 'application/json');
});

test('lookupServerPrs handles auth failures, invalid responses, and invalid URLs', async () => {
  const unauthorized = fakeFetch(() =>
    Promise.resolve({
      status: 401,
      body: JSON.stringify({ ok: false, reason: 'unauthorized' }),
    }),
  );
  assert.deepEqual(
    await lookupServerPrs(unauthorized.fetchFn, 'http://localhost:47822', 'wrong', [
      pr('acme', 'app', 1),
    ]),
    { kind: 'unavailable', message: 'Server rejected auth token (HTTP 401).' },
  );

  const malformed = fakeFetch(() =>
    Promise.resolve({ status: 200, body: JSON.stringify({ ok: true, statuses: null }) }),
  );
  assert.deepEqual(
    await lookupServerPrs(malformed.fetchFn, 'http://localhost:47822', 'token', [
      pr('acme', 'app', 1),
    ]),
    { kind: 'unavailable', message: 'Server response was malformed.' },
  );

  const offline = fakeFetch(() => Promise.reject(new Error('connect ECONNREFUSED')));
  assert.deepEqual(
    await lookupServerPrs(offline.fetchFn, 'http://localhost:47822', 'token', [
      pr('acme', 'app', 1),
    ]),
    { kind: 'unavailable', message: 'connect ECONNREFUSED' },
  );

  const invalid = fakeFetch(() => Promise.resolve({ status: 200, body: '{}' }));
  assert.deepEqual(
    await lookupServerPrs(invalid.fetchFn, 'ftp://localhost', 'token', [pr('acme', 'app', 1)]),
    { kind: 'unavailable', message: 'Invalid server URL.' },
  );
  assert.deepEqual(
    await lookupServerPrs(invalid.fetchFn, 'http://localhost', 'token', []),
    { kind: 'ok', statuses: {} },
  );
});
