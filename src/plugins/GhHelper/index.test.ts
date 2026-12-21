import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

type ReactNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

function isReactNode(value: unknown): value is ReactNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    'props' in value &&
    'children' in value
  );
}

const reactEffects: (() => void)[] = [];

type FakeInterval = { callback: () => void; delay: number };
const fakeIntervals = new Map<number, FakeInterval>();
let nextFakeIntervalId = 1;
const globalWithTimers = globalThis as unknown as {
  setInterval: (callback: () => void, delay?: number) => number;
  clearInterval: (id: number) => void;
};
globalWithTimers.setInterval = (callback, delay = 0) => {
  const id = nextFakeIntervalId++;
  fakeIntervals.set(id, { callback, delay });
  return id;
};
globalWithTimers.clearInterval = (id) => {
  fakeIntervals.delete(id);
};
function clearFakeIntervals() {
  fakeIntervals.clear();
}
function tickFakeIntervals() {
  for (const handler of [...fakeIntervals.values()]) handler.callback();
}

function createElement(
  type: unknown,
  props: Record<string, unknown> | null,
  ...children: unknown[]
): ReactNode {
  return { type, props: props ?? {}, children: children.flat(Infinity) };
}

const globalWithReact = globalThis as unknown as {
  React: {
    Fragment: symbol;
    createElement: typeof createElement;
    useEffect: (effect: () => void) => void;
    useState: <T>(initial: T | (() => T)) => [T, (next: T | ((previous: T) => T)) => void];
  };
};
globalWithReact.React = {
  Fragment: Symbol('Fragment'),
  createElement,
  useEffect: (effect) => {
    reactEffects.push(effect);
  },
  useState: <T>(initial: T | (() => T)): [T, (next: T | ((previous: T) => T)) => void] => [
    typeof initial === 'function' ? (initial as unknown as () => T)() : initial,
    () => {},
  ],
};

const bundle = await build({
  entryPoints: [new URL('./index.ts', import.meta.url).pathname],
  bundle: true,
  write: false,
  platform: 'node',
  format: 'esm',
  plugins: [
    {
      name: 'slick-stub',
      setup(builder) {
        builder.onResolve({ filter: /^\$slick$/ }, () => ({ path: '$slick', namespace: 'slick-stub' }));
        builder.onLoad({ filter: /.*/, namespace: 'slick-stub' }, () => ({
          loader: 'js',
          contents: `export class SlickPlugin {
            constructor(api, config) { this.api = api; this.config = config; this.logs = []; }
            log(...args) { this.logs.push(args); }
          }`,
        }));
      },
    },
  ],
});

type PluginClass = (new (
  api: unknown,
  config: Record<string, unknown>,
) => { start(): void | Promise<void>; stop(): void | Promise<void> }) & {
  readonly settings: Record<
    string,
    { type?: string; default?: unknown; options?: { value: string; label?: string }[] }
  >;
};

// The plugin is bundled as a data URL like Slick's user plugin loader does, so it cannot be imported statically.
const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0]!.text).toString('base64')}`;
const { default: GhHelper } = (await import(moduleUrl)) as { default: PluginClass };

type FetchCall = { url: string; init?: RequestInit };

type FetchImpl = (url: string, init?: RequestInit) => Promise<{ status: number; body: string }>;

type RowProps = { msg?: Record<string, unknown>; message?: Record<string, unknown> };
type Patch = (Original: (props: RowProps) => ReactNode) => (props: RowProps) => ReactNode;
type LinkProps = { url?: string; href?: string; children?: unknown };
type LinkPatch = (Original: (props: LinkProps) => ReactNode) => (props: LinkProps) => ReactNode;

type RenderResult = {
  original: ReactNode | null;
  badges: unknown;
  runEffects(): void;
};

type Harness = {
  plugin: { start(): void | Promise<void>; stop(): void | Promise<void> };
  patches: Map<string, Patch>;
  styles: { css: string | null; key?: string }[];
  fetchCalls: FetchCall[];
  storage: Map<string, unknown>;
  settingsSets: { key: string; value: unknown }[];
  settingsPanels: (() => unknown)[];
  render(component: string, props: RowProps): RenderResult;
  setActive(active: boolean): void;
};

class MemoryStore<T> {
  private value: T;
  constructor(initial: T) {
    this.value = initial;
  }
  get = () => this.value;
  set = (next: T) => {
    this.value = next;
  };
  update = (updater: (value: T) => T) => {
    this.value = updater(this.value);
  };
  use = () => this.value;
}

class PersistentTestCache<T> {
  private readonly memory = new Map<string, { value: T; expires: number }>();
  private readonly storage: Map<string, unknown>;
  private readonly name: string;
  private readonly ttl: number | ((value: T) => number) | undefined;

  constructor(storage: Map<string, unknown>, name: string, ttl?: number | ((value: T) => number)) {
    this.storage = storage;
    this.name = name;
    this.ttl = ttl;
  }

  private storageKey(key: string) {
    return `cache:${this.name}:${key}`;
  }

  forget(key: string) {
    this.memory.delete(key);
    this.storage.delete(this.storageKey(key));
  }

  peek(key: string): T | undefined {
    const hit = this.memory.get(key);
    return hit && hit.expires > Date.now() ? hit.value : undefined;
  }

  async get(key: string, fetcher: (key: string) => Promise<T>): Promise<T> {
    const now = Date.now();
    const hit = this.memory.get(key);
    if (hit && hit.expires > now) return hit.value;
    const stored = this.storage.get(this.storageKey(key)) as { value: T; expires: number } | undefined;
    if (stored && stored.expires > now) {
      this.memory.set(key, stored);
      return stored.value;
    }
    const value = await fetcher(key);
    const ttlMs = typeof this.ttl === 'function' ? this.ttl(value) : (this.ttl ?? 0);
    const entry = { value, expires: Date.now() + ttlMs };
    this.storage.set(this.storageKey(key), entry);
    this.memory.set(key, entry);
    return value;
  }
}

function createHarness(
  fetchImpl: FetchImpl,
  storage: Map<string, unknown> = new Map(),
  config: Record<string, unknown> = {},
): Harness {
  const patches = new Map<string, Patch>();
  const styles: { css: string | null; key?: string }[] = [];
  const fetchCalls: FetchCall[] = [];
  const settingsSets: { key: string; value: unknown }[] = [];
  const settingsPanels: (() => unknown)[] = [];
  let active = true;
  const api = {
    id: 'GhHelper',
    signal: new AbortController().signal,
    loader: 'electron',
    isActive: () => active,
    fetch: async (url: string, init?: RequestInit) => {
      fetchCalls.push({ url, init });
      return fetchImpl(url, init);
    },
    Store: MemoryStore,
    Cache: <T>(name: string, ttl?: number | ((value: T) => number)) =>
      new PersistentTestCache<T>(storage, name, ttl),
    storage: {
      get: async <T>(key: string, fallback: T): Promise<T> => {
        return storage.has(key) ? (storage.get(key) as T) : fallback;
      },
      set: async (key: string, value: unknown) => {
        storage.set(key, value);
        return true;
      },
      delete: async (key: string) => storage.delete(key),
      keys: async () => [...storage.keys()],
      entries: async <T>(prefix = '') => {
        const entries = new Map<string, T>();
        for (const [key, value] of storage) {
          if (key.startsWith(prefix)) entries.set(key, value as T);
        }
        return entries;
      },
      clear: async () => {
        storage.clear();
        return true;
      },
    },
    patchComponent<P>(
      name: string,
      replacement: (Original: (props: P) => ReactNode) => (props: P) => ReactNode,
    ) {
      const patch = replacement as unknown as Patch;
      patches.set(name, patch);
      return () => patches.delete(name);
    },
    settings: {
      set: (key: string, value: unknown) => {
        settingsSets.push({ key, value });
        return Promise.resolve(true);
      },
      addTab: () => () => {},
      openTab: async () => true,
      panel: (render: () => unknown) => {
        settingsPanels.push(render);
        return () => {
          const index = settingsPanels.indexOf(render);
          if (index >= 0) settingsPanels.splice(index, 1);
        };
      },
    },
    setStyle(css: string | null, key?: string) {
      styles.push({ css, key });
    },
  };

  const plugin = new GhHelper(api, {
    enabled: true,
    mode: 'api',
    displayMode: 'badge',
    showBranches: false,
    token: '',
    bridgeUrl: 'http://127.0.0.1:47821',
    serverUrl: 'http://127.0.0.1:47822',
    serverToken: '',
    statusCacheMinutes: 5,
    hosts: 'github.com',
    ...config,
  });

  const render = (component: string, props: RowProps): RenderResult => {
    const patch = patches.get(component);
    assert.ok(patch, `${component} was not patched`);
    reactEffects.length = 0;
    const Original = (originalProps: RowProps): ReactNode => ({
      type: 'Original',
      props: originalProps as Record<string, unknown>,
      children: [],
    });
    const wrapped = patch(Original);
    const tree = wrapped(props);
    const runEffects = () => {
      for (const effect of [...reactEffects]) effect();
      reactEffects.length = 0;
    };
    if (tree.type !== globalWithReact.React.Fragment) {
      let node: unknown = tree;
      if (isReactNode(node) && typeof node.type === 'function' && node.type !== Original) {
        node = (node.type as (componentProps: Record<string, unknown>) => unknown)(node.props);
      }
      const original = isReactNode(node) ? node : null;
      return { original, badges: null, runEffects };
    }
    const original =
      tree.children.find((child): child is ReactNode => isReactNode(child) && child.type === Original) ?? null;
    const badgeElement = tree.children.find(
      (child): child is ReactNode =>
        isReactNode(child) && typeof child.type === 'function' && child.type !== Original,
    );
    if (!badgeElement) return { original, badges: null, runEffects: () => {} };
    const Badges = badgeElement.type as (props: Record<string, unknown>) => unknown;
    const badges = Badges(badgeElement.props);
    return {
      original,
      badges,
      runEffects,
    };
  };

  return {
    plugin,
    patches,
    styles,
    fetchCalls,
    storage,
    settingsSets,
    settingsPanels,
    render,
    setActive: (next: boolean) => {
      active = next;
    },
  };
}

function jsonResponse(body: unknown, status = 200): Promise<{ status: number; body: string }> {
  return Promise.resolve({ status, body: JSON.stringify(body) });
}

function githubFetch(
  handler: (path: string, init?: RequestInit) => Promise<{ status: number; body: string }>,
): FetchImpl {
  return (url, init) => handler(new URL(url).pathname + new URL(url).search, init);
}

function pullHandler(
  pull: Record<string, unknown>,
  reviews: unknown[] = [],
): FetchImpl {
  return githubFetch((path) => (path.includes('/reviews') ? jsonResponse(reviews) : jsonResponse(pull)));
}

function findBadges(tree: unknown): ReactNode[] {
  const found: ReactNode[] = [];
  const visit = (node: unknown) => {
    if (!isReactNode(node)) return;
    if (node.type === 'a') found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return found;
}

function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (!isReactNode(node)) return '';
  return node.children.map(textContent).join('');
}

function findByClass(node: unknown, className: string): ReactNode[] {
  const found: ReactNode[] = [];
  const visit = (current: unknown) => {
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    if (!isReactNode(current)) return;
    const classNames = typeof current.props.className === 'string'
      ? current.props.className.split(/\s+/)
      : [];
    if (classNames.includes(className)) found.push(current);
    for (const child of current.children) visit(child);
  };
  visit(node);
  return found;
}

function storedField(record: unknown, key: string): unknown {
  assert.ok(typeof record === 'object' && record !== null && key in record);
  return (record as Record<string, unknown>)[key];
}

function readMessageProp(node: ReactNode | null): Record<string, unknown> {
  assert.ok(node);
  const message = node.props.msg;
  assert.ok(typeof message === 'object' && message !== null);
  return message as Record<string, unknown>;
}

function readMessageText(node: ReactNode | null): unknown {
  const message = readMessageProp(node);
  return message.text;
}

function getLinkPatch(harness: Harness, name: string): LinkPatch {
  const patch = harness.patches.get(name);
  assert.ok(patch, `${name} was not patched`);
  return patch as unknown as LinkPatch;
}

function evaluateNode(node: ReactNode): ReactNode {
  assert.equal(typeof node.type, 'function');
  const component = node.type as (props: Record<string, unknown>) => ReactNode;
  return component(node.props);
}

async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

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

test('leaves a single approval with the neutral badge style', async () => {
  const harness = createHarness(
    pullHandler({ state: 'open', merged: false }, [{ user: { login: 'alice' }, state: 'APPROVED' }]),
  );
  harness.plugin.start();
  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/70' },
  });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/70' },
  });
  const badge = findBadges(tree.badges)[0]!;
  assert.match(textContent(badge.children[0]), /app - 1 approval$/);
  assert.equal(badge.props.className, 'slick-gh-helper-badge');
});

test('colors green by target-branch approval thresholds', async () => {
  const pulls: Record<number, { branch: string; reviews: unknown[] }> = {
    90: { branch: 'qa', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    91: { branch: 'staging', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    92: { branch: 'development', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    93: {
      branch: 'production',
      reviews: [
        { user: { login: 'alice' }, state: 'APPROVED' },
        { user: { login: 'bob' }, state: 'APPROVED' },
      ],
    },
  };
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const item = pulls[Number(match[1])]!;
      return path.includes('/reviews')
        ? jsonResponse(item.reviews)
        : jsonResponse({ state: 'open', merged: false, base: { ref: item.branch } });
    }),
  );
  harness.plugin.start();
  const msg = {
    text: [90, 91, 92, 93]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  assert.deepEqual(
    findBadges(tree.badges).map((badge) => badge.props.className),
    [
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
    ],
  );
});

test('custom branch thresholds replace the default threshold list', async () => {
  const pulls: Record<number, { branch: string; approvals: number }> = {
    94: { branch: 'release', approvals: 2 },
    95: { branch: 'release', approvals: 3 },
    96: { branch: 'main', approvals: 1 },
    97: { branch: 'qa', approvals: 1 },
  };
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const item = pulls[Number(match[1])]!;
      if (path.includes('/reviews')) {
        return jsonResponse(
          Array.from({ length: item.approvals }, (_, index) => ({
            user: { login: `user${index}` },
            state: 'APPROVED',
          })),
        );
      }
      return jsonResponse({ state: 'open', merged: false, base: { ref: item.branch } });
    }),
    new Map(),
    { branchThresholds: 'qa, release=3' },
  );
  harness.plugin.start();
  const msg = {
    text: [94, 95, 96, 97]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  assert.deepEqual(
    findBadges(tree.badges).map((badge) => badge.props.className),
    [
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
    ],
  );
});

test('replaceLink visual mode replaces link text in place and updates asynchronously', async () => {
  const harness = createHarness(
    githubFetch((path) => {
      if (path.includes('/reviews')) {
        return jsonResponse([
          { user: { login: 'alice' }, state: 'APPROVED' },
          { user: { login: 'bob' }, state: 'APPROVED' },
        ]);
      }
      return jsonResponse({ state: 'open', merged: false });
    }),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const msg = { text: 'Please review https://github.com/acme/app/pull/12 today' };
  const first = harness.render('MessageText', { msg });
  assert.equal(readMessageText(first.original), msg.text);
  first.runEffects();
  await settle();
  const second = harness.render('MessageText', { msg });
  assert.equal(
    readMessageText(second.original),
    'Please review <https://github.com/acme/app/pull/12|app - 2 approvals> today',
  );
  assert.equal(findBadges(second.badges).length, 0);
  assert.equal(msg.text, 'Please review https://github.com/acme/app/pull/12 today');
});

test('replaceLink visual mode rewrites rich text block links', async () => {
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? []
          : { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' },
      ),
    ),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const msg = {
    blocks: [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [{ type: 'link', url: 'https://github.com/acme/app/pull/13' }],
          },
        ],
      },
    ],
  };
  const attempt = harness.render('Blocks', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('Blocks', { msg });
  const replaced = readMessageProp(tree.original);
  assert.ok('blocks' in replaced && Array.isArray(replaced.blocks));
  const rich = replaced.blocks[0] as unknown;
  assert.ok(typeof rich === 'object' && rich !== null && 'elements' in rich);
  const section = Array.isArray(rich.elements) ? rich.elements[0] : undefined;
  assert.ok(typeof section === 'object' && section !== null && 'elements' in section);
  const link = Array.isArray(section.elements) ? section.elements[0] : undefined;
  assert.deepEqual(link, {
    type: 'link',
    url: 'https://github.com/acme/app/pull/13',
    text: 'app - merged',
  });
});

test('replaceLink visual mode replaces rendered Slack links with colored status pills', async () => {
  clearFakeIntervals();
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const number = Number(match[1]);
      if (path.includes('/reviews')) {
        return jsonResponse(
          number === 13
            ? []
            : [
                { user: { login: 'alice' }, state: 'APPROVED' },
                { user: { login: 'bob' }, state: 'APPROVED' },
              ],
        );
      }
      return jsonResponse(
        number === 13
          ? { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' }
          : { state: 'open', merged: false },
      );
    }),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  assert.ok(harness.patches.has('DraggableMrkdwnLink'));
  assert.equal(harness.patches.has('BaseMrkdwnLink'), false);

  const OriginalLink = (props: LinkProps): ReactNode => ({
    type: 'OriginalLink',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderLink = getLinkPatch(harness, 'DraggableMrkdwnLink')(OriginalLink);
  const beforeNode = renderLink({
    url: 'https://github.com/acme/app/pull/12',
    href: 'https://github.com/acme/app/pull/12',
    children: 'https://github.com/acme/app/pull/12',
  });
  const before = beforeNode.type === OriginalLink ? beforeNode : evaluateNode(beforeNode);
  assert.equal(before.type, OriginalLink);
  assert.equal(before.props.className, undefined);

  const msg = { text: 'https://github.com/acme/app/pull/12 https://github.com/acme/app/pull/13' };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();

  const openNode = renderLink({
    url: 'https://github.com/acme/app/pull/12',
    href: 'https://github.com/acme/app/pull/12',
    children: 'old label',
  });
  assert.notEqual(openNode.type, OriginalLink);
  const openBadge = evaluateNode(openNode);
  assert.equal(openBadge.type, OriginalLink);
  assert.equal(
    openBadge.props.className,
    'slick-gh-helper-link-badge slick-gh-helper-link-badge--green',
  );
  assert.equal(openBadge.props.href, 'https://github.com/acme/app/pull/12');
  const openLabel = openBadge.props.children as ReactNode;
  assert.equal(openLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(openLabel), 'app - 2 approvals');
  assert.equal((openLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const mergedNode = renderLink({
    url: 'https://github.com/acme/app/pull/13',
    href: 'https://github.com/acme/app/pull/13',
    children: 'old label',
  });
  const mergedBadge = evaluateNode(mergedNode);
  assert.equal(
    mergedBadge.props.className,
    'slick-gh-helper-link-badge slick-gh-helper-link-badge--merged',
  );
  const mergedLabel = mergedBadge.props.children as ReactNode;
  assert.equal(mergedLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(mergedLabel), 'app - merged');
  assert.equal((mergedLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const unrelatedNode = renderLink({
    url: 'https://github.com/acme/app/pull/999',
    href: 'https://github.com/acme/app/pull/999',
    children: 'unrelated',
  });
  const unrelated =
    unrelatedNode.type === OriginalLink ? unrelatedNode : evaluateNode(unrelatedNode);
  assert.equal(unrelated.type, OriginalLink);
  assert.equal(unrelated.props.className, undefined);
  const nonPr = renderLink({
    url: 'https://github.com/acme/app/issues/4',
    href: 'https://github.com/acme/app/issues/4',
    children: 'issue',
  });
  assert.equal(nonPr.type, OriginalLink);
  clearFakeIntervals();
});

test('replaceLink visual mode unwraps Slack truncated link slugs for PR links with status', async () => {
  clearFakeIntervals();
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? [
              { user: { login: 'alice' }, state: 'APPROVED' },
              { user: { login: 'bob' }, state: 'APPROVED' },
            ]
          : { state: 'open', merged: false },
      ),
    ),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const slugPatch = harness.patches.get('RichTextSlug');
  assert.ok(slugPatch, 'RichTextSlug was not patched');

  type SlugProps = {
    url?: string;
    label?: unknown;
    iconName?: string;
    noLinking?: boolean;
  };
  const OriginalSlug = (props: SlugProps): ReactNode => ({
    type: 'OriginalSlug',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderSlug = (
    slugPatch as unknown as (
      Original: (props: SlugProps) => ReactNode,
    ) => (props: SlugProps) => unknown
  )(OriginalSlug);
  const label: ReactNode = { type: 'InnerLink', props: {}, children: [] };
  const slugProps: SlugProps = {
    url: 'https://github.com/acme/app/pull/12',
    label,
    iconName: 'link',
    noLinking: true,
  };

  const before = renderSlug(slugProps) as ReactNode;
  const beforeResolved = before.type === OriginalSlug ? before : evaluateNode(before);
  assert.equal(beforeResolved.type, OriginalSlug);

  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/12' },
  });
  attempt.runEffects();
  await settle();

  const after = renderSlug(slugProps) as ReactNode;
  const afterResolved = after.type === OriginalSlug ? after : evaluateNode(after);
  assert.equal(afterResolved, label);

  const nonPr = renderSlug({ ...slugProps, url: 'https://github.com/acme/app/issues/4' }) as ReactNode;
  assert.equal(nonPr.type, OriginalSlug);
  clearFakeIntervals();
});

test('optionally shows target <- source branch direction under the status in both modes', async () => {
  clearFakeIntervals();
  const branchFetch = () =>
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? [
              { user: { login: 'alice' }, state: 'APPROVED' },
              { user: { login: 'bob' }, state: 'APPROVED' },
            ]
          : { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/foo' } },
      ),
    );
  const msg = { text: 'https://github.com/acme/app/pull/90' };

  const badgeHarness = createHarness(branchFetch(), new Map(), { showBranches: true });
  badgeHarness.plugin.start();
  const badgeAttempt = badgeHarness.render('MessageText', { msg });
  badgeAttempt.runEffects();
  await settle();
  const badgeTree = badgeHarness.render('MessageText', { msg });
  const badge = findBadges(badgeTree.badges)[0]!;
  const badgeContent = badge.children[0] as ReactNode;
  assert.equal(badgeContent.props.className, 'slick-gh-helper-badge-content');
  const label = badgeContent.children[0] as ReactNode;
  assert.equal(label.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(label), 'app - 2 approvals');
  const repo = label.children[0] as ReactNode;
  assert.equal(repo.props.className, 'slick-gh-helper-badge-repo');
  assert.equal(repo.children[0], 'app');
  const branches = badgeContent.children[1] as ReactNode;
  assert.equal(branches.props.className, 'slick-gh-helper-badge-branches');
  assert.equal(textContent(branches), 'main <- feature/foo');
  const [target, arrow, source] = branches.children as ReactNode[];
  assert.equal(
    target.props.className,
    'slick-gh-helper-badge-branch slick-gh-helper-badge-branch--red',
  );
  assert.equal(target.children[0], 'main');
  assert.equal(arrow.props.className, 'slick-gh-helper-badge-branch-arrow');
  assert.equal(arrow.children[0], ' <- ');
  assert.equal(source.props.className, 'slick-gh-helper-badge-branch');
  assert.equal(source.children[0], 'feature/foo');
  assert.match(
    badgeHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-badge-repo\s*\{[^}]*font-weight:\s*800/,
  );
  assert.match(
    badgeHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-badge-branches\s*\{[^}]*font-weight:\s*500/,
  );

  const defaultHarness = createHarness(branchFetch(), new Map());
  defaultHarness.plugin.start();
  const defaultAttempt = defaultHarness.render('MessageText', { msg });
  defaultAttempt.runEffects();
  await settle();
  const defaultTree = defaultHarness.render('MessageText', { msg });
  const defaultLabel = findBadges(defaultTree.badges)[0]!.children[0] as ReactNode;
  assert.equal(defaultLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(defaultLabel), 'app - 2 approvals');
  assert.equal((defaultLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const linkHarness = createHarness(branchFetch(), new Map(), {
    displayMode: 'replaceLink',
    showBranches: true,
  });
  linkHarness.plugin.start();
  const linkAttempt = linkHarness.render('MessageText', { msg });
  linkAttempt.runEffects();
  await settle();
  const OriginalLink = (props: LinkProps): ReactNode => ({
    type: 'OriginalLink',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderLink = getLinkPatch(linkHarness, 'DraggableMrkdwnLink')(OriginalLink);
  const linkNode = renderLink({
    url: 'https://github.com/acme/app/pull/90',
    href: 'https://github.com/acme/app/pull/90',
    children: 'old label',
  });
  const linkBadge = evaluateNode(linkNode);
  assert.equal(linkBadge.type, OriginalLink);
  const linkContent = linkBadge.props.children as ReactNode;
  assert.equal(linkContent.props.className, 'slick-gh-helper-badge-content');
  const linkLabel = linkContent.children[0] as ReactNode;
  assert.equal(linkLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(linkLabel), 'app - 2 approvals');
  assert.equal((linkLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');
  const linkBranches = linkContent.children[1] as ReactNode;
  assert.equal(textContent(linkBranches), 'main <- feature/foo');
  const [linkTarget, linkArrow, linkSource] = linkBranches.children as ReactNode[];
  assert.equal(
    linkTarget.props.className,
    'slick-gh-helper-badge-branch slick-gh-helper-badge-branch--red',
  );
  assert.equal(linkArrow.props.className, 'slick-gh-helper-badge-branch-arrow');
  assert.equal(linkSource.props.className, 'slick-gh-helper-badge-branch');
  assert.match(
    linkHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-link-badge\s*\{[^}]*margin:\s*2px 2px\s*!important/,
  );
  clearFakeIntervals();
});

test('colors target and source branch names by environment', async () => {
  clearFakeIntervals();
  const branches = new Map<number, [string, string]>([
    [101, ['development', 'dev']],
    [102, ['develop', 'qa']],
    [103, ['staging', 'prod']],
    [104, ['production', 'master']],
    [105, ['base', 'main']],
  ]);
  const fetchImpl: FetchImpl = githubFetch((path) => {
    const match = /\/pulls\/(\d+)/.exec(path);
    if (!match) return jsonResponse([]);
    const [target, source] = branches.get(Number(match[1]))!;
    if (path.includes('/reviews')) return jsonResponse([]);
    return jsonResponse({
      state: 'open',
      merged: false,
      base: { ref: target },
      head: { ref: source },
    });
  });
  const harness = createHarness(fetchImpl, new Map(), { showBranches: true });
  harness.plugin.start();
  const msg = {
    text: [...branches.keys()]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  const rendered = findBadges(tree.badges);
  assert.equal(rendered.length, branches.size);
  const expected = [
    ['--blue', '--blue'],
    ['--blue', '--yellow'],
    ['--orange', '--red'],
    ['--red', '--red'],
    ['--red', '--red'],
  ];
  for (const [index, [targetClass, sourceClass]] of expected.entries()) {
    const branchLine = rendered[index]!.children[0] as ReactNode;
    const line = branchLine.children[1] as ReactNode;
    const [target, , source] = line.children as ReactNode[];
    assert.equal(
      target.props.className,
      `slick-gh-helper-badge-branch slick-gh-helper-badge-branch${targetClass}`,
    );
    assert.equal(
      source.props.className,
      `slick-gh-helper-badge-branch slick-gh-helper-badge-branch${sourceClass}`,
    );
  }
  clearFakeIntervals();
});

test('renders each configurable badge design with its distinct structure', async () => {
  clearFakeIntervals();
  const specs = [
    {
      number: 1,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/a' } },
      reviewers: [] as string[],
    },
    {
      number: 2,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/b' } },
      reviewers: ['alice'],
    },
    {
      number: 3,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'development' } },
      reviewers: ['alice', 'bob'],
    },
    {
      number: 4,
      pull: { state: 'open', merged: false, base: { ref: 'qa' }, head: { ref: 'feature/c' } },
      reviewers: ['alice'],
    },
    {
      number: 5,
      pull: {
        state: 'closed',
        merged: true,
        merged_at: '2026-01-01T00:00:00Z',
        base: { ref: 'main' },
        head: { ref: 'staging' },
      },
      reviewers: [] as string[],
    },
  ];
  const fetchImpl: FetchImpl = githubFetch((path) => {
    const match = /\/pulls\/(\d+)/.exec(path);
    if (!match) return jsonResponse([]);
    const spec = specs.find((item) => item.number === Number(match[1]));
    if (!spec) return jsonResponse({}, 404);
    if (path.includes('/reviews')) {
      return jsonResponse(
        spec.reviewers.map((login, index) => ({
          user: { login },
          state: 'APPROVED',
          reviewId: index,
        })),
      );
    }
    return jsonResponse(spec.pull);
  });
  const msg = { text: specs.map((spec) => `https://github.com/acme/app/pull/${spec.number}`).join(' ') };

  const designs = [
    ['approvalMeter', 'meter'],
    ['ledgerChip', 'ledger'],
    ['miniCard', 'card'],
    ['splitTag', 'split'],
  ] as const;
  for (const [design, suffix] of designs) {
    const harness = createHarness(fetchImpl, new Map(), { badgeDesign: design, showBranches: true });
    harness.plugin.start();
    const attempt = harness.render('MessageText', { msg });
    attempt.runEffects();
    await settle();
    const tree = harness.render('MessageText', { msg });
    const badges = findBadges(tree.badges);
    assert.equal(badges.length, 5);
    for (const [index, badge] of badges.entries()) {
      assert.ok(
        String(badge.props.className).includes(`slick-gh-helper-badge--design-${suffix}`),
        `${design} badge ${index} should include its design class`,
      );
      assert.ok(
        String(badge.props.className).includes(`slick-gh-helper-design-${suffix}`),
        `${design} badge ${index} should include its shared design class`,
      );
    }
    assert.match(String(badges[0]!.props.className), /--zero/);
    assert.match(String(badges[1]!.props.className), /^(?!.*--green)/);
    assert.match(String(badges[2]!.props.className), /--green/);
    assert.match(String(badges[3]!.props.className), /--green/);
    assert.match(String(badges[4]!.props.className), /--merged/);

    if (design === 'approvalMeter') {
      const glyphs = badges.map((badge) => findByClass(badge, 'slick-gh-helper-meter-glyph').length);
      assert.deepEqual(glyphs, [0, 0, 0, 0, 0]);
      const meterSizes = badges.map((badge) => findByClass(badge, 'slick-gh-helper-meter')[0]?.children.length ?? 0);
      assert.deepEqual(meterSizes, [2, 2, 2, 1, 0]);
      const firstMeter = findByClass(badges[0]!, 'slick-gh-helper-meter')[0]!;
      assert.equal((firstMeter.children[0] as ReactNode).props.className, undefined);
      const secondMeter = findByClass(badges[1]!, 'slick-gh-helper-meter')[0]!;
      assert.equal((secondMeter.children[0] as ReactNode).props.className, 'on');
      assert.equal(
        textContent(findByClass(badges[2]!, 'slick-gh-helper-badge-branches')),
        'main ← development',
      );
    }

    if (design === 'ledgerChip') {
      const words = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-state')));
      assert.deepEqual(words, ['OPEN', 'OPEN', 'READY', 'READY', 'MERGED']);
      const numbers = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-num')));
      assert.deepEqual(numbers, ['#1', '#2', '#3', '#4', '#5']);
      const counts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-count')));
      assert.deepEqual(counts, ['0/2', '1/2', '2/2', '1/1', '']);
      assert.equal(
        textContent(findByClass(badges[4]!, 'slick-gh-helper-badge-branches')),
        'main ← staging',
      );
    }

    if (design === 'miniCard') {
      const verdicts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-card-verdict')));
      assert.deepEqual(verdicts, ['Needs review', 'Needs review', '', '', 'Merged']);
      const dots = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-dot').length);
      assert.deepEqual(dots, [0, 0, 0, 0, 0]);
      const pipTexts = badges.map((badge) =>
        findByClass(badge, 'slick-gh-helper-card-pip').map((pip) => textContent(pip)),
      );
      assert.deepEqual(pipTexts, [['', ''], ['', ''], ['', ''], [''], ['', '']]);
      const nums = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-card-num')));
      assert.deepEqual(nums, ['#1', '#2', '#3', '#4', '#5']);
      const pipCounts = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-pip').length);
      assert.deepEqual(pipCounts, [2, 2, 2, 1, 2]);
      const onCounts = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-pip--on').length);
      assert.deepEqual(onCounts, [0, 1, 2, 1, 0]);
      const chips = badges.map((badge) =>
        findByClass(badge, 'slick-gh-helper-card-branch').map((chip) => textContent(chip)),
      );
      assert.deepEqual(chips, [
        ['main', 'feature/a'],
        ['main', 'feature/b'],
        ['main', 'development'],
        ['qa', 'feature/c'],
        ['main', 'staging'],
      ]);
    }

    if (design === 'splitTag') {
      const words = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-split-word')));
      assert.deepEqual(words, ['Open', 'Open', 'Ready', 'Ready', 'Merged']);
      const counts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-split-count')));
      assert.deepEqual(counts, ['0/2', '1/2', '2/2', '1/1', '']);
      assert.equal(findByClass(badges[4]!, 'slick-gh-helper-split-count').length, 0);
      assert.equal(
        textContent(findByClass(badges[2]!, 'slick-gh-helper-badge-branches')),
        'main ← development',
      );
    }
  }

  for (const [design, suffix] of designs) {
    const linkHarness = createHarness(fetchImpl, new Map(), {
      badgeDesign: design,
      displayMode: 'replaceLink',
      showBranches: true,
    });
    linkHarness.plugin.start();
    const linkMsg = { text: 'https://github.com/acme/app/pull/3' };
    const linkAttempt = linkHarness.render('MessageText', { msg: linkMsg });
    linkAttempt.runEffects();
    await settle();
    const OriginalLink = (props: LinkProps): ReactNode => ({
      type: 'OriginalLink',
      props: props as Record<string, unknown>,
      children: [],
    });
    const renderLink = getLinkPatch(linkHarness, 'DraggableMrkdwnLink')(OriginalLink);
    const linkNode = renderLink({
      url: 'https://github.com/acme/app/pull/3',
      href: 'https://github.com/acme/app/pull/3',
      children: 'old label',
    });
    const linkBadge = evaluateNode(linkNode);
    assert.ok(
      String(linkBadge.props.className).includes(`slick-gh-helper-link-badge--design-${suffix}`),
    );
    assert.ok(
      String(linkBadge.props.className).includes(`slick-gh-helper-design-${suffix}`),
    );
    const renderedText = textContent(linkBadge.props.children);
    assert.ok(renderedText.includes('app'), `${design} link should render repo`);
    assert.ok(renderedText.includes('main'), `${design} link should render branch line`);
    assert.ok(renderedText.includes('development'), `${design} link should render source branch`);
    const markers: Record<typeof design, string[]> = {
      approvalMeter: ['2 approvals'],
      ledgerChip: ['READY', '#3', '2/2'],
      miniCard: ['#3', '2 of 2'],
      splitTag: ['Ready', '2/2'],
    };
    for (const marker of markers[design]) {
      assert.ok(renderedText.includes(marker), `${design} link should include ${marker}`);
    }
  }
  clearFakeIntervals();
});

test('exposes all badge design options in plugin settings', () => {
  const badgeSetting = GhHelper.settings.badgeDesign;
  assert.equal(badgeSetting?.type, 'select');
  assert.equal(badgeSetting?.default, 'classic');
  assert.deepEqual(
    badgeSetting?.options?.map((option) => option.value),
    ['classic', 'approvalMeter', 'ledgerChip', 'miniCard', 'splitTag'],
  );
});

test('provides a Customize panel with visual badge design dropdown preview', async () => {
  const harness = createHarness(
    pullHandler({ state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'development' } }, []),
    new Map(),
    { badgeDesign: 'approvalMeter' },
  );
  harness.plugin.start();
  assert.equal(harness.settingsPanels.length, 1);
  const renderPanel = harness.settingsPanels[0]!;
  const panelNode = renderPanel();
  assert.ok(isReactNode(panelNode));
  assert.equal(typeof panelNode.type, 'function');
  const Customize = panelNode.type as (props: Record<string, unknown>) => unknown;
  const tree = Customize(panelNode.props);
  assert.ok(isReactNode(tree));

  const select = findByClass(tree, 'slick-gh-helper-customize-select')[0];
  assert.ok(select);
  assert.equal(select.type, 'select');
  assert.equal(select.props.value, 'approvalMeter');
  const optionNodes = select.children.filter(
    (child): child is ReactNode => isReactNode(child) && child.type === 'option',
  );
  assert.deepEqual(
    optionNodes.map((option) => option.props.value),
    ['classic', 'approvalMeter', 'ledgerChip', 'miniCard', 'splitTag'],
  );

  assert.equal(findByClass(tree, 'slick-gh-helper-badge--design-meter').length, 3);
  const change = select.props.onChange;
  assert.equal(typeof change, 'function');
  if (typeof change !== 'function') assert.fail('select onChange should be a function');
  change({ target: { value: 'miniCard' } });
  assert.deepEqual(harness.settingsSets, [{ key: 'badgeDesign', value: 'miniCard' }]);

  await harness.plugin.stop();
  assert.equal(harness.settingsPanels.length, 0);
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
