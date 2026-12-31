import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Context, Effect, Layer, Schema, Scope, Exit } from 'effect';
import type { FastifyInstance } from 'fastify';

import { notInIsagiContextErrorSchema, workspaceContextSchema } from '@isagi/shared/contracts';

import { ProcessTokens } from '../../access/index.js';
import { worktreeCommandRuns } from '../../commands/tables.js';
import {
  ControllerRegistry,
  type HostedSdkExecutionSummary,
} from '../../controllers/registry/index.js';
import { editorContexts } from '../../editor/tables.js';
import {
  agentSessions,
  surfacePanes,
  terminalSessions,
  worktreeSurfaces,
} from '../../environment/tables.js';
import { withApiServer } from '../../platform/http/testing.js';
import {
  DataDirectory,
  DataDirectoryRoot,
  RuntimeDatabase,
  type RuntimeDrizzleDatabase,
} from '../../platform/persistence/index.js';
import { projects, worktrees } from '../../projects/tables.js';
import { ptyProcesses } from '../../pty-processes/tables.js';
import { registerWorkspaceContextApi } from '../context-api.js';

const now = '2026-01-01T00:00:00.000Z';

function insertPty(db: RuntimeDrizzleDatabase): number {
  const row = db
    .insert(ptyProcesses)
    .values({
      backend: 'node_pty',
      backendRefJson: '{}',
      command: '/bin/sh',
      argsJson: '[]',
      cwd: '/repo',
      status: 'running',
      logMode: 'none',
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: ptyProcesses.id })
    .get();
  return row.id;
}

function insertProjectAndWorktree(
  db: RuntimeDrizzleDatabase,
  options: {
    readonly name?: string;
    readonly rootPath?: string;
    readonly kind?: 'git' | 'folder';
    readonly worktreePath?: string;
    readonly branch?: string | null;
  } = {},
) {
  const rootPath = options.rootPath ?? '/repo';
  const project = db
    .insert(projects)
    .values({
      name: options.name ?? 'Isagi',
      rootPath,
      kind: options.kind ?? 'git',
      status: 'present',
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: projects.id })
    .get();

  const worktree = db
    .insert(worktrees)
    .values({
      projectId: project.id,
      path: options.worktreePath ?? rootPath,
      branch: options.branch === undefined ? 'main' : options.branch,
      head: 'abc123',
      createdAt: now,
      updatedAt: now,
      firstSeenAt: now,
    })
    .returning({ id: worktrees.id })
    .get();

  return { projectId: project.id, worktreeId: worktree.id };
}

function insertSurfaceAndPane(
  db: RuntimeDrizzleDatabase,
  options: {
    readonly worktreeId: number;
    readonly surfaceTitle: string;
    readonly paneTitle: string;
    readonly sessionKind: 'agent_session' | 'terminal_session' | 'editor_context';
    readonly sessionId: number;
  },
) {
  const surface = db
    .insert(worktreeSurfaces)
    .values({
      worktreeId: options.worktreeId,
      title: options.surfaceTitle,
      layoutJson: '{}',
      sortOrder: 0,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: worktreeSurfaces.id })
    .get();

  const pane = db
    .insert(surfacePanes)
    .values({
      surfaceId: surface.id,
      title: options.paneTitle,
      sortOrder: 0,
      sessionKind: options.sessionKind,
      sessionId: options.sessionId,
      createdAt: now,
      updatedAt: now,
    })
    .returning({ id: surfacePanes.id })
    .get();

  return { surfaceId: surface.id, paneId: pane.id };
}

interface ContextTestHarness {
  readonly fastify: FastifyInstance;
  readonly database: RuntimeDatabase['Service'];
  readonly tokens: ProcessTokens['Service'];
  readonly setHostedSdkExecutions: (entries: readonly HostedSdkExecutionSummary[]) => void;
}

async function withContextServer<A>(run: (harness: ContextTestHarness) => Promise<A>): Promise<A> {
  const tempDir = mkdtempSync(join(tmpdir(), 'isagi-workspace-context-'));
  let hostedExecutions: readonly HostedSdkExecutionSummary[] = [];
  const registryStub = Layer.succeed(ControllerRegistry, {
    listHostedSdkExecutions: Effect.sync(() => hostedExecutions),
  } as unknown as ControllerRegistry['Service']);

  const dbLayer = RuntimeDatabase.layer.pipe(
    Layer.provide(DataDirectory.layer),
    Layer.provide(Layer.succeed(DataDirectoryRoot, { path: tempDir })),
  );
  const fullLayer = Layer.mergeAll(dbLayer, ProcessTokens.layer, registryStub);

  const scope = Scope.makeUnsafe();
  try {
    const services = await Effect.runPromise(Layer.buildWithScope(fullLayer, scope));
    const database = Context.get(services, RuntimeDatabase);
    const tokens = Context.get(services, ProcessTokens);
    const sharedLayer = Layer.succeedContext(services);

    return await withApiServer(sharedLayer, registerWorkspaceContextApi, (fastify) =>
      run({
        fastify,
        database,
        tokens,
        setHostedSdkExecutions: (entries) => {
          hostedExecutions = entries;
        },
      }),
    );
  } finally {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    rmSync(tempDir, { recursive: true, force: true });
  }
}

async function requestContext(fastify: FastifyInstance, authorization?: string) {
  return fastify.inject({
    method: 'GET',
    url: '/api/v1/workspace/context',
    ...(authorization !== undefined ? { headers: { authorization } } : {}),
  });
}

function decodeSuccess(response: { statusCode: number; json: () => unknown }) {
  assert.equal(response.statusCode, 200);
  const body = response.json() as { data: unknown };
  return Schema.decodeUnknownSync(workspaceContextSchema)(body.data);
}

function decodeNotInContext(response: { statusCode: number; json: () => unknown }) {
  assert.equal(response.statusCode, 400);
  const body = response.json() as { error: unknown };
  return Schema.decodeUnknownSync(notInIsagiContextErrorSchema)(body.error);
}

test('resolves all 5 launch origins and reflects live surface/pane renames', async () => {
  await withContextServer(async ({ fastify, database, tokens, setHostedSdkExecutions }) => {
    const seeded = await Effect.runPromise(
      database.use('seed_all_origins', (db) => {
        const { projectId, worktreeId } = insertProjectAndWorktree(db, {
          name: 'Isagi',
          rootPath: '/work/isagi',
          worktreePath: '/work/isagi/wt-feature',
          branch: 'feat/context',
        });

        // 1. Terminal-mode agent pane (pty -> agent_session)
        const terminalAgentPtyId = insertPty(db);
        const terminalAgent = db
          .insert(agentSessions)
          .values({
            worktreeId,
            harness: 'claude',
            cwd: '/work/isagi/wt-feature',
            interfaceMode: 'terminal',
            activePtyProcessId: terminalAgentPtyId,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: agentSessions.id })
          .get();
        const terminalAgentPane = insertSurfaceAndPane(db, {
          worktreeId,
          surfaceTitle: 'Feature Work',
          paneTitle: 'Claude Terminal',
          sessionKind: 'agent_session',
          sessionId: terminalAgent.id,
        });

        // 2. GUI/SDK-mode agent pane (sdk -> agent_session)
        const sdkAgent = db
          .insert(agentSessions)
          .values({
            worktreeId,
            harness: 'codex',
            cwd: '/work/isagi/wt-feature',
            interfaceMode: 'gui',
            activePtyProcessId: null,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: agentSessions.id })
          .get();
        const sdkAgentPane = insertSurfaceAndPane(db, {
          worktreeId,
          surfaceTitle: 'GUI Surface',
          paneTitle: 'Codex GUI',
          sessionKind: 'agent_session',
          sessionId: sdkAgent.id,
        });

        // 3. Terminal pane (pty -> terminal_session)
        const terminalPtyId = insertPty(db);
        const terminalSession = db
          .insert(terminalSessions)
          .values({
            worktreeId,
            cwd: '/work/isagi/wt-feature',
            shellCommand: '/bin/zsh',
            shellArgsJson: '[]',
            activePtyProcessId: terminalPtyId,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: terminalSessions.id })
          .get();
        const terminalPane = insertSurfaceAndPane(db, {
          worktreeId,
          surfaceTitle: 'Shell Surface',
          paneTitle: 'Main Shell',
          sessionKind: 'terminal_session',
          sessionId: terminalSession.id,
        });

        // 4. Editor context pane (pty -> editor_context)
        const editorPtyId = insertPty(db);
        const editorContext = db
          .insert(editorContexts)
          .values({
            worktreeId,
            activePtyProcessId: editorPtyId,
            attemptState: 'none',
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: editorContexts.id })
          .get();
        const editorPane = insertSurfaceAndPane(db, {
          worktreeId,
          surfaceTitle: 'Editor Surface',
          paneTitle: 'Code Server',
          sessionKind: 'editor_context',
          sessionId: editorContext.id,
        });

        // 5. Sidebar command (pty -> worktree_command_runs, latest run wins)
        const commandPtyId = insertPty(db);
        db.insert(worktreeCommandRuns)
          .values({
            worktreeId,
            commandName: 'dev',
            ptyProcessId: commandPtyId,
            status: 'exited',
            startedAt: now,
            completedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        const latestRun = db
          .insert(worktreeCommandRuns)
          .values({
            worktreeId,
            commandName: 'dev',
            ptyProcessId: commandPtyId,
            status: 'running',
            startedAt: now,
            createdAt: now,
            updatedAt: now,
          })
          .returning({ id: worktreeCommandRuns.id })
          .get();

        return {
          projectId,
          worktreeId,
          terminalAgentPtyId,
          terminalAgentId: terminalAgent.id,
          terminalAgentPane,
          sdkAgentId: sdkAgent.id,
          sdkAgentPane,
          terminalPtyId,
          terminalSessionId: terminalSession.id,
          terminalPane,
          editorPtyId,
          editorContextId: editorContext.id,
          editorPane,
          commandPtyId,
          commandRunId: latestRun.id,
        };
      }),
    );

    const expectedBase = {
      project: { id: seeded.projectId, name: 'Isagi', rootPath: '/work/isagi' },
      worktree: {
        id: seeded.worktreeId,
        title: 'feat/context',
        path: '/work/isagi/wt-feature',
      },
    };

    // 1. Terminal-mode agent pane
    const terminalAgentToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.terminalAgentPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${terminalAgentToken}`)), {
      ...expectedBase,
      surface: { id: seeded.terminalAgentPane.surfaceId, title: 'Feature Work' },
      pane: {
        id: seeded.terminalAgentPane.paneId,
        title: 'Claude Terminal',
        kind: 'agent_session',
        content: {
          agentSessionId: seeded.terminalAgentId,
          harness: 'claude',
          interfaceMode: 'terminal',
        },
      },
      command: null,
    });

    // Live rename reflection without restarting the process or reissuing the token
    await Effect.runPromise(
      database.use('rename_surface_and_pane', (db) => {
        db.update(worktreeSurfaces)
          .set({ title: 'Renamed Surface' })
          .where(eq(worktreeSurfaces.id, seeded.terminalAgentPane.surfaceId))
          .run();
        db.update(surfacePanes)
          .set({ title: 'Renamed Pane' })
          .where(eq(surfacePanes.id, seeded.terminalAgentPane.paneId))
          .run();
      }),
    );
    const renamed = decodeSuccess(await requestContext(fastify, `Bearer ${terminalAgentToken}`));
    assert.deepEqual(renamed.surface, {
      id: seeded.terminalAgentPane.surfaceId,
      title: 'Renamed Surface',
    });
    assert.equal(renamed.pane?.title, 'Renamed Pane');

    // 2. GUI/SDK-mode agent pane
    setHostedSdkExecutions([
      {
        agentSessionId: seeded.sdkAgentId,
        executionId: 'exec-live-1',
        since: now,
        live: true,
      },
    ]);
    const sdkToken = await Effect.runPromise(
      tokens.issue({ _tag: 'sdk', executionId: 'exec-live-1' }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${sdkToken}`)), {
      ...expectedBase,
      surface: { id: seeded.sdkAgentPane.surfaceId, title: 'GUI Surface' },
      pane: {
        id: seeded.sdkAgentPane.paneId,
        title: 'Codex GUI',
        kind: 'agent_session',
        content: {
          agentSessionId: seeded.sdkAgentId,
          harness: 'codex',
          interfaceMode: 'gui',
        },
      },
      command: null,
    });

    // Faulted SDK execution (live: false) does not resolve
    setHostedSdkExecutions([
      {
        agentSessionId: seeded.sdkAgentId,
        executionId: 'exec-live-1',
        since: now,
        live: false,
      },
    ]);
    decodeNotInContext(await requestContext(fastify, `Bearer ${sdkToken}`));

    // 3. Terminal pane
    const terminalToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.terminalPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${terminalToken}`)), {
      ...expectedBase,
      surface: { id: seeded.terminalPane.surfaceId, title: 'Shell Surface' },
      pane: {
        id: seeded.terminalPane.paneId,
        title: 'Main Shell',
        kind: 'terminal_session',
        content: { terminalSessionId: seeded.terminalSessionId },
      },
      command: null,
    });

    // 4. Editor context pane
    const editorToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.editorPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${editorToken}`)), {
      ...expectedBase,
      surface: { id: seeded.editorPane.surfaceId, title: 'Editor Surface' },
      pane: {
        id: seeded.editorPane.paneId,
        title: 'Code Server',
        kind: 'editor_context',
        content: { editorContextId: seeded.editorContextId },
      },
      command: null,
    });

    // 5. Sidebar command
    const commandToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.commandPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${commandToken}`)), {
      ...expectedBase,
      surface: null,
      pane: null,
      command: { name: 'dev', runId: seeded.commandRunId },
    });
  });
});

test('handles detached sessions, folder/detached-HEAD worktree titles, and missing/invalid tokens', async () => {
  await withContextServer(async ({ fastify, database, tokens }) => {
    const seeded = await Effect.runPromise(
      database.use('seed_edge_cases', (db) => {
        // Folder project with detached editor context (no surface_panes row)
        const folder = insertProjectAndWorktree(db, {
          name: 'Scratch',
          rootPath: '/work/scratch',
          kind: 'folder',
          branch: null,
        });
        const editorPtyId = insertPty(db);
        db.insert(editorContexts)
          .values({
            worktreeId: folder.worktreeId,
            activePtyProcessId: editorPtyId,
            attemptState: 'none',
            createdAt: now,
            updatedAt: now,
          })
          .run();

        // Git project with detached HEAD (branch: null) and detached agent session
        const detachedHead = insertProjectAndWorktree(db, {
          name: 'Repo',
          rootPath: '/work/repo',
          kind: 'git',
          worktreePath: '/work/repo/detached-wt',
          branch: null,
        });
        const agentPtyId = insertPty(db);
        db.insert(agentSessions)
          .values({
            worktreeId: detachedHead.worktreeId,
            harness: 'claude',
            cwd: '/work/repo/detached-wt',
            interfaceMode: 'terminal',
            activePtyProcessId: agentPtyId,
            createdAt: now,
            updatedAt: now,
          })
          .run();

        // Orphaned PTY with no owning session/editor/command row
        const orphanPtyId = insertPty(db);

        return { folder, editorPtyId, detachedHead, agentPtyId, orphanPtyId };
      }),
    );

    const folderToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.editorPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${folderToken}`)), {
      project: { id: seeded.folder.projectId, name: 'Scratch', rootPath: '/work/scratch' },
      worktree: { id: seeded.folder.worktreeId, title: 'folder', path: '/work/scratch' },
      surface: null,
      pane: null,
      command: null,
    });

    const detachedAgentToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.agentPtyId }),
    );
    assert.deepEqual(decodeSuccess(await requestContext(fastify, `Bearer ${detachedAgentToken}`)), {
      project: { id: seeded.detachedHead.projectId, name: 'Repo', rootPath: '/work/repo' },
      worktree: {
        id: seeded.detachedHead.worktreeId,
        title: 'detached-wt',
        path: '/work/repo/detached-wt',
      },
      surface: null,
      pane: null,
      command: null,
    });

    // Token for a PTY whose owning row is missing -> 400 not_in_isagi_context
    const orphanToken = await Effect.runPromise(
      tokens.issue({ _tag: 'pty', ptyProcessId: seeded.orphanPtyId }),
    );
    decodeNotInContext(await requestContext(fastify, `Bearer ${orphanToken}`));

    // Released token -> 400 not_in_isagi_context
    await Effect.runPromise(tokens.release({ _tag: 'pty', ptyProcessId: seeded.editorPtyId }));
    decodeNotInContext(await requestContext(fastify, `Bearer ${folderToken}`));

    // Missing header, non-bearer header, unknown token -> 400 not_in_isagi_context
    decodeNotInContext(await requestContext(fastify));
    decodeNotInContext(await requestContext(fastify, 'Basic abc123'));
    decodeNotInContext(await requestContext(fastify, 'Bearer unknown-token'));
  });
});
