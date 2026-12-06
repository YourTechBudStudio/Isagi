import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AgentSessionStatusReason,
  ApiError,
  TerminalSessionStatusReason,
} from '@isagi/shared/contracts';
import {
  sessionLaunchRejectionReasonSchema,
  workflowRejectionReasonSchema,
} from '@isagi/shared/contracts';

import { ptyCopy, ptySocketErrorCopy, runtimeErrorCopy } from './index.js';

test('surface API error reasons map to web-owned copy', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError(surfaceRejected('surface_not_found')),
    "That surface isn't here anymore.",
  );
  assert.equal(
    runtimeErrorCopy.fromApiError(surfaceRejected('pane_not_found')),
    "That pane isn't here anymore.",
  );
  assert.equal(
    runtimeErrorCopy.fromApiError(surfaceRejected('invalid_surface_title')),
    "That surface title won't work.",
  );
});

test('command API error reasons map to web-owned copy', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError({
      code: 'worktree_commands_rejected',
      status: 400,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: { reason: 'worktree_not_found', worktreeId: 10 },
    } satisfies ApiError),
    "Can't find that worktree. Did it get removed?",
  );
});

test('every session launch rejection reason maps to dedicated web-owned copy', () => {
  const reasons = sessionLaunchRejectionReasonSchema.members.flatMap((member) =>
    'literals' in member ? [...member.literals] : [member.literal],
  );
  assert.ok(reasons.includes('worktree_not_found'));
  assert.ok(reasons.includes('invalid_launch_options'));

  for (const reason of reasons) {
    const copy = runtimeErrorCopy.fromApiError({
      code: 'session_launch_rejected',
      status: reason === 'invalid_launch_options' ? 400 : 409,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: { reason, harness: 'pi' },
    } as ApiError);
    assert.notEqual(copy, "Couldn't start a session there.", `missing copy: ${reason}`);
  }
});

test('workflow API error reasons map to web-owned copy', () => {
  assert.equal(
    runtimeErrorCopy.fromApiError({
      code: 'workflow_rejected',
      status: 409,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: { reason: 'workflow_control_unavailable', control: 'dismiss', workflowRunId: 10 },
    } satisfies ApiError),
    "That doesn't apply to this run right now. It's moved on.",
  );
  assert.equal(
    runtimeErrorCopy.fromApiError({
      code: 'workflow_rejected',
      status: 400,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: {
        reason: 'workflow_load_failed',
        workflowKey: 'stale',
        workflowLoadFailureReason: 'stale_source',
      },
    } satisfies ApiError),
    'This workflow changed after its last verified build.',
  );
});

test('every workflow rejection reason has its own line, not the generic summary', () => {
  // Spot checks go stale as the contract grows. This one fails the moment a reason is added
  // without copy, which is the only way the bar keeps explaining refusals it did not anticipate.
  // The union is two literal schemas (plain reasons and the two that carry mandatory context), so
  // the reasons are read from its members rather than from one `literals` list.
  const reasons = workflowRejectionReasonSchema.members.flatMap((member) => [...member.literals]);
  assert.ok(reasons.length > 20, 'the reason union should not have collapsed to a handful');
  for (const reason of reasons) {
    const copy = runtimeErrorCopy.fromApiError({
      code: 'workflow_rejected',
      status: 400,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: { reason },
    } as ApiError);
    assert.notEqual(
      copy,
      "Isagi couldn't complete that workflow action.",
      `missing copy: ${reason}`,
    );
  }
});

test('session status reasons produce degraded pane status labels', () => {
  assert.equal(ptyCopy.sessionStatus('failed', 'harness_launch_failed', exit()), 'Launch failed');
  assert.equal(ptyCopy.sessionStatus('failed', 'shell_launch_failed', exit()), 'Launch failed');
  assert.equal(ptyCopy.sessionStatus('failed', 'process_attach_failed', exit()), 'Attach failed');
  assert.equal(
    ptyCopy.sessionStatus('failed', 'harness_metadata_missing', exit()),
    'Session record missing',
  );
  assert.equal(
    ptyCopy.sessionStatus('failed', 'harness_metadata_invalid', exit()),
    'Session record invalid',
  );
  assert.equal(ptyCopy.sessionStatus('failed', 'harness_resume_failed', exit()), 'Resume failed');
  assert.equal(ptyCopy.sessionStatus('failed', 'pty_process_missing', exit()), 'Process missing');
  assert.equal(
    ptyCopy.sessionStatus('failed', 'pty_process_not_running', exit()),
    'Process not running',
  );
  assert.equal(ptyCopy.sessionStatus('failed', 'agent_worker_failed', exit()), 'Worker stopped');
  assert.equal(ptyCopy.sessionStatus('killed', 'harness_process_killed', exit()), 'Killed');
  assert.equal(ptyCopy.sessionStatus('killed', 'shell_killed', exit()), 'Killed');
  assert.equal(ptyCopy.sessionStatus('killed', 'runtime_shutdown', exit()), 'Killed on shutdown');
});

test('PTY socket error copy includes unsupported harness state', () => {
  assert.match(ptySocketErrorCopy.byReason('unsupported_harness'), /not wired/);
});

test('session status reasons produce restrained pane notices', () => {
  assert.equal(ptyCopy.sessionNotice('running', null), null);

  const notices: Record<AgentSessionStatusReason | TerminalSessionStatusReason, string | null> = {
    runtime_shutdown: ptyCopy.sessionNotice('killed', 'runtime_shutdown'),
    harness_launch_failed: ptyCopy.sessionNotice('failed', 'harness_launch_failed'),
    shell_launch_failed: ptyCopy.sessionNotice('failed', 'shell_launch_failed'),
    harness_process_exited: ptyCopy.sessionNotice('exited', 'harness_process_exited'),
    shell_exited: ptyCopy.sessionNotice('exited', 'shell_exited'),
    harness_process_killed: ptyCopy.sessionNotice('killed', 'harness_process_killed'),
    shell_killed: ptyCopy.sessionNotice('killed', 'shell_killed'),
    process_attach_failed: ptyCopy.sessionNotice('failed', 'process_attach_failed'),
    harness_metadata_missing: ptyCopy.sessionNotice('failed', 'harness_metadata_missing'),
    harness_metadata_invalid: ptyCopy.sessionNotice('failed', 'harness_metadata_invalid'),
    harness_resume_failed: ptyCopy.sessionNotice('failed', 'harness_resume_failed'),
    pty_process_missing: ptyCopy.sessionNotice('failed', 'pty_process_missing'),
    pty_process_not_running: ptyCopy.sessionNotice('failed', 'pty_process_not_running'),
    agent_worker_failed: ptyCopy.sessionNotice('failed', 'agent_worker_failed'),
  };

  assert.match(notices.runtime_shutdown ?? '', /runtime shut down/);
  assert.match(notices.harness_launch_failed ?? '', /did not launch/);
  assert.match(notices.shell_launch_failed ?? '', /did not launch/);
  assert.equal(notices.harness_process_exited, null);
  assert.equal(notices.shell_exited, null);
  assert.equal(notices.harness_process_killed, null);
  assert.equal(notices.shell_killed, null);
  assert.match(notices.process_attach_failed ?? '', /attach/);
  assert.match(notices.harness_metadata_missing ?? '', /record is missing/);
  assert.match(notices.harness_metadata_invalid ?? '', /unreadable/);
  assert.match(notices.harness_resume_failed ?? '', /resume/);
  assert.match(notices.pty_process_missing ?? '', /backing process/);
  assert.match(notices.pty_process_not_running ?? '', /not running/);
  assert.match(notices.agent_worker_failed ?? '', /worker/);
});

function surfaceRejected(reason: 'surface_not_found' | 'pane_not_found' | 'invalid_surface_title') {
  return {
    code: 'surface_rejected',
    status: 400,
    message: 'diagnostic message from runtime',
    requestId: 'copy-test',
    data: { reason },
  } satisfies ApiError;
}

function exit() {
  return { exitCode: null, signal: null };
}

test('the two create-only worktree refusals have their own lines', () => {
  // Unreachable until a caller asks to create rather than adopt, which is what a workflow placement
  // does. Without copy they fall back to the family summary and say nothing about what is in the way.
  for (const reason of ['branch_exists', 'worktree_exists'] as const) {
    const copy = runtimeErrorCopy.fromApiError({
      code: 'worktree_open_rejected',
      status: 409,
      message: 'diagnostic message from runtime',
      requestId: 'copy-test',
      data: { reason, projectId: 2, branch: 'feat/x' },
    } as ApiError);
    assert.notEqual(copy, "Couldn't open that worktree.", `missing copy: ${reason}`);
  }
});
