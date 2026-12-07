import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Result } from 'effect';

import { tapInternalEvents } from '../../../platform/events/testing.js';
import { SurfaceError, SurfaceService } from '../../index.js';
import { insertWorktree, testLayer } from '../../testing.js';

test('a focus request publishes the surface, its worktree and the pane, and writes no focus', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-focus-request-'));
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const first = yield* surfaces.createSinglePaneSurface({
          worktreeId,
          titleBase: 'One',
        });
        const second = yield* surfaces.createSinglePaneSurface({
          worktreeId,
          titleBase: 'Two',
        });
        yield* surfaces.setWorktreeEnvironmentFocus({
          worktreeId,
          focus: {
            activeSurfaceId: second.surfaceId,
            activePaneId: second.paneId,
          },
        });
        const subscription = yield* tapInternalEvents(['focus_requested']);

        const surfaceOnly = yield* surfaces.requestFocus({
          surfaceId: first.surfaceId,
        });
        const surfaceEvent = yield* subscription.take;
        const withPane = yield* surfaces.requestFocus({
          surfaceId: first.surfaceId,
          paneId: first.paneId,
        });
        const paneEvent = yield* subscription.take;
        yield* subscription.unsubscribe;
        const focus = (yield* surfaces.listEnvironmentFocusStates).find(
          (state) => state.worktreeId === worktreeId,
        );
        return {
          worktreeId,
          first,
          second,
          surfaceOnly,
          surfaceEvent,
          withPane,
          paneEvent,
          focus,
        };
      }).pipe(Effect.scoped, Effect.provide(testLayer(dataRoot))),
    );

    const surfaceOnly = {
      worktreeId: output.worktreeId,
      surfaceId: output.first.surfaceId,
      paneId: null,
    };
    assert.deepEqual(output.surfaceOnly, surfaceOnly);
    assert.deepEqual(output.surfaceEvent, {
      type: 'focus_requested',
      payload: surfaceOnly,
    });
    const withPane = { ...surfaceOnly, paneId: output.first.paneId };
    assert.deepEqual(output.withPane, withPane);
    assert.deepEqual(output.paneEvent, {
      type: 'focus_requested',
      payload: withPane,
    });
    // The app persists focus when it applies the request; the request itself leaves it alone.
    assert.equal(output.focus?.activeSurfaceId, output.second.surfaceId);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('a focus request refuses an unknown surface and a pane from another surface', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-focus-request-refused-'));
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const first = yield* surfaces.createSinglePaneSurface({
          worktreeId,
          titleBase: 'One',
        });
        const second = yield* surfaces.createSinglePaneSurface({
          worktreeId,
          titleBase: 'Two',
        });
        const missingSurface = yield* surfaces.requestFocus({ surfaceId: 999 }).pipe(Effect.result);
        const foreignPane = yield* surfaces
          .requestFocus({ surfaceId: first.surfaceId, paneId: second.paneId })
          .pipe(Effect.result);
        return { missingSurface, foreignPane };
      }).pipe(Effect.provide(testLayer(dataRoot))),
    );

    assert.ok(Result.isFailure(output.missingSurface));
    assert.ok(output.missingSurface.failure instanceof SurfaceError);
    assert.equal(output.missingSurface.failure.code, 'surface_not_found');
    assert.ok(Result.isFailure(output.foreignPane));
    assert.ok(output.foreignPane.failure instanceof SurfaceError);
    assert.equal(output.foreignPane.failure.code, 'pane_not_found');
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
