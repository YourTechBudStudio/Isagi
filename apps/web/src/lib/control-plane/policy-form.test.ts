import assert from 'node:assert/strict';
import test from 'node:test';

import type {
  AgentHarness,
  ControlPlaneSnapshot,
  DocsReconciliationAction,
  DocsReconciliationResult,
  HarnessPolicy,
} from '@isagi/shared/contracts';

import {
  availabilityMap,
  buildOnboardingPatchInput,
  countEnabledHarnesses,
  docsResultRetryable,
  mergeRescanSnapshot,
  onboardingDraft,
  setDocsIntent,
  setEnabled,
  setExperience,
  setTheme,
  SUPPORTED_HARNESSES,
} from './policy-form.js';

type Entry = { enabled: boolean; installIsagiDocs: boolean };

function policy(entries: Partial<Record<AgentHarness, Partial<Entry>>>): HarnessPolicy {
  const base: Entry = { enabled: false, installIsagiDocs: false };
  return {
    pi: { ...base, ...entries.pi },
    opencode: { ...base, ...entries.opencode },
    claude: { ...base, ...entries.claude },
    codex: { ...base, ...entries.codex },
    antigravity: { ...base, ...entries.antigravity },
  };
}

function snapshotWith(
  policyValue: HarnessPolicy,
  availability: Partial<
    Record<AgentHarness, ControlPlaneSnapshot['harnesses'][number]['availability']>
  > = {},
  options: {
    readonly configStatus?: ControlPlaneSnapshot['configStatus'];
    readonly terminalOnly?: readonly AgentHarness[];
  } = {},
): ControlPlaneSnapshot {
  return {
    onboardingComplete: false,
    configStatus: options.configStatus ?? 'valid',
    configDiagnostic: null,
    policyRevision: 'rev',
    inventory: {
      status: 'ready',
      generation: 1,
      environment: 'trusted',
    },
    harnesses: SUPPORTED_HARNESSES.map((harness) => ({
      harness,
      availability: availability[harness] ?? 'available',
      policy: policyValue[harness],
      interface: 'terminal' as const,
      chatUi: options.terminalOnly?.includes(harness)
        ? { supported: false, protocolLabel: null }
        : { supported: true, protocolLabel: 'SDK' },
      launch: policyValue[harness].enabled
        ? { status: 'launchable' }
        : { status: 'blocked', reason: 'harness_disabled' },
    })),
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
  };
}

const fresh = (
  availability: Partial<
    Record<AgentHarness, ControlPlaneSnapshot['harnesses'][number]['availability']>
  >,
  options: { readonly terminalOnly?: readonly AgentHarness[] } = {},
) => snapshotWith(policy({}), availability, { configStatus: 'missing', ...options });

test('a fresh install enables detected harnesses and preselects Chat UI and Docs', () => {
  const draft = onboardingDraft(
    fresh({
      pi: 'available',
      opencode: 'missing',
      claude: 'incompatible',
      codex: 'available',
      antigravity: 'unavailable',
    }),
    'light',
  );
  assert.deepEqual(draft.enabled, {
    pi: true,
    opencode: false,
    claude: false,
    codex: true,
    antigravity: false,
  });
  assert.equal(draft.theme, 'light');
  assert.equal(draft.experience, 'gui');
  assert.equal(draft.docsIntent, 'yes');
  assert.equal(draft.touched.size, 0);
});

test('the theme defaults when the document carries none', () => {
  assert.equal(onboardingDraft(fresh({})).theme, 'light');
});

test('an upgraded user keeps the harnesses they already enabled, whatever was detected', () => {
  const draft = onboardingDraft(
    snapshotWith(policy({ codex: { enabled: true } }), { claude: 'available', codex: 'missing' }),
  );
  assert.equal(draft.enabled.codex, true, 'kept although not detected');
  assert.equal(draft.enabled.claude, false, 'not switched on although detected');
  assert.equal(draft.experience, 'gui', 'Chat UI is preselected for upgraded users too');
});

test('a valid config with nothing enabled falls back to detection', () => {
  const draft = onboardingDraft(snapshotWith(policy({}), { claude: 'available', pi: 'missing' }));
  assert.equal(draft.enabled.claude, true);
  assert.equal(draft.enabled.pi, false);
});

test('setEnabled records the harness as touched; the other setters do not', () => {
  let draft = onboardingDraft(fresh({}));
  draft = setTheme(setExperience(setDocsIntent(draft, 'no'), 'terminal'), 'light');
  assert.equal(draft.touched.size, 0);
  const toggled = setEnabled(draft, 'pi', true);
  assert.deepEqual([...toggled.touched], ['pi']);
  assert.equal(draft.touched.size, 0, 'the previous draft is not mutated');
});

test('countEnabledHarnesses counts selected harnesses whether available or not', () => {
  let draft = onboardingDraft(fresh({ claude: 'available', pi: 'missing' }));
  assert.equal(countEnabledHarnesses(draft), 4);
  draft = setEnabled(setEnabled(draft, 'claude', false), 'codex', false);
  draft = setEnabled(setEnabled(draft, 'opencode', false), 'antigravity', false);
  assert.equal(countEnabledHarnesses(draft), 0);
  assert.equal(countEnabledHarnesses(setEnabled(draft, 'pi', true)), 1, 'a missing harness counts');
});

test('a Rescan switches on newly detected harnesses the user has not touched', () => {
  const before = fresh({ pi: 'missing', opencode: 'missing', codex: 'missing' });
  // The user switched OpenCode on and back off: their decision stands.
  let draft = setEnabled(setEnabled(onboardingDraft(before), 'opencode', true), 'opencode', false);
  const after = fresh({ pi: 'available', opencode: 'available', codex: 'missing' });
  const merged = mergeRescanSnapshot(draft, availabilityMap(before), after);
  assert.deepEqual(merged.newlyDetected, ['opencode', 'pi']);
  assert.equal(merged.changed, true);
  assert.equal(merged.draft.enabled.pi, true);
  assert.equal(merged.draft.enabled.opencode, false);
  draft = merged.draft;
  const again = mergeRescanSnapshot(draft, availabilityMap(after), after);
  assert.equal(again.changed, false, 'an unchanged roster is up to date');
  assert.equal(again.draft, draft);
});

test('a Rescan never switches off a harness that disappeared', () => {
  const before = fresh({ claude: 'available' });
  const draft = onboardingDraft(before);
  const merged = mergeRescanSnapshot(draft, availabilityMap(before), fresh({ claude: 'missing' }));
  assert.equal(merged.draft.enabled.claude, true);
  assert.equal(merged.changed, false);
});

test('the Launch patch carries the theme and every harness with explicit fields', () => {
  const snapshot = fresh(
    { pi: 'available', opencode: 'missing', claude: 'available', codex: 'missing' },
    { terminalOnly: ['pi'] },
  );
  const draft = setTheme(onboardingDraft(snapshot), 'light');
  const input = buildOnboardingPatchInput('rev-7', snapshot, draft);
  assert.equal(input.expectedPolicyRevision, 'rev-7');
  assert.deepEqual(input.appearance, { theme: 'light' });
  assert.deepEqual(Object.keys(input.harnesses ?? {}).sort(), [...SUPPORTED_HARNESSES].sort());
  assert.deepEqual(input.harnesses?.claude, {
    enabled: true,
    installIsagiDocs: true,
    interface: 'gui',
  });
  assert.deepEqual(
    input.harnesses?.pi,
    { enabled: true, installIsagiDocs: true, interface: 'terminal' },
    'a terminal-only harness falls back to its terminal under Chat UI',
  );
  assert.deepEqual(input.harnesses?.opencode, {
    enabled: false,
    installIsagiDocs: false,
    interface: 'gui',
  });
});

test('Native TUI saves every harness as terminal', () => {
  const snapshot = fresh({ claude: 'available' });
  const input = buildOnboardingPatchInput(
    'rev',
    snapshot,
    setExperience(onboardingDraft(snapshot), 'terminal'),
  );
  for (const harness of SUPPORTED_HARNESSES) {
    assert.equal(input.harnesses?.[harness]?.interface, 'terminal', harness);
  }
});

test('a no intent clears Docs on every harness, enabled or not', () => {
  const snapshot = fresh({ claude: 'available' });
  const input = buildOnboardingPatchInput(
    'rev',
    snapshot,
    setDocsIntent(onboardingDraft(snapshot), 'no'),
  );
  for (const harness of SUPPORTED_HARNESSES) {
    assert.equal(input.harnesses?.[harness]?.installIsagiDocs, false, harness);
  }
});

function reconciliation(actions: readonly DocsReconciliationAction[]): DocsReconciliationResult {
  return {
    outcome: 'partially_failed',
    policyRevision: 'rev',
    inventoryGeneration: 1,
    fingerprint: 'fp',
    results: actions.map((action, index) => ({
      harness: SUPPORTED_HARNESSES[index % SUPPORTED_HARNESSES.length]!,
      availability: 'available',
      action,
      reason: null,
      destination: null,
      diagnostic: null,
    })),
  };
}

test('docsResultRetryable is true only when at least one harness failed', () => {
  assert.equal(docsResultRetryable(reconciliation(['failed', 'installed'])), true);
  assert.equal(docsResultRetryable(reconciliation(['untouched', 'unchanged'])), false);
  assert.equal(docsResultRetryable(reconciliation(['installed', 'replaced'])), false);
});
