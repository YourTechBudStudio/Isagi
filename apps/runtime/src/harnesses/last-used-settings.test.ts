import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Effect, Layer } from 'effect';

import { DataDirectory, RuntimeDatabase } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { pickNewestCandidate } from './drivers/sdk/index.js';
import { LastUsedHarnessSettings } from './last-used-settings.js';

test('pickNewestCandidate chooses highest valid timestamp and breaks ties deterministically', () => {
  const picked = pickNewestCandidate<string>(
    [
      { value: 'old', updatedAtMs: 100 },
      { value: 'invalid', updatedAtMs: 500 },
      { value: 'winner', updatedAtMs: 300 },
      { value: 'tie-loser', updatedAtMs: 300 },
    ],
    (v) => v !== 'invalid',
  );
  assert.deepEqual(picked, { value: 'winner', updatedAtMs: 300 });
});

test('LastUsedHarnessSettings persists per-field updates atomically in SQLite including bypass', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-last-used-db-'));
  try {
    const layer = LastUsedHarnessSettings.layer.pipe(
      Layer.provide(RuntimeDatabase.layer),
      Layer.provide(Layer.succeed(DataDirectory, makeTestDataDirectory(root))),
    );

    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const store = yield* LastUsedHarnessSettings;
          const empty = yield* store.read('claude');
          assert.deepEqual(empty, {});

          yield* store.record('claude', 'model', 'opus');
          yield* store.record('claude', 'effort', 'high');
          yield* store.recordOption('claude', 'approvalMode', 'bypass');
          yield* store.recordOption('claude', 'customGroup', 'alpha');
          yield* store.record('codex', 'model', 'gpt-5-codex');

          // Updating one field preserves the others (including per-key options).
          yield* store.record('claude', 'model', 'sonnet');
          yield* store.recordOption('claude', 'approvalMode', 'auto-edit');

          const claude = yield* store.read('claude');
          const codex = yield* store.read('codex');
          return { claude, codex };
        }).pipe(Effect.provide(layer)),
      ),
    );

    assert.equal(result.claude.model?.value, 'sonnet');
    assert.equal(result.claude.effort?.value, 'high');
    assert.equal(result.claude.options?.approvalMode?.value, 'auto-edit');
    assert.equal(result.claude.options?.customGroup?.value, 'alpha');
    assert.equal(typeof result.claude.model?.updatedAtMs, 'number');
    assert.equal(result.codex.model?.value, 'gpt-5-codex');
    assert.equal(result.codex.options, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
