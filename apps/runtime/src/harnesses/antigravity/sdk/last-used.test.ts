import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { buildAntigravityApprovalModes } from './approval-modes.js';
import {
  parseAntigravityEffortFromModel,
  readAntigravityNativeLastUsed,
  resolveAntigravityStartupSettings,
} from './last-used.js';

const MODELS = [
  {
    id: 'gemini-4-neon-high',
    displayName: 'Gemini 4 Neon (High)',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'high',
    supportsImages: true,
  },
  {
    id: 'gemini-4-neon-medium',
    displayName: 'Gemini 4 Neon (Medium)',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'medium',
    supportsImages: true,
  },
  {
    id: 'gemini-3.8-flash-low',
    displayName: 'Gemini 3.8 Flash (Low)',
    supportedEfforts: ['low', 'medium', 'high'],
    defaultEffort: 'low',
    supportsImages: true,
  },
];

test('parseAntigravityEffortFromModel extracts parenthesized and slug efforts', () => {
  assert.equal(parseAntigravityEffortFromModel('Gemini 4 Neon (Medium)'), 'medium');
  assert.equal(parseAntigravityEffortFromModel('gemini-3.8-flash-low'), 'low');
  assert.equal(parseAntigravityEffortFromModel('claude-opus'), null);
});

test('readAntigravityNativeLastUsed reads settings.json and tolerates malformed JSON without throwing', () => {
  const home = mkdtempSync(join(tmpdir(), 'isagi-agy-last-used-'));
  try {
    const cliDir = join(home, '.gemini', 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true });

    const settingsPath = join(cliDir, 'settings.json');
    writeFileSync(
      settingsPath,
      JSON.stringify({
        model: 'Gemini 4 Neon (Medium)',
        toolPermission: 'always-proceed',
      }),
    );

    const native = readAntigravityNativeLastUsed({ homeDir: home });
    assert.equal(native.settingsModel, 'Gemini 4 Neon (Medium)');
    assert.equal(native.settingsEffort, 'medium');
    assert.equal(native.settingsApprovalMode, 'bypass');

    // Malformed settings.json degrades cleanly without throwing or leaking contents.
    writeFileSync(settingsPath, '{ "secret": "do-not-echo" ');
    assert.deepEqual(readAntigravityNativeLastUsed({ homeDir: home }), {
      settingsModel: undefined,
      settingsEffort: undefined,
      settingsApprovalMode: undefined,
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('resolveAntigravityStartupSettings uses settings.json as fallback, maps labels to slugs, and honors config.yaml override', () => {
  const approvalModes = buildAntigravityApprovalModes([
    { id: 'default', name: 'Default' },
    { id: 'accept-edits', name: 'Accept Edits' },
    { id: 'auto', name: 'Auto' },
  ]);

  // No timestamped Isagi choice -> falls back to settings.json (label -> slug).
  const fromSettings = resolveAntigravityStartupSettings({
    isagiLastUsed: {},
    nativeLastUsed: {
      settingsModel: 'Gemini 4 Neon (Medium)',
      settingsEffort: 'medium',
      settingsApprovalMode: 'bypass',
    },
    models: MODELS,
    approvalModes,
    acpDefaultModel: 'gemini-4-neon-high',
    acpDefaultEffort: 'high',
    acpDefaultApprovalMode: 'ask',
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: null,
  });

  assert.equal(fromSettings.model, 'gemini-4-neon-medium');
  assert.equal(fromSettings.effort, 'medium');
  assert.equal(fromSettings.approvalMode, 'bypass');
  assert.equal(fromSettings.effectiveApprovalMode, 'bypass');

  // Explicit Isagi choice beats settings.json fallback (no mtime clobbering).
  const isagiWins = resolveAntigravityStartupSettings({
    isagiLastUsed: {
      model: { value: 'gemini-3.8-flash-low', updatedAtMs: 50_000 },
      options: { approvalMode: { value: 'auto', updatedAtMs: 50_000 } },
    },
    nativeLastUsed: {
      settingsModel: 'Gemini 4 Neon (Medium)',
      settingsApprovalMode: 'bypass',
    },
    models: MODELS,
    approvalModes,
    acpDefaultModel: 'gemini-4-neon-high',
    acpDefaultEffort: 'high',
    acpDefaultApprovalMode: 'ask',
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: null,
  });
  assert.equal(isagiWins.model, 'gemini-3.8-flash-low');
  assert.equal(isagiWins.effort, 'low');
  assert.equal(isagiWins.approvalMode, 'auto');

  // Explicit config.yaml approvalMode wins over last-used.
  const forced = resolveAntigravityStartupSettings({
    isagiLastUsed: { options: { approvalMode: { value: 'bypass', updatedAtMs: 99_000 } } },
    nativeLastUsed: {},
    models: MODELS,
    approvalModes,
    acpDefaultModel: 'gemini-4-neon-high',
    acpDefaultEffort: 'high',
    acpDefaultApprovalMode: 'ask',
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: 'ask',
  });
  assert.equal(forced.approvalMode, 'ask');
  assert.equal(forced.model, 'gemini-4-neon-high');
});
