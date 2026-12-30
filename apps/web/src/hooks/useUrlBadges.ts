import { useEffect, useRef, useState } from 'react';

import { workbenchCopy } from '../copy/index.js';
import { openCommandUrl } from '../lib/browser/queries.js';
import { useAppRun } from '../lib/state/registry.js';
import { formatRuntimeError } from '../lib/workspace/runtime-data.js';
import { CLIPBOARD_RESET_DELAY_MS } from './clipboard-copy.js';
import type { Announcement } from './useAnnouncement.js';
import { useSurfaceCopy } from './useSurfaceCopy.js';

export type UrlBadgeState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'copied' }
  | { readonly kind: 'copy_failed' }
  | { readonly kind: 'open_failed'; readonly message: string };

/** What a surface's URL badges can do, and what each one shows afterwards. */
export interface UrlBadges {
  readonly stateOf: (badgeId: string) => UrlBadgeState;
  readonly open: (badgeId: string, url: string) => void;
  readonly copy: (badgeId: string, url: string) => void;
}

const idle: UrlBadgeState = { kind: 'idle' };

/**
 * Opening and copying for every URL badge on one surface. Feedback stays in the badge that was used (ADR 0004), and only
 * the latest action on the surface may show any, so a slow failure never lands over a newer click.
 */
export function useUrlBadges(
  worktreeId: number | null,
  onOpened?: () => void,
): { readonly badges: UrlBadges; readonly announcement: Announcement } {
  const run = useAppRun();
  const { announcement, announce, copyState, startCopy, cancelCopy } = useSurfaceCopy();
  const [failure, setFailure] = useState<{
    readonly badgeId: string;
    readonly message: string;
  } | null>(null);
  const latest = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const begin = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
    setFailure(null);
    return ++latest.current;
  };
  useEffect(
    () => () => {
      latest.current++;
      if (timer.current !== null) clearTimeout(timer.current);
    },
    [],
  );

  const open = (badgeId: string, url: string) => {
    if (worktreeId === null) return;
    const action = begin();
    cancelCopy();
    void run(openCommandUrl(worktreeId, url)).then(
      () => {
        if (latest.current === action) onOpened?.();
      },
      (error: unknown) => {
        if (latest.current !== action) return;
        setFailure({ badgeId, message: formatRuntimeError(error) });
        announce(workbenchCopy.commandUrlOpenFailed);
        timer.current = setTimeout(() => setFailure(null), CLIPBOARD_RESET_DELAY_MS);
      },
    );
  };
  const copy = (badgeId: string, url: string) => {
    begin();
    startCopy(badgeId, url);
  };
  const stateOf = (badgeId: string): UrlBadgeState => {
    if (failure?.badgeId === badgeId) return { kind: 'open_failed', message: failure.message };
    const copied = copyState(badgeId);
    return copied === 'idle' ? idle : { kind: copied === 'copied' ? 'copied' : 'copy_failed' };
  };

  return { badges: { stateOf, open, copy }, announcement };
}
