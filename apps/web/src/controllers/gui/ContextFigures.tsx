import type { SessionContextUsageWire } from '@isagi/shared/contracts';

import { peekCopy } from '../../copy/index.js';
import { formatContextSize } from '../../lib/chat/compaction.js';
import { trayParts, type TrayKind, type TrayPart } from '../../lib/chat/context-tray.js';
import { formatWindowShare } from '../../lib/chat/format.js';
import { contextSummary } from '../../lib/chat/snapshots.js';

/**
 * What is used and what fills it, in tokens and as shares of the window, shared by the `/context` panel and the context
 * ring's popover. Pointing at a legend row lights its tiles.
 */
export function ContextFigures({
  context,
  onHighlight,
}: {
  readonly context: SessionContextUsageWire | null;
  readonly onHighlight: (kind: TrayKind | null) => void;
}) {
  const summary = contextSummary(context);
  if (summary === null) return <p className="peek-why">{peekCopy.context.unknown}</p>;
  return (
    <>
      <div className="peek-big">
        {summary.used} <span>{summary.usedShare}</span>
      </div>
      <div className="peek-mono">{summary.windowLine}</div>
      <Legend
        parts={trayParts(summary.usedTokens, summary.groups)}
        windowTokens={summary.maxTokens}
        estimated={context?.groups?.estimated ?? context?.estimated ?? false}
        onHighlight={onHighlight}
      />
    </>
  );
}

function Legend({
  parts,
  windowTokens,
  estimated,
  onHighlight,
}: {
  readonly parts: readonly TrayPart[];
  readonly windowTokens: number;
  readonly estimated: boolean;
  readonly onHighlight: (kind: TrayKind | null) => void;
}) {
  return (
    <div className="peek-legend">
      {parts.map((part, index) => (
        <button
          key={`${part.kind}:${index}`}
          type="button"
          onMouseEnter={() => onHighlight(part.kind)}
          onMouseLeave={() => onHighlight(null)}
          onFocus={() => onHighlight(part.kind)}
          onBlur={() => onHighlight(null)}
        >
          <i data-kind={part.kind} />
          {peekCopy.context.groups[part.kind]}
          <span>{formatContextSize({ tokens: part.tokens, estimated })}</span>
          <span>{formatWindowShare(part.tokens, windowTokens)}</span>
        </button>
      ))}
    </div>
  );
}
