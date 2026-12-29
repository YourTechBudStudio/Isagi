import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import { isRewindEligibleUserItem, type RewindPreviewView } from './rewind-extent.js';
import { RewindStrip } from './RewindStrip.js';
import { appendPromptToDraft, isRewindConfirmTargetAllowed } from './useGuiRewind.js';

const ready = (extent: Partial<Extract<RewindPreviewView, { status: 'ready' }>> = {}) =>
  ({
    status: 'ready',
    firstRemovedPromptId: 'p1',
    discardedTurns: 2,
    promptsBeforeTarget: 0,
    filesStatus: 'unsupported',
    files: null,
    ...extent,
  }) as const;

describe('RewindStrip', () => {
  test('renders all three choices on file-capable harnesses (Claude) with dry-run diff stats', () => {
    const markup = renderToStaticMarkup(
      <RewindStrip
        harnessName="Claude Code"
        supportsFiles
        turnIndex={2}
        totalTurns={3}
        preview={ready({
          filesStatus: 'checked',
          files: { count: 2, insertions: 42, deletions: 7 },
        })}
        pending={null}
        error={null}
        onCancel={() => undefined}
        onRewindConversation={() => undefined}
        onRewindWithCode={() => undefined}
        onRetryPreview={() => undefined}
      />,
    );
    assert.match(markup, /REWIND · 2\/3/);
    assert.match(markup, /Discard 2 turns and return this prompt to the composer\./);
    assert.match(markup, /2 files edited by Claude Code tools/);
    assert.match(markup, /\+42/);
    assert.match(markup, /−7/);
    assert.match(markup, />Cancel</);
    assert.match(markup, />Rewind with code</);
    assert.match(markup, />Rewind conversation</);
  });

  test('distinguishes unknown file checkpoint status from zero edited files', () => {
    const markup = renderToStaticMarkup(
      <RewindStrip
        harnessName="Claude Code"
        supportsFiles
        turnIndex={1}
        totalTurns={2}
        preview={ready({ filesStatus: 'unknown' })}
        pending={null}
        error={null}
        onCancel={() => undefined}
        onRewindConversation={() => undefined}
        onRewindWithCode={() => undefined}
        onRetryPreview={() => undefined}
      />,
    );
    assert.match(markup, /File checkpoint diff unavailable for this turn/);
    assert.doesNotMatch(markup, /No tool-edited files/);
  });

  test('says so when the rewind also removes an unanswered prompt before the target', () => {
    const markup = renderToStaticMarkup(
      <RewindStrip
        harnessName="Antigravity"
        supportsFiles={false}
        turnIndex={3}
        totalTurns={3}
        preview={ready({ promptsBeforeTarget: 1 })}
        pending={null}
        error={null}
        onCancel={() => undefined}
        onRewindConversation={() => undefined}
        onRewindWithCode={() => undefined}
        onRetryPreview={() => undefined}
      />,
    );
    assert.match(markup, /Discard 2 turns/);
    assert.match(markup, /The unanswered prompt before it goes too\./);
  });

  const withPreview = (preview: RewindPreviewView) =>
    renderToStaticMarkup(
      <RewindStrip
        harnessName="Claude Code"
        supportsFiles
        turnIndex={2}
        totalTurns={2}
        preview={preview}
        pending={null}
        error={null}
        onCancel={() => undefined}
        onRewindConversation={() => undefined}
        onRewindWithCode={() => undefined}
        onRetryPreview={() => undefined}
      />,
    );

  test('states no extent and offers no rewind until the runtime has answered', () => {
    const markup = withPreview({ status: 'loading' });
    assert.match(markup, /Checking what this removes…/);
    assert.doesNotMatch(markup, /Discard/);
    assert.match(markup, /<button[^>]*disabled=""[^>]*>Rewind conversation</);
    assert.match(markup, /<button[^>]*disabled=""[^>]*>Rewind with code</);
  });

  test('offers another check instead of a rewind when the preview failed', () => {
    const markup = withPreview({ status: 'failed', message: 'Still connecting.' });
    assert.match(markup, /Couldn&#x27;t check what this removes\./);
    assert.match(markup, /role="alert">Still connecting\./);
    assert.match(markup, />Check again</);
    assert.match(markup, /enter check again/);
    assert.doesNotMatch(markup, /Discard|>Rewind conversation</);
    assert.match(markup, /<button[^>]*disabled=""[^>]*>Rewind with code</);
  });

  test('renders conversation-only choices on Codex without file rewind button', () => {
    const markup = renderToStaticMarkup(
      <RewindStrip
        harnessName="Codex"
        supportsFiles={false}
        turnIndex={1}
        totalTurns={2}
        preview={ready()}
        pending={null}
        error="This older thread can't be rewound."
        onCancel={() => undefined}
        onRewindConversation={() => undefined}
        onRewindWithCode={() => undefined}
        onRetryPreview={() => undefined}
      />,
    );
    assert.match(markup, /Files on disk stay untouched/);
    assert.doesNotMatch(markup, /Rewind with code/);
    assert.match(markup, />Rewind conversation</);
    assert.match(markup, /role="alert"/);
  });
});

describe('rewind eligibility and draft restoration helpers', () => {
  test('isRewindEligibleUserItem accepts turn openers and rejects steers, queues, and id-less prompts', () => {
    const base = {
      kind: 'user' as const,
      key: 'k1',
      promptId: 'p1',
      text: 'hi',
      skills: [],
      attachments: [],
      delivery: 'send' as const,
      skippedPrompt: false,
      createdAt: null,
    };
    assert.equal(isRewindEligibleUserItem(base), true);
    assert.equal(isRewindEligibleUserItem({ ...base, delivery: null }), true);
    assert.equal(isRewindEligibleUserItem({ ...base, delivery: 'steer' }), false);
    assert.equal(isRewindEligibleUserItem({ ...base, delivery: 'queue' }), false);
    assert.equal(isRewindEligibleUserItem({ ...base, promptId: null }), false);
  });

  test('appendPromptToDraft preserves existing draft text and deduplicates skills', () => {
    const next = appendPromptToDraft(
      { text: 'existing draft', skills: ['/plan'], attachments: [] },
      {
        kind: 'user',
        key: 'k1',
        promptId: 'p1',
        text: 'rewound prompt',
        skills: ['/plan', '/review'],
        attachments: [],
        delivery: 'send',
        skippedPrompt: false,
        createdAt: null,
      },
    );
    assert.equal(next.text, 'existing draft\n\nrewound prompt');
    assert.deepEqual(next.skills, ['/plan', '/review']);
  });

  test('isRewindConfirmTargetAllowed allows composer (when slash menu closed) and non-interactive targets, rejects slash menu, buttons, and other inputs', () => {
    const fakeEl = (tagName: string, opts: { interactive?: boolean; expanded?: boolean } = {}) =>
      ({
        tagName,
        isContentEditable: false,
        getAttribute: (name: string) =>
          name === 'aria-expanded' && opts.expanded ? 'true' : 'false',
        closest: (selector: string) =>
          opts.interactive && selector.includes(tagName.toLowerCase()) ? ({} as Element) : null,
      }) as unknown as HTMLElement;
    const fakeComposer = fakeEl('TEXTAREA');
    const fakeExpandedComposer = fakeEl('TEXTAREA', { expanded: true });
    const fakeOtherInput = fakeEl('INPUT');
    const fakeButton = fakeEl('BUTTON', { interactive: true });
    const fakePane = fakeEl('SECTION');
    assert.equal(isRewindConfirmTargetAllowed(fakeComposer, fakeComposer), true);
    assert.equal(isRewindConfirmTargetAllowed(fakePane, fakeComposer), true);
    assert.equal(isRewindConfirmTargetAllowed(null, fakeComposer), true);
    assert.equal(isRewindConfirmTargetAllowed(fakeExpandedComposer, fakeExpandedComposer), false);
    assert.equal(isRewindConfirmTargetAllowed(fakeOtherInput, fakeComposer), false);
    assert.equal(isRewindConfirmTargetAllowed(fakeButton, fakeComposer), false);
  });
});
