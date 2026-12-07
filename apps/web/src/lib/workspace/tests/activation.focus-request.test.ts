import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import { Effect } from 'effect';
import type { AtomRegistry } from 'effect/reactivity';

import { flush, makeTestRegistry } from '../../state/testing.js';
import {
  activatePane,
  applyFocusRequest,
  paneFocusAllowed,
  reassertActivePaneFocus,
  registerPaneFocusTarget,
} from '../activation.js';
import { cachedWorkspaceData, workspaceAtom } from '../queries.js';
import {
  activePaneBySurfaceAtom,
  activeSurfaceByWorktreeAtom,
  selectionAtom,
  selectWorktree,
} from '../store.js';
import { project, snapshotOf, surface, workspace, worktree } from './test-support.js';

const held = workspace([
  project({
    id: 1,
    name: 'isagi',
    worktrees: [
      {
        ...worktree({ id: 10, projectId: 1, isRoot: true }),
        surfaces: [surface({ id: 21 })],
        activeSurfaceId: 21,
      },
    ],
  }),
  project({
    id: 2,
    name: 'other',
    worktrees: [
      {
        ...worktree({ id: 20, projectId: 2, isRoot: true }),
        surfaces: [surface({ id: 41 }), surface({ id: 42 })],
        activeSurfaceId: 41,
      },
    ],
  }),
]);

const cleanups: (() => void)[] = [];
let registry: AtomRegistry.AtomRegistry;
let focusWrites: unknown[];
let workspaceReads: number;
let answered = held;
/** When set, a workspace read waits for it, so a test can act while the read is in flight. */
let readGate: Promise<void> | null = null;

beforeEach(() => {
  focusWrites = [];
  workspaceReads = 0;
  answered = held;
  readGate = null;
  registry = makeTestRegistry({
    api: {
      fetchWorkspace: () => {
        const read = Effect.sync(() => {
          workspaceReads += 1;
          return snapshotOf(answered);
        });
        const gate = readGate;
        return gate === null ? read : Effect.promise(() => gate).pipe(Effect.andThen(read));
      },
      setWorktreeEnvironmentFocus: (worktreeId, focus) =>
        Effect.sync(() => {
          focusWrites.push({ worktreeId, ...focus });
          return { worktreeId, ...focus };
        }),
    },
  });
  cleanups.push(registry.mount(workspaceAtom));
  assert.ok(cachedWorkspaceData(registry), 'the seeded workspace is held');
  selectWorktree(registry, 1, 10);
});

afterEach(() => {
  for (const cleanup of cleanups.splice(0)) cleanup();
  registry.dispose();
});

describe('focus requests', () => {
  it('select the worktree in its project and activate the named pane, persisting the focus', async () => {
    applyFocusRequest(registry, { worktreeId: 20, surfaceId: 42, paneId: 7 });
    await flush();

    assert.deepEqual(registry.get(selectionAtom), {
      kind: 'worktree',
      projectId: 2,
      worktreeId: 20,
    });
    assert.equal(registry.get(activeSurfaceByWorktreeAtom)[20], 42);
    assert.equal(registry.get(activePaneBySurfaceAtom)[42], 7);
    assert.deepEqual(focusWrites, [{ worktreeId: 20, activeSurfaceId: 42, activePaneId: 7 }]);
  });

  it('read the workspace fresh for a worktree the held one does not list yet', async () => {
    const readsBefore = workspaceReads;
    answered = workspace([
      ...held.projects,
      project({
        id: 3,
        name: 'new',
        worktrees: [
          { ...worktree({ id: 30, projectId: 3, isRoot: true }), surfaces: [surface({ id: 51 })] },
        ],
      }),
    ]);

    applyFocusRequest(registry, { worktreeId: 30, surfaceId: 51, paneId: 8 });
    await flush();

    assert.equal(workspaceReads, readsBefore + 1);
    assert.deepEqual(registry.get(selectionAtom), {
      kind: 'worktree',
      projectId: 3,
      worktreeId: 30,
    });
    assert.equal(registry.get(activePaneBySurfaceAtom)[51], 8);
  });

  it('keep keyboard focus out of the requested pane until the user activates one', async () => {
    let focused = 0;
    cleanups.push(
      registerPaneFocusTarget(registry, { surfaceId: 42, paneId: 7, focus: () => (focused += 1) }),
    );

    applyFocusRequest(registry, { worktreeId: 20, surfaceId: 42, paneId: 7 });
    await flush();

    assert.equal(registry.get(activePaneBySurfaceAtom)[42], 7);
    assert.equal(paneFocusAllowed(registry), false);
    assert.equal(focused, 0);

    // What the requested pane's terminal or Fluidcast player does once it renders as the active pane.
    reassertActivePaneFocus(registry);
    assert.equal(paneFocusAllowed(registry), false);
    assert.equal(focused, 0);

    activatePane(registry, { worktreeId: 20, surfaceId: 42, paneId: 7 });
    assert.equal(paneFocusAllowed(registry), true);
    assert.equal(focused, 1);
  });

  it('drop a fresh-read request when the user changed the selection meanwhile', async () => {
    answered = workspace([
      ...held.projects,
      project({
        id: 3,
        name: 'new',
        worktrees: [
          { ...worktree({ id: 30, projectId: 3, isRoot: true }), surfaces: [surface({ id: 51 })] },
        ],
      }),
    ]);

    let finishRead = () => {};
    readGate = new Promise((resolve) => (finishRead = resolve));

    applyFocusRequest(registry, { worktreeId: 30, surfaceId: 51, paneId: 8 });
    selectWorktree(registry, 2, 20);
    finishRead();
    await flush();

    assert.deepEqual(registry.get(selectionAtom), {
      kind: 'worktree',
      projectId: 2,
      worktreeId: 20,
    });
    assert.deepEqual(focusWrites, []);
  });

  it('drop a request for a worktree that no read lists', async () => {
    applyFocusRequest(registry, { worktreeId: 99, surfaceId: 1, paneId: null });
    await flush();

    assert.deepEqual(registry.get(selectionAtom), {
      kind: 'worktree',
      projectId: 1,
      worktreeId: 10,
    });
    assert.deepEqual(focusWrites, []);
  });
});
