import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';

import type { WorkflowRunSummary } from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import {
  fail,
  fakeRuntime,
  makeWarpClock,
  onlyJsonDocument,
  runIsagi,
} from '../testing/cli-harness.js';
import { classifyWaitRun, waitPollIntervalMs } from './runs.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function runSummary(
  status: WorkflowRunSummary['status'],
  waitKind?: 'agent_turn' | 'headless_agent' | 'user_continue' | 'user_input',
): WorkflowRunSummary {
  return {
    runId: 42,
    projectId: 1,
    workflowKey: 'implement-story',
    title: 'Implement Story',
    artifactHash: 'sha256:abc',
    status,
    origin: {
      worktreeId: 3,
      worktreePath: '/repo',
      surfaceId: 7,
      paneId: null,
      agentSessionId: null,
    },
    placement: {
      source: 'default',
      request: {
        worktree: { kind: 'current' },
        surface: { kind: 'current' },
      },
      baseCommit: null,
    },
    worktreeId: 3,
    worktreePath: '/repo',
    setupDone: true,
    surfaceId: 7,
    current:
      waitKind === undefined
        ? null
        : ({
            executionId: 137,
            invocationId: 1,
            graphKey: 'root',
            nodeId: 'step',
            nodeKind: 'operation',
            label: null,
            wait: { kind: waitKind },
          } as unknown as WorkflowRunSummary['current']),
    uiFeedback: null,
    error: null,
    outcome: null,
    controls: {
      pause: false,
      resume: false,
      retry: false,
      cancel: false,
      dismiss: status === 'completed' || status === 'failed' || status === 'cancelled',
    },
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    endedAt: null,
  };
}

test('classifyWaitRun stops on terminal, paused, and user waits and continues on active states', () => {
  assert.equal(classifyWaitRun(runSummary('preparing')), null);
  assert.equal(classifyWaitRun(runSummary('running')), null);
  assert.equal(classifyWaitRun(runSummary('waiting', 'agent_turn')), null);
  assert.equal(classifyWaitRun(runSummary('waiting', 'headless_agent')), null);

  assert.equal(classifyWaitRun(runSummary('completed')), 'completed');
  assert.equal(classifyWaitRun(runSummary('failed')), 'failed');
  assert.equal(classifyWaitRun(runSummary('cancelled')), 'cancelled');
  assert.equal(classifyWaitRun(runSummary('paused')), 'paused');
  assert.equal(classifyWaitRun(runSummary('waiting', 'user_continue')), 'user_continue');
  assert.equal(classifyWaitRun(runSummary('waiting', 'user_input')), 'user_input');
});

test('workflows runs wait polls across active states and stops on every non-timeout outcome', async () => {
  const outcomes = [
    ['completed', runSummary('completed')],
    ['failed', runSummary('failed')],
    ['cancelled', runSummary('cancelled')],
    ['paused', runSummary('paused')],
    ['user_continue', runSummary('waiting', 'user_continue')],
    ['user_input', runSummary('waiting', 'user_input')],
  ] as const;

  for (const [expectedOutcome, terminalRun] of outcomes) {
    const sequence = [
      runSummary('preparing'),
      runSummary('running'),
      runSummary('waiting', 'agent_turn'),
      runSummary('waiting', 'headless_agent'),
      terminalRun,
    ];
    let index = 0;
    const runtime = fakeRuntime({
      'workflows.getRun': () => ({ run: sequence[index++]! }),
    });
    const warp = makeWarpClock(10_000);
    const run = await runIsagi(['workflows', 'runs', 'wait', '42', '--json'], {
      runtime,
      clock: warp.clock,
    });
    assert.equal(run.code, 0, expectedOutcome);
    assert.deepEqual(onlyJsonDocument(run.stdout), { outcome: expectedOutcome, run: terminalRun });
    assert.equal(runtime.calls.length, 5, expectedOutcome);
    assert.deepEqual(
      warp.sleeps,
      [waitPollIntervalMs, waitPollIntervalMs, waitPollIntervalMs, waitPollIntervalMs],
      expectedOutcome,
    );
  }
});

test('workflows runs wait returns outcome "timeout" with exit 0 when --timeout elapses', async () => {
  const activeRun = runSummary('running');
  const runtime = fakeRuntime({
    'workflows.getRun': () => ({ run: activeRun }),
  });
  const warp = makeWarpClock(5_000);
  const run = await runIsagi(['workflows', 'runs', 'wait', '42', '--timeout', '3', '--json'], {
    runtime,
    clock: warp.clock,
  });
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(onlyJsonDocument(run.stdout), { outcome: 'timeout', run: activeRun });
  assert.deepEqual(warp.sleeps, [1_000, 1_000, 1_000]);
  assert.equal(runtime.calls.length, 4);
  assert.equal(warp.nowMs(), 8_000);
});

test('workflows runs wait exits 1 immediately on a runtime error', async () => {
  const runtime = fakeRuntime({
    'workflows.getRun': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'workflows.getRun',
          apiError: {
            code: 'workflow_rejected',
            status: 404,
            message: 'Run 42 not found.',
            requestId: 'req-42',
            data: { reason: 'workflow_run_not_found' },
          },
        }),
      ),
  });
  const warp = makeWarpClock();
  const run = await runIsagi(['workflows', 'runs', 'wait', '42', '--timeout', '10', '--json'], {
    runtime,
    clock: warp.clock,
  });
  assert.equal(run.code, 1);
  assert.deepEqual(warp.sleeps, []);
  const { error } = onlyJsonDocument(run.stdout) as { error: { code: string; reason: string } };
  assert.equal(error.code, 'workflow_rejected');
  assert.equal(error.reason, 'workflow_run_not_found');
});

test('workflows runs advance sends executionId with optional inline or @file answers and validates locally', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-cli-answers-')));
  roots.push(root);
  writeFileSync(
    join(root, 'answers.json'),
    JSON.stringify({ approve: true, tags: ['a', 'b'], note: 'ok' }),
  );

  const runtime = fakeRuntime({
    'workflows.advance': () => ({ run: runSummary('running') }),
    'workflows.dismiss': () => ({ run: runSummary('completed') }),
  });

  const cont = await runIsagi(
    ['workflows', 'runs', 'advance', '42', '--execution', '137', '--json'],
    { runtime, cwd: root },
  );
  assert.equal(cont.code, 0, cont.stdout);
  assert.deepEqual(runtime.calls[0], {
    endpointId: 'workflows.advance',
    args: [{ runId: 42 }, { executionId: 137 }],
  });

  const answered = await runIsagi(
    [
      'workflows',
      'runs',
      'advance',
      '42',
      '--execution',
      '137',
      '--answers',
      '@answers.json',
      '--json',
    ],
    { runtime, cwd: root },
  );
  assert.equal(answered.code, 0, answered.stdout);
  assert.deepEqual(runtime.calls[1], {
    endpointId: 'workflows.advance',
    args: [
      { runId: 42 },
      { executionId: 137, answers: { approve: true, tags: ['a', 'b'], note: 'ok' } },
    ],
  });

  const dismissed = await runIsagi(['workflows', 'runs', 'dismiss', '42', '--json'], {
    runtime,
    cwd: root,
  });
  assert.equal(dismissed.code, 0, dismissed.stdout);
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'workflows.dismiss',
    args: [{ runId: 42 }],
  });

  // Invalid answers value type (number instead of string | string[] | boolean) fails locally with exit 2.
  const bad = await runIsagi(
    [
      'workflows',
      'runs',
      'advance',
      '42',
      '--execution',
      '137',
      '--answers',
      '{"count":123}',
      '--json',
    ],
    { runtime, cwd: root },
  );
  assert.equal(bad.code, 2);
  assert.equal(runtime.calls.length, 3);
  const { error } = onlyJsonDocument(bad.stdout) as { error: { code: string } };
  assert.equal(error.code, 'cli_usage_invalid');
});
