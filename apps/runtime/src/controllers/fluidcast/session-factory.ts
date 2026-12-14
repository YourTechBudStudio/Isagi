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

import { asFluidcastWorker, type LiveSdkSession } from '../../harnesses/index.js';
import type { FluidcastConfig } from '../../runtime-config/index.js';
import { FluidcastStartFailed } from './errors.js';
import type { FluidcastSessionId } from './ids.js';
import type { FluidcastModels } from './models.js';

export interface FluidcastSessionInput {
  readonly agentSessionId: number;
  readonly fluidcastSessionId: FluidcastSessionId;
  readonly harness: AgentHarness;
  /** Hosted `LiveSdkSession` owned by `ControllerRegistry`. */
  readonly session: LiveSdkSession;
}

export interface BuiltFluidcastSession {
  readonly session: Session['Service'];
  readonly worker: WorkerHandle;
}

/**
 * A Fluidcast session's timings. Production uses the SDK's defaults; a test that waits for a
 * progress sentence provides a quicker schedule (`Effect.provideService(FluidcastSessionSettings, {...})`)
 * instead of waiting in real time.
 */
export const FluidcastSessionSettings = Context.Reference<{
  readonly progressSchedule: Schedule.Schedule<unknown>;
}>('isagi/runtime/fluidcast/FluidcastSessionSettings', {
  defaultValue: () => ({ progressSchedule: defaultProgressSchedule }),
});

export interface FluidcastSessionDependencies {
  readonly config: FluidcastConfig;
  readonly models: FluidcastModels;
}

/**
 * Builds one pure Fluidcast voice session in the caller's scope over an already-hosted
 * `LiveSdkSession` from `ControllerRegistry`.
 *
 * Uses `asFluidcastWorker(input.session)` for strict two-level Fluidcast 0.3.0 narrowing and
 * permits mid-turn (`initialStart.mode === 'active'`) attachment for zero-restart `gui -> fluidcast`
 * swaps. Closing the voice scope detaches only the voice overlay; the hosted `LiveSdkSession`
 * remains owned by `ControllerRegistry`.
 */
export const buildFluidcastSession = (
  input: FluidcastSessionInput,
  dependencies: FluidcastSessionDependencies,
): Effect.Effect<BuiltFluidcastSession, FluidcastStartFailed, Scope.Scope> =>
  Effect.gen(function* () {
    const { config, models } = dependencies;
    const worker = asFluidcastWorker(input.session);

    const tool = yield* forwardAgentTool({
      worker,
      continuePrompt: guidedWalkthroughContinuePrompt,
      progress: {
        schedule: (yield* FluidcastSessionSettings).progressSchedule,
        prompt: guidedWalkthroughProgressPrompt,
      },
    }).pipe(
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

    const voice = models.voice(
      outputJsonSchema({ speakers: sessionConfig.speakers, tools: sessionConfig.tools }),
    );
    const context = yield* Layer.build(
      harnessLayer(sessionConfig).pipe(
        Layer.provide([
          Layer.succeed(LanguageModel.LanguageModel, voice),
          Layer.succeed(SummaryModel, models.summary),
          Layer.succeed(SpeechSynthesizer, models.speech),
        ]),
      ),
    ).pipe(
      Effect.catchDefect(() =>
        Effect.fail(new FluidcastStartFailed({ reason: 'session_build_failed' })),
      ),
    );
    return { session: Context.get(context, Session), worker: tool.worker };
  });
