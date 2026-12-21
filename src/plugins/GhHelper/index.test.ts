import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';
import {
  clearFakeIntervals, createHarness, evaluateNode, fakeIntervals, findBadges, findByClass, getLinkPatch, tickFakeIntervals,
  githubFetch, jsonResponse, pullHandler, readMessageProp, readMessageText, settle, storedField,
  textContent,
} from './test-support.ts';
test('renders approval and merged badges and reuses the persistent status cache', async () => {
  const storage = new Map<string, unknown>();
  const harness = createHarness(
    githubFetch((path) => {
      if (path.includes('/pulls/12/reviews')) {
        return jsonResponse([
          { user: { login: 'alice' }, state: 'APPROVED' },
          { user: { login: 'bob' }, state: 'APPROVED' },
        ]);
      }
      if (path.includes('/pulls/12')) return jsonResponse({ state: 'open', merged: false });
      return jsonResponse({ state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' });
    }),
    storage,
  );
  await harness.plugin.start();
  assert.deepEqual([...harness.patches.keys()].sort(), ['Blocks', 'MessageText']);
  assert.equal(harness.styles[0]?.key, 'badges');

  const first = harness.render('MessageText', {
    msg: { text: 'Review https://github.com/acme/app/pull/12 please' },
  });
  assert.ok(first.original);
  first.runEffects();
  await settle();
  const firstTree = harness.render('MessageText', {
    msg: { text: 'Review https://github.com/acme/app/pull/12 please' },
  });
  const badges = findBadges(firstTree.badges);
  assert.equal(badges.length, 1);
  assert.equal(badges[0]!.props.href, 'https://github.com/acme/app/pull/12');
  assert.match(textContent(badges[0]!.children[0]), /app - 2 approvals/);
  assert.equal(badges[0]!.props.className, 'slick-gh-helper-badge slick-gh-helper-badge--green');
  assert.equal(harness.fetchCalls.length, 2);
  assert.equal(
    (harness.fetchCalls[0]!.init?.headers as Record<string, string>).authorization,
    undefined,
  );
  const apiEntry = storage.get('cache:pr-status:github.com/acme/app#12|api:anon');
  const apiTtl = Number(storedField(apiEntry, 'expires')) - Date.now();
  assert.ok(apiTtl > 1_790_000 && apiTtl <= 1_800_000, `expected ~30min 2+ approval TTL, got ${apiTtl}`);

  const second = harness.render('Blocks', {
    msg: {
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'https://github.com/acme/app/pull/13' } }],
    },
  });
  second.runEffects();
  await settle();
  const secondTree = harness.render('Blocks', {
    msg: {
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'https://github.com/acme/app/pull/13' } }],
    },
  });
  const mergedBadge = findBadges(secondTree.badges)[0]!;
  assert.match(textContent(mergedBadge.children[0]), /app - merged/);
  assert.equal(mergedBadge.props.className, 'slick-gh-helper-badge slick-gh-helper-badge--merged');
  assert.equal(harness.fetchCalls.length, 3);
  const mergedEntry = storage.get('cache:pr-status:github.com/acme/app#13|api:anon');
  const mergedTtl = Number(storedField(mergedEntry, 'expires')) - Date.now();
  assert.ok(
    mergedTtl > 2_590_000_000 && mergedTtl <= 2_592_000_000,
    `expected ~30d merged TTL, got ${mergedTtl}`,
  );

  // A new plugin instance reuses the persisted cache without hitting GitHub again.
  const restarted = createHarness(
    () => {
      throw new Error('GitHub should not be called while the persisted cache is fresh');
    },
    storage,
  );
  restarted.plugin.start();
  const cached = restarted.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/12' },
  });
  cached.runEffects();
  await settle();
  const cachedTree = restarted.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/12' },
  });
  assert.match(textContent(findBadges(cachedTree.badges)[0]!.children[0]), /app - 2 approvals/);
  assert.equal(restarted.fetchCalls.length, 0);
});

test('sends the configured token and separates token cache entries', async () => {
  const storage = new Map<string, unknown>();
  const tokenHarness = createHarness(pullHandler({ state: 'open', merged: false }, []), storage, {
    token: 'ghp_secret',
  });
  tokenHarness.plugin.start();
  const attempt = tokenHarness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/30' },
  });
  attempt.runEffects();
  await settle();
  assert.equal(
    (tokenHarness.fetchCalls[0]!.init?.headers as Record<string, string>).authorization,
    'Bearer ghp_secret',
  );
  assert.ok(storage.has('cache:pr-status:github.com/acme/app#30|api:token'));
  const tokenEntry = storage.get('cache:pr-status:github.com/acme/app#30|api:token');
  const tokenTtl = Number(storedField(tokenEntry, 'expires')) - Date.now();
  assert.ok(tokenTtl > 280_000 && tokenTtl <= 300_000, `expected ~5min low-approval TTL, got ${tokenTtl}`);

  const anonHarness = createHarness(pullHandler({ state: 'open', merged: false }, []), storage);
  anonHarness.plugin.start();
  const anon = anonHarness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/30' },
  });
  anon.runEffects();
  await settle();
  assert.equal(anonHarness.fetchCalls.length, 2);
  assert.equal(
    (anonHarness.fetchCalls[0]!.init?.headers as Record<string, string>).authorization,
    undefined,
  );
});

test('skips and caches PRs that GitHub returns 404 for', async () => {
  const storage = new Map<string, unknown>();
  const notFound = createHarness(() => jsonResponse({ message: 'Not Found' }, 404), storage);
  notFound.plugin.start();
  const attempt = notFound.render('MessageText', {
    msg: { text: 'https://github.com/acme/private/pull/1' },
  });
  attempt.runEffects();
  await settle();
  const after = notFound.render('MessageText', {
    msg: { text: 'https://github.com/acme/private/pull/1' },
  });
  assert.equal(after.badges, null);
  assert.equal(storedField(storage.get('cache:pr-status:github.com/acme/private#1|api:anon'), 'value'), null);

  const second = createHarness(() => jsonResponse({ message: 'Not Found' }, 404), storage);
  second.plugin.start();
  const cached = second.render('MessageText', {
    msg: { text: 'https://github.com/acme/private/pull/1' },
  });
  cached.runEffects();
  await settle();
  assert.equal(second.fetchCalls.length, 0);
});

test('does not cache API errors, so the next lookup recovers', async () => {
  const storage = new Map<string, unknown>();
  const failing = createHarness(() => jsonResponse({ message: 'Server Error' }, 500), storage);
  failing.plugin.start();
  const attempt = failing.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/20' },
  });
  attempt.runEffects();
  await settle();
  assert.equal(storage.has('cache:pr-status:github.com/acme/app#20|api:anon'), false);

  const healthy = createHarness(pullHandler({ state: 'open', merged: false }, []), storage);
  healthy.plugin.start();
  const recovered = healthy.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/20' },
  });
  recovered.runEffects();
  await settle();
  const tree = healthy.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/20' },
  });
  assert.match(textContent(findBadges(tree.badges)[0]!.children[0]), /app - 0 approvals/);
  assert.equal(
    findBadges(tree.badges)[0]!.props.className,
    'slick-gh-helper-badge slick-gh-helper-badge--zero',
  );
  assert.equal(healthy.fetchCalls.length, 2);
});

test('bridge mode uses repo-account cache, falls back across accounts, and persists results', async () => {
  const storage = new Map<string, unknown>();
  const requests: Record<string, unknown>[] = [];
  const bridgeFetch = (url: string, init?: RequestInit) => {
    assert.equal(new URL(url).pathname, '/pr');
    const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
    requests.push(body);
    if (body.number === 41) {
      return jsonResponse({
        ok: true,
        account: 'bob',
        status: { state: 'open', merged: false, approvals: 1 },
      });
    }
    if (body.account === 'bob') {
      return jsonResponse({
        ok: true,
        account: 'bob',
        status: { state: 'open', merged: false, approvals: 1 },
      });
    }
    return jsonResponse({
      ok: true,
      account: 'alice',
      status: { state: 'merged', merged: true, approvals: 0 },
    });
  };
  const harness = createHarness(bridgeFetch, storage, { mode: 'bridge' });
  harness.plugin.start();

  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/40' },
  });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/40' },
  });
  assert.match(textContent(findBadges(tree.badges)[0]!.children[0]), /app - merged/);
  assert.equal(requests.length, 1);
  assert.equal(requests[0]!.account, undefined);
  assert.deepEqual(storedField(storage.get('repo-account:github.com/acme/app'), 'account'), 'alice');
  assert.ok(storage.has('cache:pr-status:github.com/acme/app#40|bridge'));

  // A fresh instance sends the persisted account as the hint.
  const second = createHarness(bridgeFetch, storage, { mode: 'bridge' });
  second.plugin.start();
  const secondAttempt = second.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/41' },
  });
  secondAttempt.runEffects();
  await settle();
  assert.equal(requests.length, 2);
  assert.equal(requests[1]!.account, 'alice');
  const bridgeEntry = storage.get('cache:pr-status:github.com/acme/app#41|bridge');
  const bridgeTtl = Number(storedField(bridgeEntry, 'expires')) - Date.now();
  assert.ok(bridgeTtl > 110_000 && bridgeTtl <= 120_000, `expected ~2min bridge TTL, got ${bridgeTtl}`);
});

test('bridge mode refreshes low-approval badges every 2 minutes and 2+ approval badges every 30 minutes', async () => {
  clearFakeIntervals();
  const realNow = Date.now;
  let now = 1_700_000_000_000;
  Date.now = () => now;
  try {
    const storage = new Map<string, unknown>();
    let openFetches = 0;
    const harness = createHarness(
      (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { number?: number };
        if (body.number === 80) {
          openFetches++;
          return jsonResponse({
            ok: true,
            account: 'alice',
            status: { state: 'open', merged: false, approvals: openFetches === 1 ? 1 : 2 },
          });
        }
        return jsonResponse({
          ok: true,
          account: 'alice',
          status: { state: 'merged', merged: true, approvals: 0 },
        });
      },
      storage,
      { mode: 'bridge' },
    );
    harness.plugin.start();
    const msg = {
      text: 'https://github.com/acme/app/pull/80 https://github.com/acme/app/pull/81',
    };
    const initial = harness.render('MessageText', { msg });
    initial.runEffects();
    await settle();
    const before = harness.render('MessageText', { msg });
    const beforeBadges = findBadges(before.badges);
    assert.equal(beforeBadges.length, 2);
    assert.match(textContent(beforeBadges[0]!.children[0]), /app - 1 approval$/);
    assert.match(textContent(beforeBadges[1]!.children[0]), /app - merged$/);
    const callsBefore = harness.fetchCalls.length;
    assert.equal(callsBefore, 2);
    assert.deepEqual(
      [...fakeIntervals.values()].map((handler) => handler.delay),
      [120_000],
    );

    now += 120_000;
    tickFakeIntervals();
    await settle();

    const after = harness.render('MessageText', { msg });
    const afterBadges = findBadges(after.badges);
    assert.match(textContent(afterBadges[0]!.children[0]), /app - 2 approvals$/);
    assert.match(textContent(afterBadges[1]!.children[0]), /app - merged$/);
    assert.equal(harness.fetchCalls.length, callsBefore + 1);
    const callsAfterSecondFetch = harness.fetchCalls.length;
    const lastBody = JSON.parse(String(harness.fetchCalls.at(-1)?.init?.body ?? '{}')) as {
      number?: number;
    };
    assert.equal(lastBody.number, 80);
    const highEntry = storage.get('cache:pr-status:github.com/acme/app#80|bridge');
    const highTtl = Number(storedField(highEntry, 'expires')) - now;
    assert.ok(highTtl > 1_790_000 && highTtl <= 1_800_000, `expected ~30min high-approval TTL, got ${highTtl}`);

    now += 120_000;
    tickFakeIntervals();
    await settle();
    assert.equal(harness.fetchCalls.length, callsAfterSecondFetch);

    now = 1_700_000_000_000 + 120_000 + 30 * 60_000 + 1;
    tickFakeIntervals();
    await settle();
    assert.equal(harness.fetchCalls.length, callsAfterSecondFetch + 1);
    const refreshedBody = JSON.parse(String(harness.fetchCalls.at(-1)?.init?.body ?? '{}')) as {
      number?: number;
    };
    assert.equal(refreshedBody.number, 80);
  } finally {
    Date.now = realNow;
    clearFakeIntervals();
  }
});

test('bridge mode refreshes low-approval badges immediately on the first timer tick after a slow fetch', async () => {
  clearFakeIntervals();
  const realNow = Date.now;
  const start = 1_700_000_000_000;
  let now = start;
  Date.now = () => now;
  try {
    let fetches = 0;
    const harness = createHarness(
      () => {
        fetches++;
        return jsonResponse({
          ok: true,
          account: 'alice',
          status: { state: 'open', merged: false, approvals: 0 },
        });
      },
      new Map(),
      { mode: 'bridge' },
    );
    harness.plugin.start();
    const msg = { text: 'https://github.com/acme/app/pull/82' };
    const initial = harness.render('MessageText', { msg });
    initial.runEffects();
    now += 500;
    await settle();
    assert.equal(fetches, 1);
    const key = 'cache:pr-status:github.com/acme/app#82|bridge';
    const initialTtl = Number(storedField(harness.storage.get(key), 'expires')) - now;
    assert.ok(initialTtl > 110_000 && initialTtl <= 120_000, `expected ~2min TTL, got ${initialTtl}`);

    now = start + 120_000;
    tickFakeIntervals();
    await settle();
    assert.equal(fetches, 2, 'first tick must refresh instead of hitting a cache that expires 500ms later');
    const refreshedTtl = Number(storedField(harness.storage.get(key), 'expires')) - now;
    assert.ok(refreshedTtl > 110_000 && refreshedTtl <= 120_000, `expected ~2min refreshed TTL, got ${refreshedTtl}`);

    now = start + 240_000;
    tickFakeIntervals();
    await settle();
    assert.equal(fetches, 3);
  } finally {
    Date.now = realNow;
    clearFakeIntervals();
  }
});

test('cached high-approval statuses respect the 30-minute cooldown after restart', async () => {
  clearFakeIntervals();
  const realNow = Date.now;
  const start = 1_700_000_000_000;
  let now = start;
  Date.now = () => now;
  try {
    const storage = new Map<string, unknown>();
    const highStatus = {
      ok: true,
      account: 'alice',
      status: { state: 'open', merged: false, approvals: 2 },
    };
    const first = createHarness(() => jsonResponse(highStatus), storage, { mode: 'bridge' });
    first.plugin.start();
    const msg = { text: 'https://github.com/acme/app/pull/83' };
    const firstAttempt = first.render('MessageText', { msg });
    firstAttempt.runEffects();
    await settle();
    assert.equal(first.fetchCalls.length, 1);
    clearFakeIntervals();
    first.plugin.stop();

    let restartedFetches = 0;
    const restarted = createHarness(
      () => {
        restartedFetches++;
        return jsonResponse(highStatus);
      },
      storage,
      { mode: 'bridge' },
    );
    restarted.plugin.start();
    const cachedAttempt = restarted.render('MessageText', { msg });
    cachedAttempt.runEffects();
    await settle();
    assert.equal(restartedFetches, 0);

    now = start + 30 * 60_000 - 1;
    tickFakeIntervals();
    await settle();
    assert.equal(restartedFetches, 0, 'fresh persisted high-approval cache must suppress refresh');

    now = start + 30 * 60_000 + 1;
    tickFakeIntervals();
    await settle();
    assert.equal(restartedFetches, 1, 'expired high-approval cache must refresh');

    now += 120_000;
    tickFakeIntervals();
    await settle();
    assert.equal(restartedFetches, 1, 'refresh timestamp must enforce 30-minute cooldown');
  } finally {
    Date.now = realNow;
    clearFakeIntervals();
  }
});

test('old cached-only lookups do not block recent lookups for the same PR', async () => {
  clearFakeIntervals();
  const harness = createHarness(pullHandler({ state: 'open', merged: false }, []));
  harness.plugin.start();
  const oldMsg = {
    ts: String((Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000),
    text: 'https://github.com/acme/app/pull/85',
  };
  const recentMsg = {
    ts: String(Date.now() / 1000),
    text: 'https://github.com/acme/app/pull/85',
  };
  const oldAttempt = harness.render('MessageText', { msg: oldMsg });
  oldAttempt.runEffects();
  const recentAttempt = harness.render('MessageText', { msg: recentMsg });
  recentAttempt.runEffects();
  await settle();
  const recentTree = harness.render('MessageText', { msg: recentMsg });
  const badges = findBadges(recentTree.badges);
  assert.equal(badges.length, 1);
  assert.match(textContent(badges[0]!.children[0]), /app - 0 approvals/);
  assert.equal(harness.fetchCalls.length, 2);
  clearFakeIntervals();
});

test('skips uncached lookups for messages older than 2 weeks', async () => {
  clearFakeIntervals();
  const oldTs = String((Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000);
  const recentTs = String((Date.now() - 13 * 24 * 60 * 60 * 1000) / 1000);
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? []
          : { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' },
      ),
    ),
  );
  harness.plugin.start();
  const oldMsg = {
    ts: oldTs,
    text: 'https://github.com/acme/app/pull/50',
  };
  const oldAttempt = harness.render('MessageText', { msg: oldMsg });
  oldAttempt.runEffects();
  await settle();
  const oldTree = harness.render('MessageText', { msg: oldMsg });
  assert.equal(findBadges(oldTree.badges).length, 0);
  assert.equal(harness.fetchCalls.length, 0);

  const recentMsg = {
    ts: recentTs,
    text: 'https://github.com/acme/app/pull/51',
  };
  const recentAttempt = harness.render('MessageText', { msg: recentMsg });
  recentAttempt.runEffects();
  await settle();
  const recentTree = harness.render('MessageText', { msg: recentMsg });
  assert.match(textContent(findBadges(recentTree.badges)[0]!.children[0]), /app - merged/);
  assert.equal(harness.fetchCalls.length, 1);

  const replaceHarness = createHarness(
    () => {
      throw new Error('old replaceLink messages must not fetch');
    },
    new Map(),
    { displayMode: 'replaceLink' },
  );
  replaceHarness.plugin.start();
  const replaceAttempt = replaceHarness.render('MessageText', { msg: oldMsg });
  replaceAttempt.runEffects();
  await settle();
  const replaceTree = replaceHarness.render('MessageText', { msg: oldMsg });
  assert.equal(readMessageText(replaceTree.original), oldMsg.text);
  assert.equal(replaceHarness.fetchCalls.length, 0);
  clearFakeIntervals();
});

test('shows cached badges for old messages without refetching', async () => {
  clearFakeIntervals();
  const storage = new Map<string, unknown>();
  const first = createHarness(
    pullHandler({ state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' }, []),
    storage,
  );
  first.plugin.start();
  const recentMsg = {
    ts: String(Date.now() / 1000),
    text: 'https://github.com/acme/app/pull/52',
  };
  const firstAttempt = first.render('MessageText', { msg: recentMsg });
  firstAttempt.runEffects();
  await settle();
  first.render('MessageText', { msg: recentMsg });

  const restarted = createHarness(
    () => {
      throw new Error('old cached messages must not refetch');
    },
    storage,
  );
  restarted.plugin.start();
  const oldMsg = {
    ts: String((Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000),
    text: 'https://github.com/acme/app/pull/52',
  };
  const oldAttempt = restarted.render('MessageText', { msg: oldMsg });
  oldAttempt.runEffects();
  await settle();
  const oldTree = restarted.render('MessageText', { msg: oldMsg });
  assert.match(textContent(findBadges(oldTree.badges)[0]!.children[0]), /app - merged/);
  assert.equal(restarted.fetchCalls.length, 0);
  clearFakeIntervals();
});

test('server mode connects over WebSocket and receives pushed statuses without polling', async () => {
  clearFakeIntervals();
  const sockets: FakeServerSocket[] = [];
  class FakeServerSocket {
    readyState = 0;
    readonly url: string;
    readonly sent: Record<string, unknown>[] = [];
    private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }

    addEventListener(type: string, listener: (event: unknown) => void) {
      const list = this.listeners.get(type) ?? [];
      list.push(listener);
      this.listeners.set(type, list);
    }

    send(data: string) {
      assert.equal(this.readyState, 1, 'send requires an open socket');
      this.sent.push(JSON.parse(data) as Record<string, unknown>);
    }

    close() {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close', {});
    }

    open() {
      this.readyState = 1;
      this.emit('open', {});
    }

    message(payload: unknown) {
      this.emit('message', { data: JSON.stringify(payload) });
    }

    private emit(type: string, event: unknown) {
      for (const listener of this.listeners.get(type) ?? []) listener(event);
    }
  }

  const originalWebSocket = (globalThis as { WebSocket?: unknown }).WebSocket;
  (globalThis as { WebSocket?: unknown }).WebSocket = FakeServerSocket;
  let harness: Harness | null = null;
  try {
    harness = createHarness(
      () => {
        throw new Error('server mode must not use HTTP fetch');
      },
      new Map(),
      {
        mode: 'server',
        serverUrl: 'http://localhost:47822/',
        serverToken: 'secret-token',
        showBranches: true,
      },
    );
    harness.plugin.start();
    const msg = {
      ts: String(Date.now() / 1000),
      text: 'https://github.com/acme/app/pull/120 https://github.com/acme/app/pull/121',
    };
    const attempt = harness.render('MessageText', { msg });
    attempt.runEffects();
    await settle();

    assert.equal(sockets.length, 1);
    const socket = sockets[0]!;
    assert.equal(socket.url, 'ws://localhost:47822/ws');
    socket.open();
    assert.deepEqual(socket.sent[0], { type: 'auth', token: 'secret-token' });
    socket.message({ type: 'auth', ok: true });
    const watch = socket.sent[1] as {
      type: string;
      prs: { host: string; owner: string; repo: string; number: number }[];
    };
    assert.equal(watch.type, 'watch');
    assert.deepEqual(
      watch.prs.map((item) => item.number).sort((a, b) => a - b),
      [120, 121],
    );

    const statuses: Record<string, unknown> = {};
    for (const number of [120, 121]) {
      statuses[`github.com/acme/app#${number}`] = {
        state: 'open',
        merged: false,
        approvals: 2,
        branch: 'main',
        sourceBranch: `feature/${number}`,
      };
    }
    socket.message({ type: 'statuses', statuses });
    await settle();

    const tree = harness.render('MessageText', { msg });
    const badges = findBadges(tree.badges);
    assert.equal(badges.length, 2);
    for (const [index, number] of [120, 121].entries()) {
      const content = badges[index]!.children[0] as ReactNode;
      assert.equal(content.props.className, 'slick-gh-helper-badge-content');
      const label = content.children[0] as ReactNode;
      assert.equal(label.props.className, 'slick-gh-helper-badge-label');
      assert.equal(textContent(label), 'app - 2 approvals');
      const repo = label.children[0] as ReactNode;
      assert.equal(repo.props.className, 'slick-gh-helper-badge-repo');
      assert.equal(repo.children[0], 'app');
      const branches = content.children[1] as ReactNode;
      assert.equal(textContent(branches), `main <- feature/${number}`);
      assert.equal(
        (branches.children[0] as ReactNode).props.className,
        'slick-gh-helper-badge-branch slick-gh-helper-badge-branch--red',
      );
    }
    assert.equal(fakeIntervals.size, 0, 'server mode must not poll on an interval');
    assert.ok(
      harness.storage.has('cache:pr-status:github.com/acme/app#120|server'),
    );
    assert.equal(harness.fetchCalls.length, 0);

    const sentBeforeOldMessage = socket.sent.length;
    const oldMsg = {
      ts: String((Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000),
      text: 'https://github.com/acme/app/pull/122',
    };
    const oldAttempt = harness.render('MessageText', { msg: oldMsg });
    oldAttempt.runEffects();
    await settle();
    assert.equal(socket.sent.length, sentBeforeOldMessage);
    assert.equal(harness.fetchCalls.length, 0);
  } finally {
    harness?.plugin.stop();
    (globalThis as { WebSocket?: unknown }).WebSocket = originalWebSocket;
    clearFakeIntervals();
  }
});

test('bridge mode skips and negatively caches repos with no accessible account', async () => {
  const storage = new Map<string, unknown>();
  const first = createHarness(() => jsonResponse({ ok: false, reason: 'no-access' }), storage, {
    mode: 'bridge',
  });
  first.plugin.start();
  const attempt = first.render('MessageText', {
    msg: { text: 'https://github.com/acme/private/pull/2' },
  });
  attempt.runEffects();
  await settle();
  assert.equal(storedField(storage.get('repo-account:github.com/acme/private'), 'account'), null);
  assert.equal(first.fetchCalls.length, 1);

  const second = createHarness(
    () => {
      throw new Error('bridge should not be called while the negative account cache is fresh');
    },
    storage,
    { mode: 'bridge' },
  );
  second.plugin.start();
  const cached = second.render('MessageText', {
    msg: { text: 'https://github.com/acme/private/pull/2' },
  });
  cached.runEffects();
  await settle();
  assert.equal(second.fetchCalls.length, 0);
});

test('bridge mode does not cache bridge outages and recovers when the bridge returns', async () => {
  const storage = new Map<string, unknown>();
  const offline = createHarness(
    () =>
      Promise.resolve({
        status: 502,
        body: JSON.stringify({ ok: false, reason: 'unavailable', message: 'bridge offline' }),
      }),
    storage,
    { mode: 'bridge' },
  );
  offline.plugin.start();
  const attempt = offline.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/50' },
  });
  attempt.runEffects();
  await settle();
  assert.equal([...storage.keys()].some((key) => key.startsWith('cache:pr-status:')), false);
  assert.equal(storage.has('repo-account:github.com/acme/app'), false);

  const online = createHarness(
    () =>
      jsonResponse({
        ok: true,
        account: 'alice',
        status: { state: 'open', merged: false, approvals: 3 },
      }),
    storage,
    { mode: 'bridge' },
  );
  online.plugin.start();
  const recovered = online.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/50' },
  });
  recovered.runEffects();
  await settle();
  const tree = online.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/50' },
  });
  assert.match(textContent(findBadges(tree.badges)[0]!.children[0]), /app - 3 approvals/);
  assert.equal(
    findBadges(tree.badges)[0]!.props.className,
    'slick-gh-helper-badge slick-gh-helper-badge--green',
  );
});

test('does not cache a cancellation when the plugin becomes inactive mid-request', async () => {
  const storage = new Map<string, unknown>();
  const gate = Promise.withResolvers<{ status: number; body: string }>();
  const harness = createHarness((url) => {
    if (new URL(url).pathname.endsWith('/reviews')) return jsonResponse([]);
    return gate.promise;
  }, storage);
  harness.plugin.start();

  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/60' },
  });
  attempt.runEffects();
  await settle();
  harness.setActive(false);
  gate.resolve({
    status: 200,
    body: JSON.stringify({ state: 'open', merged: false }),
  });
  await settle();
  assert.equal(
    [...storage.keys()].some((key) => key.startsWith('cache:pr-status:')),
    false,
  );

  harness.setActive(true);
  const retry = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/60' },
  });
  retry.runEffects();
  await settle();
  assert.equal(harness.fetchCalls.length, 4);
  const tree = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/60' },
  });
  assert.match(textContent(findBadges(tree.badges)[0]!.children[0]), /app - 0 approvals/);
  assert.equal(
    findBadges(tree.badges)[0]!.props.className,
    'slick-gh-helper-badge slick-gh-helper-badge--zero',
  );
});

test('refetches cached statuses missing sourceBranch for recent messages but not old messages', async () => {
  clearFakeIntervals();
  const staleEntry = {
    value: { state: 'closed', merged: true, approvals: 0, branch: 'main' },
    expires: Date.now() + 30 * 24 * 60 * 60 * 1000,
  };
  const storage = new Map<string, unknown>([
    ['cache:pr-status:github.com/acme/app#91|api:anon', staleEntry],
  ]);
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? []
          : {
              state: 'closed',
              merged: true,
              merged_at: '2026-01-01T00:00:00Z',
              base: { ref: 'main' },
              head: { ref: 'feature/foo' },
            },
      ),
    ),
    storage,
    { showBranches: true },
  );
  harness.plugin.start();
  const recentMsg = {
    ts: String(Date.now() / 1000),
    text: 'https://github.com/acme/app/pull/91',
  };
  const attempt = harness.render('MessageText', { msg: recentMsg });
  attempt.runEffects();
  await settle();
  assert.equal(harness.fetchCalls.length, 1);
  const tree = harness.render('MessageText', { msg: recentMsg });
  const content = findBadges(tree.badges)[0]!.children[0] as ReactNode;
  assert.equal(textContent(content.children[1]), 'main <- feature/foo');

  const oldStorage = new Map<string, unknown>([
    ['cache:pr-status:github.com/acme/app#91|api:anon', staleEntry],
  ]);
  const oldHarness = createHarness(
    () => {
      throw new Error('old cached messages must not refetch');
    },
    oldStorage,
    { showBranches: true },
  );
  oldHarness.plugin.start();
  const oldMsg = {
    ts: String((Date.now() - 15 * 24 * 60 * 60 * 1000) / 1000),
    text: 'https://github.com/acme/app/pull/91',
  };
  const oldAttempt = oldHarness.render('MessageText', { msg: oldMsg });
  oldAttempt.runEffects();
  await settle();
  assert.equal(oldHarness.fetchCalls.length, 0);
  const oldTree = oldHarness.render('MessageText', { msg: oldMsg });
  const oldLabel = findBadges(oldTree.badges)[0]!.children[0] as ReactNode;
  assert.equal(oldLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(oldLabel), 'app - merged');
  assert.equal((oldLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');
  clearFakeIntervals();
});

test('ignores messages without configured PR links and does not fetch', async () => {
  const harness = createHarness(() => jsonResponse({ state: 'open', merged: false }));
  harness.plugin.start();
  const plain = harness.render('MessageText', { msg: { text: 'https://github.com/acme/app/issues/4' } });
  assert.equal(plain.badges, null);
  const otherHost = harness.render('MessageText', {
    msg: { text: 'https://ghe.example.com/acme/app/pull/4' },
  });
  assert.equal(otherHost.badges, null);

  const blocksWithoutBlocks = harness.render('Blocks', {
    msg: { text: 'https://github.com/acme/app/pull/4' },
  });
  assert.equal(blocksWithoutBlocks.badges, null);

  const textWithBlocks = harness.render('MessageText', {
    msg: {
      text: 'https://github.com/acme/app/pull/4',
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: 'https://github.com/acme/app/pull/4' } }],
    },
  });
  assert.equal(textWithBlocks.badges, null);
  assert.equal(harness.fetchCalls.length, 0);
});
