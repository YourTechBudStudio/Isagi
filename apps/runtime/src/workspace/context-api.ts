import { and, desc, eq } from 'drizzle-orm';
import { Effect } from 'effect';
import type { FastifyInstance } from 'fastify';

import {
  apiEndpoints,
  type WorkspaceContext,
  type WorkspaceContextPane,
} from '@isagi/shared/contracts';

import { bearerToken, ProcessTokens } from '../access/index.js';
import { worktreeCommandRuns } from '../commands/tables.js';
import { ControllerRegistry } from '../controllers/registry/index.js';
import { editorContexts } from '../editor/tables.js';
import {
  agentSessions,
  surfacePanes,
  terminalSessions,
  worktreeSurfaces,
} from '../environment/tables.js';
import { registerApiEndpoint, type RouteRuntime } from '../platform/http/index.js';
import { RuntimeDatabase, type RuntimeDrizzleDatabase } from '../platform/persistence/index.js';
import { projects, worktrees } from '../projects/tables.js';
import { worktreeTitle } from './snapshot.js';

const notInIsagiContextMessage =
  'This request is not associated with a live Isagi pane, editor, or command process.';

const notInIsagiContext = {
  code: 'not_in_isagi_context',
  status: 400,
  message: notInIsagiContextMessage,
  data: {},
} as const;

/**
 * Read-side composition (ADR 0008) for `GET /api/v1/workspace/context`.
 *
 * Resolves the caller's live `ISAGI_RUNTIME_TOKEN` bearer header through `ProcessTokens` and joins
 * across durable workspace, environment, editor and command tables without coupling `WorkspaceService`
 * to process tokens or controller state.
 */
export function registerWorkspaceContextApi(
  fastify: FastifyInstance,
  runtime: RouteRuntime<RuntimeDatabase | ProcessTokens | ControllerRegistry>,
) {
  registerApiEndpoint(fastify, runtime, apiEndpoints.workspace.context, (request) =>
    Effect.gen(function* () {
      const token = bearerToken(request.http.header('authorization'));
      if (token === undefined) {
        return yield* request.reject(notInIsagiContext);
      }

      const tokens = yield* ProcessTokens;
      const holder = tokens.resolve(token);
      if (holder === undefined) {
        return yield* request.reject(notInIsagiContext);
      }

      const database = yield* RuntimeDatabase;
      let context: WorkspaceContext | null;

      if (holder._tag === 'sdk') {
        const registry = yield* ControllerRegistry;
        const executions = yield* registry.listHostedSdkExecutions;
        const live = executions.find(
          (entry) => entry.executionId === holder.executionId && entry.live,
        );
        if (live === undefined) {
          return yield* request.reject(notInIsagiContext);
        }
        context = yield* database.use('workspace_context.resolve_sdk', (db) => {
          const owner = findAgentSessionOwner(db, eq(agentSessions.id, live.agentSessionId));
          return owner === null ? null : hydrateOwnerContext(db, owner);
        });
      } else {
        context = yield* database.use('workspace_context.resolve_pty', (db) => {
          const owner = findPtyOwner(db, holder.ptyProcessId);
          return owner === null ? null : hydrateOwnerContext(db, owner);
        });
      }

      if (context === null) {
        return yield* request.reject(notInIsagiContext);
      }
      return context;
    }),
  );
}

type PaneOwner =
  | {
      readonly _tag: 'pane';
      readonly worktreeId: number;
      readonly sessionKind: 'agent_session';
      readonly sessionId: number;
      readonly buildPane: (id: number, title: string) => WorkspaceContextPane;
    }
  | {
      readonly _tag: 'pane';
      readonly worktreeId: number;
      readonly sessionKind: 'terminal_session';
      readonly sessionId: number;
      readonly buildPane: (id: number, title: string) => WorkspaceContextPane;
    }
  | {
      readonly _tag: 'pane';
      readonly worktreeId: number;
      readonly sessionKind: 'editor_context';
      readonly sessionId: number;
      readonly buildPane: (id: number, title: string) => WorkspaceContextPane;
    };

type ResolvedOwner =
  | PaneOwner
  | {
      readonly _tag: 'command';
      readonly worktreeId: number;
      readonly command: { readonly name: string; readonly runId: number };
    };

function findAgentSessionOwner(
  db: RuntimeDrizzleDatabase,
  where: ReturnType<typeof eq>,
): PaneOwner | null {
  const row = db
    .select({
      id: agentSessions.id,
      worktreeId: agentSessions.worktreeId,
      harness: agentSessions.harness,
      interfaceMode: agentSessions.interfaceMode,
    })
    .from(agentSessions)
    .where(where)
    .limit(1)
    .get();

  if (row === undefined) return null;
  return {
    _tag: 'pane',
    worktreeId: row.worktreeId,
    sessionKind: 'agent_session',
    sessionId: row.id,
    buildPane: (id, title) => ({
      id,
      title,
      kind: 'agent_session',
      content: {
        agentSessionId: row.id,
        harness: row.harness,
        interfaceMode: row.interfaceMode,
      },
    }),
  };
}

function findPtyOwner(db: RuntimeDrizzleDatabase, ptyProcessId: number): ResolvedOwner | null {
  const agent = findAgentSessionOwner(db, eq(agentSessions.activePtyProcessId, ptyProcessId));
  if (agent !== null) return agent;

  const terminal = db
    .select({
      id: terminalSessions.id,
      worktreeId: terminalSessions.worktreeId,
    })
    .from(terminalSessions)
    .where(eq(terminalSessions.activePtyProcessId, ptyProcessId))
    .limit(1)
    .get();
  if (terminal !== undefined) {
    return {
      _tag: 'pane',
      worktreeId: terminal.worktreeId,
      sessionKind: 'terminal_session',
      sessionId: terminal.id,
      buildPane: (id, title) => ({
        id,
        title,
        kind: 'terminal_session',
        content: { terminalSessionId: terminal.id },
      }),
    };
  }

  const editor = db
    .select({
      id: editorContexts.id,
      worktreeId: editorContexts.worktreeId,
    })
    .from(editorContexts)
    .where(eq(editorContexts.activePtyProcessId, ptyProcessId))
    .limit(1)
    .get();
  if (editor !== undefined) {
    return {
      _tag: 'pane',
      worktreeId: editor.worktreeId,
      sessionKind: 'editor_context',
      sessionId: editor.id,
      buildPane: (id, title) => ({
        id,
        title,
        kind: 'editor_context',
        content: { editorContextId: editor.id },
      }),
    };
  }

  const command = db
    .select({
      id: worktreeCommandRuns.id,
      worktreeId: worktreeCommandRuns.worktreeId,
      commandName: worktreeCommandRuns.commandName,
    })
    .from(worktreeCommandRuns)
    .where(eq(worktreeCommandRuns.ptyProcessId, ptyProcessId))
    .orderBy(desc(worktreeCommandRuns.id))
    .limit(1)
    .get();
  if (command !== undefined) {
    return {
      _tag: 'command',
      worktreeId: command.worktreeId,
      command: { name: command.commandName, runId: command.id },
    };
  }

  return null;
}

function hydrateOwnerContext(
  db: RuntimeDrizzleDatabase,
  owner: ResolvedOwner,
): WorkspaceContext | null {
  const location = db
    .select({
      projectId: projects.id,
      projectName: projects.name,
      projectRootPath: projects.rootPath,
      projectKind: projects.kind,
      worktreeId: worktrees.id,
      worktreePath: worktrees.path,
      worktreeBranch: worktrees.branch,
    })
    .from(worktrees)
    .innerJoin(projects, eq(projects.id, worktrees.projectId))
    .where(eq(worktrees.id, owner.worktreeId))
    .limit(1)
    .get();

  if (location === undefined) return null;

  const base = {
    project: {
      id: location.projectId,
      name: location.projectName,
      rootPath: location.projectRootPath,
    },
    worktree: {
      id: location.worktreeId,
      title: worktreeTitle(
        { kind: location.projectKind },
        { branch: location.worktreeBranch, path: location.worktreePath },
      ),
      path: location.worktreePath,
    },
  };

  if (owner._tag === 'command') {
    return { ...base, surface: null, pane: null, command: owner.command };
  }

  const attached = db
    .select({
      surfaceId: worktreeSurfaces.id,
      surfaceTitle: worktreeSurfaces.title,
      paneId: surfacePanes.id,
      paneTitle: surfacePanes.title,
    })
    .from(surfacePanes)
    .innerJoin(worktreeSurfaces, eq(worktreeSurfaces.id, surfacePanes.surfaceId))
    .where(
      and(
        eq(surfacePanes.sessionKind, owner.sessionKind),
        eq(surfacePanes.sessionId, owner.sessionId),
      ),
    )
    .limit(1)
    .get();

  return {
    ...base,
    surface: attached ? { id: attached.surfaceId, title: attached.surfaceTitle } : null,
    pane: attached ? owner.buildPane(attached.paneId, attached.paneTitle) : null,
    command: null,
  };
}
