import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Effect, Result } from 'effect';

import { DatabaseError, RuntimeDatabase } from '../../../platform/persistence/index.js';
import type { AgentSessionService } from '../../agent-sessions/service.js';
import { SurfaceError, SurfaceService } from '../../index.js';
import { surfacePanes, worktreeEnvironmentStates, worktreeSurfaces } from '../../tables.js';
import type { TerminalSessionService } from '../../terminal-sessions/service.js';
import { insertWorktree, testLayer } from '../../testing.js';

test('single-pane surface creation persists duplicate-safe titles and one-leaf layout', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-data-'));
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const first = yield* surfaces.createSinglePaneSurface({
          worktreeId,

          titleBase: 'Pi',
        });
        const second = yield* surfaces.createSinglePaneSurface({
          worktreeId,

          titleBase: 'Pi',
        });
        return {
          first,
          second,
          detail: yield* surfaces.getSurfaceDetail(first.surfaceId),
        };
      }).pipe(Effect.provide(testLayer(dataRoot))),
    );

    assert.equal(output.first.title, 'Pi');
    assert.equal(output.second.title, 'Pi 2');
    assert.deepEqual(output.detail.layout, {
      kind: 'leaf',
      nodeId: `pane-${output.first.paneId}`,
      paneId: output.first.paneId,
      collapsed: false,
    });
    assert.equal(output.detail.panes[0]?.id, output.first.paneId);
    assert.equal(output.detail.panes[0]?.session, null);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('create surface API slice creates and eagerly boots an initial terminal session without writing focus', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-create-api-'));
  let startFreshInput: Parameters<TerminalSessionService['Service']['startFresh']>[0] | null = null;
  const bootedSessions: number[] = [];
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const created = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'terminal_session' },
        });
        assert.ok(created.paneId !== null);
        const createdPaneId = created.paneId;
        const database = yield* RuntimeDatabase;
        const focusBefore = yield* database.use('test_find_focus_before_explicit', (db) =>
          db
            .select()
            .from(worktreeEnvironmentStates)
            .where(eq(worktreeEnvironmentStates.worktreeId, worktreeId))
            .get(),
        );
        const pane = yield* database.use('test_find_created_terminal_pane', (db) =>
          db.select().from(surfacePanes).where(eq(surfacePanes.id, createdPaneId)).get(),
        );
        return {
          created,
          focusBefore,
          pane,
          focus: yield* surfaces.setWorktreeEnvironmentFocus({
            worktreeId,
            focus: { activeSurfaceId: created.surfaceId, activePaneId: created.paneId },
          }),
          detail: yield* surfaces.getSurfaceDetail(created.surfaceId),
        };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            terminalService: {
              startFresh: (input) =>
                Effect.sync(() => {
                  startFreshInput = input;
                  return { terminalSessionId: 123 };
                }),
              ensureActivePtyProcess: (terminalSessionId) =>
                Effect.sync(() => {
                  bootedSessions.push(terminalSessionId);
                  return 700 + terminalSessionId;
                }),
            },
          }),
        ),
      ),
    );

    assert.equal(output.created.title, 'Terminal');
    assert.equal(output.created.agentSessionId, null);
    assert.equal(output.created.terminalSessionId, 123);
    assert.equal(output.focusBefore, undefined);
    assert.deepEqual(bootedSessions, [123]);
    assert.deepEqual(startFreshInput, {
      worktreeId: output.created.worktreeId,
      cwd: '/repo/isagi',
    });
    assert.equal(output.pane?.sessionKind, 'terminal_session');
    assert.equal(output.pane?.sessionId, 123);
    assert.equal(output.detail.panes[0]?.id, output.created.paneId);
    assert.equal(output.detail.panes[0]?.session?.kind, 'terminal_session');
    assert.deepEqual(output.focus, {
      worktreeId: output.created.worktreeId,
      activeSurfaceId: output.created.surfaceId,
      activePaneId: output.created.paneId,
    });
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('create surface uses harness display names with duplicate-safe titles and forwards model and effort to eager boot', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-launch-agent-'));
  const startFreshInputs: Parameters<AgentSessionService['Service']['startFresh']>[0][] = [];
  const bootCalls: { readonly id: number; readonly options: unknown }[] = [];
  let nextAgentSessionId = 900;
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const first = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'agent_session', harness: 'pi' },
        });
        const second = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'agent_session', harness: 'pi' },
        });
        const third = yield* surfaces.createSurface({
          worktreeId,
          initialPane: {
            kind: 'agent_session',
            harness: 'opencode',
            model: 'anthropic/claude-sonnet-4-5',
            effort: 'high',
          },
        });
        const database = yield* RuntimeDatabase;
        const panes = yield* database.use('test_find_launched_agent_panes', (db) =>
          db.select().from(surfacePanes).where(eq(surfacePanes.sessionKind, 'agent_session')).all(),
        );
        return { first, second, third, panes };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            agentService: {
              startFresh: (input) =>
                Effect.sync(() => {
                  startFreshInputs.push(input);
                  nextAgentSessionId += 1;
                  return { agentSessionId: nextAgentSessionId };
                }),
              ensureActivePtyProcess: (agentSessionId, options) =>
                Effect.sync(() => {
                  bootCalls.push({ id: agentSessionId, options });
                  return 1_000 + agentSessionId;
                }),
            },
          }),
        ),
      ),
    );

    assert.deepEqual(
      [output.first.title, output.second.title, output.third.title],
      ['Pi', 'Pi 2', 'OpenCode'],
    );
    assert.deepEqual(
      [output.first.agentSessionId, output.second.agentSessionId, output.third.agentSessionId],
      [901, 902, 903],
    );
    assert.deepEqual(
      startFreshInputs.map((input) => input.harness),
      ['pi', 'pi', 'opencode'],
    );
    assert.deepEqual(bootCalls[2], {
      id: 903,
      options: { model: 'anthropic/claude-sonnet-4-5', effort: 'high' },
    });
    assert.equal(output.panes.length, 3);
    assert.deepEqual(
      output.panes.map((pane) => pane.sessionId),
      [901, 902, 903],
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('create surface supports empty surfaces and validates custom titles before allocating rows', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-empty-and-title-'));
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const badEmpty = yield* surfaces
          .createSurface({ worktreeId, title: '   ' })
          .pipe(Effect.result);
        const badSingle = yield* surfaces
          .createSurface({
            worktreeId,
            title: 'x'.repeat(81),
            initialPane: { kind: 'terminal_session' },
          })
          .pipe(Effect.result);
        const emptyDefault = yield* surfaces.createSurface({ worktreeId });
        const emptyCustom = yield* surfaces.createSurface({ worktreeId, title: '  Review  ' });
        const database = yield* RuntimeDatabase;
        const rows = yield* database.use('test_list_surfaces_after_empty_create', (db) =>
          db
            .select()
            .from(worktreeSurfaces)
            .where(eq(worktreeSurfaces.worktreeId, worktreeId))
            .all(),
        );
        return { badEmpty, badSingle, emptyDefault, emptyCustom, rows };
      }).pipe(Effect.provide(testLayer(dataRoot))),
    );

    assert.ok(Result.isFailure(output.badEmpty));
    assert.ok(output.badEmpty.failure instanceof SurfaceError);
    assert.equal(output.badEmpty.failure.code, 'invalid_surface_title');
    assert.ok(Result.isFailure(output.badSingle));
    assert.ok(output.badSingle.failure instanceof SurfaceError);
    assert.equal(output.badSingle.failure.code, 'invalid_surface_title');
    assert.deepEqual(output.emptyDefault, {
      worktreeId: output.emptyDefault.worktreeId,
      surfaceId: output.emptyDefault.surfaceId,
      paneId: null,
      title: 'Surface',
      agentSessionId: null,
      terminalSessionId: null,
    });
    assert.equal(output.emptyCustom.title, 'Review');
    assert.equal(output.emptyCustom.paneId, null);
    assert.equal(output.rows.length, 2);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('failed agent surface creation rolls back and deletes the surface', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-surfaces-launch-agent-failed-'));
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const result = yield* surfaces
          .createSurface({ worktreeId, initialPane: { kind: 'agent_session', harness: 'pi' } })
          .pipe(Effect.result);
        const database = yield* RuntimeDatabase;
        const persistedSurfaces = yield* database.use('test_find_failed_launch_surface', (db) =>
          db
            .select()
            .from(worktreeSurfaces)
            .where(eq(worktreeSurfaces.worktreeId, worktreeId))
            .all(),
        );
        return { result, persistedSurfaces };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            agentService: {
              startFresh: () =>
                Effect.fail(
                  new DatabaseError({
                    operation: 'test_agent_start_fresh',
                    cause: new Error('agent session creation failed'),
                  }),
                ),
            },
          }),
        ),
      ),
    );

    assert.ok(Result.isFailure(output.result));
    assert.deepEqual(output.persistedSurfaces, []);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
