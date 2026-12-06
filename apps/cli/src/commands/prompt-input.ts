import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { Effect, Option } from 'effect';

import { CliContext } from '../context.js';
import { causeText, CliFailure } from '../errors.js';

/**
 * Resolves the optional `<prompt>` positional of `isagi agents send`:
 * - omitted (`None`) returns `undefined` without touching `io.stdin` (prevents hangs when agent
 *   tools attach an unclosed non-TTY Unix socket on fd 0),
 * - `'-'` reads UTF-8 text from `io.stdin` until `'end'`,
 * - `'@<path>'` reads UTF-8 text from a file resolved against `io.cwd`,
 * - any other string is returned verbatim.
 */
export const readPromptText = Effect.fn('cli.readPromptText')(function* (
  raw: Option.Option<string>,
): Effect.fn.Return<string | undefined, CliFailure, CliContext> {
  if (Option.isNone(raw)) return undefined;
  const value = raw.value;
  const io = yield* CliContext;

  if (value === '-') {
    return yield* readStreamUtf8(io.stdin);
  }

  if (value === '@') {
    return yield* CliFailure.of(
      'cli_usage_invalid',
      '<prompt> "@" is missing a file path after "@".',
      {
        context: { argument: '<prompt>' },
        recovery:
          'Pass @<path> to a readable UTF-8 file, inline prompt text, or `-` to read stdin.',
      },
    );
  }

  if (value.startsWith('@')) {
    const filePath = resolve(io.cwd, value.slice(1));
    return yield* Effect.tryPromise({
      try: () => readFile(filePath, 'utf8'),
      catch: (cause) =>
        CliFailure.of(
          'cli_usage_invalid',
          `<prompt> ${value}: the file cannot be read (${causeText(cause)}).`,
          {
            context: { argument: '<prompt>', path: filePath },
            recovery:
              'Point @<path> at a readable UTF-8 file, or pass inline prompt text or `-` for stdin.',
          },
        ),
    });
  }

  return value;
});

function readStreamUtf8(stream: NodeJS.ReadableStream): Effect.Effect<string, CliFailure> {
  return Effect.callback<string, CliFailure>((resume) => {
    const chunks: Buffer[] = [];
    const onData = (chunk: Buffer | string) => {
      chunks.push(typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk);
    };
    const onEnd = () => {
      cleanup();
      resume(Effect.succeed(Buffer.concat(chunks).toString('utf8')));
    };
    const onError = (cause: unknown) => {
      cleanup();
      resume(
        Effect.fail(
          CliFailure.of(
            'cli_usage_invalid',
            `<prompt> "-": could not read stdin (${causeText(cause)}).`,
            {
              context: { argument: '<prompt>', source: 'stdin' },
              recovery:
                'Pipe readable UTF-8 text into stdin, or pass inline prompt text or `@<path>`.',
            },
          ),
        ),
      );
    };
    const cleanup = () => {
      stream.off('data', onData);
      stream.off('end', onEnd);
      stream.off('error', onError);
    };
    stream.on('data', onData);
    stream.once('end', onEnd);
    stream.once('error', onError);
    return Effect.sync(cleanup);
  });
}
