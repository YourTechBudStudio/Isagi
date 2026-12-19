/**
 * Private per-pane `opencode serve --stdio` subprocess handle (program design §3.3, D-1).
 *
 * Spawns `opencode serve --stdio --hostname 127.0.0.1 --port 0` via `openDetachedProcess` with an
 * ephemeral `OPENCODE_SERVER_PASSWORD` Basic Auth header (never logged), receives canonical `cwd`
 * from `sdk.ts`, strips `OPENCODE_CONFIG_CONTENT`, `OPENCODE_CLI_CONFIG_CONTENT`, and
 * `ISAGI_HOOK_*`, waits up to 15 s for the JSON `{ url }` startup banner on stdout, and validates
 * loopback `127.0.0.1`.
 */
import { randomBytes } from 'node:crypto';
import type { Readable } from 'node:stream';

import { Deferred, Effect, Option, type Scope } from 'effect';

import { openDetachedProcess, type DetachedProcessExit } from '../../drivers/sdk/process.js';
import { HarnessAdapterError } from '../../types.js';
import { sanitizeOpenCodeChildEnv } from '../standalone-api.js';

const STARTUP_BANNER_TIMEOUT_MS = 15_000;
const SERVER_EXIT_WAIT_MS = 3_000;
const MAX_BANNER_BYTES = 64 * 1024;

export interface OpenCodeServerHandle {
  readonly baseUrl: string;
  readonly authHeader: string;
  readonly directory: string;
  readonly exit: Deferred.Deferred<DetachedProcessExit>;
  readonly isExited: () => boolean;
  readonly stderrTail: () => string;
}

export interface OpenOpenCodeServerOptions {
  readonly executable: string;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly startupTimeoutMs?: number | undefined;
  readonly exitWaitMs?: number | undefined;
}

/** Validates that the server banner URL points exclusively to loopback `127.0.0.1`. */
export function parseLoopbackServerBannerUrl(line: string): string | null {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const urlValue = (parsed as Record<string, unknown>)['url'];
  if (typeof urlValue !== 'string' || urlValue.length === 0) return null;
  try {
    const url = new URL(urlValue);
    if (url.protocol !== 'http:') return null;
    if (url.hostname !== '127.0.0.1') return null;
    return url.origin;
  } catch {
    return null;
  }
}

function readStartupBanner(
  stdout: Readable,
  stderrTail: () => string,
): Effect.Effect<string, HarnessAdapterError> {
  return Effect.callback<string, HarnessAdapterError>((resume) => {
    let buffer = '';
    let settled = false;

    const finish = (effect: Effect.Effect<string, HarnessAdapterError>) => {
      if (settled) return;
      settled = true;
      stdout.off('data', onData);
      stdout.off('end', onEnd);
      stdout.off('error', onError);
      resume(effect);
    };

    const onData = (chunk: Buffer | string) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (Buffer.byteLength(buffer, 'utf8') > MAX_BANNER_BYTES) {
        finish(
          Effect.fail(
            new HarnessAdapterError(
              'unsupported_harness',
              'OpenCode server stdout exceeded startup banner limit before printing server URL.',
            ),
          ),
        );
        return;
      }
      let nl = buffer.indexOf('\n');
      while (nl >= 0) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        const url = parseLoopbackServerBannerUrl(line);
        if (url !== null) {
          finish(Effect.succeed(url));
          return;
        }
        nl = buffer.indexOf('\n');
      }
    };

    const onEnd = () => {
      const url = parseLoopbackServerBannerUrl(buffer);
      if (url !== null) {
        finish(Effect.succeed(url));
        return;
      }
      const stderr = stderrTail().trim();
      finish(
        Effect.fail(
          new HarnessAdapterError(
            'unsupported_harness',
            stderr.length > 0
              ? `OpenCode server exited before printing startup URL: ${stderr}`
              : 'OpenCode server exited before printing startup URL.',
          ),
        ),
      );
    };

    const onError = (error: Error) => {
      finish(
        Effect.fail(
          new HarnessAdapterError(
            'unsupported_harness',
            `OpenCode server stdout error during startup: ${error.message}`,
            error,
          ),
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

/** Spawns a private `opencode serve --stdio` server bound to the current Effect `Scope`. */
export function openOpenCodeServer(
  options: OpenOpenCodeServerOptions,
): Effect.Effect<OpenCodeServerHandle, HarnessAdapterError, Scope.Scope> {
  const startupTimeoutMs = options.startupTimeoutMs ?? STARTUP_BANNER_TIMEOUT_MS;
  const exitWaitMs = options.exitWaitMs ?? SERVER_EXIT_WAIT_MS;

  return Effect.gen(function* () {
    const password = randomBytes(24).toString('base64url');
    const authHeader = `Basic ${Buffer.from(`opencode:${password}`, 'utf8').toString('base64')}`;
    const childEnv: NodeJS.ProcessEnv = {
      ...sanitizeOpenCodeChildEnv(options.environment),
      OPENCODE_SERVER_PASSWORD: password,
    };

    const proc = yield* openDetachedProcess({
      command: options.executable,
      args: ['serve', '--stdio', '--hostname', '127.0.0.1', '--port', '0'],
      cwd: options.cwd,
      environment: childEnv,
      exitWaitMs,
      spawnErrorFaultReason: 'OpenCodeStartup',
    });

    const bannerResult = yield* readStartupBanner(proc.stdout, proc.stderrTail).pipe(
      Effect.timeoutOption(`${startupTimeoutMs} millis`),
    );

    if (Option.isNone(bannerResult)) {
      const stderr = proc.stderrTail().trim();
      return yield* new HarnessAdapterError(
        'sdk_start_timeout',
        stderr.length > 0
          ? `OpenCode server did not report a startup URL within ${startupTimeoutMs}ms: ${stderr}`
          : `OpenCode server did not report a startup URL within ${startupTimeoutMs}ms.`,
      );
    }

    // Drain any subsequent stdout so the child never blocks on a full pipe buffer.
    proc.stdout.resume();

    return {
      baseUrl: bannerResult.value,
      authHeader,
      directory: options.cwd,
      exit: proc.exit,
      isExited: proc.isExited,
      stderrTail: proc.stderrTail,
    };
  });
}
