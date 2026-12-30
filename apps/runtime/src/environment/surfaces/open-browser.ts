import { Effect } from 'effect';

import type { BrowserTargetId, OpenBrowserInput, OpenBrowserOutput } from '@isagi/shared/contracts';

import {
  durableTargetId,
  type BrowserRejected,
  type BrowserService,
  type BrowserSessionRow,
} from '../../browser/index.js';
import { describeOperationalCause } from '../../platform/diagnostics/index.js';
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

export interface OpenBrowserPopupInput {
  readonly worktreeId: number;
  readonly ephemeralTargetId: BrowserTargetId;
  readonly url: string | null;
  readonly title: string | null;
}

/**
 * Turns a ready pending popup into a durable single-pane surface (always titled `'Browser'`),
 * rebinding the live ephemeral target in place. If the worktree is gone or the popup already
 * closed/expired before rebind, cleans up so zero targets, rows, or surfaces leak.
 */
export const openBrowserPopup = Effect.fnUntraced(function* (
  deps: OpenBrowserDependencies & {
    readonly deleteSurface: (surfaceId: number) => Effect.Effect<unknown, unknown>;
  },
  input: OpenBrowserPopupInput,
): Effect.fn.Return<OpenBrowserOutput | null, DatabaseError | SurfaceError> {
  const { repository, browsers, eventBus, deleteSurface } = deps;
  const { worktreeId, ephemeralTargetId, url, title } = input;

  const exists = yield* repository.worktreeExists(worktreeId);
  if (!exists) {
    yield* browsers.closeEphemeral(ephemeralTargetId).pipe(Effect.ignore);
    return null;
  }

  let createdRow: BrowserSessionRow | null = null;
  const created = yield* repository
    .createSinglePaneSurface({
      worktreeId,
      titleBase: 'Browser',
      initialSession: {
        kind: 'browser_session',
        create: (db) => {
          const row = browsers.insertInTransaction(db, {
            worktreeId,
            lastUrl: url,
            title,
          });
          createdRow = row;
          return row.id;
        },
      },
    })
    .pipe(
      Effect.catchTag('SurfaceError', (err) => {
        if (err.code === 'worktree_not_found') {
          return browsers.closeEphemeral(ephemeralTargetId).pipe(Effect.ignore, Effect.as(null));
        }
        return Effect.fail(err);
      }),
    );

  if (!created || !createdRow) {
    return null;
  }
  const row: BrowserSessionRow = createdRow;

  const { rebound } = yield* browsers.rebindEphemeralToDurable(ephemeralTargetId, row);
  if (!rebound) {
    // Popup closed or expired before the surface committed: remove the just-created surface so
    // no orphan surface or browser_sessions row remains.
    yield* deleteSurface(created.surfaceId).pipe(
      Effect.catch((error) =>
        Effect.logWarning('Failed to delete orphan popup surface after failed rebind').pipe(
          Effect.annotateLogs({
            surfaceId: created.surfaceId,
            cause: describeOperationalCause(error),
          }),
        ),
      ),
    );
    return null;
  }

  yield* eventBus.publish({
    type: 'surface_changed',
    payload: { worktreeId, surfaceId: created.surfaceId, change: 'created' },
  });
  yield* eventBus.publish({ type: 'browser_session_changed', browserSessionId: row.id });
  yield* browsers.announcePopupOpened(row.id, {
    worktreeId,
    surfaceId: created.surfaceId,
    paneId: created.paneId,
  });

  return {
    worktreeId,
    surfaceId: created.surfaceId,
    paneId: created.paneId,
    browserSessionId: row.id,
    targetId: durableTargetId(row.id),
  } satisfies OpenBrowserOutput;
});
