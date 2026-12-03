/**
 * Antigravity headless runs (program design §3.7, §4.5): `agy --output-format json … -p <prompt>`, parsed from the
 * PTY log (stdout and stderr merged).
 */
import { Effect } from 'effect';

import type { WorkflowOperationUsage } from '@isagi/shared/contracts';

import { stripAnsi } from '../../platform/process/index.js';
import type { HeadlessLaunchContext, HeadlessParse } from '../contract.js';

/**
 * `-p` takes the next argument as its prompt, so it is last. No `--settings`, `PWD`, `AGY_CLI_OSC7501` or
 * `--log-file`: `-p` needs no workspace trust, reports no program status, and Isagi reads no identity from it.
 */
export const buildAntigravityHeadlessLaunch = Effect.fn('harnesses.buildAntigravityHeadlessLaunch')(
  function* (context: HeadlessLaunchContext) {
    yield* Effect.logInfo('Antigravity headless launch envelope prepared').pipe(
      Effect.annotateLogs({ cwd: context.cwd, model: context.model, effort: context.effort }),
    );
    return {
      command: 'agy',
      args: [
        '--output-format',
        'json',
        ...(context.model ? ['--model', context.model] : []),
        ...(context.effort ? ['--effort', context.effort] : []),
        '-p',
        context.prompt,
      ],
      cwd: context.cwd,
      launchMode: 'user_shell' as const,
    };
  },
);

type JsonObject = Record<string, unknown>;

const isObject = (value: unknown): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The JSON object on a line, read from its first `{`: agy's output starts with a DA2 query `ESC[>c` on the same line
 * as the result, and `stripAnsi` leaves the final `c` behind.
 */
function objectOnLine(line: string): JsonObject | null {
  const start = line.indexOf('{');
  if (start === -1) return null;
  try {
    const parsed: unknown = JSON.parse(line.slice(start).trim());
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const agyErrorLine = /^\s*AGY_ERROR:\s*(\{.*\})\s*$/;

const nonEmptyString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

const finiteOrNull = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

function usageOf(value: unknown): WorkflowOperationUsage | null {
  if (!isObject(value)) return null;
  const usage = {
    inputTokens: finiteOrNull(value.input_tokens),
    outputTokens: finiteOrNull(value.output_tokens),
    cacheReadInputTokens: finiteOrNull(value.cache_read_tokens),
    cacheCreationInputTokens: null,
    costUsd: null,
  };
  return Object.values(usage).every((field) => field === null) ? null : usage;
}

/** Tool names agy refused in a run that could not ask (`denied_actions`), or null when there were none. */
function deniedNames(value: unknown): string | null {
  if (!Array.isArray(value) || value.length === 0) return null;
  const names = value.flatMap((entry) => {
    if (!isObject(entry)) return [];
    const name = nonEmptyString(entry.display_name) ?? nonEmptyString(entry.action);
    return name === null ? [] : [name];
  });
  return names.length === 0 ? 'unknown' : names.join(', ');
}

export function parseAntigravityHeadless(raw: string): HeadlessParse {
  const clean = stripAnsi(raw);
  const lines = clean.split(/\r?\n/);
  let result: JsonObject | null = null;
  let agyError: string | null = null;
  for (const line of lines) {
    const errorMatch = agyErrorLine.exec(line);
    if (errorMatch?.[1] !== undefined) {
      try {
        const parsed: unknown = JSON.parse(errorMatch[1]);
        agyError = isObject(parsed) ? nonEmptyString(parsed.short_error) : null;
      } catch {
        agyError = null;
      }
      continue;
    }
    const object = objectOnLine(line);
    if (object !== null && typeof object.status === 'string') result = object;
  }

  const reply =
    result === null
      ? clean.trim()
      : typeof result.response === 'string'
        ? result.response.trim()
        : '';
  const denied = result === null ? null : deniedNames(result.denied_actions);
  const error =
    agyError !== null
      ? `agy_error: ${agyError}`
      : result?.status === 'ERROR'
        ? (() => {
            const message = nonEmptyString(result.error);
            return message === null ? 'agy_error' : `agy_error: ${message}`;
          })()
        : denied !== null && reply === ''
          ? `agy_tool_denied: ${denied}`
          : null;

  return {
    reply,
    sessionId: result === null ? null : nonEmptyString(result.conversation_id),
    usage: result === null ? null : usageOf(result.usage),
    error,
  };
}
