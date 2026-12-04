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

test('every harness is implemented, in roster order', () => {
  assert.deepEqual(implementedHarnesses, ['pi', 'opencode', 'claude', 'codex', 'antigravity']);
  assert.deepEqual(implementedHarnesses, agentHarnesses);
});

test('a harness ID the roster does not know reads as unavailable, including a prototype key', () => {
  for (const unknown of ['gemini', 'toString'] as unknown as readonly AgentHarness[]) {
    assert.equal(implementation(unknown), null, unknown);
    assert.equal(isImplemented(unknown), false, unknown);
    assert.equal(hasSdkDriver(unknown), false, unknown);
    assert.equal(harnessInput(unknown), null, unknown);
    assert.equal(parseHeadless(unknown, ''), null, unknown);
    assert.equal(harnessPromptText(unknown, { invocations: [], text: 'x' }), 'x', unknown);
  }
});

test('each implemented harness has its own id; only Claude, Codex and Antigravity have an SDK driver', () => {
  for (const harness of implementedHarnesses) assert.equal(implementation(harness)?.id, harness);
  assert.deepEqual(implementedHarnesses.filter(hasSdkDriver), ['claude', 'codex', 'antigravity']);
  assert.equal(harnessInput('claude')?.newline, '\n');
});
