import { useLayoutEffect, useRef } from 'react';

import { QuotaTape } from '../../components/QuotaWindow.js';
import { peekCopy } from '../../copy/index.js';
import { trayParts, trayTiles } from '../../lib/chat/context-tray.js';
import type { ChatSnapshot } from '../../lib/chat/snapshots.js';
import { ContextTray } from './ContextTray.js';

/**
 * A `/context` or `/usage` reading the user kept. It lands at the transcript's end, often below the
 * fold, and the transcript only follows the runtime's own events, so it brings itself into view once.
 */
export function SnapshotCard({
  snapshot,
  reveal,
}: {
  readonly snapshot: ChatSnapshot;
  readonly reveal: boolean;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!reveal) return;
    const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
    ref.current?.scrollIntoView({ block: 'nearest', behavior: reduced ? 'auto' : 'smooth' });
  }, [reveal]);
  return (
    <div ref={ref} className="snap" data-live={reveal ? 'true' : undefined}>
      {snapshot.kind === 'context' ? (
        <ContextTray
          tiles={trayTiles(
            snapshot.usedTokens,
            trayParts(snapshot.usedTokens, snapshot.groups),
            snapshot.maxTokens,
          )}
          label={`${snapshot.headline} · ${snapshot.detail}`}
        />
      ) : (
        <div className={snapshot.stale ? 'snap-tapes quota-dimmed' : 'snap-tapes'}>
          {snapshot.windows.map((window) => (
            <QuotaTape key={window.id} window={window} mini />
          ))}
        </div>
      )}
      <div className="snap-text">
        <div className="snap-head">
          <span>{snapshot.headline}</span>
          <time>{peekCopy.asOf(snapshot.asOf)}</time>
        </div>
        <div className="snap-detail">{snapshot.detail}</div>
      </div>
    </div>
  );
}
