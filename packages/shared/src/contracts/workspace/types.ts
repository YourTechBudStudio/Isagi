import { Schema } from 'effect';

import { positiveInteger } from '../scalars.js';
import { agentHarnessSchema, harnessInterfaceSchema } from '../surfaces/types.js';

export const projectStatusSchema = Schema.Literals(['present', 'missing']);

/**
 * How a project's environments are maintained. A `git` project discovers its
 * checkouts from Git; a `folder` project owns exactly one runtime-maintained
 * environment at its registered directory. Assigned once at registration and
 * never rewritten, so every consumer can treat it as a stable project fact.
 */
export const projectKindSchema = Schema.Literals(['git', 'folder']);

export const surfacePaneSummarySchema = Schema.Union([
  Schema.Struct({
    id: positiveInteger,
    kind: Schema.Literal('agent_session'),
    harness: agentHarnessSchema,
  }),
  Schema.Struct({
    id: positiveInteger,
    kind: Schema.Literal('terminal_session'),
  }),
  Schema.Struct({
    id: positiveInteger,
    kind: Schema.Literal('editor_context'),
  }),
  Schema.Struct({
    id: positiveInteger,
    kind: Schema.Literal('browser_session'),
    browserSessionId: positiveInteger,
    originArtifactKey: Schema.NullOr(Schema.String),
    lastUrl: Schema.NullOr(Schema.String),
  }),
]);

export const surfaceSchema = Schema.Struct({
  id: positiveInteger,
  title: Schema.String,
  /**
   * Mirrors the worktree's persisted environment focus row, so it is non-null only on the
   * worktree's active surface when that focused pane is present in `panes` (matching
   * `surfaceDetailSchema.activePaneId`). Non-active surfaces report `null` across restarts.
   */
  activePaneId: Schema.NullOr(positiveInteger),
  panes: Schema.Array(surfacePaneSummarySchema),
});

export const worktreeSchema = Schema.Struct({
  id: positiveInteger,
  projectId: positiveInteger,
  title: Schema.String,
  path: Schema.String,
  branch: Schema.NullOr(Schema.String),
  head: Schema.NullOr(Schema.String),
  isRoot: Schema.Boolean,
  parked: Schema.Boolean,
  surfaces: Schema.Array(surfaceSchema),
  activeSurfaceId: Schema.NullOr(positiveInteger),
});

const projectBaseFields = {
  id: positiveInteger,
  name: Schema.String,
  rootPath: Schema.String,
  // Required on both members: a missing project keeps its kind, which is what
  // lets a recovery surface offer the right action without guessing.
  kind: projectKindSchema,
  worktrees: Schema.Array(worktreeSchema),
} as const;

export const projectSchema = Schema.Union([
  Schema.Struct({
    ...projectBaseFields,
    status: Schema.Literal('present'),
    missingReason: Schema.optional(Schema.Undefined),
  }),
  Schema.Struct({
    ...projectBaseFields,
    status: Schema.Literal('missing'),
    missingReason: Schema.String.check(Schema.isMinLength(1)),
  }),
]);

const activeSelectionSchema = Schema.Struct({
  projectId: positiveInteger,
  worktreeId: positiveInteger,
});

const activeProjectOnlySchema = Schema.Struct({
  projectId: positiveInteger,
  worktreeId: Schema.Null,
});

const emptyActiveContextSchema = Schema.Struct({
  projectId: Schema.Null,
  worktreeId: Schema.Null,
});

export const activeContextSchema = Schema.Union([
  activeSelectionSchema,
  activeProjectOnlySchema,
  emptyActiveContextSchema,
]);

export const workspaceSnapshotSchema = Schema.Struct({
  projects: Schema.Array(projectSchema),
});

/**
 * A durable session that owns a process incarnation the client attaches to.
 * Deliberately narrower than `paneSessionKindSchema` and deliberately not
 * derived from it: this vocabulary types the durable session inventory, the
 * deletion identity, attach identity, and the web's terminal presentation
 * cache. An editor context is a durable entity of a different domain — its
 * continuity is the context itself, while its process incarnations are
 * replaceable — so it owns no attach token and no terminal cache entry.
 * Widening this literal would silently expand `durable_session_deleted` and the
 * cache's identity to a kind neither can service.
 */
export const durablePtySessionKindSchema = Schema.Literals(['agent_session', 'terminal_session']);

export const durableSessionIdentitySchema = Schema.Struct({
  kind: durablePtySessionKindSchema,
  sessionId: positiveInteger,
  worktreeId: positiveInteger,
});

export const durableSessionInventorySchema = Schema.Struct({
  sessions: Schema.Array(durableSessionIdentitySchema),
});

export const setActiveContextInputSchema = Schema.Union([
  activeSelectionSchema,
  emptyActiveContextSchema,
]);

export const activeContextPersistenceInputSchema = Schema.Struct({
  activeContext: setActiveContextInputSchema,
  revision: Schema.Number.check(Schema.isInt(), Schema.isGreaterThan(0)),
});

export const activeContextOutputSchema = Schema.Struct({
  activeContext: activeContextSchema,
});

export const reconcileWorkspaceInputSchema = Schema.Struct({
  projectId: Schema.NullOr(positiveInteger),
});

export const reconciliationFindingSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('project_missing'),
    projectId: positiveInteger,
    path: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('project_restored'),
    projectId: positiveInteger,
    path: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal('worktree_added'),
    projectId: positiveInteger,
    worktreeId: positiveInteger,
    path: Schema.String,
    branch: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    kind: Schema.Literal('worktree_missing'),
    projectId: positiveInteger,
    worktreeId: positiveInteger,
    path: Schema.String,
    branch: Schema.NullOr(Schema.String),
  }),
]);

export const reconcileWorkspaceOutputSchema = Schema.Struct({
  findings: Schema.Array(reconciliationFindingSchema),
});

export const workspaceContextPaneSchema = Schema.Union([
  Schema.Struct({
    id: positiveInteger,
    title: Schema.String,
    kind: Schema.Literal('agent_session'),
    content: Schema.Struct({
      agentSessionId: positiveInteger,
      harness: agentHarnessSchema,
      interfaceMode: harnessInterfaceSchema,
    }),
  }),
  Schema.Struct({
    id: positiveInteger,
    title: Schema.String,
    kind: Schema.Literal('terminal_session'),
    content: Schema.Struct({
      terminalSessionId: positiveInteger,
    }),
  }),
  Schema.Struct({
    id: positiveInteger,
    title: Schema.String,
    kind: Schema.Literal('editor_context'),
    content: Schema.Struct({
      editorContextId: positiveInteger,
    }),
  }),
]);

export const workspaceContextSchema = Schema.Struct({
  project: Schema.Struct({
    id: positiveInteger,
    name: Schema.String,
    rootPath: Schema.String,
  }),
  worktree: Schema.Struct({
    id: positiveInteger,
    title: Schema.String,
    path: Schema.String,
  }),
  surface: Schema.NullOr(
    Schema.Struct({
      id: positiveInteger,
      title: Schema.String,
    }),
  ),
  pane: Schema.NullOr(workspaceContextPaneSchema),
  command: Schema.NullOr(
    Schema.Struct({
      name: Schema.String,
      runId: positiveInteger,
    }),
  ),
});

export type ProjectStatus = typeof projectStatusSchema.Type;
export type ProjectKind = typeof projectKindSchema.Type;
export type WorkspaceSnapshot = typeof workspaceSnapshotSchema.Type;
export type DurablePtySessionKind = typeof durablePtySessionKindSchema.Type;
export type DurableSessionIdentity = typeof durableSessionIdentitySchema.Type;
export type DurableSessionInventory = typeof durableSessionInventorySchema.Type;
export type SetActiveContextInput = typeof setActiveContextInputSchema.Type;
export type ActiveContextPersistenceInput = typeof activeContextPersistenceInputSchema.Type;
export type ActiveContextOutput = typeof activeContextOutputSchema.Type;
export type SetActiveContextOutput = ActiveContextOutput;
export type ReconcileWorkspaceInput = typeof reconcileWorkspaceInputSchema.Type;
export type ReconcileWorkspaceOutput = typeof reconcileWorkspaceOutputSchema.Type;
export type ReconciliationFinding = typeof reconciliationFindingSchema.Type;
export type Project = typeof projectSchema.Type;
export type Worktree = typeof worktreeSchema.Type;
export type ActiveContext = typeof activeContextSchema.Type;
export type SurfacePaneSummary = typeof surfacePaneSummarySchema.Type;
export type WorkspaceSurfaceMetadata = typeof surfaceSchema.Type;
export type WorkspaceContextPane = typeof workspaceContextPaneSchema.Type;
export type WorkspaceContext = typeof workspaceContextSchema.Type;
