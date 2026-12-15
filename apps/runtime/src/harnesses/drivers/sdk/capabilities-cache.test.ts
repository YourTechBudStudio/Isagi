import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect } from 'effect';

import { DataDirectory } from '../../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../../platform/persistence/testing.js';
import { HarnessCapabilitiesCache } from './capabilities-cache.js';
import type { DriverCapabilities } from './contract.js';

const sampleCaps: DriverCapabilities = {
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
  updatedAt: '2026-12-13T00:00:00.000Z',
};

test('HarnessCapabilitiesCache persists driver capabilities atomically and keeps skills in-memory per (harness, cwd)', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-caps-cache-'));
  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* HarnessCapabilitiesCache;
        assert.equal(yield* cache.get('antigravity'), null);
        yield* cache.set(sampleCaps);
        assert.deepEqual(yield* cache.get('antigravity'), sampleCaps);

        // Workspace skills are scoped by (harness, cwd) in memory only
        assert.equal(yield* cache.getSkills('antigravity', '/work/a'), null);
        yield* cache.setSkills('antigravity', '/work/a', [
          { name: 'show-me', description: 'Explain visually' },
        ]);
        assert.deepEqual(yield* cache.getSkills('antigravity', '/work/a'), [
          { name: 'show-me', description: 'Explain visually' },
        ]);
        assert.equal(yield* cache.getSkills('antigravity', '/work/b'), null);
      }).pipe(
        Effect.provide(HarnessCapabilitiesCache.layer),
        Effect.provideService(DataDirectory, { paths: makeTestDataDirectory(root).paths }),
      ),
    );

    const raw = JSON.parse(readFileSync(join(root, 'harness-capabilities.json'), 'utf8'));
    assert.equal(raw.schemaVersion, 2);
    assert.equal(raw.harnesses.antigravity.protocolLabel, 'Antigravity ACP');
    assert.equal('skills' in raw.harnesses.antigravity, false);

    // Fresh service instance hydrates driver capabilities from disk, not workspace skills
    await Effect.runPromise(
      Effect.gen(function* () {
        const cache = yield* HarnessCapabilitiesCache;
        assert.deepEqual(yield* cache.get('antigravity'), sampleCaps);
        assert.equal(yield* cache.getSkills('antigravity', '/work/a'), null);
      }).pipe(
        Effect.provide(HarnessCapabilitiesCache.layer),
        Effect.provideService(DataDirectory, { paths: makeTestDataDirectory(root).paths }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
