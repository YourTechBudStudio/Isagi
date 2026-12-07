import { realpath } from 'node:fs/promises';

import { Effect } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';

/**
 * The worktree path as the filesystem spells it (symlinks resolved, on-disk case), so `cwd`, `PWD` and the trusted
 * workspace entry are one string and agy shows no trust prompt. `fs.promises.realpath` is the native call; the JS
 * `realpathSync` keeps a non-canonical case on macOS. A path that cannot be resolved is used as given, and the PTY
 * layer reports the spawn failure as it does for every harness.
 */
export const canonicalWorkingDirectory = Effect.fn('harnesses.antigravityWorkingDirectory')(
  function* (cwd: string) {
    return yield* Effect.tryPromise({ try: () => realpath(cwd), catch: (cause) => cause }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning('Antigravity working directory could not be canonicalized').pipe(
          Effect.annotateLogs({ cwd, cause: describeOperationalCause(cause) }),
          Effect.as(cwd),
        ),
      ),
    );
  },
);
