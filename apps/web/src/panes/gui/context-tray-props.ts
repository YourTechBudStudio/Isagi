import type { SessionContextUsageWire } from '@isagi/shared/contracts';

import { peekCopy } from '../../copy/index.js';
import { trayParts, trayTiles } from '../../lib/chat/context-tray.js';
import { contextSummary } from '../../lib/chat/snapshots.js';
import type { ContextTrayProps } from './ContextTray.js';

/** The tray for a live reading; empty when the harness has not reported a size. */
export function contextTrayProps(context: SessionContextUsageWire | null): ContextTrayProps {
  const summary = contextSummary(context);
  if (summary === null) return { tiles: [], label: peekCopy.context.trayUnknown };
  const mark =
    context === null || context.autoCompactAtTokens === null
      ? null
      : Math.min(1, context.autoCompactAtTokens / summary.maxTokens);
  return {
    tiles: trayTiles(
      summary.usedTokens,
      trayParts(summary.usedTokens, summary.groups),
      summary.maxTokens,
    ),
    label: peekCopy.context.tray(summary.used, summary.max),
    motion: 'enter',
    autoCompact: mark,
    autoCompactTitle:
      mark === null ? undefined : peekCopy.context.autoCompact(Math.round(mark * 100)),
  };
}
