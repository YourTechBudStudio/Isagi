import { and, eq, getTableColumns, inArray, isNotNull } from 'drizzle-orm';
import { Context, Data, Effect, Layer } from 'effect';

import type {
  AgentHarness,
  DurableSessionInventory,
  PaneSessionKind,
  SurfaceLayoutNode,
  SurfaceOrderRejectionReason,
  SurfacePaneSummary,
} from '@isagi/shared/contracts';

import { browserSessionRow, type BrowserSessionRow } from '../../browser/index.js';
import { browserSessions } from '../../browser/tables.js';
import { editorContextRow, type EditorContextRow } from '../../editor/index.js';
import { editorContexts } from '../../editor/tables.js';
import { AgentObservations } from '../../harnesses/index.js';
import {
  DatabaseError,
  RuntimeDatabase,
  compactedRankChanges,
  moveBefore,
  type RuntimeDrizzleDatabase,
} from '../../platform/persistence/index.js';
import { worktrees } from '../../projects/tables.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { listDurableSessionInventory } from '../sessions/inventory.js';
import { agentSessionRow, terminalSessionRow } from '../sessions/row-mappers.js';
import type { AgentSessionRow, PaneSessionBinding, TerminalSessionRow } from '../sessions/types.js';
import {
  agentSessions,
  surfacePanes,
  terminalSessions,
  worktreeEnvironmentStates,
  worktreeSurfaces,
} from '../tables.js';
import { planSurfacePaneDelete } from './delete-plan.js';
import { SurfaceError } from './errors.js';
import {
  decodeSurfaceLayout,
  encodeSurfaceLayout,
  insertPaneIntoLayout,
  layoutContainsPane,
  leafForPane,
} from './layout.js';
import { focusRow, paneRow, surfaceMetadataRow, surfaceRow } from './row-mappers.js';
import type {
  CreateEmptySurfaceInput,
  CreateEmptySurfaceOutput,
  CreateSinglePaneSurfaceInput,
  CreateSinglePaneSurfaceOutput,
  DeletePaneRowsOutput,
  DeleteSurfaceRowsOutput,
  EnvironmentFocusRow,
  RenameSurfaceOutput,
  SetSurfaceLayoutOutput,
  SurfaceDeleteTarget,
  SurfaceMetadataRow,
  SurfacePaneRow,
  SurfaceRow,
  SplitSurfacePaneInput,
  SplitSurfacePaneOutput,
  StartSurfacePaneInput,
  StartSurfacePaneResult,
} from './types.js';

export type PaneSessionClaimResult =
  | 'claimed'
  | 'pane_missing'
  | 'session_missing'
  | 'pane_occupied_by_browser';

/**
 * An expected refusal is a result, never a thrown error: `database.transaction` turns a throw into a `DatabaseError`,
 * which would report it as a runtime fault. The service turns the reason into a `SurfaceOrderError`.
 */
export type SurfaceOrderMoveResult =
  | { readonly status: 'moved' }
  | { readonly status: 'rejected'; readonly reason: SurfaceOrderRejectionReason };

/**
 * Why a transactional placement was refused. All three mean a caller reached
 * this seam with a durable entity it had no business binding here, which the
 * per-worktree editor lock plus a placement check before the call makes
 * unreachable — so it is an integrity defect, never a user-facing error.
 *
 * `foreign_worktree` is the one worth spelling out: binding another worktree's
 * editor context onto this surface would let a surface in one worktree project
 * and later operate on a different worktree's durable editor.
 */
export type InitialSessionRejectionReason = 'missing' | 'foreign_worktree' | 'already_placed';

/**
 * Raised through the transaction's `abort`, so the rollback leaves nothing behind, and then turned into a defect by
 * the repository method: no caller handles it (see `InitialSessionRejectionReason`).
 */
export class SurfaceRepositoryInitialSessionRejected extends Data.TaggedError(
  'SurfaceRepositoryInitialSessionRejected',
)<{
  readonly worktreeId: number;
  readonly sessionId: number | null;
  readonly reason: InitialSessionRejectionReason;
  readonly message: string;
}> {}

function initialSessionRejected(
  worktreeId: number,
  sessionId: number | null,
  reason: InitialSessionRejectionReason,
) {
  return new SurfaceRepositoryInitialSessionRejected({
    worktreeId,
    sessionId,
    reason,
    message: `Editor context ${sessionId ?? 'unknown'} cannot be placed in worktree ${worktreeId}: ${reason}.`,
  });
}

/** The worktree a creating transaction found missing; the same refusal the service's own checks raise. */
function worktreeMissing(worktreeId: number) {
  return new SurfaceError({
    code: 'worktree_not_found',
    message: `Worktree ${worktreeId} was not found.`,
    worktreeId,
  });
}

const make = Effect.gen(function* () {
  const database = yield* RuntimeDatabase;
  const observations = yield* AgentObservations;
  const ptyColumns = getTableColumns(ptyProcesses);

  return SurfaceRepository.of({
    worktreeExists: (worktreeId) =>
      database.use('surface_worktree_exists', (db) =>
        Boolean(
          db.select({ id: worktrees.id }).from(worktrees).where(eq(worktrees.id, worktreeId)).get(),
        ),
      ),
    listDurableSessions: listDurableSessionInventory(database),
    findSurface: (surfaceId) =>
      database.use('find_surface', (db) => {
        const row = db
          .select()
          .from(worktreeSurfaces)
          .where(eq(worktreeSurfaces.id, surfaceId))
          .get();
        return row ? surfaceRow(row) : null;
      }),
    findPane: (paneId) =>
      database.use('find_surface_pane', (db) => {
        const row = db.select().from(surfacePanes).where(eq(surfacePanes.id, paneId)).get();
        return row ? paneRow(row) : null;
      }),
    findWorktreePath: (worktreeId) =>
      database.use('find_surface_worktree_path', (db) => {
        const row = db
          .select({ path: worktrees.path })
          .from(worktrees)
          .where(eq(worktrees.id, worktreeId))
          .get();
        return row?.path ?? null;
      }),
    findEnvironmentFocus: (worktreeId) =>
      database.use('find_worktree_environment_focus', (db) => {
        const row = db
          .select()
          .from(worktreeEnvironmentStates)
          .where(eq(worktreeEnvironmentStates.worktreeId, worktreeId))
          .get();
        return row ? focusRow(row) : null;
      }),
    listWorkspaceSurfaceMetadata: listWorkspaceSurfaceMetadata(database),
    listEnvironmentFocusStates: database.use('list_worktree_environment_focus_states', (db) =>
      db.select().from(worktreeEnvironmentStates).all().map(focusRow),
    ),
    listPanesForSurface: (surfaceId) =>
      database.use('list_surface_panes', (db) =>
        db
          .select()
          .from(surfacePanes)
          .where(eq(surfacePanes.surfaceId, surfaceId))
          .orderBy(surfacePanes.sortOrder, surfacePanes.id)
          .all()
          .map(paneRow),
      ),
    listAgentSessionsForPanes: (paneIds) =>
      listAgentSessionsForPanes(observations.view, database, ptyColumns, paneIds),
    listTerminalSessionsForPanes: (paneIds) =>
      listTerminalSessionsForPanes(database, ptyColumns, paneIds),
    listEditorContextsForPanes: (paneIds) =>
      listEditorContextsForPanes(database, ptyColumns, paneIds),
    listBrowserSessionsForPanes: (paneIds) => listBrowserSessionsForPanes(database, paneIds),
    listPlacedBrowserSessions: (worktreeId) => listPlacedBrowserSessions(database, worktreeId),
    findBrowserSessionPlacement: (browserSessionId) =>
      findBrowserSessionPlacement(database, browserSessionId),
    listPaneSessionBindings: listPaneSessionBindings(database),
    listSessionsBoundTo: (panes) =>
      listSessionsBoundTo(observations.view, database, ptyColumns, panes),
    findPaneForSession: (input) =>
      database.use('find_pane_for_session', (db) => {
        const row = db
          .select({
            worktreeId: worktreeSurfaces.worktreeId,
            surfaceId: surfacePanes.surfaceId,
            paneId: surfacePanes.id,
          })
          .from(surfacePanes)
          .innerJoin(worktreeSurfaces, eq(surfacePanes.surfaceId, worktreeSurfaces.id))
          .where(
            and(
              eq(surfacePanes.sessionKind, input.sessionKind),
              eq(surfacePanes.sessionId, input.sessionId),
            ),
          )
          .get();
        return row ?? null;
      }),
    findSurfaceDeleteTarget: Effect.fn('SurfaceRepository.findSurfaceDeleteTarget')(
      function* (surfaceId) {
        const surface = yield* database.use('find_surface_delete_target_surface', (db) => {
          const row = db
            .select()
            .from(worktreeSurfaces)
            .where(eq(worktreeSurfaces.id, surfaceId))
            .get();
          return row ? surfaceRow(row) : null;
        });
        if (!surface) return null;
        const panes = yield* database.use('find_surface_delete_target_panes', (db) =>
          db
            .select()
            .from(surfacePanes)
            .where(eq(surfacePanes.surfaceId, surfaceId))
            .orderBy(surfacePanes.sortOrder, surfacePanes.id)
            .all()
            .map(paneRow),
        );
        return deleteTarget(surface, panes);
      },
    ),
    renameSurface: (input) =>
      database.use('rename_surface', (db) => {
        db.update(worktreeSurfaces)
          .set({ title: input.title, updatedAt: timestamp() })
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .run();
        return { surfaceId: input.surfaceId, title: input.title };
      }),
    deleteSurface: (surfaceId, inTransaction) =>
      database.transaction('delete_surface', (db) => {
        inTransaction(db);
        const deletedPanes = db
          .select()
          .from(surfacePanes)
          .where(eq(surfacePanes.surfaceId, surfaceId))
          .all()
          .map(paneRow);
        const deleted = db
          .delete(worktreeSurfaces)
          .where(eq(worktreeSurfaces.id, surfaceId))
          .returning({ id: worktreeSurfaces.id })
          .all();
        return deleted.length === 0
          ? { deletedSurfaceId: null, deletedPanes: [] }
          : { deletedSurfaceId: surfaceId, deletedPanes };
      }),
    deleteSurfacePane: (input) =>
      database.transaction('delete_surface_pane', (db) => {
        const surface = db
          .select()
          .from(worktreeSurfaces)
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .get();
        if (!surface) return { deletedPanes: [] };
        const panes = db
          .select()
          .from(surfacePanes)
          .where(eq(surfacePanes.surfaceId, input.surfaceId))
          .all()
          .map(paneRow);
        if (
          input.ifAgentSessionId !== undefined &&
          !holdsAgentSession(panes, input.paneId, input.ifAgentSessionId)
        )
          return { deletedPanes: [] };
        const plan = planSurfacePaneDelete(deleteTarget(surfaceRow(surface), panes), input.paneId);
        if (plan.deletedPaneIds.length === 0) return { deletedPanes: [] };
        input.inTransaction?.(db, plan.deletedPaneIds);
        db.delete(surfacePanes)
          .where(
            and(
              inArray(surfacePanes.id, [...plan.deletedPaneIds]),
              eq(surfacePanes.surfaceId, input.surfaceId),
            ),
          )
          .run();
        db.update(worktreeSurfaces)
          .set({ layoutJson: encodeSurfaceLayout(plan.nextLayout), updatedAt: timestamp() })
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .run();
        return {
          deletedPanes: panes.filter((pane) => plan.deletedPaneIds.includes(pane.id)),
        };
      }),
    createSinglePaneSurface: (input) =>
      database
        .transaction(
          'create_single_pane_surface',
          (db, abort: (error: SurfaceError | SurfaceRepositoryInitialSessionRejected) => never) => {
            const worktree = db
              .select()
              .from(worktrees)
              .where(eq(worktrees.id, input.worktreeId))
              .get();
            if (!worktree) return abort(worktreeMissing(input.worktreeId));
            let resolvedInitial:
              | { readonly kind: 'editor_context' | 'browser_session'; readonly sessionId: number }
              | undefined;
            if (input.initialSession?.kind === 'editor_context') {
              const rejection = rejectInitialSession(db, input.worktreeId, input.initialSession);
              // Checked before anything is inserted, and aborted rather than thrown, so a rejection leaves no surface,
              // pane, layout, or focus residue behind and is never laundered into a `DatabaseError`.
              if (rejection)
                return abort(
                  initialSessionRejected(
                    input.worktreeId,
                    input.initialSession.sessionId,
                    rejection,
                  ),
                );
              resolvedInitial = input.initialSession;
            } else if (input.initialSession?.kind === 'browser_session') {
              resolvedInitial = {
                kind: 'browser_session',
                sessionId: input.initialSession.create(db),
              };
            }
            const surface = insertEmptySurfaceRow(db, input);
            const paneId = insertRootPaneRows(db, {
              surfaceId: surface.surfaceId,
              title: surface.title,
              initialSession: resolvedInitial,
            });
            return { ...surface, paneId, cwd: worktree.path };
          },
        )
        .pipe(
          // An integrity defect, never a failure a caller handles: see `InitialSessionRejectionReason`.
          Effect.catchTag('SurfaceRepositoryInitialSessionRejected', (rejected) =>
            Effect.die(rejected),
          ),
        ),
    createEmptySurface: (input) =>
      database.transaction('create_empty_surface', (db, abort: (error: SurfaceError) => never) => {
        const worktree = db
          .select({ id: worktrees.id })
          .from(worktrees)
          .where(eq(worktrees.id, input.worktreeId))
          .get();
        if (!worktree) return abort(worktreeMissing(input.worktreeId));
        const surface = insertEmptySurfaceRow(db, input);
        return surface;
      }),
    startSurfacePane: (input) =>
      database
        .transaction(
          'start_surface_pane',
          (
            db,
            abort: (error: SurfaceRepositoryInitialSessionRejected) => never,
          ): StartSurfacePaneResult => {
            const surface = db
              .select()
              .from(worktreeSurfaces)
              .where(eq(worktreeSurfaces.id, input.surfaceId))
              .get();
            if (!surface) return { status: 'surface_not_found' };
            const existingPane = db
              .select({ id: surfacePanes.id })
              .from(surfacePanes)
              .where(eq(surfacePanes.surfaceId, input.surfaceId))
              .get();
            if (existingPane || decodeSurfaceLayout(surface.layoutJson) !== null)
              return { status: 'surface_not_empty', worktreeId: surface.worktreeId };
            let resolvedInitial:
              | { readonly kind: 'editor_context' | 'browser_session'; readonly sessionId: number }
              | undefined;
            if (input.initialSession?.kind === 'editor_context') {
              const rejection = rejectInitialSession(db, surface.worktreeId, input.initialSession);
              // A defect for the same reason as `createSinglePaneSurface`'s.
              if (rejection)
                return abort(
                  initialSessionRejected(
                    surface.worktreeId,
                    input.initialSession.sessionId,
                    rejection,
                  ),
                );
              resolvedInitial = input.initialSession;
            } else if (input.initialSession?.kind === 'browser_session') {
              resolvedInitial = {
                kind: 'browser_session',
                sessionId: input.initialSession.create(db),
              };
            }
            const paneId = insertRootPaneRows(db, {
              surfaceId: surface.id,
              title: input.titleBase,
              initialSession: resolvedInitial,
            });
            return {
              status: 'started',
              worktreeId: surface.worktreeId,
              surfaceId: surface.id,
              paneId,
              title: input.titleBase,
            };
          },
        )
        .pipe(
          // An integrity defect, never a failure a caller handles: see `InitialSessionRejectionReason`.
          Effect.catchTag('SurfaceRepositoryInitialSessionRejected', (rejected) =>
            Effect.die(rejected),
          ),
        ),
    splitSurfacePane: (input) =>
      database.transaction('split_surface_pane', (db) => {
        const surface = db
          .select()
          .from(worktreeSurfaces)
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .get();
        if (!surface) return null;
        const existingPanes = db
          .select({ title: surfacePanes.title, sortOrder: surfacePanes.sortOrder })
          .from(surfacePanes)
          .where(eq(surfacePanes.surfaceId, input.surfaceId))
          .all();
        const layout = decodeSurfaceLayout(surface.layoutJson);
        if (!layout || !layoutContainsPane(layout, input.sourcePaneId)) return null;

        const now = timestamp();
        const title = duplicateSafeTitle(
          input.titleBase,
          existingPanes.map((pane) => pane.title),
        );
        const sortOrder =
          existingPanes.reduce((max, pane) => Math.max(max, pane.sortOrder), -1) + 1;
        const createdSessionId = input.initialSession ? input.initialSession.create(db) : null;
        const pane = db
          .insert(surfacePanes)
          .values({
            surfaceId: input.surfaceId,
            title,
            sortOrder,
            sessionKind: input.initialSession ? input.initialSession.kind : null,
            sessionId: createdSessionId,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: surfacePanes.id })
          .get();
        const nextLayout = insertPaneIntoLayout(
          layout,
          input.sourcePaneId,
          pane.id,
          input.direction,
        );
        db.update(worktreeSurfaces)
          .set({ layoutJson: encodeSurfaceLayout(nextLayout), updatedAt: now })
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .run();
        return { surfaceId: input.surfaceId, paneId: pane.id, title };
      }),
    setSurfaceLayout: (input) =>
      database.use('set_surface_layout', (db) => {
        db.update(worktreeSurfaces)
          .set({ layoutJson: encodeSurfaceLayout(input.layout), updatedAt: timestamp() })
          .where(eq(worktreeSurfaces.id, input.surfaceId))
          .run();
        return { surfaceId: input.surfaceId, layout: input.layout };
      }),
    setPaneSession: (input) =>
      database.use('set_surface_pane_session', (db) => {
        db.update(surfacePanes)
          .set({
            sessionKind: input.sessionKind,
            sessionId: input.sessionId,
            updatedAt: timestamp(),
          })
          .where(eq(surfacePanes.id, input.paneId))
          .run();
      }),
    claimPaneSession: (input) =>
      database.transaction('claim_surface_pane_session', (db) => {
        const pane = db
          .select({ id: surfacePanes.id, sessionKind: surfacePanes.sessionKind })
          .from(surfacePanes)
          .where(eq(surfacePanes.id, input.paneId))
          .get();
        if (!pane) return 'pane_missing' as const;
        if (pane.sessionKind === 'browser_session') return 'pane_occupied_by_browser' as const;
        const sessionTable =
          input.sessionKind === 'agent_session' ? agentSessions : terminalSessions;
        const session = db
          .select({ id: sessionTable.id })
          .from(sessionTable)
          .where(eq(sessionTable.id, input.sessionId))
          .get();
        if (!session) return 'session_missing' as const;
        const now = timestamp();
        db.update(surfacePanes)
          .set({ sessionKind: null, sessionId: null, updatedAt: now })
          .where(
            and(
              eq(surfacePanes.sessionKind, input.sessionKind),
              eq(surfacePanes.sessionId, input.sessionId),
            ),
          )
          .run();
        db.update(surfacePanes)
          .set({
            sessionKind: input.sessionKind,
            sessionId: input.sessionId,
            updatedAt: now,
          })
          .where(eq(surfacePanes.id, input.paneId))
          .run();
        return 'claimed' as const;
      }),
    setEnvironmentFocus: (input) =>
      database.use('set_worktree_environment_focus', (db) => {
        const now = timestamp();
        const existing = db
          .select({ id: worktreeEnvironmentStates.id })
          .from(worktreeEnvironmentStates)
          .where(eq(worktreeEnvironmentStates.worktreeId, input.worktreeId))
          .get();
        const values = {
          activeSurfaceId: input.activeSurfaceId,
          activePaneId: input.activePaneId,
          updatedAt: now,
        };
        if (existing) {
          db.update(worktreeEnvironmentStates)
            .set(values)
            .where(eq(worktreeEnvironmentStates.id, existing.id))
            .run();
        } else {
          db.insert(worktreeEnvironmentStates)
            .values({ worktreeId: input.worktreeId, ...values, createdAt: now })
            .run();
        }
        return input;
      }),
    moveSurfaceOrder: (input) =>
      database.transaction('move_surface_order', (db) => moveSurfaceOrderInTransaction(db, input)),
  });
});

interface SurfaceRepositoryShape {
  readonly worktreeExists: (worktreeId: number) => Effect.Effect<boolean, DatabaseError>;
  readonly findSurface: (surfaceId: number) => Effect.Effect<SurfaceRow | null, DatabaseError>;
  readonly findPane: (paneId: number) => Effect.Effect<SurfacePaneRow | null, DatabaseError>;
  readonly findWorktreePath: (worktreeId: number) => Effect.Effect<string | null, DatabaseError>;
  readonly findEnvironmentFocus: (
    worktreeId: number,
  ) => Effect.Effect<EnvironmentFocusRow | null, DatabaseError>;
  readonly listWorkspaceSurfaceMetadata: Effect.Effect<SurfaceMetadataRow[], DatabaseError>;
  readonly listEnvironmentFocusStates: Effect.Effect<EnvironmentFocusRow[], DatabaseError>;
  /** Every durable agent and terminal session, with its worktree (`sessions/inventory.ts`). */
  readonly listDurableSessions: Effect.Effect<DurableSessionInventory, DatabaseError>;
  readonly listPanesForSurface: (
    surfaceId: number,
  ) => Effect.Effect<SurfacePaneRow[], DatabaseError>;
  readonly listAgentSessionsForPanes: (
    paneIds: readonly number[],
  ) => Effect.Effect<AgentSessionRow[], DatabaseError>;
  readonly listTerminalSessionsForPanes: (
    paneIds: readonly number[],
  ) => Effect.Effect<TerminalSessionRow[], DatabaseError>;
  /**
   * Read composition for editor panes, shaped exactly like its terminal
   * sibling. The editor domain owns the row and its decoder; this joins it onto
   * panes for projection and never mutates it.
   */
  readonly listEditorContextsForPanes: (
    paneIds: readonly number[],
  ) => Effect.Effect<EditorContextRow[], DatabaseError>;
  readonly listBrowserSessionsForPanes: (
    paneIds: readonly number[],
  ) => Effect.Effect<BrowserSessionRow[], DatabaseError>;
  /** The worktree's browser panes with their sessions, in surface and pane order. */
  readonly listPlacedBrowserSessions: (worktreeId: number) => Effect.Effect<
    {
      readonly session: BrowserSessionRow;
      readonly surfaceId: number;
      readonly paneId: number;
    }[],
    DatabaseError
  >;
  readonly findBrowserSessionPlacement: (browserSessionId: number) => Effect.Effect<
    {
      readonly session: BrowserSessionRow;
      readonly surfaceId: number;
      readonly paneId: number;
      readonly paneCount: number;
    } | null,
    DatabaseError
  >;
  readonly listPaneSessionBindings: Effect.Effect<PaneSessionBinding[], DatabaseError>;
  /**
   * The sessions named by pane bindings, by session id. For cleanup after a
   * delete, when the pane rows — and so the pane join — are already gone.
   */
  readonly listSessionsBoundTo: (
    panes: readonly SurfacePaneRow[],
  ) => Effect.Effect<
    { readonly agents: AgentSessionRow[]; readonly terminals: TerminalSessionRow[] },
    DatabaseError
  >;
  readonly findPaneForSession: (input: {
    readonly sessionKind: PaneSessionKind;
    readonly sessionId: number;
  }) => Effect.Effect<
    { readonly worktreeId: number; readonly surfaceId: number; readonly paneId: number } | null,
    DatabaseError
  >;
  readonly findSurfaceDeleteTarget: (
    surfaceId: number,
  ) => Effect.Effect<SurfaceDeleteTarget | null, DatabaseError>;
  readonly renameSurface: (input: {
    readonly surfaceId: number;
    readonly title: string;
  }) => Effect.Effect<RenameSurfaceOutput, DatabaseError>;
  /**
   * Deletes the surface; its panes cascade. `inTransaction` is another domain's writes that must
   * commit or roll back with this delete (the `EnvironmentDeletionParticipant`). Synchronous; runs
   * first, inside the same transaction, even when no surface row matches. A throw rolls back both.
   */
  readonly deleteSurface: (
    surfaceId: number,
    inTransaction: (db: RuntimeDrizzleDatabase) => void,
  ) => Effect.Effect<DeleteSurfaceRowsOutput, DatabaseError>;
  /**
   * Removes a pane, planning from the rows as they are inside the transaction,
   * so two concurrent deletes can never each write a layout the other made
   * stale. Removes nothing when the pane is already gone.
   */
  /** With `ifAgentSessionId`, deletes nothing unless the pane holds that agent session. */
  readonly deleteSurfacePane: (input: {
    readonly surfaceId: number;
    readonly paneId: number;
    readonly ifAgentSessionId?: number | undefined;
    readonly inTransaction?:
      | ((db: RuntimeDrizzleDatabase, plannedDeletedPaneIds: readonly number[]) => void)
      | undefined;
  }) => Effect.Effect<DeletePaneRowsOutput, DatabaseError>;
  /** Refused with `worktree_not_found`, with nothing written, when the worktree is gone. */
  readonly createSinglePaneSurface: (
    input: CreateSinglePaneSurfaceInput,
  ) => Effect.Effect<CreateSinglePaneSurfaceOutput, DatabaseError | SurfaceError>;
  /** A surface with no panes, focused with no active pane. Refused like `createSinglePaneSurface`. */
  readonly createEmptySurface: (
    input: CreateEmptySurfaceInput,
  ) => Effect.Effect<CreateEmptySurfaceOutput, DatabaseError | SurfaceError>;
  /**
   * The first pane of an empty surface, focused. Refused, with nothing written, when the surface is
   * gone or already has panes.
   */
  readonly startSurfacePane: (
    input: StartSurfacePaneInput,
  ) => Effect.Effect<StartSurfacePaneResult, DatabaseError>;
  readonly splitSurfacePane: (
    input: SplitSurfacePaneInput,
  ) => Effect.Effect<SplitSurfacePaneOutput | null, DatabaseError>;
  readonly setSurfaceLayout: (input: {
    readonly surfaceId: number;
    readonly layout: SurfaceLayoutNode;
  }) => Effect.Effect<SetSurfaceLayoutOutput, DatabaseError>;
  readonly setPaneSession: (input: {
    readonly paneId: number;
    readonly sessionKind: 'agent_session' | 'terminal_session' | null;
    readonly sessionId: number | null;
  }) => Effect.Effect<void, DatabaseError>;
  /**
   * Binds a session to a pane, moving it off any pane it was on. Both ends are
   * checked inside the transaction and nothing changes when either is gone: the
   * pane (its surface closed while the session was being created) or the
   * session (deleted by orphan GC after the caller last saw it — `session_id` has no
   * foreign key, so nothing else would stop a pane pointing at a missing row).
   */
  readonly claimPaneSession: (input: {
    readonly paneId: number;
    readonly sessionKind: 'agent_session' | 'terminal_session';
    readonly sessionId: number;
  }) => Effect.Effect<PaneSessionClaimResult, DatabaseError>;
  readonly setEnvironmentFocus: (
    input: EnvironmentFocusRow,
  ) => Effect.Effect<EnvironmentFocusRow, DatabaseError>;
  readonly moveSurfaceOrder: (input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly beforeSurfaceId: number | null;
  }) => Effect.Effect<SurfaceOrderMoveResult, DatabaseError>;
}

export class SurfaceRepository extends Context.Service<SurfaceRepository, SurfaceRepositoryShape>()(
  'isagi/runtime/environment/SurfaceRepository',
) {
  static readonly layerNoDeps = Layer.effect(SurfaceRepository, make);
  static readonly layer = SurfaceRepository.layerNoDeps.pipe(
    Layer.provide(AgentObservations.layer),
  );
}

/**
 * Moves one surface within the worktree named in the route.
 *
 * The parent is the trust boundary: the surface row knows its own worktree, but
 * a surface belonging to a different one is rejected rather than adopted, so a
 * stale or hostile client cannot reparent through this endpoint. Source and
 * anchor are looked up globally for that reason — scoping the query to the
 * worktree would report a cross-worktree surface as merely missing.
 */
function moveSurfaceOrderInTransaction(
  db: RuntimeDatabaseConnection,
  input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly beforeSurfaceId: number | null;
  },
): SurfaceOrderMoveResult {
  const worktree = db
    .select({ id: worktrees.id })
    .from(worktrees)
    .where(eq(worktrees.id, input.worktreeId))
    .get();
  if (!worktree) return { status: 'rejected', reason: 'worktree_not_found' };

  const source = db
    .select({ id: worktreeSurfaces.id, worktreeId: worktreeSurfaces.worktreeId })
    .from(worktreeSurfaces)
    .where(eq(worktreeSurfaces.id, input.surfaceId))
    .get();
  if (!source) return { status: 'rejected', reason: 'surface_not_found' };
  if (source.worktreeId !== worktree.id)
    return { status: 'rejected', reason: 'surface_worktree_mismatch' };

  if (input.beforeSurfaceId !== null) {
    const anchor = db
      .select({ id: worktreeSurfaces.id, worktreeId: worktreeSurfaces.worktreeId })
      .from(worktreeSurfaces)
      .where(eq(worktreeSurfaces.id, input.beforeSurfaceId))
      .get();
    if (!anchor) return { status: 'rejected', reason: 'before_surface_not_found' };
    if (anchor.worktreeId !== worktree.id)
      return { status: 'rejected', reason: 'before_surface_worktree_mismatch' };
  }

  const siblings = db
    .select({ id: worktreeSurfaces.id, sortOrder: worktreeSurfaces.sortOrder })
    .from(worktreeSurfaces)
    .where(eq(worktreeSurfaces.worktreeId, worktree.id))
    .orderBy(worktreeSurfaces.sortOrder, worktreeSurfaces.id)
    .all();

  const now = timestamp();
  for (const change of compactedRankChanges(
    siblings,
    moveBefore(
      siblings.map((sibling) => sibling.id),
      input.surfaceId,
      input.beforeSurfaceId,
    ),
  )) {
    db.update(worktreeSurfaces)
      .set({ sortOrder: change.sortOrder, updatedAt: now })
      .where(eq(worktreeSurfaces.id, change.id))
      .run();
  }

  return { status: 'moved' };
}

const listAgentSessionsForPanes = Effect.fnUntraced(function* (
  view: AgentObservations['Service']['view'],
  database: RuntimeDatabase['Service'],
  ptyColumns: ReturnType<typeof getTableColumns<typeof ptyProcesses>>,
  paneIds: readonly number[],
) {
  const rows = yield* database.use('list_agent_sessions_for_panes', (db) => {
    if (paneIds.length === 0) return [];
    return db
      .select({ session: agentSessions, process: ptyColumns })
      .from(surfacePanes)
      .innerJoin(agentSessions, eq(surfacePanes.sessionId, agentSessions.id))
      .leftJoin(ptyProcesses, eq(agentSessions.activePtyProcessId, ptyProcesses.id))
      .where(
        and(inArray(surfacePanes.id, [...paneIds]), eq(surfacePanes.sessionKind, 'agent_session')),
      )
      .all();
  });
  return yield* Effect.all(rows.map((row) => agentSessionRow(view, row.session, row.process)));
});

function listSessionsBoundTo(
  view: AgentObservations['Service']['view'],
  database: RuntimeDatabase['Service'],
  ptyColumns: ReturnType<typeof getTableColumns<typeof ptyProcesses>>,
  panes: readonly SurfacePaneRow[],
) {
  const idsOf = (kind: 'agent_session' | 'terminal_session') =>
    panes.flatMap((pane) =>
      pane.sessionKind === kind && pane.sessionId !== null ? [pane.sessionId] : [],
    );
  const agentIds = idsOf('agent_session');
  const terminalIds = idsOf('terminal_session');
  return Effect.gen(function* () {
    const rows = yield* database.use('list_sessions_bound_to_panes', (db) => ({
      agents:
        agentIds.length === 0
          ? []
          : db
              .select({ session: agentSessions, process: ptyColumns })
              .from(agentSessions)
              .leftJoin(ptyProcesses, eq(agentSessions.activePtyProcessId, ptyProcesses.id))
              .where(inArray(agentSessions.id, agentIds))
              .all(),
      terminals:
        terminalIds.length === 0
          ? []
          : db
              .select({ session: terminalSessions, process: ptyColumns })
              .from(terminalSessions)
              .leftJoin(ptyProcesses, eq(terminalSessions.activePtyProcessId, ptyProcesses.id))
              .where(inArray(terminalSessions.id, terminalIds))
              .all()
              .map((row) => terminalSessionRow(row.session, row.process)),
    }));
    return {
      agents: yield* Effect.all(
        rows.agents.map((row) => agentSessionRow(view, row.session, row.process)),
      ),
      terminals: rows.terminals,
    };
  });
}

/** Omits unbound panes and dangling `agent_session` bindings so `surface.panes` carries only valid summaries. */
function surfacePaneSummary(row: {
  readonly paneId: number | null;
  readonly paneSessionKind: PaneSessionKind | null;
  readonly agentHarness: AgentHarness | null;
  readonly browserSessionId: number | null;
  readonly browserOriginArtifactKey: string | null;
  readonly browserLastUrl: string | null;
}): SurfacePaneSummary | null {
  if (row.paneId === null || row.paneSessionKind === null) {
    return null;
  }
  if (row.paneSessionKind === 'agent_session') {
    if (row.agentHarness === null) {
      return null;
    }
    return { id: row.paneId, kind: 'agent_session', harness: row.agentHarness };
  }
  if (row.paneSessionKind === 'browser_session') {
    if (row.browserSessionId === null) {
      return null;
    }
    return {
      id: row.paneId,
      kind: 'browser_session',
      browserSessionId: row.browserSessionId,
      originArtifactKey: row.browserOriginArtifactKey,
      lastUrl: row.browserLastUrl,
    };
  }
  return { id: row.paneId, kind: row.paneSessionKind };
}

function listWorkspaceSurfaceMetadata(database: RuntimeDatabase['Service']) {
  return database.use('list_workspace_surface_metadata_rows', (db) => {
    const rows = db
      .select({
        surface: worktreeSurfaces,
        paneId: surfacePanes.id,
        paneSessionKind: surfacePanes.sessionKind,
        agentHarness: agentSessions.harness,
        browserSessionId: browserSessions.id,
        browserOriginArtifactKey: browserSessions.originArtifactKey,
        browserLastUrl: browserSessions.lastUrl,
      })
      .from(worktreeSurfaces)
      .leftJoin(surfacePanes, eq(surfacePanes.surfaceId, worktreeSurfaces.id))
      .leftJoin(
        agentSessions,
        and(
          eq(surfacePanes.sessionKind, 'agent_session'),
          eq(surfacePanes.sessionId, agentSessions.id),
        ),
      )
      .leftJoin(
        browserSessions,
        and(
          eq(surfacePanes.sessionKind, 'browser_session'),
          eq(surfacePanes.sessionId, browserSessions.id),
        ),
      )
      .orderBy(
        worktreeSurfaces.worktreeId,
        worktreeSurfaces.sortOrder,
        worktreeSurfaces.id,
        surfacePanes.sortOrder,
        surfacePanes.id,
      )
      .all();

    const surfaces = new Map<
      number,
      Omit<SurfaceMetadataRow, 'panes'> & {
        readonly panes: SurfacePaneSummary[];
      }
    >();
    for (const row of rows) {
      const summary = surfacePaneSummary(row);
      const existing = surfaces.get(row.surface.id);
      if (existing) {
        if (summary) {
          existing.panes.push(summary);
        }
        continue;
      }

      surfaces.set(row.surface.id, {
        ...surfaceMetadataRow(row.surface),
        panes: summary ? [summary] : [],
      });
    }
    return [...surfaces.values()];
  });
}

function listTerminalSessionsForPanes(
  database: RuntimeDatabase['Service'],
  ptyColumns: ReturnType<typeof getTableColumns<typeof ptyProcesses>>,
  paneIds: readonly number[],
) {
  return database.use('list_terminal_sessions_for_panes', (db) => {
    if (paneIds.length === 0) return [];
    return db
      .select({ session: terminalSessions, process: ptyColumns })
      .from(surfacePanes)
      .innerJoin(terminalSessions, eq(surfacePanes.sessionId, terminalSessions.id))
      .leftJoin(ptyProcesses, eq(terminalSessions.activePtyProcessId, ptyProcesses.id))
      .where(
        and(
          inArray(surfacePanes.id, [...paneIds]),
          eq(surfacePanes.sessionKind, 'terminal_session'),
        ),
      )
      .all()
      .map((row) => terminalSessionRow(row.session, row.process));
  });
}

function listEditorContextsForPanes(
  database: RuntimeDatabase['Service'],
  ptyColumns: ReturnType<typeof getTableColumns<typeof ptyProcesses>>,
  paneIds: readonly number[],
) {
  if (paneIds.length === 0) return Effect.succeed<EditorContextRow[]>([]);
  return database
    .use('list_editor_contexts_for_panes', (db) =>
      db
        .select({ context: editorContexts, process: ptyColumns })
        .from(surfacePanes)
        .innerJoin(editorContexts, eq(surfacePanes.sessionId, editorContexts.id))
        .leftJoin(ptyProcesses, eq(editorContexts.activePtyProcessId, ptyProcesses.id))
        .where(
          and(
            inArray(surfacePanes.id, [...paneIds]),
            eq(surfacePanes.sessionKind, 'editor_context'),
          ),
        )
        .all(),
    )
    .pipe(
      // Decoded outside `database.use` so an impossible persisted row stays a
      // defect instead of being laundered into `DatabaseError`. The sibling
      // readers above map inside `use` because their rows carry no invariants.
      Effect.map((rows) => rows.map((row) => editorContextRow(row.context, row.process))),
    );
}

function listPlacedBrowserSessions(database: RuntimeDatabase['Service'], worktreeId: number) {
  return database.use('list_placed_browser_sessions', (db) =>
    db
      .select({
        session: browserSessions,
        surfaceId: surfacePanes.surfaceId,
        paneId: surfacePanes.id,
      })
      .from(browserSessions)
      .innerJoin(
        surfacePanes,
        and(
          eq(surfacePanes.sessionKind, 'browser_session'),
          eq(surfacePanes.sessionId, browserSessions.id),
        ),
      )
      .innerJoin(worktreeSurfaces, eq(surfacePanes.surfaceId, worktreeSurfaces.id))
      .where(eq(worktreeSurfaces.worktreeId, worktreeId))
      .orderBy(
        worktreeSurfaces.sortOrder,
        worktreeSurfaces.id,
        surfacePanes.sortOrder,
        surfacePanes.id,
      )
      .all()
      .map((row) => ({ ...row, session: browserSessionRow(row.session) })),
  );
}

function findBrowserSessionPlacement(
  database: RuntimeDatabase['Service'],
  browserSessionId: number,
) {
  return database.use('find_browser_session_placement', (db) => {
    const row = db
      .select({
        session: browserSessions,
        id: surfacePanes.id,
        surfaceId: surfacePanes.surfaceId,
      })
      .from(surfacePanes)
      .innerJoin(browserSessions, eq(surfacePanes.sessionId, browserSessions.id))
      .where(
        and(
          eq(surfacePanes.sessionKind, 'browser_session'),
          eq(surfacePanes.sessionId, browserSessionId),
        ),
      )
      .get();
    if (!row) return null;
    const siblingPanes = db
      .select({ id: surfacePanes.id })
      .from(surfacePanes)
      .where(eq(surfacePanes.surfaceId, row.surfaceId))
      .all();
    return {
      session: browserSessionRow(row.session),
      surfaceId: row.surfaceId,
      paneId: row.id,
      paneCount: siblingPanes.length,
    };
  });
}

function listBrowserSessionsForPanes(
  database: RuntimeDatabase['Service'],
  paneIds: readonly number[],
) {
  if (paneIds.length === 0) return Effect.succeed<BrowserSessionRow[]>([]);
  return database.use('list_browser_sessions_for_panes', (db) =>
    db
      .select({ session: browserSessions })
      .from(surfacePanes)
      .innerJoin(browserSessions, eq(surfacePanes.sessionId, browserSessions.id))
      .where(
        and(
          inArray(surfacePanes.id, [...paneIds]),
          eq(surfacePanes.sessionKind, 'browser_session'),
        ),
      )
      .all()
      .map((row) => browserSessionRow(row.session)),
  );
}

function listPaneSessionBindings(database: RuntimeDatabase['Service']) {
  return database.use('list_pane_session_bindings', (db) =>
    db
      .select({
        paneId: surfacePanes.id,
        sessionKind: surfacePanes.sessionKind,
        sessionId: surfacePanes.sessionId,
        agentActivePtyProcessId: agentSessions.activePtyProcessId,
        terminalActivePtyProcessId: terminalSessions.activePtyProcessId,
      })
      .from(surfacePanes)
      .leftJoin(
        agentSessions,
        and(
          eq(surfacePanes.sessionKind, 'agent_session'),
          eq(surfacePanes.sessionId, agentSessions.id),
        ),
      )
      .leftJoin(
        terminalSessions,
        and(
          eq(surfacePanes.sessionKind, 'terminal_session'),
          eq(surfacePanes.sessionId, terminalSessions.id),
        ),
      )
      .where(and(isNotNull(surfacePanes.sessionKind), isNotNull(surfacePanes.sessionId)))
      .orderBy(surfacePanes.id)
      .all()
      // Emits only the two PTY-backed kinds, and that omission is structural
      // rather than an oversight: this inventory feeds boot-eager relaunch and
      // session GC, and an editor context's incarnation is recreated on demand,
      // not restored. Widening the pane-kind enum deliberately does not widen
      // this. Whether editors ever join it is story #8's call.
      .flatMap((row): PaneSessionBinding[] => {
        if (row.sessionKind === 'agent_session' && row.sessionId !== null) {
          return [
            {
              paneId: row.paneId,
              sessionKind: row.sessionKind,
              sessionId: row.sessionId,
              activePtyProcessId: row.agentActivePtyProcessId,
            },
          ];
        }
        if (row.sessionKind === 'terminal_session' && row.sessionId !== null) {
          return [
            {
              paneId: row.paneId,
              sessionKind: row.sessionKind,
              sessionId: row.sessionId,
              activePtyProcessId: row.terminalActivePtyProcessId,
            },
          ];
        }
        return [];
      }),
  );
}

export function duplicateSafeTitle(titleBase: string, existingTitles: readonly string[]) {
  const used = new Set(existingTitles);
  if (!used.has(titleBase)) return titleBase;
  let suffix = 2;
  while (used.has(`${titleBase} ${suffix}`)) suffix += 1;
  return `${titleBase} ${suffix}`;
}

/**
 * The three facts that must hold before a durable entity may be bound to a new
 * pane: it exists, it belongs to the worktree the surface is being created in,
 * and nothing else has placed it. Returns the violated rule, or `null` when the
 * binding is sound.
 */
function rejectInitialSession(
  db: RuntimeDatabaseConnection,
  worktreeId: number,
  initialSession: { readonly kind: 'editor_context'; readonly sessionId: number },
): InitialSessionRejectionReason | null {
  const context = db
    .select({ worktreeId: editorContexts.worktreeId })
    .from(editorContexts)
    .where(eq(editorContexts.id, initialSession.sessionId))
    .get();
  if (!context) return 'missing';
  if (context.worktreeId !== worktreeId) return 'foreign_worktree';
  const placement = db
    .select({ id: surfacePanes.id })
    .from(surfacePanes)
    .where(
      and(
        eq(surfacePanes.sessionKind, initialSession.kind),
        eq(surfacePanes.sessionId, initialSession.sessionId),
      ),
    )
    .get();
  return placement ? 'already_placed' : null;
}

/** A surface row with no panes: its layout is JSON `null`. */
function insertEmptySurfaceRow(
  db: RuntimeDatabaseConnection,
  input: { readonly worktreeId: number; readonly titleBase: string },
): CreateEmptySurfaceOutput {
  const now = timestamp();
  const existingSurfaces = db
    .select({ title: worktreeSurfaces.title, sortOrder: worktreeSurfaces.sortOrder })
    .from(worktreeSurfaces)
    .where(eq(worktreeSurfaces.worktreeId, input.worktreeId))
    .all();
  const title = duplicateSafeTitle(
    input.titleBase,
    existingSurfaces.map((surface) => surface.title),
  );
  const sortOrder =
    existingSurfaces.reduce((max, surface) => Math.max(max, surface.sortOrder), -1) + 1;
  const surface = db
    .insert(worktreeSurfaces)
    .values({
      worktreeId: input.worktreeId,
      title,
      layoutJson: encodeSurfaceLayout(null),
      sortOrder,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: worktreeSurfaces.id })
    .get();
  return { surfaceId: surface.id, title };
}

/** The one pane of a surface that had none, and the leaf layout that places it. */
function insertRootPaneRows(
  db: RuntimeDatabaseConnection,
  input: {
    readonly surfaceId: number;
    readonly title: string;
    readonly initialSession:
      | { readonly kind: 'editor_context' | 'browser_session'; readonly sessionId: number }
      | undefined;
  },
): number {
  const now = timestamp();
  const pane = db
    .insert(surfacePanes)
    .values({
      surfaceId: input.surfaceId,
      title: input.title,
      sortOrder: 0,
      // Written here rather than by a follow-up update, so the pane is never
      // observable without its binding.
      sessionKind: input.initialSession?.kind ?? null,
      sessionId: input.initialSession?.sessionId ?? null,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: surfacePanes.id })
    .get();
  db.update(worktreeSurfaces)
    .set({ layoutJson: encodeSurfaceLayout(leafForPane(pane.id)), updatedAt: now })
    .where(eq(worktreeSurfaces.id, input.surfaceId))
    .run();
  return pane.id;
}

function deleteTarget(surface: SurfaceRow, panes: readonly SurfacePaneRow[]): SurfaceDeleteTarget {
  return {
    surface,
    panes: panes.map((pane) => ({ pane })),
  };
}

function timestamp() {
  return new Date().toISOString();
}

type RuntimeDatabaseConnection = Parameters<
  Parameters<RuntimeDatabase['Service']['transaction']>[1]
>[0];

function holdsAgentSession(
  panes: readonly SurfacePaneRow[],
  paneId: number,
  agentSessionId: number,
): boolean {
  const pane = panes.find((candidate) => candidate.id === paneId);
  return pane?.sessionKind === 'agent_session' && pane.sessionId === agentSessionId;
}
