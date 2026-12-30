import type {
  AgentHarness,
  ControlPlaneSnapshot,
  HarnessLaunchProjection,
  ToolState,
  ToolsState,
} from '@isagi/shared/contracts';

// The runtime owns launchability (see `harnessLaunchDecision` on the runtime and
// ADR 0008): the snapshot carries a per-harness `launch` projection, and the web
// only reads it. Nothing here re-derives the onboarding/config/policy/inventory
// ladder — that would drift from what the runtime actually enforces.

export function harnessLaunch(
  snapshot: ControlPlaneSnapshot,
  harness: AgentHarness,
): HarnessLaunchProjection {
  const entry = snapshot.harnesses.find((candidate) => candidate.harness === harness);
  // The runtime always projects every supported harness; an absent entry could
  // only be an unknown harness, which is never launchable.
  const fallback: HarnessLaunchProjection = { status: 'blocked', reason: 'harness_missing' };
  return entry?.launch ?? fallback;
}

export function launchableHarnesses(snapshot: ControlPlaneSnapshot): readonly AgentHarness[] {
  return snapshot.harnesses
    .filter((entry) => entry.launch.status === 'launchable')
    .map((entry) => entry.harness);
}

// The single snapshot-derived routing decision for the startup gate. The gate
// component layers the query lifecycle (connecting / unreachable) on top of this;
// everything below is a pure function of the snapshot so it can be tested directly.
export type StartupGate =
  | { readonly kind: 'inventory_pending' }
  | { readonly kind: 'config_invalid'; readonly diagnostic: string | null }
  | { readonly kind: 'onboarding' }
  | { readonly kind: 'tools_provisioning'; readonly tools: ToolsState }
  | { readonly kind: 'ready' };

/** The four states the gate polls on; every other state is settled. */
export function isTransientToolState(state: ToolState): boolean {
  return (
    state.status === 'checking' ||
    state.status === 'downloading' ||
    state.status === 'verifying' ||
    state.status === 'extracting'
  );
}

/** True when every tool in the set is ready. Generic over any tool list so multi-tool logic is directly testable. */
export function allToolsReady(states: readonly ToolState[]): boolean {
  return states.every((state) => state.status === 'ready');
}

/** True when at least one tool in the set is still moving (transient). */
export function hasTransientTool(states: readonly ToolState[]): boolean {
  return states.some(isTransientToolState);
}

/**
 * Provisioning is the **last** beat, after onboarding. Ordering the long
 * download earlier would forfeit the first-run user's chance to complete harness
 * setup while it runs.
 *
 * Every runtime provisions its required tools, so any non-ready tool blocks
 * readiness rather than degrading quietly.
 */
export function deriveStartupGate(snapshot: ControlPlaneSnapshot): StartupGate {
  if (snapshot.inventory.status === 'pending') return { kind: 'inventory_pending' };
  if (snapshot.configStatus === 'invalid')
    return { kind: 'config_invalid', diagnostic: snapshot.configDiagnostic };
  if (!snapshot.onboardingComplete) return { kind: 'onboarding' };
  if (!allToolsReady(Object.values(snapshot.tools)))
    return { kind: 'tools_provisioning', tools: snapshot.tools };
  return { kind: 'ready' };
}

/**
 * "Supported local worktree" resolves to exactly this (D13): the runtime says
 * Code Server is available. No locality is re-derived here. Every runtime now
 * provisions, so availability no longer implies co-location: a remote runtime
 * can report `ready` for an editor the desktop cannot frame, a known limitation
 * that #64 owns.
 */
export function editorAvailable(snapshot: ControlPlaneSnapshot): boolean {
  return snapshot.tools.codeServer.status === 'ready';
}
