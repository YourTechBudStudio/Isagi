import { useState } from 'react';

import { workbenchCopy } from '../copy/index.js';
import type { ClipboardCopyState } from './clipboard-copy.js';
import { useAnnouncement, type Announcement } from './useAnnouncement.js';
import { useClipboardCopy } from './useClipboardCopy.js';

/**
 * Copy-with-confirmation for a whole endpoint surface: one clipboard
 * controller, one live region, one notion of which copy is the current one.
 *
 * **The controller belongs to the surface, not to the badge.** There is one
 * system clipboard and one shared announcement, so "last invocation wins" has to
 * be decided across every affordance on the surface rather than inside each of
 * them. A badge that owned its own controller could only order its own clicks:
 * a slow write on one URL would settle after a newer write on a second URL and
 * announce its outcome over the newer one. Routing every attempt
 * through one controller retires the older attempt's token at the click, so its
 * settlement is dropped outright instead of being caught by a guard downstream.
 *
 * The badge is left presentational: it renders the state it is handed and
 * reports the click.
 *
 * Attempts are tracked by an opaque surface-local id rather than by the copied
 * text. Two badges may legitimately resolve to the same URL — a port's labels
 * are unique but its paths are not, so `docs → /api` and `api → /api` compose
 * one URL twice — and keying on the text would paint one click's outcome into
 * every badge that happens to match it, against ADR 0004's rule that feedback
 * stays inside the badge that was clicked.
 */
export function useSurfaceCopy(): {
  readonly announcement: Announcement;
  /** The surface's one live region, for outcomes other than a copy. */
  readonly announce: (message: string) => void;
  /** The state to render for one badge. Every other badge on the surface is idle. */
  readonly copyState: (badgeId: string) => ClipboardCopyState;
  /** `badgeId` identifies the affordance within this surface; `url` is what gets written. */
  readonly startCopy: (badgeId: string, url: string) => void;
  /** Something newer happened on the surface, so the current copy shows and announces nothing more. */
  readonly cancelCopy: () => void;
} {
  const { announcement, announce } = useAnnouncement();
  const [attempted, setAttempted] = useState<string | null>(null);

  const { state, copy, cancel } = useClipboardCopy((settled) => {
    announce(
      settled === 'copied' ? workbenchCopy.commandUrlCopied : workbenchCopy.commandUrlCopyFailed,
    );
  });

  return {
    announcement,
    announce,
    copyState: (badgeId: string) => (badgeId === attempted ? state : 'idle'),
    cancelCopy: cancel,
    startCopy: (badgeId: string, url: string) => {
      setAttempted(badgeId);
      copy(url);
    },
  };
}
