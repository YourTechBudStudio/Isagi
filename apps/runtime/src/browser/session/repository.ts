import { eq, inArray } from 'drizzle-orm';
import { Context, Effect, Layer } from 'effect';

import {
  RuntimeDatabase,
  type DatabaseError,
  type RuntimeDrizzleDatabase,
} from '../../platform/persistence/index.js';
import { worktrees } from '../../projects/tables.js';
import { browserSessions } from '../tables.js';
import type { BrowserSessionRow } from '../types.js';
import { browserSessionRow } from './row-mapper.js';

export interface InsertBrowserSessionInput {
  readonly worktreeId: number;
  readonly lastUrl: string | null;
  readonly title?: string | null | undefined;
  readonly profileId?: string | undefined;
  readonly originArtifactKey?: string | null | undefined;
}

export interface UpdateBrowserNavigationPatch {
  readonly lastUrl?: string | null | undefined;
  readonly title?: string | null | undefined;
}

export interface BrowserRepositoryShape {
  readonly findById: (id: number) => Effect.Effect<BrowserSessionRow | null, DatabaseError>;
  /**
   * Synchronous insert inside an existing SQLite transaction owned by `SurfaceRepository`
   * so the `browser_sessions` row and its `surface_panes` row commit atomically.
   */
  readonly insertInTransaction: (
    db: RuntimeDrizzleDatabase,
    input: InsertBrowserSessionInput,
  ) => BrowserSessionRow;
  readonly updateNavigation: (
    id: number,
    patch: UpdateBrowserNavigationPatch,
  ) => Effect.Effect<boolean, DatabaseError>;
  /**
   * Synchronous transactional deletion helpers returning the deleted `browser_sessions.id`s
   * so post-commit follow-ups close only those targets' windows.
   */
  readonly deleteByIdsInTransaction: (
    db: RuntimeDrizzleDatabase,
    ids: readonly number[],
  ) => number[];
  readonly deleteByWorktreeIdsInTransaction: (
    db: RuntimeDrizzleDatabase,
    worktreeIds: readonly number[],
  ) => number[];
  readonly deleteByProjectIdInTransaction: (
    db: RuntimeDrizzleDatabase,
    projectId: number,
  ) => number[];
}

function nowIso(): string {
  return new Date().toISOString();
}

export function insertBrowserSessionInTransaction(
  db: RuntimeDrizzleDatabase,
  input: InsertBrowserSessionInput,
): BrowserSessionRow {
  const now = nowIso();
  const row = db
    .insert(browserSessions)
    .values({
      worktreeId: input.worktreeId,
      lastUrl: input.lastUrl,
      title: input.title ?? null,
      profileId: input.profileId ?? 'default',
      originArtifactKey: input.originArtifactKey ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning()
    .get();
  return browserSessionRow(row);
}

export function deleteBrowserSessionsByIdsInTransaction(
  db: RuntimeDrizzleDatabase,
  ids: readonly number[],
): number[] {
  if (ids.length === 0) return [];
  const uniqueIds = [...new Set(ids)];
  return db
    .delete(browserSessions)
    .where(inArray(browserSessions.id, uniqueIds))
    .returning({ id: browserSessions.id })
    .all()
    .map((row) => row.id);
}

export function deleteBrowserSessionsByWorktreeIdsInTransaction(
  db: RuntimeDrizzleDatabase,
  worktreeIds: readonly number[],
): number[] {
  if (worktreeIds.length === 0) return [];
  const uniqueIds = [...new Set(worktreeIds)];
  return db
    .delete(browserSessions)
    .where(inArray(browserSessions.worktreeId, uniqueIds))
    .returning({ id: browserSessions.id })
    .all()
    .map((row) => row.id);
}

export function deleteBrowserSessionsByProjectIdInTransaction(
  db: RuntimeDrizzleDatabase,
  projectId: number,
): number[] {
  const projectWorktrees = db
    .select({ id: worktrees.id })
    .from(worktrees)
    .where(eq(worktrees.projectId, projectId))
    .all()
    .map((row) => row.id);
  return deleteBrowserSessionsByWorktreeIdsInTransaction(db, projectWorktrees);
}

const make = Effect.gen(function* () {
  const database = yield* RuntimeDatabase;

  return BrowserRepository.of({
    findById: (id) =>
      database.use('find_browser_session', (db) => {
        const row = db.select().from(browserSessions).where(eq(browserSessions.id, id)).get();
        return row ? browserSessionRow(row) : null;
      }),
    insertInTransaction: insertBrowserSessionInTransaction,
    updateNavigation: (id, patch) =>
      database.use('update_browser_session_navigation', (db) => {
        const updates: Partial<typeof browserSessions.$inferInsert> = {
          updatedAt: nowIso(),
        };
        if (patch.lastUrl !== undefined) updates.lastUrl = patch.lastUrl;
        if (patch.title !== undefined) updates.title = patch.title;
        const updated = db
          .update(browserSessions)
          .set(updates)
          .where(eq(browserSessions.id, id))
          .returning({ id: browserSessions.id })
          .all();
        return updated.length > 0;
      }),
    deleteByIdsInTransaction: deleteBrowserSessionsByIdsInTransaction,
    deleteByWorktreeIdsInTransaction: deleteBrowserSessionsByWorktreeIdsInTransaction,
    deleteByProjectIdInTransaction: deleteBrowserSessionsByProjectIdInTransaction,
  });
});

export class BrowserRepository extends Context.Service<BrowserRepository, BrowserRepositoryShape>()(
  'isagi/runtime/browser/BrowserRepository',
) {
  static readonly layer = Layer.effect(BrowserRepository, make);
}
