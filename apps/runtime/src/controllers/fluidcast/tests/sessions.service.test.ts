import assert from 'node:assert/strict';
import test from 'node:test';

import { Context, Effect, Exit, Fiber, Layer, Scope } from 'effect';

import { makeLogCapture } from '../../../../test/test-support.js';
import { HarnessLaunchers } from '../../../harnesses/index.js';
import { makeFakeLiveSdkSession } from '../../../harnesses/testing.js';
import { publishOnlyRecordingEventBus } from '../../../platform/events/testing.js';
import { RuntimeConfig } from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { ControllerRegistry, makeControllerRegistry } from '../../registry/index.js';
import { FluidcastSessionNotFound, FluidcastStartFailed, FluidcastUnavailable } from '../errors.js';
import type { FluidcastSessionId } from '../ids.js';
import { FluidcastSessions, makeFluidcastSessions } from '../sessions.service.js';
import {
  fakeBuiltSession,
  fakeLaunchEnvironment,
  fakeSessionsLayer,
  fluidcastConfig,
  testProviders,
} from './support.js';

const attachInput = {
  agentSessionId: 7,
  harness: 'claude',
} as const;

interface Harness {
  readonly sessions: FluidcastSessions['Service'];
  readonly fixture: ReturnType<typeof fakeSessionsLayer>;
  readonly logs: ReturnType<typeof makeLogCapture>['lines'];
}

/** Runs `body` against `FluidcastSessions` over the given fakes, with logs captured. */
function withSessions<A, E>(
  options: Parameters<typeof fakeSessionsLayer>[0],
  body: (harness: Harness) => Effect.Effect<A, E>,
) {
  const fixture = fakeSessionsLayer(options);
  const capture = makeLogCapture();
  return Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(Layer.build(fixture.layer), (context) =>
        body({ sessions: Context.get(context, FluidcastSessions), fixture, logs: capture.lines }),
      ),
    ).pipe(Effect.provide(capture.layer)),
  );
}

/** Polls `condition` until it holds, or dies after `ms`. */
const eventually = (condition: () => boolean, ms = 2_000) =>
  Effect.gen(function* () {
    for (let waited = 0; !condition(); waited += 5) {
      if (waited >= ms) return yield* Effect.die(new Error('condition never held'));
      yield* Effect.sleep('5 millis');
    }
  });

test("the worker's latest status is kept, and each change publishes agent_session_changed", async () => {
  const fake = fakeBuiltSession();
  await withSessions({ fakes: [fake] }, ({ sessions, fixture }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId, since } = yield* sessions.attach(attachInput);
      // The summary's first value is the current `idle`: no change, nothing published.
      yield* Effect.sleep('20 millis');
      assert.deepEqual(fixture.events, []);
      fake.reportStatus('working');
      yield* eventually(() => fixture.events.length === 1);
      assert.deepEqual(sessions.execution(fluidcastSessionId), {
        since,
        worker: { state: 'live', status: 'working' },
      });
      fake.reportStatus('idle');
      yield* eventually(() => fixture.events.length === 2);
      assert.deepEqual(fixture.events, [
        { type: 'agent_session_changed', agentSessionId: 7 },
        { type: 'agent_session_changed', agentSessionId: 7 },
      ]);
    }),
  );
});

test('a reported native ID writes nothing: the SDK recorder holds identity', async () => {
  const fake = fakeBuiltSession();
  await withSessions({ fakes: [fake] }, ({ sessions, fixture }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId } = yield* sessions.attach(attachInput);
      fake.reportNativeId('native-9');
      // `working` arrives with the ID: only the status change is published.
      yield* eventually(() => fixture.events.length === 1);
      assert.deepEqual(fixture.events, [{ type: 'agent_session_changed', agentSessionId: 7 }]);
      assert.equal(yield* sessions.detach(fluidcastSessionId), undefined);
    }),
  );
});

test('a worker fault ends the execution while keeping the voice session detachable', async () => {
  const fake = fakeBuiltSession();
  await withSessions({ fakes: [fake] }, ({ sessions }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId, since } = yield* sessions.attach(attachInput);
      assert.deepEqual(sessions.execution(fluidcastSessionId), {
        since,
        worker: { state: 'live', status: 'idle' },
      });
      fake.faultWith('ClaudeExited');
      yield* eventually(() => sessions.execution(fluidcastSessionId)?.worker.state === 'ended');
      assert.deepEqual(sessions.execution(fluidcastSessionId), {
        since,
        worker: { state: 'ended', reason: 'ClaudeExited' },
      });
      // The session itself stays until it is detached.
      assert.ok(Exit.isSuccess(yield* Effect.exit(sessions.current(fluidcastSessionId))));
    }),
  );
});

test('stop ends the session streams, closes its scope and forgets it', async () => {
  const fake = fakeBuiltSession();
  await withSessions({ fakes: [fake] }, ({ sessions }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId } = yield* sessions.attach(attachInput);
      const live = yield* sessions.current(fluidcastSessionId);
      const waiting = yield* Effect.forkChild(live.ended);
      assert.equal(fake.state.closed, false);

      yield* sessions.detach(fluidcastSessionId);

      yield* Fiber.join(waiting);
      assert.equal(fake.state.closed, true);
      assert.equal(sessions.execution(fluidcastSessionId), undefined);
      const after = yield* Effect.flip(sessions.current(fluidcastSessionId));
      assert.ok(after instanceof FluidcastSessionNotFound);
      // Stopping again is a no-op.
      assert.equal(yield* sessions.detach(fluidcastSessionId), undefined);
    }),
  );
});

test('an unknown session is not found', async () => {
  await withSessions({ fakes: [] }, ({ sessions }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(sessions.current('nope'));
      assert.ok(error instanceof FluidcastSessionNotFound);
      assert.equal(error.fluidcastSessionId, 'nope');
      assert.equal(sessions.execution('nope' as FluidcastSessionId), undefined);
    }),
  );
});

test('two sessions are independent', async () => {
  const first = fakeBuiltSession();
  const second = fakeBuiltSession();
  await withSessions({ fakes: [first, second] }, ({ sessions }) =>
    Effect.gen(function* () {
      const a = yield* sessions.attach(attachInput);
      const b = yield* sessions.attach({ ...attachInput, agentSessionId: 8 });
      assert.notEqual(a.fluidcastSessionId, b.fluidcastSessionId);

      first.faultWith('ClaudeExited');
      yield* eventually(() => sessions.execution(a.fluidcastSessionId)?.worker.state === 'ended');
      assert.equal(sessions.execution(b.fluidcastSessionId)?.worker.state, 'live');

      yield* sessions.detach(a.fluidcastSessionId);
      assert.equal(first.state.closed, true);
      assert.equal(second.state.closed, false);
      const live = yield* sessions.current(b.fluidcastSessionId);
      assert.equal(live.agentSessionId, 8);
    }),
  );
});

test('a disabled or invalid section refuses to start', async () => {
  for (const [state, reason] of [
    [{ status: 'disabled' }, 'disabled'],
    [{ status: 'invalid', issuePaths: ['fluidcast.speech'] }, 'invalid_config'],
  ] as const) {
    await withSessions({ fakes: [fakeBuiltSession()], state }, ({ sessions, fixture }) =>
      Effect.gen(function* () {
        assert.equal(sessions.availability, state.status);
        const error = yield* Effect.flip(sessions.attach(attachInput));
        assert.ok(error instanceof FluidcastUnavailable);
        assert.equal(error.reason, reason);
        assert.equal(fixture.built.length, 0);
      }),
    );
  }
  await withSessions(
    { fakes: [], state: { status: 'ready', config: fluidcastConfig() } },
    ({ sessions }) => Effect.sync(() => assert.equal(sessions.availability, 'ready')),
  );
});

test('a section in the former format is logged as a format change, with its paths', async () => {
  const issuePaths = ['fluidcast.languageModel.apiKey', 'fluidcast.preset.voice'];
  await withSessions(
    { fakes: [], state: { status: 'invalid', issuePaths, formerFormat: true } },
    ({ sessions, logs }) =>
      Effect.sync(() => {
        assert.equal(sessions.availability, 'invalid');
        const warning = logs.find((line) => line.message.includes('fluidcast config invalid'));
        assert.match(warning?.message ?? '', /modelProviders/);
        assert.equal(warning?.annotations.issuePaths, issuePaths.join(', '));
      }),
  );
});

test('provider keys resolve against the launch environment before any session builds', async () => {
  await withSessions(
    {
      fakes: [fakeBuiltSession()],
      modelProviders: { hosted: { type: 'openai', apiKey: 'env.FLUIDCAST_LM_KEY' } },
      state: {
        status: 'ready',
        config: fluidcastConfig({ languageModel: { provider: 'hosted', model: 'gpt-test' } }),
      },
      environment: { FLUIDCAST_LM_KEY: 'sk-test' },
    },
    ({ sessions }) =>
      Effect.gen(function* () {
        assert.equal(sessions.availability, 'ready');
        yield* sessions.attach(attachInput);
      }),
  );
});

test('a model that cannot be built makes voice mode invalid and is logged by path and name only', async () => {
  const sentinel = 'sk-isagi-SENTINEL-env-4b1d';
  await withSessions(
    {
      fakes: [fakeBuiltSession()],
      modelProviders: {
        hosted: { type: 'openai', apiKey: 'env.FLUIDCAST_LM_KEY' },
        claude: { type: 'anthropic', apiKey: sentinel },
      },
      state: {
        status: 'ready',
        config: fluidcastConfig({
          languageModel: { provider: 'hosted', model: 'gpt-test' },
          summaryModel: { provider: 'claude', model: 'claude-test', options: { speed: 2 } },
        }),
      },
      environment: { FLUIDCAST_LM_KEY: '' },
    },
    ({ sessions, fixture, logs }) =>
      Effect.gen(function* () {
        assert.equal(sessions.availability, 'invalid');
        const error = yield* Effect.flip(sessions.attach(attachInput));
        assert.ok(error instanceof FluidcastUnavailable);
        assert.equal(error.reason, 'invalid_config');
        assert.equal(fixture.built.length, 0);
        const warnings = logs.filter((line) => line.message === 'fluidcast model unavailable');
        assert.deepEqual(
          warnings.map(({ annotations }) => [annotations.role, annotations.issuePaths]),
          [
            ['languageModel', 'modelProviders.hosted.apiKey'],
            ['summaryModel', 'fluidcast.summaryModel.options.speed'],
          ],
        );
        assert.equal(warnings[0]?.annotations.variable, 'FLUIDCAST_LM_KEY');
        assert.doesNotMatch(JSON.stringify(logs), new RegExp(sentinel));
      }),
  );
});

test('a failed attach leaves no session behind', async () => {
  await withSessions({ fakes: ['build_failed'] }, ({ sessions, fixture, logs }) =>
    Effect.gen(function* () {
      const error = yield* Effect.flip(sessions.attach(attachInput));
      assert.ok(error instanceof FluidcastStartFailed);
      const [built] = fixture.built;
      assert.ok(built);
      const missing = yield* Effect.flip(sessions.current(built.fluidcastSessionId));
      assert.ok(missing instanceof FluidcastSessionNotFound);
      assert.ok(logs.some((line) => line.message.includes('fluidcast session attach failed')));
    }),
  );
});

test('a hung build times out as session_build_failed and closes its scope, even for an uninterruptible caller', async () => {
  let closed = false;
  await withSessions(
    {
      fakes: [],
      buildTimeout: '30 millis',
      // Attaching never answers. The finalizer stands in for whatever the build acquired.
      builder: () =>
        Effect.addFinalizer(() => Effect.sync(() => (closed = true))).pipe(
          Effect.andThen(Effect.never),
        ),
    },
    ({ sessions, logs }) =>
      Effect.gen(function* () {
        // The mode change calls `start` from an uninterruptible body; the bound must still fire.
        const error = yield* Effect.flip(Effect.uninterruptible(sessions.attach(attachInput)));
        assert.ok(error instanceof FluidcastStartFailed);
        assert.equal(error.reason, 'session_build_failed');
        assert.equal(closed, true);
        const timedOut = logs.filter(
          (line) => line.message === 'fluidcast session build timed out',
        );
        assert.equal(timedOut.length, 1);
        assert.equal(timedOut[0]?.level, 'Warn');
        assert.equal(timedOut[0]?.annotations.agentSessionId, 7);
        assert.equal(timedOut[0]?.annotations.harness, 'claude');
        assert.equal(typeof timedOut[0]?.annotations.fluidcastSessionId, 'string');
      }),
  );
});

test('a build that finishes inside the bound is not cut', async () => {
  await withSessions({ fakes: [fakeBuiltSession()], buildTimeout: '5 seconds' }, ({ sessions }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId } = yield* Effect.uninterruptible(sessions.attach(attachInput));
      assert.equal(sessions.execution(fluidcastSessionId)?.worker.state, 'live');
    }),
  );
});

test('shutting down the layer closes every session', async () => {
  const fake = fakeBuiltSession();
  const fixture = fakeSessionsLayer({ fakes: [fake] });
  let ended = false;
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(fixture.layer, scope);
      const sessions = Context.get(context, FluidcastSessions);
      const { fluidcastSessionId } = yield* sessions.attach(attachInput);
      const live = yield* sessions.current(fluidcastSessionId);
      const waiting = yield* Effect.forkDetach(
        Effect.tap(live.ended, () => Effect.sync(() => (ended = true))),
      );
      yield* Scope.close(scope, Exit.void);
      yield* Fiber.join(waiting);
    }),
  );
  assert.equal(fake.state.closed, true);
  assert.equal(ended, true);
});

test("a command outlives its caller's interruption, and ends with the session", async () => {
  const fake = fakeBuiltSession();
  await withSessions({ fakes: [fake] }, ({ sessions }) =>
    Effect.gen(function* () {
      const { fluidcastSessionId } = yield* sessions.attach(attachInput);
      const live = yield* sessions.current(fluidcastSessionId);

      // A disconnecting client: the caller is interrupted, the command keeps running.
      const caller = yield* Effect.forkChild(live.command({ _tag: 'Next' }));
      yield* eventually(() => fake.state.commandStarted);
      yield* Fiber.interrupt(caller);
      yield* Effect.sleep('20 millis');
      assert.equal(fake.state.commandInterrupted, false);

      // Stopping the session interrupts the command, and a waiting caller learns the session is gone.
      const waiting = yield* Effect.forkChild(Effect.flip(live.command({ _tag: 'Next' })));
      yield* Effect.sleep('10 millis');
      yield* sessions.detach(fluidcastSessionId);
      assert.equal(fake.state.commandInterrupted, true);
      assert.ok((yield* Fiber.join(waiting)) instanceof FluidcastSessionNotFound);
    }),
  );
});

test('shutting down the layer interrupts a running command', async () => {
  const fake = fakeBuiltSession();
  const fixture = fakeSessionsLayer({ fakes: [fake] });
  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(fixture.layer, scope);
      const sessions = Context.get(context, FluidcastSessions);
      const { fluidcastSessionId } = yield* sessions.attach(attachInput);
      const live = yield* sessions.current(fluidcastSessionId);
      const caller = yield* Effect.forkDetach(Effect.exit(live.command({ _tag: 'Next' })));
      yield* eventually(() => fake.state.commandStarted);
      yield* Scope.close(scope, Exit.void);
      assert.equal(fake.state.commandInterrupted, true);
      yield* Fiber.join(caller);
    }),
  );
});

test('graceful shutdown closes Fluidcast voice scopes before ControllerRegistry closes hosted LiveSdkSession scopes', async () => {
  const closed: string[] = [];
  const fake = fakeBuiltSession();
  const events = publishOnlyRecordingEventBus('shutdown order test');

  const launchersLayer = Layer.succeed(HarnessLaunchers, {
    terminal: () => Effect.die('unused'),
    headless: () => Effect.die('unused'),
    sdkSession: (input) =>
      Effect.gen(function* () {
        const sdk = yield* makeFakeLiveSdkSession({
          executionId: input.executionId,
          harness: input.session.harness,
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push('sdk');
          }),
        );
        return sdk.session;
      }),
    readHarnessQuota: () => Effect.die('unused'),
    listResumableSessions: () => Effect.die('unused'),
    prepareResume: () => Effect.die('unused'),
  });

  const registryLayer = Layer.effect(ControllerRegistry, makeControllerRegistry()).pipe(
    Layer.provide([launchersLayer, events.layer]),
    Layer.provideMerge(fakeLaunchEnvironment({})),
  );

  const fluidcastLayer = Layer.effect(
    FluidcastSessions,
    makeFluidcastSessions(() =>
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            closed.push('voice');
          }),
        );
        return fake.built;
      }),
    ),
  ).pipe(
    Layer.provide([
      Layer.succeed(RuntimeConfig, {
        get: Effect.succeed({
          ...defaultRuntimeConfig,
          fluidcast: { status: 'ready' as const, config: fluidcastConfig() },
        }),
        patchConfig: () => Effect.die('unused'),
        updateHarnessInterface: () => Effect.die('unused'),
        updateClientSettings: () => Effect.die('unused'),
      }),
      events.layer,
      testProviders(),
    ]),
    Layer.provideMerge(registryLayer),
  );

  await Effect.runPromise(
    Effect.gen(function* () {
      const scope = yield* Scope.make();
      const context = yield* Layer.buildWithScope(fluidcastLayer, scope);
      const registry = Context.get(context, ControllerRegistry);
      const sessions = Context.get(context, FluidcastSessions);
      yield* registry.startSdkExecution({
        agentSessionId: 7,
        session: { id: 7, harness: 'claude', cwd: '/repo' },
        resume: { _tag: 'Fresh' },
      });
      yield* sessions.attach(attachInput);
      yield* Scope.close(scope, Exit.void);
    }),
  );

  assert.deepEqual(closed, ['voice', 'sdk']);
});
