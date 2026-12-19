export type PrStatusState = 'open' | 'closed' | 'merged';

export type PrStatus = {
  state: PrStatusState;
  merged: boolean;
  approvals: number;
  branch?: string;
  sourceBranch?: string;
};

const STATUS_STATES: Record<string, true> = { open: true, closed: true, merged: true };

export function parsePrStatus(value: unknown): PrStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const status = value as Record<string, unknown>;
  if (typeof status.state !== 'string' || STATUS_STATES[status.state] !== true) return null;
  if (typeof status.merged !== 'boolean') return null;
  if (
    typeof status.approvals !== 'number' ||
    !Number.isInteger(status.approvals) ||
    status.approvals < 0
  ) {
    return null;
  }
  let branch: string | undefined;
  if (status.branch !== undefined && status.branch !== null) {
    if (typeof status.branch !== 'string' || !status.branch.trim()) return null;
    branch = status.branch.trim();
  }
  let sourceBranch: string | undefined;
  if (status.sourceBranch !== undefined && status.sourceBranch !== null) {
    if (typeof status.sourceBranch !== 'string' || !status.sourceBranch.trim()) return null;
    sourceBranch = status.sourceBranch.trim();
  }
  return {
    state: status.state as PrStatus['state'],
    merged: status.merged,
    approvals: status.approvals,
    ...(branch ? { branch } : {}),
    ...(sourceBranch ? { sourceBranch } : {}),
  };
}

export const DEFAULT_REQUIRED_APPROVALS = 2;

export type PrRef = {
  url: string;
  host: string;
  owner: string;
  repo: string;
  number: number;
  key: string;
  repoKey: string;
};

export type ReviewLike = {
  state?: unknown;
  user?: { login?: unknown } | null;
  author?: { login?: unknown } | null;
};

export const DEFAULT_HOSTS: readonly string[] = ['github.com'];

const HOST_RE = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const PR_URL_RE =
  /https?:\/\/([a-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/gi;

const MAX_DEPTH = 10;
const MAX_NODES = 5000;
const MESSAGE_FIELDS = ['text', 'pretext', 'blocks', 'attachments'] as const;

export function normalizeHost(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const host = value
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .replace(/\/.*$/, '');
  if (!host || host.length > 253 || !host.includes('.') || !HOST_RE.test(host)) return null;
  return host;
}

export function parseHosts(value: unknown): string[] {
  const raw = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/)
      : [];
  const hosts: string[] = [];
  for (const entry of raw) {
    const host = normalizeHost(entry);
    if (host && !hosts.includes(host)) hosts.push(host);
  }
  return hosts.length ? hosts : [...DEFAULT_HOSTS];
}

function makeRef(
  hostRaw: string,
  owner: string,
  repo: string,
  numberRaw: string,
  hosts: readonly string[],
): PrRef | null {
  const host = normalizeHost(hostRaw);
  if (!host || !hosts.includes(host)) return null;
  if (!SEGMENT_RE.test(owner) || !SEGMENT_RE.test(repo)) return null;
  if (owner === '.' || owner === '..' || repo === '.' || repo === '..') return null;
  const number = Number(numberRaw);
  if (!Number.isSafeInteger(number) || number <= 0) return null;

  const ownerKey = owner.toLowerCase();
  const repoKeyPart = repo.toLowerCase();
  return {
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
    host,
    owner,
    repo,
    number,
    key: `${host}/${ownerKey}/${repoKeyPart}#${number}`,
    repoKey: `${host}/${ownerKey}/${repoKeyPart}`,
  };
}

export function parsePrUrl(raw: string, hosts: readonly string[] = DEFAULT_HOSTS): PrRef | null {
  const match =
    /^https?:\/\/([a-z0-9.-]+)\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)(?:[/?#]\S*)?$/i.exec(
      raw.trim(),
    );
  if (!match) return null;
  return makeRef(match[1]!, match[2]!, match[3]!, match[4]!, hosts);
}

export type PrUrlMatch = {
  start: number;
  end: number;
  text: string;
  ref: PrRef;
};

export function findPrUrlMatches(
  text: string,
  hosts: readonly string[] = DEFAULT_HOSTS,
): PrUrlMatch[] {
  const matches: PrUrlMatch[] = [];
  const regex = new RegExp(PR_URL_RE.source, PR_URL_RE.flags);
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text))) {
    const ref = makeRef(match[1]!, match[2]!, match[3]!, match[4]!, hosts);
    if (!ref) continue;
    matches.push({
      start: match.index,
      end: match.index + match[0].length,
      text: match[0],
      ref,
    });
  }
  return matches;
}

export function extractPrRefsFromText(
  text: string,
  hosts: readonly string[] = DEFAULT_HOSTS,
): PrRef[] {
  const refs: PrRef[] = [];
  const seen = new Set<string>();
  for (const match of findPrUrlMatches(text, hosts)) {
    if (seen.has(match.ref.key)) continue;
    seen.add(match.ref.key);
    refs.push(match.ref);
  }
  return refs;
}

export function collectPrRefs(message: unknown, hosts: readonly string[] = DEFAULT_HOSTS): PrRef[] {
  const refs: PrRef[] = [];
  const seen = new Set<string>();
  const visited = new WeakSet<object>();
  let nodes = 0;

  const addText = (text: string) => {
    for (const ref of extractPrRefsFromText(text, hosts)) {
      if (seen.has(ref.key)) continue;
      seen.add(ref.key);
      refs.push(ref);
    }
  };

  const visit = (value: unknown, depth: number) => {
    if (depth > MAX_DEPTH || nodes >= MAX_NODES) return;
    nodes++;
    if (typeof value === 'string') {
      addText(value);
      return;
    }
    if (!value || typeof value !== 'object') return;
    if (visited.has(value)) return;
    visited.add(value);
    if (Array.isArray(value)) {
      for (const item of value) visit(item, depth + 1);
      return;
    }
    for (const nested of Object.values(value)) {
      if (typeof nested === 'string' || (nested && typeof nested === 'object')) {
        visit(nested, depth + 1);
      }
    }
  };

  if (typeof message === 'string') {
    visit(message, 0);
  } else if (message && typeof message === 'object') {
    for (const field of MESSAGE_FIELDS) {
      visit((message as Record<string, unknown>)[field], 0);
    }
  }
  return refs;
}

function reviewLogin(review: Record<string, unknown>): string | null {
  const user = review.user;
  if (typeof user === 'object' && user !== null && 'login' in user && typeof user.login === 'string') {
    return user.login;
  }
  const author = review.author;
  if (
    typeof author === 'object' &&
    author !== null &&
    'login' in author &&
    typeof author.login === 'string'
  ) {
    return author.login;
  }
  return null;
}

export function countApprovals(reviews: readonly unknown[]): number {
  const latest = new Map<string, boolean>();
  for (const review of reviews) {
    if (!review || typeof review !== 'object' || Array.isArray(review)) continue;
    const login = reviewLogin(review as Record<string, unknown>);
    if (!login) continue;
    const state =
      'state' in review && typeof review.state === 'string' ? review.state.toUpperCase() : '';
    if (state === 'APPROVED') latest.set(login.toLowerCase(), true);
    else if (state === 'CHANGES_REQUESTED' || state === 'DISMISSED') latest.set(login.toLowerCase(), false);
  }
  let approvals = 0;
  for (const approved of latest.values()) {
    if (approved) approvals++;
  }
  return approvals;
}

export function formatPrStatus(status: PrStatus): string {
  if (status.merged) return 'merged';
  return `${status.approvals} ${status.approvals === 1 ? 'approval' : 'approvals'}`;
}

export function prLinkLabel(pr: PrRef, status: PrStatus): string {
  return `${pr.repo} - ${formatPrStatus(status)}`;
}

export function parseBranchThresholds(value: unknown): Map<string, number> {
  const thresholds = new Map<string, number>();
  if (typeof value !== 'string') return thresholds;
  for (const raw of value.split(/[,\n]+/)) {
    const entry = raw.trim();
    if (!entry) continue;
    let branch = entry;
    let count = 1;
    const separator = entry.lastIndexOf('=');
    if (separator !== -1) {
      branch = entry.slice(0, separator).trim();
      const countText = entry.slice(separator + 1).trim();
      if (!branch || !/^\d+$/.test(countText)) continue;
      count = Number(countText);
      if (!Number.isSafeInteger(count) || count < 1) continue;
    }
    if (branch) thresholds.set(branch, count);
  }
  return thresholds;
}

export function requiredApprovals(
  branch: unknown,
  thresholds: ReadonlyMap<string, number>,
): number {
  if (typeof branch !== 'string') return DEFAULT_REQUIRED_APPROVALS;
  return thresholds.get(branch.trim()) ?? DEFAULT_REQUIRED_APPROVALS;
}
