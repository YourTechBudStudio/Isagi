import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  antigravityBuildModes,
  antigravityModeFromNative,
  buildAntigravityApprovalModes,
  parseAgyModelsTsv,
} from './approval-modes.js';

describe('Antigravity approval-mode table and agy models TSV parser', () => {
  it('defines 4 modes with auto-edit tone caution and bypass applies relaunch', () => {
    const modes = buildAntigravityApprovalModes();
    assert.deepEqual(
      modes.map((m) => [m.id, m.label, m.tone, m.applies, m.isHarnessDefault]),
      [
        ['ask', 'Ask', 'safe', 'now', true],
        ['auto-edit', 'Auto-edit', 'caution', 'now', false],
        ['auto', 'Auto', 'caution', 'now', false],
        ['bypass', 'Bypass', 'danger', 'relaunch', false],
      ],
    );
    assert.deepEqual(antigravityBuildModes('ask', modes), ['ask', 'auto-edit']);
  });

  it('tracks bypassLaunched flag even when agy acp reports default mode (Capture 3)', () => {
    assert.equal(antigravityModeFromNative('default', false), 'ask');
    assert.equal(antigravityModeFromNative('default', true), 'bypass');
    assert.equal(antigravityModeFromNative('plan', true), 'plan');
  });

  it('narrows modes from live configOptions while keeping descriptions and bypass', () => {
    const narrowed = buildAntigravityApprovalModes([
      { id: 'default', name: 'Ask', description: 'Prompt on edits' },
      { id: 'accept-edits', name: 'Auto-edit', description: 'Auto approve file edits' },
    ]);
    assert.equal(narrowed.find((m) => m.id === 'ask')?.description, 'Prompt on edits');
    assert.equal(narrowed.find((m) => m.id === 'auto-edit')?.available, true);
    assert.equal(narrowed.find((m) => m.id === 'auto')?.available, false);
    assert.equal(narrowed.find((m) => m.id === 'bypass')?.available, true);
  });

  it('parses zero-token agy models TSV grouping effort suffixes', () => {
    const tsv = [
      'id\tlabel',
      'gemini-3-pro-low\tGemini 3 Pro (Low)',
      'gemini-3-pro-medium\tGemini 3 Pro (Medium)',
      'gemini-3-pro-high\tGemini 3 Pro (High)',
      'claude-sonnet-4\tClaude Sonnet 4',
    ].join('\n');
    const models = parseAgyModelsTsv(tsv);
    assert.equal(models.length, 2);
    assert.equal(models[0]?.id, 'gemini-3-pro');
    assert.equal(models[0]?.displayName, 'Gemini 3 Pro');
    assert.deepEqual(models[0]?.supportedEfforts, ['low', 'medium', 'high']);
    assert.equal(models[0]?.defaultEffort, 'medium');
    assert.equal(models[1]?.id, 'claude-sonnet-4');
    assert.deepEqual(models[1]?.supportedEfforts, []);
  });
});
