import { outputJsonSchema } from '@yourtechbudstudio/fluidcast-core/generation';
import { SpeechSynthesizer } from '@yourtechbudstudio/fluidcast-core/speech';
import {
  layer as harnessLayer,
  Session,
  type SessionConfig,
  SummaryModel,
} from '@yourtechbudstudio/fluidcast-harness';
import {
  guidedWalkthrough,
  guidedWalkthroughContinuePrompt,
  guidedWalkthroughProgressPrompt,
  guidedWalkthroughSummaryPrompt,
} from '@yourtechbudstudio/fluidcast-presets';
import {
  defaultProgressSchedule,
  forwardAgentTool,
  type WorkerHandle,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { askTool } from '@yourtechbudstudio/fluidcast-tool-ask';
import { showTool } from '@yourtechbudstudio/fluidcast-tool-show';
import { Context, Effect, Layer, type Schedule, type Scope } from 'effect';
import { LanguageModel } from 'effect/ai';

import type { AgentHarness } from '@isagi/shared/contracts';

import { ProcessTokens } from '../access/index.js';
import {
  HarnessLaunchers,
  WorkerSetupError,
  type LaunchablePlan,
  type SdkWorkerFactories,
} from '../harnesses/index.js';
import { LaunchEnvironment } from '../pty-processes/index.js';
import type { FluidcastConfig } from '../runtime-config/index.js';
import { FluidcastSessionUnreadable, FluidcastStartFailed } from './errors.js';
import type { FluidcastSessionId } from './ids.js';
import type { FluidcastModels } from './models.js';

export interface FluidcastSessionInput {
  readonly agentSessionId: number;
  readonly fluidcastSessionId: FluidcastSessionId;
  /** A harness with an SDK driver: the caller checked `hasSdkDriver`. */
  readonly harness: AgentHarness;
  /** Where a new worker runs; an attached session runs in its own recorded directory. */
  readonly cwd: string;
  /** The plan the agent-session service decided: resume the native session, or start a new one. */
  readonly resume: LaunchablePlan;
}

export interface BuiltFluidcastSession {
  readonly session: Session['Service'];
  readonly worker: WorkerHandle;
}

/**
 * A Fluidcast session's timings. Production uses the SDK's defaults; a test that waits for a progress sentence
 * provides a quicker schedule (`Effect.provideService(FluidcastSessionSettings, {...})`) instead of waiting in real
 * time.
 */
export const FluidcastSessionSettings = Context.Reference<{
  /** When the Forward tool writes a progress sentence while the worker is busy. */
  readonly progressSchedule: Schedule.Schedule<unknown>;
}>('isagi/runtime/fluidcast/FluidcastSessionSettings', {
  defaultValue: () => ({ progressSchedule: defaultProgressSchedule }),
});

export interface FluidcastSessionDependencies {
  readonly config: FluidcastConfig;
  readonly models: FluidcastModels;
  /** Optional test-seam overrides; production omits this so each driver uses its own worker. */
  readonly workers?: SdkWorkerFactories | undefined;
}

/**
 * Builds one Fluidcast session in the caller's scope, which owns everything it starts: the live
 * worker first, then `forwardAgentTool`, then the Harness, so teardown runs in reverse order.
 *
 * `HarnessLaunchers.sdkWorker` builds the harness's own host-owned `Worker` (reading any resumed
 * native session's directory and history up front, wrapping its raw connection stream with the SDK
 * recorder, and launching the agent process lazily on the first send in the session's scope).
 * `forwardAgentTool` attaches to that `Worker`'s snapshot and derives `tool.initialStart`: a
 * `ready` start when a resumed session has a last answer (waiting for a tap), or none (opening on
 * the composer). Isagi never attaches mid-turn, so an `active` initial start is refused as a
 * defect. `SessionConfig.start` is never set.
 *
 * No model or effort override is passed: the agent keeps its own. Isagi adds no modifier of its
 * own; a skill the listener types as `/name` passes through to the worker. The voice speaks
 * through `models.voice`, while progress sentences and history summaries come from `models.summary`;
 * history compaction is on only when the config enables it.
 */
export const buildFluidcastSession = (
  input: FluidcastSessionInput,
  dependencies: FluidcastSessionDependencies,
): Effect.Effect<
  BuiltFluidcastSession,
  FluidcastSessionUnreadable | FluidcastStartFailed,
  Scope.Scope | HarnessLaunchers | LaunchEnvironment | ProcessTokens
> =>
  Effect.gen(function* () {
    const { config, models, workers } = dependencies;
    const launchers = yield* HarnessLaunchers;
    // One token for this SDK execution, shared by the worker and the probe. Issuance and release
    // registration happen together, so an interruption of this (interruptible) build cannot land
    // between them and leave the token live; `watchHealth` also releases it on an observed fault.
    const holder = { _tag: 'sdk', executionId: input.fluidcastSessionId } as const;
    const tokens = yield* ProcessTokens;
    const processEnvironment = yield* Effect.acquireRelease(
      (yield* LaunchEnvironment).forProcess(holder),
      () => tokens.release(holder),
    );
    const worker = yield* launchers
      .sdkWorker({
        session: { id: input.agentSessionId, harness: input.harness, cwd: input.cwd },
        executionId: input.fluidcastSessionId,
        resume: input.resume,
        environment: processEnvironment,
        workers,
      })
      .pipe(
        Effect.mapError((error) =>
          error instanceof WorkerSetupError
            ? new FluidcastSessionUnreadable({ reason: error.reason })
            : // The only other failure an SDK driver reports is its executable missing (an
              // unavailable driver is refused before a handoff starts).
              new FluidcastStartFailed({ reason: 'executable_not_found' }),
        ),
      );

    const tool = yield* forwardAgentTool({
      worker,
      continuePrompt: guidedWalkthroughContinuePrompt,
      progress: {
        schedule: (yield* FluidcastSessionSettings).progressSchedule,
        prompt: guidedWalkthroughProgressPrompt,
      },
    }).pipe(
      // Progress sentences come from the summary model, read through the SDK's `summaryModel`.
      Effect.provideService(LanguageModel.LanguageModel, models.base),
      Effect.provideService(SummaryModel, models.summary),
      Effect.tapError((error) =>
        Effect.logWarning('fluidcast forward tool failed to attach to worker').pipe(
          Effect.annotateLogs({
            agentSessionId: input.agentSessionId,
            fluidcastSessionId: input.fluidcastSessionId,
            harness: input.harness,
            reason: error.reason,
          }),
        ),
      ),
      Effect.mapError(() => new FluidcastStartFailed({ reason: 'session_build_failed' })),
    );

    // Isagi never attaches mid-turn: the chat UI is a TUI, switching to voice interrupts any
    // running turn (ADR 0007), and `makeLiveWorker` connects lazily on the first send. An `active`
    // initial start therefore indicates a broken invariant and is refused rather than silently run.
    if (tool.tool.initialStart?.mode === 'active') {
      yield* Effect.logWarning('fluidcast worker reported active initial start').pipe(
        Effect.annotateLogs({
          agentSessionId: input.agentSessionId,
          fluidcastSessionId: input.fluidcastSessionId,
          harness: input.harness,
        }),
      );
      return yield* new FluidcastStartFailed({ reason: 'session_build_failed' });
    }

    const { name, instructions } = config.preset.voice;
    const preset = guidedWalkthrough({
      profile: config.preset.profile,
      voice: { name, ...(instructions === undefined ? {} : { instructions }) },
    });
    const sessionConfig: SessionConfig = {
      ...preset,
      speechFormat: config.speech.format,
      tools: [showTool(), askTool(), tool.tool],
      ...(config.history?.compaction.enabled === true
        ? {
            history: {
              compaction: {
                enabled: true,
                aboveInputTokens: config.history.compaction.aboveInputTokens,
                prompt: guidedWalkthroughSummaryPrompt,
              },
            },
          }
        : {}),
    };

    // The schema is built once per session, from the same speakers and tools as the prompt.
    const voice = models.voice(
      outputJsonSchema({ speakers: sessionConfig.speakers, tools: sessionConfig.tools }),
    );
    // Built fresh per session: layers are memoized by identity.
    const context = yield* Layer.build(
      harnessLayer(sessionConfig).pipe(
        Layer.provide([
          Layer.succeed(LanguageModel.LanguageModel, voice),
          // Always provided: the SDK needs a plain summary model beside a possibly wrapped voice.
          Layer.succeed(SummaryModel, models.summary),
          Layer.succeed(SpeechSynthesizer, models.speech),
        ]),
      ),
    ).pipe(
      // The Harness checks its configuration when it builds and dies on a defect there.
      Effect.catchDefect(() =>
        Effect.fail(new FluidcastStartFailed({ reason: 'session_build_failed' })),
      ),
    );
    return { session: Context.get(context, Session), worker: tool.worker };
  });
