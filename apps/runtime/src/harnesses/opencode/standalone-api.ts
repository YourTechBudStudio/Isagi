/**
 * Short-lived `opencode api --standalone <METHOD> <path>` runner shared by OpenCode global quotas
 * (`opencode/quota.ts`) and `/resume` listing (`opencode/sdk/resumable-sessions.ts`).
 *
 * Uses `openDetachedProcess` (ADR 0011, ADR 0012), strips `OPENCODE_CONFIG_CONTENT` and
 * `ISAGI_HOOK_*`, never sets `OPENCODE_CLI_CONFIG_CONTENT`, never reads OpenCode credential stores,
 * and never calls vendor URLs directly.
 */
import { Data, Deferred, Effect, Option } from 'effect';

import { resolveExecutableOnPath } from '../../platform/process/index.js';
import { openDetachedProcess } from '../drivers/sdk/process.js';

const DEFAULT_TIMEOUT_MS = 12_000;
const DEFAULT_EXIT_WAIT_MS = 500;
const MAX_STDOUT_BYTES = 4 * 1024 * 1024;

export type OpenCodeStandaloneApiErrorReason =
  | 'executable_not_found'
  | 'probe_failed'
  | 'timed_out'
  | 'parse_failed';

export class OpenCodeStandaloneApiError extends Data.TaggedError('OpenCodeStandaloneApiError')<{
  readonly reason: OpenCodeStandaloneApiErrorReason;
  readonly diagnostic: string;
}> {}

export interface RunOpenCodeStandaloneApiOptions {
  readonly environment: NodeJS.ProcessEnv;
  readonly method?: 'GET' | 'POST' | 'DELETE' | undefined;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly exitWaitMs?: number | undefined;
  readonly resolveExecutable?: ((pathEnv?: string) => Effect.Effect<string, unknown>) | undefined;
}

/** Strips Isagi hook/config overrides so standalone CLI probes never mutate or skew OpenCode state. */
export function sanitizeOpenCodeChildEnv(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (value === undefined) continue;
    if (key === 'OPENCODE_CONFIG_CONTENT' || key === 'OPENCODE_CLI_CONFIG_CONTENT') continue;
    if (key.startsWith('ISAGI_HOOK_')) continue;
    result[key] = value;
  }
  return result;
}

function collectStdout(
  stdout: NodeJS.ReadableStream,
  maxBytes: number,
): Effect.Effect<string, OpenCodeStandaloneApiError> {
  return Effect.callback<string, OpenCodeStandaloneApiError>((resume) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (effect: Effect.Effect<string, OpenCodeStandaloneApiError>) => {
      if (settled) return;
      settled = true;
      stdout.off('data', onData);
      stdout.off('end', onEnd);
      stdout.off('error', onError);
      resume(effect);
    };

    const onData = (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        finish(
          Effect.fail(
            new OpenCodeStandaloneApiError({
              reason: 'probe_failed',
              diagnostic: `opencode api --standalone output exceeded ${maxBytes} bytes.`,
            }),
          ),
        );
        return;
      }
      chunks.push(buf);
    };

    const onEnd = () => {
      finish(Effect.succeed(Buffer.concat(chunks, totalBytes).toString('utf8')));
    };

    const onError = (error: Error) => {
      finish(
        Effect.fail(
          new OpenCodeStandaloneApiError({
            reason: 'probe_failed',
            diagnostic: `Failed reading opencode api --standalone stdout: ${error.message}`,
          }),
        ),
      );
    };

    stdout.on('data', onData);
    stdout.on('end', onEnd);
    stdout.on('error', onError);

    return Effect.sync(() => {
      stdout.off('data', onData);
      stdout.off('end', onEnd);
      stdout.off('error', onError);
    });
  });
}

/**
 * Runs `opencode api --standalone <METHOD> <path>` with a pre-resolved executable and returns the
 * raw stdout string. Exposed so `quota.ts` can delegate without a JSON parse/stringify round-trip.
 */
export function runOpenCodeStandaloneApiRawWithExecutable(options: {
  readonly executable: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly method?: 'GET' | 'POST' | 'DELETE' | undefined;
  readonly path: string;
  readonly cwd?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly exitWaitMs?: number | undefined;
}): Effect.Effect<string, OpenCodeStandaloneApiError> {
  const method = options.method ?? 'GET';
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const exitWaitMs = options.exitWaitMs ?? DEFAULT_EXIT_WAIT_MS;

  return Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* openDetachedProcess({
        command: options.executable,
        args: ['api', '--standalone', method, options.path],
        ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
        environment: sanitizeOpenCodeChildEnv(options.environment),
        exitWaitMs,
        spawnErrorFaultReason: 'OpenCodeStandaloneSpawnFailed',
      }).pipe(
        Effect.mapError(
          (error) =>
            new OpenCodeStandaloneApiError({
              reason: 'probe_failed',
              diagnostic: error.message,
            }),
        ),
      );

      yield* proc.endStdin;

      const runResult = yield* Effect.all(
        [collectStdout(proc.stdout, MAX_STDOUT_BYTES), Deferred.await(proc.exit)],
        { concurrency: 'unbounded' },
      ).pipe(Effect.timeoutOption(`${timeoutMs} millis`));

      if (Option.isNone(runResult)) {
        return yield* new OpenCodeStandaloneApiError({
          reason: 'timed_out',
          diagnostic: `opencode api --standalone ${method} ${options.path} timed out after ${timeoutMs}ms.`,
        });
      }

      const [stdout, exit] = runResult.value;
      if (exit.code !== 0) {
        const stderr = proc.stderrTail().trim();
        const detail =
          stderr.length > 0
            ? stderr
            : `exited with code ${exit.code ?? 'null'}${exit.signal ? ` (${exit.signal})` : ''}`;
        return yield* new OpenCodeStandaloneApiError({
          reason: 'probe_failed',
          diagnostic: `opencode api --standalone ${method} ${options.path} failed: ${detail}`,
        });
      }

      return stdout;
    }),
  );
}

/** Runs `opencode api --standalone <METHOD> <path>` and returns the raw stdout string. */
export function runOpenCodeStandaloneApiRaw(
  options: RunOpenCodeStandaloneApiOptions,
): Effect.Effect<string, OpenCodeStandaloneApiError> {
  const resolveExec =
    options.resolveExecutable ??
    ((pathEnv?: string) => resolveExecutableOnPath('opencode', pathEnv));

  return Effect.gen(function* () {
    const executable = yield* resolveExec(options.environment.PATH).pipe(
      Effect.mapError(
        () =>
          new OpenCodeStandaloneApiError({
            reason: 'executable_not_found',
            diagnostic: 'OpenCode CLI (opencode) executable not found on PATH.',
          }),
      ),
    );
    return yield* runOpenCodeStandaloneApiRawWithExecutable({
      executable,
      environment: options.environment,
      method: options.method,
      path: options.path,
      cwd: options.cwd,
      timeoutMs: options.timeoutMs,
      exitWaitMs: options.exitWaitMs,
    });
  });
}

/** Runs `opencode api --standalone <METHOD> <path>` and parses the JSON stdout payload. */
export function runOpenCodeStandaloneApi(
  options: RunOpenCodeStandaloneApiOptions,
): Effect.Effect<unknown, OpenCodeStandaloneApiError> {
  return Effect.gen(function* () {
    const raw = yield* runOpenCodeStandaloneApiRaw(options);
    return yield* Effect.try({
      try: () => JSON.parse(raw) as unknown,
      catch: (error) =>
        new OpenCodeStandaloneApiError({
          reason: 'parse_failed',
          diagnostic: error instanceof Error ? error.message : String(error),
        }),
    });
  });
}
