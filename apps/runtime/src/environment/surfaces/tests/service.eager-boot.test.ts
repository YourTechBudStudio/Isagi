import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { eq } from 'drizzle-orm';
import { Deferred, Effect, Fiber, Layer, Result } from 'effect';

import { HarnessAdapterError, HarnessLaunchBlocked } from '../../../harnesses/index.js';
import { InternalEvents } from '../../../platform/events/index.js';
import { RuntimeDatabase } from '../../../platform/persistence/index.js';
import { PtyService } from '../../../pty-processes/index.js';
import { ptyProcesses } from '../../../pty-processes/tables.js';
import { SurfaceError, SurfaceService } from '../../index.js';
import { SessionLifecycle } from '../../sessions/lifecycle.js';
import { surfacePanes, worktreeEnvironmentStates, worktreeSurfaces } from '../../tables.js';
import { TerminalSessionRepository } from '../../terminal-sessions/repository.js';
import { TerminalSessionService } from '../../terminal-sessions/service.js';
import { insertWorktree, testLayer } from '../../testing.js';
import { SurfaceRepository } from '../repository.js';

test('zero implicit writes to worktree_environment_states across all surface/pane mutations; setWorktreeEnvironmentFocus is sole writer', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-no-implicit-focus-'));
  let nextAgentId = 100;
  let nextTerminalId = 200;
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const database = yield* RuntimeDatabase;
        const readFocus = () =>
          database.use('test_read_focus', (db) =>
            db
              .select()
              .from(worktreeEnvironmentStates)
              .where(eq(worktreeEnvironmentStates.worktreeId, worktreeId))
              .get(),
          );

        const empty = yield* surfaces.createSurface({ worktreeId, title: 'Empty' });
        const empty2 = yield* surfaces.createEmptySurface({ worktreeId, titleBase: 'Empty2' });
        const started = yield* surfaces.startPane({
          surfaceId: empty.surfaceId,
          start: { newPane: { kind: 'terminal_session' } },
        });
        const single = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'agent_session', harness: 'pi' },
        });
        assert.ok(single.paneId !== null);
        const split = yield* surfaces.splitPane({
          worktreeId,
          split: {
            paneId: single.paneId,
            direction: 'right',
            newPane: { kind: 'terminal_session' },
          },
        });
        yield* surfaces.createPaneSession({
          worktreeId,
          create: { kind: 'terminal_session', paneId: split.paneId },
        });
        yield* surfaces.claimPaneSession({
          worktreeId,
          claim: {
            action: 'claim_terminal_session',
            paneId: started.paneId,
            terminalSessionId: started.terminalSessionId!,
          },
        });
        yield* surfaces.openEditor({ worktreeId, intoSurfaceId: empty2.surfaceId });

        const focusBeforeExplicit = yield* readFocus();
        yield* surfaces.setWorktreeEnvironmentFocus({
          worktreeId,
          focus: { activeSurfaceId: single.surfaceId, activePaneId: single.paneId },
        });
        const focusAfterExplicit = yield* readFocus();

        // A subsequent browser auto-claim (expectedProcessIncarnation omitted) must not overwrite focus.
        yield* surfaces.claimPaneSession({
          worktreeId,
          claim: {
            action: 'claim_terminal_session',
            paneId: split.paneId,
            terminalSessionId: split.terminalSessionId!,
          },
        });
        const focusAfterAutoClaim = yield* readFocus();

        return {
          single,
          focusBeforeExplicit,
          focusAfterExplicit,
          focusAfterAutoClaim,
        };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            agentService: {
              startFresh: () =>
                Effect.sync(() => {
                  nextAgentId += 1;
                  return { agentSessionId: nextAgentId };
                }),
              ensureActivePtyProcess: (id) => Effect.succeed(1_000 + id),
            },
            terminalService: {
              startFresh: () =>
                Effect.sync(() => {
                  nextTerminalId += 1;
                  return { terminalSessionId: nextTerminalId };
                }),
              get: (terminalSessionId) =>
                Effect.succeed({ id: terminalSessionId, worktreeId: 1 } as never),
              ensureActivePtyProcess: (id) => Effect.succeed(2_000 + id),
            },
          }),
        ),
      ),
    );

    assert.equal(output.focusBeforeExplicit, undefined);
    assert.equal(output.focusAfterExplicit?.activeSurfaceId, output.single.surfaceId);
    assert.equal(output.focusAfterExplicit?.activePaneId, output.single.paneId);
    assert.equal(output.focusAfterAutoClaim?.activeSurfaceId, output.single.surfaceId);
    assert.equal(output.focusAfterAutoClaim?.activePaneId, output.single.paneId);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('eager boot runs before pane bind with launch options (startFresh -> ensureActivePtyProcess -> bind)', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-eager-boot-before-bind-'));
  const events: string[] = [];
  let bootedOptions: unknown = null;
  let bootedPtyId: number | null = null;
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const created = yield* surfaces.createSurface({
          worktreeId,
          initialPane: {
            kind: 'agent_session',
            harness: 'opencode',
            model: 'anthropic/claude-sonnet-4-5',
            effort: 'high',
          },
        });
        return { created };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            decorateSurfaceRepository: (inner) => ({
              ...inner,
              claimPaneSession: (input) =>
                Effect.sync(() => {
                  events.push('bind');
                }).pipe(Effect.andThen(inner.claimPaneSession(input))),
            }),
            agentService: {
              startFresh: () =>
                Effect.sync(() => {
                  events.push('startFresh');
                  return { agentSessionId: 55 };
                }),
              ensureActivePtyProcess: (_id, options) =>
                Effect.sync(() => {
                  events.push('ensureActivePtyProcess');
                  if (bootedPtyId !== null) return bootedPtyId;
                  bootedOptions = options;
                  bootedPtyId = 888;
                  return bootedPtyId;
                }),
            },
          }),
        ),
      ),
    );

    assert.deepEqual(events, ['startFresh', 'ensureActivePtyProcess', 'bind']);
    assert.deepEqual(bootedOptions, {
      model: 'anthropic/claude-sonnet-4-5',
      effort: 'high',
    });
    assert.equal(output.created.agentSessionId, 55);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('rollback on HarnessLaunchBlocked and invalid_launch_options cleans up createSurface, startPane, splitPane, and preserves standalone createPaneSession binding', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-eager-rollback-'));
  let nextAgentId = 300;
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const database = yield* RuntimeDatabase;

        // 1. createSurface fails on invalid_launch_options -> surface is deleted.
        const createFailed = yield* surfaces
          .createSurface({
            worktreeId,
            initialPane: { kind: 'agent_session', harness: 'opencode', model: 'bad' },
          })
          .pipe(Effect.result);
        const surfacesAfterCreateFail = yield* database.use('surfaces_after_create_fail', (db) =>
          db.select().from(worktreeSurfaces).all(),
        );

        // 2. startPane fails on HarnessLaunchBlocked -> surface returns to empty.
        const empty = yield* surfaces.createSurface({ worktreeId, title: 'Empty' });
        const startFailed = yield* surfaces
          .startPane({
            surfaceId: empty.surfaceId,
            start: { newPane: { kind: 'agent_session', harness: 'codex' } },
          })
          .pipe(Effect.result);
        const emptyAfterStartFail = yield* surfaces.getSurfaceDetail(empty.surfaceId);

        // 3. splitPane fails on invalid_launch_options -> split collapses back to single leaf.
        const okSurface = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'agent_session', harness: 'pi' },
        });
        assert.ok(okSurface.paneId !== null);
        const splitFailed = yield* surfaces
          .splitPane({
            worktreeId,
            split: {
              paneId: okSurface.paneId,
              direction: 'right',
              newPane: { kind: 'agent_session', harness: 'opencode', model: 'bad' },
            },
          })
          .pipe(Effect.result);
        const afterSplitFail = yield* surfaces.getSurfaceDetail(okSurface.surfaceId);

        // 4. standalone createPaneSession fails on invalid_launch_options -> prior pane binding preserved.
        const replaceFailed = yield* surfaces
          .createPaneSession({
            worktreeId,
            create: {
              kind: 'agent_session',
              paneId: okSurface.paneId,
              harness: 'opencode',
              model: 'bad',
            },
          })
          .pipe(Effect.result);
        const paneId = okSurface.paneId;
        const paneAfterReplaceFail = yield* database.use('pane_after_replace_fail', (db) =>
          db.select().from(surfacePanes).where(eq(surfacePanes.id, paneId)).get(),
        );

        return {
          createFailed,
          surfacesAfterCreateFail,
          startFailed,
          emptyAfterStartFail,
          okSurface,
          splitFailed,
          afterSplitFail,
          replaceFailed,
          paneAfterReplaceFail,
        };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            agentService: {
              startFresh: (input) =>
                input.harness === 'codex'
                  ? Effect.fail(
                      new HarnessLaunchBlocked({
                        harness: 'codex',
                        reason: 'harness_disabled',
                        diagnostic: null,
                      }),
                    )
                  : Effect.sync(() => {
                      nextAgentId += 1;
                      return { agentSessionId: nextAgentId };
                    }),
              ensureActivePtyProcess: (_id, options) =>
                options?.model === 'bad'
                  ? Effect.fail(
                      new HarnessAdapterError('invalid_launch_options', 'Bad model format.'),
                    )
                  : Effect.succeed(900),
            },
          }),
        ),
      ),
    );

    assert.ok(Result.isFailure(output.createFailed));
    assert.deepEqual(output.surfacesAfterCreateFail, []);

    assert.ok(Result.isFailure(output.startFailed));
    assert.deepEqual(output.emptyAfterStartFail.panes, []);
    assert.equal(output.emptyAfterStartFail.layout, null);

    assert.ok(Result.isFailure(output.splitFailed));
    assert.equal(output.afterSplitFail.panes.length, 1);
    assert.equal(output.afterSplitFail.layout?.kind, 'leaf');

    assert.ok(Result.isFailure(output.replaceFailed));
    assert.equal(output.paneAfterReplaceFail?.sessionKind, 'agent_session');
    assert.equal(output.paneAfterReplaceFail?.sessionId, output.okSurface.agentSessionId);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('bind failure after eager boot calls stopUnlessPlaced for both agent and terminal sessions', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-stop-unplaced-bind-fail-'));
  const stoppedAgents: { agentSessionId: number; ptyProcessId: number }[] = [];
  const stoppedTerminals: { terminalSessionId: number; ptyProcessId: number }[] = [];
  const booted = Effect.runSync(Deferred.make<void>());
  const resume = Effect.runSync(Deferred.make<void>());
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const empty = yield* surfaces.createEmptySurface({ worktreeId, titleBase: 'Race' });
        const fiber = yield* Effect.forkChild(
          surfaces.startPane({
            surfaceId: empty.surfaceId,
            start: { newPane: { kind: 'agent_session', harness: 'pi' } },
          }),
        );
        yield* Deferred.await(booted);
        yield* surfaces.deleteSurface(empty.surfaceId);
        yield* Deferred.succeed(resume, undefined);
        const agentResult = yield* Effect.result(Fiber.join(fiber));

        // Terminal bind failure via concurrent pane removal during claimPaneSession.
        const empty2 = yield* surfaces.createEmptySurface({ worktreeId, titleBase: 'Race2' });
        const termResult = yield* surfaces
          .startPane({
            surfaceId: empty2.surfaceId,
            start: { newPane: { kind: 'terminal_session' } },
          })
          .pipe(Effect.result);

        return { agentResult, termResult };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            decorateSurfaceRepository: (inner) => ({
              ...inner,
              claimPaneSession: (input) =>
                input.sessionKind === 'terminal_session'
                  ? Effect.succeed('pane_missing' as const)
                  : inner.claimPaneSession(input),
            }),
            agentService: {
              startFresh: () => Effect.succeed({ agentSessionId: 401 }),
              ensureActivePtyProcess: () =>
                Deferred.succeed(booted, undefined).pipe(
                  Effect.andThen(Deferred.await(resume)),
                  Effect.as(701),
                ),
              stopUnlessPlaced: (input) =>
                Effect.sync(() => {
                  if (input.execution.kind === 'pty') {
                    stoppedAgents.push({
                      agentSessionId: input.agentSessionId,
                      ptyProcessId: input.execution.ptyProcessId,
                    });
                  }
                  return { kind: 'stopped' as const };
                }),
            },
            terminalService: {
              startFresh: () => Effect.succeed({ terminalSessionId: 402 }),
              ensureActivePtyProcess: () => Effect.succeed(702),
              stopUnlessPlaced: (input) =>
                Effect.sync(() => {
                  stoppedTerminals.push(input);
                  return { kind: 'stopped' as const };
                }),
            },
          }),
        ),
      ),
    );

    assert.ok(Result.isFailure(output.agentResult));
    assert.ok(output.agentResult.failure instanceof SurfaceError);
    assert.equal(output.agentResult.failure.code, 'pane_not_found');
    assert.deepEqual(stoppedAgents, [{ agentSessionId: 401, ptyProcessId: 701 }]);

    assert.ok(Result.isFailure(output.termResult));
    assert.ok(output.termResult.failure instanceof SurfaceError);
    assert.equal(output.termResult.failure.code, 'pane_not_found');
    assert.deepEqual(stoppedTerminals, [{ terminalSessionId: 402, ptyProcessId: 702 }]);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('TerminalSessionService.stopUnlessPlaced stops unplaced PTYs and leaves placed ones running', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-terminal-stop-unless-placed-'));
  const terminated: number[] = [];
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const terminals = yield* TerminalSessionService;
        const surfaces = yield* SurfaceRepository;

        const unplaced = yield* terminals.startFresh({ worktreeId, cwd: '/repo/isagi' });
        const unplacedOutcome = yield* terminals.stopUnlessPlaced({
          terminalSessionId: unplaced.terminalSessionId,
          ptyProcessId: 501,
        });

        const placed = yield* terminals.startFresh({ worktreeId, cwd: '/repo/isagi' });
        const surface = yield* surfaces.createSinglePaneSurface({
          worktreeId,
          titleBase: 'Terminal',
        });
        yield* surfaces.claimPaneSession({
          paneId: surface.paneId,
          sessionKind: 'terminal_session',
          sessionId: placed.terminalSessionId,
        });
        const placedOutcome = yield* terminals.stopUnlessPlaced({
          terminalSessionId: placed.terminalSessionId,
          ptyProcessId: 502,
        });

        return { unplacedOutcome, placedOutcome, surface };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            testLayer(dataRoot),
            TerminalSessionService.layerNoDeps.pipe(
              Layer.provide(
                Layer.mergeAll(
                  TerminalSessionRepository.layer,
                  InternalEvents.layer,
                  SessionLifecycle.layer,
                  Layer.mock(PtyService)({
                    terminate: (input) =>
                      Effect.sync(() => {
                        terminated.push(input.ptyProcessId);
                        return 'terminated_live' as const;
                      }),
                  }),
                ),
              ),
              Layer.provide(testLayer(dataRoot)),
            ),
          ),
        ),
      ),
    );

    assert.deepEqual(output.unplacedOutcome, { kind: 'stopped' });
    assert.deepEqual(output.placedOutcome, {
      kind: 'placed',
      surfaceId: output.surface.surfaceId,
      paneId: output.surface.paneId,
    });
    assert.deepEqual(terminated, [501]);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

test('OS spawn failure inside PtyService.launch returns created surface with failed PTY state', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-eager-os-spawn-failed-'));
  let failedPtyId = 0;
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const database = yield* RuntimeDatabase;
        const now = new Date().toISOString();
        failedPtyId = yield* database.use(
          'seed_failed_pty',
          (db) =>
            db
              .insert(ptyProcesses)
              .values({
                backend: 'node_pty',
                backendRefJson: '{}',
                command: '/bin/sh',
                argsJson: '[]',
                cwd: '/repo/isagi',
                status: 'failed',
                logMode: 'none',
                logPath: null,
                createdAt: now,
                updatedAt: now,
              })
              .returning({ id: ptyProcesses.id })
              .get().id,
        );
        const surfaces = yield* SurfaceService;
        const created = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'terminal_session' },
        });
        const detail = yield* surfaces.getSurfaceDetail(created.surfaceId);
        return { created, detail };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            decorateTerminalService: (inner) => inner,
            ptyService: {
              launch: () => Effect.sync(() => ({ ptyProcessId: failedPtyId }) as never),
            },
          }),
        ),
      ),
    );

    assert.ok(output.created.paneId !== null);
    assert.ok(output.created.terminalSessionId !== null);
    assert.equal(output.detail.panes[0]?.session?.kind, 'terminal_session');
    assert.equal(output.detail.panes[0]?.session?.terminalSession.status, 'failed');
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
