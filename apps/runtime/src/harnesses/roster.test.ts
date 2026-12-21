import assert from 'node:assert/strict';
import test from 'node:test';

import { Result } from 'effect';

import { agentHarnesses, type AgentHarness } from '@isagi/shared/contracts';

import {
  harnessInput,
  harnessPromptText,
  hasQuotaReader,
  hasSdkDriver,
  implementation,
  implementedHarnesses,
  isImplemented,
  normalizePromptForHarness,
  parseHeadless,
} from './roster.js';

test('every harness is implemented, in roster order', () => {
  assert.deepEqual(implementedHarnesses, ['antigravity', 'claude', 'codex', 'opencode', 'pi']);
  assert.deepEqual(implementedHarnesses, agentHarnesses);
});

test('a harness ID the roster does not know reads as unavailable, including a prototype key', () => {
  for (const unknown of ['gemini', 'toString'] as unknown as readonly AgentHarness[]) {
    assert.equal(implementation(unknown), null, unknown);
    assert.equal(isImplemented(unknown), false, unknown);
    assert.equal(hasSdkDriver(unknown), false, unknown);
    assert.equal(harnessInput(unknown), null, unknown);
    assert.equal(parseHeadless(unknown, ''), null, unknown);
    assert.equal(harnessPromptText(unknown, { modifiers: [], text: 'x' }), 'x', unknown);
  }
});

test('each implemented harness has its own id; all five harnesses have an SDK driver and Pi omits global quotas', () => {
  for (const harness of implementedHarnesses) assert.equal(implementation(harness)?.id, harness);
  assert.deepEqual(implementedHarnesses.filter(hasSdkDriver), [
    'antigravity',
    'claude',
    'codex',
    'opencode',
    'pi',
  ]);
  assert.equal(hasQuotaReader('pi'), false);
  assert.deepEqual(implementedHarnesses.filter(hasQuotaReader), [
    'antigravity',
    'claude',
    'codex',
    'opencode',
  ]);
  assert.equal(harnessInput('claude')?.newline, '\n');
});

test('normalizePromptForHarness and per-harness interrupt sequences cover all five harnesses', () => {
  const ok = normalizePromptForHarness('claude', {
    modifiers: [{ kind: 'skill', name: 'review' }],
    prompt: 'check',
  });
  assert.ok(Result.isSuccess(ok));
  assert.deepEqual(ok.success, {
    modifiers: [{ kind: 'skill', name: 'review' }],
    text: 'check',
  });

  const unknown = 'gemini' as unknown as AgentHarness;
  const rejected = normalizePromptForHarness(unknown, {
    modifiers: [{ kind: 'skill', name: 'review' }],
  });
  assert.ok(Result.isFailure(rejected));
  assert.equal(rejected.failure.reason, 'invalid_modifier');

  for (const harness of ['claude', 'codex', 'pi', 'antigravity'] as const) {
    assert.deepEqual(harnessInput(harness)?.interrupt, [{ write: '\x1b' }], harness);
  }
  assert.deepEqual(harnessInput('opencode')?.interrupt, [
    { write: '\x1b' },
    { pauseMs: 200 },
    { write: '\x1b' },
  ]);
});
