/**
 * The ACP session connection over a scripted peer. Response shapes follow what `agy acp` 1.5.24 sent when probed:
 * v1 `initialize` fields with camel- and snake-case capability duplicates, modes under `modes`, the history replayed
 * before the `session/load` answer, and `available_commands_update` / `usage_update` sent just after answering.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Exit, Fiber, Stream, type Scope } from 'effect';

import { AcpRpcFailure } from './acp-rpc.js';
import {
  AcpModeUnavailable,
  AcpSessionNotFound,
  makeAcpConnection,
  refuseServerRequest,
  shortLivedAcp,
} from './acp-session.js';
import { makeFakeAcpPeer, type FakeAcpPeer } from './acp-testing.js';
import { decodeModes, decodeSessionUpdate } from './acp-updates.js';

const sessionA = '993d165f-b041-4c4e-82b0-b6953bb6c3a0';
const sessionB = '599019c5-a7d9-4e79-8e1b-cfb1fc23be6a';

const run = <A, E>(effect: Effect.Effect<A, E, Scope.Scope>) =>
  Effect.runPromise(Effect.scoped(effect));

const connect = (peer: FakeAcpPeer) =>
  makeAcpConnection(peer.transport, { onServerRequest: refuseServerRequest });

const failureOf = <E>(exit: Exit.Exit<unknown, E>): E => {
  assert.ok(Exit.isFailure(exit), 'expected a failure');
  const reason = exit.cause.reasons[0];
  assert.equal(reason?._tag, 'Fail');
  return (reason as { readonly error: E }).error;
};

/** agy 1.5.24's `session/new` result, trimmed. */
const openedResult = (sessionId: string) => ({
  sessionId,
  models: { availableModels: [], currentModelId: 'gemini-4-neon-high' },
  modes: {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default', description: 'Asks' },
      { id: 'accept-edits', name: 'Accept edits', description: 'Edits' },
      { id: 'plan', name: 'Plan' },
      { id: 'auto', name: 'Auto' },
    ],
  },
  configOptions: [
    { id: 'model', category: 'model', type: 'select', currentValue: 'x', options: [] },
    { id: 'thought_level', category: 'thought_level', type: 'select', currentValue: 'high' },
  ],
});

test('initialize sends protocol version 1 without client fs or terminal and reads agy 1.5 v1 fields', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('initialize', (request) =>
        peer.reply(request.id, {
          protocolVersion: 1,
          agentCapabilities: {
            loadSession: true,
            load_session: true,
            sessionCapabilities: { resume: {}, close: {}, load: {}, list: {} },
          },
          agentInfo: { name: 'Antigravity ACP Server', version: '1.5.24' },
          authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
        }),
      );
      const connection = yield* connect(peer);
      const result = yield* connection.initialize();
      assert.deepEqual(result, {
        protocolVersion: 1,
        agentName: 'Antigravity ACP Server',
        agentVersion: '1.5.24',
        loadSession: true,
        sessionCapabilities: { list: true, resume: true, close: true, fork: false },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
      });
      assert.deepEqual(peer.requests()[0]?.params, {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          elicitation: { form: {} },
        },
        clientInfo: { name: 'isagi', title: 'Isagi', version: '0.0.0' },
      });
    }),
  ));

test('initialize tolerates a v2 version with snake-case-only capabilities and missing fields', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('initialize', (request) =>
        peer.reply(request.id, {
          protocolVersion: 2,
          agent_capabilities: { load_session: true, session_capabilities: { list: {} } },
        }),
      );
      const result = yield* (yield* connect(peer)).initialize();
      assert.equal(result.protocolVersion, 2);
      assert.equal(result.loadSession, true);
      assert.deepEqual(result.sessionCapabilities, {
        list: true,
        resume: false,
        close: false,
        fork: false,
      });
      assert.equal(result.agentName, null);
      assert.deepEqual(result.authMethods, []);
    }),
  ));

test('findSession follows session/list cursors and stops at a repeated or absent cursor', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/list', (request) =>
        request.params.cursor === undefined
          ? peer.reply(request.id, {
              sessions: [{ sessionId: sessionB, cwd: '/b', title: 'B' }],
              nextCursor: 'page-2',
            })
          : request.params.cursor === 'page-2'
            ? peer.reply(request.id, {
                sessions: [{ sessionId: sessionA, cwd: '/work/a', title: 'A', updatedAt: 'now' }],
                nextCursor: 'page-2',
              })
            : peer.reply(request.id, { sessions: [] }),
      );
      const connection = yield* connect(peer);
      assert.deepEqual(yield* connection.findSession(sessionA), {
        sessionId: sessionA,
        cwd: '/work/a',
        title: 'A',
        updatedAt: 'now',
      });
      const before = peer.requests().length;
      assert.equal(yield* connection.findSession('missing'), undefined);
      // Page 1, then page 2, whose repeated cursor ends the walk.
      assert.equal(peer.requests().length - before, 2);
    }),
  ));

test('loadSession captures the replay sent before its answer; other and later updates go live', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/load', (request) =>
        Effect.gen(function* () {
          yield* peer.update(sessionA, {
            sessionUpdate: 'user_message_chunk',
            content: { type: 'text', text: 'hi' },
          });
          yield* peer.update(sessionB, { sessionUpdate: 'usage_update', used: 1, size: 2 });
          yield* peer.update(sessionA, {
            sessionUpdate: 'tool_call',
            toolCallId: 'call_1',
            name: 'invoke_subagent',
            status: 'completed',
            rawInput: { Role: 'r' },
          });
          yield* peer.update(sessionA, {
            sessionUpdate: 'agent_message_chunk',
            content: { type: 'text', text: 'done' },
          });
          yield* peer.reply(request.id, openedResult(sessionA));
          yield* peer.update(sessionA, {
            sessionUpdate: 'available_commands_update',
            availableCommands: [{ name: 'goal', description: 'Set a goal' }],
          });
          yield* peer.close;
        }),
      );
      const connection = yield* connect(peer);
      const loaded = yield* connection.loadSession({ sessionId: sessionA, cwd: '/work/a' });
      assert.equal(loaded.session.sessionId, sessionA);
      assert.deepEqual(
        loaded.replay.map((update) => update.kind),
        ['user_message_chunk', 'tool_call', 'agent_message_chunk'],
      );
      assert.deepEqual(peer.requests()[0]?.params, {
        sessionId: sessionA,
        cwd: '/work/a',
        mcpServers: [],
      });
      const live = yield* Stream.runCollect(connection.updates);
      assert.deepEqual(
        live.map((notification) => [notification.sessionId, notification.update.kind]),
        [
          [sessionB, 'usage_update'],
          [sessionA, 'available_commands_update'],
        ],
      );
    }),
  ));

test('loadSession and resumeSession map -32002 and -32603 to AcpSessionNotFound; other errors stay AcpRpcFailure', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/load', (request) =>
        request.params.sessionId === sessionA
          ? peer.fail(request.id, -32002, `Session not found: ${sessionA}`)
          : request.params.sessionId === sessionB
            ? peer.fail(request.id, -32603, 'session read error')
            : peer.fail(request.id, -32000, 'other error'),
      );
      peer.on('session/resume', (request) => peer.fail(request.id, -32603, 'Session not found'));
      const connection = yield* connect(peer);
      const notFound = failureOf(
        yield* Effect.exit(connection.loadSession({ sessionId: sessionA, cwd: '/' })),
      );
      assert.ok(notFound instanceof AcpSessionNotFound);
      assert.equal(notFound.sessionId, sessionA);
      const readErr = failureOf(
        yield* Effect.exit(connection.loadSession({ sessionId: sessionB, cwd: '/' })),
      );
      assert.ok(readErr instanceof AcpSessionNotFound);
      assert.equal(readErr.sessionId, sessionB);
      const other = failureOf(
        yield* Effect.exit(connection.loadSession({ sessionId: 'session-c', cwd: '/' })),
      );
      assert.ok(other instanceof AcpRpcFailure);
      assert.equal(other.code, -32000);
      const resume = failureOf(
        yield* Effect.exit(connection.resumeSession({ sessionId: sessionA, cwd: '/' })),
      );
      assert.ok(resume instanceof AcpSessionNotFound);
    }),
  ));

test('newSession and resumeSession read modes; setMode uses session/set_mode when modes are listed', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/new', (request) => peer.reply(request.id, openedResult(sessionB)));
      peer.on('session/resume', (request) => {
        const { sessionId: _omitted, ...rest } = openedResult(sessionA);
        return peer.reply(request.id, rest);
      });
      peer.on('session/set_mode', (request) => peer.reply(request.id, {}));
      const connection = yield* connect(peer);
      const fresh = yield* connection.newSession({ cwd: '/work' });
      assert.equal(fresh.sessionId, sessionB);
      assert.equal(fresh.modes.currentModeId, 'default');
      assert.deepEqual(
        fresh.modes.available.map((mode) => mode.id),
        ['default', 'accept-edits', 'plan', 'auto'],
      );
      assert.deepEqual(fresh.modes.route, { _tag: 'SetMode' });
      const resumed = yield* connection.resumeSession({ sessionId: sessionA, cwd: '/work' });
      assert.equal(resumed.sessionId, sessionA, 'a result without its ID names the given session');
      yield* connection.setMode(fresh, 'auto');
      const setMode = peer.requests().find((request) => request.method === 'session/set_mode');
      assert.deepEqual(setMode?.params, { sessionId: sessionB, modeId: 'auto' });
    }),
  ));

test('setMode falls back to session/set_config_option when only a mode config option exists', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/set_config_option', (request) => peer.reply(request.id, {}));
      const connection = yield* connect(peer);
      const modes = decodeModes({
        configOptions: [
          { id: 'model', category: 'model', options: [{ value: 'auto', name: 'not a mode' }] },
          {
            id: 'agent_mode',
            category: 'mode',
            currentValue: 'default',
            options: [
              { value: 'default', name: 'Default' },
              { value: 'auto', name: 'Auto' },
            ],
          },
        ],
      });
      assert.deepEqual(modes.route, { _tag: 'ConfigOption', configId: 'agent_mode' });
      yield* connection.setMode({ sessionId: sessionA, modes }, 'auto');
      assert.deepEqual(peer.requests()[0]?.params, {
        sessionId: sessionA,
        configId: 'agent_mode',
        value: 'auto',
      });
    }),
  ));

test('setMode fails with AcpModeUnavailable without a request when the mode is not offered; a refusal stays AcpRpcFailure', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('session/set_mode', (request) => peer.fail(request.id, -32602, 'Invalid mode'));
      const connection = yield* connect(peer);
      const noAuto = decodeModes({
        modes: { currentModeId: 'default', availableModes: [{ id: 'default' }] },
      });
      const unavailable = failureOf(
        yield* Effect.exit(connection.setMode({ sessionId: sessionA, modes: noAuto }, 'auto')),
      );
      assert.ok(unavailable instanceof AcpModeUnavailable);
      assert.deepEqual(unavailable.available, ['default']);
      const none = failureOf(
        yield* Effect.exit(
          connection.setMode({ sessionId: sessionA, modes: decodeModes({}) }, 'auto'),
        ),
      );
      assert.ok(none instanceof AcpModeUnavailable);
      assert.equal(peer.requests().length, 0);
      const modes = decodeModes(openedResult(sessionA));
      const refused = failureOf(
        yield* Effect.exit(connection.setMode({ sessionId: sessionA, modes }, 'auto')),
      );
      assert.ok(refused instanceof AcpRpcFailure);
    }),
  ));

test('sendPrompt does not serialize: a steering prompt runs while the first is in flight', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const prompts: number[] = [];
      peer.on('session/prompt', (request) =>
        Effect.gen(function* () {
          prompts.push(request.id);
          // agy answers the superseded prompt at once when the steering prompt arrives.
          if (prompts.length === 2) {
            yield* peer.reply(prompts[0]!, { stopReason: 'end_turn' });
            yield* Effect.sleep(5);
            yield* peer.reply(prompts[1]!, { stopReason: 'max_tokens' });
          }
        }),
      );
      const connection = yield* connect(peer);
      const first = yield* Effect.forkChild(
        connection.sendPrompt({ sessionId: sessionA, text: 'first' }),
      );
      yield* Effect.yieldNow;
      const second = yield* Effect.forkChild(
        connection.sendPrompt({ sessionId: sessionA, text: 'steer' }),
      );
      assert.deepEqual(yield* Fiber.join(first), { stopReason: 'end_turn' });
      assert.deepEqual(yield* Fiber.join(second), { stopReason: 'max_tokens' });
      assert.deepEqual(
        peer.requests().map((request) => request.params),
        [
          { sessionId: sessionA, prompt: [{ type: 'text', text: 'first' }] },
          { sessionId: sessionA, prompt: [{ type: 'text', text: 'steer' }] },
        ],
      );
    }),
  ));

test('beginPrompt writes before answering; received counts every update routed to updates', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const connection = yield* connect(peer);
      assert.equal(yield* connection.received, 0);
      const answer = yield* connection.beginPrompt({ sessionId: sessionA, text: 'go' });
      const [prompt] = peer.requests();
      assert.equal(prompt?.method, 'session/prompt');
      yield* peer.update(sessionA, {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'hi' },
      });
      yield* peer.update(sessionB, { sessionUpdate: 'usage_update', used: 1, size: 2 });
      yield* peer.reply(prompt!.id, { stopReason: 'end_turn' });
      assert.deepEqual(yield* answer, { stopReason: 'end_turn' });
      // Both updates preceded the answer, so both are counted once it is in hand.
      assert.equal(yield* connection.received, 2);
    }),
  ));

test('cancel sends a session/cancel notification', () =>
  run(
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      const connection = yield* connect(peer);
      yield* connection.cancel(sessionA);
      assert.deepEqual(peer.written.at(-1), {
        jsonrpc: '2.0',
        method: 'session/cancel',
        params: { sessionId: sessionA },
      });
    }),
  ));

test('shortLivedAcp initializes, runs, and releases the transport after success and failure', async () => {
  const released: string[] = [];
  const open = (label: string) =>
    Effect.gen(function* () {
      const peer = yield* makeFakeAcpPeer;
      peer.on('initialize', (request) => peer.reply(request.id, { protocolVersion: 1 }));
      peer.on('session/new', (request) => peer.reply(request.id, openedResult(sessionB)));
      yield* Effect.addFinalizer(() => Effect.sync(() => released.push(label)));
      return peer.transport;
    });
  const session = await Effect.runPromise(
    shortLivedAcp(open('ok'), (connection, initialized) =>
      Effect.gen(function* () {
        assert.equal(initialized.protocolVersion, 1);
        return yield* connection.newSession({ cwd: '/' });
      }),
    ),
  );
  assert.equal(session.sessionId, sessionB);
  const exit = await Effect.runPromiseExit(
    shortLivedAcp(open('failed'), () => Effect.fail('boom' as const)),
  );
  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(released, ['ok', 'failed']);
});

test('decodeSessionUpdate: every known kind, the agy args fallback and unknown kinds', () => {
  assert.deepEqual(
    decodeSessionUpdate({
      sessionUpdate: 'agent_thought_chunk',
      content: { type: 'text', text: 'hm' },
    }),
    { kind: 'agent_thought_chunk', text: 'hm', content: { type: 'text', text: 'hm' } },
  );
  assert.equal(
    (
      decodeSessionUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'image' } }) as {
        text: unknown;
      }
    ).text,
    null,
  );
  assert.deepEqual(
    decodeSessionUpdate({
      sessionUpdate: 'tool_call',
      toolCallId: 'call_9',
      name: 'run_command',
      args: { CommandLine: 'ls' },
      kind: 'execute',
      status: 'in_progress',
    }),
    {
      kind: 'tool_call',
      toolCall: {
        toolCallId: 'call_9',
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { CommandLine: 'ls' },
      },
    },
  );
  assert.deepEqual(
    decodeSessionUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call_9',
      status: 'completed',
      rawOutput: { output: 'x', exit_code: 0 },
      content: [{ type: 'content' }],
    }),
    {
      kind: 'tool_call_update',
      toolCall: {
        toolCallId: 'call_9',
        status: 'completed',
        rawOutput: { output: 'x', exit_code: 0 },
        content: [{ type: 'content' }],
      },
    },
  );
  assert.equal(decodeSessionUpdate({ sessionUpdate: 'tool_call' }).kind, 'unknown');
  assert.deepEqual(
    decodeSessionUpdate({
      sessionUpdate: 'available_commands_update',
      availableCommands: [{ name: 'goal', description: 'd' }, { name: 3 }, { name: 'compact' }],
    }),
    {
      kind: 'available_commands_update',
      commands: [
        { name: 'goal', description: 'd' },
        { name: 'compact', description: null },
      ],
    },
  );
  assert.deepEqual(
    decodeSessionUpdate({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' }),
    {
      kind: 'current_mode_update',
      currentModeId: 'auto',
    },
  );
  assert.deepEqual(decodeSessionUpdate({ sessionUpdate: 'usage_update', used: 5, size: 10 }), {
    kind: 'usage_update',
    used: 5,
    size: 10,
  });
  assert.deepEqual(decodeSessionUpdate({ sessionUpdate: 'session_info_update', title: 'T' }), {
    kind: 'session_info_update',
    title: 'T',
  });
  assert.equal(decodeSessionUpdate({ sessionUpdate: 'plan', entries: [1] }).kind, 'plan');
  assert.equal(
    decodeSessionUpdate({ sessionUpdate: 'config_option_update', configOptions: [] }).kind,
    'config_option_update',
  );
  assert.deepEqual(decodeSessionUpdate({ sessionUpdate: 'future_kind', x: 1 }), {
    kind: 'unknown',
    sessionUpdate: 'future_kind',
    raw: { sessionUpdate: 'future_kind', x: 1 },
  });
  assert.equal(decodeSessionUpdate(null).kind, 'unknown');
});
