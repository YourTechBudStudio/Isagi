import assert from 'node:assert/strict';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Context, type Duration, Effect, Fiber, Layer } from 'effect';

import { ProcessTokens } from '../../../access/index.js';
import { HarnessAdapterError, HarnessLaunchers } from '../../../harnesses/index.js';
import { makeFakeLiveSdkSession } from '../../../harnesses/testing.js';
import { publishOnlyRecordingEventBus } from '../../../platform/events/testing.js';
import { fakeLaunchEnvironment } from '../../fluidcast/tests/support.js';
import { ControllerRegistry, makeControllerRegistry } from '../index.js';

// One process token and one Effect Scope per hosted SDK execution in ControllerRegistry: live
// while the SDK process runs, released and torn down when it faults, when closeSdkExecution runs,
// when a faulted execution is relaunched, and when a timed-out or interrupted start closes.

const startInput = {
  agentSessionId: 7,
  session: {
    id: 7,
    harness: 'claude' as const,
    cwd: '/repo',
  },
  resume: { _tag: 'Fresh' as const },
};

const eventually = (condition: () => boolean, ms = 2_000) =>
  Effect.gen(function* () {
    for (let waited = 0; !condition(); waited += 5) {
      if (waited >= ms) return yield* Effect.die(new Error('condition never held'));
      yield* Effect.sleep('5 millis');
    }
  });

function withRegistry(
  options: {
    readonly hangStart?: boolean;
    readonly startTimeout?: Duration.Input;
  },
  body: (harness: {
    readonly registry: ControllerRegistry['Service'];
    readonly tokens: ProcessTokens['Service'];
    readonly events: ReturnType<typeof publishOnlyRecordingEventBus>['events'];
    readonly token: () => string | undefined;
    readonly finalizedIds: readonly string[];
    readonly capturedInitialSettings: readonly unknown[];
    readonly failSession: (reason: string) => Effect.Effect<void>;
  }) => Effect.Effect<void, unknown>,
) {
  let issuedToken: string | undefined;
  let activeFail: ((fault: ToolFault) => Effect.Effect<void>) | undefined;
  const finalizedIds: string[] = [];
  const capturedInitialSettings: unknown[] = [];
  const events = publishOnlyRecordingEventBus('ControllerRegistry does not subscribe');

  const launchersLayer = Layer.succeed(HarnessLaunchers, {
    terminal: () => Effect.die('unused'),
    headless: () => Effect.die('unused'),
    listResumableSessions: () => Effect.die('unused'),
    prepareResume: () => Effect.die('unused'),
    sdkSession: (input) =>
      Effect.gen(function* () {
        issuedToken = input.environment.ISAGI_RUNTIME_TOKEN;
        capturedInitialSettings.push(input.initialSettings);
        if (options.hangStart === true) {
          return yield* Effect.never;
        }
        const fake = yield* makeFakeLiveSdkSession({
          executionId: input.executionId,
          harness: input.session.harness,
          sessionId: 'native-1',
        });
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            finalizedIds.push(input.executionId);
          }),
        );
        activeFail = fake.fail;
        return fake.session;
      }),
    readHarnessQuota: () => Effect.die('unused'),
  });

  const layer = Layer.effect(
    ControllerRegistry,
    makeControllerRegistry(
      options.startTimeout === undefined ? undefined : { startTimeout: options.startTimeout },
    ),
  ).pipe(
    Layer.provide([launchersLayer, events.layer]),
    Layer.provideMerge(fakeLaunchEnvironment({ HOME: '/home/dev' })),
  );

  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const context = yield* Layer.build(layer);
        yield* body({
          registry: Context.get(context, ControllerRegistry),
          tokens: Context.get(context, ProcessTokens),
          events: events.events,
          token: () => issuedToken,
          finalizedIds,
          capturedInitialSettings,
          failSession: (reason) =>
            activeFail ? activeFail(new ToolFault({ reason })) : Effect.die('no session started'),
        });
      }),
    ),
  );
}

test('a hosted SDK execution token is live while running and its scope finalizer runs on closeSdkExecution', async () => {
  await withRegistry({}, ({ registry, tokens, token, finalizedIds }) =>
    Effect.gen(function* () {
      const started = yield* registry.startSdkExecution(startInput);
      const issued = token();
      assert.ok(issued !== undefined, 'the SDK execution was given a token');
      assert.equal(tokens.isLive(issued), true);
      assert.deepEqual(finalizedIds, []);

      yield* registry.closeSdkExecution(7);
      assert.equal(tokens.isLive(issued), false, 'closing the execution scope releases it');
      assert.deepEqual(finalizedIds, [started.executionId]);
    }),
  );
});

test('a hung SDK start times out with sdk_start_timeout and releases its token', async () => {
  await withRegistry(
    { hangStart: true, startTimeout: '50 millis' },
    ({ registry, tokens, token }) =>
      Effect.gen(function* () {
        const error = yield* Effect.flip(registry.startSdkExecution(startInput));
        assert.ok(error instanceof HarnessAdapterError);
        assert.equal(error.code, 'sdk_start_timeout');
        const issued = token();
        assert.ok(issued !== undefined, 'the start reached its environment before hanging');
        assert.equal(tokens.isLive(issued), false);
      }),
  );
});

test('an interrupted SDK start releases its token', async () => {
  await withRegistry({ hangStart: true, startTimeout: '1 minute' }, ({ registry, tokens, token }) =>
    Effect.gen(function* () {
      const starting = yield* Effect.forkChild(registry.startSdkExecution(startInput));
      yield* eventually(() => token() !== undefined);
      const issued = token()!;
      assert.equal(tokens.isLive(issued), true, 'live while the start runs');

      yield* Fiber.interrupt(starting);
      assert.equal(tokens.isLive(issued), false);
    }),
  );
});

test('an in-session ToolFault flips execution to faulted, releases its token, and tears down its scope immediately', async () => {
  await withRegistry({}, ({ registry, tokens, events, token, finalizedIds, failSession }) =>
    Effect.gen(function* () {
      const first = yield* registry.startSdkExecution(startInput);
      const issued = token();
      assert.ok(issued !== undefined);
      assert.equal(tokens.isLive(issued), true);

      yield* failSession('AntigravityPromptRejected');
      yield* eventually(() => events.length > 0 && finalizedIds.includes(first.executionId));
      assert.equal(
        tokens.isLive(issued),
        false,
        'released when the health watcher records the fault',
      );
      assert.deepEqual(
        finalizedIds,
        [first.executionId],
        'faulted scope finalizer ran immediately',
      );
      const hosted = yield* registry.getHostedSdk(7);
      assert.equal(hosted?.status, 'faulted');

      // Closing afterward is idempotent and clears the faulted entry.
      yield* registry.closeSdkExecution(7);
      assert.equal(tokens.isLive(issued), false);
      assert.equal(yield* registry.getHostedSdk(7), null);
      assert.deepEqual(finalizedIds, [first.executionId]);
    }),
  );
});

test('a fault followed by relaunch tears down the faulted scope and leaves only the replacement live', async () => {
  await withRegistry({}, ({ registry, finalizedIds, failSession }) =>
    Effect.gen(function* () {
      const first = yield* registry.startSdkExecution(startInput);
      yield* failSession('ClaudeExited');
      yield* eventually(() => finalizedIds.includes(first.executionId));
      assert.equal((yield* registry.getHostedSdk(7))?.status, 'faulted');

      const second = yield* registry.startSdkExecution(startInput);
      assert.notEqual(second.executionId, first.executionId);
      assert.equal((yield* registry.getHostedSdk(7))?.status, 'live');
      assert.deepEqual(finalizedIds, [first.executionId]);

      yield* registry.closeSdkExecution(7);
      assert.deepEqual(finalizedIds, [first.executionId, second.executionId]);
    }),
  );
});

test('startSdkExecution forwards workflow options.opencode.agent into explicitOptions alongside configOptions', async () => {
  await withRegistry({}, ({ registry, capturedInitialSettings }) =>
    Effect.gen(function* () {
      yield* registry.startSdkExecution({
        ...startInput,
        session: { id: 7, harness: 'opencode', cwd: '/repo' },
        options: {
          model: 'anthropic/claude-sonnet-4',
          effort: 'high',
          opencode: { agent: 'plan' },
        },
        configOptions: { agent: 'build' },
      });
      assert.deepEqual(capturedInitialSettings, [
        {
          model: 'anthropic/claude-sonnet-4',
          effort: 'high',
          explicitOptions: { agent: 'plan' },
          configOptions: { agent: 'build' },
        },
      ]);
      yield* registry.closeSdkExecution(7);
    }),
  );
});
