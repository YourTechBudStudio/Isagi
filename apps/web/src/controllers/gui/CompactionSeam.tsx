import { useId, useState } from 'react';

import type { CompactionEntryWire, ContextSizeWire } from '@isagi/shared/contracts';

import { compactionCopy } from '../../copy/index.js';
import {
  compactionScale,
  compactionWording,
  formatContextSize,
} from '../../lib/chat/compaction.js';
import { trayParts, trayTiles } from '../../lib/chat/context-tray.js';
import { ContextTray } from './ContextTray.js';

/**
 * Where a compaction sits in the transcript. It opens into the context before and after when both
 * sizes are known. While the peek shows this same result it keeps its place but stays out of sight.
 */
export function CompactionSeam({
  entry,
  windowTokens,
  live,
  hidden,
}: {
  readonly entry: CompactionEntryWire;
  readonly windowTokens: number | null;
  /** It finished in front of the user, so it arrives with a rise; a restored one is just there. */
  readonly live: boolean;
  readonly hidden: boolean;
}) {
  const [open, setOpen] = useState(false);
  const traysId = useId();
  const { label, sizes, tail } = compactionWording(entry);
  const { before, after } = entry;
  const line = (
    <span className="seam-label">
      <span className="seam-glyph" aria-hidden>
        <i />
        <i />
        <i />
      </span>
      <span>{label}</span>
      {sizes === null ? null : <strong>{sizes}</strong>}
      {tail === null ? null : <span className="seam-tail">{tail}</span>}
    </span>
  );
  return (
    <div
      className="seam-wrap"
      data-live={live && !hidden ? 'true' : undefined}
      data-hidden={hidden ? 'true' : undefined}
    >
      {before !== null && after !== null ? (
        <>
          <button
            type="button"
            className="seam"
            aria-expanded={open}
            aria-controls={open ? traysId : undefined}
            onClick={() => setOpen((current) => !current)}
          >
            {line}
          </button>
          {open ? (
            <div id={traysId} className="seam-trays">
              <SeamTray
                when={compactionCopy.before}
                size={before}
                scale={compactionScale(before, windowTokens)}
              />
              <SeamTray
                when={compactionCopy.after}
                size={after}
                scale={compactionScale(before, windowTokens)}
              />
            </div>
          ) : null}
        </>
      ) : (
        <div className="seam">{line}</div>
      )}
    </div>
  );
}

function SeamTray({
  when,
  size,
  scale,
}: {
  readonly when: string;
  readonly size: ContextSizeWire;
  readonly scale: number;
}) {
  const formatted = formatContextSize(size);
  return (
    <div>
      <div className="seam-tray-head">
        <span>{when}</span>
        <strong>{formatted}</strong>
      </div>
      <ContextTray
        tiles={trayTiles(size.tokens, trayParts(size.tokens, size.groups), scale)}
        label={compactionCopy.trayLabel(when, formatted)}
      />
    </div>
  );
}

/** A compaction that changed nothing: the same line, with no compaction to mark on it. */
export function PlainSeam({ text }: { readonly text: string }) {
  return (
    <div className="seam" data-plain="true">
      <span className="seam-label">{text}</span>
    </div>
  );
}
