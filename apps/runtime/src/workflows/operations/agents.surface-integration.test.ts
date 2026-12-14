import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Result } from 'effect';

import { AgentSessionService, SurfaceService } from '../../environment/index.js';
import { insertWorktree, testLayer } from '../../environment/testing.js';
import type { AgentDeps } from './agents.js';
import { spawnAgentSession } from './agents.js';

test('spawnAgentSession uses deferred boot on real SurfaceService and delivers model, effort, and opencode.agent intact', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-workflow-spawn-real-surface-'));
  let nextAgentSessionId = 500;
  const launches: Array<{
    readonly agentSessionId: number;
    readonly options: unknown;
  }> = [];
  const createdCallbacks: Array<{ readonly paneId: number; readonly agentSessionId: number }> = [];
  const agentOverrides = {
    startFresh: () =>
      Effect.sync(() => {
        nextAgentSessionId += 1;
        return { agentSessionId: nextAgentSessionId };
      }),
    ensureActiveExecution: (agentSessionId: number, options?: unknown) =>
      Effect.sync(() => {
        launches.push({ agentSessionId, options });
        const ptyProcessId = 900 + agentSessionId;
        return { kind: 'pty' as const, ptyProcessId, incarnation: `pty:${ptyProcessId}` as const };
      }),
    stopUnlessPlaced: () => Effect.succeed({ kind: 'stopped' as const }),
  };
  try {
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        const worktreeId = yield* insertWorktree('/repo/isagi');
        const surfaces = yield* SurfaceService;
        const empty = yield* surfaces.createSurface({ worktreeId, title: 'Workflow' });

        const deps = {
          surfaces,
          agents: agentOverrides as unknown as AgentSessionService['Service'],
          pty: {} as never,
          observations: {} as never,
        } satisfies AgentDeps;

        // First spawn hits startPane(boot: 'deferred').
        const first = yield* Effect.result(
          spawnAgentSession(deps, {
            worktreeId,
            surfaceId: empty.surfaceId,
            harness: 'opencode',
            model: 'anthropic/claude-sonnet-4-5',
            effort: 'high',
            opencode: { agent: 'plan' },
            prompt: { modifiers: [], text: 'First prompt' },
            onCreated: (info) =>
              Effect.sync(() => {
                createdCallbacks.push(info);
              }),
          }),
        );

        // Verify startPane(boot: 'deferred') did not eagerly boot before spawnAgentSession called ensureActivePtyProcess.
        assert.equal(launches.length, 1);
        assert.deepEqual(launches[0]?.options, {
          model: 'anthropic/claude-sonnet-4-5',
          effort: 'high',
          opencode: { agent: 'plan' },
        });

        // Create a live pane so the second spawn hits splitPane(boot: 'deferred').
        const populated = yield* surfaces.createSurface({
          worktreeId,
          initialPane: { kind: 'agent_session', harness: 'pi' },
        });
        launches.length = 0;
        createdCallbacks.length = 0;

        const second = yield* Effect.result(
          spawnAgentSession(deps, {
            worktreeId,
            surfaceId: populated.surfaceId,
            harness: 'opencode',
            model: 'openai/gpt-5',
            effort: 'medium',
            opencode: { agent: 'build' },
            prompt: { modifiers: [], text: 'Second prompt' },
            onCreated: (info) =>
              Effect.sync(() => {
                createdCallbacks.push(info);
              }),
          }),
        );

        return { first, second };
      }).pipe(
        Effect.provide(
          testLayer(dataRoot, {
            agentService: agentOverrides,
          }),
        ),
      ),
    );

    // Both spawns stopped right after ensureActivePtyProcess + stopUnlessPlaced('stopped'), proving
    // SurfaceService did NOT eagerly boot them without workflow launch options.
    assert.ok(Result.isFailure(output.first));
    assert.ok(Result.isFailure(output.second));
    assert.equal(createdCallbacks.length, 1);
    assert.deepEqual(launches, [
      {
        agentSessionId: createdCallbacks[0]!.agentSessionId,
        options: {
          model: 'openai/gpt-5',
          effort: 'medium',
          opencode: { agent: 'build' },
        },
      },
    ]);
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});
