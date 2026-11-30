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
  guidedWalkthroughProgressPrompt,
  guidedWalkthroughSummaryPrompt,
} from '@yourtechbudstudio/fluidcast-presets';
import {
  defaultProgressSchedule,
  forwardAgentTool,
  type WorkerHandle,
} from '@yourtechbudstudio/fluidcast-tool-agent';
import { claudeWorker } from '@yourtechbudstudio/fluidcast-tool-agent/claude';
import { codexWorker } from '@yourtechbudstudio/fluidcast-tool-agent/codex';
import { askTool } from '@yourtechbudstudio/fluidcast-tool-ask';
import { showTool } from '@yourtechbudstudio/fluidcast-tool-show';
import { Context, Effect, Layer, type Schedule, type Scope } from 'effect';
import { LanguageModel } from 'effect/ai';

import type { AgentHarness } from '@isagi/shared/contracts';

import { ProcessTokens } from '../access/index.js';
import {
  HarnessLaunchers,
  type LaunchablePlan,
  type SdkWorkerFactories,
} from '../harnesses/index.js';
import { LaunchEnvironment } from '../pty-processes/index.js';
import type { FluidcastConfig } from '../runtime-config/index.js';
import { continueStart } from './continuation.js';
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
 * How a worker type is made for each harness. Production uses the SDK's workers; the module's
 * tests pass fakes. Internal: not exported from the module index.
 */
export type FluidcastWorkers = SdkWorkerFactories;

export const sdkWorkers: FluidcastWorkers = { claude: claudeWorker, codex: codexWorker };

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
  readonly workers: FluidcastWorkers;
}

/**
 * Builds one Fluidcast session in the caller's scope, which owns everything it starts: the worker
 * first, then the Harness, so the Harness is torn down first.
 *
 * The worker is the harness's own SDK driver's worker, with no hook settings, args or thread, in the environment
 * Isagi gives every launched process; every event it emits is recorded for observation. With a resume plan the
 * worker attaches to that conversation; if the conversation has an answer, the session opens on a
 * continuation start that waits for a tap, and otherwise on the composer. Without an ID the first
 * forward starts a new native session. No model or effort is passed: the agent keeps its own. Isagi
 * adds no modifier of its own; a skill the listener types as `/name` passes through to the worker.
 * The voice speaks through `models.voice`, while progress sentences and history summaries come from
 * `models.summary`; history compaction is on only when the config enables it.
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
    const { worker, forward } = yield* launchers
      .sdkWorker({
        session: { id: input.agentSessionId, harness: input.harness, cwd: input.cwd },
        executionId: input.fluidcastSessionId,
        resume: input.resume,
        environment: processEnvironment,
        workers,
      })
      .pipe(
        // The only failure an SDK driver reports is its executable missing (an unavailable driver is refused before
        // a handoff starts), so it keeps that reason.
        Effect.mapError(() => new FluidcastStartFailed({ reason: 'executable_not_found' })),
      );

    const tool = yield* forwardAgentTool({
      worker,
      ...forward,
      progress: {
        schedule: (yield* FluidcastSessionSettings).progressSchedule,
        prompt: guidedWalkthroughProgressPrompt,
      },
    }).pipe(
      // Progress sentences come from the summary model, read through the SDK's `summaryModel`.
      Effect.provideService(LanguageModel.LanguageModel, models.base),
      Effect.provideService(SummaryModel, models.summary),
      Effect.mapError((error) => new FluidcastSessionUnreadable({ reason: error.reason })),
    );

    // Read from the native session's main agent when it was attached, never from the rendered
    // transcript, whose subagent entries are not the agent's answer.
    const answer = tool.worker.lastAnswer;
    const { name, instructions } = config.preset.voice;
    const preset = guidedWalkthrough({
      profile: config.preset.profile,
      voice: { name, ...(instructions === undefined ? {} : { instructions }) },
    });
    const sessionConfig: SessionConfig = {
      ...preset,
      speechFormat: config.speech.format,
      tools: [showTool(), askTool(), tool.tool],
      ...(answer === undefined ? {} : { start: continueStart(answer) }),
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
