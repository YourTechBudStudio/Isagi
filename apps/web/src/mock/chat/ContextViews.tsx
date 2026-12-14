// Throwaway context-window views for /__mock/chat (Issue #108): the footer's Context Ring, the popover
// breakdown (now with session cost), and the inline `/context` card, a GUI-only local command that never
// reaches the agent.
import { CONTEXT } from './fixtures.js';

const RING_CIRCUMFERENCE = 43.98;

/**
 * The 14px ring. Opening its popover spins it one full turn in place, redraws the fill, and lands with a
 * single bounded settle into the selected tint; reduced motion skips straight to the selected pose.
 */
export function ContextRing({ pct }: { readonly pct: number }) {
  const offset = RING_CIRCUMFERENCE * (1 - pct / 100);
  return (
    <svg className="ctx-ring" viewBox="0 0 18 18" aria-hidden>
      <circle className="track" cx="9" cy="9" r="7" />
      <circle
        className="fill"
        cx="9"
        cy="9"
        r="7"
        strokeDasharray={RING_CIRCUMFERENCE}
        strokeDashoffset={offset}
        style={{ ['--ring-offset' as string]: String(offset) }}
      />
    </svg>
  );
}

function SessionFoot() {
  return (
    <div className="usage-foot">
      <span>Session</span>
      <span>
        {CONTEXT.sessionCost} · {CONTEXT.cacheHit}
      </span>
    </div>
  );
}

export function ContextBreakdown() {
  return (
    <div className="usage-card">
      <div className="usage-row">
        <div className="usage-lbl">
          <span>Used</span>
          <strong>{CONTEXT.usedLabel}</strong>
        </div>
        <div className="usage-bar">
          <i style={{ width: `${CONTEXT.pct}%` }} />
        </div>
      </div>
      <div className="usage-foot">
        <span>{CONTEXT.breakdown}</span>
        <span>{CONTEXT.out}</span>
      </div>
      <div className="usage-foot" style={{ borderTop: 0, paddingTop: 0 }}>
        <span>Auto-compact at</span>
        <span>{CONTEXT.autoCompact}</span>
      </div>
      <SessionFoot />
    </div>
  );
}

export function ContextCard() {
  return (
    <div className="gutter">
      <span className="g-dot ok">⏺</span>
      <div className="cmd-card">
        <div className="cmd-card-head">
          <span>
            <strong>/context</strong> · {CONTEXT.model}
          </span>
          <span>
            Session {CONTEXT.sessionCost} · {CONTEXT.cacheHit}
          </span>
        </div>
        <div className="usage-row">
          <div className="usage-lbl">
            <span>Context window</span>
            <strong>{CONTEXT.usedLabel}</strong>
          </div>
          <div className="ctx-stack" role="img" aria-label="Context window by category">
            {CONTEXT.categories.map((category) => (
              <i key={category.id} data-cat={category.id} style={{ width: `${category.pct}%` }} />
            ))}
            <span
              className="ctx-stack-compact"
              style={{ left: '80%' }}
              title={`Auto-compact at ${CONTEXT.autoCompact}`}
            />
          </div>
        </div>
        <div className="ctx-legend">
          {CONTEXT.categories.map((category) => (
            <span key={category.id} className="ctx-legend-row">
              <i data-cat={category.id} />
              <span>{category.label}</span>
              <strong>{category.tokens}</strong>
            </span>
          ))}
          <span className="ctx-legend-row">
            <i data-cat="free" />
            <span>Free space</span>
            <strong>{CONTEXT.free}</strong>
          </span>
        </div>
        <div className="usage-foot">
          <span>
            {CONTEXT.breakdown} · {CONTEXT.out}
          </span>
          <span>Auto-compact at {CONTEXT.autoCompact}</span>
        </div>
      </div>
    </div>
  );
}
