import { useMemo } from 'react';

import type { PendingInteractionWire } from '@isagi/shared/contracts';

import { Kbd } from '../../components/Kbd.js';
import { interactionShelfCopy as copy } from '../../copy/index.js';
import { inlineMarkdownText } from '../../lib/chat/markdown.js';
import { parsePlanDocument } from '../../lib/chat/plan-document.js';
import { InlineMarkdown, Markdown } from './Markdown.js';
import { planMeta, type BuildModeOption } from './shelf-model.js';
import { CollapseButton, CollapsedBar } from './shelf-parts.js';

/**
 * The plan under review, inside the shelf: its title, a meta line, a two-line summary and the
 * numbered outline (each opens the reader at that section), then the decisions. `Request changes`
 * hands over to the composer; whatever is sent there goes back as revision feedback.
 */
export function PlanShelf({
  interaction,
  modes,
  collapsed,
  pending,
  onToggle,
  onBuild,
  onRequestChanges,
  onOpen,
}: {
  readonly interaction: Extract<PendingInteractionWire, { kind: 'plan' }>;
  readonly modes: readonly BuildModeOption[];
  readonly collapsed: boolean;
  readonly pending: boolean;
  readonly onToggle: () => void;
  readonly onBuild: (index: number) => void;
  readonly onRequestChanges: () => void;
  readonly onOpen: (sectionId: string | null) => void;
}) {
  const { plan } = interaction;
  const view = useMemo(() => parsePlanDocument(plan.markdown), [plan.markdown]);
  if (collapsed) {
    return (
      <CollapsedBar
        label={copy.plan.collapsed}
        detail={inlineMarkdownText(plan.title)}
        onExpand={onToggle}
      />
    );
  }
  return (
    <div className="wait-plan">
      <div className="wait-head">
        <span className="wait-dot" />
        <span>{copy.plan.head}</span>
        <button type="button" className="plan-open-btn" onClick={() => onOpen(null)}>
          {copy.plan.open} <Kbd>O</Kbd>
        </button>
        <CollapseButton onClick={onToggle} />
      </div>
      <div className="wait-cmd plan-well">
        <strong>
          <InlineMarkdown source={plan.title} />
        </strong>
        <span className="plan-meta">{planMeta(view)}</span>
        {view.summary !== '' ? (
          <Markdown className="plan-preview-summary md" source={view.summary} />
        ) : null}
        {view.sections.length > 0 ? (
          <ol className="plan-outline">
            {view.sections.map((section) => (
              <li key={section.id}>
                <button type="button" onClick={() => onOpen(section.id)}>
                  <InlineMarkdown source={section.title} />
                  {section.steps > 0 ? (
                    <small>{copy.plan.sectionSteps(section.steps)}</small>
                  ) : null}
                </button>
              </li>
            ))}
          </ol>
        ) : null}
      </div>
      <div className="wait-actions">
        {modes.map((mode, index) => (
          <button
            key={mode.id}
            type="button"
            disabled={pending}
            className={`wait-btn ${index === 0 ? 'primary' : ''}`}
            onClick={() => onBuild(index)}
          >
            <Kbd>{index + 1}</Kbd> {copy.plan.build(mode.label)}
            <span className="mode-dot" data-tone={mode.tone} />
          </button>
        ))}
        <button type="button" className="wait-btn" disabled={pending} onClick={onRequestChanges}>
          <Kbd>{modes.length + 1}</Kbd> {copy.plan.requestChanges}
        </button>
        <span className="wait-foot-hint">{copy.plan.requestHint}</span>
      </div>
    </div>
  );
}
