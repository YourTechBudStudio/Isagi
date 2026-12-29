import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { SpeechError, SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import { ToolFault, type Session } from '@yourtechbudstudio/fluidcast-harness';
import {
  CommandRejected,
  SpeechNotFound,
  ToolCommandRejected,
  type Command,
  type SubscriptionMessage,
} from '@yourtechbudstudio/fluidcast-harness/protocol';
import type { WorkerHandle } from '@yourtechbudstudio/fluidcast-tool-agent';
import {
  InteractionError,
  SkillsUnavailable,
  type Skill,
  type TranscriptMessage,
  type WorkerInteractionResponse,
  type WorkerSummary,
} from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import {
  Context,
  Deferred,
  type Duration,
  Effect,
  Layer,
  Ref,
  Stream,
  SubscriptionRef,
} from 'effect';
import { LanguageModel, type Prompt, type Response as AiResponse } from 'effect/ai';
import { HttpClient, HttpClientResponse } from 'effect/http';

import { apiBasePath } from '@isagi/shared/contracts';

import { ProcessTokens } from '../../../access/index.js';
import { makeFakeLiveSdkSession } from '../../../harnesses/testing.js';
import { testModelProvidersLayer } from '../../../model-providers/testing.js';
import { publishOnlyRecordingEventBus } from '../../../platform/events/testing.js';
import { withListeningServer } from '../../../platform/http/testing.js';
import { LaunchEnvironment } from '../../../pty-processes/index.js';
import {
  RuntimeConfig,
  type FluidcastConfig,
  type FluidcastConfigState,
} from '../../../runtime-config/index.js';
import { defaultRuntimeConfig } from '../../../runtime-config/testing.js';
import { ControllerRegistry } from '../../registry/index.js';
import { registerFluidcastRoutes } from '../api.js';
import { FluidcastStartFailed } from '../errors.js';
import type { FluidcastSessionId } from '../ids.js';
import type { FluidcastModels } from '../models.js';
import type { BuiltFluidcastSession, FluidcastSessionInput } from '../session-factory.js';
import {
  FluidcastSessions,
  makeFluidcastSessions,
  type FluidcastSessionBuilder,
} from '../sessions.service.js';

/** A Fluidcast config over `testProviders`; nothing in these tests reaches a real service. */
export function fluidcastConfig(overrides: Partial<FluidcastConfig> = {}): FluidcastConfig {
  return {
    enabled: true,
    languageModel: { provider: 'local', model: 'test-model' },
    speech: { provider: 'local', model: 'tts-test', options: { voice: 'alloy' } },
    structuredOutput: false,
    preset: { profile: 'compact' },
    ...overrides,
  };
}

/** The provider `fluidcastConfig` names, plus any given. */
export const testProviders = (
  options: Partial<Parameters<typeof testModelProvidersLayer>[0]> = {},
) =>
  testModelProvidersLayer({
    ...options,
    modelProviders: {
      local: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1', apiKey: 'sk-test' },
      ...options.modelProviders,
    },
  });

export interface FakeReply {
  readonly text: string;
  readonly inputTokens?: number;
}

export const fakeLanguageModel = (reply: (call: number) => FakeReply) =>
  Effect.gen(function* () {
    const prompts: string[] = [];
    const model = yield* LanguageModel.make({
      generateText: () => Effect.die('unused'),
      streamText: (options) =>
        Stream.suspend(() => {
          const { text, inputTokens } = reply(prompts.length);
          prompts.push(options.prompt.content.map(promptText).join('\n'));
          const parts: AiResponse.StreamPartEncoded[] = [
            { type: 'text-delta', id: 't', delta: text },
          ];
          if (inputTokens !== undefined) {
            parts.push({
              type: 'finish',
              reason: 'stop',
              usage: {
                inputTokens: {
                  uncached: undefined,
                  total: inputTokens,
                  cacheRead: undefined,
                  cacheWrite: undefined,
                },
                outputTokens: { total: 1, text: undefined, reasoning: undefined },
              },
            });
          }
          return Stream.fromIterable(parts);
        }),
    });
    return { model, prompts };
  });

const promptText = (message: Prompt.Message) =>
  typeof message.content === 'string'
    ? message.content
    : message.content.map((part) => ('text' in part ? part.text : '')).join('');

export const silentSpeech: FluidcastModels['speech'] = {
  synthesizer: SpeechSynthesizer.of({ synthesize: () => Stream.empty }),
  voice: { name: 'alloy' },
  format: 'opus',
};

export function recordingHttpClient() {
  const bodies: Array<Record<string, unknown>> = [];
  const chunk = {
    id: 'c',
    object: 'chat.completion.chunk',
    created: 0,
    model: 'test-model',
    choices: [{ index: 0, delta: { content: '[]' }, finish_reason: 'stop' }],
  };
  const client = HttpClient.make((request) => {
    if (request.body._tag === 'Uint8Array') {
      bodies.push(
        JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>,
      );
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
          headers: { 'content-type': 'text/event-stream' },
        }),
      ),
    );
  });
  return { bodies, layer: Layer.succeed(HttpClient.HttpClient, client) };
}

export function fakeLaunchEnvironment(
  environment: NodeJS.ProcessEnv,
): Layer.Layer<LaunchEnvironment | ProcessTokens> {
  return Layer.effect(
    LaunchEnvironment,
    Effect.gen(function* () {
      const tokens = yield* ProcessTokens;
      return LaunchEnvironment.of({
        userEnvironment: environment,
        forProcess: (holder) =>
          Effect.map(tokens.issue(holder), (token) => ({
            ...environment,
            ISAGI_RUNTIME_TOKEN: token,
          })),
      });
    }),
  ).pipe(Layer.provideMerge(ProcessTokens.layer));
}

export function withLaunchEnvironment<A>(
  executables: readonly string[],
  run: (layer: Layer.Layer<LaunchEnvironment | ProcessTokens>, binDirectory: string) => Promise<A>,
): Promise<A> {
  const bin = mkdtempSync(join(tmpdir(), 'isagi-fluidcast-bin-'));
  for (const name of executables) {
    writeFileSync(join(bin, name), '#!/bin/sh\n', 'utf8');
    chmodSync(join(bin, name), 0o755);
  }
  const layer = fakeLaunchEnvironment({ HOME: '/home/dev', PATH: bin });
  return run(layer, bin).finally(() => rmSync(bin, { recursive: true, force: true }));
}

export const emptySessionState = {
  actions: [],
  cursor: 0,
  generation: 'idle',
  playback: null,
  executions: [],
  pendingResults: [],
  pendingProgress: [],
  replay: null,
  start: null,
  started: null,
  paused: false,
  speakers: [{ id: 'host', name: 'Host' }],
  speech: { mimeType: 'audio/ogg' },
} as const;

export function fakeBuiltSession() {
  const commands: Command[] = [];
  const status = Effect.runSync(
    SubscriptionRef.make<WorkerSummary>({
      _tag: 'WorkerSummary',
      status: 'idle',
      sessionId: null,
      backgroundTasks: 0,
      activeInteraction: null,
      waitingInteractions: 0,
    }),
  );
  const transcript = Effect.runSync(
    SubscriptionRef.make<TranscriptMessage>({ _tag: 'TranscriptSnapshot', entries: [] }),
  );
  let skills: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable> = Effect.succeed([]);
  let respondToPromptImpl: (
    requestId: string,
    response: WorkerInteractionResponse,
  ) => Effect.Effect<void, InteractionError | ToolFault> = () =>
    Effect.fail(new InteractionError({ reason: 'Unsupported' }));
  const nativeId = Ref.makeUnsafe<string | null>(null);
  const fault = Deferred.makeUnsafe<ToolFault>();
  const state = {
    closed: false,
    commandStarted: false,
    commandInterrupted: false,
    open: { status: 0, transcript: 0 },
  };
  const tracked = <A>(feed: 'status' | 'transcript', stream: Stream.Stream<A>) =>
    Stream.unwrap(
      Effect.sync(() => {
        state.open[feed] += 1;
        return stream;
      }),
    ).pipe(Stream.ensuring(Effect.sync(() => void (state.open[feed] -= 1))));
  const session: Session['Service'] = {
    state: Effect.succeed(emptySessionState),
    states: Stream.make(emptySessionState).pipe(Stream.concat(Stream.never)),
    subscribe: () =>
      Stream.make({ _tag: 'Snapshot', state: emptySessionState } as SubscriptionMessage).pipe(
        Stream.concat(Stream.never),
      ),
    command: (command) => {
      if (command._tag === 'Start') {
        return Effect.fail(new CommandRejected({ command: 'Start', phase: 'idle' }));
      }
      if (command._tag === 'Next') {
        return Effect.sync(() => {
          state.commandStarted = true;
        }).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() =>
            Effect.sync(() => {
              state.commandInterrupted = true;
            }),
          ),
        );
      }
      if (command._tag === 'ToolCommand') {
        return Effect.fail(
          new ToolCommandRejected({ executionId: command.executionId, reason: 'stale' }),
        );
      }
      return Effect.sync(() => void commands.push(command));
    },
    speech: (actionId) => {
      if (actionId === 'missing') return Stream.fail(new SpeechNotFound({ actionId }));
      if (actionId === 'broken') return Stream.fail(new SpeechError({ reason: 'RequestError' }));
      return Stream.make(new TextEncoder().encode(`audio for ${actionId}`));
    },
  };
  const worker: WorkerHandle = {
    status: tracked('status', SubscriptionRef.changes(status)),
    transcript: tracked('transcript', SubscriptionRef.changes(transcript)),
    skills: Effect.suspend(() => skills),
    fault: Deferred.await(fault),
    sessionId: Ref.get(nativeId),
    respondToPrompt: (requestId, response) =>
      Effect.suspend(() => respondToPromptImpl(requestId, response)),
  };
  return {
    built: { session, worker } satisfies BuiltFluidcastSession,
    commands,
    state,
    reportNativeId: (id: string) =>
      Effect.runSync(
        Effect.andThen(
          Ref.set(nativeId, id),
          SubscriptionRef.set(status, {
            _tag: 'WorkerSummary',
            status: 'working',
            sessionId: id,
            backgroundTasks: 0,
            activeInteraction: null,
            waitingInteractions: 0,
          }),
        ),
      ),
    reportNativeIdSilently: (id: string) => Effect.runSync(Ref.set(nativeId, id)),
    reportStatus: (next: 'idle' | 'working' | 'failed') =>
      Effect.runSync(SubscriptionRef.update(status, (summary) => ({ ...summary, status: next }))),
    appendTranscript: (message: TranscriptMessage) =>
      Effect.runSync(SubscriptionRef.set(transcript, message)),
    listSkillsWith: (listing: Effect.Effect<ReadonlyArray<Skill>, SkillsUnavailable>) => {
      skills = listing;
    },
    respondToPromptWith: (
      handler: (
        requestId: string,
        response: WorkerInteractionResponse,
      ) => Effect.Effect<void, InteractionError | ToolFault>,
    ) => {
      respondToPromptImpl = handler;
    },
    faultWith: (reason: string) =>
      Effect.runSync(Deferred.succeed(fault, new ToolFault({ reason }))),
  };
}

export type FakeBuiltSession = ReturnType<typeof fakeBuiltSession>;

export interface ServedFakeSession {
  readonly sessions: FluidcastSessions['Service'];
  readonly fake: FakeBuiltSession;
  readonly fluidcastSessionId: FluidcastSessionId;
  readonly base: string;
}

export function serveFakeSession(run: (served: ServedFakeSession) => Promise<void>) {
  const fake = fakeBuiltSession();
  const fixture = fakeSessionsLayer({ fakes: [fake] });
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const sessions = Context.get(yield* Layer.build(fixture.layer), FluidcastSessions);
        const { fluidcastSessionId } = yield* sessions.attach({
          agentSessionId: 7,
          harness: 'codex',
        });
        yield* Effect.promise(() =>
          withListeningServer(
            Layer.succeed(FluidcastSessions, sessions),
            registerFluidcastRoutes,
            (server) =>
              run({
                sessions,
                fake,
                fluidcastSessionId,
                base: `${server.origin}${apiBasePath}/fluidcast-sessions/${fluidcastSessionId}`,
              }),
          ),
        );
      }),
    ),
  );
}

export async function readEvents(body: ReadableStream<Uint8Array>, count: number) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  const events = () =>
    [...text.matchAll(/^data: (.*)$/gm)].map((match) => JSON.parse(match[1]!) as unknown);
  while (events().length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return { events: events(), reader };
}

export function fakeSessionsLayer(options: {
  readonly fakes: ReadonlyArray<FakeBuiltSession | 'build_failed'>;
  readonly builder?: FluidcastSessionBuilder;
  readonly state?: FluidcastConfigState;
  readonly modelProviders?: Readonly<Record<string, unknown>>;
  readonly environment?: NodeJS.ProcessEnv;
  readonly buildTimeout?: Duration.Input;
}) {
  const events = publishOnlyRecordingEventBus('FluidcastSessions does not subscribe');
  const built: FluidcastSessionInput[] = [];
  let next = 0;
  const build: FluidcastSessionBuilder = (input) =>
    Effect.gen(function* () {
      built.push(input);
      const fake = options.fakes[next++];
      if (fake === undefined) return yield* Effect.die('no more fake sessions');
      if (fake === 'build_failed') {
        return yield* new FluidcastStartFailed({ reason: 'session_build_failed' });
      }
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          fake.state.closed = true;
        }),
      );
      return fake.built;
    });

  const registryLayer = Layer.effect(
    ControllerRegistry,
    Effect.gen(function* () {
      const fakeLive = yield* makeFakeLiveSdkSession({
        executionId: 'fake-exec-1',
        harness: 'codex',
      });
      return ControllerRegistry.of({
        getGeneration: () => Effect.succeed(0),
        getVoiceOverlay: () => Effect.succeed(null),
        setVoiceOverlay: () => Effect.succeed(1),
        clearVoiceOverlay: () => Effect.succeed(0),
        bumpGeneration: () => Effect.succeed(1),
        getHostedSdk: () =>
          Effect.succeed({
            status: 'live',
            executionId: 'fake-exec-1',
            since: new Date().toISOString(),
            session: fakeLive.session,
          }),
        listHostedSdkExecutions: Effect.succeed([]),
        startSdkExecution: () => Effect.die('startSdkExecution is not used'),
        closeSdkExecution: () => Effect.void,
        isHeldForDeletion: () => Effect.succeed(false),
        holdForDeletion: () => Effect.void,
      });
    }),
  );

  const layer = Layer.effect(
    FluidcastSessions,
    makeFluidcastSessions(
      options.builder ?? build,
      options.buildTimeout === undefined ? undefined : { buildTimeout: options.buildTimeout },
    ),
  ).pipe(
    Layer.provide([
      Layer.succeed(RuntimeConfig, {
        get: Effect.succeed({
          ...defaultRuntimeConfig,
          fluidcast: options.state ?? { status: 'ready', config: fluidcastConfig() },
        }),
        patchConfig: () => Effect.die('not used'),
        updateHarnessInterface: () => Effect.die('not used'),
        updateClientSettings: () => Effect.die('not used'),
      }),
      events.layer,
      registryLayer,
      testProviders({
        modelProviders: options.modelProviders ?? {},
        environment: options.environment,
      }),
    ]),
    Layer.provideMerge(fakeLaunchEnvironment(options.environment ?? {})),
  );
  return { layer, events: events.events, built };
}

export function hangingHttpClient(cleanupMs: number) {
  let markRequested: () => void = () => {};
  const requested = new Promise<void>((resolve) => (markRequested = resolve));
  const client = HttpClient.make((request) => {
    markRequested();
    const body = new ReadableStream<Uint8Array>({
      cancel: () => new Promise((resolve) => setTimeout(resolve, cleanupMs)),
    });
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response(body, { headers: { 'content-type': 'text/event-stream' } }),
      ),
    );
  });
  return { requested, layer: Layer.succeed(HttpClient.HttpClient, client) };
}
