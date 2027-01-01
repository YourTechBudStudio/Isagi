import assert from 'node:assert/strict';
import test from 'node:test';

import { Deferred, Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';

import {
  agentSessionPtyWebSocketEndpoint,
  terminalSessionPtyWebSocketEndpoint,
  type PtyStreamOutputMessageSet,
} from '@isagi/shared/contracts';

import { makeFiberProbe } from '../../../test/test-support.js';
import { HarnessAdapterError } from '../../harnesses/index.js';
import { installAllowedOrigins, LivenessTimingsRef } from '../../platform/http/index.js';
import { registerInjectedWebsocket } from '../../platform/http/testing.js';
import { EntityLock } from '../../platform/locks/index.js';
import { PtyService } from '../../pty-processes/index.js';
import type { PtyAttachment } from '../../pty-processes/testing.js';
import { fakeTerminateMany } from '../../pty-processes/testing.js';
import {
  AgentSessionError,
  AgentSessionService,
  notInTerminalMode,
} from '../agent-sessions/service.js';
import { TerminalSessionService } from '../terminal-sessions/service.js';
import { agentSessionRowForTest } from '../testing.js';
import { registerPtyApi, websocketError } from './attach-route.js';
import { SessionLifecycle, type AttachTokenRecord } from './lifecycle.js';
import type { AgentSessionRow } from './types.js';

const sessionLifecycleLayer = SessionLifecycle.layerNoDeps.pipe(Layer.provide(EntityLock.layer));

type OutputSender = (message: PtyStreamOutputMessageSet) => void;

/**
 * The previous PTY API tests targeted the removed `/pty-sessions/:id` route.
 * Session-level websocket behavior is now exercised through agent/terminal
 * session services; this smoke test keeps the contract path expectations local
 * to the runtime API package while those deeper tests are rebuilt.
 */
test('PTY websocket API uses durable session-level contract routes', () => {
  assert.equal(agentSessionPtyWebSocketEndpoint.path, '/agent-sessions/:agentSessionId/attach');
  assert.equal(
    terminalSessionPtyWebSocketEndpoint.path,
    '/terminal-sessions/:terminalSessionId/attach',
  );
});

test('PTY websocket API rejects a different loopback origin before resolving a session', async () => {
  const fastify = Fastify({ logger: false });
  installAllowedOrigins(fastify, ['http://127.0.0.1:43129']);
  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, {
      runPromise: () => Promise.reject(new Error('must not run')),
    } as never);
    await fastify.ready();
    await assert.rejects(
      fastify.injectWS('/api/v1/agent-sessions/10/attach', {
        headers: { origin: 'http://127.0.0.1:43130' },
      }),
    );
  } finally {
    await fastify.close();
  }
});

test('PTY websocket API reports unsupported harness adapter failures with stable protocol code', async () => {
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(
        AgentSessionService,
        fakeAgentSessionService({
          ensureActivePtyProcess: () =>
            Effect.sleep(1).pipe(
              Effect.andThen(
                Effect.fail(
                  new HarnessAdapterError(
                    'unsupported_harness',
                    'Harness claude is not supported yet.',
                  ),
                ),
              ),
            ),
        }),
      ),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({ onAttachStarted: () => {}, attachPromise: async () => fakeAttachment() }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        return yield* lifecycle.issueAttachToken({ kind: 'agent_session', sessionId: 10 });
      }),
    );

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const message = await receiveJson(ws);
    assert.deepEqual(message, {
      type: 'error',
      code: 'unsupported_harness',
      message: 'Harness claude is not supported yet.',
    });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API reports invalid harness metadata with stable protocol code', async () => {
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(
        AgentSessionService,
        fakeAgentSessionService({
          ensureActivePtyProcess: () =>
            Effect.fail(
              new AgentSessionError('harness_metadata_invalid', 'Harness metadata is invalid.'),
            ),
        }),
      ),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({ onAttachStarted: () => {}, attachPromise: async () => fakeAttachment() }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const message = await receiveJson(ws);
    assert.deepEqual(message, {
      type: 'error',
      code: 'harness_metadata_invalid',
      message: 'Harness metadata is invalid.',
    });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API joins only the incarnation an automatic re-attach token names', async () => {
  const fastify = Fastify({ logger: false });
  const ensured: unknown[] = [];
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(
        AgentSessionService,
        fakeAgentSessionService({
          // The service refuses the named incarnation once it is no longer live (`pty:20` exited).
          ensureActivePtyProcess: (_id, options) => {
            ensured.push(options);
            return options?.expectedIncarnation === undefined
              ? Effect.succeed(21)
              : Effect.fail(
                  new AgentSessionError('process_incarnation_stale', 'pty:20 is not live.'),
                );
          },
        }),
      ),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({ onAttachStarted: () => {}, attachPromise: async () => fakeAttachment() }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        return yield* lifecycle.issueAttachToken(
          { kind: 'agent_session', sessionId: 10 },
          { expectedIncarnation: 'pty:20' },
        );
      }),
    );

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const message = await receiveJson(ws);
    assert.deepEqual(ensured, [{ expectedIncarnation: 'pty:20', controllerGeneration: undefined }]);
    assert.deepEqual(message, {
      type: 'error',
      code: 'process_incarnation_stale',
      message: 'pty:20 is not live.',
    });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API lets a pending explicit attach land after an automatic rejoin attaches', async () => {
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(
        AgentSessionService,
        fakeAgentSessionService({ get: () => Effect.sync(() => liveAgentRow(20)) }),
      ),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({ onAttachStarted: () => {}, attachPromise: async () => fakeAttachment() }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    // A Reconnect has claimed; before its socket arrives, a background rejoin claims and attaches.
    // The rejoin's stale-process check runs under the admission lock: re-acquiring it there would
    // hang this test at the preamble wait.
    const explicit = await issueAgentAttachToken(runtime, 10);
    const rejoin = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        return yield* lifecycle.issueAttachToken(
          { kind: 'agent_session', sessionId: 10 },
          { expectedIncarnation: 'pty:20' },
        );
      }),
    );
    const rejoinWs = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${rejoin.token}`,
    );
    const rejoinMessages = collectJsonMessages(rejoinWs);
    await rejoinMessages.waitForCount(1, 'rejoin session preamble');
    assert.equal((rejoinMessages.items[0] as { type: string }).type, 'session');

    const explicitWs = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${explicit.token}`,
    );
    const explicitMessages = collectJsonMessages(explicitWs);
    await explicitMessages.waitForCount(1, 'explicit session preamble');

    // The explicit attach wins: it lands, and the rejoin is the one moved aside.
    assert.equal((explicitMessages.items[0] as { type: string }).type, 'session');
    await rejoinMessages.waitForCount(2, 'rejoin moved');
    assert.deepEqual(rejoinMessages.items[1], { type: 'error', code: 'session_attachment_moved' });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API refuses a rejoin whose process was replaced before it attached', async () => {
  const fastify = Fastify({ logger: false });
  let activePty = 20;
  let moved = 0;
  const planGate = Effect.runSync(Deferred.make<void>());
  const planStarted = Effect.runSync(Deferred.make<void>());
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(
        AgentSessionService,
        fakeAgentSessionService({ get: () => Effect.sync(() => liveAgentRow(activePty)) }),
      ),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {},
          attachPromise: async () => fakeAttachment(),
          // The rejoin socket has resolved `pty:20` and is planning its attach when the world moves on.
          planGate: Deferred.succeed(planStarted, undefined).pipe(
            Effect.andThen(Deferred.await(planGate)),
          ),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const rejoin = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        return yield* lifecycle.issueAttachToken(
          { kind: 'agent_session', sessionId: 10 },
          { expectedIncarnation: 'pty:20' },
        );
      }),
    );
    const rejoinWs = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${rejoin.token}`,
    );
    const rejoinMessages = collectJsonMessages(rejoinWs);
    await runtime.runPromise(Deferred.await(planStarted));

    // Process 20 exits; a Reconnect launches process 21 and attaches to it.
    activePty = 21;
    await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        yield* lifecycle.registerActiveAttachment({
          key: { kind: 'agent_session', sessionId: 10 },
          handle: { moved: Effect.sync(() => moved++) },
          incarnation: 'pty:21',
        });
      }),
    );
    await runtime.runPromise(Deferred.succeed(planGate, undefined));

    await rejoinMessages.waitForCount(2, 'rejoin refusal');
    assert.deepEqual(rejoinMessages.items[1], {
      type: 'error',
      code: 'process_incarnation_stale',
      message: 'Session 10 is no longer running pty:20.',
    });
    assert.equal(moved, 0, "the newer process's holder keeps its attachment");
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API detaches an attachment that resolves after socket close', async () => {
  let markAttachStarted!: () => void;
  let resolveAttach!: () => void;
  let detached = false;
  const attachStarted = new Promise<void>((resolve) => {
    markAttachStarted = resolve;
  });
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: markAttachStarted,
          attachPromise: () =>
            new Promise((resolveAttachment) => {
              resolveAttach = () => resolveAttachment(fakeAttachment(() => (detached = true)));
            }),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        return yield* lifecycle.issueAttachToken({ kind: 'agent_session', sessionId: 10 });
      }),
    );

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    await attachStarted;
    const closed = new Promise<void>((resolve) => ws.once('close', () => resolve()));
    ws.terminate();
    await closed;
    resolveAttach();
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(detached, true);
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API preserves session replay before live output ordering', async () => {
  let liveSend: OutputSender | null = null;
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {},
          attachPromise: async () =>
            fakeAttachment(() => {
              liveSend = null;
            }),
          onAttachSend: (send) => {
            liveSend = send;
          },
          replay: (send) =>
            Effect.sync(() => {
              send({ type: 'replay_start', bytes: 5 });
              send({ type: 'output', data: 'hello', replay: true });
              send({ type: 'replay_end' });
            }),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const messages = collectJsonMessages(ws);
    await messages.waitForCount(4, 'session replay messages');
    // The first message binds the stream to the process the attach resolved (the fake's 20).
    assert.deepEqual(messages.items[0], {
      type: 'session',
      status: 'running',
      processIncarnation: 'pty:20',
      exitCode: null,
      signal: null,
    });
    assert.deepEqual(messages.items[1], { type: 'replay_start', bytes: 5 });
    assert.deepEqual(messages.items[2], {
      type: 'output',
      data: 'hello',
      replay: true,
    });
    assert.deepEqual(messages.items[3], { type: 'replay_end' });

    assert.ok(liveSend);
    (liveSend as OutputSender)({ type: 'output', data: ' live' });
    await messages.waitForCount(5, 'live output');
    assert.deepEqual(messages.items[4], { type: 'output', data: ' live' });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API buffers client input until live attach completes', async () => {
  let markAttachStarted!: () => void;
  let resolveAttach!: () => void;
  const attachStarted = new Promise<void>((resolve) => {
    markAttachStarted = resolve;
  });
  const writes: string[] = [];
  const resizes: Array<{ cols: number; rows: number }> = [];
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: markAttachStarted,
          attachPromise: () =>
            new Promise((resolveAttachment) => {
              resolveAttach = () => resolveAttachment(fakeAttachment());
            }),
          write: (data) =>
            Effect.sync(() => {
              writes.push(data);
            }),
          resize: (size) =>
            Effect.sync(() => {
              resizes.push(size);
            }),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    await attachStarted;
    ws.send(JSON.stringify({ type: 'input', data: 'abc' }));
    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    assert.deepEqual(writes, []);
    assert.deepEqual(resizes, []);

    resolveAttach();
    await waitUntil(() => writes.length === 1 && resizes.length === 1, 'buffered input flush');
    assert.deepEqual(writes, ['abc']);
    assert.deepEqual(resizes, [{ cols: 120, rows: 40 }]);
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API supersede detaches the displaced viewer before the replacement attaches', async () => {
  let active = false;
  let activeSend: OutputSender | null = null;
  let attachCalls = 0;
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {},
          attachPromise: async () => {
            if (active) throw new Error('session_already_attached');
            active = true;
            attachCalls++;
            return fakeAttachment(() => {
              active = false;
              activeSend = null;
            });
          },
          onAttachSend: (send) => {
            activeSend = send;
          },
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const firstToken = await issueAgentAttachToken(runtime, 10);
    const first = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${firstToken.token}`,
    );
    const firstMessages = collectJsonMessages(first);
    await waitUntil(() => attachCalls === 1, 'first attachment');

    const secondToken = await issueAgentAttachToken(runtime, 10);
    const firstClosed = onceClose(first);
    const second = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${secondToken.token}`,
    );
    const secondMessages = collectJsonMessages(second);

    await firstMessages.waitForType('error', 'first moved error');
    assert.deepEqual(firstMessages.items.at(-1), {
      type: 'error',
      code: 'session_attachment_moved',
    });
    await firstClosed;
    await waitUntil(() => attachCalls === 2, 'replacement attachment');

    assert.ok(activeSend);
    (activeSend as OutputSender)({ type: 'output', data: 'replacement-live' });
    await secondMessages.waitForType('output', 'replacement live output');
    assert.deepEqual(secondMessages.items.at(-1), {
      type: 'output',
      data: 'replacement-live',
    });
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('a client that vanished is released, so its process can be rejoined; one that answers keeps it', async () => {
  const key = { kind: 'agent_session' as const, sessionId: 10 };
  let detached = 0;
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {},
          attachPromise: async () => fakeAttachment(() => (detached += 1)),
        }),
      ),
      sessionLifecycleLayer,
      Layer.succeed(LivenessTimingsRef, {
        interval: 50,
        missedChecks: 3,
        missedChecksWhileSending: 3,
      }),
    ),
  );
  const lifecycle = <A, E>(
    use: (service: SessionLifecycle['Service']) => Effect.Effect<A, E>,
  ): Promise<A> => runtime.runPromise(SessionLifecycle.use(use));
  /** What an automatic rejoin of the attached process is told. */
  const rejoin = async () => {
    const attached = await lifecycle((service) =>
      service.displaceObsoleteAttachment(key, incarnation).pipe(Effect.result),
    );
    return attached._tag === 'Success' ? 'allowed' : attached.failure.code;
  };
  let incarnation = '' as Parameters<SessionLifecycle['Service']['displaceObsoleteAttachment']>[1];

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);
    const client = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    // An injected client, unlike a browser, answers pings only when told to.
    const answer = () => client.pong();
    client.on('ping', answer);
    const messages = collectJsonMessages(client);
    await messages.waitForType('session', 'session preamble');
    incarnation = (messages.items[0] as { processIncarnation: typeof incarnation })
      .processIncarnation;
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(detached, 0, 'a client that answers pings is kept');
    assert.equal(await rejoin(), 'session_already_attached');

    // The phone sleeps: nothing is answered, and no close is ever sent.
    client.off('ping', answer);
    await waitUntil(() => detached === 1, 'release of the vanished client');
    assert.equal(await rejoin(), 'allowed');
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('closing an attach socket mid-replay releases its subscription and replay fiber', async () => {
  let detached = false;
  let replayInterrupted = false;
  const fiberProbe = makeFiberProbe();
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          planReplayBytes: 0,
          onAttachStarted: () => {},
          attachPromise: async () => fakeAttachment(() => (detached = true), 5),
          replay: (send) =>
            Effect.sync(() => send({ type: 'replay_start', bytes: 5 })).pipe(
              Effect.andThen(Effect.never),
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  replayInterrupted = true;
                }),
              ),
            ),
        }),
      ),
      sessionLifecycleLayer,
      fiberProbe.layer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);
    const fibersBeforeConnect = fiberProbe.counts.active;

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const messages = collectJsonMessages(ws);
    await messages.waitForType('replay_start', 'replay start');
    assert.equal(detached, false);
    assert.ok(fiberProbe.counts.active > fibersBeforeConnect);

    const closed = onceClose(ws);
    ws.terminate();
    await closed;
    await waitUntil(
      () => detached && replayInterrupted && fiberProbe.counts.active === fibersBeforeConnect,
      'attachment release and connection fibers ending',
    );
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('input sent before replay ends is applied after replay, in order', async () => {
  const journal: string[] = [];
  let releaseReplay!: () => void;
  const replayGate = new Promise<void>((resolve) => {
    releaseReplay = resolve;
  });
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, fakeAgentSessionService()),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          planReplayBytes: 0,
          onAttachStarted: () => {},
          attachPromise: async () => fakeAttachment(() => {}, 5),
          replay: (send) =>
            Effect.gen(function* () {
              send({ type: 'replay_start', bytes: 5 });
              journal.push('replay_start');
              yield* Effect.promise(() => replayGate);
              send({ type: 'output', data: 'hello', replay: true });
              send({ type: 'replay_end' });
              journal.push('replay_end');
            }),
          write: (data) =>
            Effect.sync(() => {
              journal.push(`write:${data}`);
            }),
          resize: ({ cols, rows }) =>
            Effect.sync(() => {
              journal.push(`resize:${cols}x${rows}`);
            }),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10);

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const messages = collectJsonMessages(ws);
    await messages.waitForType('replay_start', 'replay start');
    ws.send(JSON.stringify({ type: 'input', data: 'a' }));
    ws.send(JSON.stringify({ type: 'resize', cols: 120, rows: 40 }));
    ws.send(JSON.stringify({ type: 'input', data: 'b' }));
    // Frames are decoded in arrival order, so once this malformed one is answered the three above are queued.
    ws.send('{');
    await messages.waitForType('error', 'invalid message error');
    assert.deepEqual(messages.items.at(-1), { type: 'error', code: 'invalid_message' });
    assert.deepEqual(journal, ['replay_start']);

    releaseReplay();
    await waitUntil(() => journal.length === 5, 'queued input applied');
    assert.deepEqual(journal, [
      'replay_start',
      'replay_end',
      'write:a',
      'resize:120x40',
      'write:b',
    ]);
    await messages.waitForType('replay_end', 'replay end');
    assert.deepEqual(
      messages.items.filter(
        (item) =>
          typeof item === 'object' && item !== null && 'type' in item && item.type !== 'error',
      ),
      [
        {
          type: 'session',
          status: 'running',
          processIncarnation: 'pty:20',
          exitCode: null,
          signal: null,
        },
        { type: 'replay_start', bytes: 5 },
        { type: 'output', data: 'hello', replay: true },
        { type: 'replay_end' },
      ],
    );
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API refuses a token issued before the agent changed controllers', async () => {
  const fastify = Fastify({ logger: false });
  const controller = fakeAgentController();
  let attachStarted = false;
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, controller.service),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {
            attachStarted = true;
          },
          attachPromise: async () => fakeAttachment(),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10, {
      controllerGeneration: 0,
    });
    // Terminal → Fluidcast → terminal before the socket arrives: the mode matches again, the controller does not.
    controller.state = { mode: 'terminal', generation: 2 };

    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    assert.deepEqual(await receiveJson(ws), {
      type: 'error',
      code: 'process_incarnation_stale',
      message: 'Agent session 10 changed controllers after this request was made.',
    });
    assert.equal(attachStarted, false);
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API refuses at final admission an attach whose controller changed before it attached', async () => {
  const fastify = Fastify({ logger: false });
  const controller = fakeAgentController();
  let attachStarted = false;
  let holderMoved = 0;
  const planGate = Effect.runSync(Deferred.make<void>());
  const planStarted = Effect.runSync(Deferred.make<void>());
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, controller.service),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      Layer.succeed(
        PtyService,
        fakePtyService({
          onAttachStarted: () => {
            attachStarted = true;
          },
          attachPromise: async () => fakeAttachment(),
          planGate: Deferred.succeed(planStarted, undefined).pipe(
            Effect.andThen(Deferred.await(planGate)),
          ),
        }),
      ),
      sessionLifecycleLayer,
    ),
  );
  const agentKey = { kind: 'agent_session', sessionId: 10 } as const;

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    // An earlier viewer holds the session; the refused attach must leave it be.
    await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        yield* lifecycle.registerActiveAttachment({
          key: agentKey,
          incarnation: 'pty:20',
          handle: {
            moved: Effect.sync(() => {
              holderMoved++;
            }),
          },
        });
      }),
    );
    const token = await issueAgentAttachToken(runtime, 10, {
      controllerGeneration: 0,
    });
    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    const messages = collectJsonMessages(ws);
    // The token is consumed and the process resolved; the switch lands before the socket attaches.
    await runtime.runPromise(Deferred.await(planStarted));
    await runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        yield* lifecycle.withRestoreLock(
          agentKey,
          Effect.sync(() => {
            controller.state = { mode: 'fluidcast', generation: 1 };
          }),
        );
      }),
    );
    await runtime.runPromise(Deferred.succeed(planGate, undefined));

    await messages.waitForType('error', 'final admission refusal');
    assert.deepEqual(messages.items.at(-1), {
      type: 'error',
      code: 'process_incarnation_stale',
      message: notInTerminalMode(10, 'fluidcast').message,
    });
    assert.equal(attachStarted, false);
    assert.equal(holderMoved, 0);
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
});

test('PTY websocket API runs a switch queued behind final admission after registration, and its termination ends the attachment', async () => {
  const fastify = Fastify({ logger: false });
  const controller = fakeAgentController();
  const events: string[] = [];
  const attachGate = Effect.runSync(Deferred.make<void>());
  const attachStarted = Effect.runSync(Deferred.make<void>());
  let current: ReturnType<typeof fakeAttachment> | null = null;
  const pty = fakePtyService({
    onAttachStarted: () => {
      Effect.runSync(Deferred.succeed(attachStarted, undefined));
    },
    attachPromise: async () => {
      await Effect.runPromise(Deferred.await(attachGate));
      current = fakeAttachment(() => events.push('attachment released'));
      return current;
    },
  });
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      Layer.succeed(AgentSessionService, controller.service),
      Layer.succeed(TerminalSessionService, fakeTerminalSessionService()),
      // Like `PtyService.terminate`, terminating the process first detaches its active attachment.
      Layer.succeed(PtyService, {
        ...pty,
        terminate: () =>
          Effect.suspend(() => current?.detach ?? Effect.void).pipe(
            Effect.as('terminated_live' as const),
          ),
      }),
      sessionLifecycleLayer,
    ),
  );
  const agentKey = { kind: 'agent_session', sessionId: 10 } as const;

  try {
    await registerInjectedWebsocket(fastify);
    registerPtyApi(fastify, runtime as never);
    await fastify.ready();
    const token = await issueAgentAttachToken(runtime, 10, {
      controllerGeneration: 0,
    });
    const ws = await fastify.injectWS(
      `/api/v1/agent-sessions/10/attach?attachToken=${token.token}`,
    );
    collectJsonMessages(ws);
    // Final admission holds the agent's lock while the PTY attach is pending.
    await runtime.runPromise(Deferred.await(attachStarted));
    const switched = runtime.runPromise(
      Effect.gen(function* () {
        const lifecycle = yield* SessionLifecycle;
        const ptyService = yield* PtyService;
        yield* lifecycle.withRestoreLock(
          agentKey,
          Effect.gen(function* () {
            events.push(
              (yield* lifecycle.hasActiveAttachment(agentKey))
                ? 'switch after registration'
                : 'switch before registration',
            );
            controller.state = { mode: 'fluidcast', generation: 1 };
            yield* ptyService.terminate({ ptyProcessId: 20 } as never);
          }),
        );
      }),
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(events, [], 'the switch waits for final admission');

    await runtime.runPromise(Deferred.succeed(attachGate, undefined));
    await switched;
    assert.deepEqual(events, ['switch after registration', 'attachment released']);
  } finally {
    // Never leave the attach pending, so a failed assertion fails instead of hanging the close.
    await runtime.runPromise(Deferred.succeed(attachGate, undefined));
    await fastify.close();
    await runtime.dispose();
  }
});

/**
 * An agent service whose terminal gates follow a mutable interaction state, as the real service's
 * do: `ensureActivePtyProcess` and `requireTerminalMode` refuse outside terminal mode or at another
 * generation than the caller's.
 */
function fakeAgentController() {
  const controller = {
    state: { mode: 'terminal', generation: 0 } as {
      mode: 'terminal' | 'fluidcast';
      generation: number;
    },
    service: undefined as unknown as AgentSessionService['Service'],
  };
  const requireTerminalMode = (agentSessionId: number, expectedGeneration?: number) =>
    Effect.suspend(() => {
      const { mode, generation } = controller.state;
      if (mode !== 'terminal') return Effect.fail(notInTerminalMode(agentSessionId, mode));
      if (expectedGeneration !== undefined && expectedGeneration !== generation)
        return Effect.fail(
          new AgentSessionError(
            'interaction_changed',
            `Agent session ${agentSessionId} changed controllers after this request was made.`,
          ),
        );
      return Effect.succeed(generation);
    });
  controller.service = fakeAgentSessionService({
    requireTerminalMode,
    ensureActivePtyProcess: (agentSessionId, options) =>
      requireTerminalMode(agentSessionId, options?.controllerGeneration).pipe(Effect.as(20)),
  });
  return controller;
}

function fakeAgentSessionService(
  overrides: Partial<AgentSessionService['Service']> = {},
): AgentSessionService['Service'] {
  return {
    startFresh: () => Effect.die('startFresh is not used'),
    get: () => Effect.die('get is not used'),
    ensureActivePtyProcess: () => Effect.succeed(20),
    ensureActiveExecution: () =>
      Effect.succeed({ kind: 'pty' as const, ptyProcessId: 20, incarnation: 'pty:20' as const }),
    openGuiSession: () => Effect.die('openGuiSession is not used'),
    listResumableGuiSessions: () => Effect.die('listResumableGuiSessions is not used'),
    resumeGuiSession: () => Effect.die('resumeGuiSession is not used'),
    resetGuiSession: () => Effect.die('resetGuiSession is not used'),
    requireTerminalMode: () => Effect.succeed(0),
    requireGuiSession: () => Effect.die('requireGuiSession is not used'),
    withRunningTerminal: (_agentSessionId, _generation, use) => use(20),
    isControllerLive: () => Effect.succeed(true),
    getStatus: () => Effect.die('getStatus is not used'),
    list: () => Effect.die('list is not used'),
    sendPrompt: () => Effect.die('sendPrompt is not used'),
    readConversation: () => Effect.die('readConversation is not used'),
    interrupt: () => Effect.die('interrupt is not used'),
    stopUnlessPlaced: () => Effect.die('stopUnlessPlaced is not used'),
    setInteractionMode: () => Effect.die('agent setInteractionMode is not used'),
    releaseControllers: () => Effect.void,
    holdWorktreesForDeletion: () => Effect.void,
    holdProjectForDeletion: () => Effect.void,
    ...overrides,
  } satisfies AgentSessionService['Service'];
}

function fakeTerminalSessionService(): TerminalSessionService['Service'] {
  return {
    startFresh: () => Effect.die('startFresh is not used'),
    get: () => Effect.die('get is not used'),
    ensureActivePtyProcess: () => Effect.die('terminal attach is not used'),
    activePtyProcessId: () => Effect.die('terminal attach is not used'),
    stopUnlessPlaced: () => Effect.die('stopUnlessPlaced is not used'),
  } satisfies TerminalSessionService['Service'];
}

function fakePtyService(input: {
  /** The plan's replay cursor; `null` (the default) is a row that retained no log. */
  readonly planReplayBytes?: number | null | undefined;
  /** Runs before the plan resolves, so a test can hold a stream between resolving its target and attaching. */
  readonly planGate?: Effect.Effect<void> | undefined;
  readonly onAttachStarted: () => void;
  readonly attachPromise: () => Promise<ReturnType<typeof fakeAttachment>>;
  readonly onAttachSend?:
    | ((send: (message: PtyStreamOutputMessageSet) => void) => void)
    | undefined;
  readonly replay?:
    | ((send: (message: PtyStreamOutputMessageSet) => void) => Effect.Effect<void>)
    | undefined;
  readonly write?: ((data: string) => Effect.Effect<void>) | undefined;
  readonly resize?:
    | ((size: { readonly cols: number; readonly rows: number }) => Effect.Effect<void>)
    | undefined;
}): PtyService['Service'] {
  return {
    allocateLaunch: () => Effect.die('pty allocateLaunch is not used'),
    readLogTail: () => Effect.die('readLogTail is not used'),
    launch: () => Effect.die('launch is not used'),
    getAttachmentPlan: () =>
      (input.planGate ?? Effect.void).pipe(
        Effect.as({
          session: fakeRunningProcess(),
          replayBytes: input.planReplayBytes ?? null,
          live: true,
        }),
      ),
    // Like the real service, the attachment lasts as long as the caller's scope.
    attach: ({ send }) =>
      Effect.acquireRelease(
        Effect.promise(() => {
          const promise = input.attachPromise();
          input.onAttachStarted();
          input.onAttachSend?.(send);
          return promise;
        }),
        (attachment) => attachment.detach,
      ),
    replay: ({ send }) => input.replay?.(send) ?? Effect.void,
    write: ({ data }) => input.write?.(data) ?? Effect.void,
    writeInput: ({ data }) => input.write?.(data) ?? Effect.void,
    resize: ({ cols, rows }) => input.resize?.({ cols, rows }) ?? Effect.void,
    kill: () => Effect.succeed('terminated_live' as const),
    terminate: () => Effect.succeed('terminated_live' as const),
    escalateTermination: () => Effect.succeed(false),
    escalateAllTerminations: Effect.void,
    terminateMany: fakeTerminateMany(() => Effect.succeed('terminated_live' as const)),
    findProcess: () => Effect.die('findProcess is not used'),
    pin: () => Effect.void,
    unpin: () => Effect.void,
    cleanupProcess: () => Effect.die('pty cleanupProcess is not used'),
    isPinned: () => Effect.succeed(false),
    programStatusSnapshot: () => Effect.succeed(null),
  } satisfies PtyService['Service'];
}

function issueAgentAttachToken(
  runtime: {
    readonly runPromise: (
      effect: Effect.Effect<AttachTokenRecord, never, SessionLifecycle>,
    ) => Promise<AttachTokenRecord>;
  },
  sessionId: number,
  options?: { readonly controllerGeneration?: number | undefined },
) {
  return runtime.runPromise(
    Effect.gen(function* () {
      const lifecycle = yield* SessionLifecycle;
      return yield* lifecycle.issueAttachToken({ kind: 'agent_session', sessionId }, options);
    }),
  );
}

function receiveJson(
  ws: {
    once: (event: 'message', listener: (data: Buffer) => void) => void;
    off?: (event: 'message', listener: (data: Buffer) => void) => void;
  },
  label = 'websocket message',
) {
  return new Promise<unknown>((resolve, reject) => {
    const onMessage = (data: Buffer) => {
      clearTimeout(timer);
      resolve(JSON.parse(data.toString()));
    };
    const timer = setTimeout(() => {
      ws.off?.('message', onMessage);
      reject(new Error(`Timed out waiting for ${label}`));
    }, 1_000);
    ws.once('message', onMessage);
  });
}

function collectJsonMessages(ws: {
  on: (event: 'message', listener: (data: Buffer) => void) => void;
}) {
  const items: unknown[] = [];
  const waiters: Array<() => void> = [];
  ws.on('message', (data) => {
    items.push(JSON.parse(data.toString()));
    for (const waiter of waiters.splice(0)) waiter();
  });

  const waitFor = async (predicate: () => boolean, label: string) => {
    const deadline = Date.now() + 1_000;
    while (!predicate()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new Error(`Timed out waiting for ${label}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  };

  return {
    items,
    waitForCount: (count: number, label: string) => waitFor(() => items.length >= count, label),
    waitForType: (type: string, label: string) =>
      waitFor(
        () =>
          items.some(
            (item) =>
              typeof item === 'object' && item !== null && 'type' in item && item.type === type,
          ),
        label,
      ),
  };
}

function onceClose(ws: { once: (event: 'close', listener: () => void) => void }) {
  return new Promise<void>((resolve) => ws.once('close', resolve));
}

async function waitUntil(predicate: () => boolean, label: string) {
  const deadline = Date.now() + 1_000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** `detach` is idempotent, as `PtyAttachment` promises: a displaced viewer detaches early and again at scope close. */
function fakeAttachment(onDetach: () => void = () => {}, replayBytes: number | null = null) {
  let detached = false;
  return {
    session: fakeRunningProcess(),
    attachmentId: Symbol('test-attachment'),
    replayBytes,
    live: true,
    detach: Effect.sync(() => {
      if (detached) return;
      detached = true;
      onDetach();
    }),
  } satisfies PtyAttachment;
}

function fakeRunningProcess() {
  return {
    id: 20,
    paneId: 1,
    surfaceId: 2,
    worktreeId: 3,
    backend: 'node_pty',
    backendRefJson: JSON.stringify({
      schemaVersion: 1,
      backend: 'node_pty',
      ptyProcessId: 20,
      pid: 1234,
    }),
    command: 'bash',
    args: [],
    argsJson: '[]',
    cwd: '/repo/isagi',
    status: 'running',
    statusReason: null,
    exitCode: null,
    signal: null,
    logMode: 'none',
    logPath: null,
    createdAt: '2026-06-15T00:00:00.000Z',
    updatedAt: '2026-06-15T00:00:00.000Z',
    exitedAt: null,
    lastSeenAt: null,
  } satisfies Parameters<PtyService['Service']['replay']>[0]['session'];
}

/** An agent session row whose active process `ptyProcessId` is live. */
function liveAgentRow(ptyProcessId: number): AgentSessionRow {
  return {
    ...agentSessionRowForTest({ id: 10, worktreeId: 3 }),
    activePtyProcessId: ptyProcessId,
    // Only the id and status are read: the route asks which process is live.
    activePtyProcess: { ...fakeRunningProcess(), id: ptyProcessId } as never,
  };
}

test('an attach refused because the agent left terminal mode, or its controller changed, is a stale incarnation', () => {
  for (const code of ['not_in_terminal_mode', 'interaction_changed'] as const) {
    const error = new AgentSessionError(code, `refused: ${code}`);
    assert.deepEqual(websocketError(error), {
      code: 'process_incarnation_stale',
      message: `refused: ${code}`,
    });
  }
});
