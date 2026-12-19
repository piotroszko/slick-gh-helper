import { SlickPlugin, type SlickFetch, type SlackMessage } from '$slick';
import { lookupPr } from './bridge.ts';
import { authMode, fetchPrStatus, type FetchPrResult } from './github.ts';
import * as meta from './meta.ts';
import {
  DEFAULT_HOSTS,
  collectPrRefs,
  formatPrStatus,
  parseBranchThresholds,
  parseHosts,
  parsePrUrl,
  prLinkLabel,
  requiredApprovals,
  type PrRef,
  type PrStatus,
} from './pr.ts';
import { replaceMessageLinks } from './replace.ts';

type RowProps = { msg?: SlackMessage; message?: SlackMessage; channelId?: string };
type LinkProps = {
  url?: string;
  href?: string;
  children?: unknown;
  [key: string]: unknown;
};

type RepoAccess = { account: string | null; checkedAt: number };

const SKIP_TTL_MS = 10 * 60 * 1000;
const BRIDGE_STATUS_TTL_MS = 2 * 60 * 1000;
const HIGH_APPROVAL_REFRESH_MS = 30 * 60 * 1000;
const MERGED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MESSAGE_HISTORY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;

const STYLE = `
.slick-gh-helper-badges {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-left: 6px;
  padding-bottom: 2px;
  vertical-align: middle;
}
.slick-gh-helper-badge,
.slick-gh-helper-link-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 1px 6px;
  border: 1px solid var(--slick-gh-border, rgba(128, 128, 128, 0.45));
  border-radius: 4px;
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14));
  color: inherit;
  font-size: 0.85em;
  font-weight: 500;
  line-height: 1.45;
  text-decoration: none;
  opacity: var(--slick-gh-opacity, 0.9);
}
.slick-gh-helper-badge:hover,
.slick-gh-helper-link-badge:hover {
  opacity: 1;
  text-decoration: none;
}
.slick-gh-helper-badge--zero,
.slick-gh-helper-link-badge--zero {
  --slick-gh-border: rgba(128, 128, 128, 0.4);
  --slick-gh-bg: rgba(128, 128, 128, 0.12);
  --slick-gh-opacity: 0.7;
  --slick-gh-accent: #9aa4b2;
}
.slick-gh-helper-badge--green,
.slick-gh-helper-link-badge--green {
  --slick-gh-border: rgba(46, 160, 67, 0.65);
  --slick-gh-bg: rgba(46, 160, 67, 0.2);
  --slick-gh-accent: #46c05b;
}
.slick-gh-helper-badge--merged,
.slick-gh-helper-link-badge--merged {
  --slick-gh-border: rgba(137, 87, 229, 0.7);
  --slick-gh-bg: rgba(137, 87, 229, 0.22);
  --slick-gh-accent: #a371f7;
}
.slick-gh-helper-link-badge {
  display: inline-flex !important;
  align-items: center !important;
  gap: 4px !important;
  margin: 0 2px;
  padding: 1px 8px 1px 6px !important;
  border: 1px solid var(--slick-gh-border, rgba(128, 128, 128, 0.45)) !important;
  border-radius: 999px !important;
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14)) !important;
  color: inherit !important;
  font-size: 0.85em !important;
  font-weight: 600 !important;
  line-height: 1.45 !important;
  text-decoration: none !important;
  vertical-align: middle;
  box-shadow: 0 1px 0 rgba(0, 0, 0, 0.12) !important;
  opacity: var(--slick-gh-opacity, 0.9) !important;
  white-space: nowrap;
}
.slick-gh-helper-link-badge::before {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--slick-gh-accent, #9aa4b2);
  box-shadow: 0 0 5px var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-link-badge > svg,
.slick-gh-helper-link-badge > img {
  display: none !important;
}
.slick-gh-helper-link-badge::after {
  content: none !important;
  display: none !important;
}
`;

function badgeClass(
  base: 'slick-gh-helper-badge' | 'slick-gh-helper-link-badge',
  status: PrStatus,
  thresholds: ReadonlyMap<string, number>,
): string {
  const modifier = status.merged
    ? '--merged'
    : status.approvals === 0
      ? '--zero'
      : status.approvals >= requiredApprovals(status.branch, thresholds)
        ? '--green'
        : '';
  return modifier ? `${base} ${base}${modifier}` : base;
}

class LookupCancelled extends Error {}

function readRepoAccess(value: unknown): RepoAccess | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.account !== null && typeof record.account !== 'string') return null;
  if (typeof record.checkedAt !== 'number' || !Number.isFinite(record.checkedAt)) return null;
  return { account: record.account, checkedAt: record.checkedAt };
}

function messageTimestampMs(message: SlackMessage): number | null {
  const raw = message.ts;
  let value: number;
  if (typeof raw === 'number') value = raw;
  else if (typeof raw === 'string' && raw.trim()) value = Number(raw.trim());
  else return null;
  if (!Number.isFinite(value) || value <= 0) return null;
  return value > 1e12 ? value : value * 1000;
}

function isOldMessage(message: SlackMessage): boolean {
  const timestamp = messageTimestampMs(message);
  return timestamp !== null && Date.now() - timestamp > MESSAGE_HISTORY_MAX_AGE_MS;
}

export default class GhHelper extends SlickPlugin<typeof meta.settings> {
  static readonly id = meta.id;
  static readonly pluginName = meta.pluginName;
  static readonly description = meta.description;
  static readonly defaultEnabled = meta.defaultEnabled;
  static readonly settings = meta.settings;
  static readonly requiredAPIs = [] as const;

  private hosts: readonly string[] = DEFAULT_HOSTS;
  private branchThresholds = parseBranchThresholds(meta.settings.branchThresholds.default);
  private readonly pending = new Set<string>();
  private readonly statuses = new this.api.Store<Record<string, PrStatus>>({});
  private readonly prCache = this.api.Cache<PrStatus | null>(
    'pr-status',
    (status) => this.statusTtlMs(status),
    1000,
  );

  private readonly request: SlickFetch = async (url, init) => {
    try {
      return await this.api.fetch(url, init);
    } catch (error) {
      if (typeof globalThis.fetch !== 'function') throw error;
      const response = await globalThis.fetch(url, init);
      return { status: response.status, body: await response.text() };
    }
  };

  private usePrLookups(prs: readonly PrRef[], cachedOnly = false) {
    const key = prs.map((pr) => pr.key).join('\n');
    React.useEffect(() => {
      for (const pr of prs) void this.lookup(pr, false, cachedOnly);
      if (cachedOnly) return;
      const timer = setInterval(() => {
        for (const pr of prs) void this.lookup(pr, true);
      }, this.refreshIntervalMs());
      return () => clearInterval(timer);
    }, [key, cachedOnly]);
  }

  private readonly Badges = (props: { prs: readonly PrRef[]; cachedOnly: boolean }) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs, props.cachedOnly);

    const items: { pr: PrRef; status: PrStatus }[] = [];
    for (const pr of props.prs) {
      const status = statuses[pr.key];
      if (status) items.push({ pr, status });
    }
    if (!items.length) return null;

    return React.createElement(
      'span',
      { className: 'slick-gh-helper-badges' },
      items.map(({ pr, status }) =>
        React.createElement(
          'a',
          {
            key: pr.key,
            className: badgeClass('slick-gh-helper-badge', status, this.branchThresholds),
            href: pr.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: `${pr.repo} — ${status.state}, ${status.approvals} approval${status.approvals === 1 ? '' : 's'}`,
          },
          prLinkLabel(pr, status),
        ),
      ),
    );
  };

  private readonly PrLink = (props: {
    Original: (linkProps: LinkProps) => unknown;
    linkProps: LinkProps;
    pr: PrRef;
  }) => {
    const statuses = this.statuses.use();
    const status = statuses[props.pr.key];
    if (!status) return React.createElement(props.Original, props.linkProps);
    return React.createElement(props.Original, {
      ...props.linkProps,
      className: badgeClass('slick-gh-helper-link-badge', status, this.branchThresholds),
      children: prLinkLabel(props.pr, status),
      title: `${props.pr.repo} — ${status.state}, ${status.approvals} approval${status.approvals === 1 ? '' : 's'}`,
    });
  };

  private readonly RenderedMessage = (props: {
    Original: (rowProps: RowProps) => unknown;
    rowProps: RowProps;
    message: SlackMessage;
    prs: readonly PrRef[];
    propKey: 'msg' | 'message';
    cachedOnly: boolean;
  }) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs, props.cachedOnly);
    const replaced = replaceMessageLinks(props.message, statuses, this.hosts);
    const rowProps =
      replaced === props.message
        ? props.rowProps
        : { ...props.rowProps, [props.propKey]: replaced };
    return React.createElement(props.Original, rowProps);
  };

  start() {
    this.hosts = parseHosts(this.config.hosts);
    this.branchThresholds = parseBranchThresholds(
      this.config.branchThresholds === undefined
        ? meta.settings.branchThresholds.default
        : this.config.branchThresholds,
    );
    this.api.setStyle(STYLE, 'badges');
    this.patchRows('MessageText');
    this.patchRows('Blocks');
    if (this.config.displayMode === 'replaceLink') {
      this.patchLinkRenderer('DraggableMrkdwnLink');
    }
  }

  stop() {
    this.pending.clear();
  }

  private patchRows(name: 'MessageText' | 'Blocks') {
    this.api.patchComponent<RowProps>(name, (Original) => (props) => {
      const message = props.msg ?? props.message;
      const hasBlocks = Array.isArray(message?.blocks) && message.blocks.length > 0;
      if ((name === 'Blocks') !== hasBlocks) return React.createElement(Original, props);
      if (!message) return React.createElement(Original, props);
      const prs = collectPrRefs(message, this.hosts);
      if (!prs.length) return React.createElement(Original, props);
      const cachedOnly = isOldMessage(message);
      if (this.config.displayMode === 'replaceLink') {
        const propKey: 'msg' | 'message' =
          props.msg !== undefined && props.msg !== null ? 'msg' : 'message';
        return React.createElement(this.RenderedMessage, {
          Original,
          rowProps: props,
          message,
          prs,
          propKey,
          cachedOnly,
        });
      }
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(Original, props),
        React.createElement(this.Badges, { prs, cachedOnly }),
      );
    });
  }

  private patchLinkRenderer(name: 'DraggableMrkdwnLink') {
    this.api.patchComponent<LinkProps>(name, (Original) => (props) => {
      const rawUrl =
        typeof props.url === 'string'
          ? props.url
          : typeof props.href === 'string'
            ? props.href
            : '';
      const pr = rawUrl ? parsePrUrl(rawUrl, this.hosts) : null;
      if (!pr) return React.createElement(Original, props);
      return React.createElement(this.PrLink, {
        Original,
        linkProps: props,
        pr,
      });
    });
  }

  private backendKey(): string {
    return this.config.mode === 'bridge' ? 'bridge' : `api:${authMode(this.config.token)}`;
  }

  private refreshIntervalMs(): number {
    if (this.config.mode === 'bridge') return BRIDGE_STATUS_TTL_MS;
    const minutes = Number(this.config.statusCacheMinutes);
    return (Number.isFinite(minutes) && minutes > 0 ? minutes : 5) * 60_000;
  }

  private statusTtlMs(status: PrStatus | null): number {
    if (!status) return SKIP_TTL_MS;
    if (status.merged) return MERGED_TTL_MS;
    if (status.approvals >= 2) return Math.max(HIGH_APPROVAL_REFRESH_MS, this.refreshIntervalMs());
    return this.refreshIntervalMs();
  }

  private async readCachedStatus(cacheKey: string): Promise<PrStatus | null> {
    const memory = this.prCache.peek(cacheKey);
    if (memory !== undefined) return memory;
    const stored = await this.api.storage.get<unknown>(`cache:pr-status:${cacheKey}`, null);
    if (!this.api.isActive()) return null;
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return null;
    const entry = stored as Record<string, unknown>;
    if (typeof entry.expires !== 'number' || entry.expires <= Date.now()) return null;
    const value = entry.value;
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const status = value as Record<string, unknown>;
    if (
      (status.state !== 'open' && status.state !== 'closed' && status.state !== 'merged') ||
      typeof status.merged !== 'boolean' ||
      typeof status.approvals !== 'number' ||
      !Number.isFinite(status.approvals)
    ) {
      return null;
    }
    return value as PrStatus;
  }

  private async lookup(pr: PrRef, forceRecheck = false, cachedOnly = false) {
    if (!this.api.isActive()) return;
    const current = this.statuses.get()[pr.key];
    if (forceRecheck ? !current || current.merged : current) return;
    if (this.pending.has(pr.key)) return;
    this.pending.add(pr.key);
    try {
      const cacheKey = `${pr.key}|${this.backendKey()}`;
      if (cachedOnly) {
        const status = await this.readCachedStatus(cacheKey);
        if (!this.api.isActive() || !status) return;
        this.statuses.update((state) => ({ ...state, [pr.key]: status }));
        return;
      }
      const status = await this.prCache.get(cacheKey, () => this.fetchStatus(pr));
      if (!this.api.isActive()) return;
      if (status) {
        this.statuses.update((state) => {
          const existing = state[pr.key];
          if (
            existing &&
            existing.state === status.state &&
            existing.merged === status.merged &&
            existing.approvals === status.approvals &&
            existing.branch === status.branch
          ) {
            return state;
          }
          return { ...state, [pr.key]: status };
        });
      } else if (forceRecheck) {
        this.statuses.update((state) => {
          if (!(pr.key in state)) return state;
          const next = { ...state };
          delete next[pr.key];
          return next;
        });
      }
    } catch (error) {
      if (error instanceof LookupCancelled) return;
      this.log(`PR lookup failed for ${pr.url}:`, error instanceof Error ? error.message : error);
    } finally {
      this.pending.delete(pr.key);
    }
  }

  private async fetchStatus(pr: PrRef): Promise<PrStatus | null> {
    const result =
      this.config.mode === 'bridge'
        ? await this.fetchBridgeStatus(pr)
        : await fetchPrStatus(this.request, pr, this.config.token);
    if (!this.api.isActive()) throw new LookupCancelled('Plugin became inactive.');
    if (result.kind === 'ok') return result.status;
    if (result.kind === 'skip') return null;
    throw new Error(result.message);
  }

  private async fetchBridgeStatus(pr: PrRef): Promise<FetchPrResult> {
    const storageKey = `repo-account:${pr.repoKey}`;
    const saved = readRepoAccess(await this.api.storage.get<unknown>(storageKey, null));
    if (!this.api.isActive()) throw new LookupCancelled('Plugin became inactive.');
    if (saved && saved.account === null && Date.now() - saved.checkedAt < SKIP_TTL_MS) {
      return { kind: 'skip' };
    }

    const result = await lookupPr(this.request, this.config.bridgeUrl, {
      host: pr.host,
      owner: pr.owner,
      repo: pr.repo,
      number: pr.number,
      account: saved?.account ?? undefined,
    });
    if (!this.api.isActive()) throw new LookupCancelled('Plugin became inactive.');

    if (result.kind === 'ok') {
      await this.api.storage.set(storageKey, {
        account: result.account,
        checkedAt: Date.now(),
      } satisfies RepoAccess);
      return { kind: 'ok', status: result.status };
    }

    if (result.kind === 'no-access') {
      await this.api.storage.set(storageKey, {
        account: null,
        checkedAt: Date.now(),
      } satisfies RepoAccess);
      return { kind: 'skip' };
    }

    return { kind: 'error', message: result.message };
  }
}
