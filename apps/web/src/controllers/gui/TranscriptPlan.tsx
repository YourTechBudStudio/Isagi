import { ClipboardList } from 'lucide-react';
import { useMemo, useState } from 'react';

import { chatTranscriptCopy as copy } from '../../copy/index.js';
import { parsePlanDocument } from '../../lib/chat/plan-document.js';
import { InlineMarkdown, Markdown } from './Markdown.js';
import { planMeta } from './shelf-model.js';

/**
 * A plan the agent wrote into the transcript (Codex's plan item): folded to its title and shape,
 * opening in place to the rendered plan. It is history, not a decision, so it carries no actions.
 */
export function TranscriptPlan({
  title,
  markdown,
}: {
  readonly title: string;
  /** The plan below its title heading. */
  readonly markdown: string;
}) {
  const [open, setOpen] = useState(false);
  const view = useMemo(() => parsePlanDocument(markdown), [markdown]);
  return (
    <div className="gutter transcript-plan" data-open={open}>
      <span className="g-dot note-info">
        <ClipboardList size={12} />
      </span>
      <div className="transcript-plan-card">
        <button
          type="button"
          className="acc-btn transcript-plan-head"
          aria-expanded={open}
          title={open ? copy.planCard.hide : copy.planCard.show}
          onClick={() => setOpen((value) => !value)}
        >
          <span className="acc-caret">▸</span>
          <span className="transcript-plan-label">{copy.planCard.label}</span>
          <InlineMarkdown className="transcript-plan-title" source={title} />
          <span className="transcript-plan-meta">{planMeta(view)}</span>
        </button>
        {open ? <Markdown className="md transcript-plan-body" source={markdown} /> : null}
      </div>
    </div>
  );
}
