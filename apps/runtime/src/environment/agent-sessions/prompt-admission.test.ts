import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred, Effect, Fiber, Result } from 'effect';
import { TestClock } from 'effect/testing';

import type { AgentHarness, SessionStatus } from '@isagi/shared/contracts';

import { makeLogCapture } from '../../../test/test-support.js';
import type { FluidcastSessionId } from '../../controllers/registry/index.js';
import {
  AgentObservationRefreshError,
  conversationUnavailable,
  type ConversationMessage,
  type LiveSdkSession,
  type ObservedTurn,
  type TerminalAdmission,
} from '../../harnesses/index.js';
import { observationViewForTest } from '../../harnesses/testing.js';
import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { DatabaseError } from '../../platform/persistence/index.js';
import {
  PtyResizeError,
  PtyServiceError,
  PtyWriteError,
  type ProgramStatusSnapshot,
} from '../../pty-processes/index.js';
import type { AgentSessionRow } from '../sessions/types.js';
import { agentSessionRowForTest } from '../testing.js';
import type { AgentControl } from './control.js';
import { readAgentSessionConversation } from './conversation.js';
import { AgentSessionError } from './errors.js';
import {
  AgentInputWriteError,
  admitPrompt,
  interruptTerminal,
  mapPtyInputFailure,
  PromptAdmissionError,
  type PromptAdmissionDeps,
} from './prompt-admission.js';
import { getAgentSessionStatus, isControllerLiveForSession, listAgentSessions } from './status.js';

const snapshotAt = (version = 1): ProgramStatusSnapshot => ({
  version,
  durableBytes: 0,
  pendingLoss: 0,
  at: '2026-12-06T00:00:00.000Z',
});

const ready = (
  activity: TerminalAdmission['live']['activity'],
  snapshot: ProgramStatusSnapshot | null = snapshotAt(),
): TerminalAdmission => ({ snapshot, live: { ready: true, activity } });

const notReady = (activity: TerminalAdmission['live']['activity']): TerminalAdmission => ({
  snapshot: snapshotAt(),
  live: { ready: false, activity },
});

function onTestClock<A, E>(effect: Effect.Effect<A, E>, ms = 5_000) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(effect));
    for (let elapsed = 0; elapsed <= ms; elapsed += 100) yield* TestClock.adjust('100 millis');
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
}

function makeAdmissionDeps(options: {
  readonly admissions?: readonly TerminalAdmission[];
  readonly captureAdvanced?: boolean;
  readonly onWrite?: (data: string, conditional: boolean) => void;
}) {
  const queue = [...(options.admissions ?? [ready('idle')])];
  const writes: { readonly data: string; readonly conditional: boolean }[] = [];
  const deps: PromptAdmissionDeps = {
    agents: {
      withRunningTerminal: (_id, _generation, use) => use(42),
    },
    observations: {
      terminalAdmission: () =>
        Effect.sync(() => (queue.length > 1 ? queue.shift()! : (queue[0] ?? ready('idle')))),
    },
    pty: {
      writeInput: (input) => {
        if (options.captureAdvanced && input.ifCaptureAt !== undefined) {
          return Effect.fail(
            new PtyWriteError({ ptyProcessId: 42, reason: 'capture_advanced', cause: null }),
          );
        }
        writes.push({ data: input.data, conditional: input.ifCaptureAt !== undefined });
        options.onWrite?.(input.data, input.ifCaptureAt !== undefined);
        return Effect.void;
      },
    },
  };
  return { deps, writes };
}

test('admitPrompt polls until ready, distinguishes readiness_timeout vs program_status_unreported, and refuses busy/gap/unavailable', async () => {
  const delayed = makeAdmissionDeps({
    admissions: [notReady('unknown'), notReady('idle'), ready('idle')],
  });
  const ok = await onTestClock(
    admitPrompt(delayed.deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'claude',
      cwd: '/repo',
      prompt: { modifiers: [], text: 'hello' },
      deadline: 1_000,
    }),
  );
  assert.ok(Result.isSuccess(ok));
  assert.equal(ok.success.incarnation, 'pty:42');
  assert.deepEqual(delayed.writes, [
    { data: '\x1b[200~hello\x1b[201~', conditional: true },
    { data: '\r', conditional: false },
  ]);

  const reportedTimeout = await onTestClock(
    admitPrompt(makeAdmissionDeps({ admissions: [notReady('idle')] }).deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'claude',
      cwd: '/repo',
      prompt: { modifiers: [], text: 'secret prompt text' },
      deadline: 500,
    }),
  );
  assert.ok(Result.isFailure(reportedTimeout));
  assert.ok(reportedTimeout.failure instanceof PromptAdmissionError);
  assert.equal(reportedTimeout.failure.code, 'agent_not_ready');
  assert.equal(reportedTimeout.failure.reason, 'readiness_timeout');
  // SafeDiagnostic never leaks prompt text.
  assert.equal(
    describeOperationalCause(reportedTimeout.failure).includes('secret prompt text'),
    false,
  );

  const unreported = await onTestClock(
    admitPrompt(makeAdmissionDeps({ admissions: [notReady('unknown')] }).deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'claude',
      cwd: '/repo',
      prompt: { modifiers: [], text: 'hello' },
      deadline: 500,
    }),
  );
  assert.ok(Result.isFailure(unreported));
  assert.ok(unreported.failure instanceof PromptAdmissionError);
  assert.equal(unreported.failure.reason, 'program_status_unreported');

  for (const [activity, reason] of [
    ['working', 'working'],
    ['blocked', 'blocked'],
  ] as const) {
    const busy = await onTestClock(
      admitPrompt(makeAdmissionDeps({ admissions: [ready(activity)] }).deps, {
        agentSessionId: 7,
        generation: 1,
        harness: 'claude',
        cwd: '/repo',
        prompt: { modifiers: [], text: 'hello' },
        deadline: 1_000,
      }),
    );
    assert.ok(Result.isFailure(busy));
    assert.ok(busy.failure instanceof PromptAdmissionError);
    assert.equal(busy.failure.code, 'agent_busy');
    assert.equal(busy.failure.reason, reason);
  }

  const advanced = await onTestClock(
    admitPrompt(makeAdmissionDeps({ admissions: [ready('idle')], captureAdvanced: true }).deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'claude',
      cwd: '/repo',
      prompt: { modifiers: [], text: 'hello' },
      deadline: 1_000,
    }),
  );
  assert.ok(Result.isFailure(advanced));
  assert.ok(advanced.failure instanceof PromptAdmissionError);
  assert.equal(advanced.failure.code, 'agent_busy');
  assert.equal(advanced.failure.reason, 'capture_advanced');

  const gap = await onTestClock(
    admitPrompt(makeAdmissionDeps({ admissions: [ready('unknown')] }).deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'claude',
      cwd: '/repo',
      prompt: { modifiers: [], text: 'hello' },
      deadline: 1_000,
    }),
  );
  assert.ok(Result.isFailure(gap));
  assert.ok(gap.failure instanceof PromptAdmissionError);
  assert.equal(gap.failure.code, 'agent_not_ready');
  assert.equal(gap.failure.reason, 'capture_gap');

  const unavailable = await onTestClock(
    admitPrompt(makeAdmissionDeps({ admissions: [ready('idle')] }).deps, {
      agentSessionId: 7,
      generation: 1,
      harness: 'unknown_harness' as AgentHarness,
      cwd: '/repo',
      prompt: { modifiers: [], text: 'hello' },
      deadline: 1_000,
    }),
  );
  assert.ok(Result.isFailure(unavailable));
  assert.ok(unavailable.failure instanceof PromptAdmissionError);
  assert.equal(unavailable.failure.code, 'agent_not_ready');
  assert.equal(unavailable.failure.reason, 'harness_unavailable');
});

test('admitPrompt completes remaining InputStep[] uninterruptibly once the first write begins', async () => {
  const writes: string[] = [];
  const firstWritten = Deferred.makeUnsafe<void>();
  const deps: PromptAdmissionDeps = {
    agents: { withRunningTerminal: (_id, _gen, use) => use(42) },
    observations: { terminalAdmission: () => Effect.succeed(ready('idle')) },
    pty: {
      writeInput: (input) =>
        Effect.sync(() => {
          writes.push(input.data);
          Deferred.doneUnsafe(firstWritten, Effect.void);
        }),
    },
  };
  await Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      admitPrompt(deps, {
        agentSessionId: 7,
        generation: 1,
        harness: 'claude',
        cwd: '/repo',
        prompt: { modifiers: [], text: 'finish me' },
        deadline: 5_000,
      }),
    );
    yield* Deferred.await(firstWritten);
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* TestClock.adjust('300 millis');
    yield* Fiber.join(interrupting);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  assert.deepEqual(writes, ['\x1b[200~finish me\x1b[201~', '\r']);
});

test('interruptTerminal writes single-Esc for claude and uninterruptible 200ms double-Esc for opencode', async () => {
  const claude = makeAdmissionDeps({});
  const claudeResult = await onTestClock(
    interruptTerminal(claude.deps, { agentSessionId: 7, generation: 1, harness: 'claude' }),
    500,
  );
  assert.ok(Result.isSuccess(claudeResult));
  assert.deepEqual(claude.writes, [{ data: '\x1b', conditional: false }]);

  const opencodeWrites: string[] = [];
  const firstEsc = Deferred.makeUnsafe<void>();
  const opencodeDeps: Pick<PromptAdmissionDeps, 'agents' | 'pty'> = {
    agents: { withRunningTerminal: (_id, _gen, use) => use(42) },
    pty: {
      writeInput: (input) =>
        Effect.sync(() => {
          opencodeWrites.push(input.data);
          Deferred.doneUnsafe(firstEsc, Effect.void);
        }),
    },
  };
  await Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      interruptTerminal(opencodeDeps, { agentSessionId: 7, generation: 1, harness: 'opencode' }),
    );
    yield* Deferred.await(firstEsc);
    const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
    yield* TestClock.adjust('200 millis');
    yield* Fiber.join(interrupting);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

  assert.deepEqual(opencodeWrites, ['\x1b', '\x1b']);
});

test('mapPtyInputFailure propagates DatabaseError, maps missing/not-running PTY codes, and logs once before AgentInputWriteError', async () => {
  const db = await Effect.runPromise(
    Effect.result(
      mapPtyInputFailure(7, new DatabaseError({ operation: 'write', cause: new Error('db') })),
    ),
  );
  assert.ok(Result.isFailure(db) && db.failure._tag === 'DatabaseError');

  const missing = await Effect.runPromise(
    Effect.result(
      mapPtyInputFailure(7, new PtyServiceError({ code: 'active_process_missing', message: 'no' })),
    ),
  );
  assert.ok(Result.isFailure(missing) && missing.failure instanceof AgentSessionError);
  assert.equal(missing.failure.code, 'active_process_missing');

  for (const code of [
    'active_process_not_running',
    'session_not_running',
    'backend_session_missing',
  ] as const) {
    const notRunning = await Effect.runPromise(
      Effect.result(mapPtyInputFailure(7, new PtyServiceError({ code, message: 'down' }))),
    );
    assert.ok(Result.isFailure(notRunning) && notRunning.failure instanceof AgentSessionError);
    assert.equal(notRunning.failure.code, 'active_process_not_running', code);
  }

  const logs = makeLogCapture();
  const writeFailed = await Effect.runPromise(
    Effect.result(
      mapPtyInputFailure(7, new PtyResizeError({ ptyProcessId: 99, cause: new Error('EPIPE') })),
    ).pipe(Effect.provide(logs.layer)),
  );
  assert.ok(Result.isFailure(writeFailed) && writeFailed.failure instanceof AgentInputWriteError);
  assert.equal(writeFailed.failure.agentSessionId, 7);
  assert.equal(writeFailed.failure.ptyProcessId, 99);
  const warnings = logs.lines.filter(
    (line) => line.message === 'Agent session terminal input write failed',
  );
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.level, 'Warn');
  assert.equal(warnings[0]?.annotations.agentSessionId, 7);
  assert.equal(warnings[0]?.annotations.ptyProcessId, 99);
});

function testSession(
  overrides: {
    readonly id?: number;
    readonly worktreeId?: number;
    readonly harness?: AgentHarness;
    readonly cwd?: string;
    readonly activePtyProcessId?: number | null;
    readonly processStatus?: SessionStatus;
  } = {},
): AgentSessionRow {
  const base = agentSessionRowForTest({
    id: overrides.id ?? 7,
    worktreeId: overrides.worktreeId ?? 3,
  });
  const activePtyProcessId =
    overrides.activePtyProcessId !== undefined
      ? overrides.activePtyProcessId
      : base.activePtyProcessId;
  return {
    ...base,
    harness: overrides.harness ?? 'claude',
    cwd: overrides.cwd ?? '/repo',
    activePtyProcessId,
    activePtyProcess:
      activePtyProcessId === null
        ? null
        : {
            id: activePtyProcessId,
            backend: 'node_pty' as const,
            backendRefJson: '{}',
            command: 'claude',
            args: [],
            argsJson: '[]',
            cwd: overrides.cwd ?? '/repo',
            status: overrides.processStatus ?? 'running',
            statusReason: null,
            exitCode: null,
            signal: null,
            logMode: 'none' as const,
            logPath: null,
            createdAt: '2026-12-06T00:00:00.000Z',
            updatedAt: '2026-12-06T00:00:00.000Z',
            exitedAt: null,
            lastSeenAt: null,
          },
  };
}

test('isControllerLiveForSession treats starting/running PTYs and live Fluidcast workers as live', () => {
  const terminal: AgentControl = { mode: 'terminal', generation: 0 };
  const liveFluidcast: AgentControl = {
    mode: 'fluidcast',
    generation: 1,
    fluidcastSessionId: 'fc-1' as FluidcastSessionId,
    since: '2026-12-06T00:00:00.000Z',
    returnInterface: 'terminal',
    hosted: {
      status: 'live',
      executionId: 'sdk-1',
      since: '2026-12-06T00:00:00.000Z',
      session: {} as LiveSdkSession,
    },
    worker: { state: 'live', status: 'idle' },
  };
  const deadFluidcast: AgentControl = {
    mode: 'fluidcast',
    generation: 1,
    fluidcastSessionId: 'fc-1' as FluidcastSessionId,
    since: '2026-12-06T00:00:00.000Z',
    returnInterface: 'terminal',
    hosted: {
      status: 'faulted',
      executionId: 'sdk-1',
      since: '2026-12-06T00:00:00.000Z',
      fault: { code: 'crashed', detail: 'crashed' },
    },
    worker: { state: 'ended', reason: 'crashed' },
  };
  assert.equal(
    isControllerLiveForSession(
      testSession({ activePtyProcessId: 10, processStatus: 'starting' }),
      terminal,
    ),
    true,
  );
  assert.equal(
    isControllerLiveForSession(
      testSession({ activePtyProcessId: 10, processStatus: 'running' }),
      terminal,
    ),
    true,
  );
  assert.equal(
    isControllerLiveForSession(
      testSession({ activePtyProcessId: 10, processStatus: 'exited' }),
      terminal,
    ),
    false,
  );
  assert.equal(
    isControllerLiveForSession(testSession({ activePtyProcessId: null }), terminal),
    false,
  );
  assert.equal(
    isControllerLiveForSession(testSession({ activePtyProcessId: null }), liveFluidcast),
    true,
  );
  assert.equal(
    isControllerLiveForSession(
      testSession({ activePtyProcessId: 10, processStatus: 'running' }),
      deadFluidcast,
    ),
    false,
  );
});

test('getAgentSessionStatus returns nullable placement, atomic view fields, and withholds died_before_start when unreadable or unobserved', async () => {
  const session = testSession({
    id: 7,
    worktreeId: 3,
    harness: 'claude',
    activePtyProcessId: null,
  });
  const terminalRegistry = {
    getGeneration: () => Effect.succeed(0),
    getVoiceOverlay: () => Effect.succeed(null),
    getHostedSdk: () => Effect.succeed(null),
  };
  const noFluidcast = { execution: () => undefined };

  const unreadableStatus = await Effect.runPromise(
    getAgentSessionStatus(
      {
        repository: {
          find: () => Effect.succeed(session),
          findPlacement: () => Effect.succeed(null),
          listPlaced: () => Effect.die('listPlaced is not used'),
        },
        registry: terminalRegistry,
        fluidcast: noFluidcast,
        observations: {
          view: () =>
            Effect.succeed(
              observationViewForTest({
                live: false,
                observed: true,
                unreadable: ['/tmp/broken.jsonl'],
                activity: 'idle',
                blockedKind: null,
              }),
            ),
        },
      },
      { agentSessionId: 7, since: '2026-12-06T00:00:00.000Z' },
    ),
  );
  assert.equal(unreadableStatus.surfaceId, null);
  assert.equal(unreadableStatus.paneId, null);
  assert.equal(unreadableStatus.live, false);
  assert.deepEqual(unreadableStatus.latestTurn, { status: 'none' });

  const deadStatus = await Effect.runPromise(
    getAgentSessionStatus(
      {
        repository: {
          find: () => Effect.succeed(session),
          findPlacement: () => Effect.succeed({ surfaceId: 2, paneId: 9 }),
          listPlaced: () => Effect.die('listPlaced is not used'),
        },
        registry: terminalRegistry,
        fluidcast: noFluidcast,
        observations: {
          view: () =>
            Effect.succeed(
              observationViewForTest({
                live: false,
                observed: true,
                unreadable: [],
                activity: 'idle',
                blockedKind: null,
              }),
            ),
        },
      },
      { agentSessionId: 7, since: '2026-12-06T00:00:00.000Z' },
    ),
  );
  assert.equal(deadStatus.surfaceId, 2);
  assert.equal(deadStatus.paneId, 9);
  assert.equal(deadStatus.latestTurn.status, 'died_before_start');
});

test('readAgentSessionConversation handles scope=all, scope=latest with/without since, failed turn, unavailable harness, and refresh failure', async () => {
  const session = testSession({ id: 7, harness: 'claude', cwd: '/repo' });
  const endedTurn: ObservedTurn = {
    ref: { agentSessionId: 7, seq: 2 },
    incarnation: 'pty:1',
    startedAt: '2026-12-06T00:01:00.000Z',
    end: { at: '2026-12-06T00:01:05.000Z', outcome: 'ended' },
    interrupted: false,
  };
  const failedTurn: ObservedTurn = {
    ref: { agentSessionId: 7, seq: 3 },
    incarnation: 'pty:1',
    startedAt: '2026-12-06T00:02:00.000Z',
    end: { at: '2026-12-06T00:02:05.000Z', outcome: 'failed', reason: 'session_died' },
    interrupted: false,
  };
  const openTurn: ObservedTurn = {
    ref: { agentSessionId: 7, seq: 4 },
    incarnation: 'pty:1',
    startedAt: '2026-12-06T00:03:00.000Z',
    end: null,
    interrupted: false,
  };

  // scope=all empty & populated
  const emptyAll = await Effect.runPromise(
    readAgentSessionConversation(
      {
        repository: { find: () => Effect.succeed(session) },
        observations: {
          refresh: () => Effect.die('refresh not used for scope=all'),
          readConversation: () => Effect.succeed([]),
        },
      },
      { agentSessionId: 7, query: { scope: 'all' } },
    ),
  );
  assert.deepEqual(emptyAll, { agentSessionId: 7, scope: 'all', messages: [] });

  const populatedAll = await Effect.runPromise(
    readAgentSessionConversation(
      {
        repository: { find: () => Effect.succeed(session) },
        observations: {
          refresh: () => Effect.die('refresh not used for scope=all'),
          readConversation: () =>
            Effect.succeed([
              { role: 'user', parts: [{ type: 'text', text: '  hi  ' }] },
              { role: 'assistant', parts: [{ type: 'text', text: '   ' }] },
              {
                role: 'assistant',
                parts: [
                  { type: 'text', text: 'a' },
                  { type: 'text', text: 'b' },
                ],
              },
            ] satisfies ConversationMessage[]),
        },
      },
      { agentSessionId: 7, query: { scope: 'all' } },
    ),
  );
  assert.deepEqual(populatedAll, {
    agentSessionId: 7,
    scope: 'all',
    messages: [
      { role: 'user', text: 'hi' },
      { role: 'assistant', text: 'a\nb' },
    ],
  });

  // scope=latest with since: settled -> reply + turn
  const latestSettled = await Effect.runPromise(
    readAgentSessionConversation(
      {
        repository: { find: () => Effect.succeed(session) },
        observations: {
          refresh: () => Effect.succeed(observationViewForTest({ turns: [endedTurn] })),
          readConversation: (_s, ref) => {
            assert.deepEqual(ref, endedTurn.ref);
            return Effect.succeed([
              { role: 'assistant', parts: [{ type: 'text', text: ' done ' }] },
            ]);
          },
        },
      },
      { agentSessionId: 7, query: { scope: 'latest', since: '2026-12-06T00:01:00.000Z' } },
    ),
  );
  assert.deepEqual(latestSettled, {
    agentSessionId: 7,
    scope: 'latest',
    reply: 'done',
    turn: {
      seq: 2,
      startedAt: endedTurn.startedAt,
      end: endedTurn.end,
      interrupted: false,
    },
  });

  // scope=latest with since: open -> turn_not_ended
  const openErr = await Effect.runPromise(
    Effect.result(
      readAgentSessionConversation(
        {
          repository: { find: () => Effect.succeed(session) },
          observations: {
            refresh: () => Effect.succeed(observationViewForTest({ turns: [openTurn] })),
            readConversation: () => Effect.die('should not read open turn'),
          },
        },
        { agentSessionId: 7, query: { scope: 'latest', since: '2026-12-06T00:03:00.000Z' } },
      ),
    ),
  );
  assert.ok(Result.isFailure(openErr));
  assert.deepEqual(openErr.failure, conversationUnavailable('turn_not_ended'));

  // scope=latest with since: none -> reply_not_found
  const noneErr = await Effect.runPromise(
    Effect.result(
      readAgentSessionConversation(
        {
          repository: { find: () => Effect.succeed(session) },
          observations: {
            refresh: () => Effect.succeed(observationViewForTest({ turns: [] })),
            readConversation: () => Effect.die('should not read'),
          },
        },
        { agentSessionId: 7, query: { scope: 'latest', since: '2026-12-06T00:03:00.000Z' } },
      ),
    ),
  );
  assert.ok(Result.isFailure(noneErr));
  assert.deepEqual(noneErr.failure, conversationUnavailable('reply_not_found'));

  // scope=latest without since: failed latest turn reads that turn ref and fails reply_not_found (never falls back to older reply)
  const failedNoFallback = await Effect.runPromise(
    Effect.result(
      readAgentSessionConversation(
        {
          repository: { find: () => Effect.succeed(session) },
          observations: {
            refresh: () =>
              Effect.succeed(observationViewForTest({ turns: [endedTurn, failedTurn] })),
            readConversation: (_s, ref) => {
              assert.deepEqual(ref, failedTurn.ref);
              return Effect.succeed([]);
            },
          },
        },
        { agentSessionId: 7, query: { scope: 'latest' } },
      ),
    ),
  );
  assert.ok(Result.isFailure(failedNoFallback));
  assert.deepEqual(failedNoFallback.failure, conversationUnavailable('reply_not_found'));

  // scope=latest without since: open turn falls back to whole-session readConversation with turn: null
  const openFallback = await Effect.runPromise(
    readAgentSessionConversation(
      {
        repository: { find: () => Effect.succeed(session) },
        observations: {
          refresh: () => Effect.succeed(observationViewForTest({ turns: [openTurn] })),
          readConversation: (_s, ref) => {
            assert.equal(ref, undefined);
            return Effect.succeed([
              { role: 'assistant', parts: [{ type: 'text', text: 'earlier' }] },
            ]);
          },
        },
      },
      { agentSessionId: 7, query: { scope: 'latest' } },
    ),
  );
  assert.deepEqual(openFallback, {
    agentSessionId: 7,
    scope: 'latest',
    reply: 'earlier',
    turn: null,
  });

  // Unavailable harness returns harness_unavailable even for scope=latest&since=...
  const unavailableHarness = await Effect.runPromise(
    Effect.result(
      readAgentSessionConversation(
        {
          repository: {
            find: () =>
              Effect.succeed(testSession({ id: 7, harness: 'retired_harness' as AgentHarness })),
          },
          observations: {
            refresh: () => Effect.die('should not refresh unavailable harness'),
            readConversation: () => Effect.die('should not read unavailable harness'),
          },
        },
        { agentSessionId: 7, query: { scope: 'latest', since: '2026-12-06T00:01:00.000Z' } },
      ),
    ),
  );
  assert.ok(Result.isFailure(unavailableHarness));
  assert.deepEqual(unavailableHarness.failure, conversationUnavailable('harness_unavailable'));

  // Refresh failure maps to observation_unavailable
  const refreshFailed = await Effect.runPromise(
    Effect.result(
      readAgentSessionConversation(
        {
          repository: { find: () => Effect.succeed(session) },
          observations: {
            refresh: () =>
              Effect.fail(
                new AgentObservationRefreshError({
                  agentSessionId: 7,
                  unreadable: ['inventory_refresh'],
                  message: 'failed',
                }),
              ),
            readConversation: () => Effect.die('should not read'),
          },
        },
        { agentSessionId: 7, query: { scope: 'latest' } },
      ),
    ),
  );
  assert.ok(Result.isFailure(refreshFailed));
  assert.deepEqual(refreshFailed.failure, conversationUnavailable('observation_unavailable'));
});

test('listAgentSessions reports native identity, controller and attention for each placed agent, filtered by attention', async () => {
  const waiting = {
    ...testSession({ id: 7, worktreeId: 3, activePtyProcessId: 10 }),
    nativeSessionIdForDiagnostics: 'native-7',
  };
  const stopped = testSession({ id: 8, worktreeId: 3, harness: 'codex', activePtyProcessId: null });
  const placed = [
    { session: waiting, surfaceId: 5, paneId: 9 },
    { session: stopped, surfaceId: 6, paneId: 11 },
  ];
  const filters: unknown[] = [];
  const deps = {
    repository: {
      find: () => Effect.die('find is not used'),
      findPlacement: () => Effect.die('findPlacement is not used'),
      listPlaced: (filter: unknown) =>
        Effect.sync(() => {
          filters.push(filter);
          return placed;
        }),
    },
    registry: {
      getGeneration: () => Effect.succeed(0),
      getVoiceOverlay: () => Effect.succeed(null),
      getHostedSdk: () => Effect.succeed(null),
    },
    fluidcast: { execution: () => undefined },
    observations: {
      view: (id: number) =>
        Effect.succeed(
          id === 7
            ? observationViewForTest({
                live: true,
                attention: 'waiting',
                activity: 'blocked',
                blockedKind: 'permission',
              })
            : observationViewForTest(),
        ),
    },
  };

  const all = await Effect.runPromise(listAgentSessions(deps, { worktreeId: 3 }));
  assert.deepEqual(all, [
    {
      agentSessionId: 7,
      harness: 'claude',
      harnessSessionId: 'native-7',
      cwd: '/repo',
      worktreeId: 3,
      mode: 'terminal',
      live: true,
      activity: 'blocked',
      attention: 'waiting',
      blockedKind: 'permission',
      surfaceId: 5,
      paneId: 9,
    },
    {
      agentSessionId: 8,
      harness: 'codex',
      harnessSessionId: null,
      cwd: '/repo',
      worktreeId: 3,
      mode: 'terminal',
      live: false,
      activity: 'idle',
      attention: 'idle',
      blockedKind: null,
      surfaceId: 6,
      paneId: 11,
    },
  ]);

  const onlyWaiting = await Effect.runPromise(listAgentSessions(deps, { attention: 'waiting' }));
  assert.deepEqual(
    onlyWaiting.map((agent) => agent.agentSessionId),
    [7],
  );
  assert.deepEqual(filters, [
    { worktreeId: 3, surfaceId: undefined },
    { worktreeId: undefined, surfaceId: undefined },
  ]);
});
