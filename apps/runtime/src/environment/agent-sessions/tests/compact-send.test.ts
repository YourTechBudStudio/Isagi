import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Effect, Layer, Result } from 'effect';

import { ProcessTokens } from '../../../access/index.js';
import { makeFakeFluidcastSessions } from '../../../controllers/fluidcast/testing.js';
import { ControllerRegistry } from '../../../controllers/registry/index.js';
import { TerminalController } from '../../../controllers/terminal/index.js';
import { CompactRefusedError, type LiveSdkSession } from '../../../harnesses/drivers/sdk/index.js';
type CompactSdkInput = Parameters<LiveSdkSession['compact']>[0];
import { AgentObservations, HarnessLaunchers, PromptInputError } from '../../../harnesses/index.js';
import {
  AllowAllHarnessControlPlaneLayer,
  observationViewForTest,
} from '../../../harnesses/testing.js';
import { InternalEvents } from '../../../platform/events/index.js';
import { EntityLock } from '../../../platform/locks/index.js';
import { LaunchEnvironment, PtyService } from '../../../pty-processes/index.js';
import { RuntimeConfig } from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { sendAgentPrompt } from '../../../workflows/operations/agents.js';
import { SessionLifecycle } from '../../sessions/lifecycle.js';
import type { AgentSessionRow } from '../../sessions/types.js';
import { classifyLatestTurn } from '../latest-turn.js';
import { AgentSessionRepository } from '../repository.js';
import { AgentSessionService } from '../service.js';

function makeGuiSessionRow(harness: AgentSessionRow['harness'] = 'claude'): AgentSessionRow {
  return {
    id: 10,
    worktreeId: 1,
    harness,
    interfaceMode: 'gui',
    cwd: '/repo/isagi',
    activePtyProcessId: null,
    activePtyProcess: null,
    createdAt: '2026-12-23T00:00:00.000Z',
    updatedAt: '2026-12-23T00:00:00.000Z',
  } as AgentSessionRow;
}

function makeFakeLiveSession(input: {
  readonly onCompact: (
    arg?: CompactSdkInput,
  ) => Effect.Effect<
    { readonly id: string; readonly acceptedAt: string; readonly queued: boolean },
    CompactRefusedError
  >;
  readonly onSend: () => void;
}): LiveSdkSession {
  return {
    executionId: 'exec-gui-1',
    harness: 'claude',
    observe: null as never,
    send: () => {
      input.onSend();
      return Effect.succeed({ id: 'p-1', acceptedAt: '2026-12-23T01:00:00.000Z' });
    },
    sendAutoDelivery: () => Effect.die('unused'),
    updateQueuedPrompt: () => Effect.die('unused'),
    deleteQueuedPrompt: () => Effect.die('unused'),
    sendNextQueuedPrompt: Effect.die('unused'),
    interrupt: Effect.void,
    compact: input.onCompact,
    respondToPrompt: () => Effect.void,
    setModel: () => Effect.void,
    setEffort: () => Effect.void,
    setOption: () => Effect.void,
    setPlan: () => Effect.void,
    messageSubagent: () => Effect.void,
    stopSpawn: () => Effect.void,
    stopSwarm: Effect.void,
    readWorkflowAgentTranscript: () => Effect.succeed([]),
    previewRewind: () => Effect.die('unused'),
    rewind: () => Effect.die('unused'),
    openArtifact: () => Effect.succeed([]),
    capabilities: Effect.die('unused'),
    skills: Effect.succeed([]),
    snapshot: Effect.succeed({
      _tag: 'Snapshot',
      sessionId: 'native-1',
      busy: false,
      backgroundTasks: 0,
      history: [
        { _tag: 'prompt', parentToolUseId: null, text: 'hello', isMeta: false },
        { _tag: 'text', parentToolUseId: null, text: 'Earlier reply that must never leak.' },
      ],
      capabilities: null as never,
      settings: null as never,
      context: null,
      spawns: [],
      activeInteraction: null,
      lastOutcome: 'success',
      lastError: null,
      usageLimitResetsAt: null,
      sessionCostUsd: null,
      cacheHitRate: null,
      thinkingStartedAt: null,
      approvedPlan: null,
      markers: [],
    }),
    fault: Effect.never,
  };
}

function makeServiceLayer(
  session: AgentSessionRow,
  liveSession: LiveSdkSession,
  observationView = observationViewForTest({
    live: true,
    activity: 'idle',
    turns: [],
  }),
) {
  const repo = Layer.succeed(AgentSessionRepository, {
    find: () => Effect.succeed(session),
    list: () => Effect.succeed([session]),
  } as never);
  const registry = Layer.succeed(ControllerRegistry, {
    getGeneration: () => Effect.succeed(1),
    getVoiceOverlay: () => Effect.succeed(null),
    getHostedSdk: () => Effect.succeed({ status: 'live' as const, session: liveSession }),
  } as never);
  const observations = Layer.succeed(AgentObservations, {
    refresh: () => Effect.succeed(observationView),
    readConversation: (_observed: unknown, turnRef?: unknown) =>
      // Seeded earlier turn has an assistant reply; a compaction turn (turnRef !== undefined) has none!
      Effect.succeed(
        turnRef === undefined
          ? [
              { role: 'user' as const, text: 'hello' },
              { role: 'assistant' as const, text: 'Earlier reply that must never leak.' },
            ]
          : [],
      ),
  } as never);
  return AgentSessionService.layerNoDeps.pipe(
    Layer.provide(repo),
    Layer.provide(registry),
    Layer.provide(observations),
    Layer.provide(makeFakeFluidcastSessions().layer),
    Layer.provide(Layer.succeed(TerminalController, {} as never)),
    Layer.provide(Layer.succeed(HarnessLaunchers, {} as never)),
    Layer.provide(AllowAllHarnessControlPlaneLayer),
    Layer.provide(Layer.succeed(ProcessTokens, {} as never)),
    Layer.provide(Layer.succeed(InternalEvents, { publish: () => Effect.void } as never)),
    Layer.provide(Layer.succeed(LaunchEnvironment, {} as never)),
    Layer.provide(Layer.succeed(PtyService, {} as never)),
    Layer.provide(
      Layer.succeed(RuntimeConfig, {
        get: Effect.succeed(defaultRuntimeConfig),
        patchConfig: () => Effect.die('unused'),
        updateHarnessInterface: () => Effect.succeed(defaultRuntimeConfig),
        updateClientSettings: () => Effect.succeed(defaultRuntimeConfig),
      }),
    ),
    Layer.provide(SessionLifecycle.layerNoDeps.pipe(Layer.provide(EntityLock.layer))),
  );
}

describe('CLI and workflow --command compact through AgentSessionService.sendPrompt', () => {
  test('routes lone --command compact (with and without instructions) to liveSession.compact({ asPromptTurn: true }) without calling liveSession.send', async () => {
    const compactCalls: Array<CompactSdkInput | undefined> = [];
    let sendCalls = 0;
    const liveSession = makeFakeLiveSession({
      onCompact: (arg) => {
        compactCalls.push(arg);
        return Effect.succeed({
          id: arg?.id ?? 'c1',
          acceptedAt: '2026-12-23T01:00:00.000Z',
          queued: false,
        });
      },
      onSend: () => {
        sendCalls += 1;
      },
    });
    const layer = makeServiceLayer(makeGuiSessionRow('claude'), liveSession);

    const res1 = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* AgentSessionService;
        return yield* svc.sendPrompt({
          agentSessionId: 10,
          modifiers: [{ kind: 'command', name: 'compact' }],
        });
      }).pipe(Effect.provide(layer)),
    );
    const res2 = await Effect.runPromise(
      Effect.gen(function* () {
        const svc = yield* AgentSessionService;
        return yield* svc.sendPrompt({
          agentSessionId: 10,
          prompt: 'keep auth details',
          modifiers: [{ kind: 'command', name: 'compact' }],
        });
      }).pipe(Effect.provide(layer)),
    );

    assert.equal(sendCalls, 0, 'liveSession.send must never be called for lone --command compact');
    assert.equal(compactCalls.length, 2);
    assert.equal(compactCalls[0]?.asPromptTurn, true);
    assert.equal(compactCalls[0]?.instructions, undefined);
    assert.equal(compactCalls[1]?.asPromptTurn, true);
    assert.equal(compactCalls[1]?.instructions, 'keep auth details');
    assert.equal(res1.sentAt, '2026-12-23T01:00:00.000Z');
    assert.equal(res2.sentAt, '2026-12-23T01:00:00.000Z');
  });

  test('maps all three CompactRefusedError reasons (unsupported, instructions_unsupported, empty_session) to PromptInputError(invalid_modifier)', async () => {
    for (const reason of ['unsupported', 'instructions_unsupported', 'empty_session'] as const) {
      const liveSession = makeFakeLiveSession({
        onCompact: () =>
          Effect.fail(new CompactRefusedError({ reason, diagnostic: `Refused: ${reason}` })),
        onSend: () => undefined,
      });
      const layer = makeServiceLayer(makeGuiSessionRow('codex'), liveSession);
      const res = await Effect.runPromise(
        Effect.gen(function* () {
          const svc = yield* AgentSessionService;
          return yield* svc
            .sendPrompt({
              agentSessionId: 10,
              modifiers: [{ kind: 'command', name: 'compact' }],
            })
            .pipe(Effect.result);
        }).pipe(Effect.provide(layer)),
      );
      assert.equal(Result.isFailure(res), true);
      if (Result.isFailure(res)) {
        assert.ok(res.failure instanceof PromptInputError);
        assert.equal(res.failure.reason, 'invalid_modifier');
        assert.match(res.failure.message, new RegExp(reason));
      }
    }
  });

  test('CLI wait and workflow sendAgentPrompt settle for completed, nothing-to-compact, failed, and interrupted, and never return the earlier turn reply', async () => {
    const sentAt = '2026-12-23T01:00:00.000Z';
    const cases = [
      {
        name: 'completed',
        turn: {
          startedAt: '2026-12-23T01:00:00.100Z',
          end: { at: '2026-12-23T01:00:02.000Z', outcome: 'ended' as const },
          interrupted: false,
          ref: { agentSessionId: 10, seq: 2 },
        },
        expectedStatus: 'ended',
      },
      {
        name: 'nothing_to_compact',
        turn: {
          startedAt: '2026-12-23T01:00:00.100Z',
          end: { at: '2026-12-23T01:00:00.500Z', outcome: 'ended' as const },
          interrupted: false,
          ref: { agentSessionId: 10, seq: 2 },
        },
        expectedStatus: 'ended',
      },
      {
        name: 'failed',
        turn: {
          startedAt: '2026-12-23T01:00:00.100Z',
          end: {
            at: '2026-12-23T01:00:01.000Z',
            outcome: 'failed' as const,
            reason: 'harness_error' as const,
          },
          interrupted: false,
          ref: { agentSessionId: 10, seq: 2 },
        },
        expectedStatus: 'failed',
      },
      {
        name: 'interrupted',
        turn: {
          startedAt: '2026-12-23T01:00:00.100Z',
          end: null,
          interrupted: true,
          ref: { agentSessionId: 10, seq: 2 },
        },
        expectedStatus: 'open',
      },
    ];

    for (const c of cases) {
      const view = observationViewForTest({
        live: true,
        activity: c.name === 'interrupted' ? 'interrupted' : 'idle',
        turns: [
          {
            startedAt: '2026-12-23T00:50:00.000Z',
            end: { at: '2026-12-23T00:50:05.000Z', outcome: 'ended' },
            interrupted: false,
            ref: { agentSessionId: 10, seq: 1 },
          } as never,
          c.turn as never,
        ],
      });
      const latest = classifyLatestTurn({
        agentSessionId: 10,
        turns: view.turns,
        gaps: [],
        since: sentAt,
        live: true,
        trustedObservation: true,
        now: '2026-12-23T01:00:05.000Z',
      });
      assert.equal(latest.status, c.expectedStatus, c.name);
      if (c.name === 'interrupted' && latest.status === 'open') {
        assert.equal(latest.turn.interrupted, true);
      }

      if (c.expectedStatus === 'ended') {
        const liveSession = makeFakeLiveSession({
          onCompact: () => Effect.succeed({ id: 'c', acceptedAt: sentAt, queued: false }),
          onSend: () => undefined,
        });
        const layer = makeServiceLayer(makeGuiSessionRow('claude'), liveSession, view);
        const convRes = await Effect.runPromise(
          Effect.gen(function* () {
            const svc = yield* AgentSessionService;
            return yield* svc
              .readConversation({
                agentSessionId: 10,
                query: { scope: 'latest', since: sentAt },
              })
              .pipe(Effect.result);
          }).pipe(Effect.provide(layer)),
        );
        assert.equal(Result.isFailure(convRes), true, `${c.name}: compaction must have no reply`);
        if (Result.isFailure(convRes)) {
          assert.equal((convRes.failure as { reason?: string }).reason, 'reply_not_found');
        }
      }
    }

    // Workflow sendAgentPrompt also routes lone compact command through AgentSessionService.sendPrompt
    let workflowSent: unknown = null;
    const wfResult = await Effect.runPromise(
      sendAgentPrompt(
        {
          agents: {
            sendPrompt: (arg: unknown) => {
              workflowSent = arg;
              return Effect.succeed({ agentSessionId: 10, sentAt });
            },
          },
          surfaces: {},
          pty: {},
          observations: {},
        } as never,
        {
          agentSessionId: 10,
          prompt: { modifiers: [{ kind: 'command', name: 'compact' }], text: 'focus on API' },
        },
      ),
    );
    assert.equal(wfResult.sentAt, sentAt);
    assert.deepEqual(workflowSent, {
      agentSessionId: 10,
      prompt: 'focus on API',
      modifiers: [{ kind: 'command', name: 'compact' }],
      readyTimeoutMs: 30_000,
    });
  });
});
