import assert from 'node:assert/strict';
import test from 'node:test';

import { branchLabel } from './selectors.js';
import type { Worktree } from './types.js';

/**
 * The status strip's tag is the one place a Git ref reaches the screen, and it
 * refuses to format one without being told the project's kind.
 */

test('a folder environment is given no branch label to render', () => {
  assert.equal(branchLabel(worktree({ branch: null, head: null }), 'folder'), null);
  // Even if a folder row somehow carried Git facts, its kind still decides.
  assert.equal(branchLabel(worktree({ branch: 'main', head: 'abc1234' }), 'folder'), null);
});

test('a Git environment still names its branch, its short head, or detached', () => {
  assert.equal(branchLabel(worktree({ branch: 'feat/folders' }), 'git'), 'feat/folders');
  assert.equal(branchLabel(worktree({ branch: null, head: '9f2c1abcdef' }), 'git'), '9f2c1ab');
  // A genuinely detached Git worktree with no head to shorten: the one place the
  // word survives, and the distinction the whole change turns on.
  assert.equal(branchLabel(worktree({ branch: null, head: null }), 'git'), 'detached');
});

function worktree(input: {
  readonly branch?: string | null;
  readonly head?: string | null;
}): Worktree {
  return {
    id: 1,
    projectId: 1,
    title: 'folder',
    path: '/repo/notes',
    branch: input.branch ?? null,
    head: input.head ?? null,
    isRoot: true,
    attention: 'idle',
    parked: false,
    surfaces: [],
    activeSurfaceId: null,
  };
}
