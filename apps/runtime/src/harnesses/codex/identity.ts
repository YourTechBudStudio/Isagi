import { Effect } from 'effect';

import type { IdentityTracker, ObservedSession } from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { buildIdentityRead, identityChanges } from '../identity-timeline.js';
import { ledgerIncarnation, type Incarnation } from '../incarnation.js';
import type { AgentSessionHarnessJsonlRecord, SessionFolder } from '../ledger.js';
import { nativeValue } from '../native-ref.js';
import { compareTimes } from '../observation/reduce.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';
import type { HarnessObservationRecord } from '../projection.js';
import { lifecycleType } from './interrupts.js';
import { codexRollouts, codexThreadsOf } from './rollouts.js';

export interface CodexStreamCandidate {
  readonly harnessSessionId: string;
  readonly lastStartedAt: string;
  readonly lastStartedSeq: number;
}

export function activeCodexStreamCandidates(
  streams: ReadonlyMap<string, readonly HarnessObservationRecord[]>,
  activeIncarnation: Incarnation | null,
): readonly CodexStreamCandidate[] {
  if (activeIncarnation === null) return [];
  const candidates: CodexStreamCandidate[] = [];
  for (const [harnessSessionId, records] of streams) {
    const starts = records.filter(
      (record) =>
        record.harness === 'codex' &&
        record.nativeEvent === 'SessionStart' &&
        record.incarnation === activeIncarnation,
    );
    const latest = starts.toSorted(compareStartRecords).at(-1);
    if (!latest) continue;
    candidates.push({
      harnessSessionId,
      lastStartedAt: latest.recordedAt,
      lastStartedSeq: latest.seq,
    });
  }
  return candidates.toSorted(compareCandidates);
}

export function selectConfirmedCodexPrimary(input: {
  readonly candidates: readonly CodexStreamCandidate[];
  readonly confirmedHarnessSessionIds: ReadonlySet<string>;
  readonly currentHarnessSessionId: string | null;
}) {
  const latestConfirmed = input.candidates
    .filter((candidate) => input.confirmedHarnessSessionIds.has(candidate.harnessSessionId))
    .at(-1);
  if (latestConfirmed) return latestConfirmed.harnessSessionId;
  if (
    input.currentHarnessSessionId &&
    input.confirmedHarnessSessionIds.has(input.currentHarnessSessionId)
  ) {
    return input.currentHarnessSessionId;
  }
  return null;
}

function compareStartRecords(left: HarnessObservationRecord, right: HarnessObservationRecord) {
  return left.recordedAt.localeCompare(right.recordedAt) || left.seq - right.seq;
}

function compareCandidates(left: CodexStreamCandidate, right: CodexStreamCandidate) {
  return (
    left.lastStartedAt.localeCompare(right.lastStartedAt) ||
    left.lastStartedSeq - right.lastStartedSeq ||
    left.harnessSessionId.localeCompare(right.harnessSessionId)
  );
}

// ---- Harness contract identity tracker (program design §9.3) --------------------------------------------------
// Added beside the observer's candidate helpers above, which phase 03 deletes with `observer.service.ts`.

/**
 * Codex's identity tracker. A `SessionStart` candidate becomes an identity only when its thread's rollout has a
 * `task_started` at or after it, at that `task_started`'s time (deliberately tighter than today: a thread is known
 * only once it took a prompt). A `SessionStart` with `source: "clear"` is a reset. A `SessionStart` for a different
 * thread after the latest identity, with no `task_started` yet, leaves the identity not current.
 */
export function codexIdentityTracker(
  session: ObservedSession,
  folder: SessionFolder,
): IdentityTracker {
  const ledger = hookLedger(folder);
  const rollouts = codexRollouts({ agentSessionId: session.id });
  let unreadable: readonly string[] = [];
  return {
    poll: Effect.gen(function* () {
      const hooks = yield* ledger.poll;
      const native = yield* rollouts.poll(codexThreadsOf(ledger.records()));
      unreadable = [...hooks.unreadable, ...native.unreadable];
      return { changed: hooks.changed || native.changed, unreadable };
    }),
    read: (input) => {
      const starts = codexSessionStarts(ledger.records());
      const confirmation = (start: CodexSessionStart) =>
        rollouts
          .records(start.thread)
          .find(
            (record) =>
              lifecycleType(record.entry) === 'task_started' &&
              compareTimes(record.recordedAt, start.at) >= 0,
          )?.recordedAt ?? null;
      const identities = identityChanges(
        starts
          .flatMap((start) => {
            const at = confirmation(start);
            return at === null ? [] : [{ id: start.thread, at }];
          })
          .toSorted((left, right) => compareTimes(left.at, right.at)),
      );
      return buildIdentityRead({
        legacySeed: input.legacySeed,
        native: identities,
        resets: starts.filter((start) => start.source === 'clear').map((start) => start.at),
        sdk: sdkIdentityEvidence(input.sdk),
        unreadable,
        unresolvedAfter: (latest) => {
          const thread = nativeValue(latest.native);
          // The process that last started or resumed the identity's thread. Null when the identity came from the
          // legacy seed or voice, which write no SessionStart: then any later process counts.
          const anchor = starts.findLast((start) => start.thread === thread) ?? null;
          return starts.some(
            (start) =>
              start.thread !== thread &&
              start.source !== 'clear' &&
              compareTimes(start.at, latest.at) > 0 &&
              // Within the same process a non-clear SessionStart for another thread (a `/side` fork, say) opens no
              // conversation; only a later process starting a different thread instead of resuming leaves the
              // identity unresolved (A §9.1).
              (anchor === null ||
                anchor.incarnation === null ||
                start.incarnation !== anchor.incarnation) &&
              confirmation(start) === null,
          );
        },
      });
    },
  };
}

interface CodexSessionStart {
  readonly thread: string;
  readonly at: string;
  readonly source: string | null;
  /** The process that wrote it; null for an unmarked record, which is never taken to be the same process. */
  readonly incarnation: Incarnation | null;
}

function codexSessionStarts(
  records: readonly AgentSessionHarnessJsonlRecord[],
): readonly CodexSessionStart[] {
  return records
    .filter((record) => record.harness === 'codex' && record.nativeEvent === 'SessionStart')
    .map((record) => {
      const source = (record.event as { readonly source?: unknown } | null)?.source;
      return {
        thread: record.harnessSessionId,
        at: record.recordedAt,
        source: typeof source === 'string' ? source : null,
        incarnation: ledgerIncarnation(record),
      };
    });
}
