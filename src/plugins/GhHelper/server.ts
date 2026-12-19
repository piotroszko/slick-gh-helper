import type { SlickFetch } from '$slick';
import { parsePrStatus, type PrRef, type PrStatus } from './pr.ts';

export type ServerLookupResult =
  | { kind: 'ok'; statuses: Record<string, PrStatus> }
  | { kind: 'unavailable'; message: string };

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function serverEndpoint(baseUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  return `${parsed.href.replace(/\/+$/, '')}/status`;
}

export async function lookupServerPrs(
  fetchFn: SlickFetch,
  baseUrl: string,
  token: string,
  prs: readonly PrRef[],
): Promise<ServerLookupResult> {
  if (!prs.length) return { kind: 'ok', statuses: {} };
  const endpoint = serverEndpoint(baseUrl);
  if (!endpoint) return { kind: 'unavailable', message: 'Invalid server URL.' };

  let response;
  try {
    response = await fetchFn(endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token.trim()}`,
      },
      body: JSON.stringify({
        prs: prs.map((pr) => ({
          host: pr.host,
          owner: pr.owner,
          repo: pr.repo,
          number: pr.number,
        })),
      }),
    });
  } catch (error) {
    return {
      kind: 'unavailable',
      message: error instanceof Error ? error.message : 'Server request failed.',
    };
  }

  let data: unknown;
  try {
    data = JSON.parse(response.body);
  } catch {
    return {
      kind: 'unavailable',
      message: `Server returned HTTP ${response.status} with invalid JSON.`,
    };
  }
  if (!isObject(data)) {
    return { kind: 'unavailable', message: `Server returned HTTP ${response.status}.` };
  }
  if (data.ok === true) {
    if (!isObject(data.statuses)) {
      return { kind: 'unavailable', message: 'Server response was malformed.' };
    }
    const statuses: Record<string, PrStatus> = {};
    for (const pr of prs) {
      const raw = data.statuses[pr.key];
      if (raw === undefined) continue;
      const status = parsePrStatus(raw);
      if (status) statuses[pr.key] = status;
    }
    return { kind: 'ok', statuses };
  }

  if (
    response.status === 401 ||
    response.status === 403 ||
    data.reason === 'unauthorized'
  ) {
    return {
      kind: 'unavailable',
      message: `Server rejected auth token (HTTP ${response.status}).`,
    };
  }
  const message =
    typeof data.message === 'string' && data.message
      ? data.message
      : typeof data.reason === 'string' && data.reason
        ? data.reason
        : `Server returned HTTP ${response.status}.`;
  return { kind: 'unavailable', message };
}
