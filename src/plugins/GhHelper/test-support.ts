import assert from 'node:assert/strict';
import { test } from 'node:test';
import { build } from 'esbuild';

export type ReactNode = {
  type: unknown;
  props: Record<string, unknown>;
  children: unknown[];
};

export function isReactNode(value: unknown): value is ReactNode {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    'props' in value &&
    'children' in value
  );
}

export const reactEffects: (() => void)[] = [];

type FakeInterval = { callback: () => void; delay: number };
export const fakeIntervals = new Map<number, FakeInterval>();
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
export function clearFakeIntervals() {
  fakeIntervals.clear();
}
export function tickFakeIntervals() {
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
export const { default: GhHelper } = (await import(moduleUrl)) as { default: PluginClass };

type FetchCall = { url: string; init?: RequestInit };

export type FetchImpl = (url: string, init?: RequestInit) => Promise<{ status: number; body: string }>;

export type RowProps = { msg?: Record<string, unknown>; message?: Record<string, unknown> };
type Patch = (Original: (props: RowProps) => ReactNode) => (props: RowProps) => ReactNode;
type LinkProps = { url?: string; href?: string; children?: unknown };
export type LinkPatch = (Original: (props: LinkProps) => ReactNode) => (props: LinkProps) => ReactNode;

type RenderResult = {
  original: ReactNode | null;
  badges: unknown;
  runEffects(): void;
};

export type Harness = {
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

export function createHarness(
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

export function jsonResponse(body: unknown, status = 200): Promise<{ status: number; body: string }> {
  return Promise.resolve({ status, body: JSON.stringify(body) });
}

export function githubFetch(
  handler: (path: string, init?: RequestInit) => Promise<{ status: number; body: string }>,
): FetchImpl {
  return (url, init) => handler(new URL(url).pathname + new URL(url).search, init);
}

export function pullHandler(
  pull: Record<string, unknown>,
  reviews: unknown[] = [],
): FetchImpl {
  return githubFetch((path) => (path.includes('/reviews') ? jsonResponse(reviews) : jsonResponse(pull)));
}

export function findBadges(tree: unknown): ReactNode[] {
  const found: ReactNode[] = [];
  const visit = (node: unknown) => {
    if (!isReactNode(node)) return;
    if (node.type === 'a') found.push(node);
    for (const child of node.children) visit(child);
  };
  visit(tree);
  return found;
}

export function textContent(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(textContent).join('');
  if (!isReactNode(node)) return '';
  return node.children.map(textContent).join('');
}

export function findByClass(node: unknown, className: string): ReactNode[] {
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

export function storedField(record: unknown, key: string): unknown {
  assert.ok(typeof record === 'object' && record !== null && key in record);
  return (record as Record<string, unknown>)[key];
}

export function readMessageProp(node: ReactNode | null): Record<string, unknown> {
  assert.ok(node);
  const message = node.props.msg;
  assert.ok(typeof message === 'object' && message !== null);
  return message as Record<string, unknown>;
}

export function readMessageText(node: ReactNode | null): unknown {
  const message = readMessageProp(node);
  return message.text;
}

export function getLinkPatch(harness: Harness, name: string): LinkPatch {
  const patch = harness.patches.get(name);
  assert.ok(patch, `${name} was not patched`);
  return patch as unknown as LinkPatch;
}

export function evaluateNode(node: ReactNode): ReactNode {
  assert.equal(typeof node.type, 'function');
  const component = node.type as (props: Record<string, unknown>) => ReactNode;
  return component(node.props);
}

export async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

