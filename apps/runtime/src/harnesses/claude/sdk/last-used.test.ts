import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type { ModelInfo } from '@anthropic-ai/claude-agent-sdk';

import { buildClaudeApprovalModes } from './approval-modes.js';
import { mapClaudeModels } from './connect.js';
import {
  matchClaudeModelId,
  readClaudeNativeLastUsed,
  resolveClaudeStartupSettings,
} from './last-used.js';

const CAPTURED_CLAUDE_TRANSCRIPT = fileURLToPath(
  new URL('../fixtures/s9_monitor_quiet.transcript.jsonl', import.meta.url),
);

const MODELS_RAW = [
  {
    value: 'default',
    resolvedModel: 'claude-opus-5-5',
    displayName: 'Default (recommended)',
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
  },
  {
    value: 'opus',
    resolvedModel: 'claude-opus-5-5',
    displayName: 'Opus',
    supportedEffortLevels: ['low', 'medium', 'high', 'max'],
  },
  {
    value: 'sonnet',
    resolvedModel: 'claude-sonnet-5',
    displayName: 'Sonnet',
    supportedEffortLevels: ['low', 'medium', 'high'],
  },
] as unknown as readonly ModelInfo[];

test('readClaudeNativeLastUsed filters escalating project/local settings and reads captured transcript + permission-mode', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-claude-last-used-'));
  try {
    const configDir = join(dir, 'claude-config');
    const cwd = join(dir, 'repo');
    mkdirSync(join(configDir, 'projects', 'repo-a'), { recursive: true });
    mkdirSync(join(cwd, '.claude'), { recursive: true });

    writeFileSync(
      join(configDir, 'settings.json'),
      JSON.stringify({
        model: 'opus[1m]',
        effortLevel: 'medium',
        modelSettings: {
          'claude-opus-5-5': { effortLevel: 'high' },
        },
        permissions: { defaultMode: 'auto' },
      }),
    );

    // Escalating modes in both project settings.json and settings.local.json must be ignored.
    writeFileSync(
      join(cwd, '.claude', 'settings.json'),
      JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
    );
    writeFileSync(
      join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({ permissions: { defaultMode: 'bypassPermissions' } }),
    );

    // Start from the real captured transcript fixture, then append a permission-mode (without timestamp,
    // matching real Claude CLI output) and an assistant entry + a sidechain entry that must be ignored.
    const capturedBase = readFileSync(CAPTURED_CLAUDE_TRANSCRIPT, 'utf8').trimEnd();
    const transcriptPath = join(configDir, 'projects', 'repo-a', 'session-1.jsonl');
    writeFileSync(
      transcriptPath,
      [
        capturedBase,
        JSON.stringify({
          type: 'permission-mode',
          permissionMode: 'bypassPermissions',
          sessionId: '44f383a6-1188-4f6f-a31c-0b369c2fb795',
        }),
        JSON.stringify({
          type: 'permission-mode',
          permissionMode: 'plan',
          sessionId: '44f383a6-1188-4f6f-a31c-0b369c2fb795',
        }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'cli',
          isSidechain: false,
          requestedModel: 'claude-opus-5-5',
          effort: 'max',
          timestamp: '2026-11-29T21:26:00.000Z',
        }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'cli',
          isSidechain: true,
          requestedModel: 'claude-sonnet-5',
          effort: 'low',
          timestamp: '2026-11-29T21:27:00.000Z',
        }),
      ].join('\n') + '\n',
    );
    utimesSync(
      transcriptPath,
      new Date('2026-11-29T21:27:00.000Z'),
      new Date('2026-11-29T21:27:00.000Z'),
    );

    // Newer SDK-driven transcript (e.g. Isagi workflow/unattended agent) must be skipped.
    const sdkTranscriptPath = join(configDir, 'projects', 'repo-a', 'session-sdk.jsonl');
    writeFileSync(
      sdkTranscriptPath,
      [
        capturedBase,
        JSON.stringify({
          type: 'permission-mode',
          permissionMode: 'default',
          sessionId: '44f383a6-1188-4f6f-a31c-0b369c2fb795',
        }),
        JSON.stringify({
          type: 'assistant',
          entrypoint: 'sdk-ts',
          isSidechain: false,
          requestedModel: 'claude-sonnet-5',
          effort: 'low',
          timestamp: '2026-11-29T22:00:00.000Z',
        }),
      ].join('\n') + '\n',
    );
    utimesSync(
      sdkTranscriptPath,
      new Date('2026-11-29T22:00:00.000Z'),
      new Date('2026-11-29T22:00:00.000Z'),
    );

    const native = readClaudeNativeLastUsed({ cwd, configDir });
    assert.equal(native.settingsModel, 'opus[1m]');
    assert.equal(native.settingsModelEfforts['claude-opus-5-5'], 'high');
    assert.equal(native.settingsApprovalMode, 'auto');
    // Sidechain entry ignored; main assistant entry wins.
    assert.equal(native.transcriptModel?.value, 'claude-opus-5-5');
    assert.equal(native.transcriptEffort?.value, 'max');
    // Plan mode ignored; permission-mode without timestamp inherits nearest preceding entry timestamp.
    assert.equal(native.transcriptApprovalMode?.value, 'bypass');
    assert.equal(typeof native.transcriptApprovalMode?.updatedAtMs, 'number');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('matchClaudeModelId strips context suffix and prefers named entry over default', () => {
  assert.equal(matchClaudeModelId('opus[1m]', MODELS_RAW), 'opus');
  assert.equal(matchClaudeModelId('claude-opus-5-5', MODELS_RAW), 'opus');
  assert.equal(matchClaudeModelId('claude-sonnet-5', MODELS_RAW), 'sonnet');
  assert.equal(matchClaudeModelId('unknown-model', MODELS_RAW), null);
});

test('resolveClaudeStartupSettings couples effort to model, validates capabilities, and honors config.yaml override', () => {
  const models = mapClaudeModels(MODELS_RAW);
  const approvalModes = buildClaudeApprovalModes({ bypass: 'Disabled by policy' });

  const resolved = resolveClaudeStartupSettings({
    isagiLastUsed: {
      model: { value: 'sonnet', updatedAtMs: 50_000 },
      // Older effort (10_000 < 50_000) must not override the newer sonnet selection.
      effort: { value: 'low', updatedAtMs: 10_000 },
      options: { approvalMode: { value: 'auto-edit', updatedAtMs: 40_000 } },
    },
    nativeLastUsed: {
      settingsModel: 'opus[1m]',
      settingsEffort: 'high',
      settingsModelEfforts: { 'claude-opus-5-5': 'high' },
      // Unavailable bypass mode must be rejected by capability validation.
      transcriptApprovalMode: { value: 'bypass', updatedAtMs: 60_000 },
    },
    modelsRaw: MODELS_RAW,
    models,
    approvalModes,
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: null,
  });

  assert.equal(resolved.model, 'sonnet');
  assert.equal(resolved.effort, 'high');
  assert.equal(resolved.approvalMode, 'auto-edit');

  // Explicit config.yaml approvalMode wins over last-used.
  const forced = resolveClaudeStartupSettings({
    isagiLastUsed: { options: { approvalMode: { value: 'auto', updatedAtMs: 99_000 } } },
    nativeLastUsed: { settingsModelEfforts: {} },
    modelsRaw: MODELS_RAW,
    models,
    approvalModes: buildClaudeApprovalModes(),
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: 'ask',
  });
  assert.equal(forced.approvalMode, 'ask');
  assert.equal(forced.model, 'default');
  assert.equal(forced.effort, 'medium');
});
