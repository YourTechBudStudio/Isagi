import assert from 'node:assert/strict';
import test from 'node:test';

import { agentHarnesses } from '@isagi/shared/contracts';

import {
  harnessInput,
  hasSdkDriver,
  implementation,
  implementedHarnesses,
  isImplemented,
  parseHeadless,
} from './roster.js';

test('implementedHarnesses excludes OpenCode, in roster order', () => {
  assert.deepEqual(implementedHarnesses, ['pi', 'claude', 'codex']);
  assert.deepEqual(
    agentHarnesses.filter((harness) => harness !== 'opencode'),
    implementedHarnesses,
  );
});

test("implementation('opencode') is null and every narrow answer refuses it", () => {
  assert.equal(implementation('opencode'), null);
  assert.equal(isImplemented('opencode'), false);
  assert.equal(hasSdkDriver('opencode'), false);
  assert.equal(harnessInput('opencode'), null);
  assert.equal(parseHeadless('opencode', ''), null);
});

test('each implemented harness has its own id; only Claude and Codex have an SDK driver', () => {
  for (const harness of implementedHarnesses) assert.equal(implementation(harness)?.id, harness);
  assert.deepEqual(implementedHarnesses.filter(hasSdkDriver), ['claude', 'codex']);
  assert.equal(harnessInput('claude')?.newline, '\n');
});
