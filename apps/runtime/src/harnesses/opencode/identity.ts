/**
 * OpenCode's identity tracker (program design §4.8), shaped like Pi's: an identity is a root session's
 * `session.execution.started`. There is no reset record: `/new` and tab switches show up as the next root execution
 * with another session ID. A 1.x session's v1 marker seeds `legacySeed`, which 2.x resumes under the same ID (A D-8).
 */
import { Effect } from 'effect';

import type { IdentityTracker, ObservedSession } from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { buildIdentityRead, identityChanges } from '../identity-timeline.js';
import type { SessionFolder } from '../ledger.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';
import { readOpenCodeLedger } from './ledger.js';

export function openCodeIdentityTracker(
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
    read: (input) =>
      buildIdentityRead({
        legacySeed: input.legacySeed,
        // `identityChanges` collapses a parent's wake-up executions into the conversation they continue.
        native: identityChanges(
          readOpenCodeLedger(ledger.records()).executionStarts.map((start) => ({
            id: start.sessionId,
            at: start.at,
          })),
        ),
        resets: [],
        sdk: sdkIdentityEvidence(input.sdk),
        unreadable,
      }),
  };
}
