import assert from 'node:assert/strict';
import test from 'node:test';

import { agentHarnesses, type AgentHarness } from '@isagi/shared/contracts';

import type { RuntimeHarnessPolicyState } from '../../runtime-config/index.js';
import type { HostInventoryState } from '../inventory/types.js';
import { harnessLaunchDecision } from './launch-decision.js';

const enabled = { enabled: true, installIsagiDocs: false };
const available = { _tag: 'Available', command: 'agent', version: '1.0.0' } as const;

// Every known harness enabled and detected: only availability can refuse a launch here.
const policy: RuntimeHarnessPolicyState = {
  status: 'valid',
  onboardingComplete: true,
  policy: Object.fromEntries(agentHarnesses.map((harness) => [harness, enabled])) as Record<
    AgentHarness,
    typeof enabled
  >,
  interfaces: Object.fromEntries(agentHarnesses.map((harness) => [harness, 'terminal'])) as Record<
    AgentHarness,
    'terminal'
  >,
  options: Object.fromEntries(agentHarnesses.map((harness) => [harness, {}])) as Record<
    AgentHarness,
    Record<string, string>
  >,
  revision: 'r1',
  diagnostic: null,
};
const inventory: HostInventoryState = {
  _tag: 'Ready',
  generation: 1,
  refreshedAt: '2026-12-03T00:00:00.000Z',
  inventory: {
    environment: { _tag: 'Available', values: { HOME: '/home/test' } },
    harnesses: {
      pi: available,
      opencode: available,
      claude: available,
      codex: available,
      antigravity: available,
    },
  },
};

test('an implemented, enabled, detected harness is launchable', () => {
  assert.deepEqual(harnessLaunchDecision(policy, inventory, 'pi'), { status: 'launchable' });
});

test('Antigravity is launchable when it is enabled and detected', () => {
  assert.deepEqual(harnessLaunchDecision(policy, inventory, 'antigravity'), {
    status: 'launchable',
  });
});

test('OpenCode is launchable when it is enabled and detected', () => {
  assert.deepEqual(harnessLaunchDecision(policy, inventory, 'opencode'), {
    status: 'launchable',
  });
});

test('valid harnesses with onboardingComplete false is refused as onboarding_incomplete', () => {
  assert.deepEqual(
    harnessLaunchDecision(
      { ...policy, status: 'valid', onboardingComplete: false },
      inventory,
      'claude',
    ),
    { status: 'blocked', reason: 'onboarding_incomplete', diagnostic: null },
  );
});

test('a harness ID this runtime does not know is refused as unavailable, not a defect', () => {
  // A newer client or workflow can name a harness this runtime's policy has no entry for.
  for (const unknown of ['gemini', 'toString'] as unknown as readonly AgentHarness[]) {
    assert.deepEqual(
      harnessLaunchDecision(policy, inventory, unknown),
      { status: 'blocked', reason: 'harness_unavailable', diagnostic: null },
      unknown,
    );
  }
});
