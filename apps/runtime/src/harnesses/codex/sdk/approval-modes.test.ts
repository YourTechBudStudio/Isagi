import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildCodexApprovalModes,
  codexBuildModes,
  codexPresetForMode,
  matchCodexEffectiveMode,
} from './approval-modes.js';

describe('Codex approval-mode table', () => {
  it('defines 3 presets (Ask/readOnly, Auto/workspaceWrite, Full access/dangerFullAccess), all next-turn, no auto-edit', () => {
    const modes = buildCodexApprovalModes();
    assert.deepEqual(
      modes.map((m) => [m.id, m.label, m.tone, m.applies]),
      [
        ['ask', 'Ask', 'safe', 'next-turn'],
        ['auto', 'Auto', 'caution', 'next-turn'],
        ['bypass', 'Full access', 'danger', 'next-turn'],
      ],
    );
    assert.deepEqual(codexPresetForMode('ask', '/repo'), {
      approvalPolicy: 'on-request',
      sandboxMode: 'read-only',
      sandboxPolicy: { type: 'readOnly', networkAccess: false },
      approvalsReviewer: 'user',
    });
    assert.deepEqual(codexPresetForMode('bypass', '/repo'), {
      approvalPolicy: 'never',
      sandboxMode: 'danger-full-access',
      sandboxPolicy: { type: 'dangerFullAccess' },
      approvalsReviewer: 'user',
    });
    assert.equal(codexPresetForMode('auto-edit', '/repo'), null);
  });

  it('matches thread/start effective policy and respects configRequirements/read', () => {
    assert.equal(
      matchCodexEffectiveMode({
        approvalPolicy: 'on-request',
        sandboxPolicy: { type: 'readOnly', networkAccess: false },
      }),
      'ask',
    );
    assert.equal(
      matchCodexEffectiveMode({
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'dangerFullAccess' },
      }),
      'bypass',
    );
    assert.equal(
      matchCodexEffectiveMode({
        approvalPolicy: 'never',
        sandboxPolicy: { type: 'workspaceWrite' },
      }),
      null,
    );

    const restricted = buildCodexApprovalModes({
      defaultMode: 'ask',
      requirements: {
        allowedApprovalPolicies: ['on-request'],
        allowedSandboxModes: ['readOnly', 'workspaceWrite'],
        reason: 'Disabled by org policy',
      },
    });
    assert.equal(restricted.find((m) => m.id === 'ask')?.isHarnessDefault, true);
    assert.equal(restricted.find((m) => m.id === 'bypass')?.available, false);
    assert.equal(
      restricted.find((m) => m.id === 'bypass')?.disabledReason,
      'Disabled by org policy',
    );
    assert.deepEqual(codexBuildModes(null, restricted), ['ask']);
  });
});
