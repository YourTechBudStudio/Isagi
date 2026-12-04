import assert from 'node:assert/strict';
import test from 'node:test';

import { agentHarnesses, type AgentHarness } from '@isagi/shared/contracts';

import {
  harnessInput,
  harnessPromptText,
  hasSdkDriver,
  implementation,
  implementedHarnesses,
  isImplemented,
  parseHeadless,
} from './roster.js';

test('implementedHarnesses excludes OpenCode, in roster order', () => {
  assert.deepEqual(implementedHarnesses, ['pi', 'claude', 'codex', 'antigravity']);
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

test('a harness ID the roster does not know reads as unavailable, including a prototype key', () => {
  for (const unknown of ['gemini', 'toString'] as unknown as readonly AgentHarness[]) {
    assert.equal(implementation(unknown), null, unknown);
    assert.equal(isImplemented(unknown), false, unknown);
    assert.equal(harnessPromptText(unknown, { invocations: [], text: 'x' }), 'x', unknown);
  }
});

test('each implemented harness has its own id; only Claude, Codex and Antigravity have an SDK driver', () => {
  for (const harness of implementedHarnesses) assert.equal(implementation(harness)?.id, harness);
  assert.deepEqual(implementedHarnesses.filter(hasSdkDriver), ['claude', 'codex', 'antigravity']);
  assert.equal(harnessInput('claude')?.newline, '\n');
});
