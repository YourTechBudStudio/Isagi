import { Context, Effect } from 'effect';

import type { RuntimeDrizzleDatabase } from '../platform/persistence/index.js';

export interface ProjectDeletionErasureResult {
  readonly erasedWorkflowRuns: number;
  readonly afterCommit: Effect.Effect<void>;
}

/**
 * Port: another module's rows that must be erased in the same transaction that deletes a project.
 *
 * The workspace owns the transaction that deletes a project; modules above/beside it (workflows
 * and browser) own the SQL that erases their own rows inside that transaction (ADR 0008), plus
 * an infallible post-commit follow-up effect (e.g. closing doomed Chromium windows). The workspace
 * cannot import those modules, so it names this port and the composition root wires the
 * implementation.
 */
export class ProjectDeletionParticipant extends Context.Service<
  ProjectDeletionParticipant,
  {
    /**
     * Runs inside workspace's `deleteProject` transaction (a better-sqlite3 synchronous callback),
     * first, even when no project row matches. Returns the number of workflow runs erased and the
     * post-commit follow-up effect. A throw rolls back the whole delete.
     */
    readonly eraseInTransaction: (
      db: RuntimeDrizzleDatabase,
      projectId: number,
    ) => ProjectDeletionErasureResult;
  }
>()('isagi/runtime/workspace/ProjectDeletionParticipant') {}
