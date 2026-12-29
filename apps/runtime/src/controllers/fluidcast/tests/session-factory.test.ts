import assert from 'node:assert/strict';
import test from 'node:test';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import {
  reduce,
  type SessionState,
  type SubscriptionMessage,
} from '@yourtechbudstudio/fluidcast-harness/protocol';
import {
  guidedWalkthroughProgressPrompt,
  guidedWalkthroughSummaryPrompt,
} from '@yourtechbudstudio/fluidcast-presets';
import { type Duration, Effect, Exit, Option, Schedule, Stream } from 'effect';

import type { LiveSdkEntry, LiveSdkEvent, LiveSdkSession } from '../../../harnesses/index.js';
import { makeFakeLiveSdkSession } from '../../../harnesses/testing.js';
import type { FluidcastConfig } from '../../../runtime-config/index.js';
import { FluidcastStartFailed } from '../errors.js';
import type { FluidcastSessionId } from '../ids.js';
import { buildFluidcastModels, type FluidcastModels } from '../models.js';
import {
  buildFluidcastSession,
  FluidcastSessionSettings,
  type BuiltFluidcastSession,
  type FluidcastSessionInput,
} from '../session-factory.js';
import {
  fakeLanguageModel,
  fluidcastConfig,
  recordingHttpClient,
  silentSpeech,
  testProviders,
  type FakeReply,
} from './support.js';

const promptEntry: LiveSdkEntry = {
  _tag: 'prompt',
  isMeta: false,
  text: 'Explain the plan.',
  parentToolUseId: null,
};

const answerEntry: LiveSdkEntry = {
  _tag: 'text',
  text: 'The plan has three steps.',
  parentToolUseId: null,
};

const answeredHistory: ReadonlyArray<LiveSdkEntry> = [promptEntry, answerEntry];

interface FakeSdkOptions {
  readonly sessionId?: string | null;
  readonly history?: ReadonlyArray<LiveSdkEntry>;
  /** When true, emits a prompt entry so the session is mid-turn (`busy: true`) before attach. */
  readonly startMidTurn?: boolean;
  /** When set, replies to every sent message with an assistant turn after optional delay. */
  readonly answer?: { readonly after?: Duration.Input };
  /** When set, fails the SDK stream immediately with this ToolFault. */
  readonly faultImmediately?: string;
}

const fakeLiveSession = (options: FakeSdkOptions = {}) =>
  Effect.gen(function* () {
    let messageSeq = 0;
    const initialEvents: LiveSdkEvent[] =
      options.startMidTurn === true
        ? [
            {
              _tag: 'Entry',
              entry: {
                _tag: 'prompt',
                isMeta: false,
                text: 'Working on a turn.',
                parentToolUseId: null,
              },
            },
          ]
        : [];

    const fake = yield* makeFakeLiveSdkSession({
      executionId: 'sdk-test-1',
      harness: 'claude',
      sessionId: options.sessionId === undefined ? 'native-1' : options.sessionId,
      initialHistory: options.history ?? [],
      ...(initialEvents.length > 0 ? { initialEvents } : {}),
      ...(options.faultImmediately !== undefined
        ? { initialFault: new ToolFault({ reason: options.faultImmediately }) }
        : {}),
      ...(options.answer !== undefined
        ? {
            onSend: (cmd, emit) => {
              const delay = options.answer!.after;
              return Effect.forkScoped(
                Effect.gen(function* () {
                  const id = ++messageSeq;
                  yield* emit({ _tag: 'Consumed', ids: [cmd.id] });
                  if (delay !== undefined) {
                    yield* emit({
                      _tag: 'Entry',
                      entry: {
                        _tag: 'text',
                        text: `Working on answer ${id}...`,
                        parentToolUseId: null,
                      },
                    });
                    yield* Effect.sleep(delay);
                  }
                  yield* emit({
                    _tag: 'Entry',
                    entry: { _tag: 'text', text: `Answer ${id}.`, parentToolUseId: null },
                  });
                  yield* emit({ _tag: 'Settled' });
                }),
              ).pipe(Effect.asVoid);
            },
          }
        : {}),
    });
    return fake.session;
  });

const makeInput = (session: LiveSdkSession): FluidcastSessionInput => ({
  agentSessionId: 7,
  fluidcastSessionId: 'fluidcast-1' as FluidcastSessionId,
  harness: 'claude',
  session,
});

interface Scenario {
  readonly sdk?: FakeSdkOptions;
  readonly structuredOutput?: boolean;
}

function scenario<A>(
  options: Scenario,
  body: (
    built: BuiltFluidcastSession,
    http: ReturnType<typeof recordingHttpClient>,
  ) => Effect.Effect<A>,
) {
  const http = recordingHttpClient();
  const config = fluidcastConfig({ structuredOutput: options.structuredOutput ?? false });
  return Effect.runPromiseExit(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* fakeLiveSession(options.sdk);
        const models = yield* Effect.orDie(buildFluidcastModels(config));
        const built = yield* buildFluidcastSession(makeInput(session), { config, models });
        return yield* body(built, http);
      }),
    ).pipe(Effect.provide(testProviders({ http: http.layer }))),
  ).then((exit) => ({ exit, http }));
}

const firstSnapshot = (built: BuiltFluidcastSession) =>
  Effect.map(Stream.runHead(built.session.subscribe()), (message) => {
    const first = Option.getOrThrow(message) as SubscriptionMessage;
    assert.equal(first._tag, 'Snapshot');
    return (first as Extract<SubscriptionMessage, { _tag: 'Snapshot' }>).state;
  });

const awaitGeneration = (http: ReturnType<typeof recordingHttpClient>, ms = 2_000) =>
  Effect.gen(function* () {
    for (let waited = 0; http.bodies.length === 0; waited += 10) {
      if (waited >= ms) return yield* Effect.die(new Error('no generation request arrived'));
      yield* Effect.sleep('10 millis');
    }
    return http.bodies[0]!;
  });

test('a native session with an answer opens on a continuation start that waits for a tap', async () => {
  const result = await scenario({ sdk: { history: answeredHistory } }, (built, http) =>
    Effect.gen(function* () {
      const state = yield* firstSnapshot(built);
      assert.ok(state.start !== null, 'a preloaded start is waiting');
      assert.equal(state.start.message.text, 'Walk me through your last answer.');
      assert.match(JSON.stringify(state.start), /The plan has three steps\./);
      assert.equal(state.start.call?.label, 'Your last answer in this session');
      assert.equal(state.start.call?.call.tool, 'forward_agent');
      yield* Effect.sleep('50 millis');
      assert.equal(http.bodies.length, 0, 'nothing generates before Start');

      yield* Effect.orDie(built.session.command({ _tag: 'Start' }));
      const request = yield* awaitGeneration(http);
      const body = JSON.stringify(request);
      assert.ok(
        body.includes(
          '<tool_result call=\\"call_1\\" tool=\\"forward_agent\\">The plan has three steps.',
        ),
        "the last answer reaches the voice's prompt as the answered call's result",
      );
      assert.ok(
        body.includes('Present only the first segment of this result now'),
        "the preset's reply reminder reaches the voice's prompt",
      );
    }),
  );
  assert.ok(Exit.isSuccess(result.exit), String(Exit.isFailure(result.exit) && result.exit.cause));
});

test("the continuation start replays the main agent's last answer, ignoring subagent text", async () => {
  const result = await scenario(
    {
      sdk: {
        history: [
          ...answeredHistory,
          { _tag: 'prompt', isMeta: false, text: 'Research it.', parentToolUseId: 'call_subagent' },
          { _tag: 'text', text: 'A subagent report.', parentToolUseId: 'call_subagent' },
        ],
      },
    },
    (built) => Effect.map(firstSnapshot(built), (state) => JSON.stringify(state.start)),
  );
  assert.ok(Exit.isSuccess(result.exit), String(Exit.isFailure(result.exit) && result.exit.cause));
  assert.match(result.exit.value, /The plan has three steps\./);
  assert.doesNotMatch(result.exit.value, /A subagent report/);
});

test('a native session without an answer opens on the composer', async () => {
  const result = await scenario({ sdk: { history: [promptEntry] } }, (built) =>
    Effect.map(firstSnapshot(built), (state) => state.start),
  );
  assert.ok(Exit.isSuccess(result.exit));
  assert.equal(result.exit.value, null);
});

test('a fresh session opens on the composer with no waiting start', async () => {
  const result = await scenario({ sdk: { sessionId: null, history: [] } }, (built) =>
    Effect.map(firstSnapshot(built), (state) => state.start),
  );
  assert.ok(Exit.isSuccess(result.exit));
  assert.equal(result.exit.value, null);
});

test('a mid-turn LiveSdkSession (busy: true) attaches cleanly for zero-restart gui -> fluidcast swaps', async () => {
  const result = await scenario(
    { sdk: { history: answeredHistory, startMidTurn: true } },
    (built) => firstSnapshot(built),
  );
  assert.ok(Exit.isSuccess(result.exit), String(Exit.isFailure(result.exit) && result.exit.cause));
});

test('a ToolFault from forwardAgentTool fails the session as session_build_failed', async () => {
  const result = await scenario({ sdk: { faultImmediately: 'WorkerEnded' } }, () => Effect.void);
  const error = Exit.isFailure(result.exit) && Exit.findErrorOption(result.exit);
  assert.ok(error && Option.isSome(error));
  assert.ok(error.value instanceof FluidcastStartFailed);
  assert.equal(error.value.reason, 'session_build_failed');
});

test("with structured output only the voice's requests carry the session's JSON Schema", async () => {
  const structured = await scenario(
    { sdk: { history: answeredHistory }, structuredOutput: true },
    (built, http) =>
      Effect.gen(function* () {
        yield* Effect.orDie(built.session.command({ _tag: 'Start' }));
        return yield* awaitGeneration(http);
      }),
  );
  assert.ok(Exit.isSuccess(structured.exit));
  const format = structured.exit.value.response_format as {
    type: string;
    json_schema: { name: string; strict: boolean; schema: unknown };
  };
  assert.equal(format.type, 'json_schema');
  assert.equal(format.json_schema.name, 'output');
  assert.equal(format.json_schema.strict, true);
  const schema = JSON.stringify(format.json_schema.schema);
  for (const name of ['host', 'show', 'ask', 'forward_agent']) {
    assert.ok(schema.includes(`"${name}"`), `the schema names ${name}`);
  }

  const plain = await scenario({ sdk: { history: answeredHistory } }, (built, http) =>
    Effect.gen(function* () {
      yield* Effect.orDie(built.session.command({ _tag: 'Start' }));
      return yield* awaitGeneration(http);
    }),
  );
  assert.ok(Exit.isSuccess(plain.exit));
  assert.equal(plain.exit.value.response_format, undefined);
});

interface RoleScenario {
  readonly history?: FluidcastConfig['history'];
  readonly sdk: FakeSdkOptions;
  readonly voice: (call: number) => FakeReply;
  readonly progressSchedule?: Schedule.Schedule<unknown>;
}

interface RolePrompts {
  readonly voice: ReadonlyArray<string>;
  readonly base: ReadonlyArray<string>;
  readonly summary: ReadonlyArray<string>;
}

interface RoleSession {
  readonly built: BuiltFluidcastSession;
  readonly prompts: RolePrompts;
  readonly stateWhere: (
    done: (state: SessionState) => boolean,
    ms?: number,
  ) => Effect.Effect<SessionState>;
}

const summaryText = 'The listener asked about the plan, and the agent read it.';

async function roleScenario<A>(
  options: RoleScenario,
  body: (session: RoleSession) => Effect.Effect<A>,
) {
  const config: FluidcastConfig = {
    ...fluidcastConfig(),
    ...(options.history === undefined ? {} : { history: options.history }),
  };
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const session = yield* fakeLiveSession({ sessionId: null, ...options.sdk });
        const voice = yield* fakeLanguageModel(options.voice);
        const base = yield* fakeLanguageModel(() => ({ text: 'unexpected' }));
        const summary = yield* fakeLanguageModel(() => ({ text: summaryText }));
        const models: FluidcastModels = {
          voice: () => voice.model,
          base: base.model,
          summary: summary.model,
          speech: silentSpeech,
        };
        const built = yield* buildFluidcastSession(makeInput(session), { config, models });
        let latest: SessionState | undefined;
        yield* Effect.forkScoped(
          Stream.runForEach(built.session.subscribe(), (message) =>
            Effect.sync(() => {
              if (message._tag === 'Snapshot') latest = message.state;
              else if (message._tag !== 'Superseded' && latest !== undefined)
                latest = reduce(latest, message);
            }),
          ),
        );
        const stateWhere = (done: (state: SessionState) => boolean, ms = 5_000) =>
          Effect.gen(function* () {
            for (let waited = 0; ; waited += 10) {
              const state = latest;
              if (state !== undefined && done(state)) return state;
              if (waited >= ms) {
                return yield* Effect.die(new Error('the session never reached the state'));
              }
              yield* Effect.sleep('10 millis');
            }
          });
        const prompts = { voice: voice.prompts, base: base.prompts, summary: summary.prompts };
        return { value: yield* body({ built, prompts, stateWhere }), prompts };
      }),
    ).pipe(
      options.progressSchedule === undefined
        ? (effect) => effect
        : Effect.provideService(FluidcastSessionSettings, {
            progressSchedule: options.progressSchedule,
          }),
    ),
  );
}

const forward: FakeReply = { text: '[{"type":"forward_agent"}]', inputTokens: 5_000 };
const quiet: FakeReply = { text: '[]', inputTokens: 5_000 };
const forwardEachMessage = (call: number) => (call % 2 === 0 ? forward : quiet);

const runTwoExchanges = ({ built, prompts, stateWhere }: RoleSession) =>
  Effect.gen(function* () {
    const settled = (calls: number) =>
      stateWhere(
        (state) =>
          prompts.voice.length >= calls &&
          state.generation === 'idle' &&
          state.pendingResults.length === 0 &&
          state.executions.length === 0,
      );
    yield* Effect.orDie(built.session.command({ _tag: 'SendMessage', text: 'Explain the plan.' }));
    yield* settled(2);
    yield* Effect.orDie(built.session.command({ _tag: 'SendMessage', text: 'And the risks?' }));
    return yield* settled(4);
  });

const isSummary = (prompt: string) => prompt.includes(guidedWalkthroughSummaryPrompt);
const isProgress = (prompt: string) => prompt.includes(guidedWalkthroughProgressPrompt);

test('with compaction enabled, the summary model writes the summary the voice then reads', async () => {
  const { value: state, prompts } = await roleScenario(
    {
      history: { compaction: { enabled: true, aboveInputTokens: 1_000 } },
      sdk: { answer: {} },
      voice: forwardEachMessage,
    },
    runTwoExchanges,
  );
  const compaction = state.actions.find((action) => action.type === 'history_compaction');
  assert.ok(compaction, 'no history_compaction action was appended');
  assert.equal(compaction.text, summaryText);
  assert.ok(prompts.summary.some(isSummary));
  assert.ok(prompts.voice.at(-1)!.includes(summaryText), 'the voice never read the summary');
  assert.equal(prompts.voice.some(isSummary), false);
  assert.deepEqual(prompts.base, []);
});

test('without compaction enabled, no summary is written', async () => {
  for (const history of [undefined, { compaction: { enabled: false, aboveInputTokens: 1_000 } }]) {
    const { value: state, prompts } = await roleScenario(
      {
        ...(history === undefined ? {} : { history }),
        sdk: { answer: {} },
        voice: forwardEachMessage,
      },
      runTwoExchanges,
    );
    assert.equal(
      state.actions.some((action) => action.type === 'history_compaction'),
      false,
    );
    assert.equal(prompts.summary.some(isSummary), false);
  }
});

test("the Forward tool's progress sentences come from the summary model, not the voice's", async () => {
  const { prompts } = await roleScenario(
    {
      sdk: { answer: { after: '2 seconds' } },
      voice: () => forward,
      progressSchedule: Schedule.spaced('100 millis'),
    },
    (session) =>
      Effect.gen(function* () {
        yield* Effect.orDie(
          session.built.session.command({ _tag: 'SendMessage', text: 'Explain.' }),
        );
        for (let waited = 0; !session.prompts.summary.some(isProgress); waited += 50) {
          if (waited >= 1_500) return yield* Effect.die(new Error('no progress was written'));
          yield* Effect.sleep('50 millis');
        }
      }),
  );
  assert.ok(prompts.summary.some(isProgress));
  assert.deepEqual(prompts.base, []);
  assert.equal(prompts.voice.some(isProgress), false);
});
