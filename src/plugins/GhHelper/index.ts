import { SlickPlugin, type SlickFetch, type SlackMessage } from '$slick';
import {
  badgeClass,
  badgeContent,
  parseBadgeDesign,
  type BadgeDesign,
} from './badges.ts';
import { lookupPr } from './bridge.ts';
import { authMode, fetchPrStatus, type FetchPrResult } from './github.ts';
import { ServerWebSocketClient } from './server.ts';
import * as meta from './meta.ts';
import {
  DEFAULT_HOSTS,
  collectPrRefs,
  parseBranchThresholds,
  parseHosts,
  parsePrUrl,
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
type RichTextSlugProps = {
  label?: unknown;
  url?: string;
  children?: unknown;
  [key: string]: unknown;
};

type RepoAccess = { account: string | null; checkedAt: number };

const SKIP_TTL_MS = 10 * 60 * 1000;
const BRIDGE_STATUS_TTL_MS = 2 * 60 * 1000;
const SERVER_REFRESH_MS = 20 * 1000;
const HIGH_APPROVAL_REFRESH_MS = 30 * 60 * 1000;
const MERGED_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MESSAGE_HISTORY_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
const STATUS_CACHE_MAX_ENTRIES = 1000;
const PREVIEW_PR: PrRef = {
  url: 'https://github.com/acme/app/pull/12',
  host: 'github.com',
  owner: 'acme',
  repo: 'app',
  number: 12,
  key: 'preview',
  repoKey: 'github.com/acme/app',
};
const PREVIEW_STATUSES: readonly { label: string; status: PrStatus }[] = [
  {
    label: '0 approvals',
    status: { state: 'open', merged: false, approvals: 0, branch: 'main', sourceBranch: 'feature/checkout' },
  },
  {
    label: 'Ready',
    status: { state: 'open', merged: false, approvals: 2, branch: 'main', sourceBranch: 'development' },
  },
  {
    label: 'Merged',
    status: { state: 'merged', merged: true, approvals: 2, branch: 'main', sourceBranch: 'staging' },
  },
];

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
  flex-direction: var(--slick-gh-flex-direction, row);
  align-items: var(--slick-gh-align, center);
  gap: var(--slick-gh-gap, 4px);
  padding: var(--slick-gh-padding, 1px 8px 1px 6px);
  border: var(--slick-gh-border-width, 1px) solid var(--slick-gh-border, rgba(128, 128, 128, 0.45));
  border-radius: var(--slick-gh-radius, 999px);
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14));
  color: var(--slick-gh-color, inherit);
  font-family: var(--slick-gh-font-family, inherit);
  font-size: var(--slick-gh-font-size, 0.85em);
  font-weight: var(--slick-gh-font-weight, 600);
  line-height: var(--slick-gh-line-height, 1.45);
  text-decoration: none;
  vertical-align: middle;
  box-shadow: var(--slick-gh-shadow, 0 1px 0 rgba(0, 0, 0, 0.12));
  opacity: var(--slick-gh-opacity, 0.9);
  overflow: var(--slick-gh-overflow, visible);
  white-space: var(--slick-gh-white-space, nowrap);
}
.slick-gh-helper-badge:hover,
.slick-gh-helper-link-badge:hover {
  opacity: 1;
  text-decoration: none;
}
.slick-gh-helper-badge::before,
.slick-gh-helper-link-badge::before {
  content: '';
  flex: none;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--slick-gh-accent, #9aa4b2);
  box-shadow: 0 0 5px var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-badge-content {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  line-height: 1.15;
}
.slick-gh-helper-badge-label {
  line-height: inherit;
}
.slick-gh-helper-badge-repo {
  font-weight: 800;
}
.slick-gh-helper-badge-branches {
  margin-top: 1px;
  font-size: 0.78em;
  font-weight: 500;
  line-height: 1.1;
  white-space: nowrap;
}
.slick-gh-helper-badge-branch,
.slick-gh-helper-badge-branch-arrow {
  opacity: 0.78;
}
.slick-gh-helper-badge-branch--blue {
  color: #3b82f6;
  color: color-mix(in srgb, #3b82f6 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--yellow {
  color: #b8860b;
  color: color-mix(in srgb, #eab308 40%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--orange {
  color: #d97706;
  color: color-mix(in srgb, #f97316 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge-branch--red {
  color: #dc2626;
  color: color-mix(in srgb, #ef4444 68%, currentColor);
  opacity: 1;
}
.slick-gh-helper-badge:has(.slick-gh-helper-badge-content),
.slick-gh-helper-link-badge:has(.slick-gh-helper-badge-content) {
  padding: 2px 9px 2px 7px !important;
}
.slick-gh-helper-badge--zero,
.slick-gh-helper-link-badge--zero {
  --slick-gh-border: rgba(128, 128, 128, 0.42);
  --slick-gh-bg: rgba(128, 128, 128, 0.14);
  --slick-gh-opacity: 0.7;
  --slick-gh-accent: color-mix(in srgb, #9aa4b2 82%, currentColor);
}
.slick-gh-helper-badge--green,
.slick-gh-helper-link-badge--green {
  --slick-gh-accent: color-mix(in srgb, #34d058 80%, currentColor);
  --slick-gh-border: color-mix(in srgb, var(--slick-gh-accent) 68%, transparent);
  --slick-gh-bg: color-mix(in srgb, var(--slick-gh-accent) 24%, transparent);
}
.slick-gh-helper-badge--merged,
.slick-gh-helper-link-badge--merged {
  --slick-gh-accent: color-mix(in srgb, #b06cf7 80%, currentColor);
  --slick-gh-border: color-mix(in srgb, var(--slick-gh-accent) 68%, transparent);
  --slick-gh-bg: color-mix(in srgb, var(--slick-gh-accent) 24%, transparent);
}
.slick-gh-helper-link-badge {
  display: inline-flex !important;
  flex-direction: var(--slick-gh-flex-direction, row) !important;
  align-items: var(--slick-gh-align, center) !important;
  gap: var(--slick-gh-gap, 4px) !important;
  margin: 2px 2px !important;
  padding: var(--slick-gh-padding, 1px 8px 1px 6px) !important;
  border: var(--slick-gh-border-width, 1px) solid var(--slick-gh-border, rgba(128, 128, 128, 0.45)) !important;
  border-radius: var(--slick-gh-radius, 999px) !important;
  background: var(--slick-gh-bg, rgba(128, 128, 128, 0.14)) !important;
  color: var(--slick-gh-color, inherit) !important;
  font-family: var(--slick-gh-font-family, inherit) !important;
  font-size: var(--slick-gh-font-size, 0.85em) !important;
  font-weight: var(--slick-gh-font-weight, 600) !important;
  line-height: var(--slick-gh-line-height, 1.45) !important;
  text-decoration: none !important;
  vertical-align: middle;
  box-shadow: var(--slick-gh-shadow, 0 1px 0 rgba(0, 0, 0, 0.12)) !important;
  opacity: var(--slick-gh-opacity, 0.9) !important;
  overflow: var(--slick-gh-overflow, visible) !important;
  white-space: var(--slick-gh-white-space, nowrap);
}
.slick-gh-helper-link-badge > svg,
.slick-gh-helper-link-badge > img {
  display: none !important;
}
.slick-gh-helper-link-badge::after {
  content: none !important;
  display: none !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge),
.p-rich_text_slug:has(.slick-gh-helper-link-badge):hover {
  background: transparent !important;
  color: inherit !important;
  padding: 0 !important;
  border-radius: 0 !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) svg,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) img,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__avatar,
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__avatar-container {
  display: none !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .c-base_entity__text-contents {
  display: inline !important;
  width: auto !important;
}
.p-rich_text_slug:has(.slick-gh-helper-link-badge) .p-rich_text_slug__tab_label {
  max-width: none !important;
  overflow: visible !important;
}

/* New badge designs */
.slick-gh-helper-badge[class*="--design-"]::before,
.slick-gh-helper-link-badge[class*="--design-"]::before {
  display: none;
  content: none;
}
.slick-gh-helper-badge[class*="--design-"],
.slick-gh-helper-link-badge[class*="--design-"] {
  --slick-gh-opacity: 1;
}

/* 01 — Approval Meter Pill */
.slick-gh-helper-design-meter {
  --slick-gh-padding: 4px 11px 4px 9px;
  --slick-gh-gap: 7px;
  --slick-gh-radius: 12px;
  --slick-gh-font-weight: 500;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.06);
}
.slick-gh-helper-meter-glyph {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  font-size: 10px;
  font-weight: 700;
  line-height: 1;
  opacity: 0.7;
}
.slick-gh-helper-design-meter[class*="--zero"] .slick-gh-helper-meter-glyph {
  border-style: dashed;
  opacity: 0.8;
}
.slick-gh-helper-design-meter[class*="--green"] .slick-gh-helper-meter-glyph,
.slick-gh-helper-design-meter[class*="--merged"] .slick-gh-helper-meter-glyph {
  border-color: var(--slick-gh-accent);
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-meter-content {
  display: inline-flex;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 1px;
  line-height: 1.2;
}
.slick-gh-helper-meter-top {
  display: inline-flex;
  align-items: center;
  gap: 7px;
}
.slick-gh-helper-meter-status {
  color: inherit;
  font-weight: 450;
  opacity: 0.85;
}
.slick-gh-helper-meter {
  display: inline-flex;
  gap: 2px;
  margin-left: 2px;
}
.slick-gh-helper-meter i {
  display: block;
  width: 8px;
  height: 4px;
  border-radius: 1px;
  background: color-mix(in srgb, currentColor 40%, transparent);
}
.slick-gh-helper-meter i.on {
  background: var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-design-meter:not([class*="--green"]):not([class*="--merged"]) .slick-gh-helper-meter i.on {
  background: #f59e0b;
}
.slick-gh-helper-design-meter[class*="--merged"] .slick-gh-helper-meter-status {
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-meter .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 450;
  line-height: 1.25;
  letter-spacing: 0.01em;
}

/* 02 — Monospace Ledger Chip */
.slick-gh-helper-design-ledger {
  --slick-gh-padding: 0;
  --slick-gh-gap: 0;
  --slick-gh-radius: 5px;
  --slick-gh-font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
  --slick-gh-font-size: 12.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.15;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
  --slick-gh-overflow: hidden;
  --slick-gh-bg: rgba(128, 128, 128, 0.1);
  --slick-gh-border: rgba(128, 128, 128, 0.35);
}
.slick-gh-helper-ledger-state {
  display: inline-flex;
  align-items: center;
  padding: 5px 7px;
  background: rgba(128, 128, 128, 0.16);
  color: inherit;
  font-size: 10.5px;
  font-weight: 700;
  letter-spacing: 0.07em;
  opacity: 0.8;
}
.slick-gh-helper-design-ledger[class*="--green"] .slick-gh-helper-ledger-state,
.slick-gh-helper-design-ledger[class*="--merged"] .slick-gh-helper-ledger-state {
  background: color-mix(in srgb, var(--slick-gh-accent) 17%, transparent);
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-ledger .slick-gh-helper-badge-repo,
.slick-gh-helper-design-ledger .slick-gh-helper-ledger-num,
.slick-gh-helper-design-ledger .slick-gh-helper-ledger-count {
  font-weight: 650;
}
.slick-gh-helper-ledger-detail {
  display: inline-flex;
  flex-direction: column;
  justify-content: center;
  gap: 2px;
  padding: 5px 8px;
}
.slick-gh-helper-ledger-primary {
  display: inline-flex;
  align-items: baseline;
  gap: 5px;
}
.slick-gh-helper-ledger-num,
.slick-gh-helper-ledger-count {
  color: inherit;
  opacity: 0.66;
}
.slick-gh-helper-design-ledger[class*="--green"] .slick-gh-helper-ledger-count,
.slick-gh-helper-design-ledger[class*="--merged"] .slick-gh-helper-ledger-count {
  color: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-design-ledger .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.15;
  letter-spacing: 0;
}

/* 03 — Mini PR Card */
.slick-gh-helper-design-card {
  --slick-gh-flex-direction: column;
  --slick-gh-align: stretch;
  --slick-gh-gap: 5px;
  --slick-gh-padding: 7px 10px 7px 12px;
  --slick-gh-radius: 8px;
  --slick-gh-font-size: 13.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.2;
  --slick-gh-bg: color-mix(in srgb, currentColor 4%, transparent);
  --slick-gh-shadow: 0 1px 2px rgba(0, 0, 0, 0.05);
  min-width: 190px;
}
.slick-gh-helper-badge--design-card {
  border-left: 3px solid var(--slick-gh-accent, #9aa4b2);
}
.slick-gh-helper-link-badge--design-card {
  border-left: 3px solid var(--slick-gh-accent, #9aa4b2) !important;
}
.slick-gh-helper-design-card {
  box-sizing: border-box;
}
.slick-gh-helper-link-badge--design-card {
  margin: 3px 2px !important;
}
.slick-gh-helper-design-card .slick-gh-helper-badge-repo {
  font-weight: 750;
}
.slick-gh-helper-card-head {
  display: flex;
  align-items: center;
  gap: 6px;
}
.slick-gh-helper-card-dot {
  flex: none;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.5;
}
.slick-gh-helper-design-card[class*="--green"] .slick-gh-helper-card-dot,
.slick-gh-helper-design-card[class*="--merged"] .slick-gh-helper-card-dot {
  background: var(--slick-gh-accent);
  opacity: 1;
}
.slick-gh-helper-card-num {
  color: inherit;
  font-size: 12px;
  font-weight: 500;
  opacity: 0.62;
}
.slick-gh-helper-card-verdict {
  margin-left: auto;
  padding: 2px 5px;
  border-radius: 4px;
  color: #c2410c;
  color: color-mix(in srgb, #f97316 72%, currentColor);
  background: color-mix(in srgb, #f97316 14%, transparent);
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.slick-gh-helper-design-card[class*="--green"] .slick-gh-helper-card-verdict,
.slick-gh-helper-design-card[class*="--merged"] .slick-gh-helper-card-verdict {
  color: var(--slick-gh-accent);
  background: color-mix(in srgb, var(--slick-gh-accent) 15%, transparent);
}
.slick-gh-helper-card-meta {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
}
.slick-gh-helper-card-pips {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: 3px;
}
.slick-gh-helper-card-pip {
  display: inline-flex;
  flex: none;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border: 1.5px solid currentColor;
  border-radius: 50%;
  color: transparent;
  font-size: 8px;
  font-weight: 700;
  opacity: 0.35;
}
.slick-gh-helper-card-pip--on {
  border-color: color-mix(in srgb, var(--slick-gh-accent, #9aa4b2) 72%, #111827);
  background: color-mix(in srgb, var(--slick-gh-accent, #9aa4b2) 72%, #111827);
  color: #fff;
  opacity: 1;
}
.slick-gh-helper-card-count {
  color: inherit;
  font-size: 11px;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  opacity: 0.65;
}
.slick-gh-helper-card-divider {
  color: inherit;
  font-size: 10px;
  opacity: 0.4;
}
.slick-gh-helper-card-branch {
  flex: none;
  padding: 2px 6px;
  border-radius: 4px;
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: inherit;
  font-size: 10.5px;
  font-weight: 600;
  white-space: nowrap;
}
.slick-gh-helper-card-branch--blue {
  color: #2563eb;
  color: color-mix(in srgb, #3b82f6 68%, currentColor);
  background: color-mix(in srgb, #3b82f6 15%, transparent);
}
.slick-gh-helper-card-branch--yellow {
  color: #b8860b;
  color: color-mix(in srgb, #eab308 40%, currentColor);
  background: color-mix(in srgb, #eab308 14%, transparent);
}
.slick-gh-helper-card-branch--orange {
  color: #d97706;
  color: color-mix(in srgb, #f97316 68%, currentColor);
  background: color-mix(in srgb, #f97316 15%, transparent);
}
.slick-gh-helper-card-branch--red {
  color: #dc2626;
  color: color-mix(in srgb, #ef4444 68%, currentColor);
  background: color-mix(in srgb, #ef4444 14%, transparent);
}

/* 04 — Split Status Tag */
.slick-gh-helper-design-split {
  --slick-gh-padding: 0;
  --slick-gh-gap: 0;
  --slick-gh-radius: 7px;
  --slick-gh-font-size: 13.5px;
  --slick-gh-font-weight: 500;
  --slick-gh-line-height: 1.1;
  --slick-gh-align: stretch;
  --slick-gh-overflow: hidden;
  --slick-gh-shadow: 0 1px 0 rgba(0, 0, 0, 0.08);
  --slick-gh-bg: transparent;
}
.slick-gh-helper-design-split .slick-gh-helper-badge-repo {
  font-size: 13.5px;
  font-weight: 700;
}
.slick-gh-helper-split-state {
  display: inline-flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 2px;
  min-width: 58px;
  padding: 6px 10px;
  background: rgba(128, 128, 128, 0.14);
  color: inherit;
}
.slick-gh-helper-design-split .slick-gh-helper-split-word {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.07em;
  text-transform: uppercase;
}
.slick-gh-helper-design-split .slick-gh-helper-split-count {
  font-size: 11.5px;
  font-weight: 650;
  font-variant-numeric: tabular-nums;
  opacity: 0.95;
}
.slick-gh-helper-design-split[class*="--zero"] .slick-gh-helper-split-state {
  background: #5c626b;
  color: #fff;
}
.slick-gh-helper-design-split[class*="--green"] .slick-gh-helper-split-state {
  background: #1f7a4d;
  color: #fff;
}
.slick-gh-helper-design-split[class*="--merged"] .slick-gh-helper-split-state {
  background: #7c3aed;
  color: #fff;
  gap: 0;
}
.slick-gh-helper-design-split[class*="--merged"] .slick-gh-helper-split-count {
  display: none;
}
.slick-gh-helper-split-body {
  display: inline-flex;
  flex-direction: column;
  justify-content: center;
  gap: 1px;
  padding: 5px 9px;
}
.slick-gh-helper-design-split .slick-gh-helper-badge-branches {
  font-size: 11px;
  font-weight: 500;
  line-height: 1.1;
}
.slick-gh-helper-customize {
  display: flex;
  flex-direction: column;
  gap: 14px;
  padding: 14px 16px;
  color: inherit;
  font-size: 13px;
  line-height: 1.4;
}
.slick-gh-helper-customize-head {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}
.slick-gh-helper-customize-label {
  flex: none;
  font-weight: 600;
}
.slick-gh-helper-customize-select {
  flex: 1 1 240px;
  min-width: 180px;
  max-width: 100%;
  padding: 6px 8px;
  border: 1px solid color-mix(in srgb, currentColor 35%, transparent);
  border-radius: 8px;
  background: color-mix(in srgb, currentColor 8%, transparent);
  color: inherit;
  font: inherit;
}
.slick-gh-helper-customize-select option {
  background: Canvas;
  color: CanvasText;
}
.slick-gh-helper-customize-hint {
  margin: 0;
  font-size: 12px;
  opacity: 0.7;
}
.slick-gh-helper-customize-preview {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px 14px;
  border: 1px solid rgba(128, 128, 128, 0.25);
  border-radius: 10px;
  background: rgba(128, 128, 128, 0.06);
}
.slick-gh-helper-customize-preview-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  opacity: 0.65;
}
.slick-gh-helper-customize-row {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  min-height: 28px;
}
.slick-gh-helper-customize-caption {
  flex: 0 0 106px;
  font-size: 12px;
  opacity: 0.75;
}
.slick-gh-helper-customize-row .slick-gh-helper-badge {
  cursor: default;
}
`;


class LookupCancelled extends Error {}

function readRepoAccess(value: unknown): RepoAccess | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.account !== null && typeof record.account !== 'string') return null;
  if (typeof record.checkedAt !== 'number' || !Number.isFinite(record.checkedAt)) return null;
  return { account: record.account, checkedAt: record.checkedAt };
}

function parseStoredStatus(value: unknown): PrStatus | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const status = value as Record<string, unknown>;
  if (
    (status.state !== 'open' && status.state !== 'closed' && status.state !== 'merged') ||
    typeof status.merged !== 'boolean' ||
    typeof status.approvals !== 'number' ||
    !Number.isFinite(status.approvals) ||
    (status.branch !== undefined && typeof status.branch !== 'string') ||
    (status.sourceBranch !== undefined && typeof status.sourceBranch !== 'string')
  ) {
    return null;
  }
  return value as PrStatus;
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
  private showBranches = false;
  private badgeDesign: BadgeDesign = 'classic';
  private settingsPanelCleanup: (() => void) | null = null;
  private readonly pending = new Set<string>();
  private serverClient: ServerWebSocketClient | null = null;
  private nextServerWatchId = 1;
  private readonly lastCheckedAt = new Map<string, number>();
  private readonly statusMemory = new Map<string, { value: PrStatus | null; expires: number }>();
  private readonly statuses = new this.api.Store<Record<string, PrStatus>>({});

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
      if (this.config.mode === 'server' && !cachedOnly) {
        const client = this.ensureServerClient();
        return client.watch(String(this.nextServerWatchId++), prs);
      }
      for (const pr of prs) void this.lookup(pr, false, cachedOnly);
      if (cachedOnly) return;
      const timer = setInterval(() => {
        for (const pr of prs) void this.lookup(pr, true);
      }, this.refreshIntervalMs());
      return () => clearInterval(timer);
    }, [key, cachedOnly]);
  }

  private readonly BadgeDesignCustomize = (props: {
    initialDesign: BadgeDesign;
    thresholds: ReadonlyMap<string, number>;
    options: readonly { value: string; label: string }[];
    onSelect: (design: BadgeDesign) => void;
  }) => {
    const [design, setDesign] = React.useState<BadgeDesign>(props.initialDesign);
    const selectId = 'slick-gh-helper-design-select';
    return React.createElement(
      'div',
      { className: 'slick-gh-helper-customize' },
      React.createElement(
        'div',
        { className: 'slick-gh-helper-customize-head' },
        React.createElement(
          'label',
          { className: 'slick-gh-helper-customize-label', htmlFor: selectId },
          'Badge design',
        ),
        React.createElement(
          'select',
          {
            id: selectId,
            className: 'slick-gh-helper-customize-select',
            value: design,
            onChange: (event: { target: { value: string } }) => {
              const next = parseBadgeDesign(event.target.value);
              setDesign(next);
              props.onSelect(next);
            },
          },
          props.options.map((option) =>
            React.createElement('option', { key: option.value, value: option.value }, option.label),
          ),
        ),
      ),
      React.createElement(
        'p',
        { className: 'slick-gh-helper-customize-hint' },
        'The preview updates immediately. The Badge design setting above is updated too and the plugin restarts to apply it.',
      ),
      React.createElement(
        'div',
        { className: 'slick-gh-helper-customize-preview' },
        React.createElement(
          'span',
          { className: 'slick-gh-helper-customize-preview-title' },
          'Preview · badge below message',
        ),
        PREVIEW_STATUSES.map(({ label, status }) =>
          React.createElement(
            'div',
            { key: label, className: 'slick-gh-helper-customize-row' },
            React.createElement('span', { className: 'slick-gh-helper-customize-caption' }, label),
            React.createElement(
              'span',
              {
                className: badgeClass('slick-gh-helper-badge', status, props.thresholds, design),
                'aria-hidden': 'true',
              },
              badgeContent(PREVIEW_PR, status, {
                design,
                showBranches: true,
                thresholds: props.thresholds,
              }),
            ),
          ),
        ),
      ),
    );
  };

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
            className: badgeClass(
              'slick-gh-helper-badge',
              status,
              this.branchThresholds,
              this.badgeDesign,
            ),
            href: pr.url,
            target: '_blank',
            rel: 'noopener noreferrer',
            title: `${pr.repo} — ${status.state}, ${status.approvals} approval${status.approvals === 1 ? '' : 's'}`,
          },
          badgeContent(pr, status, {
            design: this.badgeDesign,
            showBranches: this.showBranches,
            thresholds: this.branchThresholds,
          }),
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
      className: badgeClass(
        'slick-gh-helper-link-badge',
        status,
        this.branchThresholds,
        this.badgeDesign,
      ),
      children: badgeContent(props.pr, status, {
        design: this.badgeDesign,
        showBranches: this.showBranches,
        thresholds: this.branchThresholds,
      }),
      title: `${props.pr.repo} — ${status.state}, ${status.approvals} approval${status.approvals === 1 ? '' : 's'}`,
    });
  };

  private readonly PrSlug = (props: {
    Original: (slugProps: RichTextSlugProps) => unknown;
    slugProps: RichTextSlugProps;
    pr: PrRef;
  }) => {
    const statuses = this.statuses.use();
    if (!statuses[props.pr.key] || props.slugProps.label === undefined) {
      return React.createElement(props.Original, props.slugProps);
    }
    return props.slugProps.label;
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
    this.showBranches = this.config.showBranches === true;
    this.badgeDesign = parseBadgeDesign(this.config.badgeDesign);
    this.api.setStyle(STYLE, 'badges');
    this.settingsPanelCleanup?.();
    this.settingsPanelCleanup = this.api.settings.panel(() =>
      React.createElement(this.BadgeDesignCustomize, {
        initialDesign: this.badgeDesign,
        thresholds: this.branchThresholds,
        options: meta.settings.badgeDesign.options,
        onSelect: (design: BadgeDesign) => {
          this.badgeDesign = design;
          void this.api.settings.set('badgeDesign', design).then(
            (saved) => {
              if (!saved) this.log('Could not save badge design');
            },
            (error) => this.log('Could not save badge design', error),
          );
        },
      }),
    );
    this.patchRows('MessageText');
    this.patchRows('Blocks');
    if (this.config.displayMode === 'replaceLink') {
      this.patchLinkRenderer('DraggableMrkdwnLink');
      this.patchSlugRenderer('RichTextSlug');
    }
  }

  stop() {
    this.settingsPanelCleanup?.();
    this.settingsPanelCleanup = null;
    this.pending.clear();
    this.serverClient?.stop();
    this.serverClient = null;
    this.lastCheckedAt.clear();
    this.statusMemory.clear();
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

  private patchSlugRenderer(name: 'RichTextSlug') {
    this.api.patchComponent<RichTextSlugProps>(name, (Original) => (props) => {
      const rawUrl =
        typeof props.url === 'string'
          ? props.url
          : typeof props.href === 'string'
            ? props.href
            : '';
      const pr = rawUrl ? parsePrUrl(rawUrl, this.hosts) : null;
      if (!pr) return React.createElement(Original, props);
      return React.createElement(this.PrSlug, {
        Original,
        slugProps: props,
        pr,
      });
    });
  }

  private backendKey(): string {
    if (this.config.mode === 'server') return 'server';
    return this.config.mode === 'bridge' ? 'bridge' : `api:${authMode(this.config.token)}`;
  }

  private refreshIntervalMs(): number {
    if (this.config.mode === 'server') return SERVER_REFRESH_MS;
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

  private rememberStatusCache(
    cacheKey: string,
    entry: { value: PrStatus | null; expires: number },
  ) {
    this.statusMemory.delete(cacheKey);
    this.statusMemory.set(cacheKey, entry);
    for (const oldest of this.statusMemory.keys()) {
      if (this.statusMemory.size <= STATUS_CACHE_MAX_ENTRIES) break;
      this.statusMemory.delete(oldest);
    }
  }

  private async readStatusCache(cacheKey: string): Promise<PrStatus | null | undefined> {
    const now = Date.now();
    const memory = this.statusMemory.get(cacheKey);
    if (memory) {
      if (memory.expires > now) return memory.value;
      this.statusMemory.delete(cacheKey);
    }
    const stored = await this.api.storage.get<unknown>(`cache:pr-status:${cacheKey}`, null);
    if (!this.api.isActive()) return undefined;
    if (typeof stored !== 'object' || stored === null || Array.isArray(stored)) return undefined;
    const entry = stored as Record<string, unknown>;
    if (typeof entry.expires !== 'number' || entry.expires <= Date.now()) return undefined;
    if (entry.value === null) {
      this.rememberStatusCache(cacheKey, { value: null, expires: entry.expires });
      return null;
    }
    const status = parseStoredStatus(entry.value);
    if (!status) return undefined;
    this.rememberStatusCache(cacheKey, { value: status, expires: entry.expires });
    return status;
  }

  private async writeStatusCache(cacheKey: string, status: PrStatus | null) {
    const entry = { value: status, expires: Date.now() + this.statusTtlMs(status) };
    this.rememberStatusCache(cacheKey, entry);
    try {
      await this.api.storage.set(`cache:pr-status:${cacheKey}`, entry);
    } catch (error) {
      this.log(
        `Failed to persist PR status cache for ${cacheKey}:`,
        error instanceof Error ? error.message : error,
      );
    }
  }

  private async refreshStatus(pr: PrRef, cacheKey: string): Promise<PrStatus | null> {
    const status = await this.fetchStatus(pr);
    this.lastCheckedAt.set(cacheKey, Date.now());
    await this.writeStatusCache(cacheKey, status);
    return status;
  }

  private applyFetchedStatus(prKey: string, status: PrStatus | null, forceRecheck: boolean) {
    if (!this.api.isActive()) return;
    if (status) {
      this.statuses.update((state) => {
        const existing = state[prKey];
        if (
          existing &&
          existing.state === status.state &&
          existing.merged === status.merged &&
          existing.approvals === status.approvals &&
          existing.branch === status.branch &&
          existing.sourceBranch === status.sourceBranch
        ) {
          return state;
        }
        return { ...state, [prKey]: status };
      });
    } else if (forceRecheck) {
      this.statuses.update((state) => {
        if (!(prKey in state)) return state;
        const next = { ...state };
        delete next[prKey];
        return next;
      });
    }
  }

  private ensureServerClient(): ServerWebSocketClient {
    if (this.serverClient) return this.serverClient;
    this.serverClient = new ServerWebSocketClient(
      String(this.config.serverUrl ?? ''),
      String(this.config.serverToken ?? ''),
      (statuses) => {
        if (!this.api.isActive()) return;
        for (const [prKey, status] of Object.entries(statuses)) {
          this.applyFetchedStatus(prKey, status, false);
          void this.writeStatusCache(`${prKey}|server`, status);
        }
      },
      (message, detail) => this.log(message, detail),
    );
    return this.serverClient;
  }

  private async lookup(pr: PrRef, forceRecheck = false, cachedOnly = false) {
    if (!this.api.isActive()) return;
    const current = this.statuses.get()[pr.key];
    if (forceRecheck ? !current || current.merged : current) return;
    const cacheKey = `${pr.key}|${this.backendKey()}`;

    if (cachedOnly) {
      const cached = await this.readStatusCache(cacheKey);
      if (!this.api.isActive() || !cached) return;
      if (this.statuses.get()[pr.key]) return;
      this.statuses.update((state) => ({ ...state, [pr.key]: cached }));
      return;
    }

    if (this.pending.has(pr.key)) return;
    this.pending.add(pr.key);
    try {
      if (!forceRecheck) {
        const cached = await this.readStatusCache(cacheKey);
        if (!this.api.isActive()) return;
        if (cached !== undefined) {
          const needsBranchRefresh =
            this.showBranches && cached !== null && !cached.sourceBranch;
          if (!needsBranchRefresh) {
            if (cached) this.applyFetchedStatus(pr.key, cached, false);
            return;
          }
        }
        const status = await this.refreshStatus(pr, cacheKey);
        this.applyFetchedStatus(pr.key, status, false);
        return;
      }

      if (current.approvals >= 2) {
        const checkedAt = this.lastCheckedAt.get(cacheKey);
        const cooldown = Math.max(HIGH_APPROVAL_REFRESH_MS, this.refreshIntervalMs());
        if (checkedAt !== undefined) {
          if (Date.now() - checkedAt < cooldown) return;
        } else {
          const cached = await this.readStatusCache(cacheKey);
          if (!this.api.isActive()) return;
          if (cached !== undefined) return;
        }
      }

      const status = await this.refreshStatus(pr, cacheKey);
      this.applyFetchedStatus(pr.key, status, true);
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
