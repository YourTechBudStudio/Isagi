import { Effect } from 'effect';

import type { OpenBrowserInput, OpenBrowserOutput } from '@isagi/shared/contracts';

import { durableTargetId, type BrowserRejected, type BrowserService } from '../../browser/index.js';
import type { InternalEvents } from '../../platform/events/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import { SurfaceError } from './errors.js';
import type { SurfaceRepository } from './repository.js';

export interface OpenBrowserDependencies {
  readonly repository: SurfaceRepository['Service'];
  readonly browsers: BrowserService['Service'];
  readonly eventBus: InternalEvents['Service'];
}

/**
 * Placement for a durable browser session: commits the `browser_sessions` row and its
 * `surface_panes` binding in one SQLite transaction across all three placements
 * (`new_surface`, `empty_surface`, `split`), so no unplaced `browser_sessions` row can exist.
 *
 * Does not require Chromium to be provisioned or running: opening a pane only persists rows,
 * while attaching a viewer or restarting a target starts Chromium lazily.
 */
export const openBrowser = Effect.fnUntraced(function* (
  deps: OpenBrowserDependencies,
  input: OpenBrowserInput,
): Effect.fn.Return<OpenBrowserOutput, DatabaseError | SurfaceError | BrowserRejected> {
  const { repository, browsers, eventBus } = deps;
  const { worktreeId, placement, initialUrl } = input;

  // Validate and canonicalize `initialUrl` before any DB write so invalid schemes or missing
  // local files fail with `browser_rejected` and leave zero residue.
  const canonicalUrl = initialUrl === null ? null : yield* browsers.validateUserUrl(initialUrl);

  const exists = yield* repository.worktreeExists(worktreeId);
  if (!exists) {
    return yield* new SurfaceError({
      code: 'worktree_not_found',
      message: `Worktree ${worktreeId} was not found.`,
      worktreeId,
    });
  }

  let createdSessionId: number | null = null;
  const initialSession = {
    kind: 'browser_session' as const,
    create: (db: Parameters<BrowserService['Service']['insertInTransaction']>[0]) => {
      const row = browsers.insertInTransaction(db, {
        worktreeId,
        lastUrl: canonicalUrl,
      });
      createdSessionId = row.id;
      return row.id;
    },
  };

  switch (placement.kind) {
    case 'new_surface': {
      const created = yield* repository.createSinglePaneSurface({
        worktreeId,
        titleBase: 'Browser',
        initialSession,
      });
      const browserSessionId = createdSessionId!;
      yield* eventBus.publish({
        type: 'surface_changed',
        payload: { worktreeId, surfaceId: created.surfaceId, change: 'created' },
      });
      yield* eventBus.publish({ type: 'browser_session_changed', browserSessionId });
      return {
        worktreeId,
        surfaceId: created.surfaceId,
        paneId: created.paneId,
        browserSessionId,
        targetId: durableTargetId(browserSessionId),
      } satisfies OpenBrowserOutput;
    }

    case 'empty_surface': {
      const targetSurface = yield* repository.findSurface(placement.surfaceId);
      if (!targetSurface || targetSurface.worktreeId !== worktreeId) {
        return yield* new SurfaceError({
          code: 'surface_not_found',
          message: `Surface ${placement.surfaceId} was not found for worktree ${worktreeId}.`,
          worktreeId,
          surfaceId: placement.surfaceId,
        });
      }
      const started = yield* repository.startSurfacePane({
        surfaceId: placement.surfaceId,
        titleBase: 'Browser',
        initialSession,
      });
      if (started.status !== 'started') {
        return yield* new SurfaceError({
          code: started.status,
          message:
            started.status === 'surface_not_found'
              ? `Surface ${placement.surfaceId} was not found.`
              : `Surface ${placement.surfaceId} already has panes.`,
          worktreeId,
          surfaceId: placement.surfaceId,
        });
      }
      const browserSessionId = createdSessionId!;
      yield* eventBus.publish({
        type: 'surface_changed',
        payload: { worktreeId, surfaceId: started.surfaceId, change: 'layout_changed' },
      });
      yield* eventBus.publish({ type: 'browser_session_changed', browserSessionId });
      return {
        worktreeId,
        surfaceId: started.surfaceId,
        paneId: started.paneId,
        browserSessionId,
        targetId: durableTargetId(browserSessionId),
      } satisfies OpenBrowserOutput;
    }

    case 'split': {
      const sourcePane = yield* repository.findPane(placement.paneId);
      if (!sourcePane) {
        return yield* new SurfaceError({
          code: 'pane_not_found',
          message: `Pane ${placement.paneId} was not found.`,
          worktreeId,
          paneId: placement.paneId,
        });
      }
      const surface = yield* repository.findSurface(sourcePane.surfaceId);
      if (!surface || surface.worktreeId !== worktreeId) {
        return yield* new SurfaceError({
          code: 'pane_not_found',
          message: `Pane ${placement.paneId} was not found for worktree ${worktreeId}.`,
          worktreeId,
          surfaceId: sourcePane.surfaceId,
          paneId: placement.paneId,
        });
      }
      const split = yield* repository.splitSurfacePane({
        surfaceId: surface.id,
        sourcePaneId: placement.paneId,
        titleBase: 'Browser',
        direction: placement.direction,
        initialSession,
      });
      if (!split) {
        return yield* new SurfaceError({
          code: 'pane_not_found',
          message: `Pane ${placement.paneId} was not found on surface ${surface.id}.`,
          worktreeId,
          surfaceId: surface.id,
          paneId: placement.paneId,
        });
      }
      const browserSessionId = createdSessionId!;
      yield* eventBus.publish({
        type: 'surface_changed',
        payload: { worktreeId, surfaceId: split.surfaceId, change: 'layout_changed' },
      });
      yield* eventBus.publish({ type: 'browser_session_changed', browserSessionId });
      return {
        worktreeId,
        surfaceId: split.surfaceId,
        paneId: split.paneId,
        browserSessionId,
        targetId: durableTargetId(browserSessionId),
      } satisfies OpenBrowserOutput;
    }
  }
});
