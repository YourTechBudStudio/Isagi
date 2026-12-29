import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { TranscriptItem } from '../../lib/chat/transcript.js';
import {
  rewindEnterAction,
  rewindPreviewView,
  type RewindPreviewState,
  userItemIndex,
} from './rewind-extent.js';

type UserItem = Extract<TranscriptItem, { readonly kind: 'user' }>;

const user = (promptId: string | null, delivery: UserItem['delivery'] = null): UserItem => ({
  kind: 'user',
  key: promptId ?? 'no-id',
  promptId,
  text: promptId ?? '',
  skills: [],
  attachments: [],
  delivery,
  skippedPrompt: false,
  createdAt: null,
});

const items: readonly TranscriptItem[] = [
  user(null),
  user('answered'),
  user('steered', 'steer'),
  user('unanswered'),
  user('target'),
  user('later'),
];

const answered = (firstRemovedPromptId: string, targetPromptId = 'target'): RewindPreviewState => ({
  status: 'ready',
  targetPromptId,
  output: { canRewind: true, firstRemovedPromptId, filesStatus: 'unsupported', files: null },
});

describe('rewindPreviewView', () => {
  test('counts what goes from the prompt the runtime named', () => {
    const extents = [
      ['target', 2, 0],
      ['unanswered', 3, 1],
      // A steer is no turn of its own, but it is a prompt that goes.
      ['steered', 3, 2],
    ] as const;
    for (const [first, discardedTurns, promptsBeforeTarget] of extents) {
      const view = rewindPreviewView(items, 'target', answered(first));
      assert.deepEqual(view, {
        status: 'ready',
        firstRemovedPromptId: first,
        discardedTurns,
        promptsBeforeTarget,
        filesStatus: 'unsupported',
        files: null,
      });
      assert.equal(rewindEnterAction(view), 'confirm');
    }
  });

  test('stays loading, and unconfirmable, until this target has an answer', () => {
    for (const preview of [
      null,
      { status: 'loading', targetPromptId: 'target' } as const,
      answered('later', 'later'),
    ]) {
      const view = rewindPreviewView(items, 'target', preview);
      assert.deepEqual(view, { status: 'loading' });
      assert.equal(rewindEnterAction(view), null);
    }
  });

  test('a failed check or a prompt this chat cannot place leaves only another check', () => {
    const failed = rewindPreviewView(items, 'target', {
      status: 'failed',
      targetPromptId: 'target',
      message: 'Busy.',
    });
    assert.deepEqual(failed, { status: 'failed', message: 'Busy.' });
    for (const view of [
      failed,
      rewindPreviewView(items, 'target', answered('unknown')),
      rewindPreviewView(items, 'target', answered('later')),
    ]) {
      assert.equal(view.status, 'failed');
      assert.equal(rewindEnterAction(view), 'retry');
    }
  });

  test('no prompt ID never matches a message that has none', () => {
    assert.equal(userItemIndex(items, null), -1);
  });
});
