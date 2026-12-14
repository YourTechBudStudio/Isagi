import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { mapCodexApprovalRequest, threadRequest } from './connect.js';

describe('threadRequest', () => {
  it('starts a new thread with approvalsReviewer user and omits approvalPolicy/sandbox when default', () => {
    assert.deepEqual(threadRequest({ cwd: '/work', resume: undefined }), [
      'thread/start',
      { cwd: '/work', approvalsReviewer: 'user' },
    ]);
    assert.deepEqual(threadRequest({ cwd: '/recorded', resume: 'thread-old' }), [
      'thread/resume',
      {
        threadId: 'thread-old',
        cwd: '/recorded',
        approvalsReviewer: 'user',
      },
    ]);
  });

  it('sends sandbox (never sandboxPolicy) when an explicit approvalMode is requested', () => {
    const [, params] = threadRequest(
      { cwd: '/work', resume: undefined },
      { approvalMode: 'ask', model: 'gpt-6-codex' },
    );
    assert.equal(params['approvalPolicy'], 'on-request');
    assert.equal(params['sandbox'], 'read-only');
    assert.equal('sandboxPolicy' in params, false);
    assert.equal(params['model'], 'gpt-6-codex');
  });
});

describe('mapCodexApprovalRequest', () => {
  it('uses Shell and Edit tool names and unwraps the login-shell command wrapper', () => {
    const cmd = mapCodexApprovalRequest(
      'req-1',
      'item/commandExecution/requestApproval',
      { command: "/bin/zsh -lc 'ls -la'", cwd: '/work' },
      1_000,
    );
    assert.equal(cmd.toolName, 'Shell');
    assert.equal(cmd.command, 'ls -la');
    assert.equal(cmd.title, 'Codex wants to run a command');

    const edit = mapCodexApprovalRequest('req-2', 'item/fileChange/requestApproval', {}, 1_000);
    assert.equal(edit.toolName, 'Edit');
    assert.equal(edit.title, 'Codex wants to edit files');
  });
});
