import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { threadRequest } from './connect.js';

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
