import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, type Scope, Stream } from 'effect';
import type { LanguageModel } from 'effect/ai';

import type { LanguageModelReference } from '@isagi/shared/global-config';

import { ModelProviders, type ModelUnavailable } from '../index.js';
import { recordingModelHttp, testModelProvidersLayer } from '../testing.js';

const modelProviders = {
  openai: { type: 'openai', apiKey: 'env.OPENAI_KEY', baseUrl: 'http://127.0.0.1:9/v1' },
  local: { type: 'openai-compatible', baseUrl: 'http://127.0.0.1:9/v1' },
  claude: { type: 'anthropic', apiKey: 'sk-ant-test', baseUrl: 'http://127.0.0.1:9' },
  broken: { type: 'anthropic', baseUrl: 'http://127.0.0.1:9' },
  'unset-key': { type: 'openai', apiKey: 'env.MISSING_KEY' },
};
const sentinel = 'sk-isagi-SENTINEL-providers-91c2';
const schema = { type: 'object', properties: { say: { type: 'string' } } } as const;

type Providers = ModelProviders['Service'];

function withProviders<A, E>(
  use: (providers: Providers) => Effect.Effect<A, E, Scope.Scope>,
  http = recordingModelHttp(),
) {
  return Effect.runPromise(
    Effect.scoped(Effect.flatMap(ModelProviders, use)).pipe(
      Effect.provide(
        testModelProvidersLayer({
          modelProviders,
          environment: { OPENAI_KEY: sentinel },
          http: http.layer,
        }),
      ),
    ),
  );
}

/** Streams one generation from the model `get` returns, and reads the request it sent. */
async function requestOf(
  get: (
    providers: Providers,
  ) => Effect.Effect<LanguageModel.LanguageModel, ModelUnavailable, Scope.Scope>,
) {
  const http = recordingModelHttp();
  await withProviders(
    (providers) =>
      Effect.flatMap(get(providers), (model) =>
        model.streamText({ prompt: 'hello' }).pipe(Stream.runDrain, Effect.ignore),
      ),
    http,
  );
  assert.equal(http.requests.length, 1);
  return http.requests[0]!;
}

const plain = (request: LanguageModelReference) => (providers: Providers) =>
  providers.languageModel(request);
const constrained = (request: LanguageModelReference) => (providers: Providers) =>
  Effect.map(providers.structuredLanguageModel(request), (model) => model.constrainedTo(schema));

test('openai sends its resolved key and options to the Responses API', async () => {
  const request = await requestOf(
    plain({
      provider: 'openai',
      model: 'gpt-test',
      options: {
        reasoningEffort: 'low',
        verbosity: 'low',
        temperature: 0.5,
        maxOutputTokens: 900,
        serviceTier: 'priority',
      },
    }),
  );
  assert.equal(request.url, 'http://127.0.0.1:9/v1/responses');
  assert.equal(request.headers.authorization, `Bearer ${sentinel}`);
  assert.equal(request.body.model, 'gpt-test');
  assert.deepEqual(request.body.reasoning, { effort: 'low' });
  assert.equal((request.body.text as { verbosity: string }).verbosity, 'low');
  assert.equal(request.body.temperature, 0.5);
  assert.equal(request.body.max_output_tokens, 900);
  assert.equal(request.body.service_tier, 'priority');
});

test('openai-compatible uses Chat Completions, needs no key and sends extraBody under its own fields', async () => {
  const request = await requestOf(
    plain({
      provider: 'local',
      model: 'qwen',
      options: {
        reasoningEffort: 'low',
        maxOutputTokens: 900,
        serviceTier: 'flex',
        extraBody: {
          chat_template_kwargs: { enable_thinking: false },
          // A Responses-only name the adapter would drop.
          store: false,
          model: 'not-this-one',
        },
      },
    }),
  );
  assert.equal(request.url, 'http://127.0.0.1:9/v1/chat/completions');
  assert.equal(request.headers.authorization, undefined);
  assert.equal(request.body.model, 'qwen');
  assert.equal(request.body.reasoning_effort, 'low');
  assert.equal(request.body.max_tokens, 900);
  assert.equal(request.body.service_tier, 'flex');
  assert.deepEqual(request.body.chat_template_kwargs, { enable_thinking: false });
  assert.equal(request.body.store, false);
});

test('anthropic sends its key and options, with structured output and fast mode off by default', async () => {
  const request = await requestOf(
    plain({
      provider: 'claude',
      model: 'claude-test',
      options: {
        temperature: 0.5,
        maxOutputTokens: 900,
        reasoningEffort: 'xhigh',
        thinking: 'adaptive',
        serviceTier: 'standard_only',
      },
    }),
  );
  assert.ok(request.url.startsWith('http://127.0.0.1:9/v1/messages'));
  assert.equal(request.headers['x-api-key'], 'sk-ant-test');
  assert.equal(request.body.model, 'claude-test');
  assert.equal(request.body.temperature, 0.5);
  assert.equal(request.body.max_tokens, 900);
  assert.deepEqual(request.body.output_config, { effort: 'xhigh' });
  assert.deepEqual(request.body.thinking, { type: 'adaptive' });
  assert.equal(request.body.service_tier, 'standard_only');
  assert.equal(request.body.speed, undefined);
  assert.equal(request.body.output_format, undefined);
  assert.equal(request.body.structuredOutputs, undefined);
  assert.doesNotMatch(request.headers['anthropic-beta'] ?? '', /fast-mode|structured-outputs/);
});

test('anthropic fast mode sends the fast speed and its beta', async () => {
  const request = await requestOf(
    plain({ provider: 'claude', model: 'claude-test', options: { fast: true } }),
  );
  assert.equal(request.body.speed, 'fast');
  assert.match(request.headers['anthropic-beta'] ?? '', /(^|,)fast-mode-2026-02-01$/);
});

test('a structured model constrains only the replies asked to follow a schema', async () => {
  const claude = { provider: 'claude', model: 'claude-test', options: { fast: true } };
  const anthropic = await requestOf(constrained(claude));
  assert.deepEqual(anthropic.body.output_format, { type: 'json_schema', schema });
  assert.equal(
    anthropic.headers['anthropic-beta'],
    'structured-outputs-2025-11-13,fast-mode-2026-02-01',
  );
  const base = await requestOf((providers) =>
    Effect.map(providers.structuredLanguageModel(claude), (model) => model.base),
  );
  assert.equal(base.body.output_format, undefined);

  const compatible = await requestOf(constrained({ provider: 'local', model: 'qwen' }));
  assert.equal((compatible.body.response_format as { type: string }).type, 'json_schema');
});

test('speech sends the request to the provider, with or without a key', async () => {
  const http = recordingModelHttp();
  const [openai, local] = await withProviders(
    (providers) =>
      Effect.gen(function* () {
        const options = { voice: 'alloy', speed: 1.1 };
        const connections = [
          yield* providers.speech({ provider: 'openai', model: 'tts-test', options }),
          yield* providers.speech({ provider: 'local', model: 'voxtral', options }),
        ] as const;
        for (const { client } of connections) {
          yield* Effect.ignore(client.createEmbedding({ model: 'probe', input: 'probe' }));
        }
        return connections;
      }),
    http,
  );
  assert.equal(openai.model, 'tts-test');
  assert.deepEqual(local.options, { voice: 'alloy', speed: 1.1 });
  assert.deepEqual(
    http.requests.map((request) => request.headers.authorization),
    [`Bearer ${sentinel}`, undefined],
  );
  assert.ok(http.requests.every((request) => request.url.startsWith('http://127.0.0.1:9/v1/')));
});

test('a provider that cannot be used says why and where, and never affects another', async () => {
  const failure = (provider: string) =>
    withProviders((providers) =>
      Effect.flip(providers.languageModel({ provider, model: 'any-model' })),
    );

  const broken = await failure('broken');
  assert.ok(broken._tag === 'ModelProviderUnavailable');
  assert.equal(broken.reason, 'invalid');
  assert.deepEqual(broken.issuePaths, ['modelProviders.broken.apiKey']);

  const unset = await failure('unset-key');
  assert.ok(unset._tag === 'ModelProviderUnavailable');
  assert.equal(unset.reason, 'key_unset');
  assert.deepEqual(unset.issuePaths, ['modelProviders.unset-key.apiKey']);
  assert.equal(unset.variable, 'MISSING_KEY');

  // `constructor` is a well-formed ID that a plain object would answer for.
  for (const id of ['nowhere', 'constructor']) {
    const unknown = await failure(id);
    assert.ok(unknown._tag === 'ModelRequestInvalid');
    assert.equal(unknown.reason, 'provider_unknown');
    assert.deepEqual(unknown.issuePaths, ['provider']);
  }
});

test("options are checked against the provider's type", async () => {
  for (const [provider, options, issuePath] of [
    ['openai', { fast: true }, 'options.fast'],
    ['openai', { temperature: 3 }, 'options.temperature'],
    ['openai', { extraBody: {} }, 'options.extraBody'],
    ['local', { reasoningEffort: 'max' }, 'options.reasoningEffort'],
    ['claude', { reasoningEffort: 'minimal' }, 'options.reasoningEffort'],
    ['claude', { temperature: 1.5 }, 'options.temperature'],
    ['claude', { verbosity: 'low' }, 'options.verbosity'],
  ] as const) {
    const error = await withProviders((providers) =>
      Effect.flip(providers.languageModel({ provider, model: 'any-model', options })),
    );
    assert.equal(error.reason, 'options_invalid', issuePath);
    assert.deepEqual(error.issuePaths, [issuePath]);
  }
  const several = await withProviders((providers) =>
    Effect.flip(
      providers.languageModel({
        provider: 'claude',
        model: 'any-model',
        options: { temperature: 1.5, verbosity: 'low' },
      }),
    ),
  );
  assert.deepEqual([...several.issuePaths].sort(), ['options.temperature', 'options.verbosity']);
  for (const [options, issuePath] of [
    [undefined, 'options.voice'],
    [{ voice: '' }, 'options.voice'],
    [{ voice: 'alloy', speed: 0 }, 'options.speed'],
    [{ voice: 'alloy', speed: Number.POSITIVE_INFINITY }, 'options.speed'],
    [{ voice: 'alloy', format: 'flac' }, 'options.format'],
  ] as const) {
    const error = await withProviders((providers) =>
      Effect.flip(
        providers.speech({
          provider: 'openai',
          model: 'tts-test',
          ...(options === undefined ? {} : { options }),
        }),
      ),
    );
    assert.equal(error.reason, 'options_invalid', issuePath);
    assert.deepEqual(error.issuePaths, [issuePath]);
  }
});

test('asking a provider for what its API lacks is a named failure', async () => {
  const speech = await withProviders((providers) =>
    Effect.flip(
      providers.speech({ provider: 'claude', model: 'any-model', options: { voice: 'alloy' } }),
    ),
  );
  assert.equal(speech.reason, 'speech_unsupported');
  const structured = await withProviders((providers) =>
    Effect.flip(providers.structuredLanguageModel({ provider: 'openai', model: 'gpt-test' })),
  );
  assert.equal(structured.reason, 'structured_output_unsupported');
});
