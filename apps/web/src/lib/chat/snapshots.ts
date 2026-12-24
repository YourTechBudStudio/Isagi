/**
 * What "Keep in chat" copies into the transcript. Every value, tone and sentence is stored as shown,
 * so neither newer readings nor the clock can change a kept card. Client-only: a reload drops them.
 */
import type { ContextGroupWire, SessionContextUsageWire } from '@isagi/shared/contracts';

import { peekCopy } from '../../copy/chat.js';
import { formatQuotaMoment, quotasCopy } from '../../copy/quotas.js';
import type { QuotaReadingView } from '../quotas/queries.js';
import { mostAtRisk, type QuotaWindowView } from '../quotas/window-view.js';
import { formatContextSize } from './compaction.js';
import { formatClock, formatTokens, formatWindowShare } from './format.js';

export type ChatSnapshot =
  | {
      readonly kind: 'context';
      /** When it was kept. */
      readonly at: number;
      /** When its numbers were true, as shown. */
      readonly asOf: string;
      readonly usedTokens: number;
      readonly maxTokens: number;
      readonly groups: readonly ContextGroupWire[] | null;
      readonly headline: string;
      readonly detail: string;
    }
  | {
      readonly kind: 'usage';
      readonly at: number;
      /** The probe's own time, which can be well before it was kept. */
      readonly asOf: string;
      /** Probes were failing when it was kept, so its numbers were already old. */
      readonly stale: boolean;
      readonly windows: readonly QuotaWindowView[];
      readonly headline: string;
      readonly detail: string;
    };

/** What `/context` says about a reading; `null` before the harness has reported a size. */
export function contextSummary(context: SessionContextUsageWire | null) {
  if (context === null || context.usedTokens === null || context.maxTokens <= 0) return null;
  const used = formatContextSize({ tokens: context.usedTokens, estimated: context.estimated });
  const max = formatTokens(context.maxTokens);
  const percent = formatWindowShare(context.usedTokens, context.maxTokens);
  return {
    usedTokens: context.usedTokens,
    maxTokens: context.maxTokens,
    groups: context.groups?.items ?? null,
    used,
    max,
    percent,
    usedShare: peekCopy.context.usedShare(percent),
    windowLine: peekCopy.context.window(max),
  };
}

export function contextSnapshot(
  context: SessionContextUsageWire | null,
  at: number,
): ChatSnapshot | null {
  const summary = contextSummary(context);
  if (summary === null) return null;
  return {
    kind: 'context',
    at,
    asOf: formatClock(at),
    usedTokens: summary.usedTokens,
    maxTokens: summary.maxTokens,
    groups: summary.groups,
    headline: `${summary.used} ${summary.usedShare}`,
    detail: `${peekCopy.context.command} · ${summary.windowLine}`,
  };
}

/** Every window of a reading, named with its pool when there are several. */
export function namedWindows(view: QuotaReadingView): readonly QuotaWindowView[] {
  return view.groups.flatMap((group) =>
    group.windows.map((window) =>
      group.label === null
        ? window
        : {
            ...window,
            id: `${group.id}:${window.id}`,
            label: quotasCopy.windowIn(group.label, window.label),
          },
    ),
  );
}

export function usageSnapshot(view: QuotaReadingView, at: number): ChatSnapshot | null {
  const windows = namedWindows(view);
  const worst = mostAtRisk(windows);
  if (worst === null) return null;
  return {
    kind: 'usage',
    at,
    asOf: formatQuotaMoment(Date.parse(view.snapshot.fetchedAt), at),
    stale: view.state === 'stale',
    windows,
    headline:
      worst.runsOutAt !== null
        ? quotasCopy.headline.runsOut(worst.label, worst.runsOutAt)
        : worst.sentence === null
          ? quotasCopy.headline.used(worst.label, worst.displayPercent)
          : windows.length > 1
            ? quotasCopy.headline.named(worst.label, worst.sentence)
            : worst.sentence,
    detail: [
      peekCopy.usage.command,
      ...windows.map((window) => `${window.label} ${window.displayPercent}%`),
    ].join(' · '),
  };
}
