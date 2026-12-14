import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { DataDirectory } from '../../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../../platform/persistence/testing.js';
import { HarnessCapabilitiesCache } from './capabilities-cache.js';
import type { HarnessCapabilities } from './contract.js';

const sampleCaps: HarnessCapabilities = {
  harness: 'antigravity',
  protocolLabel: 'Antigravity ACP',
  models: [
    {
      id: 'gemini-4-neon',
      displayName: 'Gemini 4 Neon',
      supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsImages: true,
    },
  ],
  approvalModes: [
    {
      id: 'ask',
      label: 'Ask',
      description: 'Ask before edits and commands',
      tone: 'safe',
      applies: 'now',
      isHarnessDefault: true,
      available: true,
      disabledReason: null,
    },
  ],
  plan: { supported: true, applies: 'now' },
  supportsSteer: true,
  supportsInterrupt: true,
  supportsImages: true,
  skills: [{ name: 'show-me', description: 'Explain visually' }],
  updatedAt: '2026-12-13T00:00:00.000Z',
};

test('HarnessCapabilitiesCache persists atomically to harness-capabilities.json and reloads cleanly', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-caps-cache-'));
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* HarnessCapabilitiesCache;
        assert.equal(yield* cache.get('antigravity'), null);
        yield* cache.set(sampleCaps);
        assert.deepEqual(yield* cache.get('antigravity'), sampleCaps);
      }).pipe(
        Effect.provide(HarnessCapabilitiesCache.layer),
        Effect.provideService(DataDirectory, { paths: makeTestDataDirectory(root).paths }),
      ),
    );

    const raw = JSON.parse(readFileSync(join(root, 'harness-capabilities.json'), 'utf8'));
    assert.equal(raw.schemaVersion, 1);
    assert.equal(raw.harnesses.antigravity.protocolLabel, 'Antigravity ACP');

    // Fresh service instance hydrates from disk
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* HarnessCapabilitiesCache;
        assert.deepEqual(yield* cache.get('antigravity'), sampleCaps);
      }).pipe(
        Effect.provide(HarnessCapabilitiesCache.layer),
        Effect.provideService(DataDirectory, { paths: makeTestDataDirectory(root).paths }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
