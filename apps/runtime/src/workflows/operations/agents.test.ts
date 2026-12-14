import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Clock, Effect, Fiber, Result } from 'effect';
import { TestClock } from 'effect/testing';

import type { SurfaceDetail } from '@isagi/shared/contracts';

import { admitPrompt, PromptAdmissionError } from '../../environment/index.js';
import { AgentSessionError, type StopUnlessPlacedOutcome } from '../../environment/testing.js';
import {
  AgentObservations,
  type HarnessObservationTarget,
  type HarnessPrompt,
  type ObservedTurn,
  type TerminalAdmission,
} from '../../harnesses/index.js';
import { agentObservationsTestLayer, observationViewForTest } from '../../harnesses/testing.js';
import { PtyWriteError, type ProgramStatusSnapshot } from '../../pty-processes/index.js';
import {
  makeAgentPort,
  sendAgentPrompt,
  spawnAgentSession,
  spawnStartupTimeoutMs,
  type AgentDeps,
} from './agents.js';

/**
 * Once the process has launched, spawn has the session domain stop it unless a
 * pane holds the session: a surface closed meanwhile would otherwise leave it
 * running with no pane. These drive each answer that decision can give.
 */

const emptySurface: SurfaceDetail = {
  id: 3,
  worktreeId: 1,
  title: 'Review',
  layout: null,
  activePaneId: null,
  panes: [],
};

function spawnWith(
  outcome: StopUnlessPlacedOutcome,
  launch: Pick<
    Parameters<typeof spawnAgentSession>[1],
    'harness' | 'model' | 'effort' | 'opencode'
  > = {
    harness: 'claude',
  },
) {
  const decisions: Array<{
    readonly agentSessionId: number;
    readonly execution:
      | { readonly kind: 'pty'; readonly ptyProcessId: number }
      | { readonly kind: 'sdk'; readonly executionId: string };
  }> = [];
  const launches: Array<{ readonly agentSessionId: number; readonly options: unknown }> = [];
  const deletedPanes: number[] = [];
  const reads = [Effect.succeed(emptySurface)];
  const startCalls: Array<{ readonly boot?: 'eager' | 'deferred' | undefined }> = [];
  const deps = {
    surfaces: {
      getSurfaceDetail: () => reads.shift() ?? Effect.die('unexpected surface read'),
      startPane: (input: { readonly boot?: 'eager' | 'deferred' | undefined }) =>
        Effect.sync(() => {
          startCalls.push({ boot: input.boot });
          return {
            worktreeId: 1,
            surfaceId: 3,
            paneId: 7,
            title: 'Claude',
            agentSessionId: 5,
            terminalSessionId: null,
          };
        }),
      deleteSurfacePane: (input: { readonly paneId: number }) =>
        Effect.sync(() => deletedPanes.push(input.paneId)),
    },
    agents: {
      ensureActiveExecution: (agentSessionId: number, options: unknown) =>
        Effect.sync(() => {
          launches.push({ agentSessionId, options });
          return { kind: 'pty' as const, ptyProcessId: 42 };
        }),
      requireTerminalMode: () => Effect.succeed(1),
      get: () => Effect.succeed({ cwd: '/repo' }),
      stopUnlessPlaced: (input: {
        readonly agentSessionId: number;
        readonly execution:
          | { readonly kind: 'pty'; readonly ptyProcessId: number }
          | { readonly kind: 'sdk'; readonly executionId: string };
      }) =>
        Effect.sync(() => {
          decisions.push(input);
          return outcome;
        }),
    },
  } as unknown as AgentDeps;

  return Effect.runPromise(
    Effect.result(
      spawnAgentSession(deps, {
        worktreeId: 1,
        surfaceId: 3,
        ...launch,
        prompt: { modifiers: [], text: 'Review the change.' },
        onCreated: () => Effect.void,
      }),
    ),
  ).then((result) => ({ result, decisions, deletedPanes, launches, startCalls }));
}

test("spawn launches the session's process with the model, effort and OpenCode options it was given", async () => {
  const { launches, startCalls } = await spawnWith(
    { kind: 'stopped' },
    { harness: 'opencode', model: 'openai/gpt-5', effort: 'high', opencode: { agent: 'plan' } },
  );
  assert.deepEqual(startCalls, [{ boot: 'deferred' }]);
  assert.deepEqual(launches, [
    {
      agentSessionId: 5,
      options: { model: 'openai/gpt-5', effort: 'high', opencode: { agent: 'plan' } },
    },
  ]);
});

test('spawn asks the session domain to stop its process unless the session is placed', async () => {
  const { decisions } = await spawnWith({ kind: 'stopped' });
  assert.deepEqual(decisions, [
    { agentSessionId: 5, execution: { kind: 'pty', ptyProcessId: 42 } },
  ]);
});

test('an agent whose surface was closed while it launched is reported as stopped', async () => {
  const { result } = await spawnWith({ kind: 'stopped' });
  assert.ok(Result.isFailure(result));
  assert.match(
    String(result.failure),
    /was closed while agent session 5 was starting; its process 42 was stopped/,
  );
});

test('an agent moved to another pane while it launched is reported as left running there', async () => {
  const { result, deletedPanes } = await spawnWith({ kind: 'placed', surfaceId: 9, paneId: 11 });
  assert.ok(Result.isFailure(result));
  assert.match(String(result.failure), /moved to pane 11 on surface 9 .* left running there/);
  assert.deepEqual(deletedPanes, [], 'the placement decision already settled the process');
});

test('a stop that fails is reported as a failure, not as a stop', async () => {
  const { result } = await spawnWith({
    kind: 'stop_failed',
    cause: new Error('the backend refused the signal'),
  });
  assert.ok(Result.isFailure(result));
  assert.match(
    String(result.failure),
    /its process 42 could not be stopped: the backend refused the signal/,
  );
  assert.doesNotMatch(String(result.failure), /was stopped/);
});

const snapshot = (version: number): ProgramStatusSnapshot => ({
  version,
  durableBytes: version * 10,
  pendingLoss: 0,
  at: '2026-11-29T21:00:00.000Z',
});

const ready = (
  activity: TerminalAdmission['live']['activity'],
  at: ProgramStatusSnapshot | null = snapshot(1),
): TerminalAdmission => ({ snapshot: at, live: { ready: true, activity } });

const notReady = (activity: TerminalAdmission['live']['activity']): TerminalAdmission => ({
  snapshot: snapshot(1),
  live: { ready: false, activity },
});

/**
 * Admission over fakes: `admissions` answers each `terminalAdmission` read in turn (the last one repeats), every
 * write is recorded with whether it was conditional, and `captureAdvanced` fails the conditional write.
 */
function admissionWorld(options: {
  readonly admissions: readonly TerminalAdmission[];
  readonly captureAdvanced?: boolean;
  readonly generation?: { current: number };
}) {
  const log: string[] = [];
  const reads: number[] = [];
  const writes: { readonly data: string; readonly conditional: boolean }[] = [];
  const generation = options.generation ?? { current: 4 };
  let read = 0;
  const deps = {
    agents: {
      requireTerminalMode: () => Effect.succeed(generation.current),
      get: () => Effect.succeed({ id: 5, harness: 'claude', cwd: '/repo' }),
      withRunningTerminal: <A, E, R>(
        _id: number,
        expected: number,
        use: (ptyProcessId: number) => Effect.Effect<A, E, R>,
      ) =>
        expected === generation.current
          ? Effect.suspend(() => {
              log.push('lock');
              return use(42);
            })
          : Effect.fail(
              new AgentSessionError('interaction_changed', 'refused: interaction_changed'),
            ),
    },
    observations: {
      terminalAdmission: (_session: unknown, ptyProcessId: number) =>
        Effect.sync(() => {
          reads.push(ptyProcessId);
          const answer = options.admissions[Math.min(read, options.admissions.length - 1)]!;
          read += 1;
          return answer;
        }),
    },
    pty: {
      writeInput: (input: {
        readonly ptyProcessId: number;
        readonly data: string;
        readonly ifCaptureAt?: ProgramStatusSnapshot;
      }) =>
        Effect.suspend(() => {
          if (input.ifCaptureAt !== undefined && options.captureAdvanced)
            return Effect.fail(
              new PtyWriteError({
                ptyProcessId: input.ptyProcessId,
                reason: 'capture_advanced',
                cause: null,
              }),
            );
          writes.push({ data: input.data, conditional: input.ifCaptureAt !== undefined });
          log.push('write');
          return Effect.void;
        }),
    },
  } as unknown as AgentDeps;
  return { deps, log, reads, writes };
}

/** Runs `effect` on the test clock, advancing it in 100 ms steps up to `ms`. */
function onTestClock<A, E>(effect: Effect.Effect<A, E>, ms = 35_000) {
  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(Effect.result(effect));
    for (let elapsed = 0; elapsed <= ms; elapsed += 100) yield* TestClock.adjust('100 millis');
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
}

const admit = (
  deps: AgentDeps,
  deadline = 30_000,
  prompt: HarnessPrompt = { modifiers: [], text: 'Next step.' },
) =>
  admitPrompt(deps, {
    agentSessionId: 5,
    generation: 4,
    harness: 'claude',
    cwd: '/repo',
    prompt,
    deadline,
  });

const refusal = (result: Result.Result<unknown, unknown>) =>
  Result.isFailure(result) ? String(result.failure) : 'admitted';

test('an idle, ready agent gets one bracketed paste, a pause, then Enter, with only the first write conditional', async () => {
  const world = admissionWorld({ admissions: [ready('idle')] });
  const result = await onTestClock(admit(world.deps), 1_000);
  assert.ok(Result.isSuccess(result), refusal(result));
  assert.equal(result.success.incarnation, 'pty:42');
  assert.deepEqual(world.writes, [
    { data: '\x1b[200~Next step.\x1b[201~', conditional: true },
    { data: '\r', conditional: false },
  ]);
  // Only the receiving PTY's capture was read.
  assert.ok(world.reads.every((id) => id === 42));
});

test('modifiers are pasted one by one before the text, with only the first write conditional', async () => {
  const world = admissionWorld({ admissions: [ready('idle')] });
  const result = await onTestClock(
    admit(world.deps, 30_000, {
      modifiers: [
        { kind: 'skill', name: 'review' },
        { kind: 'skill', name: 'isagi-docs' },
      ],
      text: 'Next step.',
    }),
    1_000,
  );
  assert.ok(Result.isSuccess(result), refusal(result));
  assert.deepEqual(world.writes, [
    { data: '\x1b[200~/review \x1b[201~', conditional: true },
    { data: '\x1b[200~/isagi-docs \x1b[201~', conditional: false },
    { data: '\x1b[200~Next step.\x1b[201~', conditional: false },
    { data: '\r', conditional: false },
  ]);
});

test('a busy agent is refused at once: working, or blocked on a question', async () => {
  for (const activity of ['working', 'blocked'] as const) {
    const world = admissionWorld({ admissions: [ready(activity)] });
    const result = await onTestClock(admit(world.deps), 1_000);
    assert.ok(Result.isFailure(result), activity);
    assert.ok(result.failure instanceof PromptAdmissionError, activity);
    assert.equal(result.failure.code, 'agent_busy', activity);
    assert.equal(result.failure.reason, activity, activity);
    assert.deepEqual(world.writes, [], activity);
  }
});

test('lost status refuses as capture_gap, and a PTY with no capture as program_status_unreported', async () => {
  const gap = admissionWorld({ admissions: [ready('unknown')] });
  const gapResult = await onTestClock(admit(gap.deps), 1_000);
  assert.ok(Result.isFailure(gapResult));
  assert.ok(gapResult.failure instanceof PromptAdmissionError);
  assert.equal(gapResult.failure.reason, 'capture_gap');
  const none = admissionWorld({ admissions: [ready('idle', null)] });
  const noneResult = await onTestClock(admit(none.deps), 1_000);
  assert.ok(Result.isFailure(noneResult));
  assert.ok(noneResult.failure instanceof PromptAdmissionError);
  assert.equal(noneResult.failure.reason, 'program_status_unreported');
  assert.deepEqual([...gap.writes, ...none.writes], []);
});

test('a capture that advanced between the decision and the write is agent_busy, once, with no retry', async () => {
  const world = admissionWorld({ admissions: [ready('idle')], captureAdvanced: true });
  const result = await onTestClock(admit(world.deps), 1_000);
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof PromptAdmissionError);
  assert.equal(result.failure.code, 'agent_busy');
  assert.equal(result.failure.reason, 'capture_advanced');
  assert.deepEqual(world.writes, []);
  // One readiness read and one decision read: nothing was retried.
  assert.equal(world.reads.length, 2);
});

test('admission waits for readiness, holding the lock only for each read', async () => {
  const world = admissionWorld({
    admissions: [notReady('unknown'), notReady('idle'), notReady('idle'), ready('idle')],
  });
  const result = await onTestClock(admit(world.deps), 2_000);
  assert.ok(Result.isSuccess(result), refusal(result));
  assert.deepEqual(world.log, ['lock', 'lock', 'lock', 'lock', 'lock', 'write', 'write']);
});

test('an agent never ready by the deadline is refused: agent_not_ready after a report, else unreported', async () => {
  const reported = admissionWorld({ admissions: [notReady('idle')] });
  const reportedResult = await onTestClock(admit(reported.deps, 1_000), 2_000);
  assert.ok(Result.isFailure(reportedResult));
  assert.ok(reportedResult.failure instanceof PromptAdmissionError);
  assert.equal(reportedResult.failure.code, 'agent_not_ready');
  assert.equal(reportedResult.failure.reason, 'readiness_timeout');
  const silent = admissionWorld({ admissions: [notReady('unknown')] });
  const silentResult = await onTestClock(admit(silent.deps, 1_000), 2_000);
  assert.ok(Result.isFailure(silentResult));
  assert.ok(silentResult.failure instanceof PromptAdmissionError);
  assert.equal(silentResult.failure.code, 'agent_not_ready');
  assert.equal(silentResult.failure.reason, 'program_status_unreported');
});

test('a send after an interrupt is accepted: interrupted reads as idle activity', async () => {
  // The reducer keeps an interrupted turn open, but the receiving PTY's latest report is `idle`.
  const world = admissionWorld({ admissions: [ready('idle')] });
  const result = await onTestClock(admit(world.deps), 1_000);
  assert.ok(Result.isSuccess(result), refusal(result));
});

test('a controller change while admission waits refuses the send with interaction_changed', async () => {
  const generation = { current: 4 };
  const world = admissionWorld({ admissions: [notReady('idle')], generation });
  const fiber = Effect.gen(function* () {
    const running = yield* Effect.forkChild(Effect.result(admit(world.deps)));
    yield* TestClock.adjust('100 millis');
    generation.current = 6;
    for (let step = 0; step < 5; step += 1) yield* TestClock.adjust('100 millis');
    return yield* Fiber.join(running);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
  const result = await fiber;
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof AgentSessionError);
  assert.equal(result.failure.code, 'interaction_changed');
  assert.deepEqual(world.writes, []);
});

test('a send to an agent in voice mode is refused before any admission read', async () => {
  const reads: number[] = [];
  const deps = {
    agents: {
      sendPrompt: () =>
        Effect.fail(
          new AgentSessionError('agent_in_voice_mode', 'refused: agent_in_voice_mode', {
            voiceMode: 'fluidcast',
          }),
        ),
    },
    observations: {
      terminalAdmission: () => Effect.sync(() => void reads.push(1)),
    },
  } as unknown as AgentDeps;
  const result = await Effect.runPromise(
    Effect.result(
      sendAgentPrompt(deps, { agentSessionId: 5, prompt: { modifiers: [], text: 'Next step.' } }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.ok(result.failure instanceof AgentSessionError);
  assert.equal(result.failure.code, 'agent_in_voice_mode');
  assert.deepEqual(reads, []);
});

test("a workflow's liveness reads the agent's current controller", async () => {
  const answers = [Effect.succeed(true), Effect.succeed(false), Effect.fail(new Error('gone'))];
  const port = makeAgentPort({
    agents: { isControllerLive: () => answers.shift() ?? Effect.die('unexpected read') },
  } as unknown as AgentDeps);
  const alive = await Effect.runPromise(
    Effect.all([port.isAlive(5), port.isAlive(5), port.isAlive(5)]),
  );
  assert.deepEqual(alive, [true, false, false]);
});

const turn = (incarnation: 'pty:42' | 'pty:41', startedAt: number): ObservedTurn => ({
  ref: { agentSessionId: 5, seq: 1 },
  incarnation,
  startedAt: new Date(startedAt).toISOString(),
  end: null,
  interrupted: false,
});

/**
 * A spawn on the test clock. The agent becomes ready `readyMs` after launch (never, when null); `turnsAfterSeed`
 * gives the turns observation shows once the seed is written. The pane holds the session until something deletes
 * it; after that the session domain's stop answers `stopAfterClose`. `stallPlacement` makes the placement check hang.
 */
function slowStart(options: {
  readonly readyMs: number | null;
  readonly stallPlacement?: boolean;
  readonly stopAfterClose?: StopUnlessPlacedOutcome;
  readonly turnsAfterSeed?: (sentAt: number) => readonly ObservedTurn[];
}) {
  const deletedPanes: number[] = [];
  const stops: number[] = [];
  let surfaceReads = 0;
  let launchedAt = 0;
  let seededAt: number | null = null;
  const deps = {
    surfaces: {
      getSurfaceDetail: () =>
        surfaceReads++ === 0
          ? Effect.succeed(emptySurface)
          : Effect.die('unexpected second surface read'),
      startPane: (input: { readonly boot?: 'eager' | 'deferred' | undefined }) => {
        assert.equal(input.boot, 'deferred');
        return Effect.succeed({
          worktreeId: 1,
          surfaceId: 3,
          paneId: 7,
          title: 'Claude',
          agentSessionId: 5,
          terminalSessionId: null,
        });
      },
      deleteSurfacePane: (input: { readonly paneId: number; readonly ifAgentSessionId?: number }) =>
        Effect.sync(() => {
          assert.equal(input.ifAgentSessionId, 5, 'cleanup only closes the pane holding its agent');
          deletedPanes.push(input.paneId);
          return { deletedPaneIds: [input.paneId] };
        }),
    },
    agents: {
      ensureActiveExecution: () =>
        Effect.map(Clock.currentTimeMillis, (now) => {
          launchedAt = now;
          return { kind: 'pty' as const, ptyProcessId: 42, incarnation: 'pty:42' as const };
        }),
      requireTerminalMode: () => Effect.succeed(1),
      get: () => Effect.succeed({ id: 5, harness: 'claude', cwd: '/repo' }),
      withRunningTerminal: <A, E, R>(
        _id: number,
        _generation: number,
        use: (ptyProcessId: number) => Effect.Effect<A, E, R>,
      ) => use(42),
      sendPrompt: (input: {
        readonly agentSessionId: number;
        readonly prompt: string;
        readonly modifiers: HarnessPrompt['modifiers'];
        readonly readyTimeoutMs?: number;
      }) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          admitPrompt(
            {
              agents: deps.agents,
              observations: deps.observations,
              pty: deps.pty,
            },
            {
              agentSessionId: input.agentSessionId,
              generation: 1,
              harness: 'claude',
              cwd: '/repo',
              prompt: { modifiers: input.modifiers, text: input.prompt },
              deadline: now + (input.readyTimeoutMs ?? 30_000),
            },
          ),
        ),
      stopUnlessPlaced: (input: {
        readonly execution:
          | { readonly kind: 'pty'; readonly ptyProcessId: number }
          | { readonly kind: 'sdk'; readonly executionId: string };
      }) =>
        Effect.suspend(() => {
          if (deletedPanes.length === 0)
            return options.stallPlacement
              ? Effect.never
              : Effect.succeed({ kind: 'placed', surfaceId: 3, paneId: 7 });
          if (input.execution.kind === 'pty') stops.push(input.execution.ptyProcessId);
          return Effect.succeed(options.stopAfterClose ?? { kind: 'stopped' });
        }),
    },
    observations: {
      terminalAdmission: () =>
        Effect.map(Clock.currentTimeMillis, (now) =>
          options.readyMs !== null && now - launchedAt >= options.readyMs
            ? ready('idle')
            : notReady('unknown'),
        ),
      view: () =>
        Effect.sync(() =>
          observationViewForTest({
            turns:
              seededAt === null
                ? []
                : (options.turnsAfterSeed ?? ((sentAt) => [turn('pty:42', sentAt)]))(seededAt),
            description: { displayName: 'Claude', nativeSessionId: 'native-5' },
          }),
        ),
    },
    pty: {
      writeInput: () =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          Effect.sync(() => {
            seededAt ??= now;
          }),
        ),
    },
  } as unknown as AgentDeps;

  return Effect.gen(function* () {
    const fiber = yield* Effect.forkChild(
      Effect.result(
        spawnAgentSession(deps, {
          worktreeId: 1,
          surfaceId: 3,
          harness: 'claude',
          prompt: { modifiers: [], text: 'Review the change.' },
          onCreated: () => Effect.void,
        }),
      ),
    );
    for (let elapsed = 0; elapsed <= spawnStartupTimeoutMs + 5_000; elapsed += 100)
      yield* TestClock.adjust('100 millis');
    return { result: yield* Fiber.join(fiber), deletedPanes, stops };
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
}

test('a harness slow to become ready within the startup budget still spawns, and is picked up', async () => {
  const { result, deletedPanes, stops } = await slowStart({ readyMs: 12_000 });
  assert.ok(Result.isSuccess(result), Result.isFailure(result) ? String(result.failure) : '');
  assert.equal(result.success.harnessSessionId, 'native-5');
  assert.deepEqual(deletedPanes, []);
  assert.deepEqual(stops, []);
});

test('pickup ignores a turn in another incarnation and one opened before the seed', async () => {
  const { result } = await slowStart({
    readyMs: 0,
    // A startup turn the harness opened before the seed, and a turn of an earlier process.
    turnsAfterSeed: (sentAt) => [turn('pty:42', sentAt - 1), turn('pty:41', sentAt + 5)],
  });
  assert.ok(Result.isFailure(result));
  assert.match(String(result.failure), /to start working on its prompt/);
});

test('an agent never ready within the startup budget is refused with its code, its pane closed and agent stopped', async () => {
  const { result, deletedPanes, stops } = await slowStart({ readyMs: null });
  assert.ok(Result.isFailure(result));
  assert.match(
    String(result.failure),
    /agent session 5: the agent has not reported its status \(program_status_unreported\)\. Its pane 7 was closed and its agent stopped\./,
  );
  assert.deepEqual(deletedPanes, [7]);
  assert.deepEqual(stops, [42]);
});

test('a placement check still undecided at the deadline leaves cleanup to the spawn', async () => {
  const { result, deletedPanes, stops } = await slowStart({
    readyMs: 0,
    stallPlacement: true,
  });
  assert.ok(Result.isFailure(result));
  assert.match(
    String(result.failure),
    /waiting for agent session 5 to start\. Its pane 7 was closed/,
  );
  assert.deepEqual(deletedPanes, [7]);
  assert.deepEqual(stops, [42]);
});

test('a closed pane is not reported as a stopped agent when the stop fails', async () => {
  const { result } = await slowStart({
    readyMs: null,
    stopAfterClose: { kind: 'stop_failed', cause: new Error('the backend refused the signal') },
  });
  assert.ok(Result.isFailure(result));
  assert.match(
    String(result.failure),
    /Its pane 7 was closed, but its process 42 could not be stopped: the backend refused the signal/,
  );
  assert.doesNotMatch(String(result.failure), /agent stopped/);
});

test('a Codex seed is written only after a full second of quiet idle, and a report racing the write refuses it once as agent_busy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-codex-admission-'));
  const folder = join(root, 'sessions', 'agent-sessions', '5');
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  writeFileSync(
    join(folder, 'harness.json'),
    `${JSON.stringify({ schemaVersion: 2, createdAt: '2026-11-29T21:00:00.000Z' })}\n`,
    { mode: 0o600 },
  );
  const base = Date.UTC(2026, 10, 29, 21);
  const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();
  const recordPath = join(folder, 'program-status.jsonl');
  const report = (seconds: number, payload: string) =>
    appendFileSync(
      recordPath,
      `${JSON.stringify({ schemaVersion: 1, receivedAt: at(seconds), ptyProcessId: 1, report: payload })}\n`,
    );
  report(0, 'state=idle:app=codex');
  // The capture's clock: 0.5 s for the first reads, then past the quiet second.
  let snapshots = 0;
  let version = 1;
  let capturedAt = 0;
  const target: HarnessObservationTarget = {
    agentSessionId: 5,
    harness: 'codex',
    cwd: '/repo',
    activeExecution: {
      kind: 'pty',
      incarnation: 'pty:1',
      ptyProcessId: 1,
      status: 'running',
      statusReason: null,
      since: at(0),
    },
  };
  const attempts: { readonly capturedAt: number; readonly conditional: boolean }[] = [];
  try {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        const observations = yield* AgentObservations;
        const deps = {
          agents: {
            withRunningTerminal: <A, E, R>(
              _id: number,
              _generation: number,
              use: (ptyProcessId: number) => Effect.Effect<A, E, R>,
            ) => use(1),
          },
          observations,
          pty: {
            writeInput: (input: { readonly ifCaptureAt?: { readonly version: number } }) =>
              Effect.suspend(() => {
                attempts.push({ capturedAt, conditional: input.ifCaptureAt !== undefined });
                // Codex reports `working` between the decision and the write: the capture moved on.
                report(1.3, 'state=working:app=codex');
                version += 1;
                return input.ifCaptureAt !== undefined && input.ifCaptureAt.version !== version
                  ? Effect.fail(
                      new PtyWriteError({
                        ptyProcessId: 1,
                        reason: 'capture_advanced',
                        cause: null,
                      }),
                    )
                  : Effect.void;
              }),
          },
        } as unknown as AgentDeps;
        return yield* Effect.result(
          admitPrompt(deps, {
            agentSessionId: 5,
            generation: 1,
            harness: 'codex',
            cwd: '/repo',
            prompt: { modifiers: [], text: 'Seed.' },
            deadline: Date.now() + 5_000,
          }),
        );
      }).pipe(
        Effect.provide(
          agentObservationsTestLayer({
            dataRoot: root,
            targets: () => [target],
            snapshot: () => {
              snapshots += 1;
              capturedAt = snapshots <= 3 ? 0.5 : 1.2;
              return { version, durableBytes: 0, pendingLoss: 0, at: at(capturedAt) };
            },
          }),
        ),
        Effect.scoped,
      ),
    );
    assert.ok(Result.isFailure(result));
    assert.ok(result.failure instanceof PromptAdmissionError);
    assert.equal(result.failure.code, 'agent_busy');
    assert.equal(result.failure.reason, 'capture_advanced');
    // One conditional attempt, made only once the capture had passed the quiet second; no retry, no Enter.
    assert.deepEqual(attempts, [{ capturedAt: 1.2, conditional: true }]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a PTY swapped behind the same generation is decided on its own evidence, never the previous PTY's", async () => {
  for (const nextReady of [false, true]) {
    let running = 41;
    const reads: number[] = [];
    const writes: {
      readonly ptyProcessId: number;
      readonly ifCaptureAt?: ProgramStatusSnapshot;
    }[] = [];
    const deps = {
      agents: {
        withRunningTerminal: <A, E, R>(
          _id: number,
          _generation: number,
          use: (ptyProcessId: number) => Effect.Effect<A, E, R>,
        ) => Effect.suspend(() => use(running)),
      },
      observations: {
        terminalAdmission: (_session: unknown, ptyProcessId: number) =>
          Effect.sync(() => {
            reads.push(ptyProcessId);
            // PTY A is ready during the wait; the session's running PTY becomes B before the decision.
            if (ptyProcessId === 41) {
              running = 42;
              return ready('idle', snapshot(1));
            }
            return nextReady ? ready('idle', snapshot(7)) : notReady('unknown');
          }),
      },
      pty: {
        writeInput: (input: {
          readonly ptyProcessId: number;
          readonly ifCaptureAt?: ProgramStatusSnapshot;
        }) => Effect.sync(() => void writes.push(input)),
      },
    } as unknown as AgentDeps;
    const result = await onTestClock(admit(deps), 1_000);
    assert.deepEqual(reads, [41, 42]);
    if (!nextReady) {
      assert.ok(Result.isFailure(result));
      assert.ok(result.failure instanceof PromptAdmissionError);
      assert.equal(result.failure.code, 'agent_not_ready');
      assert.equal(result.failure.reason, 'readiness_timeout');
      assert.deepEqual(writes, []);
    } else {
      assert.ok(Result.isSuccess(result), refusal(result));
      assert.equal(result.success.incarnation, 'pty:42');
      // Every write went to B, and the conditional one on B's own snapshot.
      assert.deepEqual(
        writes.map((write) => [write.ptyProcessId, write.ifCaptureAt?.version ?? null]),
        [
          [42, 7],
          [42, null],
        ],
      );
    }
  }
});

test('spawn launches and cleans up a GUI SDK execution via ActiveExecutionRef when its surface closes', async () => {
  const decisions: Array<{
    readonly agentSessionId: number;
    readonly execution:
      | { readonly kind: 'pty'; readonly ptyProcessId: number }
      | { readonly kind: 'sdk'; readonly executionId: string };
  }> = [];
  const deps = {
    surfaces: {
      getSurfaceDetail: () => Effect.succeed(emptySurface),
      startPane: () =>
        Effect.succeed({
          worktreeId: 1,
          surfaceId: 3,
          paneId: 7,
          title: 'Claude',
          agentSessionId: 5,
          terminalSessionId: null,
        }),
      deleteSurfacePane: () => Effect.void,
    },
    agents: {
      ensureActiveExecution: () =>
        Effect.succeed({
          kind: 'sdk' as const,
          executionId: 'sdk-exec-9',
          incarnation: 'sdk:sdk-exec-9' as const,
        }),
      stopUnlessPlaced: (input: {
        readonly agentSessionId: number;
        readonly execution:
          | { readonly kind: 'pty'; readonly ptyProcessId: number }
          | { readonly kind: 'sdk'; readonly executionId: string };
      }) =>
        Effect.sync(() => {
          decisions.push(input);
          return { kind: 'stopped' as const };
        }),
    },
  } as unknown as AgentDeps;

  const result = await Effect.runPromise(
    Effect.result(
      spawnAgentSession(deps, {
        worktreeId: 1,
        surfaceId: 3,
        harness: 'claude',
        prompt: { modifiers: [], text: 'Review in GUI.' },
        onCreated: () => Effect.void,
      }),
    ),
  );
  assert.ok(Result.isFailure(result));
  assert.deepEqual(decisions, [
    {
      agentSessionId: 5,
      execution: { kind: 'sdk', executionId: 'sdk-exec-9', incarnation: 'sdk:sdk-exec-9' },
    },
  ]);
  assert.match(String(result.failure), /execution sdk-exec-9 was stopped/);
});

test('sendAgentPrompt maps shared PromptAdmissionError to WorkflowOperationFailed with preserved code tokens', async () => {
  for (const [admission, expectedToken] of [
    [ready('working'), '(agent_busy)'],
    [ready('unknown'), '(capture_gap)'],
    [notReady('idle'), '(agent_not_ready)'],
  ] as const) {
    const world = admissionWorld({ admissions: [admission] });
    const deps = {
      ...world.deps,
      agents: {
        ...world.deps.agents,
        requireTerminalMode: () => Effect.succeed(4),
        get: () => Effect.succeed({ id: 5, harness: 'claude', cwd: '/repo' }),
        sendPrompt: (input: {
          readonly agentSessionId: number;
          readonly prompt: string;
          readonly modifiers: HarnessPrompt['modifiers'];
          readonly readyTimeoutMs?: number;
        }) =>
          Effect.flatMap(Clock.currentTimeMillis, (now) =>
            admitPrompt(
              {
                agents: world.deps.agents,
                observations: world.deps.observations,
                pty: world.deps.pty,
              },
              {
                agentSessionId: input.agentSessionId,
                generation: 4,
                harness: 'claude',
                cwd: '/repo',
                prompt: { modifiers: input.modifiers, text: input.prompt },
                deadline: now + (input.readyTimeoutMs ?? 30_000),
              },
            ),
          ),
      },
    } as unknown as AgentDeps;
    const result = await onTestClock(
      sendAgentPrompt(deps, { agentSessionId: 5, prompt: { modifiers: [], text: 'Next.' } }),
      35_000,
    );
    assert.ok(Result.isFailure(result), expectedToken);
    assert.equal(result.failure._tag, 'WorkflowOperationFailed', expectedToken);
    assert.ok(String(result.failure).includes(expectedToken), String(result.failure));
  }
});
