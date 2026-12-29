import * as OpenAiClient from '@effect/ai-openai/OpenAiClient';
import { Context, Effect, type JsonSchema, Layer, Schema, type Scope } from 'effect';
import { LanguageModel } from 'effect/ai';
import { FetchHttpClient, HttpClient } from 'effect/http';

import {
  languageModelOptionsSchemas,
  schemaIssuePaths,
  speechOptionsSchema,
  type LanguageModelReference,
  type ModelProvider,
  type SpeechModelReference,
  type SpeechOptions,
} from '@isagi/shared/global-config';

import { LaunchEnvironment } from '../pty-processes/index.js';
import { resolveSecretReference, RuntimeConfig } from '../runtime-config/index.js';
import { withAnthropicStructuredOutput } from './anthropic-structured-output.js';
import { ModelProviderUnavailable, ModelRequestInvalid, type ModelUnavailable } from './errors.js';
import {
  anthropicLanguageModel,
  compatibleLanguageModel,
  connectionOf,
  openAiLanguageModel,
} from './language-model.js';
import { withStructuredOutput } from './structured-output.js';

/** A language model that can also constrain its replies to a JSON Schema. */
export interface StructuredLanguageModel {
  /** Plain text. */
  readonly base: LanguageModel.LanguageModel;
  /** The same model with every streamed reply constrained to `schema`. */
  readonly constrainedTo: (schema: JsonSchema.JsonSchema) => LanguageModel.LanguageModel;
}

/** What a caller needs to synthesize speech: a client for the provider, and the request's checked options. */
export interface SpeechConnection {
  readonly client: OpenAiClient.Service;
  readonly model: string;
  readonly options: SpeechOptions;
}

const make = Effect.gen(function* () {
  const { modelProviders } = yield* (yield* RuntimeConfig).get;
  const { userEnvironment } = yield* LaunchEnvironment;
  const httpClient = yield* HttpClient.HttpClient;

  /** The named entry with its key resolved from the login-shell environment. */
  const connect = (id: string): Effect.Effect<ModelProvider, ModelUnavailable> =>
    Effect.suspend((): Effect.Effect<ModelProvider, ModelUnavailable> => {
      const entry = modelProviders.get(id);
      if (entry === undefined) return invalidRequest(id, 'provider_unknown', ['provider']);
      if (entry.status === 'invalid') {
        return Effect.fail(
          new ModelProviderUnavailable({
            provider: id,
            reason: 'invalid',
            issuePaths: entry.issuePaths,
            variable: null,
          }),
        );
      }
      const { provider } = entry;
      if (provider.apiKey === undefined) return Effect.succeed(provider);
      const key = resolveSecretReference(provider.apiKey, userEnvironment);
      return key._tag === 'resolved'
        ? Effect.succeed({ ...provider, apiKey: key.value })
        : Effect.fail(
            new ModelProviderUnavailable({
              provider: id,
              reason: 'key_unset',
              issuePaths: [`modelProviders.${id}.apiKey`],
              variable: key.variable,
            }),
          );
    });

  const buildLanguageModel = Effect.fnUntraced(
    function* (
      request: LanguageModelReference,
      provider: ModelProvider,
      structuredOutput: boolean,
    ) {
      const layer = yield* languageModelLayer(request, provider, structuredOutput);
      // Its own build: merged, one `LanguageModel` layer would replace another.
      const context = yield* Layer.build(layer);
      return Context.get(context, LanguageModel.LanguageModel);
    },
    Effect.provideService(HttpClient.HttpClient, httpClient),
  );

  return ModelProviders.of({
    languageModel: Effect.fn('ModelProviders.languageModel')(function* (request) {
      return yield* buildLanguageModel(request, yield* connect(request.provider), false);
    }),
    structuredLanguageModel: Effect.fn('ModelProviders.structuredLanguageModel')(
      function* (request) {
        const provider = yield* connect(request.provider);
        if (provider.type === 'openai') {
          return yield* invalidRequest(request.provider, 'structured_output_unsupported', [
            'provider',
          ]);
        }
        const constrain =
          provider.type === 'anthropic' ? withAnthropicStructuredOutput : withStructuredOutput;
        const base = yield* buildLanguageModel(request, provider, true);
        return { base, constrainedTo: (schema) => constrain(base, schema) };
      },
    ),
    speech: Effect.fn('ModelProviders.speech')(function* (request) {
      const provider = yield* connect(request.provider);
      if (provider.type === 'anthropic') {
        return yield* invalidRequest(request.provider, 'speech_unsupported', ['provider']);
      }
      const options = yield* decodeOptions(speechOptionsSchema, request);
      const context = yield* Layer.build(OpenAiClient.layer(connectionOf(provider))).pipe(
        Effect.provideService(HttpClient.HttpClient, httpClient),
      );
      return {
        client: Context.get(context, OpenAiClient.OpenAiClient),
        model: request.model,
        options,
      };
    }),
  });
});

const languageModelLayer = (
  request: LanguageModelReference,
  provider: ModelProvider,
  structuredOutput: boolean,
) => {
  switch (provider.type) {
    case 'openai':
      return Effect.map(decodeOptions(languageModelOptionsSchemas.openai, request), (options) =>
        openAiLanguageModel(provider, request.model, options),
      );
    case 'openai-compatible':
      return Effect.map(
        decodeOptions(languageModelOptionsSchemas['openai-compatible'], request),
        (options) => compatibleLanguageModel(provider, request.model, options),
      );
    case 'anthropic':
      return Effect.map(decodeOptions(languageModelOptionsSchemas.anthropic, request), (options) =>
        anthropicLanguageModel(provider, request.model, options, { structuredOutput }),
      );
  }
};

/** Checks `options` for the provider's type. An option it does not have is an error, never dropped; every issue is reported. */
const decodeOptions = <Options>(
  schema: Schema.Codec<Options, unknown>,
  request: LanguageModelReference | SpeechModelReference,
): Effect.Effect<Options, ModelRequestInvalid> =>
  Effect.suspend(() => {
    const decoded = Schema.decodeUnknownExit(schema)(request.options ?? {}, {
      onExcessProperty: 'error',
      errors: 'all',
    });
    return decoded._tag === 'Success'
      ? Effect.succeed(decoded.value)
      : invalidRequest(
          request.provider,
          'options_invalid',
          schemaIssuePaths(decoded.cause, ['options']),
        );
  });

const invalidRequest = (
  provider: string,
  reason: ModelRequestInvalid['reason'],
  issuePaths: ReadonlyArray<string>,
) => Effect.fail(new ModelRequestInvalid({ provider, reason, issuePaths }));

/**
 * Working clients for the models the user configured under `modelProviders`. A caller names a
 * provider by ID with a model and its options; keys never leave this service except inside a client.
 * Nothing here makes a request: a client does when it is used. Knows no feature that calls it.
 */
export class ModelProviders extends Context.Service<
  ModelProviders,
  {
    readonly languageModel: (
      request: LanguageModelReference,
    ) => Effect.Effect<LanguageModel.LanguageModel, ModelUnavailable, Scope.Scope>;
    /** Fails with `structured_output_unsupported` on a provider of type `openai`. */
    readonly structuredLanguageModel: (
      request: LanguageModelReference,
    ) => Effect.Effect<StructuredLanguageModel, ModelUnavailable, Scope.Scope>;
    /** Fails with `speech_unsupported` on a provider of type `anthropic`. */
    readonly speech: (
      request: SpeechModelReference,
    ) => Effect.Effect<SpeechConnection, ModelUnavailable, Scope.Scope>;
  }
>()('isagi/runtime/model-providers/ModelProviders') {
  static readonly layerNoDeps = Layer.effect(ModelProviders, make);
  static readonly layer = ModelProviders.layerNoDeps.pipe(
    Layer.provide([LaunchEnvironment.layer, FetchHttpClient.layer]),
  );
}
