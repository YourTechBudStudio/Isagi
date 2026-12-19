import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import Database from 'better-sqlite3';

import { buildCodexApprovalModes } from './approval-modes.js';
import {
  decodeCodexSqliteSandboxMode,
  parseCodexConfigRead,
  readCodexNativeLastUsed,
  resolveCodexStartupSettings,
} from './last-used.js';

test('decodeCodexSqliteSandboxMode handles managed, disabled, and legacy shapes', () => {
  assert.equal(decodeCodexSqliteSandboxMode('{"type":"disabled"}'), 'danger-full-access');
  assert.equal(
    decodeCodexSqliteSandboxMode(
      JSON.stringify({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [
            { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
            { path: { type: 'literal', value: '/repo' }, access: 'write' },
          ],
        },
      }),
    ),
    'workspace-write',
  );
  assert.equal(
    decodeCodexSqliteSandboxMode(
      JSON.stringify({
        type: 'managed',
        file_system: {
          type: 'restricted',
          entries: [{ path: { type: 'special', value: { kind: 'root' } }, access: 'read' }],
        },
      }),
    ),
    'read-only',
  );
  assert.equal(decodeCodexSqliteSandboxMode('{"type":"read-only"}'), 'read-only');
});

test('readCodexNativeLastUsed reads latest user thread and excludes exec, probe, capture, fluidcast, and subagent rows', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-codex-last-used-'));
  try {
    const db = new Database(join(dir, 'state_5.sqlite'));
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        archived INTEGER,
        preview TEXT,
        attached_thread_parent_id TEXT,
        source TEXT,
        originator TEXT,
        model TEXT,
        reasoning_effort TEXT,
        approval_mode TEXT,
        sandbox_policy TEXT,
        recency_at_ms INTEGER,
        updated_at_ms INTEGER,
        created_at_ms INTEGER
      );
    `);
    const insert = db.prepare(`INSERT INTO threads VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    insert.run(
      't-cli',
      0,
      'Fix bug',
      null,
      'cli',
      'codex-tui',
      'gpt-6-luna',
      'high',
      'never',
      '{"type":"disabled"}',
      1_700_000_020_000,
      1_700_000_020_000,
      1_700_000_020_000,
    );
    // Newer Isagi-driven, probe, fluidcast, and exec rows must all be excluded.
    insert.run(
      't-isagi',
      0,
      'Workflow reviewer',
      null,
      'vscode',
      'isagi',
      'gpt-5-codex',
      'low',
      'never',
      '{"type":"disabled"}',
      1_700_000_085_000,
      1_700_000_085_000,
      1_700_000_085_000,
    );
    insert.run(
      't-probe',
      0,
      'probe',
      null,
      'vscode',
      'isagi-probe',
      'gpt-5-codex',
      'low',
      'never',
      '{"type":"disabled"}',
      1_700_000_090_000,
      1_700_000_090_000,
      1_700_000_090_000,
    );
    insert.run(
      't-fluidcast',
      0,
      'voice',
      null,
      'vscode',
      'fluidcast',
      'gpt-5-codex',
      'low',
      'on-request',
      '{"type":"read-only"}',
      1_700_000_095_000,
      1_700_000_095_000,
      1_700_000_095_000,
    );
    insert.run(
      't-exec',
      0,
      'Auto review',
      null,
      'exec',
      'codex_exec',
      'codex-auto-review',
      'low',
      'on-request',
      '{"type":"read-only"}',
      1_700_000_099_000,
      1_700_000_099_000,
      1_700_000_099_000,
    );
    db.close();

    const native = readCodexNativeLastUsed({ codexHome: dir });
    assert.equal(native.threadModel?.value, 'gpt-6-luna');
    assert.equal(native.threadModel?.updatedAtMs, 1_700_000_020_000);
    assert.equal(native.threadEffort?.value, 'high');
    assert.equal(native.threadApprovalMode?.value, 'bypass');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parseCodexConfigRead ignores project-layer bypass escalation', () => {
  const projectEscalated = parseCodexConfigRead({
    config: {
      model: 'gpt-6-luna',
      approval_policy: 'never',
      sandbox_mode: 'danger-full-access',
    },
    origins: {
      approval_policy: { name: { type: 'project', dotCodexFolder: '/repo/.codex' } },
      sandbox_mode: { name: { type: 'project', dotCodexFolder: '/repo/.codex' } },
    },
  });
  assert.equal(projectEscalated.model, 'gpt-6-luna');
  assert.equal(projectEscalated.approvalMode, undefined);
});

test('resolveCodexStartupSettings treats config/read as fallback, couples effort to model, and honors config.yaml override', () => {
  const models = [
    {
      id: 'gpt-5-codex',
      displayName: 'GPT-5 Codex',
      supportedEfforts: ['low', 'medium', 'high'],
      defaultEffort: 'medium',
      supportsImages: true,
    },
    {
      id: 'gpt-6-luna',
      displayName: 'GPT-6 Luna',
      supportedEfforts: ['medium', 'high', 'xhigh'],
      defaultEffort: 'medium',
      supportsImages: true,
    },
  ];
  const approvalModes = buildCodexApprovalModes();
  const configRead = parseCodexConfigRead({
    config: {
      model: 'gpt-6-luna',
      model_reasoning_effort: 'xhigh',
      approval_policy: 'on-request',
    },
  });

  // Timestamped Isagi model (at 50_000) beats older sqlite thread (20_000) and config/read fallback;
  // stale effort from sqlite thread (20_000 < 50_000) is not carried over to the newer model.
  const resolved = resolveCodexStartupSettings({
    isagiLastUsed: {
      model: { value: 'gpt-5-codex', updatedAtMs: 50_000 },
      options: { approvalMode: { value: 'bypass', updatedAtMs: 40_000 } },
    },
    nativeLastUsed: {
      threadModel: { value: 'gpt-6-luna', updatedAtMs: 20_000 },
      threadEffort: { value: 'high', updatedAtMs: 20_000 },
      threadApprovalMode: { value: 'ask', updatedAtMs: 20_000 },
    },
    configRead,
    models,
    defaultModelId: 'gpt-5-codex',
    defaultEffortByModel: new Map([['gpt-5-codex', 'medium']]),
    approvalModes,
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: null,
  });
  assert.equal(resolved.model, 'gpt-5-codex');
  // xhigh is invalid for gpt-5-codex and threadEffort (20_000) is older than model (50_000) -> default medium.
  assert.equal(resolved.effort, 'medium');
  assert.equal(resolved.approvalMode, 'bypass');

  // Explicit config.yaml approvalMode wins over last-used.
  const forced = resolveCodexStartupSettings({
    isagiLastUsed: { options: { approvalMode: { value: 'bypass', updatedAtMs: 99_000 } } },
    nativeLastUsed: {},
    configRead: {},
    models,
    defaultModelId: 'gpt-5-codex',
    defaultEffortByModel: new Map([['gpt-5-codex', 'medium']]),
    approvalModes,
    fixedModel: null,
    fixedEffort: null,
    fixedApprovalMode: 'ask',
  });
  assert.equal(forced.approvalMode, 'ask');
  assert.equal(forced.effectiveApprovalMode, 'ask');
});
