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
  prLinkLabel,
  requiredApprovals,
  type PrRef,
  type PrStatus,
} from './pr.ts';
import { replaceMessageLinks } from './replace.ts';

type RowProps = { msg?: SlackMessage; message?: SlackMessage; channelId?: string };

type RepoAccess = { account: string | null; checkedAt: number };

const SKIP_TTL_MS = 10 * 60 * 1000;
const BRIDGE_STATUS_TTL_MS = 2 * 60 * 1000;
const MERGED_TTL_MS = 24 * 60 * 60 * 1000;

const STYLE = `
.slick-gh-helper-badges {
  display: inline-flex;
  flex-wrap: wrap;
  gap: 4px;
  margin-left: 6px;
  padding-bottom: 2px;
  vertical-align: middle;
}
.slick-gh-helper-badge {
  display: inline-flex;
  align-items: center;
  padding: 0 5px;
  border: 1px solid rgba(128, 128, 128, 0.45);
  border-radius: 4px;
  background: rgba(128, 128, 128, 0.14);
  color: inherit;
  font-size: 0.85em;
  line-height: 1.45;
  text-decoration: none;
  opacity: 0.9;
}
.slick-gh-helper-badge:hover {
  opacity: 1;
}
.slick-gh-helper-badge--zero {
  border-color: rgba(128, 128, 128, 0.4);
  background: rgba(128, 128, 128, 0.12);
  opacity: 0.7;
}
.slick-gh-helper-badge--green {
  border-color: rgba(46, 160, 67, 0.65);
  background: rgba(46, 160, 67, 0.2);
}
.slick-gh-helper-badge--merged {
  border-color: rgba(137, 87, 229, 0.7);
  background: rgba(137, 87, 229, 0.22);
}
`;

function badgeClass(status: PrStatus, thresholds: ReadonlyMap<string, number>): string {
  const modifier = status.merged
    ? 'slick-gh-helper-badge--merged'
    : status.approvals === 0
      ? 'slick-gh-helper-badge--zero'
      : status.approvals >= requiredApprovals(status.branch, thresholds)
        ? 'slick-gh-helper-badge--green'
        : '';
  return modifier ? `slick-gh-helper-badge ${modifier}` : 'slick-gh-helper-badge';
}

class LookupCancelled extends Error {}

function readRepoAccess(value: unknown): RepoAccess | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.account !== null && typeof record.account !== 'string') return null;
  if (typeof record.checkedAt !== 'number' || !Number.isFinite(record.checkedAt)) return null;
  return { account: record.account, checkedAt: record.checkedAt };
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
    (status) => {
      if (!status) return SKIP_TTL_MS;
      if (status.merged) return MERGED_TTL_MS;
      return this.refreshIntervalMs();
    },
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

  private usePrLookups(prs: readonly PrRef[]) {
    const key = prs.map((pr) => pr.key).join('\n');
    React.useEffect(() => {
      for (const pr of prs) void this.lookup(pr);
      const timer = setInterval(() => {
        for (const pr of prs) void this.lookup(pr, true);
      }, this.refreshIntervalMs());
      return () => clearInterval(timer);
    }, [key]);
  }

  private readonly Badges = (props: { prs: readonly PrRef[] }) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs);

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
            className: badgeClass(status, this.branchThresholds),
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

  private readonly RenderedMessage = (props: {
    Original: (rowProps: RowProps) => unknown;
    rowProps: RowProps;
    message: SlackMessage;
    prs: readonly PrRef[];
    propKey: 'msg' | 'message';
  }) => {
    const statuses = this.statuses.use();
    this.usePrLookups(props.prs);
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
      if (this.config.displayMode === 'replaceLink') {
        const propKey: 'msg' | 'message' =
          props.msg !== undefined && props.msg !== null ? 'msg' : 'message';
        return React.createElement(this.RenderedMessage, {
          Original,
          rowProps: props,
          message,
          prs,
          propKey,
        });
      }
      return React.createElement(
        React.Fragment,
        null,
        React.createElement(Original, props),
        React.createElement(this.Badges, { prs }),
      );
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

  private async lookup(pr: PrRef, forceRecheck = false) {
    if (!this.api.isActive()) return;
    const current = this.statuses.get()[pr.key];
    if (forceRecheck ? !current || current.merged : current) return;
    if (this.pending.has(pr.key)) return;
    this.pending.add(pr.key);
    try {
      const cacheKey = `${pr.key}|${this.backendKey()}`;
      const status = forceRecheck
        ? await this.fetchStatus(pr)
        : await this.prCache.get(cacheKey, () => this.fetchStatus(pr));
      if (!this.api.isActive()) return;
      if (status) {
        this.statuses.update((current) => ({ ...current, [pr.key]: status }));
      } else if (forceRecheck) {
        this.statuses.update((current) => {
          if (!(pr.key in current)) return current;
          const next = { ...current };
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
