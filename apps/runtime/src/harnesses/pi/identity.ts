/**
 * Pi's identity tracker (program design §9.5): identities from the extension's `agent_start` records; a recorded
 * `session_start` with `reason: "new"` is a reset, and its new session ID becomes identity only with a later
 * `agent_start`.
 */
import { Effect } from 'effect';

import type { IdentityTracker, ObservedSession } from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { buildIdentityRead, identityChanges } from '../identity-timeline.js';
import type { AgentSessionHarnessJsonlRecord, SessionFolder } from '../ledger.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';

export function piIdentityTracker(
  _session: ObservedSession,
  folder: SessionFolder,
): IdentityTracker {
  const ledger = hookLedger(folder);
  let unreadable: readonly string[] = [];
  return {
    poll: ledger.poll.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          unreadable = result.unreadable;
        }),
      ),
    ),
    read: (input) => {
      const records = ledger.records().filter((record) => record.harness === 'pi');
      return buildIdentityRead({
        legacySeed: input.legacySeed,
        native: identityChanges(
          records
            .filter((record) => record.nativeEvent === 'agent_start')
            .map((record) => ({ id: record.harnessSessionId, at: record.recordedAt })),
        ),
        resets: records.filter(isPiReset).map((record) => record.recordedAt),
        sdk: sdkIdentityEvidence(input.sdk),
        unreadable,
      });
    },
  };
}

export function isPiReset(record: AgentSessionHarnessJsonlRecord) {
  return (
    record.nativeEvent === 'session_start' &&
    typeof record.event === 'object' &&
    record.event !== null &&
    (record.event as { readonly reason?: unknown }).reason === 'new'
  );
}
