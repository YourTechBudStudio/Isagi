import * as AnthropicClient from '@effect/ai-anthropic/AnthropicClient';
import * as AnthropicLanguageModel from '@effect/ai-anthropic/AnthropicLanguageModel';
import * as CompatClient from '@effect/ai-openai-compat/OpenAiClient';
import * as CompatLanguageModel from '@effect/ai-openai-compat/OpenAiLanguageModel';
import * as OpenAiClient from '@effect/ai-openai/OpenAiClient';
import * as OpenAiLanguageModel from '@effect/ai-openai/OpenAiLanguageModel';
import { Layer } from 'effect';
import { HttpClient, HttpClientRequest } from 'effect/http';

import type {
  languageModelOptionsSchemas,
  ModelProvider,
  ModelProviderType,
} from '@isagi/shared/global-config';

type OptionsOf<Type extends ModelProviderType> = (typeof languageModelOptionsSchemas)[Type]['Type'];
type ProviderOf<Type extends ModelProviderType> = Extract<ModelProvider, { readonly type: Type }>;

/** The client options every adapter shares. */
export const connectionOf = (provider: ModelProvider) => ({
  ...(provider.apiKey === undefined ? {} : { apiKey: provider.apiKey }),
  ...(provider.baseUrl === undefined ? {} : { apiUrl: provider.baseUrl }),
});

/** OpenAI's Responses API. */
export const openAiLanguageModel = (
  provider: ProviderOf<'openai'>,
  model: string,
  options: OptionsOf<'openai'>,
) =>
  OpenAiLanguageModel.layer({
    model,
    config: {
      ...sampling(options),
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoning: { effort: options.reasoningEffort } }),
      ...(options.verbosity === undefined ? {} : { text: { verbosity: options.verbosity } }),
    },
  }).pipe(Layer.provide(OpenAiClient.layer(connectionOf(provider))));

/** Chat Completions, on any server that offers it. */
export const compatibleLanguageModel = (
  provider: ProviderOf<'openai-compatible'>,
  model: string,
  options: OptionsOf<'openai-compatible'>,
) =>
  CompatLanguageModel.layer({
    model,
    config: {
      ...sampling(options),
      // Chat Completions' own field; the adapter passes unknown fields through to the request.
      ...(options.reasoningEffort === undefined
        ? {}
        : { reasoning_effort: options.reasoningEffort }),
    },
  }).pipe(
    Layer.provide(
      CompatClient.layer({
        ...connectionOf(provider),
        ...(options.extraBody === undefined
          ? {}
          : { transformClient: withExtraBody(options.extraBody) }),
      }),
    ),
  );

/** Anthropic's Messages API. `structuredOutput` turns on the beta an output schema needs. */
export const anthropicLanguageModel = (
  provider: ProviderOf<'anthropic'>,
  model: string,
  options: OptionsOf<'anthropic'>,
  { structuredOutput }: { readonly structuredOutput: boolean },
) => {
  const betas = [
    ...(structuredOutput ? [structuredOutputsBeta] : []),
    ...(options.fast === true ? [fastModeBeta] : []),
  ];
  return AnthropicLanguageModel.layer({
    model,
    config: {
      ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
      ...(options.maxOutputTokens === undefined ? {} : { max_tokens: options.maxOutputTokens }),
      ...(options.serviceTier === undefined ? {} : { service_tier: options.serviceTier }),
      ...(options.thinking === undefined ? {} : { thinking: { type: options.thinking } }),
      // The adapter's type predates xhigh and max; it sends the value through unchecked.
      ...(options.reasoningEffort === undefined
        ? {}
        : { output_config: { effort: options.reasoningEffort as 'low' | 'medium' | 'high' } }),
      ...(options.fast === true ? { speed: 'fast' as const } : {}),
      // Explicit: for a model ID it does not know, the adapter assumes structured outputs and turns
      // on strict tools and their beta. A constrained model asks for its schema per generation.
      structuredOutputs: structuredOutput,
    },
  }).pipe(
    Layer.provide(
      AnthropicClient.layer({
        ...connectionOf(provider),
        ...(betas.length === 0 ? {} : { transformClient: withBetas(betas) }),
      }),
    ),
  );
};

/** Both OpenAI adapters take the Responses names; the compat one sends `max_output_tokens` as `max_tokens`. */
const sampling = (options: OptionsOf<'openai'> | OptionsOf<'openai-compatible'>) => ({
  ...(options.temperature === undefined ? {} : { temperature: options.temperature }),
  ...(options.maxOutputTokens === undefined ? {} : { max_output_tokens: options.maxOutputTokens }),
  ...(options.serviceTier === undefined ? {} : { service_tier: options.serviceTier }),
});

/**
 * The legacy `output_format` field, which an output schema travels in, needs this beta. The adapter
 * sends it only for native tools.
 */
const structuredOutputsBeta = 'structured-outputs-2025-11-13';
/** Fast mode is a research preview behind this beta, which the adapter does not send itself. */
const fastModeBeta = 'fast-mode-2026-02-01';

/** Adds each of `betas` to every request's `anthropic-beta` header, after any the adapter set. */
const withBetas = (betas: ReadonlyArray<string>) =>
  HttpClient.mapRequest((request) => {
    const existing = (request.headers['anthropic-beta'] ?? '').split(',').filter((b) => b !== '');
    const merged = [...existing, ...betas.filter((beta) => !existing.includes(beta))];
    return HttpClientRequest.setHeader(request, 'anthropic-beta', merged.join(','));
  });

/**
 * Adds `extra` to every JSON request body, under the fields the adapter wrote. It edits the encoded
 * body because the adapter's own pass-through drops the Responses-only names it knows, such as `store`.
 */
const withExtraBody = (extra: Readonly<Record<string, unknown>>) =>
  HttpClient.mapRequest((request) => {
    if (request.body._tag !== 'Uint8Array') return request;
    const body = JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>;
    return HttpClientRequest.bodyJsonUnsafe(request, { ...extra, ...body });
  });
