import { Square } from 'lucide-react';
import type { ReactNode } from 'react';

import type { AgentHarness, SpawnKindWire } from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import type { ChatSession } from '../../lib/chat/reducer.js';
import type { TranscriptItem } from '../../lib/chat/transcript.js';
import { TranscriptRow } from './TranscriptStream.js';

const copy = activityCopy.sidebar;

export interface SidebarHeaderProps {
  readonly leading?: ReactNode;
  readonly title: ReactNode;
  readonly subtitle?: ReactNode;
  readonly actions?: ReactNode;
  readonly onClose: () => void;
}

/**
 * Standard right-sidebar header bar shared by all peer sidebar panels.
 */
export function SidebarHeader({ leading, title, subtitle, actions, onClose }: SidebarHeaderProps) {
  return (
    <div className="side-head">
      {leading}
      <span className="side-head-title">{title}</span>
      {subtitle !== undefined ? <span className="side-head-sub">{subtitle}</span> : null}
      {actions}
      <button
        type="button"
        className="side-close"
        title={copy.close}
        aria-label={copy.close}
        onClick={onClose}
      >
        ×
      </button>
    </div>
  );
}

export function SpawnHeaderSubtitle({
  kind,
  running,
}: {
  readonly kind: SpawnKindWire;
  readonly running: boolean;
}) {
  return (
    <>
      {activityCopy.kind[kind].toLowerCase()} ·{' '}
      <span className={running ? 'side-head-live' : undefined}>
        {running ? copy.live : copy.ready}
      </span>
    </>
  );
}

export function SpawnStopButton({
  stopping,
  stoppingLabel,
  title,
  onStop,
}: {
  readonly stopping: boolean;
  /** Replaces "Stop" while stopping, for a stop slow enough to need saying. */
  readonly stoppingLabel?: string | undefined;
  readonly title?: string | undefined;
  readonly onStop: () => void;
}) {
  return (
    <button
      type="button"
      className="shell-btn danger"
      title={title}
      disabled={stopping}
      onClick={onStop}
    >
      <Square size={10} /> {stopping && stoppingLabel !== undefined ? stoppingLabel : copy.stop}
    </button>
  );
}

export function SidebarErrorBanner({ error }: { readonly error: string | null }) {
  if (error === null) return null;
  return (
    <div className="gutter note-row" role="alert">
      <span className="g-dot note-warn">!</span>
      <span className="note-text note-warn">{error}</span>
    </div>
  );
}

export function SidebarTranscript({
  items,
  session,
  harness,
  harnessName,
  wholeSeconds,
}: {
  readonly items: readonly TranscriptItem[];
  readonly session: ChatSession;
  readonly harness: AgentHarness;
  readonly harnessName: string;
  /** For a harness whose log records times only to the second. */
  readonly wholeSeconds?: boolean | undefined;
}) {
  return (
    <div className="side-thread">
      {items.map((item) => (
        <TranscriptRow
          key={item.key}
          item={item}
          session={session}
          harness={harness}
          harnessName={harnessName}
          renderSpawn={undefined}
          wholeSeconds={wholeSeconds}
        />
      ))}
    </div>
  );
}
