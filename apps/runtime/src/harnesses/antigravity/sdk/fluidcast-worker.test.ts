/**
 * The Antigravity worker type over a scripted `agy acp` peer and a temporary `brain/` home: directly, and driven by
 * Fluidcast's own `forwardAgentTool` (its real `makeWorkerSession`). Response and update shapes follow what agy
 * 1.5.24 sent when probed; contents are synthetic. Nothing here starts agy or reads the real `~/.gemini`.
 */
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { ToolError, ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import {
  forwardAgentTool,
  type ForwardResult,
  type TranscriptMessage,
  type WorkerEvent,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { Deferred, Effect, Exit, Fiber, Queue, Schedule, Stream, type Scope } from 'effect';
import { LanguageModel } from 'effect/ai';

import { makeLogCapture } from '../../../../test/test-support.js';
import type { RecordedSdkLine } from '../../contract.js';
import { nativeRef } from '../../native-ref.js';
import { sdkIdentityEvidence, sdkObservations } from '../../observation/sdk-events.js';
import {
  makeLiveWorker,
  WorkerSetupError,
  type InternalMessage,
  type SdkWorkerSource,
} from '../../sdk/index.js';
import { agyBrainPaths } from '../paths.js';
import type { AcpProcessExit } from './acp-process.js';
import { makeFakeAcpPeer, type FakeAcpPeer, type FakeAcpRequest } from './acp-testing.js';
import { message, spawned, steps, withHome, writeJson } from './brain-testing.js';
import {
  antigravityWorkerSource,
  composeMessage,
  type AcpTransport,
  type AntigravityWorkerSettings,
} from './fluidcast-worker.js';

const fresh = '599019c5-a7d9-4e79-8e1b-cfb1fc23be6a';
const stored = '993d165f-b041-4c4e-82b0-b6953bb6c3a0';
const childA = '21827784-720f-4149-8bc7-7a40f18ba9ce';

// ---------------------------------------------------------------------------------------------------------------
// A scripted agy
// ---------------------------------------------------------------------------------------------------------------

const modes = (ids: readonly string[] = ['default', 'accept-edits', 'plan', 'auto']) => ({
  currentModeId: 'default',
  availableModes: ids.map((id) => ({ id, name: id })),
});

type Script = (peer: FakeAcpPeer) => void;

/** agy's answers to everything but prompts: one peer per process the worker opens, all kept. */
const defaults: Script = (peer) => {
  peer.on('initialize', (request) =>
    peer.reply(request.id, {
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, sessionCapabilities: { list: {}, resume: {} } },
      agentInfo: { name: 'Antigravity ACP Server', version: '1.5.24' },
    }),
  );
  peer.on('session/list', (request) => peer.reply(request.id, { sessions: [] }));
  peer.on('session/load', (request) =>
    peer.reply(request.id, { sessionId: request.params.sessionId, modes: modes() }),
  );
  peer.on('session/new', (request) => peer.reply(request.id, { sessionId: fresh, modes: modes() }));
  peer.on('session/resume', (request) => peer.reply(request.id, { modes: modes() }));
  peer.on('session/set_mode', (request) => peer.reply(request.id, {}));
};

const scriptedAgy = (script: Script, exit?: AcpProcessExit) => {
  const peers: FakeAcpPeer[] = [];
  const open = (_cwd: string): Effect.Effect<AcpTransport, never, Scope.Scope> =>
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      defaults(peer);
      script(peer);
      peers.push(peer);
      // The process ends with the scope, as `agy acp` does when its stdin closes.
      yield* Effect.addFinalizer(() => peer.close);
      return exit === undefined
        ? peer.transport
        : { ...peer.transport, exit: Effect.succeed(exit) };
    });
  return { peers, open };
};

const workerOptions = (
  home: string,
  open: AntigravityWorkerSettings['open'],
  extra: Partial<AntigravityWorkerSettings> = {},
): AntigravityWorkerSettings => ({
  cwd: '/work/fresh',
  open,
  home,
  brainPollMs: 10,
  timing: { graceMs: 30, upstreamRetryMs: 5 },
  listSkillsTimeoutMs: 200,
  ...extra,
});

const say = (peer: FakeAcpPeer, sessionId: string, text: string) =>
  peer.update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

/** Polls until `found` holds for what we wrote. */
const awaitWritten = (
  peer: FakeAcpPeer,
  found: (written: readonly Readonly<Record<string, unknown>>[]) => boolean,
) =>
  Effect.suspend(() => (found(peer.written) ? Effect.void : Effect.fail('not yet'))).pipe(
    Effect.retry(Schedule.spaced('5 millis')),
    Effect.orDie,
  );

const prompts = (peer: FakeAcpPeer) =>
  peer.requests().filter((request) => request.method === 'session/prompt');

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

const failureOf = <E>(exit: Exit.Exit<unknown, E>): E => {
  assert.ok(Exit.isFailure(exit), 'expected a failure');
  const reason = exit.cause.reasons.find((item) => item._tag === 'Fail');
  assert.ok(reason !== undefined, 'expected a typed failure');
  return (reason as { readonly error: E }).error;
};

/** Connects, sends `messages`, and collects events through the first `Settled`. */
const connectUntilSettled = (
  options: AntigravityWorkerSettings | SdkWorkerSource,
  messages: readonly InternalMessage[],
) =>
  Effect.gen(function* () {
    const inbox = yield* Queue.unbounded<InternalMessage>();
    for (const item of messages) yield* Queue.offer(inbox, item);
    const events: WorkerEvent[] = [];
    const source =
      'connect' in options ? options : yield* Effect.orDie(antigravityWorkerSource(options));
    const exit = yield* source.connect(Stream.fromQueue(inbox)).pipe(
      Stream.takeUntil((event) => event._tag === 'Settled'),
      Stream.runForEach((event) => Effect.sync(() => events.push(event))),
      Effect.exit,
    );
    return { events, exit };
  });

const describe = (event: WorkerEvent): string => {
  switch (event._tag) {
    case 'Entry': {
      const { entry } = event;
      const at = entry.parentToolUseId ?? 'main';
      switch (entry._tag) {
        case 'text':
        case 'status':
          return `${entry._tag}@${at}:${entry.text}`;
        case 'toolCall':
        case 'toolResult':
          return `${entry._tag}@${at}:${entry.toolUseId}`;
        case 'turnEnd':
          return `turnEnd:${entry.outcome}${entry.resetsAt === undefined ? '' : `@${entry.resetsAt}`}`;
        default:
          return `${entry._tag}@${at}`;
      }
    }
    case 'Consumed':
      return `Consumed:${event.ids.join(',')}`;
    case 'BackgroundTasks':
      return `BackgroundTasks:${event.count}`;
    case 'SessionStarted':
      return `SessionStarted:${event.sessionId}`;
    case 'Settled':
      return 'Settled';
  }
};

/** A prompt answered after `before` runs: the usual shape of one agy turn. */
const answerPrompts =
  (
    before: (peer: FakeAcpPeer, request: FakeAcpRequest) => Effect.Effect<void>,
    stopReason = 'end_turn',
  ): Script =>
  (peer) =>
    peer.on('session/prompt', (request) =>
      before(peer, request).pipe(Effect.andThen(peer.reply(request.id, { stopReason }))),
    );

/**
 * A turn steered by a second prompt: agy answers the first (superseded) prompt as soon as the second arrives, then
 * goes on with the second.
 */
const steeredTurn: Script = (peer) => {
  const superseded = Deferred.makeUnsafe<void>();
  peer.on('session/prompt', (request) =>
    Effect.gen(function* () {
      if (prompts(peer).length === 1) {
        yield* say(peer, fresh, 'Working on one.');
        yield* awaitWritten(peer, () => prompts(peer).length === 2);
        yield* peer.reply(request.id, { stopReason: 'end_turn' });
        yield* Deferred.succeed(superseded, undefined);
        return;
      }
      yield* Deferred.await(superseded);
      yield* say(peer, fresh, 'Both handled.');
      yield* peer.reply(request.id, { stopReason: 'end_turn' });
    }),
  );
};

// ---------------------------------------------------------------------------------------------------------------
// composeMessage
// ---------------------------------------------------------------------------------------------------------------

test('composeMessage: plain prompts pass through; one valid modifier leads as /name', () => {
  assert.equal(composeMessage('Do it.', []), 'Do it.');
  assert.equal(composeMessage('Do it.', [{ name: 'review' }]), '/review Do it.');
  assert.equal(composeMessage('', [{ name: 'review' }]), '/review');
  assert.equal(composeMessage('\nDo it.', [{ name: 'review' }]), '/review\nDo it.');
  assert.throws(() => composeMessage('x', [{ name: 'a' }, { name: 'b' }]), /at most 1 modifier/);
  assert.throws(() => composeMessage('x', [{ name: 'Not Valid' }]), /Invalid Antigravity modifier/);
});

// ---------------------------------------------------------------------------------------------------------------
// attach
// ---------------------------------------------------------------------------------------------------------------

const storedReplay: Script = (peer) =>
  peer.on('session/load', (request) =>
    Effect.gen(function* () {
      yield* peer.update(stored, {
        sessionUpdate: 'user_message_chunk',
        content: { type: 'text', text: 'Research it.' },
      });
      yield* peer.update(stored, {
        sessionUpdate: 'tool_call',
        toolCallId: 'call_A',
        name: 'invoke_subagent',
        status: 'completed',
        rawInput: { Role: 'r' },
      });
      yield* say(peer, stored, 'The child found it.');
      yield* peer.reply(request.id, { sessionId: stored, modes: modes() });
      // Sent after the answer, as agy does: never part of the history.
      yield* say(peer, stored, 'Not history.');
    }),
  );

test('attach: recorded cwd, replayed history with the subagent nested', () =>
  withHome(async (home) => {
    spawned(home, stored, childA, 'call_A');
    steps(home, childA, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Child text.' },
    ]);
    const agy = scriptedAgy((peer) => {
      peer.on('session/list', (request) =>
        peer.reply(request.id, { sessions: [{ sessionId: stored, cwd: '/work/recorded' }] }),
      );
      storedReplay(peer);
    });
    const source = await run(
      antigravityWorkerSource(workerOptions(home, agy.open, { sessionId: stored })),
    );
    assert.equal(source.sessionId, stored);
    assert.deepEqual(
      source.history.map((entry) =>
        entry._tag === 'prompt' || entry._tag === 'text'
          ? `${entry._tag}@${entry.parentToolUseId ?? 'main'}:${entry.text}`
          : `${entry._tag}@${entry.parentToolUseId ?? 'main'}`,
      ),
      [
        'prompt@main:Research it.',
        'toolCall@main',
        'text@call_A:Child text.',
        'toolResult@main',
        'text@main:The child found it.',
      ],
    );
    const load = agy.peers[0]!.requests().find((request) => request.method === 'session/load');
    assert.equal(load?.params.cwd, '/work/recorded');
  }));

test('attach: an unlisted session loads in the worker directory', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) => {
      peer.on('session/list', (request) => peer.reply(request.id, { sessions: [] }));
      storedReplay(peer);
    });
    await run(antigravityWorkerSource(workerOptions(home, agy.open, { sessionId: stored })));
    const load = agy.peers[0]!.requests().find((request) => request.method === 'session/load');
    assert.equal(load?.params.cwd, '/work/fresh');
  }));

test('attach: -32002 is SessionNotFound; any other failure is SessionUnreadable', () =>
  withHome(async (home) => {
    const notFound = scriptedAgy((peer) => {
      peer.on('session/list', (request) => peer.reply(request.id, { sessions: [] }));
      peer.on('session/load', (request) => peer.fail(request.id, -32002, 'Resource not found'));
    });
    const missing = failureOf(
      await Effect.runPromise(
        Effect.exit(
          antigravityWorkerSource(workerOptions(home, notFound.open, { sessionId: stored })),
        ),
      ),
    );
    assert.ok(missing instanceof WorkerSetupError);
    assert.deepEqual([missing.sessionId, missing.reason], [stored, 'SessionNotFound']);

    const broken = scriptedAgy((peer) => {
      peer.on('session/list', (request) => peer.fail(request.id, -32603, 'Internal error'));
    });
    const unreadable = failureOf(
      await Effect.runPromise(
        Effect.exit(
          antigravityWorkerSource(workerOptions(home, broken.open, { sessionId: stored })),
        ),
      ),
    );
    assert.equal(unreadable.reason, 'SessionUnreadable');
  }));

// ---------------------------------------------------------------------------------------------------------------
// skills
// ---------------------------------------------------------------------------------------------------------------

test('skills: valid commands from available_commands_update; a timeout or failure is SkillsUnavailable', () =>
  withHome(async (home) => {
    const listing = scriptedAgy((peer) =>
      peer.on('session/new', (request) =>
        Effect.gen(function* () {
          yield* peer.reply(request.id, { sessionId: fresh, modes: modes() });
          yield* peer.update(stored, {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'other-session' }],
          });
          yield* peer.update(fresh, {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'goal', description: 'Set a goal' },
              { name: 'Not Valid', description: 'x' },
              { name: 'review' },
              { name: 'goal', description: 'duplicate' },
            ],
          });
        }),
      ),
    );
    const source = await run(
      antigravityWorkerSource(workerOptions(home, listing.open, { cwd: '/work/x' })),
    );
    const skills = await run(source.skills);
    assert.deepEqual(skills, [
      { name: 'goal', description: 'Set a goal' },
      { name: 'review', description: '' },
    ]);
    assert.equal(
      listing.peers[0]!.requests().find((r) => r.method === 'session/new')?.params.cwd,
      '/work/x',
    );

    const silent = scriptedAgy(() => {});
    const silentSource = await run(
      antigravityWorkerSource(
        workerOptions(home, silent.open, { cwd: '/work/x', listSkillsTimeoutMs: 50 }),
      ),
    );
    const timedOut = failureOf(await Effect.runPromise(Effect.exit(silentSource.skills)));
    assert.equal(timedOut.reason, 'TimedOut');

    const failing = scriptedAgy((peer) =>
      peer.on('session/new', (request) => peer.fail(request.id, -32603, 'nope')),
    );
    const failingSource = await run(
      antigravityWorkerSource(workerOptions(home, failing.open, { cwd: '/work/x' })),
    );
    const failed = failureOf(await Effect.runPromise(Effect.exit(failingSource.skills)));
    assert.equal(failed.reason, 'Failed');
  }));

// ---------------------------------------------------------------------------------------------------------------
// connect
// ---------------------------------------------------------------------------------------------------------------

const oneTurn = answerPrompts((peer, request) =>
  Effect.gen(function* () {
    const sessionId = request.params.sessionId as string;
    yield* peer.update(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'hmm' },
    });
    yield* peer.update(sessionId, {
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'more' },
    });
    yield* say(peer, sessionId, 'Hello ');
    yield* say(peer, sessionId, 'there.');
    yield* peer.update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_1',
      name: 'view_file',
      kind: 'read',
      status: 'in_progress',
      rawInput: { Path: '/a' },
    });
    yield* peer.update(sessionId, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_1',
      status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'file a' } }],
    });
    yield* peer.update(sessionId, {
      sessionUpdate: 'tool_call',
      toolCallId: 'call_s',
      name: 'update_steps',
      status: 'completed',
      rawInput: { steps: [{ status: 'done', title: 'Read a' }] },
    });
    yield* say(peer, sessionId, 'All done.');
    yield* peer.update(sessionId, { sessionUpdate: 'usage_update', used: 10, size: 100 });
  }),
);

test('executable: the worker runs the agy it is given, as `agy acp`, in its environment', async () => {
  const bin = mkdtempSync(join(tmpdir(), 'isagi-agy-exec-'));
  try {
    const record = join(bin, 'argv');
    const agy = join(bin, 'resolved-agy');
    // Records its arguments and environment, then exits without speaking ACP, so the listing fails.
    writeFileSync(agy, `#!/bin/sh\necho "$@ $MARKER" > "${record}"\n`, 'utf8');
    chmodSync(agy, 0o755);
    const exit = await Effect.runPromiseExit(
      antigravityWorkerSource({
        cwd: bin,
        executable: agy,
        environment: { PATH: '/usr/bin:/bin', MARKER: 'given-env' },
      }).pipe(Effect.flatMap((source) => source.skills)),
    );
    assert.ok(Exit.isFailure(exit));
    assert.equal(readFileSync(record, 'utf8').trim(), 'acp given-env');
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});

test('connect, new session: SessionStarted, auto mode, whole texts, one thinking marker, calls, turnEnd, Settled', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(oneTurn);
    const { events, exit } = await run(
      connectUntilSettled(workerOptions(home, agy.open), [{ id: 'm1', text: 'Read a.' }]),
    );
    assert.ok(Exit.isSuccess(exit));
    assert.deepEqual(events.map(describe), [
      `SessionStarted:${fresh}`,
      'Consumed:m1',
      'thinking@main',
      'text@main:Hello there.',
      'toolCall@main:call_1',
      'toolResult@main:call_1',
      'status@main:[done] Read a',
      'text@main:All done.',
      'turnEnd:success',
      'Settled',
    ]);
    const requests = agy.peers[0]!.requests();
    assert.deepEqual(
      requests.map((request) => request.method),
      ['initialize', 'session/new', 'session/set_mode', 'session/prompt'],
    );
    assert.deepEqual(requests[2]?.params, { sessionId: fresh, modeId: 'auto' });
    assert.deepEqual(requests[3]?.params, {
      sessionId: fresh,
      prompt: [{ type: 'text', text: 'Read a.' }],
    });

    // Every event decodes as Isagi's SDK observer reads recorded worker events.
    const lines: RecordedSdkLine[] = events.map((event, index) => ({
      receivedAt: new Date(Date.UTC(2026, 11, 4, 0, 0, index)).toISOString(),
      line: { _tag: 'Event', event },
    }));
    const observed = sdkObservations(lines);
    assert.deepEqual(observed.degraded, []);
    assert.deepEqual(
      observed.observations.map((observation) =>
        observation._tag === 'Activity' ? observation.state : observation._tag,
      ),
      ['working', 'done'],
    );
    const identity = sdkIdentityEvidence(
      lines.map((line) => ({ ...line, incarnation: 'sdk:exec-1' as const })),
    );
    assert.deepEqual(
      identity.timeline.map((item) => item.native),
      [nativeRef(fresh)],
    );
    assert.equal(identity.current, true);
  }));

test('connect, resumed session: session/resume, no SessionStarted, the existing ID', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) => {
      peer.on('session/list', (request) =>
        peer.reply(request.id, { sessions: [{ sessionId: stored, cwd: '/work/recorded' }] }),
      );
      oneTurn(peer);
    });
    const { events } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { sessionId: stored }), [
        { id: 'm1', text: 'Again.' },
      ]),
    );
    assert.ok(!events.some((event) => event._tag === 'SessionStarted'));
    const requests = agy.peers[1]!.requests();
    assert.deepEqual(
      requests.map((request) => request.method),
      ['initialize', 'session/resume', 'session/set_mode', 'session/prompt'],
    );
    assert.deepEqual(requests[1]?.params, {
      sessionId: stored,
      cwd: '/work/recorded',
      mcpServers: [],
    });
    assert.equal(requests[3]?.params.sessionId, stored);
  }));

test('connect, resumed after attach: earlier subagent steps are not repeated; work left unfinished or a wake left pending before the connection holds nothing', () =>
  withHome(async (home) => {
    // A subagent the TUI started and was stopped before it reported back, and an undelivered wake from a task.
    spawned(home, stored, childA, 'call_A');
    steps(home, childA, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Child text.' },
    ]);
    message(home, { inbox: stored, sender: `${stored}/task-01` });
    const agy = scriptedAgy((peer) => {
      peer.on('session/list', (request) =>
        peer.reply(request.id, { sessions: [{ sessionId: stored, cwd: '/work/recorded' }] }),
      );
      storedReplay(peer);
      oneTurn(peer);
    });
    const source = await run(
      antigravityWorkerSource(workerOptions(home, agy.open, { sessionId: stored })),
    );
    assert.ok(
      source.history.some((entry) => entry._tag === 'text' && entry.text === 'Child text.'),
    );
    const { events, exit } = await run(connectUntilSettled(source, [{ id: 'm1', text: 'Again.' }]));
    assert.ok(Exit.isSuccess(exit));
    const described = events.map(describe);
    assert.equal(described.at(-1), 'Settled');
    assert.ok(!described.includes('text@call_A:Child text.'), 'attached steps are not repeated');
    assert.ok(!described.some((item) => item.startsWith('BackgroundTasks:')), described.join('\n'));
  }));

test('connect, resumed: subagent steps already on disk are not replayed', () =>
  withHome(async (home) => {
    // Found live: a resumed connection replayed a finished subagent's whole transcript ahead of the first Consumed.
    spawned(home, stored, childA, 'call_A');
    steps(home, childA, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Child text.' },
    ]);
    message(home, { inbox: stored, sender: childA });
    const agy = scriptedAgy((peer) => oneTurn(peer));
    const { events, exit } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/work/x', sessionId: stored }), [
        { id: 'm1', text: 'Again.' },
      ]),
    );
    assert.ok(Exit.isSuccess(exit));
    const described = events.map(describe);
    assert.equal(described.at(-1), 'Settled');
    assert.ok(!described.some((item) => item.includes('@call_A')), described.join('\n'));
  }));

test('connect: the process ending logs its exit code and signal', () =>
  withHome(async (home) => {
    const logs = makeLogCapture();
    const agy = scriptedAgy((peer) => peer.on('session/prompt', () => peer.close), {
      exitCode: 137,
      signal: null,
    });
    const { exit } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Go.' },
      ]).pipe(Effect.provide(logs.layer)),
    );
    assert.equal(failureOf(exit).reason, 'AntigravityExited');
    const ended = logs.lines.find((line) => line.message === 'Antigravity worker process ended');
    assert.deepEqual(ended?.annotations, { sessionId: fresh, exitCode: 137, signal: null });
  }));

test('connect: auto mode missing or refused fails startup with AntigravityAutoModeUnavailable', () =>
  withHome(async (home) => {
    const noAuto = scriptedAgy((peer) =>
      peer.on('session/new', (request) =>
        peer.reply(request.id, { sessionId: fresh, modes: modes(['default', 'plan']) }),
      ),
    );
    const missing = await run(
      connectUntilSettled(workerOptions(home, noAuto.open, { cwd: '/w' }), []),
    );
    const fault = failureOf(missing.exit);
    assert.ok(fault instanceof ToolFault);
    assert.equal(fault.reason, 'AntigravityAutoModeUnavailable');
    assert.deepEqual(missing.events, []);

    const refused = scriptedAgy((peer) =>
      peer.on('session/set_mode', (request) => peer.fail(request.id, -32603, 'no')),
    );
    const rejected = await run(
      connectUntilSettled(workerOptions(home, refused.open, { cwd: '/w' }), []),
    );
    assert.equal(failureOf(rejected.exit).reason, 'AntigravityAutoModeUnavailable');

    const unknownSession = scriptedAgy((peer) =>
      peer.on('session/resume', (request) => peer.fail(request.id, -32002, 'Resource not found')),
    );
    const gone = await run(
      connectUntilSettled(
        workerOptions(home, unknownSession.open, { cwd: '/w', sessionId: stored }),
        [],
      ),
    );
    assert.equal(failureOf(gone.exit).reason, 'AntigravityStartup');
  }));

test('connect: permission prompts, questions and unknown requests are declined without waiting', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(
      answerPrompts((peer, request) =>
        Effect.gen(function* () {
          const sessionId = request.params.sessionId as string;
          yield* peer.send({
            id: 'perm-1',
            method: 'session/request_permission',
            params: { sessionId, toolCall: { toolCallId: 'call_1' }, options: [] },
          });
          yield* peer.send({
            id: 'perm-2',
            method: 'session/request_permission',
            params: { sessionId, toolCall: { toolCallId: 'interaction_1' }, options: [] },
          });
          yield* peer.send({ id: 'ask-1', method: 'elicitation/create', params: { sessionId } });
          yield* peer.send({ id: 'new-1', method: 'fs/read_text_file', params: { sessionId } });
          yield* awaitWritten(
            peer,
            (written) => written.filter((item) => 'result' in item || 'error' in item).length === 4,
          );
          yield* say(peer, sessionId, 'Carried on.');
        }),
      ),
    );
    const { events } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Go.' },
      ]),
    );
    assert.ok(events.map(describe).includes('text@main:Carried on.'));
    const replies = Object.fromEntries(
      agy.peers[0]!.written.flatMap((item) =>
        typeof item.id === 'string' ? [[item.id, item.result ?? item.error]] : [],
      ),
    );
    assert.deepEqual(replies['perm-1'], { outcome: { outcome: 'cancelled' } });
    assert.deepEqual(replies['perm-2'], { outcome: { outcome: 'cancelled' } });
    assert.deepEqual(replies['ask-1'], { action: 'cancel' });
    assert.equal((replies['new-1'] as { code: number }).code, -32603);
  }));

test('connect: a steering message is consumed at once; the superseded answer ends nothing', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(steeredTurn);
    const { events } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'One.' },
        { id: 'm2', text: 'Two.' },
      ]),
    );
    assert.deepEqual(events.map(describe), [
      `SessionStarted:${fresh}`,
      'Consumed:m1',
      'Consumed:m2',
      'text@main:Working on one.',
      'text@main:Both handled.',
      'turnEnd:success',
      'Settled',
    ]);
    assert.deepEqual(
      prompts(agy.peers[0]!).map(
        (request) => (request.params.prompt as { text: string }[])[0]?.text,
      ),
      ['One.', 'Two.'],
    );
  }));

test('connect: the process ending fails with AntigravityExited after every earlier update', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) =>
      peer.on('session/prompt', () =>
        Effect.gen(function* () {
          yield* peer.update(fresh, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_1',
            name: 'view_file',
            status: 'in_progress',
          });
          yield* peer.update(fresh, {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'call_1',
            status: 'completed',
          });
          yield* peer.close;
        }),
      ),
    );
    const { events, exit } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Go.' },
      ]),
    );
    assert.equal(failureOf(exit).reason, 'AntigravityExited');
    assert.deepEqual(events.map(describe), [
      `SessionStarted:${fresh}`,
      'Consumed:m1',
      'toolCall@main:call_1',
      'toolResult@main:call_1',
    ]);
  }));

test('connect: a refused prompt fails with AntigravityPromptRejected', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) =>
      peer.on('session/prompt', (request) => peer.fail(request.id, -32603, 'Internal error')),
    );
    const { exit } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Go.' },
      ]),
    );
    assert.equal(failureOf(exit).reason, 'AntigravityPromptRejected');
  }));

test('connect: interruption is teardown and records no fault', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(() => {});
    const exit = await run(
      Effect.gen(function* () {
        const events: WorkerEvent[] = [];
        const source = yield* Effect.orDie(
          antigravityWorkerSource(workerOptions(home, agy.open, { cwd: '/w' })),
        );
        const fiber = yield* source.connect(Stream.never).pipe(
          Stream.runForEach((event) => Effect.sync(() => events.push(event))),
          Effect.forkScoped,
        );
        yield* Effect.sleep('50 millis');
        assert.deepEqual(events.map(describe), [`SessionStarted:${fresh}`]);
        return yield* Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber)));
      }),
    );
    assert.ok(Exit.isFailure(exit));
    assert.ok(exit.cause.reasons.every((reason) => reason._tag === 'Interrupt'));
  }));

test('connect: an upstream ERROR_MESSAGE behind an end_turn ends the turn as usage_limit with its reset', () =>
  withHome(async (home) => {
    steps(home, fresh, [{ step_index: 0, type: 'USER_INPUT', status: 'DONE', content: 'earlier' }]);
    const agy = scriptedAgy(
      answerPrompts(() =>
        Effect.sync(() =>
          steps(home, fresh, [
            { step_index: 1, type: 'USER_INPUT', status: 'DONE', content: 'Go.' },
            {
              step_index: 2,
              type: 'ERROR_MESSAGE',
              status: 'DONE',
              created_at: '2026-12-04T00:00:00Z',
              error: 'HTTP 429 RESOURCE_EXHAUSTED quotaResetTimeStamp: 2026-12-05T00:00:00Z',
            },
          ]),
        ),
      ),
    );
    const { events } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Go.' },
      ]),
    );
    assert.deepEqual(events.map(describe).slice(-2), [
      `turnEnd:usage_limit@${Date.parse('2026-12-05T00:00:00Z') / 1000}`,
      'Settled',
    ]);
  }));

test('connect: a live subagent nests under its call, holds Settled while running, and the wake reply ends the period', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) =>
      peer.on('session/prompt', (request) =>
        Effect.gen(function* () {
          yield* peer.update(fresh, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_A',
            name: 'invoke_subagent',
            status: 'completed',
            rawInput: { Role: 'r' },
          });
          spawned(home, fresh, childA, 'call_A');
          steps(home, childA, [
            { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Child working.' },
          ]);
          yield* say(peer, fresh, 'Started a subagent.');
          yield* peer.reply(request.id, { stopReason: 'end_turn' });
          yield* Effect.sleep('80 millis');
          // The child reports back: an unread high-priority message, so agy will wake the root.
          const report = message(home, { inbox: fresh, sender: childA });
          yield* Effect.sleep('80 millis');
          // agy delivers it and the root replies on its own.
          writeJson(agyBrainPaths(fresh, home).readMarkers, { [report]: true });
          yield* say(peer, fresh, 'The subagent finished.');
          yield* peer.update(fresh, { sessionUpdate: 'usage_update', used: 1, size: 2 });
        }),
      ),
    );
    const { events } = await run(
      connectUntilSettled(workerOptions(home, agy.open, { cwd: '/w' }), [
        { id: 'm1', text: 'Delegate.' },
      ]),
    );
    const described = events.map(describe);
    // The subagent's entries and count may come before or after the turn's end; everything else is ordered.
    const ordered = described.filter(
      (item) => item !== 'BackgroundTasks:1' && item !== 'text@call_A:Child working.',
    );
    assert.deepEqual(ordered, [
      `SessionStarted:${fresh}`,
      'Consumed:m1',
      'toolCall@main:call_A',
      'toolResult@main:call_A',
      'text@main:Started a subagent.',
      'turnEnd:success',
      'BackgroundTasks:0',
      'text@main:The subagent finished.',
      'turnEnd:success',
      'Settled',
    ]);
    assert.equal(described.filter((item) => item === 'BackgroundTasks:1').length, 1);
    assert.ok(described.indexOf('BackgroundTasks:1') < described.indexOf('BackgroundTasks:0'));
    assert.ok(described.includes('text@call_A:Child working.'));
  }));

// ---------------------------------------------------------------------------------------------------------------
// Through Fluidcast's own Forward tool
// ---------------------------------------------------------------------------------------------------------------

const unusedModel = LanguageModel.make({
  generateText: () => Effect.die('unused'),
  streamText: () => Stream.die('unused'),
});

/** The Forward tool over the worker: forwards one call (`handle`) and returns its result. */
const forwardTool = (options: AntigravityWorkerSettings) =>
  Effect.gen(function* () {
    const model = yield* unusedModel;
    const source = yield* Effect.orDie(antigravityWorkerSource(options));
    const worker = yield* makeLiveWorker(source);
    const tool = yield* forwardAgentTool({
      worker,
      progress: { schedule: Schedule.spaced('1 hour') },
      hook: (handoff) => ({
        prompt: `Forwarded ${handoff.isFirstMessage ? 'first' : 'next'}.`,
        modifiers: [],
      }),
    }).pipe(Effect.provideService(LanguageModel.LanguageModel, model));
    const state = { actions: [], pendingResults: [], speakers: [], cursor: -1 } as never;
    const assign = (handle: string) =>
      tool.tool.assign!({}, { handle, state, executionId: `exec-${handle}` as never });
    const runExecution = (executionId: string, handle: string) =>
      tool.tool.run(
        {},
        {
          handle,
          executionId: executionId as never,
          awaitCommand: Effect.never,
          progress: () => Effect.succeed(true),
        },
      ) as Effect.Effect<ForwardResult, ToolError | ToolFault>;
    return { tool, assign, runExecution };
  });

test('forwardAgentTool: a forward returns the turn’s whole messages and the worker reports the new session', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(oneTurn);
    await run(
      Effect.gen(function* () {
        const { tool, assign, runExecution } = yield* forwardTool(workerOptions(home, agy.open));
        const execution = yield* assign('call_1');
        const result = yield* runExecution(execution, 'call_1');
        assert.deepEqual(result.messages, ['Hello there.', 'All done.']);
        assert.equal(yield* tool.worker.sessionId, fresh);
        const snapshot = yield* tool.worker.transcript.pipe(Stream.take(1), Stream.runCollect);
        const first = snapshot[0] as TranscriptMessage;
        assert.equal(first._tag, 'TranscriptSnapshot');
        assert.deepEqual(
          first.entries.slice(0, 2).map((entry) => entry._tag),
          ['prompt', 'thinking'],
        );
        const skills = yield* Effect.exit(tool.worker.skills);
        // The scripted agy sends no commands: listing degrades without blocking the forward.
        assert.ok(Exit.isFailure(skills));
      }),
    );
  }));

test('forwardAgentTool: a call that joins the open period steers the turn; the period ends with the last answer', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(steeredTurn);
    await run(
      Effect.gen(function* () {
        const { assign, runExecution } = yield* forwardTool(workerOptions(home, agy.open));
        const execution = yield* assign('call_1');
        yield* Effect.suspend(() => {
          const peer = agy.peers.at(-1);
          return peer !== undefined && prompts(peer).length === 1
            ? Effect.void
            : Effect.fail('not yet');
        }).pipe(Effect.retry(Schedule.spaced('5 millis')), Effect.orDie);
        const joined = yield* assign('call_2');
        assert.equal(joined, execution);
        const result = yield* runExecution(execution, 'call_1');
        assert.deepEqual(result.messages, ['Working on one.', 'Both handled.']);
      }),
    );
  }));

test('forwardAgentTool: a hidden upstream error fails the forward with the usage limit and what was written', () =>
  withHome(async (home) => {
    const agy = scriptedAgy(
      answerPrompts((peer) =>
        Effect.gen(function* () {
          yield* say(peer, fresh, 'Partial work.');
          steps(home, fresh, [
            {
              step_index: 1,
              type: 'ERROR_MESSAGE',
              status: 'DONE',
              error: 'HTTP 429 QUOTA_EXHAUSTED',
            },
          ]);
        }),
      ),
    );
    await run(
      Effect.gen(function* () {
        const { assign, runExecution } = yield* forwardTool(workerOptions(home, agy.open));
        const execution = yield* assign('call_1');
        const failure = failureOf(yield* Effect.exit(runExecution(execution, 'call_1')));
        assert.ok(failure instanceof ToolError);
        assert.match(failure.message, /usage_limit/);
        assert.match(failure.message, /Partial work\./);
      }),
    );
  }));

test('forwardAgentTool: an attached session preloads history and ready opening, then resumes it', () =>
  withHome(async (home) => {
    const agy = scriptedAgy((peer) => {
      peer.on('session/list', (request) =>
        peer.reply(request.id, { sessions: [{ sessionId: stored, cwd: '/work/recorded' }] }),
      );
      storedReplay(peer);
      oneTurn(peer);
    });
    await run(
      Effect.gen(function* () {
        const { tool, assign, runExecution } = yield* forwardTool(
          workerOptions(home, agy.open, { sessionId: stored }),
        );
        assert.equal(tool.tool.initialStart?.mode, 'ready');
        assert.deepEqual(
          tool.tool.initialStart?.mode === 'ready'
            ? tool.tool.initialStart.call.result.messages
            : [],
          ['The child found it.'],
        );
        assert.equal(yield* tool.worker.sessionId, stored);
        const execution = yield* assign('call_1');
        const result = yield* runExecution(execution, 'call_1');
        assert.deepEqual(result.messages, ['Hello there.', 'All done.']);
        const connected = agy.peers.find((peer) =>
          peer.requests().some((request) => request.method === 'session/resume'),
        );
        assert.deepEqual(
          connected?.requests().find((request) => request.method === 'session/resume')?.params,
          { sessionId: stored, cwd: '/work/recorded', mcpServers: [] },
        );
      }),
    );
  }));
