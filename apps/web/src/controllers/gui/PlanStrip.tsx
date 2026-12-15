import { ClipboardList, Maximize2 } from 'lucide-react';

import { planReaderCopy as copy } from '../../copy/index.js';
import { approvedPlanBuilding } from '../../lib/chat/activity.js';
import type { ChatSession } from '../../lib/chat/reducer.js';
import { InlineMarkdown } from './Markdown.js';

/**
 * The approved plan, docked on the composer's top edge for the rest of the native session. One
 * line; opens the reader read-only. Mounting it is the slide-up, so a new approval (a new version)
 * slides in again. It says `building` only while the build turn itself runs; any later turn, busy
 * or not, leaves it `approved`.
 */
export function PlanStrip({
  harnessName,
  title,
  modeLabel,
  version,
  session,
  tiered = false,
  onOpen,
}: {
  readonly harnessName: string;
  readonly title: string;
  readonly modeLabel: string;
  readonly version: number;
  readonly session: Pick<ChatSession, 'busy' | 'approvedPlan' | 'history'>;
  /** Stepped slightly narrower when stacked above `TodoStrip`. */
  readonly tiered?: boolean | undefined;
  readonly onOpen: () => void;
}) {
  const working = approvedPlanBuilding(session);
  return (
    <button
      type="button"
      className="deck-strip plan-strip"
      data-tier={tiered ? '2' : undefined}
      title={copy.strip.title(harnessName)}
      onClick={onOpen}
    >
      <ClipboardList size={12} className="plan-strip-icon" />
      <span className="plan-strip-label">{copy.strip.label(version)}</span>
      <InlineMarkdown className="plan-strip-title" source={title} />
      <span className="plan-strip-status" data-working={working ? 'true' : undefined}>
        {working ? copy.strip.building(modeLabel) : copy.strip.approved(modeLabel)}
      </span>
      <span className="plan-strip-open">
        <Maximize2 size={11} /> {copy.strip.open}
      </span>
    </button>
  );
}
