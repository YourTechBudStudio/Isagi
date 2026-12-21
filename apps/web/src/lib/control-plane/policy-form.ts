import {
  agentHarnesses,
  appearanceSettingsDefaults,
  type AgentHarness,
  type AppearanceTheme,
  type ControlPlaneSnapshot,
  type DocsReconciliationResult,
  type HarnessControlPlaneEntry,
  type HarnessInterface,
  type PatchConfigHarnesses,
  type PatchConfigInput,
} from '@isagi/shared/contracts';

// State math for the three-step onboarding flow, pure and tested. Nothing here
// reaches the runtime: the draft lives in the startup stage until Launch, which
// sends it as one `PATCH /api/v1/config`. Two invariants are the subtle part:
// `installIsagiDocs` is false whenever a harness is disabled, and a Rescan never
// overrides a harness the user has already decided about.

export const SUPPORTED_HARNESSES = agentHarnesses;

export type OnboardingStep = 1 | 2 | 3;

/** The track fill each step holds; the boot beats around it run 17 → 42 → … → 88 → 100. */
export const STEP_PROGRESS: Readonly<Record<OnboardingStep, number>> = { 1: 56, 2: 68, 3: 80 };

// The global isagi-docs skill control: one yes/no fanned out to every enabled
// harness on submit.
export type DocsIntent = 'yes' | 'no';

export type HarnessAvailability = HarnessControlPlaneEntry['availability'];

export interface OnboardingDraft {
  readonly theme: AppearanceTheme;
  /** `gui` is Chat UI, `terminal` is Native TUI; resolved per harness on Launch. */
  readonly experience: HarnessInterface;
  readonly enabled: Readonly<Record<AgentHarness, boolean>>;
  /** Harnesses the user toggled explicitly; a Rescan never overrides these. */
  readonly touched: ReadonlySet<AgentHarness>;
  readonly docsIntent: DocsIntent;
}

export interface RescanMergeResult {
  readonly draft: OnboardingDraft;
  /** Harnesses that became `available` in this scan, in roster order. */
  readonly newlyDetected: readonly AgentHarness[];
  /** Whether any `enabled` value flipped. */
  readonly changed: boolean;
}

/**
 * The draft a fresh onboarding session starts from. Chat UI and isagi-docs are always preselected.
 * An upgraded user re-entering onboarding (their `config.yaml` predates a required field) keeps the
 * harnesses they already enabled; a fresh install starts with every detected harness on.
 */
export function onboardingDraft(
  snapshot: ControlPlaneSnapshot,
  initialTheme: AppearanceTheme = appearanceSettingsDefaults.theme,
): OnboardingDraft {
  const configured =
    snapshot.configStatus === 'valid' && snapshot.harnesses.some((entry) => entry.policy.enabled);
  return {
    theme: initialTheme,
    experience: 'gui',
    enabled: draftEnabled((harness) =>
      configured
        ? (entryOf(snapshot, harness)?.policy.enabled ?? false)
        : availabilityOf(snapshot, harness) === 'available',
    ),
    touched: new Set(),
    docsIntent: 'yes',
  };
}

export function setTheme(draft: OnboardingDraft, theme: AppearanceTheme): OnboardingDraft {
  return draft.theme === theme ? draft : { ...draft, theme };
}

export function setExperience(
  draft: OnboardingDraft,
  experience: HarnessInterface,
): OnboardingDraft {
  return draft.experience === experience ? draft : { ...draft, experience };
}

export function setEnabled(
  draft: OnboardingDraft,
  harness: AgentHarness,
  enabled: boolean,
): OnboardingDraft {
  return {
    ...draft,
    enabled: { ...draft.enabled, [harness]: enabled },
    touched: new Set(draft.touched).add(harness),
  };
}

export function setDocsIntent(draft: OnboardingDraft, intent: DocsIntent): OnboardingDraft {
  return draft.docsIntent === intent ? draft : { ...draft, docsIntent: intent };
}

/** Selected harnesses, available or not: every card is selectable. */
export function countEnabledHarnesses(draft: OnboardingDraft): number {
  return SUPPORTED_HARNESSES.filter((harness) => draft.enabled[harness]).length;
}

/**
 * Folds a fresh snapshot from a Rescan into the draft. A harness that turned `available` is switched
 * on unless the user already toggled it; a harness that disappeared is never switched off.
 */
export function mergeRescanSnapshot(
  draft: OnboardingDraft,
  previousAvailability: ReadonlyMap<AgentHarness, HarnessAvailability>,
  nextSnapshot: ControlPlaneSnapshot,
): RescanMergeResult {
  const newlyDetected = nextSnapshot.harnesses
    .filter(
      (entry) =>
        entry.availability === 'available' &&
        previousAvailability.get(entry.harness) !== 'available',
    )
    .map((entry) => entry.harness);
  const switchOn = newlyDetected.filter(
    (harness) => !draft.touched.has(harness) && !draft.enabled[harness],
  );
  if (switchOn.length === 0) return { draft, newlyDetected, changed: false };
  const enabled = { ...draft.enabled };
  for (const harness of switchOn) enabled[harness] = true;
  return { draft: { ...draft, enabled }, newlyDetected, changed: true };
}

/** What a Rescan compares against: each harness's availability before the scan. */
export function availabilityMap(
  snapshot: ControlPlaneSnapshot,
): ReadonlyMap<AgentHarness, HarnessAvailability> {
  return new Map(snapshot.harnesses.map((entry) => [entry.harness, entry.availability]));
}

/**
 * The interface a harness is saved with: Chat UI only where the harness has an SDK driver; every
 * other harness, and every harness under Native TUI, runs in its terminal. The runtime rejects
 * `gui` for a terminal-only harness, so this mirrors its rule rather than deciding it.
 */
export function resolvedInterface(
  draft: OnboardingDraft,
  entry: HarnessControlPlaneEntry | undefined,
): HarnessInterface {
  return draft.experience === 'gui' && entry?.chatUi.supported === true ? 'gui' : 'terminal';
}

/**
 * The single Launch commit: theme and every harness, each with an explicit `enabled`,
 * `installIsagiDocs` and `interface`, so the saved config satisfies the required-fields
 * onboarding check in one write.
 */
export function buildOnboardingPatchInput(
  expectedPolicyRevision: string,
  snapshot: ControlPlaneSnapshot,
  draft: OnboardingDraft,
): PatchConfigInput {
  const harnesses = Object.fromEntries(
    SUPPORTED_HARNESSES.map((harness) => {
      const enabled = draft.enabled[harness];
      return [
        harness,
        {
          enabled,
          // Invariant: Docs is false under a disabled harness.
          installIsagiDocs: enabled && draft.docsIntent === 'yes',
          interface: resolvedInterface(draft, entryOf(snapshot, harness)),
        },
      ] as const;
    }),
  ) as PatchConfigHarnesses;
  return { expectedPolicyRevision, appearance: { theme: draft.theme }, harnesses };
}

// Retry is offered only when at least one harness genuinely failed. `untouched`
// (not requested) cannot be repaired by repeating the reconciliation.
export function docsResultRetryable(result: DocsReconciliationResult): boolean {
  return result.results.some((entry) => entry.action === 'failed');
}

function draftEnabled(
  predicate: (harness: AgentHarness) => boolean,
): Record<AgentHarness, boolean> {
  return Object.fromEntries(
    SUPPORTED_HARNESSES.map((harness) => [harness, predicate(harness)]),
  ) as Record<AgentHarness, boolean>;
}

function entryOf(
  snapshot: ControlPlaneSnapshot,
  harness: AgentHarness,
): HarnessControlPlaneEntry | undefined {
  return snapshot.harnesses.find((entry) => entry.harness === harness);
}

function availabilityOf(snapshot: ControlPlaneSnapshot, harness: AgentHarness) {
  return entryOf(snapshot, harness)?.availability ?? 'missing';
}
