import assert from 'node:assert/strict';
import test from 'node:test';

import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';

import type { ControlPlaneSnapshot, ToolId, ToolState } from '@isagi/shared/contracts';

import { toolProvisioningCopy } from '../../copy/index.js';
import { UserVisibleError } from '../../lib/workspace/runtime-data.js';
import { buildToolProvisioningSteps, startupBootView } from './startup-view.js';

function snapshot(codeServer: ToolState): ControlPlaneSnapshot {
  return {
    onboardingComplete: true,
    configStatus: 'valid',
    configDiagnostic: null,
    policyRevision: 'rev-1',
    inventory: { status: 'ready', generation: 1, environment: 'trusted' },
    harnesses: [],
    reconciliation: {
      desiredFingerprint: null,
      runningFingerprint: null,
      lastCompletedFingerprint: null,
      lastAppliedFingerprint: null,
      lastResult: null,
    },
    tools: {
      codeServer,
      chromium: { status: 'ready', version: '159.0.8154.112' },
    },
  };
}

const failedProvisioning: ToolState = {
  status: 'failed',
  version: '1.0.0',
  reason: 'download_failed',
  diagnostic: null,
};

const noop = () => {};
const view = (
  controlPlane: AsyncResult.AsyncResult<ControlPlaneSnapshot, unknown>,
  retryCodeServer: AsyncResult.AsyncResult<unknown, unknown> = AsyncResult.initial(),
) =>
  startupBootView({
    controlPlane,
    retryProvisioning: {
      codeServer: retryCodeServer,
      chromium: AsyncResult.initial(),
    } as Record<ToolId, AsyncResult.AsyncResult<unknown, unknown>>,
    onRetry: noop,
    onRetryProvisioning: noop,
  });

test('a pending first read shows connecting, also while it retries', () => {
  assert.deepEqual(view(AsyncResult.initial(true)), { kind: 'connecting' });
});

test('runtime unreachable: retrying mirrors whether a re-read is in flight', () => {
  const failed = AsyncResult.fail<Error, ControlPlaneSnapshot>(
    new UserVisibleError('runtime down'),
  );
  const settled = view(failed);
  assert.equal(settled?.kind, 'runtime_unreachable');
  assert.equal(settled?.kind === 'runtime_unreachable' && settled.retrying, false);
  assert.equal(settled?.kind === 'runtime_unreachable' && settled.error, 'runtime down');

  const rereading = view(AsyncResult.waiting(failed));
  assert.equal(rereading?.kind === 'runtime_unreachable' && rereading.retrying, true);
});

test('a failed refetch over a held snapshot keeps routing on that snapshot', () => {
  const result = AsyncResult.failWithPrevious<ControlPlaneSnapshot, Error>(new Error('down'), {
    previous: Option.some(AsyncResult.success(snapshot({ status: 'ready', version: '4.135.0' }))),
  });
  assert.equal(view(result), null, 'ready: the gate opens');
});

test('tool provisioning: retrying mirrors the retry, and only a settled retry failure shows', () => {
  const failedSnapshot = AsyncResult.success(snapshot(failedProvisioning));

  const idle = view(failedSnapshot);
  assert.equal(idle?.kind, 'tools_provisioning');
  const idleStep = idle?.kind === 'tools_provisioning' ? idle.steps[0] : null;
  assert.equal(idleStep?.retrying, false);
  assert.equal(idleStep?.retryError, null);

  const running = view(failedSnapshot, AsyncResult.initial(true));
  assert.equal(running?.kind === 'tools_provisioning' && running.steps[0]?.retrying, true);

  const refused = AsyncResult.fail(new UserVisibleError('tool provisioning is busy'));
  const afterRefusal = view(failedSnapshot, refused);
  assert.equal(
    afterRefusal?.kind === 'tools_provisioning' && afterRefusal.steps[0]?.retryError,
    'tool provisioning is busy',
  );

  // A new retry hides the previous refusal while it runs.
  const rerun = view(failedSnapshot, AsyncResult.waiting(refused));
  assert.equal(rerun?.kind === 'tools_provisioning' && rerun.steps[0]?.retryError, null);
  assert.equal(rerun?.kind === 'tools_provisioning' && rerun.steps[0]?.retrying, true);
});

test('buildToolProvisioningSteps keeps retry state and errors independent per tool', () => {
  const retried: string[] = [];
  const copy = toolProvisioningCopy.byTool.codeServer;
  const steps = buildToolProvisioningSteps({
    ids: ['alpha', 'beta'] as const,
    states: {
      alpha: failedProvisioning,
      beta: { status: 'failed', version: '2.0.0', reason: 'extract_failed', diagnostic: 'bad zip' },
    },
    copyByTool: {
      alpha: { ...copy, label: 'Alpha' },
      beta: { ...copy, label: 'Beta' },
    },
    retries: {
      alpha: AsyncResult.initial(true),
      beta: AsyncResult.fail(new UserVisibleError('beta busy')),
    },
    onRetry: (id) => retried.push(id),
  });

  assert.equal(steps[0]?.retrying, true);
  assert.equal(steps[0]?.retryError, null);
  assert.equal(steps[1]?.retrying, false);
  assert.equal(steps[1]?.retryError, 'beta busy');

  steps[0]?.onRetry();
  steps[1]?.onRetry();
  assert.deepEqual(retried, ['alpha', 'beta']);
});
