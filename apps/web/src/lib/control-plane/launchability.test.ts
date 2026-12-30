import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AgentHarness,
  ControlPlaneSnapshot,
  HarnessLaunchProjection,
  ToolState,
} from '@isagi/shared/contracts';

import {
  allToolsReady,
  deriveStartupGate,
  editorAvailable,
  harnessLaunch,
  hasTransientTool,
  isTransientToolState,
  launchableHarnesses,
} from './launchability.js';

type ReadyInventory = Extract<ControlPlaneSnapshot['inventory'], { readonly status: 'ready' }>;

function harnessEntry(harness: AgentHarness, launch: HarnessLaunchProjection) {
  return {
    harness,
    availability: 'available' as const,
    policy: { enabled: launch.status === 'launchable', installIsagiDocs: false },
    interface: 'terminal' as const,
    chatUi: { supported: false, protocolLabel: null },
    launch,
  };
}

function snapshot(overrides: Partial<ControlPlaneSnapshot> = {}): ControlPlaneSnapshot {
  return {
    onboardingComplete: true,
    configStatus: 'valid',
    configDiagnostic: null,
    policyRevision: 'rev-1',
    inventory: {
      status: 'ready',
      generation: 1,
      environment: 'trusted',
    },
    harnesses: [
      harnessEntry('pi', { status: 'launchable' }),
      harnessEntry('opencode', { status: 'blocked', reason: 'harness_disabled' }),
      harnessEntry('claude', { status: 'blocked', reason: 'harness_missing' }),
      harnessEntry('codex', { status: 'blocked', reason: 'harness_disabled' }),
    ],
    reconciliation: {
      desiredFingerprint: null,
      runningFingerprint: null,
      lastCompletedFingerprint: null,
      lastAppliedFingerprint: null,
      lastResult: null,
    },
    tools: {
      codeServer: { status: 'ready', version: '4.135.0' },
      chromium: { status: 'ready', version: '159.0.8154.112' },
    },
    ...overrides,
  };
}

function readyInventory(overrides: Partial<ReadyInventory>): ReadyInventory {
  return {
    status: 'ready',
    generation: 1,
    environment: 'trusted',
    ...overrides,
  };
}

test('deriveStartupGate routes inventory pending before every other state', () => {
  assert.equal(
    deriveStartupGate(snapshot({ inventory: { status: 'pending' } })).kind,
    'inventory_pending',
  );
});

test('deriveStartupGate routes invalid config before onboarding', () => {
  const gate = deriveStartupGate(
    snapshot({
      configStatus: 'invalid',
      configDiagnostic: 'harnesses.pi.enabled must be a boolean',
      onboardingComplete: false,
    }),
  );
  assert.deepEqual(gate, {
    kind: 'config_invalid',
    diagnostic: 'harnesses.pi.enabled must be a boolean',
  });
});

test('deriveStartupGate does not treat a failed environment capture as a hard block', () => {
  const gate = deriveStartupGate(
    snapshot({ inventory: readyInventory({ environment: 'probe_failed' }) }),
  );
  assert.equal(gate.kind, 'ready');
});

test('deriveStartupGate routes onboarding when policy is absent', () => {
  assert.equal(deriveStartupGate(snapshot({ onboardingComplete: false })).kind, 'onboarding');
});

test('deriveStartupGate reaches the workspace when every gate is satisfied', () => {
  assert.equal(deriveStartupGate(snapshot()).kind, 'ready');
});

test('launchableHarnesses lists only the launchable entries', () => {
  assert.deepEqual(launchableHarnesses(snapshot()), ['pi']);
});

test('harnessLaunch reads the runtime projection for a harness', () => {
  assert.deepEqual(harnessLaunch(snapshot(), 'opencode'), {
    status: 'blocked',
    reason: 'harness_disabled',
  });
  assert.deepEqual(harnessLaunch(snapshot(), 'pi'), { status: 'launchable' });
});

// ---------------------------------------------------------------------------
// Tool provisioning: the last gate beat, and the availability it feeds
// ---------------------------------------------------------------------------

const TRANSIENT = ['checking', 'downloading', 'verifying', 'extracting'] as const;

const readyChromium: ToolState = { status: 'ready', version: '159.0.8154.112' };

test('provisioning gates readiness only after inventory, config, and onboarding', () => {
  const downloading = { status: 'downloading', version: '4.135.0' } as const;
  assert.equal(
    deriveStartupGate(
      snapshot({
        tools: { codeServer: downloading, chromium: readyChromium },
        inventory: { status: 'pending' },
      }),
    ).kind,
    'inventory_pending',
  );
  assert.equal(
    deriveStartupGate(
      snapshot({
        tools: { codeServer: downloading, chromium: readyChromium },
        configStatus: 'invalid',
        configDiagnostic: 'bad',
      }),
    ).kind,
    'config_invalid',
  );
  assert.equal(
    deriveStartupGate(
      snapshot({
        tools: { codeServer: downloading, chromium: readyChromium },
        onboardingComplete: false,
      }),
    ).kind,
    'onboarding',
  );
  assert.equal(
    deriveStartupGate(snapshot({ tools: { codeServer: downloading, chromium: readyChromium } }))
      .kind,
    'tools_provisioning',
  );
});

test('every transient provisioning state gates, and carries tools to the surface', () => {
  for (const status of TRANSIENT) {
    const state = { status, version: '4.135.0' } as const;
    const gate = deriveStartupGate(
      snapshot({ tools: { codeServer: state, chromium: readyChromium } }),
    );
    assert.deepEqual(
      gate,
      { kind: 'tools_provisioning', tools: { codeServer: state, chromium: readyChromium } },
      status,
    );
    assert.equal(isTransientToolState(state), true, status);
  }
});

test('a provisioning failure blocks readiness', () => {
  const state = {
    status: 'failed',
    version: '4.135.0',
    reason: 'download_failed',
    diagnostic: 'ECONNRESET',
  } as const;
  assert.deepEqual(
    deriveStartupGate(snapshot({ tools: { codeServer: state, chromium: readyChromium } })),
    {
      kind: 'tools_provisioning',
      tools: { codeServer: state, chromium: readyChromium },
    },
  );
  assert.equal(isTransientToolState(state), false);
});

test('multi-tool readiness and transient checks handle ready, transient, failed, and one-failed-while-another-moves', () => {
  const ready: ToolState = { status: 'ready', version: '1.0.0' };
  const downloading: ToolState = { status: 'downloading', version: '1.0.0' };
  const failed: ToolState = {
    status: 'failed',
    version: '1.0.0',
    reason: 'download_failed',
    diagnostic: null,
  };

  assert.equal(allToolsReady([ready, ready]), true);
  assert.equal(hasTransientTool([ready, ready]), false);

  assert.equal(allToolsReady([ready, downloading]), false);
  assert.equal(hasTransientTool([ready, downloading]), true);

  assert.equal(allToolsReady([ready, failed]), false);
  assert.equal(hasTransientTool([ready, failed]), false);

  // One tool failed while another is still moving: gate stays closed AND polling continues.
  assert.equal(allToolsReady([failed, downloading]), false);
  assert.equal(hasTransientTool([failed, downloading]), true);
});

test('a provisioned runtime reaches the workspace', () => {
  assert.equal(
    deriveStartupGate(
      snapshot({
        tools: {
          codeServer: { status: 'ready', version: '4.135.0' },
          chromium: readyChromium,
        },
      }),
    ).kind,
    'ready',
  );
});

test('the editor is available only when the runtime says Code Server provisioning finished', () => {
  assert.equal(
    editorAvailable(
      snapshot({
        tools: {
          codeServer: { status: 'ready', version: '4.135.0' },
          chromium: readyChromium,
        },
      }),
    ),
    true,
  );
  for (const status of TRANSIENT) {
    assert.equal(
      editorAvailable(
        snapshot({
          tools: {
            codeServer: { status, version: '4.135.0' },
            chromium: readyChromium,
          },
        }),
      ),
      false,
      status,
    );
  }
  assert.equal(
    editorAvailable(
      snapshot({
        tools: {
          codeServer: {
            status: 'failed',
            version: '4.135.0',
            reason: 'unsupported_platform',
            diagnostic: null,
          },
          chromium: readyChromium,
        },
      }),
    ),
    false,
  );
});
