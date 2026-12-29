import { Effect, Layer } from 'effect';
import { HttpClient, HttpClientResponse } from 'effect/http';

import { LaunchEnvironment } from '../pty-processes/index.js';
import { RuntimeConfig } from '../runtime-config/index.js';
import { defaultRuntimeConfig, parseModelProviders } from '../runtime-config/testing.js';
import { ModelProviders } from './service.js';

/** The real `ModelProviders` over a `modelProviders` section as written in config; no request leaves the test. */
export function testModelProvidersLayer(options: {
  readonly modelProviders: Readonly<Record<string, unknown>>;
  readonly environment?: NodeJS.ProcessEnv | undefined;
  /** Answers the clients' requests. Missing: a request is a defect. */
  readonly http?: Layer.Layer<HttpClient.HttpClient> | undefined;
}) {
  const { modelProviders } = options;
  return ModelProviders.layerNoDeps.pipe(
    Layer.provide([
      Layer.succeed(RuntimeConfig, {
        get: Effect.succeed({
          ...defaultRuntimeConfig,
          modelProviders: parseModelProviders({ modelProviders }),
        }),
        patchConfig: () => Effect.die('not used'),
        updateHarnessInterface: () => Effect.die('not used'),
        updateClientSettings: () => Effect.die('not used'),
      }),
      Layer.succeed(LaunchEnvironment, {
        userEnvironment: options.environment ?? {},
        forProcess: () => Effect.die('not used'),
      }),
      options.http ??
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(() => Effect.die('unexpected model request')),
        ),
    ]),
  );
}

export interface RecordedRequest {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Record<string, unknown>;
}

/** Records every request and answers each with an empty event stream. */
export function recordingModelHttp() {
  const requests: RecordedRequest[] = [];
  const client = HttpClient.make((request) => {
    if (request.body._tag === 'Uint8Array') {
      requests.push({
        url: request.url,
        headers: request.headers,
        body: JSON.parse(new TextDecoder().decode(request.body.body)) as Record<string, unknown>,
      });
    }
    return Effect.succeed(
      HttpClientResponse.fromWeb(
        request,
        new Response('', { headers: { 'content-type': 'text/event-stream' } }),
      ),
    );
  });
  return { requests, layer: Layer.succeed(HttpClient.HttpClient, client) };
}
