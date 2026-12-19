import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePrUrl } from './pr.ts';
import { replaceMessageLinks, replaceMrkdwnLinks } from './replace.ts';

const pr12 = parsePrUrl('https://github.com/acme/app/pull/12')!;
const pr13 = parsePrUrl('https://github.com/acme/app/pull/13')!;

const statuses = {
  [pr12.key]: { state: 'open' as const, merged: false, approvals: 2 },
  [pr13.key]: { state: 'merged' as const, merged: true, approvals: 0 },
};

test('replaceMrkdwnLinks replaces bare and angle-bracket PR links with status labels', () => {
  assert.equal(
    replaceMrkdwnLinks(
      `Review https://github.com/acme/app/pull/12 and <https://github.com/acme/app/pull/13|old label> now`,
      statuses,
    ),
    'Review <https://github.com/acme/app/pull/12|app - 2 approvals> and <https://github.com/acme/app/pull/13|app - merged> now',
  );
  assert.equal(
    replaceMrkdwnLinks('<https://github.com/acme/app/pull/13>', statuses),
    '<https://github.com/acme/app/pull/13|app - merged>',
  );
  assert.equal(
    replaceMrkdwnLinks(
      'Leave https://github.com/acme/other/pull/1 and <@U123> and <#C1|general> untouched',
      statuses,
    ),
    'Leave https://github.com/acme/other/pull/1 and <@U123> and <#C1|general> untouched',
  );
});

test('replaceMessageLinks rewrites mrkdwn blocks and rich text links without mutating input', () => {
  const message = {
    text: 'https://github.com/acme/app/pull/12',
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: '<https://github.com/acme/app/pull/12|old>' } },
      {
        type: 'rich_text',
        elements: [
          {
            type: 'rich_text_section',
            elements: [
              { type: 'link', url: 'https://github.com/acme/app/pull/13', text: 'url label' },
              { type: 'text', text: 'see https://github.com/acme/app/pull/12 please' },
            ],
          },
        ],
      },
    ],
  };
  const out = replaceMessageLinks(message, statuses);
  assert.equal(out.text, '<https://github.com/acme/app/pull/12|app - 2 approvals>');
  const section = out.blocks[0]!;
  const sectionText = 'text' in section ? section.text : undefined;
  assert.ok(sectionText);
  assert.equal(sectionText.text, '<https://github.com/acme/app/pull/12|app - 2 approvals>');
  const rich = out.blocks[1]!;
  const richElements = 'elements' in rich ? rich.elements : undefined;
  assert.ok(Array.isArray(richElements));
  const richSection = richElements[0]!;
  const nestedElements = 'elements' in richSection ? richSection.elements : undefined;
  assert.ok(Array.isArray(nestedElements));
  assert.deepEqual(nestedElements, [
    { type: 'link', url: 'https://github.com/acme/app/pull/13', text: 'app - merged' },
    { type: 'text', text: 'see ' },
    { type: 'link', url: 'https://github.com/acme/app/pull/12', text: 'app - 2 approvals' },
    { type: 'text', text: ' please' },
  ]);
  assert.equal(message.text, 'https://github.com/acme/app/pull/12');
  const originalSection = message.blocks[0]!;
  const originalText = 'text' in originalSection ? originalSection.text : undefined;
  assert.ok(originalText);
  assert.equal(originalText.text, '<https://github.com/acme/app/pull/12|old>');
});

test('replaceMessageLinks handles attachment title links and leaves link targets intact', () => {
  const message = {
    attachments: [
      {
        title: 'https://github.com/acme/app/pull/13',
        title_link: 'https://github.com/acme/app/pull/13',
        text: 'https://github.com/acme/app/pull/12',
      },
    ],
  };
  const out = replaceMessageLinks(message, statuses);
  assert.equal(out.attachments[0]!.title, 'app - merged');
  assert.equal(out.attachments[0]!.title_link, 'https://github.com/acme/app/pull/13');
  assert.equal(
    out.attachments[0]!.text,
    '<https://github.com/acme/app/pull/12|app - 2 approvals>',
  );
});

test('replaceMessageLinks returns the original message when no PR status is known', () => {
  const message = { text: 'https://github.com/acme/app/pull/12' };
  assert.equal(replaceMessageLinks(message, {}), message);
});
