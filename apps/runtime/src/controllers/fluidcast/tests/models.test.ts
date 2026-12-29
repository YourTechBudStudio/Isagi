import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Stream } from 'effect';
import type { LanguageModel } from 'effect/ai';

import type { FluidcastConfig } from '../../../runtime-config/index.js';
import { buildFluidcastModels, type FluidcastModels } from '../models.js';
import { fluidcastConfig, recordingHttpClient, testProviders } from './support.js';

const schema = { type: 'object', properties: { say: { type: 'string' } } } as const;

/** Builds the models from `config`, then streams one generation from each role `pick` returns. */
async function generateEach(
  config: FluidcastConfig,
  pick: (models: FluidcastModels) => ReadonlyArray<LanguageModel.LanguageModel>,
) {
  const http = recordingHttpClient();
  const models = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const built = yield* buildFluidcastModels(config);
        for (const model of pick(built)) {
          yield* model.streamText({ prompt: 'hello' }).pipe(Stream.runDrain, Effect.ignore);
        }
        return built;
      }),
    ).pipe(Effect.provide(testProviders({ http: http.layer }))),
  );
  return { models, bodies: http.bodies };
}

test('without a summary model, the summary role is the unwrapped voice model', async () => {
  const { models, bodies } = await generateEach(
    fluidcastConfig({ structuredOutput: true }),
    (m) => [m.voice(schema), m.base, m.summary],
  );
  assert.equal(models.summary, models.base);
  assert.equal(bodies.length, 3);
  assert.equal((bodies[0]!.response_format as { type: string }).type, 'json_schema');
  assert.equal(bodies[1]!.response_format, undefined);
  assert.equal(bodies[2]!.response_format, undefined);
});

test('an unstructured voice is the base model itself', async () => {
  const { models } = await generateEach(fluidcastConfig(), () => []);
  assert.equal(models.voice(schema), models.base);
});

test('a summary model is its own plain model beside a structured voice', async () => {
  const config = fluidcastConfig({
    structuredOutput: true,
    summaryModel: { provider: 'local', model: 'summary-model', options: { temperature: 0.2 } },
  });
  const { models, bodies } = await generateEach(config, (m) => [m.voice(schema), m.summary]);
  assert.notEqual(models.summary, models.base);
  assert.equal(bodies[0]!.model, 'test-model');
  assert.equal((bodies[0]!.response_format as { type: string }).type, 'json_schema');
  assert.equal(bodies[1]!.model, 'summary-model');
  assert.equal(bodies[1]!.temperature, 0.2);
  assert.equal(bodies[1]!.response_format, undefined);
});

test('speech uses the configured voice, format and speed, and defaults to opus', async () => {
  const synthesize = async (options: Record<string, unknown>) => {
    const http = recordingHttpClient();
    const config = fluidcastConfig({
      speech: { provider: 'local', model: 'tts-test', options },
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const { speech } = yield* buildFluidcastModels(config);
          yield* speech.synthesizer
            .synthesize({ text: 'Hello.', voice: speech.voice, format: speech.format })
            .pipe(Stream.runDrain, Effect.ignore);
        }),
      ).pipe(Effect.provide(testProviders({ http: http.layer }))),
    );
    return http.bodies[0]!;
  };

  const plain = await synthesize({ voice: 'alloy' });
  assert.equal(plain.model, 'tts-test');
  assert.equal(plain.voice, 'alloy');
  assert.equal(plain.response_format, 'opus');
  assert.equal(plain.speed, undefined);
  assert.equal(plain.instructions, undefined);

  const tuned = await synthesize({
    voice: 'casual_female',
    instructions: 'Calm.',
    speed: 1.1,
    format: 'wav',
  });
  assert.equal(tuned.voice, 'casual_female');
  assert.equal(tuned.instructions, 'Calm.');
  assert.equal(tuned.speed, 1.1);
  assert.equal(tuned.response_format, 'wav');
});

test('every role without a usable model is reported at once', async () => {
  const failures = await Effect.runPromise(
    Effect.scoped(
      Effect.flip(
        buildFluidcastModels(
          fluidcastConfig({
            languageModel: { provider: 'nowhere', model: 'test-model' },
            speech: { provider: 'local', model: 'tts-test' },
          }),
        ),
      ),
    ).pipe(Effect.provide(testProviders())),
  );
  assert.deepEqual(
    failures.map(({ role, error }) => [role, error.reason]),
    [
      ['languageModel', 'provider_unknown'],
      ['speech', 'options_invalid'],
    ],
  );
});
