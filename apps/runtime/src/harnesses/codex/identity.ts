import { Effect } from 'effect';

import type { IdentityTracker, ObservedSession } from '../contract.js';
import { hookLedger } from '../hook-ledger.js';
import { buildIdentityRead, identityChanges } from '../identity-timeline.js';
import { ledgerIncarnation, type Incarnation } from '../incarnation.js';
import type { AgentSessionHarnessJsonlRecord, SessionFolder } from '../ledger.js';
import { nativeValue } from '../native-ref.js';
import { compareTimes } from '../observation/reduce.js';
import { sdkIdentityEvidence } from '../observation/sdk-events.js';
import { lifecycleType } from './interrupts.js';
import { codexRollouts, codexThreadsOf } from './rollouts.js';

/**
 * Codex's identity tracker. A `SessionStart` candidate becomes an identity only when its thread took a prompt
 * (deliberately tighter than today): its rollout has a turn still open when the hook ran (its latest lifecycle
 * record before the hook is a `task_started`), at the hook's time, or else a `task_started` at or after it, at that
 * `task_started`'s time. A `SessionStart` with `source: "clear"` is a reset. A `SessionStart` for a different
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
      const confirmation = (start: CodexSessionStart) => {
        const lifecycle = rollouts
          .records(start.thread)
          .filter((record) => lifecycleType(record.entry) !== null);
        // Codex runs `SessionStart` inside the thread's first turn (observed with 0.172: after that turn's
        // `task_started`), so a turn still open when the hook ran confirms the thread, at the hook's time.
        const before = lifecycle.findLast(
          (record) => compareTimes(record.recordedAt, start.at) < 0,
        );
        if (before !== undefined && lifecycleType(before.entry) === 'task_started') return start.at;
        return (
          lifecycle.find(
            (record) =>
              lifecycleType(record.entry) === 'task_started' &&
              compareTimes(record.recordedAt, start.at) >= 0,
          )?.recordedAt ?? null
        );
      };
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
