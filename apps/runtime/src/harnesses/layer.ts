import { Layer } from 'effect';

import { HarnessControlPlane } from './control-plane/service.js';
import { HarnessCapabilitiesCache } from './drivers/sdk/index.js';
import { HarnessLaunchers } from './launchers.js';
import { AgentSessionArtifacts } from './ledger.js';
import { AgentObservations } from './observation/service.js';

/**
 * The harnesses module's public services. Each service's `layer` wires its own module dependencies; observation's
 * `HarnessObservationTargets` port stays open for the composition root.
 */
export const HarnessesLayer = Layer.mergeAll(
  HarnessControlPlane.layer,
  AgentObservations.layer,
  HarnessLaunchers.layer,
  AgentSessionArtifacts.layer,
  HarnessCapabilitiesCache.layer,
);
