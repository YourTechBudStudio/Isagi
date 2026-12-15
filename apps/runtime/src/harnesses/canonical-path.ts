import { realpath } from 'node:fs/promises';

import { Effect } from 'effect';

/**
 * Resolves a filesystem path to its canonical spelling (symlinks resolved, on-disk case on macOS)
 * using native `fs.promises.realpath`. Unlike `antigravity/working-directory.ts`, this never logs
 * on failure because resume-candidate filtering routinely encounters deleted worktrees.
 */
export const canonicalizePathQuiet = (path: string): Effect.Effect<string> =>
  Effect.tryPromise({ try: () => realpath(path), catch: () => path }).pipe(
    Effect.catch(() => Effect.succeed(path)),
  );

/**
 * Returns a per-call memoized path canonicalizer so repeated workspace URIs / CWDs across
 * candidate rows are resolved at most once.
 */
export function makePathCanonicalizer(): (path: string) => Effect.Effect<string> {
  const cache = new Map<string, string>();
  return (path: string) => {
    const hit = cache.get(path);
    if (hit !== undefined) return Effect.succeed(hit);
    return canonicalizePathQuiet(path).pipe(
      Effect.tap((resolved) =>
        Effect.sync(() => {
          cache.set(path, resolved);
        }),
      ),
    );
  };
}
