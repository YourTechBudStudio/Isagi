import { useCallback, useEffect, useRef, useState } from 'react';

import type { ArtifactDescriptorWire, BrowserTargetId } from '@isagi/shared/contracts';

import { browserCopy } from '../../copy/index.js';
import { browserRequestFailure, type BrowserViewFailure } from '../../lib/browser/failure.js';
import { closeSidebarPage, createSidebarPage, promoteArtifact } from '../../lib/browser/queries.js';
import { artifactReadFailure, type ArtifactReadFailure } from '../../lib/chat/artifacts.js';
import { useAppRun } from '../../lib/state/registry.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';

export type SidebarPage =
  | { readonly status: 'opening' }
  | { readonly status: 'open'; readonly targetId: BrowserTargetId; readonly url: string }
  | { readonly status: 'failed'; readonly failure: ArtifactReadFailure }
  /** Chromium itself could not start, so there is something to fix on the host. */
  | { readonly status: 'browser_failed'; readonly failure: BrowserViewFailure };

export interface SidebarPageControls {
  readonly page: SidebarPage;
  /** Closes the current page, if any, and opens the artifact afresh. */
  readonly open: () => Promise<void>;
  /** The page is connected, so a later loss is a new one. */
  readonly onConnected: () => void;
  /** The runtime no longer has the page. Opens it again once per lost connection. */
  readonly onGone: (targetId: BrowserTargetId) => void;
  /** Moves the page to its own surface. `true` once it is there and this sidebar is still showing it. */
  readonly promote: () => Promise<boolean>;
  readonly promoting: boolean;
  readonly promoteError: string | null;
}

/**
 * The life of the sidebar's live page. It belongs to this component: whatever it asked for is closed when the sidebar
 * closes or shows something else, even when the runtime answers later. A page being promoted belongs to the runtime
 * from the moment of the request, so nothing here closes or replaces it.
 */
export function useSidebarPage({
  worktreeId,
  artifact,
  fragment,
}: {
  readonly worktreeId: number;
  readonly artifact: ArtifactDescriptorWire;
  readonly fragment: string | null;
}): SidebarPageControls {
  const run = useAppRun();
  const [page, setPage] = useState<SidebarPage>({ status: 'opening' });
  const [promoting, setPromoting] = useState(false);
  const [promoteError, setPromoteError] = useState<string | null>(null);
  // The latest opening; an answer to an earlier one is closed instead of shown. `null` once unmounted.
  const opening = useRef<object | null>(null);
  const current = useRef<BrowserTargetId | null>(null);
  const handedOver = useRef<{ readonly targetId: BrowserTargetId | null; gone: boolean } | null>(
    null,
  );
  const reopened = useRef(false);
  const input = useRef({ worktreeId, artifact, ...(fragment === null ? {} : { fragment }) });

  const release = useCallback(() => {
    const targetId = current.current;
    current.current = null;
    if (targetId === null || targetId === handedOver.current?.targetId) return;
    void run(closeSidebarPage(targetId)).catch(() => undefined);
  }, [run]);

  const open = useCallback(async () => {
    release();
    const request = {};
    opening.current = request;
    setPage({ status: 'opening' });
    try {
      const created = await run(createSidebarPage(input.current));
      if (opening.current !== request) {
        void run(closeSidebarPage(created.targetId)).catch(() => undefined);
        return;
      }
      current.current = created.targetId;
      setPage({ status: 'open', targetId: created.targetId, url: created.url });
    } catch (error: unknown) {
      if (opening.current === request) {
        const browserFailure = browserRequestFailure(error);
        setPage(
          browserFailure === null
            ? { status: 'failed', failure: artifactReadFailure(error) }
            : { status: 'browser_failed', failure: browserFailure },
        );
      }
    }
  }, [release, run]);

  useEffect(() => {
    void open();
    return () => {
      opening.current = null;
      release();
    };
  }, [open, release]);

  const onConnected = useCallback(() => {
    reopened.current = false;
  }, []);
  const onGone = useCallback(
    (targetId: BrowserTargetId) => {
      if (current.current !== targetId) return;
      if (handedOver.current !== null) {
        // Promoted, or about to be. Only a failed promotion makes this a loss.
        handedOver.current.gone = true;
        return;
      }
      current.current = null;
      if (reopened.current) {
        setPage({
          status: 'failed',
          failure: { kind: 'failed', message: browserCopy.status.targetGone },
        });
        return;
      }
      reopened.current = true;
      void open();
    },
    [open],
  );

  const promote = useCallback(async () => {
    if (handedOver.current !== null) return false;
    const targetId = current.current;
    const handover = { targetId, gone: false };
    handedOver.current = handover;
    setPromoting(true);
    setPromoteError(null);
    try {
      await run(promoteArtifact({ ...input.current, ephemeralTargetId: targetId }));
      return opening.current !== null;
    } catch (error: unknown) {
      handedOver.current = null;
      if (opening.current !== null) {
        setPromoting(false);
        setPromoteError(formatRuntimeError(error));
        if (handover.gone && targetId !== null) onGone(targetId);
      }
      return false;
    }
  }, [onGone, run]);

  return { page, open, onConnected, onGone, promote, promoting, promoteError };
}
