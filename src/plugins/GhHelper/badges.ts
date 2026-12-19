import { formatPrStatus, requiredApprovals, type PrRef, type PrStatus } from './pr.ts';

export type BadgeDesign =
  | 'classic'
  | 'approvalMeter'
  | 'ledgerChip'
  | 'miniCard'
  | 'splitTag';

export const BADGE_DESIGNS: readonly BadgeDesign[] = [
  'classic',
  'approvalMeter',
  'ledgerChip',
  'miniCard',
  'splitTag',
];

const DESIGN_CLASS: Record<Exclude<BadgeDesign, 'classic'>, string> = {
  approvalMeter: 'meter',
  ledgerChip: 'ledger',
  miniCard: 'card',
  splitTag: 'split',
};

export function parseBadgeDesign(value: unknown): BadgeDesign {
  return typeof value === 'string' && (BADGE_DESIGNS as readonly string[]).includes(value)
    ? (value as BadgeDesign)
    : 'classic';
}

type BadgeBase = 'slick-gh-helper-badge' | 'slick-gh-helper-link-badge';

const BRANCH_COLORS: Readonly<Record<string, string>> = {
  development: 'blue',
  dev: 'blue',
  develop: 'blue',
  qa: 'yellow',
  staging: 'orange',
  prod: 'red',
  production: 'red',
  master: 'red',
  base: 'red',
  main: 'red',
};

function branchColor(branch: string): string | null {
  return BRANCH_COLORS[branch.trim().toLowerCase()] ?? null;
}

function branchClass(branch: string, prefix: string): string {
  const color = branchColor(branch);
  return color ? `${prefix} ${prefix}--${color}` : prefix;
}

function requiredCount(status: PrStatus, thresholds: ReadonlyMap<string, number>): number {
  return Math.max(1, requiredApprovals(status.branch, thresholds));
}

function isReady(status: PrStatus, thresholds: ReadonlyMap<string, number>): boolean {
  return !status.merged && status.approvals >= requiredCount(status, thresholds);
}

export function badgeClass(
  base: BadgeBase,
  status: PrStatus,
  thresholds: ReadonlyMap<string, number>,
  design: BadgeDesign,
): string {
  const modifier = status.merged
    ? '--merged'
    : status.approvals === 0
      ? '--zero'
      : isReady(status, thresholds)
        ? '--green'
        : '';
  const className = modifier ? `${base} ${base}${modifier}` : base;
  if (design === 'classic') return className;
  return `${className} ${base}--design-${DESIGN_CLASS[design]} slick-gh-helper-design-${DESIGN_CLASS[design]}`;
}

function classicBranchText(branch: string, key: string): unknown {
  const color = branchColor(branch);
  return React.createElement(
    'span',
    {
      key,
      className: ['slick-gh-helper-badge-branch', color ? `slick-gh-helper-badge-branch--${color}` : null]
        .filter(Boolean)
        .join(' '),
    },
    branch,
  );
}

function branchText(branch: string, key: string): unknown {
  return React.createElement(
    'span',
    { key, className: branchClass(branch, 'slick-gh-helper-badge-branch') },
    branch,
  );
}

function branchArrow(key: string, arrowClass = 'slick-gh-helper-badge-branch-arrow', label = ' ← '): unknown {
  return React.createElement('span', { key, className: arrowClass }, label);
}

function branchRow(status: PrStatus, key = 'branches'): unknown | null {
  if (!status.branch || !status.sourceBranch) return null;
  return React.createElement(
    'span',
    { key, className: 'slick-gh-helper-badge-branches' },
    branchText(status.branch, 'target'),
    branchArrow('arrow'),
    branchText(status.sourceBranch, 'source'),
  );
}

function cardBranchChip(branch: string, key: string): unknown {
  return React.createElement(
    'span',
    { key, className: branchClass(branch, 'slick-gh-helper-card-branch') },
    branch,
  );
}

function classicContent(pr: PrRef, status: PrStatus, showBranches: boolean): unknown {
  const label = React.createElement(
    'span',
    { className: 'slick-gh-helper-badge-label' },
    React.createElement('span', { className: 'slick-gh-helper-badge-repo' }, pr.repo),
    ` - ${formatPrStatus(status)}`,
  );
  if (!showBranches || !status.branch || !status.sourceBranch) return label;
  return React.createElement(
    'span',
    { className: 'slick-gh-helper-badge-content' },
    label,
    React.createElement(
      'span',
      { className: 'slick-gh-helper-badge-branches' },
      classicBranchText(status.branch, 'target'),
      React.createElement('span', { key: 'arrow', className: 'slick-gh-helper-badge-branch-arrow' }, ' <- '),
      classicBranchText(status.sourceBranch, 'source'),
    ),
  );
}

function meterContent(
  pr: PrRef,
  status: PrStatus,
  showBranches: boolean,
  thresholds: ReadonlyMap<string, number>,
): unknown {
  const ready = isReady(status, thresholds);
  const glyph = status.merged || ready ? '✓' : '○';
  const required = requiredCount(status, thresholds);
  const slots = Math.min(required, 4);
  const filled = Math.min(status.approvals, slots);
  const meter = status.merged
    ? null
    : React.createElement(
        'span',
        { key: 'meter', className: 'slick-gh-helper-meter' },
        Array.from({ length: slots }, (_, index) =>
          React.createElement('i', {
            key: index,
            className: index < filled ? 'on' : undefined,
          }),
        ),
      );

  const top = React.createElement(
    'span',
    { key: 'top', className: 'slick-gh-helper-meter-top' },
    React.createElement('span', { className: 'slick-gh-helper-badge-repo' }, pr.repo),
    React.createElement('span', { className: 'slick-gh-helper-meter-status' }, formatPrStatus(status)),
    meter,
  );
  const contentChildren = [top];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) contentChildren.push(branches);
  }
  return [
    React.createElement('span', { key: 'glyph', className: 'slick-gh-helper-meter-glyph' }, glyph),
    React.createElement('span', { key: 'content', className: 'slick-gh-helper-meter-content' }, contentChildren),
  ];
}

function ledgerContent(
  pr: PrRef,
  status: PrStatus,
  showBranches: boolean,
  thresholds: ReadonlyMap<string, number>,
): unknown {
  const ready = isReady(status, thresholds);
  const word = status.merged ? 'MERGED' : ready ? 'READY' : 'OPEN';
  const required = requiredCount(status, thresholds);
  const filled = Math.min(status.approvals, required);
  const primaryChildren: unknown[] = [
    React.createElement('span', { key: 'repo', className: 'slick-gh-helper-badge-repo' }, pr.repo),
    React.createElement('span', { key: 'num', className: 'slick-gh-helper-ledger-num' }, `#${pr.number}`),
  ];
  if (!status.merged) {
    primaryChildren.push(
      React.createElement(
        'span',
        { key: 'count', className: 'slick-gh-helper-ledger-count' },
        `${filled}/${required}`,
      ),
    );
  }
  const detailChildren: unknown[] = [
    React.createElement('span', { key: 'primary', className: 'slick-gh-helper-ledger-primary' }, primaryChildren),
  ];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) detailChildren.push(branches);
  }
  return [
    React.createElement('span', { key: 'state', className: 'slick-gh-helper-ledger-state' }, word),
    React.createElement('span', { key: 'detail', className: 'slick-gh-helper-ledger-detail' }, detailChildren),
  ];
}

function cardContent(
  pr: PrRef,
  status: PrStatus,
  showBranches: boolean,
  thresholds: ReadonlyMap<string, number>,
): unknown {
  const ready = isReady(status, thresholds);
  const verdict = status.merged ? 'Merged' : ready ? 'Ready' : 'Needs review';
  const required = requiredCount(status, thresholds);
  const slots = Math.min(required, 4);
  const filled = Math.min(status.approvals, slots);
  const pips = React.createElement(
    'span',
    { key: 'pips', className: 'slick-gh-helper-card-pips' },
    Array.from({ length: slots }, (_, index) =>
      React.createElement(
        'span',
        {
          key: index,
          className: index < filled ? 'slick-gh-helper-card-pip slick-gh-helper-card-pip--on' : 'slick-gh-helper-card-pip',
        },
        index < filled ? '✓' : '',
      ),
    ),
  );
  const hasBranches = showBranches && status.branch && status.sourceBranch;
  const countText = hasBranches ? `${filled} of ${required}` : `${filled} of ${required} approvals`;
  const metaChildren: unknown[] = [
    pips,
    React.createElement('span', { key: 'count', className: 'slick-gh-helper-card-count' }, countText),
  ];
  if (hasBranches) {
    metaChildren.push(
      React.createElement('span', { key: 'divider', className: 'slick-gh-helper-card-divider' }, '·'),
      cardBranchChip(status.branch!, 'target'),
      branchArrow('arrow', 'slick-gh-helper-badge-branch-arrow', '←'),
      cardBranchChip(status.sourceBranch!, 'source'),
    );
  }
  return [
    React.createElement(
      'span',
      { key: 'head', className: 'slick-gh-helper-card-head' },
      React.createElement('span', { key: 'dot', className: 'slick-gh-helper-card-dot' }),
      React.createElement('span', { key: 'repo', className: 'slick-gh-helper-badge-repo' }, pr.repo),
      React.createElement('span', { key: 'num', className: 'slick-gh-helper-card-num' }, `#${pr.number}`),
      React.createElement('span', { key: 'verdict', className: 'slick-gh-helper-card-verdict' }, verdict),
    ),
    React.createElement('span', { key: 'meta', className: 'slick-gh-helper-card-meta' }, metaChildren),
  ];
}

function splitContent(
  pr: PrRef,
  status: PrStatus,
  showBranches: boolean,
  thresholds: ReadonlyMap<string, number>,
): unknown {
  const ready = isReady(status, thresholds);
  const word = status.merged ? 'Merged' : ready ? 'Ready' : 'Open';
  const required = requiredCount(status, thresholds);
  const filled = Math.min(status.approvals, required);
  const stateChildren: unknown[] = [
    React.createElement('span', { key: 'word', className: 'slick-gh-helper-split-word' }, word),
  ];
  if (!status.merged) {
    stateChildren.push(
      React.createElement('span', { key: 'count', className: 'slick-gh-helper-split-count' }, `${filled}/${required}`),
    );
  }
  const bodyChildren: unknown[] = [
    React.createElement('span', { key: 'repo', className: 'slick-gh-helper-badge-repo' }, pr.repo),
  ];
  if (showBranches) {
    const branches = branchRow(status);
    if (branches) bodyChildren.push(branches);
  }
  return [
    React.createElement('span', { key: 'state', className: 'slick-gh-helper-split-state' }, stateChildren),
    React.createElement('span', { key: 'body', className: 'slick-gh-helper-split-body' }, bodyChildren),
  ];
}

export function badgeContent(
  pr: PrRef,
  status: PrStatus,
  options: {
    design: BadgeDesign;
    showBranches: boolean;
    thresholds: ReadonlyMap<string, number>;
  },
): unknown {
  const { design, showBranches, thresholds } = options;
  if (design === 'approvalMeter') return meterContent(pr, status, showBranches, thresholds);
  if (design === 'ledgerChip') return ledgerContent(pr, status, showBranches, thresholds);
  if (design === 'miniCard') return cardContent(pr, status, showBranches, thresholds);
  if (design === 'splitTag') return splitContent(pr, status, showBranches, thresholds);
  return classicContent(pr, status, showBranches);
}
