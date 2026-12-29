import { useAtomValue } from '@effect/atom-react';
import { Option } from 'effect';
import { AsyncResult } from 'effect/reactivity';
import { useEffect, useLayoutEffect, useMemo, useRef } from 'react';

import type { AgentHarness, CompactionEntryWire } from '@isagi/shared/contracts';

import { isCompactionNotice } from '../../lib/chat/compaction-run.js';
import { compactionAnnouncement } from '../../lib/chat/compaction.js';
import type { ChatSession, ChatState } from '../../lib/chat/reducer.js';
import type { ChatSnapshot } from '../../lib/chat/snapshots.js';
import { useQuotaClock } from '../../lib/quotas/clock.js';
import {
  quotasAtom,
  quotaView,
  refreshQuotas,
  useQuotaRefreshes,
} from '../../lib/quotas/queries.js';
import { useAppRun } from '../../lib/state/registry.js';
import { CommandPeek, type PeekContent, type PeekUsage } from './CommandPeek.js';
import type { Peek } from './usePeek.js';

/** Which harnesses report plan limits is the runtime's fact: a loaded list without this one means no. */
function useUsage(harness: AgentHarness, session: ChatSession | null): PeekUsage {
  const result = useAtomValue(quotasAtom);
  const refreshing = useQuotaRefreshes();
  const now = useQuotaClock();
  const read = Option.getOrUndefined(AsyncResult.value(result));
  const snapshot = read?.harnesses.find((candidate) => candidate.harness === harness);
  if (read === undefined && AsyncResult.isFailure(result) && !refreshing.has(harness)) {
    return { kind: 'failed' };
  }
  if (read !== undefined && snapshot === undefined) {
    return {
      kind: 'session',
      costUsd: session?.sessionCostUsd ?? null,
      tokens: session?.sessionTokens ?? null,
      cacheHitRate: session?.cacheHitRate ?? null,
    };
  }
  return { kind: 'quota', view: quotaView(harness, snapshot, refreshing.has(harness), now), now };
}

/** Connects a pane's peek to its chat, the account quotas and the composer. */
export function GuiPeek({
  peek,
  chat,
  harness,
  harnessName,
  hasConversation,
  escInterrupts,
  onCompact,
  onKeep,
  onFocusComposer,
}: {
  readonly peek: Peek;
  readonly chat: ChatState;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  readonly hasConversation: boolean;
  readonly escInterrupts: boolean;
  readonly onCompact: () => void;
  readonly onKeep: (snapshot: ChatSnapshot) => void;
  readonly onFocusComposer: () => void;
}) {
  const { session, compactionRun: run } = chat;
  const usage = useUsage(harness, session);
  const runEffect = useAppRun();
  const dockRef = useRef<HTMLDivElement>(null);
  const { panel, visible, starting, closeView } = peek;

  // `Compact now` can end without a run ever starting; the chat then says why, so the panel goes.
  const notices = chat.extras.filter(
    ({ extra }) => extra.kind === 'notice' && isCompactionNotice(extra.code),
  ).length;
  const seenNotices = useRef(notices);
  useEffect(() => {
    if (notices > seenNotices.current && starting) closeView();
    seenNotices.current = notices;
  }, [notices, starting, closeView]);

  // Whatever closes or covers the panel, a focus inside it goes back to typing.
  const hadFocus = useRef(false);
  useLayoutEffect(() => {
    if (visible || !hadFocus.current) return;
    hadFocus.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body || dockRef.current?.contains(active)) {
      onFocusComposer();
    }
  }, [visible, onFocusComposer]);

  const entry =
    run?.phase === 'finished'
      ? (session?.history.find(
          (item): item is CompactionEntryWire =>
            item._tag === 'compaction' && item.id === run.entryId,
        ) ?? null)
      : null;
  // Said once per phase: sizes that arrive later must not read the result out again.
  const phase = run === null ? null : run.phase === 'finished' ? run.entryId : 'running';
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const announcement = useMemo(() => compactionAnnouncement(run, entry), [phase]);
  const content: PeekContent | null =
    panel === null
      ? null
      : panel.kind === 'compact'
        ? { kind: 'compact', run: panel.run, entry, escInterrupts }
        : panel.kind === 'usage'
          ? {
              kind: 'usage',
              usage,
              onRefresh: () => {
                // A failed refresh leaves the stored read in place; the panel says what it shows.
                runEffect(refreshQuotas(harness)).catch(() => undefined);
              },
            }
          : {
              kind: 'context',
              compact:
                hasConversation &&
                (run === null || run.phase === 'finished') &&
                session?.capabilities.compact?.supported === true
                  ? {
                      starting,
                      onCompact: () => {
                        // The button goes with this content, so typing gets the focus back.
                        onFocusComposer();
                        onCompact();
                      },
                    }
                  : null,
            };

  return (
    <>
      <span className="sr-only" role="status">
        {announcement}
      </span>
      <div
        ref={dockRef}
        className="peek-dock"
        onFocus={() => {
          hadFocus.current = true;
        }}
        onBlur={(event) => {
          // Losing focus to nothing is what closing looks like; moving elsewhere is the user.
          if (event.relatedTarget !== null) {
            hadFocus.current = event.currentTarget.contains(event.relatedTarget as Node);
          }
        }}
      >
        <CommandPeek
          content={content}
          covered={panel !== null && !visible}
          harness={harness}
          harnessName={harnessName}
          context={session?.context ?? null}
          onKeep={onKeep}
        />
      </div>
    </>
  );
}
