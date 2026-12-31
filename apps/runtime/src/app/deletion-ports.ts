import { and, eq, inArray, isNotNull } from 'drizzle-orm';
import { Effect, Layer } from 'effect';

import { BrowserService } from '../browser/index.js';
import { EnvironmentDeletionParticipant, type DoomedEnvironment } from '../environment/index.js';
import { surfacePanes } from '../environment/tables.js';
import { RuntimeDatabase, type RuntimeDrizzleDatabase } from '../platform/persistence/index.js';
import { WorkflowEnvironmentDeletion, WorkflowProjectErasure } from '../workflows/index.js';
import { ProjectDeletionParticipant } from '../workspace/index.js';

function doomedBrowserSessionIds(db: RuntimeDrizzleDatabase, doomed: DoomedEnvironment): number[] {
  if (doomed.kind === 'panes') {
    if (doomed.paneIds.length === 0) return [];
    return db
      .select({ sessionId: surfacePanes.sessionId })
      .from(surfacePanes)
      .where(
        and(
          eq(surfacePanes.surfaceId, doomed.surfaceId),
          inArray(surfacePanes.id, [...doomed.paneIds]),
          eq(surfacePanes.sessionKind, 'browser_session'),
          isNotNull(surfacePanes.sessionId),
        ),
      )
      .all()
      .flatMap((row) => (row.sessionId === null ? [] : [row.sessionId]));
  }
  if (doomed.kind === 'surface') {
    return db
      .select({ sessionId: surfacePanes.sessionId })
      .from(surfacePanes)
      .where(
        and(
          eq(surfacePanes.surfaceId, doomed.surfaceId),
          eq(surfacePanes.sessionKind, 'browser_session'),
          isNotNull(surfacePanes.sessionId),
        ),
      )
      .all()
      .flatMap((row) => (row.sessionId === null ? [] : [row.sessionId]));
  }
  return [];
}

/**
 * Composition-root composite `EnvironmentDeletionParticipant` (ADR 0008, D2).
 *
 * Lives in `app/` above `environment/`, `workflows/`, and `browser/` so `browser/` never imports
 * `environment/` and `environment/` never imports `workflows/` or `browser/`. Resolves doomed
 * `browser_session` IDs inside the deleting transaction, deletes rows before cascades, and
 * combines post-commit follow-ups.
 */
export const CompositeEnvironmentDeletion = Layer.effect(
  EnvironmentDeletionParticipant,
  Effect.gen(function* () {
    const database = yield* RuntimeDatabase;
    const workflows = yield* EnvironmentDeletionParticipant;
    const browser = yield* BrowserService;

    const endInTransaction = (
      db: RuntimeDrizzleDatabase,
      doomed: DoomedEnvironment,
    ): Effect.Effect<void> => {
      if (doomed.kind === 'panes') {
        const sessionIds = doomedBrowserSessionIds(db, doomed);
        return browser.deleteSessionsInTransaction(db, sessionIds);
      }
      if (doomed.kind === 'surface') {
        const sessionIds = doomedBrowserSessionIds(db, doomed);
        const browserFollowUp = browser.deleteSessionsInTransaction(db, sessionIds);
        const workflowFollowUp = workflows.endInTransaction(db, doomed);
        return Effect.andThen(workflowFollowUp, browserFollowUp);
      }
      const browserFollowUp = browser.deleteWorktreeSessionsInTransaction(db, doomed.worktreeIds);
      const workflowFollowUp = workflows.endInTransaction(db, doomed);
      return Effect.andThen(workflowFollowUp, browserFollowUp);
    };

    return EnvironmentDeletionParticipant.of({
      endInTransaction,
      endBeforeTeardown: (doomed) =>
        // `endBeforeTeardown` runs before worktree process teardown (e.g. PTYs) and must end
        // workflows before they observe dead PTYs; browser sessions are erased in `endInTransaction`
        // when the rows actually go, so a refused/failed checkout removal never drops browser rows.
        doomed.kind === 'worktrees'
          ? workflows.endBeforeTeardown(doomed)
          : database
              .transaction('composite_end_before_teardown', (db) => endInTransaction(db, doomed))
              .pipe(Effect.flatten),
    });
  }),
).pipe(Layer.provide(WorkflowEnvironmentDeletion));

/**
 * Composition-root composite `ProjectDeletionParticipant` (ADR 0008, D2).
 *
 * Combines `WorkflowProjectErasure` and `BrowserService.deleteProjectSessionsInTransaction`
 * into one unified project-deletion path.
 */
export const CompositeProjectDeletion = Layer.effect(
  ProjectDeletionParticipant,
  Effect.gen(function* () {
    const workflows = yield* ProjectDeletionParticipant;
    const browser = yield* BrowserService;

    return ProjectDeletionParticipant.of({
      eraseInTransaction: (db, projectId) => {
        const workflowResult = workflows.eraseInTransaction(db, projectId);
        const browserAfterCommit = browser.deleteProjectSessionsInTransaction(db, projectId);
        return {
          erasedWorkflowRuns: workflowResult.erasedWorkflowRuns,
          afterCommit: Effect.andThen(workflowResult.afterCommit, browserAfterCommit),
        };
      },
    });
  }),
).pipe(Layer.provide(WorkflowProjectErasure));
