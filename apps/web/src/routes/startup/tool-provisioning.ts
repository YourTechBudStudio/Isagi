import type { ToolState } from '@isagi/shared/contracts';

import { toolProvisioningCopy } from '../../copy/index.js';

export interface ToolProvisioningStep {
  readonly id: string;
  readonly label: string;
  readonly state: ToolState;
  readonly statusText: string | null;
  readonly failureTitle: string | null;
  readonly failureBody: string | null;
  readonly retryable: boolean;
  readonly retrying: boolean;
  /**
   * A retry whose *request* failed. The projection above still describes the
   * download; without this line the button would appear to do nothing when the
   * connection drops or the runtime refuses (ADR 0004).
   */
  readonly retryError: string | null;
  readonly onRetry: () => void;
}

type MovingPhase = Exclude<ToolState['status'], 'ready' | 'failed'>;

/** Earliest first. A record, so a phase added to the contract fails to compile until it is placed. */
const PHASE_ORDER = {
  checking: 0,
  downloading: 1,
  verifying: 2,
  extracting: 3,
} satisfies Record<MovingPhase, number>;

const PHASES = (Object.keys(PHASE_ORDER) as MovingPhase[]).sort(
  (a, b) => PHASE_ORDER[a] - PHASE_ORDER[b],
);

export function hasFailedStep(steps: readonly ToolProvisioningStep[]): boolean {
  return steps.some((step) => step.state.status === 'failed');
}

/**
 * The single status line for every tool still moving: the shared line when all tools are in the
 * same phase, otherwise the line of the one furthest behind. `null` when nothing is moving.
 */
export function provisioningStatus(steps: readonly ToolProvisioningStep[]): string | null {
  for (const phase of PHASES) {
    const inPhase = steps.filter((step) => step.state.status === phase);
    if (inPhase.length === 0) continue;
    return inPhase.length > 1 && inPhase.length === steps.length
      ? toolProvisioningCopy.together[phase]
      : inPhase[0]!.statusText;
  }
  return null;
}

/** Says why this is slow, but only once something is really being fetched: a check is instant. */
export function provisioningAside(steps: readonly ToolProvisioningStep[]): string | null {
  return !hasFailedStep(steps) && steps.some((step) => step.state.status === 'downloading')
    ? toolProvisioningCopy.aside
    : null;
}
