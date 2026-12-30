import assert from 'node:assert/strict';
import { readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Effect, Layer } from 'effect';

import { DataDirectory } from '../../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../../platform/persistence/testing.js';
import { EditorSharedState } from '../editor-state.js';

/**
 * The settings Isagi seeds into a Code Server user-data directory the first
 * time it prepares one. Everything here is about the *seed once* contract: a
 * default the user immediately owns, not a policy Isagi re-imposes.
 */
function prepare(dataRoot: string) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const state = yield* EditorSharedState;
        yield* state.prepare;
        return state.paths;
      }).pipe(
        Effect.provide(
          EditorSharedState.layer.pipe(
            Layer.provide(Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot))),
          ),
        ),
      ),
    ),
  );
}

async function withDataRoot<A>(body: (dataRoot: string) => Promise<A>): Promise<A> {
  const root = path.join(tmpdir(), `isagi-editor-defaults-${Math.random().toString(16).slice(2)}`);
  try {
    return await body(root);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
}

function userSettingsPath(shared: { readonly userDataPath: string }) {
  return path.join(shared.userDataPath, 'User', 'settings.json');
}

test('first setup seeds the editor with AI features disabled', async () => {
  await withDataRoot(async (dataRoot) => {
    const shared = await prepare(dataRoot);
    const settings = JSON.parse(await readFile(userSettingsPath(shared), 'utf8')) as Record<
      string,
      unknown
    >;

    assert.deepEqual(settings, { 'chat.disableAIFeatures': true });
  });
});

/**
 * The half that matters. `prepare` runs on every resolution — installed *and*
 * reused — so a write without `wx` would silently revert a user's own setting
 * on the next launch, and take the rest of their settings file with it.
 */
test('a settings file the user has since edited is never rewritten', async () => {
  await withDataRoot(async (dataRoot) => {
    const shared = await prepare(dataRoot);
    const owned = `${JSON.stringify(
      { 'chat.disableAIFeatures': false, 'workbench.colorTheme': 'Tomorrow Night Blue' },
      null,
      2,
    )}\n`;
    await writeFile(userSettingsPath(shared), owned, 'utf8');

    await prepare(dataRoot);

    assert.equal(await readFile(userSettingsPath(shared), 'utf8'), owned);
  });
});

test('the seeded file is the user profile settings VS Code actually reads', async () => {
  await withDataRoot(async (dataRoot) => {
    const shared = await prepare(dataRoot);
    assert.equal(
      userSettingsPath(shared),
      path.join(dataRoot, 'editors', 'code-server', 'user-data', 'User', 'settings.json'),
    );
  });
});
