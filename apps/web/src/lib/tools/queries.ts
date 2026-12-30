import { Effect } from 'effect';

import type { ToolId } from '@isagi/shared/contracts';

import { controlPlaneQuery } from '../control-plane/queries.js';
import { revalidate } from '../state/policy.js';
import { appRuntime } from '../state/runtime.js';
import { retryToolProvisioning } from '../workspace/runtime-data.js';

/**
 * Re-enters provisioning for one tool and re-reads the control plane on **both**
 * outcomes.
 *
 * A retry can legitimately be refused with `tool_provisioning_busy` when
 * another client already restarted the work — and at that moment the
 * authoritative state is transient, not the failure this client still has
 * cached. Refreshing on both outcomes corrects the cache and restarts polling.
 */
export const makeRetryToolProvisioningAtom = (toolId: ToolId) =>
  appRuntime.fn(() =>
    Effect.uninterruptible(retryToolProvisioning(toolId)).pipe(
      Effect.ensuring(revalidate(controlPlaneQuery)),
    ),
  );
