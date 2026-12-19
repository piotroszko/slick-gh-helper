import type { SlackMessage } from '$slick';
import {
  DEFAULT_HOSTS,
  findPrUrlMatches,
  parsePrUrl,
  prLinkLabel,
  type PrRef,
  type PrStatus,
} from './pr.ts';

type Statuses = Readonly<Record<string, PrStatus>>;

const MRKDWN_TEXT_KEYS: Record<string, true> = { text: true, pretext: true, value: true };
const LITERAL_TYPES: Record<string, true> = { text: true, plain_text: true };
const TARGET_KEYS: Record<string, true> = {
  url: true,
  href: true,
  title_link: true,
  image_url: true,
  thumb_url: true,
};

function statusForUrl(
  url: string,
  statuses: Statuses,
  hosts: readonly string[],
): { ref: PrRef; status: PrStatus } | null {
  const ref = parsePrUrl(url, hosts);
  if (!ref) return null;
  const status = statuses[ref.key];
  return status ? { ref, status } : null;
}

function replaceMrkdwnSegment(
  segment: string,
  statuses: Statuses,
  hosts: readonly string[],
): string {
  const matches = findPrUrlMatches(segment, hosts);
  if (!matches.length) return segment;
  let out = '';
  let last = 0;
  for (const match of matches) {
    const status = statuses[match.ref.key];
    if (!status) continue;
    out += segment.slice(last, match.start);
    out += `<${match.text}|${prLinkLabel(match.ref, status)}>`;
    last = match.end;
  }
  if (last === 0) return segment;
  return out + segment.slice(last);
}

function replaceMrkdwnToken(
  token: string,
  statuses: Statuses,
  hosts: readonly string[],
): string {
  const inner = token.slice(1, -1);
  const bar = inner.indexOf('|');
  const target = bar === -1 ? inner : inner.slice(0, bar);
  const entry = statusForUrl(target, statuses, hosts);
  if (!entry) return token;
  return `<${target}|${prLinkLabel(entry.ref, entry.status)}>`;
}

export function replaceMrkdwnLinks(
  text: string,
  statuses: Statuses,
  hosts: readonly string[] = DEFAULT_HOSTS,
): string {
  let out = '';
  let last = 0;
  const tokenRe = /<[^<>\n]*>/g;
  let match: RegExpExecArray | null;
  while ((match = tokenRe.exec(text))) {
    const index = match.index;
    out += replaceMrkdwnSegment(text.slice(last, index), statuses, hosts);
    out += replaceMrkdwnToken(match[0], statuses, hosts);
    last = index + match[0].length;
  }
  out += replaceMrkdwnSegment(text.slice(last), statuses, hosts);
  return out;
}

function replaceValue(
  value: unknown,
  statuses: Statuses,
  hosts: readonly string[],
): unknown {
  if (Array.isArray(value)) return replaceArray(value, statuses, hosts);
  if (typeof value !== 'object' || value === null) return value;
  const object = value as Record<string, unknown>;

  if (object.type === 'link' && typeof object.url === 'string') {
    const entry = statusForUrl(object.url, statuses, hosts);
    if (!entry) return value;
    const label = prLinkLabel(entry.ref, entry.status);
    if (object.text === label) return value;
    return { ...object, text: label };
  }
  if (typeof object.type === 'string' && LITERAL_TYPES[object.type] === true) return value;
  if (object.type === 'mrkdwn' && typeof object.text === 'string') {
    const text = replaceMrkdwnLinks(object.text, statuses, hosts);
    if (text === object.text) return value;
    return { ...object, text };
  }

  let next: Record<string, unknown> | null = null;
  if (typeof object.title_link === 'string' && typeof object.title === 'string') {
    const entry = statusForUrl(object.title_link, statuses, hosts);
    if (entry) {
      const label = prLinkLabel(entry.ref, entry.status);
      if (object.title !== label) next = { ...object, title: label };
    }
  }

  for (const [key, item] of Object.entries(object)) {
    if (TARGET_KEYS[key] === true) continue;
    if (typeof item === 'string') {
      if (MRKDWN_TEXT_KEYS[key] !== true) continue;
      const out = replaceMrkdwnLinks(item, statuses, hosts);
      if (out !== item) {
        next ??= { ...object };
        next[key] = out;
      }
      continue;
    }
    const out = replaceValue(item, statuses, hosts);
    if (out !== item) {
      next ??= { ...object };
      next[key] = out;
    }
  }
  return next ?? value;
}

function replaceArray(items: unknown[], statuses: Statuses, hosts: readonly string[]): unknown {
  let changed = false;
  const out: unknown[] = [];
  for (const item of items) {
    if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
      const element = item as Record<string, unknown>;
      if (element.type === 'text' && typeof element.text === 'string') {
        const matches = findPrUrlMatches(element.text, hosts).filter(
          (match) => statuses[match.ref.key] !== undefined,
        );
        if (matches.length) {
          changed = true;
          let last = 0;
          for (const match of matches) {
            if (match.start > last) {
              out.push({ ...element, text: element.text.slice(last, match.start) });
            }
            const status = statuses[match.ref.key]!;
            out.push({
              type: 'link',
              url: match.text,
              text: prLinkLabel(match.ref, status),
            });
            last = match.end;
          }
          if (last < element.text.length) {
            out.push({ ...element, text: element.text.slice(last) });
          }
          continue;
        }
      }
    }
    const next = replaceValue(item, statuses, hosts);
    if (next !== item) changed = true;
    out.push(next);
  }
  return changed ? out : items;
}

export function replaceMessageLinks<T extends SlackMessage>(
  message: T,
  statuses: Statuses,
  hosts: readonly string[] = DEFAULT_HOSTS,
): T {
  const fields: Record<string, unknown> = {};
  for (const field of ['text', 'pretext'] as const) {
    const value = message[field];
    if (typeof value !== 'string') continue;
    const out = replaceMrkdwnLinks(value, statuses, hosts);
    if (out !== value) fields[field] = out;
  }
  for (const field of [
    'blocks',
    'blocksProcessed',
    'attachments',
    'extracts',
    'blocks_extracts',
    'blocks_extracts_typed',
  ] as const) {
    if (!(field in message)) continue;
    const value = message[field];
    const out = replaceValue(value, statuses, hosts);
    if (out !== value) fields[field] = out;
  }
  if (Object.keys(fields).length === 0) return message;
  return { ...message, ...fields };
}
