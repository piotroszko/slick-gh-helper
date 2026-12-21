export const STYLE = `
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
.slick-gh-helper-badge:has(.slick-gh-helper-badge-label),
.slick-gh-helper-link-badge:has(.slick-gh-helper-badge-label) {
  --slick-gh-radius: 5px;
  --slick-gh-padding: 3px 10px 3px 8px;
  padding: var(--slick-gh-padding) !important;
}
.slick-gh-helper-badge:has(.slick-gh-helper-badge-label)::before,
.slick-gh-helper-link-badge:has(.slick-gh-helper-badge-label)::before {
  display: none;
  content: none;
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
`;;
