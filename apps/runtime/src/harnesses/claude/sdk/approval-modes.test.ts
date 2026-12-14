import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildClaudeApprovalModes,
  claudeApprovalModeFromNative,
  claudeBuildModes,
  claudeNativePermissionMode,
  markClaudeModeUnavailable,
  nextSaferClaudeMode,
} from './approval-modes.js';

describe('Claude approval-mode table', () => {
  it('defines exactly 4 modes in safest-first order with auto-edit tone caution and omits dontAsk', () => {
    const modes = buildClaudeApprovalModes();
    assert.deepEqual(
      modes.map((m) => [m.id, m.label, m.tone, m.applies, m.isHarnessDefault]),
      [
        ['ask', 'Ask', 'safe', 'now', true],
        ['auto-edit', 'Auto-edit', 'caution', 'now', false],
        ['auto', 'Auto', 'caution', 'now', false],
        ['bypass', 'Bypass', 'danger', 'now', false],
      ],
    );
    assert.equal(claudeNativePermissionMode('ask'), 'default');
    assert.equal(claudeNativePermissionMode('auto-edit'), 'acceptEdits');
    assert.equal(claudeNativePermissionMode('auto'), 'auto');
    assert.equal(claudeNativePermissionMode('bypass'), 'bypassPermissions');
    assert.equal(claudeApprovalModeFromNative('dontAsk'), null);
    assert.equal(claudeApprovalModeFromNative('plan'), 'plan');
  });

  it('falls back to the next safer available mode on refusal', () => {
    let modes = buildClaudeApprovalModes();
    modes = markClaudeModeUnavailable(modes, 'bypass', 'disabled by settings');
    assert.equal(nextSaferClaudeMode(modes, 'bypass'), 'auto');
    modes = markClaudeModeUnavailable(modes, 'auto', 'auto mode unavailable for this model');
    assert.equal(nextSaferClaudeMode(modes, 'bypass'), 'auto-edit');
    assert.equal(nextSaferClaudeMode(modes, 'auto'), 'auto-edit');
  });

  it('offers held mode plus auto-edit on plan hand-off', () => {
    const modes = buildClaudeApprovalModes();
    assert.deepEqual(claudeBuildModes('ask', modes), ['ask', 'auto-edit']);
    assert.deepEqual(claudeBuildModes('auto-edit', modes), ['auto-edit']);
    assert.deepEqual(claudeBuildModes(null, modes), ['ask', 'auto-edit']);
  });
});
