import { OpenAiClient } from '@effect/ai-openai/OpenAiClient';
import {
  SpeechSynthesizer,
  type AudioFormat,
  type Voice,
} from '@yourtechbudstudio/fluidcast-core/speech';
import * as OpenAiSpeech from '@yourtechbudstudio/fluidcast-core/speech/openai';
import { Context, Effect, type JsonSchema, Layer, Result, type Scope } from 'effect';
import type { LanguageModel } from 'effect/ai';

import {
  ModelProviders,
  type ModelUnavailable,
  type SpeechConnection,
} from '../../model-providers/index.js';
import type { FluidcastConfig } from '../../runtime-config/index.js';

/**
 * The configured models by role, built once and shared by every session: they are stateless
 * clients. The voice is the only model ever constrained to Fluidcast's output schema; every other
 * role gets plain text, as the SDK's `SummaryModel` contract requires.
 */
export interface FluidcastModels {
  /**
   * The voice's model for a session whose output schema is `outputSchema`: constrained to it when
   * the config's `structuredOutput` is true, else `base` itself.
   */
  readonly voice: (outputSchema: JsonSchema.JsonSchema) => LanguageModel.LanguageModel;
  /** The voice's model, unwrapped. */
  readonly base: LanguageModel.LanguageModel;
  /** Writes progress sentences and history summaries: the `summaryModel`, else `base`. */
  readonly summary: LanguageModel.LanguageModel;
  readonly speech: {
    readonly synthesizer: SpeechSynthesizer['Service'];
    readonly voice: Voice;
    readonly format: AudioFormat;
  };
}

/** The `fluidcast` fields that name a model. */
export type FluidcastModelRole = 'languageModel' | 'summaryModel' | 'speech';

export interface FluidcastModelFailure {
  readonly role: FluidcastModelRole;
  readonly error: ModelUnavailable;
}

/**
 * Gets each role's client from `ModelProviders`, in the caller's scope, and adds Fluidcast's own
 * speech layer. None makes a request until a session generates or speaks. Fails with every role that
 * has no usable model, so one start names everything there is to fix.
 */
export const buildFluidcastModels = (
  config: FluidcastConfig,
): Effect.Effect<
  FluidcastModels,
  ReadonlyArray<FluidcastModelFailure>,
  Scope.Scope | ModelProviders
> =>
  Effect.gen(function* () {
    const providers = yield* ModelProviders;
    const voice = yield* Effect.result(
      config.structuredOutput
        ? providers.structuredLanguageModel(config.languageModel)
        : Effect.map(providers.languageModel(config.languageModel), (base) => ({
            base,
            constrainedTo: () => base,
          })),
    );
    const summary =
      config.summaryModel === undefined
        ? Result.succeed(undefined)
        : yield* Effect.result(providers.languageModel(config.summaryModel));
    const speech = yield* Effect.result(
      Effect.flatMap(providers.speech(config.speech), buildSpeech),
    );
    if (Result.isSuccess(voice) && Result.isSuccess(summary) && Result.isSuccess(speech)) {
      const { base, constrainedTo } = voice.success;
      return {
        voice: constrainedTo,
        base,
        summary: summary.success ?? base,
        speech: speech.success,
      };
    }
    return yield* Effect.fail([
      ...failureOf('languageModel', voice),
      ...failureOf('summaryModel', summary),
      ...failureOf('speech', speech),
    ]);
  });

const failureOf = (
  role: FluidcastModelRole,
  result: Result.Result<unknown, ModelUnavailable>,
): ReadonlyArray<FluidcastModelFailure> =>
  Result.isFailure(result) ? [{ role, error: result.failure }] : [];

const buildSpeech = ({ client, model, options }: SpeechConnection) =>
  Effect.map(
    Layer.build(
      OpenAiSpeech.layer({
        model,
        ...(options.speed === undefined ? {} : { speed: options.speed }),
      }).pipe(Layer.provide(Layer.succeed(OpenAiClient, client))),
    ),
    (context): FluidcastModels['speech'] => ({
      synthesizer: Context.get(context, SpeechSynthesizer),
      voice: {
        name: options.voice,
        ...(options.instructions === undefined ? {} : { instructions: options.instructions }),
      },
      format: options.format ?? 'opus',
    }),
  );
