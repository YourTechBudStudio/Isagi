import { forwardRef, useCallback, useImperativeHandle, useMemo, useState } from 'react';

import { PointContextMenu, type ContextMenuPoint } from '../../components/ContextMenu.js';
import { toastCopy } from '../../copy/index.js';
import { openBrowserPane, promoteArtifact } from '../../lib/browser/queries.js';
import type { ReplyArtifacts } from '../../lib/chat/artifacts.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { clipboardWriteFailedToast, showToast } from '../../lib/toast/index.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { browserClipboardWriter } from '../../lib/workspace/terminal-host-integration/index.js';
import {
  buildMarkdownLinkMenuItems,
  findMarkdownLinkTarget,
  linkSurfaceTarget,
  type LinkSurfaceTarget,
  type MarkdownLinkTarget,
} from './markdown-link-menu.js';

export interface MarkdownLinkMenuHandle {
  /** Opens the link menu when `event.target` is a link inside `.md`, swallowing the event. */
  readonly openFromEvent: (event: React.MouseEvent) => void;
}

/**
 * Owns the right-click link menu state and clipboard writes for rendered agent markdown, keeping
 * menu transitions and clipboard errors out of `GuiController`.
 */
export const MarkdownLinkMenu = forwardRef<
  MarkdownLinkMenuHandle,
  {
    readonly worktreeId: number;
    /** The pane's verified artifacts, which a link may name. */
    readonly byReply: ReadonlyMap<string, ReplyArtifacts>;
  }
>(function MarkdownLinkMenu({ worktreeId, byReply }, ref) {
  const registry = useRegistry();
  const run = useAppRun();
  const [menu, setMenu] = useState<{
    readonly point: ContextMenuPoint;
    readonly target: MarkdownLinkTarget;
  } | null>(null);
  const close = useCallback(() => setMenu(null), []);

  useImperativeHandle(
    ref,
    () => ({
      openFromEvent(event) {
        const target = findMarkdownLinkTarget(event.target);
        if (target === null) return;
        event.preventDefault();
        event.stopPropagation();
        setMenu({ point: { x: event.clientX, y: event.clientY }, target });
      },
    }),
    [],
  );

  const items = useMemo(() => {
    if (menu === null) return [];
    const surface = linkSurfaceTarget(menu.target, byReply);
    return buildMarkdownLinkMenuItems(menu.target, {
      onOpenInNewSurface:
        surface === null
          ? null
          : () => {
              // The menu is gone by the time this answers, so a refusal is a toast.
              void run(openLinkInNewSurface(worktreeId, surface)).catch((error: unknown) =>
                showToast(registry, {
                  id: 'link-open-failed',
                  kind: 'error',
                  title: toastCopy.linkOpenFailed.title,
                  subtitle: formatRuntimeError(error),
                }),
              );
            },
      onOpen: (href) => {
        window.open(href, '_blank', 'noopener,noreferrer');
      },
      onCopy: (text) => {
        void browserClipboardWriter(text).catch(() => clipboardWriteFailedToast(registry));
      },
    });
  }, [menu, registry, byReply, worktreeId, run]);

  return <PointContextMenu point={menu?.point ?? null} items={items} onClose={close} />;
});

function openLinkInNewSurface(worktreeId: number, target: LinkSurfaceTarget) {
  return target.kind === 'url'
    ? openBrowserPane({
        worktreeId,
        placement: { kind: 'new_surface' },
        initialUrl: target.url,
      })
    : promoteArtifact({
        worktreeId,
        ephemeralTargetId: null,
        artifact: target.artifact,
        ...(target.fragment === null ? {} : { fragment: target.fragment }),
      });
}
