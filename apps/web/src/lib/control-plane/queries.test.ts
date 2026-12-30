// The control-plane read: the gate's conditional polling and the policy commit's re-read.
import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import { Duration, Effect, Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';

import type {
  ClientSettingsOutput,
  ControlPlaneSnapshot,
  PatchConfigOutput,
  ToolState,
  ToolsState,
} from '@isagi/shared/contracts';

import { clientSettingsAtom } from '../client-settings/queries.js';
import { runApp } from '../state/runtime.js';
import { advance, controllable, flush, makeTestRegistry } from '../state/testing.js';
import {
  controlPlaneAtom,
  controlPlanePollInterval,
  controlPlaneQuery,
  patchConfig,
} from './queries.js';

const useMockTime = (t: TestContext) => {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  t.after(() => mock.timers.reset());
};

function snapshot(
  overrides: {
    readonly inventoryPending?: boolean;
    readonly codeServer?: ToolState;
    readonly tools?: ToolsState;
  } = {},
): ControlPlaneSnapshot {
  return {
    onboardingComplete: true,
    configStatus: 'valid',
    configDiagnostic: null,
    policyRevision: 'rev-1',
    inventory: overrides.inventoryPending
      ? { status: 'pending' }
      : { status: 'ready', generation: 1, environment: 'trusted' },
    harnesses: [],
    reconciliation: {
      desiredFingerprint: null,
      runningFingerprint: null,
      lastCompletedFingerprint: null,
      lastAppliedFingerprint: null,
      lastResult: null,
    },
    tools: overrides.tools ?? {
      codeServer: overrides.codeServer ?? { status: 'ready', version: '4.135.0' },
      chromium: { status: 'ready', version: '159.0.8154.112' },
    },
  };
}

const millis = (interval: Duration.Duration | null) =>
  interval === null ? null : Duration.toMillis(interval);

test('the gate polls every second only while inventory or any tool provisioning is still working', () => {
  assert.equal(millis(controlPlanePollInterval(AsyncResult.initial(true))), null, 'no snapshot');
  assert.equal(
    millis(controlPlanePollInterval(AsyncResult.success(snapshot({ inventoryPending: true })))),
    1_000,
  );
  assert.equal(
    millis(
      controlPlanePollInterval(
        AsyncResult.success(snapshot({ codeServer: { status: 'downloading', version: '1.0.0' } })),
      ),
    ),
    1_000,
  );
  assert.equal(
    millis(
      controlPlanePollInterval(
        AsyncResult.success(
          snapshot({
            codeServer: {
              status: 'failed',
              version: '1.0.0',
              reason: 'download_failed',
              diagnostic: null,
            },
          }),
        ),
      ),
    ),
    null,
    'a failed provisioning waits for the user',
  );
  // Multi-tool case: one failed while another is still moving must keep polling.
  const mixedTools = {
    codeServer: {
      status: 'failed',
      version: '1.0.0',
      reason: 'download_failed',
      diagnostic: null,
    },
    other: { status: 'downloading', version: '2.0.0' },
  } as unknown as ToolsState;
  assert.equal(
    millis(controlPlanePollInterval(AsyncResult.success(snapshot({ tools: mixedTools })))),
    1_000,
    'polling continues while another tool is still moving',
  );
  assert.equal(millis(controlPlanePollInterval(AsyncResult.success(snapshot()))), null, 'settled');
});

test('the decision reads the last snapshot under a failed refetch', () => {
  const failedOverPending = AsyncResult.failWithPrevious<ControlPlaneSnapshot, Error>(
    new Error('down'),
    { previous: Option.some(AsyncResult.success(snapshot({ inventoryPending: true }))) },
  );
  assert.equal(millis(controlPlanePollInterval(failedOverPending)), 1_000);
});

test('StartupGate polling stops once the gate settles', async (t) => {
  useMockTime(t);
  const answers = [
    snapshot({ inventoryPending: true }),
    snapshot({ codeServer: { status: 'downloading', version: '1.0.0' } }),
    snapshot(),
  ];
  let reads = 0;
  const registry = makeTestRegistry({
    api: { getControlPlane: () => Effect.sync(() => answers[Math.min(reads++, 2)]!) },
  });
  t.after(() => registry.dispose());

  const unmount = registry.mount(controlPlaneAtom);
  await flush();
  assert.equal(reads, 1);
  await advance(1_000);
  assert.equal(reads, 2, 'inventory pending: polled after 1 s');
  await advance(1_000);
  assert.equal(reads, 3, 'provisioning working: polled after 1 s');
  await advance(9_000);
  assert.equal(reads, 3, 'settled: no more polling');
  unmount();
});

test('a config patch answers only after the control plane has been re-read', async (t) => {
  const reads = controllable<ControlPlaneSnapshot>();
  const output = { acceptedPolicyRevision: 'rev-2' } satisfies PatchConfigOutput;
  const registry = makeTestRegistry({
    api: {
      getControlPlane: () => reads.effect,
      patchConfig: () => Effect.succeed(output),
    },
  });
  t.after(() => registry.dispose());
  const unmount = registry.mount(controlPlaneQuery);
  reads.last().resolve(snapshot());
  await flush();

  let answered: PatchConfigOutput | null = null;
  const commit = runApp(
    registry,
    patchConfig({ expectedPolicyRevision: 'rev-1', appearance: { theme: 'light' } }),
  ).then((value) => {
    answered = value;
  });
  await flush();
  assert.equal(reads.calls.length, 2, 'the commit re-reads the control plane');
  assert.equal(answered, null, 'and waits for that read');
  reads.last().resolve(snapshot());
  await commit;
  assert.equal(answered, output);
  unmount();
});

test('a config patch refreshes the client settings, also when it fails', async (t) => {
  const settings = { appearance: { theme: 'dark' } } as unknown as ClientSettingsOutput;
  let settingsReads = 0;
  let fail = false;
  const registry = makeTestRegistry({
    api: {
      getControlPlane: () => Effect.succeed(snapshot()),
      fetchClientSettings: () => Effect.sync(() => (settingsReads++, settings)),
      patchConfig: () =>
        fail
          ? (Effect.fail(new Error('refused')) as never)
          : Effect.succeed({ acceptedPolicyRevision: 'r' }),
    },
  });
  t.after(() => registry.dispose());
  const unmount = registry.mount(clientSettingsAtom);
  await flush();
  assert.equal(settingsReads, 1);

  await runApp(registry, patchConfig({ appearance: { theme: 'light' } }));
  await flush();
  assert.equal(settingsReads, 2, 'a committed patch refreshes the settings read');

  fail = true;
  await runApp(registry, patchConfig({ appearance: { theme: 'light' } })).catch(() => undefined);
  await flush();
  assert.equal(settingsReads, 3, 'a failed patch refreshes it too');
  unmount();
});

test('a config patch that reached the runtime is not interrupted', async (t) => {
  const write = controllable<PatchConfigOutput>();
  const registry = makeTestRegistry({
    api: {
      getControlPlane: () => Effect.succeed(snapshot()),
      patchConfig: () => write.effect,
    },
  });
  t.after(() => registry.dispose());
  const controller = new AbortController();
  const commit = runApp(registry, patchConfig({ appearance: { theme: 'light' } }), {
    signal: controller.signal,
  }).catch(() => undefined);
  await flush();
  controller.abort();
  await flush();
  assert.equal(write.last().aborted, false, 'aborting the caller leaves the write in flight');
  write.last().resolve({ acceptedPolicyRevision: 'r' });
  await commit;
});
