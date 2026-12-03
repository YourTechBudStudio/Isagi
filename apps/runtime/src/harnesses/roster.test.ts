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

test('implementedHarnesses excludes OpenCode and Antigravity, in roster order', () => {
  assert.deepEqual(implementedHarnesses, ['pi', 'claude', 'codex']);
  assert.deepEqual(
    agentHarnesses.filter((harness) => harness !== 'opencode' && harness !== 'antigravity'),
    implementedHarnesses,
  );
});

for (const unavailable of ['opencode', 'antigravity'] as const) {
  test(`implementation('${unavailable}') is null and every narrow answer refuses it`, () => {
    assert.equal(implementation(unavailable), null);
    assert.equal(isImplemented(unavailable), false);
    assert.equal(hasSdkDriver(unavailable), false);
    assert.equal(harnessInput(unavailable), null);
    assert.equal(parseHeadless(unavailable, ''), null);
  });
}

test('a harness ID the roster does not know reads as unavailable, including a prototype key', () => {
  for (const unknown of ['gemini', 'toString'] as unknown as readonly AgentHarness[]) {
    assert.equal(implementation(unknown), null, unknown);
    assert.equal(isImplemented(unknown), false, unknown);
    assert.equal(harnessPromptText(unknown, { invocations: [], text: 'x' }), 'x', unknown);
  }
});

test('each implemented harness has its own id; only Claude and Codex have an SDK driver', () => {
  for (const harness of implementedHarnesses) assert.equal(implementation(harness)?.id, harness);
  assert.deepEqual(implementedHarnesses.filter(hasSdkDriver), ['claude', 'codex']);
  assert.equal(harnessInput('claude')?.newline, '\n');
});
