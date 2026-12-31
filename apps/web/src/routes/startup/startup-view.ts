import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';

import {
  toolIds,
  type ControlPlaneSnapshot,
  type ToolId,
  type ToolState,
} from '@isagi/shared/contracts';

import { toolProvisioningCopy, type ToolCopyEntry } from '../../copy/index.js';
import { deriveStartupGate } from '../../lib/control-plane/launchability.js';
import { mutationError, queryError } from '../../lib/state/result.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import type { BootView } from './StartupSurfaces.js';
import type { ToolProvisioningStep } from './ToolProvisioningNotice.js';

export function buildToolProvisioningSteps<Id extends string>(input: {
  readonly ids: readonly Id[];
  readonly states: Readonly<Record<Id, ToolState>>;
  readonly copyByTool: Readonly<Record<Id, ToolCopyEntry>>;
  readonly retries: Readonly<Record<Id, AsyncResult.AsyncResult<unknown, unknown>>>;
  readonly onRetry: (toolId: Id) => void;
}): readonly ToolProvisioningStep[] {
  return input.ids.map((id) => {
    const state = input.states[id];
    const copy = input.copyByTool[id];
    const retry = input.retries[id];
    const retryError = mutationError(retry);
    return {
      id,
      label: copy.label,
      state,
      statusText:
        state.status === 'ready' || state.status === 'failed' ? null : copy.status[state.status],
      failureTitle: state.status === 'failed' ? copy.failure.title[state.reason] : null,
      failureBody: state.status === 'failed' ? copy.failure.body[state.reason] : null,
      retryable: state.status === 'failed' ? toolProvisioningCopy.retryable[state.reason] : false,
      retrying: retry.waiting,
      retryError: retryError === null ? null : formatRuntimeError(retryError),
      onRetry: () => input.onRetry(id),
    };
  });
}

/**
 * The boot surface the gate shows for the control-plane read, before onboarding and readiness are
 * considered: `null` means the gate is open (`ready`) or onboarding owns the screen.
 */
export function startupBootView(input: {
  readonly controlPlane: AsyncResult.AsyncResult<ControlPlaneSnapshot, unknown>;
  readonly retryProvisioning: Readonly<Record<ToolId, AsyncResult.AsyncResult<unknown, unknown>>>;
  readonly onRetry: () => void;
  readonly onRetryProvisioning: (toolId: ToolId) => void;
}): BootView | null {
  const snapshot = Option.getOrUndefined(AsyncResult.value(input.controlPlane));
  if (!snapshot) {
    return input.controlPlane._tag === 'Initial'
      ? { kind: 'connecting' }
      : {
          kind: 'runtime_unreachable',
          error: formatRuntimeError(queryError(input.controlPlane)),
          retrying: input.controlPlane.waiting,
          onRetry: input.onRetry,
        };
  }
  const gate = deriveStartupGate(snapshot);
  if (gate.kind === 'inventory_pending') return { kind: 'environment_pending' };
  if (gate.kind === 'config_invalid')
    return { kind: 'config_invalid', diagnostic: gate.diagnostic };
  if (gate.kind === 'tools_provisioning') {
    return {
      kind: 'tools_provisioning',
      steps: buildToolProvisioningSteps({
        ids: toolIds,
        states: gate.tools,
        copyByTool: toolProvisioningCopy.byTool,
        retries: input.retryProvisioning,
        onRetry: input.onRetryProvisioning,
      }),
    };
  }
  return null; // 'ready', or 'onboarding' (the gate handles that branch first).
}
