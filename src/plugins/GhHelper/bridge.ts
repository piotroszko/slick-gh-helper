import type { SlickFetch } from '$slick';
import type { PrStatus } from './pr.ts';

export type BridgeRequest = {
  host: string;
  owner: string;
  repo: string;
  number: number;
  account?: string;
};

export type LookupResult =
  | { kind: 'ok'; account: string; status: PrStatus }
  | { kind: 'no-access' }
  | { kind: 'unavailable'; message: string };

const STATUS_STATES: Record<string, true> = { open: true, closed: true, merged: true };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readStatus(value: unknown): PrStatus | null {
  if (!isObject(value)) return null;
  if (typeof value.state !== 'string' || STATUS_STATES[value.state] !== true) return null;
  if (typeof value.merged !== 'boolean') return null;
  if (
    typeof value.approvals !== 'number' ||
    !Number.isInteger(value.approvals) ||
    value.approvals < 0
  ) {
    return null;
  }
  let branch: string | undefined;
  if (value.branch !== undefined && value.branch !== null) {
    if (typeof value.branch !== 'string' || !value.branch.trim()) return null;
    branch = value.branch.trim();
  }
  let sourceBranch: string | undefined;
  if (value.sourceBranch !== undefined && value.sourceBranch !== null) {
    if (typeof value.sourceBranch !== 'string' || !value.sourceBranch.trim()) return null;
    sourceBranch = value.sourceBranch.trim();
  }
  return {
    state: value.state as PrStatus['state'],
    merged: value.merged,
    approvals: value.approvals,
    ...(branch ? { branch } : {}),
    ...(sourceBranch ? { sourceBranch } : {}),
  };
}

function bridgeEndpoint(baseUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return `${parsed.href.replace(/\/+$/, '')}/pr`;
}

export async function lookupPr(
  fetchFn: SlickFetch,
  baseUrl: string,
  request: BridgeRequest,
): Promise<LookupResult> {
  const endpoint = bridgeEndpoint(baseUrl);
  if (!endpoint) return { kind: 'unavailable', message: 'Invalid bridge URL.' };

  let response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(request),
    });
  } catch (error) {
    return {
      kind: 'unavailable',
      message: error instanceof Error ? error.message : 'Bridge request failed.',
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(response.body);
  } catch {
    return {
      kind: 'unavailable',
      message: `Bridge returned HTTP ${response.status} with invalid JSON.`,
    };
  }
  if (!isObject(data)) {
    return { kind: 'unavailable', message: `Bridge returned HTTP ${response.status}.` };
  }

  if (data.ok === true) {
    const account = typeof data.account === 'string' && data.account ? data.account : null;
    const status = readStatus(data.status);
    if (!account || !status) return { kind: 'unavailable', message: 'Bridge response was malformed.' };
    return { kind: 'ok', account, status };
  }

  if (data.ok === false && data.reason === 'no-access') return { kind: 'no-access' };

  const message =
    typeof data.message === 'string' && data.message
      ? data.message
      : typeof data.reason === 'string' && data.reason
        ? data.reason
        : `Bridge returned HTTP ${response.status}.`;
  return { kind: 'unavailable', message };
}
