import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  GhHelper, createHarness, githubFetch, jsonResponse, pullHandler, findBadges, isReactNode, textContent, findByClass,
  storedField, readMessageProp, readMessageText, getLinkPatch, evaluateNode, settle, clearFakeIntervals,
} from './test-support.ts';

test('leaves a single approval with the neutral badge style', async () => {
  const harness = createHarness(
    pullHandler({ state: 'open', merged: false }, [{ user: { login: 'alice' }, state: 'APPROVED' }]),
  );
  harness.plugin.start();
  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/70' },
  });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/70' },
  });
  const badge = findBadges(tree.badges)[0]!;
  assert.match(textContent(badge.children[0]), /app - 1 approval$/);
  assert.equal(badge.props.className, 'slick-gh-helper-badge');
});

test('colors green by target-branch approval thresholds', async () => {
  const pulls: Record<number, { branch: string; reviews: unknown[] }> = {
    90: { branch: 'qa', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    91: { branch: 'staging', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    92: { branch: 'development', reviews: [{ user: { login: 'alice' }, state: 'APPROVED' }] },
    93: {
      branch: 'production',
      reviews: [
        { user: { login: 'alice' }, state: 'APPROVED' },
        { user: { login: 'bob' }, state: 'APPROVED' },
      ],
    },
  };
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const item = pulls[Number(match[1])]!;
      return path.includes('/reviews')
        ? jsonResponse(item.reviews)
        : jsonResponse({ state: 'open', merged: false, base: { ref: item.branch } });
    }),
  );
  harness.plugin.start();
  const msg = {
    text: [90, 91, 92, 93]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  assert.deepEqual(
    findBadges(tree.badges).map((badge) => badge.props.className),
    [
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
    ],
  );
});

test('custom branch thresholds replace the default threshold list', async () => {
  const pulls: Record<number, { branch: string; approvals: number }> = {
    94: { branch: 'release', approvals: 2 },
    95: { branch: 'release', approvals: 3 },
    96: { branch: 'main', approvals: 1 },
    97: { branch: 'qa', approvals: 1 },
  };
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const item = pulls[Number(match[1])]!;
      if (path.includes('/reviews')) {
        return jsonResponse(
          Array.from({ length: item.approvals }, (_, index) => ({
            user: { login: `user${index}` },
            state: 'APPROVED',
          })),
        );
      }
      return jsonResponse({ state: 'open', merged: false, base: { ref: item.branch } });
    }),
    new Map(),
    { branchThresholds: 'qa, release=3' },
  );
  harness.plugin.start();
  const msg = {
    text: [94, 95, 96, 97]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  assert.deepEqual(
    findBadges(tree.badges).map((badge) => badge.props.className),
    [
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
      'slick-gh-helper-badge',
      'slick-gh-helper-badge slick-gh-helper-badge--green',
    ],
  );
});

test('replaceLink visual mode replaces link text in place and updates asynchronously', async () => {
  const harness = createHarness(
    githubFetch((path) => {
      if (path.includes('/reviews')) {
        return jsonResponse([
          { user: { login: 'alice' }, state: 'APPROVED' },
          { user: { login: 'bob' }, state: 'APPROVED' },
        ]);
      }
      return jsonResponse({ state: 'open', merged: false });
    }),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const msg = { text: 'Please review https://github.com/acme/app/pull/12 today' };
  const first = harness.render('MessageText', { msg });
  assert.equal(readMessageText(first.original), msg.text);
  first.runEffects();
  await settle();
  const second = harness.render('MessageText', { msg });
  assert.equal(
    readMessageText(second.original),
    'Please review <https://github.com/acme/app/pull/12|app - 2 approvals> today',
  );
  assert.equal(findBadges(second.badges).length, 0);
  assert.equal(msg.text, 'Please review https://github.com/acme/app/pull/12 today');
});

test('replaceLink visual mode rewrites rich text block links', async () => {
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? []
          : { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' },
      ),
    ),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const msg = {
    blocks: [
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [{ type: 'link', url: 'https://github.com/acme/app/pull/13' }],
          },
        ],
      },
    ],
  };
  const attempt = harness.render('Blocks', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('Blocks', { msg });
  const replaced = readMessageProp(tree.original);
  assert.ok('blocks' in replaced && Array.isArray(replaced.blocks));
  const rich = replaced.blocks[0] as unknown;
  assert.ok(typeof rich === 'object' && rich !== null && 'elements' in rich);
  const section = Array.isArray(rich.elements) ? rich.elements[0] : undefined;
  assert.ok(typeof section === 'object' && section !== null && 'elements' in section);
  const link = Array.isArray(section.elements) ? section.elements[0] : undefined;
  assert.deepEqual(link, {
    type: 'link',
    url: 'https://github.com/acme/app/pull/13',
    text: 'app - merged',
  });
});

test('replaceLink visual mode replaces rendered Slack links with colored status pills', async () => {
  clearFakeIntervals();
  const harness = createHarness(
    githubFetch((path) => {
      const match = /\/pulls\/(\d+)/.exec(path);
      assert.ok(match);
      const number = Number(match[1]);
      if (path.includes('/reviews')) {
        return jsonResponse(
          number === 13
            ? []
            : [
                { user: { login: 'alice' }, state: 'APPROVED' },
                { user: { login: 'bob' }, state: 'APPROVED' },
              ],
        );
      }
      return jsonResponse(
        number === 13
          ? { state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z' }
          : { state: 'open', merged: false },
      );
    }),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  assert.ok(harness.patches.has('DraggableMrkdwnLink'));
  assert.equal(harness.patches.has('BaseMrkdwnLink'), false);

  const OriginalLink = (props: LinkProps): ReactNode => ({
    type: 'OriginalLink',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderLink = getLinkPatch(harness, 'DraggableMrkdwnLink')(OriginalLink);
  const beforeNode = renderLink({
    url: 'https://github.com/acme/app/pull/12',
    href: 'https://github.com/acme/app/pull/12',
    children: 'https://github.com/acme/app/pull/12',
  });
  const before = beforeNode.type === OriginalLink ? beforeNode : evaluateNode(beforeNode);
  assert.equal(before.type, OriginalLink);
  assert.equal(before.props.className, undefined);

  const msg = { text: 'https://github.com/acme/app/pull/12 https://github.com/acme/app/pull/13' };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();

  const openNode = renderLink({
    url: 'https://github.com/acme/app/pull/12',
    href: 'https://github.com/acme/app/pull/12',
    children: 'old label',
  });
  assert.notEqual(openNode.type, OriginalLink);
  const openBadge = evaluateNode(openNode);
  assert.equal(openBadge.type, OriginalLink);
  assert.equal(
    openBadge.props.className,
    'slick-gh-helper-link-badge slick-gh-helper-link-badge--green',
  );
  assert.equal(openBadge.props.href, 'https://github.com/acme/app/pull/12');
  const openLabel = openBadge.props.children as ReactNode;
  assert.equal(openLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(openLabel), 'app - 2 approvals');
  assert.equal((openLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const mergedNode = renderLink({
    url: 'https://github.com/acme/app/pull/13',
    href: 'https://github.com/acme/app/pull/13',
    children: 'old label',
  });
  const mergedBadge = evaluateNode(mergedNode);
  assert.equal(
    mergedBadge.props.className,
    'slick-gh-helper-link-badge slick-gh-helper-link-badge--merged',
  );
  const mergedLabel = mergedBadge.props.children as ReactNode;
  assert.equal(mergedLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(mergedLabel), 'app - merged');
  assert.equal((mergedLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const unrelatedNode = renderLink({
    url: 'https://github.com/acme/app/pull/999',
    href: 'https://github.com/acme/app/pull/999',
    children: 'unrelated',
  });
  const unrelated =
    unrelatedNode.type === OriginalLink ? unrelatedNode : evaluateNode(unrelatedNode);
  assert.equal(unrelated.type, OriginalLink);
  assert.equal(unrelated.props.className, undefined);
  const nonPr = renderLink({
    url: 'https://github.com/acme/app/issues/4',
    href: 'https://github.com/acme/app/issues/4',
    children: 'issue',
  });
  assert.equal(nonPr.type, OriginalLink);
  clearFakeIntervals();
});

test('replaceLink visual mode unwraps Slack truncated link slugs for PR links with status', async () => {
  clearFakeIntervals();
  const harness = createHarness(
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? [
              { user: { login: 'alice' }, state: 'APPROVED' },
              { user: { login: 'bob' }, state: 'APPROVED' },
            ]
          : { state: 'open', merged: false },
      ),
    ),
    new Map(),
    { displayMode: 'replaceLink' },
  );
  harness.plugin.start();
  const slugPatch = harness.patches.get('RichTextSlug');
  assert.ok(slugPatch, 'RichTextSlug was not patched');

  type SlugProps = {
    url?: string;
    label?: unknown;
    iconName?: string;
    noLinking?: boolean;
  };
  const OriginalSlug = (props: SlugProps): ReactNode => ({
    type: 'OriginalSlug',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderSlug = (
    slugPatch as unknown as (
      Original: (props: SlugProps) => ReactNode,
    ) => (props: SlugProps) => unknown
  )(OriginalSlug);
  const label: ReactNode = { type: 'InnerLink', props: {}, children: [] };
  const slugProps: SlugProps = {
    url: 'https://github.com/acme/app/pull/12',
    label,
    iconName: 'link',
    noLinking: true,
  };

  const before = renderSlug(slugProps) as ReactNode;
  const beforeResolved = before.type === OriginalSlug ? before : evaluateNode(before);
  assert.equal(beforeResolved.type, OriginalSlug);

  const attempt = harness.render('MessageText', {
    msg: { text: 'https://github.com/acme/app/pull/12' },
  });
  attempt.runEffects();
  await settle();

  const after = renderSlug(slugProps) as ReactNode;
  const afterResolved = after.type === OriginalSlug ? after : evaluateNode(after);
  assert.equal(afterResolved, label);

  const nonPr = renderSlug({ ...slugProps, url: 'https://github.com/acme/app/issues/4' }) as ReactNode;
  assert.equal(nonPr.type, OriginalSlug);
  clearFakeIntervals();
});

test('optionally shows target <- source branch direction under the status in both modes', async () => {
  clearFakeIntervals();
  const branchFetch = () =>
    githubFetch((path) =>
      jsonResponse(
        path.includes('/reviews')
          ? [
              { user: { login: 'alice' }, state: 'APPROVED' },
              { user: { login: 'bob' }, state: 'APPROVED' },
            ]
          : { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/foo' } },
      ),
    );
  const msg = { text: 'https://github.com/acme/app/pull/90' };

  const badgeHarness = createHarness(branchFetch(), new Map(), { showBranches: true });
  badgeHarness.plugin.start();
  const badgeAttempt = badgeHarness.render('MessageText', { msg });
  badgeAttempt.runEffects();
  await settle();
  const badgeTree = badgeHarness.render('MessageText', { msg });
  const badge = findBadges(badgeTree.badges)[0]!;
  const badgeContent = badge.children[0] as ReactNode;
  assert.equal(badgeContent.props.className, 'slick-gh-helper-badge-content');
  const label = badgeContent.children[0] as ReactNode;
  assert.equal(label.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(label), 'app - 2 approvals');
  const repo = label.children[0] as ReactNode;
  assert.equal(repo.props.className, 'slick-gh-helper-badge-repo');
  assert.equal(repo.children[0], 'app');
  const branches = badgeContent.children[1] as ReactNode;
  assert.equal(branches.props.className, 'slick-gh-helper-badge-branches');
  assert.equal(textContent(branches), 'main <- feature/foo');
  const [target, arrow, source] = branches.children as ReactNode[];
  assert.equal(
    target.props.className,
    'slick-gh-helper-badge-branch slick-gh-helper-badge-branch--red',
  );
  assert.equal(target.children[0], 'main');
  assert.equal(arrow.props.className, 'slick-gh-helper-badge-branch-arrow');
  assert.equal(arrow.children[0], ' <- ');
  assert.equal(source.props.className, 'slick-gh-helper-badge-branch');
  assert.equal(source.children[0], 'feature/foo');
  assert.match(
    badgeHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-badge-repo\s*\{[^}]*font-weight:\s*800/,
  );
  assert.match(
    badgeHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-badge-branches\s*\{[^}]*font-weight:\s*500/,
  );

  const defaultHarness = createHarness(branchFetch(), new Map());
  defaultHarness.plugin.start();
  const defaultAttempt = defaultHarness.render('MessageText', { msg });
  defaultAttempt.runEffects();
  await settle();
  const defaultTree = defaultHarness.render('MessageText', { msg });
  const defaultLabel = findBadges(defaultTree.badges)[0]!.children[0] as ReactNode;
  assert.equal(defaultLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(defaultLabel), 'app - 2 approvals');
  assert.equal((defaultLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');

  const linkHarness = createHarness(branchFetch(), new Map(), {
    displayMode: 'replaceLink',
    showBranches: true,
  });
  linkHarness.plugin.start();
  const linkAttempt = linkHarness.render('MessageText', { msg });
  linkAttempt.runEffects();
  await settle();
  const OriginalLink = (props: LinkProps): ReactNode => ({
    type: 'OriginalLink',
    props: props as Record<string, unknown>,
    children: [],
  });
  const renderLink = getLinkPatch(linkHarness, 'DraggableMrkdwnLink')(OriginalLink);
  const linkNode = renderLink({
    url: 'https://github.com/acme/app/pull/90',
    href: 'https://github.com/acme/app/pull/90',
    children: 'old label',
  });
  const linkBadge = evaluateNode(linkNode);
  assert.equal(linkBadge.type, OriginalLink);
  const linkContent = linkBadge.props.children as ReactNode;
  assert.equal(linkContent.props.className, 'slick-gh-helper-badge-content');
  const linkLabel = linkContent.children[0] as ReactNode;
  assert.equal(linkLabel.props.className, 'slick-gh-helper-badge-label');
  assert.equal(textContent(linkLabel), 'app - 2 approvals');
  assert.equal((linkLabel.children[0] as ReactNode).props.className, 'slick-gh-helper-badge-repo');
  const linkBranches = linkContent.children[1] as ReactNode;
  assert.equal(textContent(linkBranches), 'main <- feature/foo');
  const [linkTarget, linkArrow, linkSource] = linkBranches.children as ReactNode[];
  assert.equal(
    linkTarget.props.className,
    'slick-gh-helper-badge-branch slick-gh-helper-badge-branch--red',
  );
  assert.equal(linkArrow.props.className, 'slick-gh-helper-badge-branch-arrow');
  assert.equal(linkSource.props.className, 'slick-gh-helper-badge-branch');
  assert.match(
    linkHarness.styles[0]!.css ?? '',
    /\.slick-gh-helper-link-badge\s*\{[^}]*margin:\s*2px 2px\s*!important/,
  );
  clearFakeIntervals();
});

test('colors target and source branch names by environment', async () => {
  clearFakeIntervals();
  const branches = new Map<number, [string, string]>([
    [101, ['development', 'dev']],
    [102, ['develop', 'qa']],
    [103, ['staging', 'prod']],
    [104, ['production', 'master']],
    [105, ['base', 'main']],
  ]);
  const fetchImpl: FetchImpl = githubFetch((path) => {
    const match = /\/pulls\/(\d+)/.exec(path);
    if (!match) return jsonResponse([]);
    const [target, source] = branches.get(Number(match[1]))!;
    if (path.includes('/reviews')) return jsonResponse([]);
    return jsonResponse({
      state: 'open',
      merged: false,
      base: { ref: target },
      head: { ref: source },
    });
  });
  const harness = createHarness(fetchImpl, new Map(), { showBranches: true });
  harness.plugin.start();
  const msg = {
    text: [...branches.keys()]
      .map((number) => `https://github.com/acme/app/pull/${number}`)
      .join(' '),
  };
  const attempt = harness.render('MessageText', { msg });
  attempt.runEffects();
  await settle();
  const tree = harness.render('MessageText', { msg });
  const rendered = findBadges(tree.badges);
  assert.equal(rendered.length, branches.size);
  const expected = [
    ['--blue', '--blue'],
    ['--blue', '--yellow'],
    ['--orange', '--red'],
    ['--red', '--red'],
    ['--red', '--red'],
  ];
  for (const [index, [targetClass, sourceClass]] of expected.entries()) {
    const branchLine = rendered[index]!.children[0] as ReactNode;
    const line = branchLine.children[1] as ReactNode;
    const [target, , source] = line.children as ReactNode[];
    assert.equal(
      target.props.className,
      `slick-gh-helper-badge-branch slick-gh-helper-badge-branch${targetClass}`,
    );
    assert.equal(
      source.props.className,
      `slick-gh-helper-badge-branch slick-gh-helper-badge-branch${sourceClass}`,
    );
  }
  clearFakeIntervals();
});

test('renders each configurable badge design with its distinct structure', async () => {
  clearFakeIntervals();
  const specs = [
    {
      number: 1,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/a' } },
      reviewers: [] as string[],
    },
    {
      number: 2,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'feature/b' } },
      reviewers: ['alice'],
    },
    {
      number: 3,
      pull: { state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'development' } },
      reviewers: ['alice', 'bob'],
    },
    {
      number: 4,
      pull: { state: 'open', merged: false, base: { ref: 'qa' }, head: { ref: 'feature/c' } },
      reviewers: ['alice'],
    },
    {
      number: 5,
      pull: {
        state: 'closed',
        merged: true,
        merged_at: '2026-01-01T00:00:00Z',
        base: { ref: 'main' },
        head: { ref: 'staging' },
      },
      reviewers: [] as string[],
    },
  ];
  const fetchImpl: FetchImpl = githubFetch((path) => {
    const match = /\/pulls\/(\d+)/.exec(path);
    if (!match) return jsonResponse([]);
    const spec = specs.find((item) => item.number === Number(match[1]));
    if (!spec) return jsonResponse({}, 404);
    if (path.includes('/reviews')) {
      return jsonResponse(
        spec.reviewers.map((login, index) => ({
          user: { login },
          state: 'APPROVED',
          reviewId: index,
        })),
      );
    }
    return jsonResponse(spec.pull);
  });
  const msg = { text: specs.map((spec) => `https://github.com/acme/app/pull/${spec.number}`).join(' ') };

  const designs = [
    ['approvalMeter', 'meter'],
    ['ledgerChip', 'ledger'],
    ['miniCard', 'card'],
    ['splitTag', 'split'],
  ] as const;
  for (const [design, suffix] of designs) {
    const harness = createHarness(fetchImpl, new Map(), { badgeDesign: design, showBranches: true });
    harness.plugin.start();
    const attempt = harness.render('MessageText', { msg });
    attempt.runEffects();
    await settle();
    const tree = harness.render('MessageText', { msg });
    const badges = findBadges(tree.badges);
    assert.equal(badges.length, 5);
    for (const [index, badge] of badges.entries()) {
      assert.ok(
        String(badge.props.className).includes(`slick-gh-helper-badge--design-${suffix}`),
        `${design} badge ${index} should include its design class`,
      );
      assert.ok(
        String(badge.props.className).includes(`slick-gh-helper-design-${suffix}`),
        `${design} badge ${index} should include its shared design class`,
      );
    }
    assert.match(String(badges[0]!.props.className), /--zero/);
    assert.match(String(badges[1]!.props.className), /^(?!.*--green)/);
    assert.match(String(badges[2]!.props.className), /--green/);
    assert.match(String(badges[3]!.props.className), /--green/);
    assert.match(String(badges[4]!.props.className), /--merged/);

    if (design === 'approvalMeter') {
      const glyphs = badges.map((badge) => findByClass(badge, 'slick-gh-helper-meter-glyph').length);
      assert.deepEqual(glyphs, [0, 0, 0, 0, 0]);
      const meterSizes = badges.map((badge) => findByClass(badge, 'slick-gh-helper-meter')[0]?.children.length ?? 0);
      assert.deepEqual(meterSizes, [2, 2, 2, 1, 0]);
      const firstMeter = findByClass(badges[0]!, 'slick-gh-helper-meter')[0]!;
      assert.equal((firstMeter.children[0] as ReactNode).props.className, undefined);
      const secondMeter = findByClass(badges[1]!, 'slick-gh-helper-meter')[0]!;
      assert.equal((secondMeter.children[0] as ReactNode).props.className, 'on');
      assert.equal(
        textContent(findByClass(badges[2]!, 'slick-gh-helper-badge-branches')),
        'main ← development',
      );
    }

    if (design === 'ledgerChip') {
      const words = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-state')));
      assert.deepEqual(words, ['OPEN', 'OPEN', 'READY', 'READY', 'MERGED']);
      const numbers = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-num')));
      assert.deepEqual(numbers, ['#1', '#2', '#3', '#4', '#5']);
      const counts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-ledger-count')));
      assert.deepEqual(counts, ['0/2', '1/2', '2/2', '1/1', '']);
      assert.equal(
        textContent(findByClass(badges[4]!, 'slick-gh-helper-badge-branches')),
        'main ← staging',
      );
    }

    if (design === 'miniCard') {
      const verdicts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-card-verdict')));
      assert.deepEqual(verdicts, ['Needs review', 'Needs review', 'Ready', 'Ready', 'Merged']);
      const dots = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-dot').length);
      assert.deepEqual(dots, [0, 0, 0, 0, 0]);
      const pipTexts = badges.map((badge) =>
        findByClass(badge, 'slick-gh-helper-card-pip').map((pip) => textContent(pip)),
      );
      assert.deepEqual(pipTexts, [['', ''], ['', ''], ['', ''], [''], ['', '']]);
      const nums = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-card-num')));
      assert.deepEqual(nums, ['#1', '#2', '#3', '#4', '#5']);
      const pipCounts = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-pip').length);
      assert.deepEqual(pipCounts, [2, 2, 2, 1, 2]);
      const onCounts = badges.map((badge) => findByClass(badge, 'slick-gh-helper-card-pip--on').length);
      assert.deepEqual(onCounts, [0, 1, 2, 1, 0]);
      const chips = badges.map((badge) =>
        findByClass(badge, 'slick-gh-helper-card-branch').map((chip) => textContent(chip)),
      );
      assert.deepEqual(chips, [
        ['main', 'feature/a'],
        ['main', 'feature/b'],
        ['main', 'development'],
        ['qa', 'feature/c'],
        ['main', 'staging'],
      ]);
    }

    if (design === 'splitTag') {
      const words = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-split-word')));
      assert.deepEqual(words, ['Open', 'Open', 'Ready', 'Ready', 'Merged']);
      const counts = badges.map((badge) => textContent(findByClass(badge, 'slick-gh-helper-split-count')));
      assert.deepEqual(counts, ['0/2', '1/2', '2/2', '1/1', '']);
      assert.equal(findByClass(badges[4]!, 'slick-gh-helper-split-count').length, 0);
      assert.equal(
        textContent(findByClass(badges[2]!, 'slick-gh-helper-badge-branches')),
        'main ← development',
      );
    }
  }

  for (const [design, suffix] of designs) {
    const linkHarness = createHarness(fetchImpl, new Map(), {
      badgeDesign: design,
      displayMode: 'replaceLink',
      showBranches: true,
    });
    linkHarness.plugin.start();
    const linkMsg = { text: 'https://github.com/acme/app/pull/3' };
    const linkAttempt = linkHarness.render('MessageText', { msg: linkMsg });
    linkAttempt.runEffects();
    await settle();
    const OriginalLink = (props: LinkProps): ReactNode => ({
      type: 'OriginalLink',
      props: props as Record<string, unknown>,
      children: [],
    });
    const renderLink = getLinkPatch(linkHarness, 'DraggableMrkdwnLink')(OriginalLink);
    const linkNode = renderLink({
      url: 'https://github.com/acme/app/pull/3',
      href: 'https://github.com/acme/app/pull/3',
      children: 'old label',
    });
    const linkBadge = evaluateNode(linkNode);
    assert.ok(
      String(linkBadge.props.className).includes(`slick-gh-helper-link-badge--design-${suffix}`),
    );
    assert.ok(
      String(linkBadge.props.className).includes(`slick-gh-helper-design-${suffix}`),
    );
    const renderedText = textContent(linkBadge.props.children);
    assert.ok(renderedText.includes('app'), `${design} link should render repo`);
    assert.ok(renderedText.includes('main'), `${design} link should render branch line`);
    assert.ok(renderedText.includes('development'), `${design} link should render source branch`);
    const markers: Record<typeof design, string[]> = {
      approvalMeter: ['2 approvals'],
      ledgerChip: ['READY', '#3', '2/2'],
      miniCard: ['Ready', '#3', '2 of 2'],
      splitTag: ['Ready', '2/2'],
    };
    for (const marker of markers[design]) {
      assert.ok(renderedText.includes(marker), `${design} link should include ${marker}`);
    }
  }
  clearFakeIntervals();
});

test('exposes all badge design options in plugin settings', () => {
  const badgeSetting = GhHelper.settings.badgeDesign;
  assert.equal(badgeSetting?.type, 'select');
  assert.equal(badgeSetting?.default, 'classic');
  assert.deepEqual(
    badgeSetting?.options?.map((option) => option.value),
    ['classic', 'approvalMeter', 'ledgerChip', 'miniCard', 'splitTag'],
  );
});

test('provides a Customize panel with visual badge design dropdown preview', async () => {
  const harness = createHarness(
    pullHandler({ state: 'open', merged: false, base: { ref: 'main' }, head: { ref: 'development' } }, []),
    new Map(),
    { badgeDesign: 'approvalMeter' },
  );
  harness.plugin.start();
  assert.equal(harness.settingsPanels.length, 1);
  const renderPanel = harness.settingsPanels[0]!;
  const panelNode = renderPanel();
  assert.ok(isReactNode(panelNode));
  assert.equal(typeof panelNode.type, 'function');
  const Customize = panelNode.type as (props: Record<string, unknown>) => unknown;
  const tree = Customize(panelNode.props);
  assert.ok(isReactNode(tree));

  const select = findByClass(tree, 'slick-gh-helper-customize-select')[0];
  assert.ok(select);
  assert.equal(select.type, 'select');
  assert.equal(select.props.value, 'approvalMeter');
  const optionNodes = select.children.filter(
    (child): child is ReactNode => isReactNode(child) && child.type === 'option',
  );
  assert.deepEqual(
    optionNodes.map((option) => option.props.value),
    ['classic', 'approvalMeter', 'ledgerChip', 'miniCard', 'splitTag'],
  );

  assert.equal(findByClass(tree, 'slick-gh-helper-badge--design-meter').length, 3);
  const change = select.props.onChange;
  assert.equal(typeof change, 'function');
  if (typeof change !== 'function') assert.fail('select onChange should be a function');
  change({ target: { value: 'miniCard' } });
  assert.deepEqual(harness.settingsSets, [{ key: 'badgeDesign', value: 'miniCard' }]);

  await harness.plugin.stop();
  assert.equal(harness.settingsPanels.length, 0);
});

