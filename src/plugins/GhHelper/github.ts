import type { SlickFetch } from '$slick';
import { countApprovals, type PrRef, type PrStatus, type PrStatusState } from './pr.ts';

export type FetchPrResult =
  | { kind: 'ok'; status: PrStatus }
  | { kind: 'skip' }
  | { kind: 'error'; message: string };

const STATUS_STATES: Record<string, PrStatusState> = {
  open: 'open',
  closed: 'closed',
  merged: 'merged',
};

export function authMode(token: unknown): 'token' | 'anon' {
  return typeof token === 'string' && token.trim() ? 'token' : 'anon';
}

export function apiBase(host: string): string {
  return host === 'github.com' ? 'https://api.github.com' : `https://${host}/api/v3`;
}

export function prApiUrl(
  host: string,
  owner: string,
  repo: string,
  number: number,
  suffix = '',
): string {
  const base = apiBase(host);
  return `${base}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pulls/${number}${suffix}`;
}

export function githubHeaders(token: unknown): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
  };
  if (typeof token === 'string' && token.trim()) headers.authorization = `Bearer ${token.trim()}`;
  return headers;
}

function readJsonObject(body: string): Record<string, unknown> | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

function readJsonArray(body: string): unknown[] | null {
  let value: unknown;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  return Array.isArray(value) ? value : null;
}

function apiErrorMessage(status: number, body: string): string {
  const data = readJsonObject(body);
  if (data && typeof data.message === 'string' && data.message.trim()) {
    return `GitHub API (${status}): ${data.message.trim().slice(0, 160)}`;
  }
  return `GitHub API returned HTTP ${status}.`;
}

function pullRef(pull: Record<string, unknown>, side: 'base' | 'head'): string | undefined {
  const value = pull[side];
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  const ref = (value as Record<string, unknown>).ref;
  return typeof ref === 'string' && ref.trim() ? ref.trim() : undefined;
}

export function summarizePull(pull: Record<string, unknown>, reviews: readonly unknown[]): PrStatus {
  const rawState = typeof pull.state === 'string' ? pull.state.toUpperCase() : '';
  const merged =
    pull.merged === true ||
    (typeof pull.merged_at === 'string' && pull.merged_at !== '') ||
    rawState === 'MERGED';
  const state: PrStatusState = merged ? 'merged' : STATUS_STATES[rawState.toLowerCase()] ?? 'open';
  const branch = pullRef(pull, 'base');
  const sourceBranch = pullRef(pull, 'head');
  return {
    state,
    merged,
    approvals: countApprovals(reviews),
    ...(branch ? { branch } : {}),
    ...(sourceBranch ? { sourceBranch } : {}),
  };
}

async function fetchReviews(
  fetchFn: SlickFetch,
  pr: PrRef,
  headers: Record<string, string>,
): Promise<{ ok: true; reviews: unknown[] } | { ok: false; result: FetchPrResult }> {
  const reviews: unknown[] = [];
  const base = prApiUrl(pr.host, pr.owner, pr.repo, pr.number, '/reviews');
  for (let page = 1; page <= 10; page++) {
    const url = `${base}?per_page=100&page=${page}`;
    let response;
    try {
      response = await fetchFn(url, { headers });
    } catch (error) {
      return {
        ok: false,
        result: {
          kind: 'error',
          message: error instanceof Error ? error.message : 'GitHub request failed.',
        },
      };
    }
    if (response.status !== 200) {
      return { ok: false, result: { kind: 'error', message: apiErrorMessage(response.status, response.body) } };
    }
    const batch = readJsonArray(response.body);
    if (!batch) {
      return { ok: false, result: { kind: 'error', message: 'GitHub returned invalid review JSON.' } };
    }
    for (const review of batch) reviews.push(review);
    if (batch.length < 100) break;
  }
  return { ok: true, reviews };
}

export async function fetchPrStatus(
  fetchFn: SlickFetch,
  pr: PrRef,
  token: unknown,
): Promise<FetchPrResult> {
  const headers = githubHeaders(token);
  const url = prApiUrl(pr.host, pr.owner, pr.repo, pr.number);
  let response;
  try {
    response = await fetchFn(url, { headers });
  } catch (error) {
    return {
      kind: 'error',
      message: error instanceof Error ? error.message : 'GitHub request failed.',
    };
  }
  if (response.status === 404) return { kind: 'skip' };
  if (response.status !== 200) {
    return { kind: 'error', message: apiErrorMessage(response.status, response.body) };
  }
  const pull = readJsonObject(response.body);
  if (!pull) return { kind: 'error', message: 'GitHub returned invalid pull request JSON.' };

  const preview = summarizePull(pull, []);
  if (preview.merged) return { kind: 'ok', status: preview };

  const reviews = await fetchReviews(fetchFn, pr, headers);
  if (!reviews.ok) return reviews.result;
  return { kind: 'ok', status: summarizePull(pull, reviews.reviews) };
}
