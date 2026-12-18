import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  collectPrRefs,
  countApprovals,
  extractPrRefsFromText,
  formatPrStatus,
  parseBranchThresholds,
  parseHosts,
  parsePrUrl,
  requiredApprovals,
  type ReviewLike,
} from './pr.ts';

test('parseHosts normalizes, deduplicates, and falls back to github.com', () => {
  assert.deepEqual(parseHosts('GitHub.com, ghe.example.com github.com'), [
    'github.com',
    'ghe.example.com',
  ]);
  assert.deepEqual(parseHosts(''), ['github.com']);
  assert.deepEqual(parseHosts('not a host!'), ['github.com']);
  assert.deepEqual(parseHosts(['Example.com/', 'https://github.com/org/repo']), [
    'example.com',
    'github.com',
  ]);
});

test('parsePrUrl accepts pull request URLs on configured hosts', () => {
  const ref = parsePrUrl('https://GitHub.com/Acme/App/pull/42/files?diff=split#discussion');
  assert.deepEqual(ref, {
    url: 'https://github.com/Acme/App/pull/42',
    host: 'github.com',
    owner: 'Acme',
    repo: 'App',
    number: 42,
    key: 'github.com/acme/app#42',
    repoKey: 'github.com/acme/app',
  });

  assert.equal(parsePrUrl('https://github.com/Acme/App/issues/42'), null);
  assert.equal(parsePrUrl('https://github.com/Acme/App/pull/0'), null);
  assert.equal(parsePrUrl('https://github.com/Acme/App/pull/abc'), null);
  assert.equal(parsePrUrl('https://evil.example/Acme/App/pull/42'), null);
  assert.equal(
    parsePrUrl('https://ghe.example.com/Acme/App/pull/7', ['ghe.example.com'])?.repoKey,
    'ghe.example.com/acme/app',
  );
});

test('extractPrRefsFromText finds PR URLs inside plain and Slack mrkdwn text', () => {
  const text =
    'See <https://github.com/acme/app/pull/12|PR #12> and https://github.com/acme/app/pull/12/checks, ' +
    'also https://github.com/acme/app/pull/13.';
  const refs = extractPrRefsFromText(text);
  assert.deepEqual(
    refs.map((ref) => ref.key),
    ['github.com/acme/app#12', 'github.com/acme/app#13'],
  );
});

test('collectPrRefs scans message text, blocks, and attachments without duplicates', () => {
  const message = {
    text: 'Main link https://github.com/acme/app/pull/1',
    blocks: [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'link', url: 'https://github.com/acme/app/pull/1' },
              { type: 'text', text: 'other https://github.com/acme/other/pull/2' },
            ],
          },
        ],
      },
    ],
    attachments: [
      {
        fields: [{ value: 'related https://github.com/acme/app/pull/3' }],
      },
    ],
    unrelated: 'https://github.com/acme/app/pull/99',
  };
  const refs = collectPrRefs(message);
  assert.deepEqual(
    refs.map((ref) => ref.key),
    ['github.com/acme/app#1', 'github.com/acme/other#2', 'github.com/acme/app#3'],
  );
});

test('collectPrRefs tolerates cyclic and oversized message shapes', () => {
  const cyclic: Record<string, unknown> = { text: 'https://github.com/acme/app/pull/5' };
  cyclic.blocks = cyclic;
  assert.deepEqual(
    collectPrRefs(cyclic).map((ref) => ref.key),
    ['github.com/acme/app#5'],
  );
  assert.deepEqual(collectPrRefs(null), []);
  assert.deepEqual(collectPrRefs(undefined), []);
  assert.deepEqual(collectPrRefs(42), []);
});

test('countApprovals counts distinct current approvers', () => {
  const reviews: ReviewLike[] = [
    { user: { login: 'alice' }, state: 'APPROVED' },
    { user: { login: 'Alice' }, state: 'APPROVED' },
    { user: { login: 'bob' }, state: 'CHANGES_REQUESTED' },
    { user: { login: 'bob' }, state: 'APPROVED' },
    { user: { login: 'carol' }, state: 'APPROVED' },
    { user: { login: 'carol' }, state: 'CHANGES_REQUESTED' },
    { user: { login: 'dave' }, state: 'APPROVED' },
    { user: { login: 'dave' }, state: 'COMMENTED' },
    { user: { login: 'erin' }, state: 'DISMISSED' },
    { user: { login: 'frank' }, state: 'PENDING' },
    { state: 'APPROVED' },
  ];
  assert.equal(countApprovals(reviews), 3);
  assert.equal(countApprovals([]), 0);
  assert.equal(
    countApprovals([
      { author: { login: 'grace' }, state: 'APPROVED' },
      { user: { login: 'grace' }, state: 'DISMISSED' },
    ]),
    0,
  );
});

test('formatPrStatus prefers merged over approval counts', () => {
  assert.equal(formatPrStatus({ state: 'merged', merged: true, approvals: 0 }), 'merged');
  assert.equal(formatPrStatus({ state: 'open', merged: false, approvals: 0 }), '0 approvals');
  assert.equal(formatPrStatus({ state: 'open', merged: false, approvals: 1 }), '1 approval');
  assert.equal(formatPrStatus({ state: 'closed', merged: false, approvals: 2 }), '2 approvals');
});

test('parseBranchThresholds parses branches and explicit counts', () => {
  const thresholds = parseBranchThresholds(
    'qa, staging\nrelease=3, hotfix = 4, bad=0, broken=x, =2, main=',
  );
  assert.equal(thresholds.get('qa'), 1);
  assert.equal(thresholds.get('staging'), 1);
  assert.equal(thresholds.get('release'), 3);
  assert.equal(thresholds.get('hotfix'), 4);
  assert.equal(thresholds.has('bad'), false);
  assert.equal(thresholds.has('broken'), false);
  assert.equal(thresholds.has(''), false);
  assert.equal(thresholds.has('main'), false);
  assert.equal(parseBranchThresholds(undefined).size, 0);
});

test('requiredApprovals defaults to 2 and uses configured branch counts', () => {
  const thresholds = parseBranchThresholds('qa, staging, release=3');
  assert.equal(requiredApprovals('qa', thresholds), 1);
  assert.equal(requiredApprovals(' staging ', thresholds), 1);
  assert.equal(requiredApprovals('release', thresholds), 3);
  assert.equal(requiredApprovals('development', thresholds), 2);
  assert.equal(requiredApprovals(undefined, thresholds), 2);
});
