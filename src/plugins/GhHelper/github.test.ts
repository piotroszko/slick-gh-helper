import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SlickFetch } from '$slick';
import { apiBase, authMode, fetchPrStatus, githubHeaders, prApiUrl, summarizePull } from './github.ts';
import type { PrRef } from './pr.ts';

const pr: PrRef = {
  url: 'https://github.com/acme/app/pull/12',
  host: 'github.com',
  owner: 'acme',
  repo: 'app',
  number: 12,
  key: 'github.com/acme/app#12',
  repoKey: 'github.com/acme/app',
};

type FetchCall = { url: string; init?: RequestInit };

function fakeFetch(
  handler: (url: string, init?: RequestInit) => Promise<{ status: number; body: string }>,
) {
  const calls: FetchCall[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    calls.push({ url, init });
    return handler(url, init);
  }) as SlickFetch;
  return { fetchFn, calls };
}

function json(value: unknown, status = 200) {
  return Promise.resolve({ status, body: JSON.stringify(value) });
}

test('authMode, apiBase, URLs, and headers support public, token, and enterprise API calls', () => {
  assert.equal(authMode(''), 'anon');
  assert.equal(authMode('   '), 'anon');
  assert.equal(authMode('ghp_example'), 'token');
  assert.equal(apiBase('github.com'), 'https://api.github.com');
  assert.equal(apiBase('ghe.example.com'), 'https://ghe.example.com/api/v3');
  assert.equal(
    prApiUrl('github.com', 'acme', 'app', 12, '/reviews'),
    'https://api.github.com/repos/acme/app/pulls/12/reviews',
  );
  assert.equal(
    prApiUrl('ghe.example.com', 'acme', 'app', 12),
    'https://ghe.example.com/api/v3/repos/acme/app/pulls/12',
  );
  assert.deepEqual(githubHeaders(''), {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  });
  assert.deepEqual(githubHeaders('  ghp_example  '), {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    authorization: 'Bearer ghp_example',
  });
});

test('summarizePull detects merged and closed PRs', () => {
  assert.deepEqual(summarizePull({ state: 'open', merged: false }, []), {
    state: 'open',
    merged: false,
    approvals: 0,
  });
  assert.deepEqual(summarizePull({ state: 'closed', merged_at: '2026-01-01T00:00:00Z' }, []), {
    state: 'merged',
    merged: true,
    approvals: 0,
  });
  assert.deepEqual(summarizePull({ state: 'closed', merged: false }, []), {
    state: 'closed',
    merged: false,
    approvals: 0,
  });
  assert.deepEqual(summarizePull({ state: 'MERGED' }, []), {
    state: 'merged',
    merged: true,
    approvals: 0,
  });
  assert.deepEqual(
    summarizePull(
      {
        state: 'open',
        merged: false,
        base: { ref: 'qa' },
        head: { ref: 'feature/foo' },
      },
      [],
    ),
    {
      state: 'open',
      merged: false,
      approvals: 0,
      branch: 'qa',
      sourceBranch: 'feature/foo',
    },
  );
});

test('fetchPrStatus fetches pull state and reviews anonymously', async () => {
  const { fetchFn, calls } = fakeFetch((url) => {
    if (url.includes('/reviews')) {
      return json([
        { user: { login: 'alice' }, state: 'APPROVED' },
        { user: { login: 'alice' }, state: 'APPROVED' },
        { user: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
        { user: { login: 'bob' }, state: 'APPROVED' },
        { user: { login: 'carol' }, state: 'APPROVED' },
        { user: { login: 'carol' }, state: 'CHANGES_REQUESTED' },
      ]);
    }
    return json({ state: 'open', merged: false, merged_at: null });
  });

  const result = await fetchPrStatus(fetchFn, pr, '');
  assert.deepEqual(result, {
    kind: 'ok',
    status: { state: 'open', merged: false, approvals: 2 },
  });
  assert.deepEqual(
    calls.map((call) => call.url),
    [
      'https://api.github.com/repos/acme/app/pulls/12',
      'https://api.github.com/repos/acme/app/pulls/12/reviews?per_page=100&page=1',
    ],
  );
  for (const call of calls) {
    const headers = call.init?.headers as Record<string, string>;
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.accept, 'application/vnd.github+json');
  }
});

test('fetchPrStatus sends a bearer token and paginates reviews', async () => {
  const firstPage = Array.from({ length: 100 }, (_, index) => ({
    user: { login: `user${index}` },
    state: 'APPROVED',
  }));
  const secondPage = [{ user: { login: 'last' }, state: 'APPROVED' }];
  const { fetchFn, calls } = fakeFetch((url) => {
    if (url.includes('/reviews')) return json(url.includes('page=2') ? secondPage : firstPage);
    return json({ state: 'open', merged: false });
  });

  const result = await fetchPrStatus(fetchFn, pr, 'ghp_token');
  assert.equal(result.kind, 'ok');
  assert.equal(result.kind === 'ok' ? result.status.approvals : -1, 101);
  assert.equal(calls.length, 3);
  const headers = calls[0]!.init?.headers as Record<string, string>;
  assert.equal(headers.authorization, 'Bearer ghp_token');
  assert.match(calls[2]!.url, /reviews\?per_page=100&page=2/);
});

test('fetchPrStatus skips merged PRs without fetching reviews', async () => {
  const { fetchFn, calls } = fakeFetch(() => json({ state: 'closed', merged: true, merged_at: '2026-02-01T00:00:00Z' }));
  const result = await fetchPrStatus(fetchFn, pr, '');
  assert.deepEqual(result, {
    kind: 'ok',
    status: { state: 'merged', merged: true, approvals: 0 },
  });
  assert.equal(calls.length, 1);
});

test('fetchPrStatus maps 404 to skip and other failures to errors', async () => {
  const notFound = fakeFetch(() => json({ message: 'Not Found' }, 404));
  assert.deepEqual(await fetchPrStatus(notFound.fetchFn, pr, ''), { kind: 'skip' });

  const forbidden = fakeFetch(() => json({ message: 'API rate limit exceeded' }, 403));
  const forbiddenResult = await fetchPrStatus(forbidden.fetchFn, pr, '');
  assert.equal(forbiddenResult.kind, 'error');
  assert.match(forbiddenResult.kind === 'error' ? forbiddenResult.message : '', /rate limit exceeded/);

  const invalidPull = fakeFetch(() => Promise.resolve({ status: 200, body: 'not json' }));
  assert.equal((await fetchPrStatus(invalidPull.fetchFn, pr, '')).kind, 'error');

  const offline = fakeFetch(() => Promise.reject(new Error('network down')));
  const offlineResult = await fetchPrStatus(offline.fetchFn, pr, '');
  assert.deepEqual(offlineResult, { kind: 'error', message: 'network down' });

  const badReviews = fakeFetch((url) =>
    url.includes('/reviews')
      ? Promise.resolve({ status: 500, body: '{"message":"reviews unavailable"}' })
      : json({ state: 'open', merged: false }),
  );
  const badReviewsResult = await fetchPrStatus(badReviews.fetchFn, pr, '');
  assert.equal(badReviewsResult.kind, 'error');
  assert.match(badReviewsResult.kind === 'error' ? badReviewsResult.message : '', /reviews unavailable/);
});

test('fetchPrStatus supports GitHub Enterprise hosts with their API base', async () => {
  const { fetchFn, calls } = fakeFetch((url) =>
    url.includes('/reviews') ? json([]) : json({ state: 'open', merged: false }),
  );
  const enterprisePr = { ...pr, host: 'ghe.example.com', url: 'https://ghe.example.com/acme/app/pull/12' };
  const result = await fetchPrStatus(fetchFn, enterprisePr, '');
  assert.equal(result.kind, 'ok');
  assert.equal(calls[0]!.url, 'https://ghe.example.com/api/v3/repos/acme/app/pulls/12');
});
