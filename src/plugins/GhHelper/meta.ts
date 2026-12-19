import type { SettingsSchema } from '$slick';

export const id = 'GhHelper';
export const pluginName = 'GitHub PR Helper';
export const description =
  'Shows approval counts and merged status for GitHub pull request links in Slack messages as a badge or inline link text.';
export const defaultEnabled = false;

export const settings = {
  mode: {
    type: 'select',
    label: 'Fetch mode',
    description: 'Use GitHub REST requests directly or the local gh CLI bridge.',
    default: 'api',
    options: [
      { value: 'api', label: 'GitHub REST API (no CLI)' },
      { value: 'bridge', label: 'Local gh CLI bridge' },
      { value: 'server', label: 'Remote GraphQL cache server' },
    ],
  },
  displayMode: {
    type: 'select',
    label: 'Visual mode',
    description: 'Show a badge below the message or replace PR links with styled status badges.',
    default: 'badge',
    options: [
      { value: 'badge', label: 'Badge below message' },
      { value: 'replaceLink', label: 'Replace PR link with badge' },
    ],
  },
  showBranches: {
    type: 'boolean',
    label: 'Show branch direction in badges',
    description:
      'Add the target <- source branch in smaller text beneath the status inside each badge.',
    default: false,
  },
  badgeDesign: {
    type: 'select',
    label: 'Badge design',
    description:
      'Visual style for PR badges in both display modes. Pick a design here or preview and switch it in the Customize section below.',
    default: 'classic',
    options: [
      { value: 'classic', label: 'Classic pill — repo + status + branch line' },
      { value: 'approvalMeter', label: 'Approval Meter Pill — glyph + approval meter' },
      { value: 'ledgerChip', label: 'Monospace Ledger Chip — #12 · OPEN/READY · 2/2' },
      { value: 'miniCard', label: 'Mini PR Card — verdict + pips + branch chips' },
      { value: 'splitTag', label: 'Split Status Tag — solid verdict + progress count' },
    ],
  },
  token: {
    type: 'text',
    label: 'GitHub token (optional)',
    description:
      'Fine-grained or classic token for private repositories and higher rate limits. Leave blank for public repositories.',
    default: '',
    when: { setting: 'mode', is: 'api' },
  },
  bridgeUrl: {
    type: 'text',
    label: 'Local bridge URL',
    description: 'Address of the local Rust bridge. Defaults to http://127.0.0.1:47821.',
    default: 'http://127.0.0.1:47821',
    when: { setting: 'mode', is: 'bridge' },
  },
  serverUrl: {
    type: 'text',
    label: 'Server URL',
    description:
      'Base HTTP(S) URL of the remote Rust GraphQL server, e.g. https://gh-helper.example.com or http://127.0.0.1:47822. The plugin connects over WebSocket at /ws.',
    default: 'http://127.0.0.1:47822',
    when: { setting: 'mode', is: 'server' },
  },
  serverToken: {
    type: 'text',
    label: 'Server auth token',
    description: 'Token printed in the server startup logs. Generated and persisted by the server.',
    default: '',
    when: { setting: 'mode', is: 'server' },
  },
  statusCacheMinutes: {
    type: 'number',
    label: 'PR status cache (minutes)',
    description:
      'How long to reuse a non-merged PR status with fewer than 2 approvals; 2+ approval PRs are rechecked at least every 30 minutes.',
    default: 5,
    min: 1,
    max: 1440,
    when: { setting: 'mode', is: 'api' },
  },
  branchThresholds: {
    type: 'text',
    label: 'Green-review branch thresholds',
    description:
      'Comma-separated branches and optional approval counts, e.g. "qa, staging, release=3". Bare branches need 1 approval; unlisted branches need 2.',
    default: 'qa, staging',
  },
  hosts: {
    type: 'text',
    label: 'GitHub hosts',
    description: 'Comma-separated GitHub hosts recognized in PR links.',
    default: 'github.com',
  },
} as const satisfies SettingsSchema;
