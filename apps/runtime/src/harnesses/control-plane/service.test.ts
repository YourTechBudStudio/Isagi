import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';

import { Deferred, Effect, Fiber, Layer, Ref, Tracer } from 'effect';

import {
  agentHarnesses,
  appearanceSettingsDefaults,
  chatSettingsDefaults,
  terminalSettingsDefaults,
  type AgentHarness,
} from '@isagi/shared/contracts';

import { InternalEvents } from '../../platform/events/index.js';
import { DataDirectory, type IsagiDataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import {
  RuntimeConfig,
  type RuntimeHarnessPolicy,
  type RuntimeHarnessPolicyState,
} from '../../runtime-config/index.js';
import { harnessPolicyRevision } from '../../runtime-config/testing.js';
import type { ToolProvisioning } from '../../tools/index.js';
import {
  UnavailableToolProvisioningLayer,
  toolProvisioningStateLayer,
} from '../../tools/testing.js';
import { HostInventory } from '../inventory/service.js';
import type { ExecutableProbeResult, HostInventoryState } from '../inventory/types.js';
import { harnessLaunchDecision } from './launch-decision.js';
import {
  ControlPlaneNotReady,
  HarnessControlPlane,
  HarnessLaunchBlocked,
  resolveOnboardingInterfaces,
} from './service.js';

const available = { _tag: 'Available', command: 'agent', version: '1.0.0' } as const;
const missing = { _tag: 'Missing', command: 'agent' } as const;
const disabledPolicy: RuntimeHarnessPolicy = {
  pi: { enabled: false, installIsagiDocs: false },
  opencode: { enabled: false, installIsagiDocs: false },
  claude: { enabled: false, installIsagiDocs: false },
  codex: { enabled: false, installIsagiDocs: false },
  antigravity: { enabled: false, installIsagiDocs: false },
};

test('launch policy reports each fail-closed state and permits an available enabled harness', async () => {
  const cases: readonly {
    readonly state: RuntimeHarnessPolicyState;
    readonly inventory: HostInventoryState;
    readonly expected: HarnessLaunchBlocked['reason'] | 'allowed';
  }[] = [
    {
      state: policyState('missing', disabledPolicy),
      inventory: { _tag: 'Pending' },
      expected: 'onboarding_incomplete',
    },
    {
      state: policyState('invalid', disabledPolicy),
      inventory: { _tag: 'Pending' },
      expected: 'config_invalid',
    },
    {
      state: policyState('valid', disabledPolicy),
      inventory: ready(available),
      expected: 'harness_disabled',
    },
    {
      state: policyState('valid', enabledPolicy()),
      inventory: { _tag: 'Pending' },
      expected: 'inventory_pending',
    },
    {
      state: policyState('valid', enabledPolicy()),
      inventory: ready(missing),
      expected: 'harness_missing',
    },
    {
      state: policyState('valid', enabledPolicy()),
      inventory: ready({
        _tag: 'Incompatible',
        command: 'agent',
        version: '0.1.0',
        minimumVersion: '1.0.0',
      }),
      expected: 'harness_incompatible',
    },
    {
      state: policyState('valid', enabledPolicy()),
      inventory: ready({
        _tag: 'ProbeFailed',
        command: 'agent',
        reason: 'timeout',
        diagnostic: 'timed out',
      }),
      expected: 'harness_probe_failed',
    },
    {
      state: policyState('valid', enabledPolicy()),
      inventory: ready(available),
      expected: 'allowed',
    },
  ];
  for (const item of cases) {
    const result = await runControlPlane(item.state, item.inventory, (service) =>
      service.assertCanCreateProcess('pi').pipe(Effect.result),
    );
    assert.equal(
      result._tag === 'Success'
        ? 'allowed'
        : result.failure instanceof HarnessLaunchBlocked
          ? result.failure.reason
          : 'unexpected',
      item.expected,
    );
  }
});

test('start does not complete until initial host inventory is ready', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-control-plane-start-'));
  try {
    const refreshStarted = Effect.runSync(Deferred.make<void>());
    const releaseRefresh = Effect.runSync(Deferred.make<void>());
    const inventoryLayer = Layer.effect(
      HostInventory,
      Effect.gen(function* () {
        const state = yield* Ref.make<HostInventoryState>({ _tag: 'Pending' });
        const refresh = Effect.gen(function* () {
          yield* Deferred.succeed(refreshStarted, undefined);
          yield* Deferred.await(releaseRefresh);
          const next = ready(available);
          yield* Ref.set(state, next);
          return next.inventory;
        });
        return {
          getCached: Ref.get(state),
          startRefresh: Effect.asVoid(refresh),
          refresh,
        } satisfies HostInventory['Service'];
      }),
    );
    const layer = HarnessControlPlane.layerNoDeps.pipe(
      Layer.provide(inventoryLayer),
      Layer.provide(
        Layer.succeed(RuntimeConfig, {
          get: Effect.succeed({
            pty: { backend: 'node-pty' },
            harnesses: policyState('valid', enabledPolicy()),
            workflows: { additionalDirectories: [] },
            terminal: terminalSettingsDefaults,
            appearance: appearanceSettingsDefaults,
            chat: chatSettingsDefaults,
            modelProviders: new Map(),
            fluidcast: { status: 'disabled' },
            server: { allowedHosts: [], auth: { enabled: false } },
          }),
          patchConfig: () => Effect.die('policy mutation is not used'),
          updateHarnessInterface: () => Effect.die('interface mutation is not used'),
          updateClientSettings: () => Effect.die('client settings mutation is not used'),
        } satisfies RuntimeConfig['Service']),
      ),
      Layer.provide(Layer.succeed(DataDirectory, { paths: dataPaths(root) })),
      Layer.provide(UnavailableToolProvisioningLayer),
      Layer.provide(InternalEvents.layer),
    );

    const completedBeforeInventory = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const controlPlane = yield* HarnessControlPlane;
          const startFiber = yield* Effect.forkChild(controlPlane.start);
          yield* Deferred.await(refreshStarted);
          yield* Effect.yieldNow;
          const before = yield* Effect.sync(() => startFiber.pollUnsafe());
          yield* Deferred.succeed(releaseRefresh, undefined);
          yield* Fiber.join(startFiber);
          yield* controlPlane.assertCanCreateProcess('pi');
          return before !== undefined;
        }).pipe(Effect.provide(layer)),
      ),
    );

    assert.equal(completedBeforeInventory, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an explicit refresh retries a failed desired Docs fingerprint', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-control-plane-retry-'));
  try {
    const policy = enabledPolicy(true);
    const state = policyState('valid', policy);
    const initial = ready(available, 1, true);
    const result = await runControlPlane(
      state,
      initial,
      (service) =>
        Effect.gen(function* () {
          yield* service.refreshInventory;
          const first = yield* service.snapshot;
          yield* service.refreshInventory;
          const second = yield* service.snapshot;
          return { first, second };
        }),
      root,
    );
    assert.equal(result.first.reconciliation.lastResult?.outcome, 'failed');
    assert.equal(result.first.reconciliation.lastResult?.inventoryGeneration, 2);
    assert.equal(result.second.reconciliation.lastResult?.inventoryGeneration, 3);
    assert.equal(result.second.reconciliation.lastAppliedFingerprint, null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('an identical successful refresh remains current without another reconciliation pass', async () => {
  const state = policyState('valid', enabledPolicy(false));
  const result = await runControlPlane(state, ready(available), (service) =>
    Effect.gen(function* () {
      yield* service.refreshInventory;
      const first = yield* service.snapshot;
      yield* service.refreshInventory;
      const second = yield* service.snapshot;
      return { first, second };
    }),
  );
  assert.equal(result.first.reconciliation.lastResult?.inventoryGeneration, 2);
  assert.equal(
    result.second.inventory.status === 'ready' ? result.second.inventory.generation : 0,
    3,
  );
  assert.equal(result.second.reconciliation.lastResult?.inventoryGeneration, 2);
  assert.equal(
    result.second.reconciliation.lastAppliedFingerprint,
    result.second.reconciliation.desiredFingerprint,
  );
});

test('harnessLaunchDecision reports every reason, carries diagnostics, and permits an available enabled harness', () => {
  assert.deepEqual(
    harnessLaunchDecision(policyState('missing', disabledPolicy), { _tag: 'Pending' }, 'pi'),
    { status: 'blocked', reason: 'onboarding_incomplete', diagnostic: null },
  );
  assert.deepEqual(
    harnessLaunchDecision(policyState('invalid', disabledPolicy), { _tag: 'Pending' }, 'pi'),
    { status: 'blocked', reason: 'config_invalid', diagnostic: 'invalid policy' },
  );
  assert.deepEqual(
    harnessLaunchDecision(policyState('valid', disabledPolicy), ready(available), 'pi'),
    { status: 'blocked', reason: 'harness_disabled', diagnostic: null },
  );
  assert.deepEqual(
    harnessLaunchDecision(policyState('valid', enabledPolicy()), { _tag: 'Pending' }, 'pi'),
    { status: 'blocked', reason: 'inventory_pending', diagnostic: null },
  );
  assert.deepEqual(
    harnessLaunchDecision(policyState('valid', enabledPolicy()), ready(missing), 'pi'),
    { status: 'blocked', reason: 'harness_missing', diagnostic: null },
  );
  assert.deepEqual(
    harnessLaunchDecision(
      policyState('valid', enabledPolicy()),
      ready({ _tag: 'Incompatible', command: 'agent', version: '0.1.0', minimumVersion: '1.0.0' }),
      'pi',
    ),
    { status: 'blocked', reason: 'harness_incompatible', diagnostic: null },
  );
  assert.deepEqual(
    harnessLaunchDecision(
      policyState('valid', enabledPolicy()),
      ready({ _tag: 'ProbeFailed', command: 'agent', reason: 'timeout', diagnostic: 'timed out' }),
      'pi',
    ),
    { status: 'blocked', reason: 'harness_probe_failed', diagnostic: 'timed out' },
  );
  assert.deepEqual(
    harnessLaunchDecision(policyState('valid', enabledPolicy()), ready(available), 'pi'),
    { status: 'launchable' },
  );
});

test('the snapshot launch projection mirrors the enforced decision per harness', async () => {
  const snapshot = await runControlPlane(
    policyState('valid', enabledPolicy()),
    ready(available),
    (service) => service.snapshot,
  );
  const byHarness = Object.fromEntries(snapshot.harnesses.map((entry) => [entry.harness, entry]));
  assert.deepEqual(byHarness.pi?.launch, { status: 'launchable' });
  assert.deepEqual(byHarness.opencode?.launch, {
    status: 'blocked',
    reason: 'harness_disabled',
  });
});

test('a harness the roster does not know is refused as unavailable, whatever its policy and the inventory', async () => {
  // Every roster harness is implemented, so the generic unavailable path is reached through an unknown ID.
  const unknown = 'gemini' as unknown as AgentHarness;
  const refused = await runControlPlane(
    policyState('valid', enabledPolicy()),
    ready(available),
    (service) => Effect.flip(service.assertCanCreateProcess(unknown)),
  );
  assert.equal(refused.reason, 'harness_unavailable');
});

test('the snapshot carries the provisioning state verbatim, whatever it is', async () => {
  // The control plane composes this dimension; it does not interpret it. A
  // projection that summarised, defaulted, or reordered the state would put a
  // second opinion about provisioning on the wire.
  const states = [
    { status: 'checking', version: '4.135.0' },
    { status: 'downloading', version: '4.135.0' },
    { status: 'ready', version: '4.135.0' },
    {
      status: 'failed',
      version: '4.135.0',
      reason: 'integrity_mismatch',
      diagnostic: 'checksum mismatch',
    },
  ] as const;

  for (const state of states) {
    const snapshot = await runControlPlane(
      policyState('valid', enabledPolicy()),
      ready(available),
      (service) => service.snapshot,
      resolve(tmpdir(), 'isagi-control-plane-tools-projection'),
      toolProvisioningStateLayer({
        codeServer: state,
        chromium: { status: 'ready', version: '159.0.8154.112' },
      }),
    );
    assert.deepEqual(snapshot.tools.codeServer, state);
    // Harness launchability is computed from policy and inventory alone, so a
    // failed or in-flight editor install must never block a harness.
    const byHarness = Object.fromEntries(snapshot.harnesses.map((e) => [e.harness, e]));
    assert.deepEqual(
      byHarness.pi?.launch,
      { status: 'launchable' },
      `launchable under ${state.status}`,
    );
  }
});

test('ensureInventoryReady rejects with control_plane_not_ready when inventory stays pending', async () => {
  const config: RuntimeConfig['Service'] = {
    get: Effect.succeed({
      pty: { backend: 'node-pty' },
      harnesses: policyState('missing', disabledPolicy),
      workflows: { additionalDirectories: [] },
      terminal: terminalSettingsDefaults,
      appearance: appearanceSettingsDefaults,
      chat: chatSettingsDefaults,
      modelProviders: new Map(),
      fluidcast: { status: 'disabled' },
      server: { allowedHosts: [], auth: { enabled: false } },
    }),
    patchConfig: () => Effect.die('policy must not be committed when inventory is unavailable'),
    updateHarnessInterface: () => Effect.die('interface mutation is not used'),
    updateClientSettings: () => Effect.die('client settings mutation is not used'),
  };
  const stuckInventory = Layer.succeed(HostInventory, {
    getCached: Effect.succeed<HostInventoryState>({ _tag: 'Pending' }),
    startRefresh: Effect.void,
    refresh: Effect.succeed(ready(available).inventory),
  } satisfies HostInventory['Service']);
  const layer = HarnessControlPlane.layerNoDeps.pipe(
    Layer.provide(stuckInventory),
    Layer.provide(Layer.succeed(RuntimeConfig, config)),
    Layer.provide(
      Layer.succeed(DataDirectory, {
        paths: dataPaths(resolve(tmpdir(), 'isagi-control-plane-not-ready')),
      }),
    ),
    Layer.provide(UnavailableToolProvisioningLayer),
    Layer.provide(InternalEvents.layer),
  );
  const result = await Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* HarnessControlPlane;
        return yield* service.ensureInventoryReady.pipe(Effect.result);
      }).pipe(Effect.provide(layer)),
    ),
  );
  assert.ok(result._tag === 'Failure' && result.failure instanceof ControlPlaneNotReady);
});

test('resolveOnboardingInterfaces falls back to terminal for harnesses without an SDK driver', () => {
  const guiResolved = resolveOnboardingInterfaces('gui', (harness) => harness !== 'pi');
  assert.deepEqual(guiResolved, {
    antigravity: 'gui',
    claude: 'gui',
    codex: 'gui',
    opencode: 'gui',
    pi: 'terminal',
  });
  const terminalResolved = resolveOnboardingInterfaces('terminal', () => true);
  assert.deepEqual(terminalResolved, {
    antigravity: 'terminal',
    claude: 'terminal',
    codex: 'terminal',
    opencode: 'terminal',
    pi: 'terminal',
  });
});

test('the zero-argument members run under spans named for them', async () => {
  // A defect such as an inventory that stays pending after a refresh is reported with the span frame that names the
  // member; effect values (rather than functions) get one only by opening it themselves.
  const spans: string[] = [];
  const recordingTracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      return Tracer.nativeTracer.span(options);
    },
  });
  await runControlPlane(policyState('invalid', disabledPolicy), { _tag: 'Pending' }, (service) =>
    Effect.gen(function* () {
      yield* service.start;
      yield* service.snapshot;
      yield* service.refreshInventory;
    }).pipe(Effect.withTracer(recordingTracer)),
  );
  assert.deepEqual(
    spans.filter((name) => name.startsWith('HarnessControlPlane.')),
    [
      'HarnessControlPlane.start',
      'HarnessControlPlane.snapshot',
      'HarnessControlPlane.refreshInventory',
    ],
  );
});

function runControlPlane<A>(
  state: RuntimeHarnessPolicyState,
  initialInventory: HostInventoryState,
  use: (
    service: import('./service.js').HarnessControlPlane['Service'],
  ) => Effect.Effect<A, unknown>,
  root = resolve(tmpdir(), 'isagi-control-plane-test'),
  provisioning = UnavailableToolProvisioningLayer,
) {
  return Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const service = yield* HarnessControlPlane;
        return yield* use(service);
      }).pipe(Effect.provide(controlPlaneLayer(state, initialInventory, root, provisioning))),
    ),
  );
}

function controlPlaneLayer(
  state: RuntimeHarnessPolicyState,
  initialInventory: HostInventoryState,
  root: string,
  provisioning: Layer.Layer<ToolProvisioning> = UnavailableToolProvisioningLayer,
) {
  const config: RuntimeConfig['Service'] = {
    get: Effect.succeed({
      pty: { backend: 'node-pty' },
      harnesses: state,
      workflows: { additionalDirectories: [] },
      terminal: terminalSettingsDefaults,
      appearance: appearanceSettingsDefaults,
      chat: chatSettingsDefaults,
      modelProviders: new Map(),
      fluidcast: { status: 'disabled' },
      server: { allowedHosts: [], auth: { enabled: false } },
    }),
    patchConfig: () => Effect.die('policy mutation is not used'),
    updateHarnessInterface: () => Effect.die('interface mutation is not used'),
    updateClientSettings: () => Effect.die('client settings mutation is not used'),
  };
  const inventory = Layer.effect(
    HostInventory,
    Effect.gen(function* () {
      const ref = yield* Ref.make(initialInventory);
      const refresh = Ref.update(ref, (current) =>
        current._tag === 'Pending'
          ? ready(available)
          : { ...current, generation: current.generation + 1 },
      );
      return {
        getCached: Ref.get(ref),
        startRefresh: refresh,
        refresh: Effect.andThen(refresh, Ref.get(ref)).pipe(
          Effect.map((current) => {
            if (current._tag === 'Pending') throw new Error('inventory remained pending');
            return current.inventory;
          }),
        ),
      } satisfies HostInventory['Service'];
    }),
  );
  return HarnessControlPlane.layerNoDeps.pipe(
    Layer.provide(inventory),
    Layer.provide(Layer.succeed(RuntimeConfig, config)),
    Layer.provide(Layer.succeed(DataDirectory, { paths: dataPaths(root) })),
    Layer.provide(provisioning),
    Layer.provide(InternalEvents.layer),
  );
}

function policyState(
  status: RuntimeHarnessPolicyState['status'],
  policy: RuntimeHarnessPolicy,
): RuntimeHarnessPolicyState {
  return {
    status,
    onboardingComplete: status === 'valid',
    policy,
    interfaces: Object.fromEntries(
      agentHarnesses.map((harness) => [harness, 'terminal']),
    ) as Record<AgentHarness, 'terminal'>,
    options: Object.fromEntries(agentHarnesses.map((harness) => [harness, {}])) as Record<
      AgentHarness,
      Record<string, string>
    >,
    revision: harnessPolicyRevision(status, policy),
    diagnostic: status === 'invalid' ? 'invalid policy' : null,
  };
}

function enabledPolicy(installIsagiDocs = false): RuntimeHarnessPolicy {
  return { ...disabledPolicy, pi: { enabled: true, installIsagiDocs } };
}

function ready(
  pi: ExecutableProbeResult,
  generation = 1,
  environmentFailed = false,
): Extract<HostInventoryState, { readonly _tag: 'Ready' }> {
  return {
    _tag: 'Ready',
    generation,
    refreshedAt: '2026-07-10T00:00:00.000Z',
    inventory: {
      environment: environmentFailed
        ? { _tag: 'ProbeFailed', values: { HOME: '/fallback' }, diagnostic: 'capture failed' }
        : { _tag: 'Available', values: { HOME: '/home/test' } },
      harnesses: { pi, opencode: missing, claude: missing, codex: missing, antigravity: missing },
    },
  };
}

function dataPaths(root: string): IsagiDataDirectory {
  return makeTestDataDirectory(root).paths;
}

test('a launch block names the harness and its reason in its message, which a workflow operation records', () => {
  assert.equal(
    new HarnessLaunchBlocked({
      harness: 'pi',
      reason: 'harness_unavailable',
      diagnostic: null,
    }).message,
    'Pi is not available in this version of Isagi (harness_unavailable).',
  );
  assert.equal(
    new HarnessLaunchBlocked({ harness: 'claude', reason: 'harness_disabled', diagnostic: null })
      .message,
    'Claude cannot be launched (harness_disabled).',
  );
  assert.equal(
    new HarnessLaunchBlocked({
      harness: 'codex',
      reason: 'harness_missing',
      diagnostic: 'codex not found',
    }).message,
    'Codex cannot be launched (harness_missing): codex not found.',
  );
});
