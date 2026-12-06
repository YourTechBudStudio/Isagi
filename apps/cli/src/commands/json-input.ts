import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Effect } from 'effect';

import { CliContext } from '../context.js';
import { causeText, CliFailure } from '../errors.js';

/**
 * Reads a JSON object passed either inline or as `@<path>` (resolved against `io.cwd`).
 * Shared by `--inputs`, `--origin`, and `--answers`.
 */
export const readJsonObject = Effect.fn('cli.readJsonObject')(function* (
  flagName: string,
  raw: string,
): Effect.fn.Return<Record<string, unknown>, CliFailure, CliContext> {
  const io = yield* CliContext;
  const source = raw.startsWith('@')
    ? yield* Effect.tryPromise({
        try: () => readFile(resolve(io.cwd, raw.slice(1)), 'utf8'),
        catch: (cause) =>
          CliFailure.of(
            'cli_usage_invalid',
            `${flagName} ${raw}: the file cannot be read (${causeText(cause)}).`,
            {
              context: { flag: flagName, path: resolve(io.cwd, raw.slice(1)) },
              recovery: `Point ${flagName} @<path> at a readable JSON file, or pass the JSON inline.`,
            },
          ),
      })
    : raw;
  const value = yield* Effect.try({
    try: () => JSON.parse(source) as unknown,
    catch: (cause) =>
      CliFailure.of('cli_usage_invalid', `${flagName} is not valid JSON: ${causeText(cause)}`, {
        context: { flag: flagName },
        recovery: `Pass a JSON object for ${flagName}, or @<path> to a file holding one.`,
      }),
  });
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return yield* CliFailure.of('cli_usage_invalid', `${flagName} must be a JSON object.`, {
      context: { flag: flagName },
      recovery: `Pass a JSON object for ${flagName}, or @<path> to a file holding one.`,
    });
  }
  return value as Record<string, unknown>;
});
