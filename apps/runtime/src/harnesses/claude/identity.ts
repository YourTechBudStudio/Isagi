/**
 * Claude's identity tracker (program design §9.2): the one place Claude identity and its currency are decided. Hook
 * records from the first `UserPromptSubmit` onward give the conversation's session ID; a `SessionStart` with
 * `source: "clear"` is a reset. Voice identity comes from the recorded `SessionStarted`.
 */
import { Effect } from 'effect';

import type { IdentityTracker, ObservedSession } from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { buildIdentityRead, identityChanges } from '../identity-timeline.js';
import type { AgentSessionHarnessJsonlRecord, SessionFolder } from '../ledger.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';

export function claudeIdentityTracker(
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
      const records = claudeRecords(ledger.records());
      return buildIdentityRead({
        legacySeed: input.legacySeed,
        native: claudeIdentities(records),
        resets: records.filter(isClaudeReset).map((record) => record.recordedAt),
        sdk: sdkIdentityEvidence(input.sdk),
        unreadable,
      });
    },
  };
}

export function claudeRecords(records: readonly AgentSessionHarnessJsonlRecord[]) {
  return records.filter((record) => record.harness === 'claude');
}

/**
 * Each session ID change from the first prompt onward. `SessionStart` records announce a conversation but never
 * confirm it: after `/clear` the new ID becomes identity only with the next prompt.
 */
export function claudeIdentities(records: readonly AgentSessionHarnessJsonlRecord[]) {
  const first = records.findIndex((record) => record.nativeEvent === 'UserPromptSubmit');
  if (first < 0) return [];
  return identityChanges(
    records
      .slice(first)
      .filter((record) => record.nativeEvent !== 'SessionStart')
      .map((record) => ({ id: record.harnessSessionId, at: record.recordedAt })),
  );
}

export function isClaudeReset(record: AgentSessionHarnessJsonlRecord) {
  return (
    record.nativeEvent === 'SessionStart' &&
    typeof record.event === 'object' &&
    record.event !== null &&
    (record.event as { readonly source?: unknown }).source === 'clear'
  );
}
