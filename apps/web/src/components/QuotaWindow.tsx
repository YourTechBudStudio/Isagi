import type { CSSProperties } from 'react';

import { quotasCopy } from '../copy/index.js';
import type { QuotaWindowView } from '../lib/quotas/window-view.js';

const vars = (values: Record<`--${string}`, string | number>) => values as CSSProperties;

/** More slots than this are too thin to carry a name. */
const DENSE_SLOTS = 12;

/**
 * A quota window as a strip of its own hours or days, filled by what's used, with a marker where the
 * clock is. A window of unknown make-up is one plain bar. `mini` is the rail pill's size.
 */
export function QuotaTape({
  window,
  mini = false,
}: {
  readonly window: QuotaWindowView;
  readonly mini?: boolean;
}) {
  const slots = window.slots ?? [''];
  const filled = (window.usedPercent / 100) * slots.length;
  return (
    <span
      className={mini ? 'quota-tape is-mini' : 'quota-tape'}
      data-tone={window.tone}
      data-shape={window.slots === null ? 'bar' : slots.length > DENSE_SLOTS ? 'dense' : 'slots'}
      role="img"
      aria-label={quotasCopy.tapeLabel(window.label, window.displayPercent)}
      style={vars({ '--slots': slots.length })}
    >
      {slots.map((label, index) => {
        const part = Math.max(0, Math.min(1, filled - index));
        return (
          <span key={index} className="quota-slot" style={vars({ '--k': index, '--part': part })}>
            {part > 0 ? <i /> : null}
            {mini || label === '' ? null : <span>{label}</span>}
          </span>
        );
      })}
      {mini || window.elapsed === null ? null : (
        <span className="quota-now" style={{ left: `${window.elapsed * 100}%` }}>
          <span>{quotasCopy.now}</span>
        </span>
      )}
    </span>
  );
}

/** One window in full: percent, name, reset, tape, and what the pace means. */
export function QuotaWindow({
  window,
  label = window.label,
}: {
  readonly window: QuotaWindowView;
  readonly label?: string;
}) {
  return (
    <div className="quota-window" data-tone={window.tone}>
      <div className="quota-window-head">
        <strong>{window.displayPercent}%</strong>
        <span>{label}</span>
        {window.reset === null ? null : <span className="quota-reset">{window.reset}</span>}
      </div>
      <QuotaTape window={window} />
      {window.sentence === null ? null : <p className="quota-sentence">{window.sentence}</p>}
    </div>
  );
}
