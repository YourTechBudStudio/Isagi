import { forwardRef, useCallback, useImperativeHandle, useMemo, useState } from 'react';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { PointContextMenu, type ContextMenuPoint } from '../../components/ContextMenu.js';
import { toastCopy } from '../../copy/index.js';
import { openBrowserPane, promoteArtifact } from '../../lib/browser/queries.js';
import type { ReplyArtifacts } from '../../lib/chat/artifacts.js';
import { useAppRun, useRegistry } from '../../lib/state/registry.js';
import { clipboardWriteFailedToast, showToast } from '../../lib/toast/index.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';
import { browserClipboardWriter } from '../../lib/workspace/terminal-host-integration/index.js';
import {
  buildArtifactMenuItems,
  buildMarkdownLinkMenuItems,
  findMarkdownLinkTarget,
  linkArtifactTarget,
  linkSurfaceTarget,
  type LinkSurfaceTarget,
  type MarkdownLinkTarget,
} from './markdown-link-menu.js';
import type { OpenArtifact } from './useGuiArtifacts.js';

export interface MarkdownLinkMenuHandle {
  /** Opens the link menu when `event.target` is a link inside `.md`, swallowing the event. */
  readonly openFromEvent: (event: React.MouseEvent) => void;
  /** Opens the artifact menu for a right-clicked artifact chip. */
  readonly openForArtifact: (event: React.MouseEvent, artifact: ArtifactDescriptorWire) => void;
}

type MenuState =
  | {
      readonly kind: 'link';
      readonly point: ContextMenuPoint;
      readonly target: MarkdownLinkTarget;
    }
  | {
      readonly kind: 'artifact';
      readonly point: ContextMenuPoint;
      readonly artifact: ArtifactDescriptorWire;
    };

/**
 * Owns the right-click link and artifact-chip menu state and clipboard writes for rendered agent
 * replies, keeping menu transitions and clipboard errors out of `GuiController`.
 */
export const MarkdownLinkMenu = forwardRef<
  MarkdownLinkMenuHandle,
  {
    readonly worktreeId: number;
    /** The pane's verified artifacts, which a link may name. */
    readonly byReply: ReadonlyMap<string, ReplyArtifacts>;
    /** Opens a verified artifact directly in the right side panel. */
    readonly onOpenInSidePanel: OpenArtifact;
  }
>(function MarkdownLinkMenu({ worktreeId, byReply, onOpenInSidePanel }, ref) {
  const registry = useRegistry();
  const run = useAppRun();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const close = useCallback(() => setMenu(null), []);

  useImperativeHandle(
    ref,
    () => ({
      openFromEvent(event) {
        const target = findMarkdownLinkTarget(event.target);
        if (target === null) return;
        event.preventDefault();
        event.stopPropagation();
        setMenu({ kind: 'link', point: { x: event.clientX, y: event.clientY }, target });
      },
      openForArtifact(event, artifact) {
        setMenu({ kind: 'artifact', point: { x: event.clientX, y: event.clientY }, artifact });
      },
    }),
    [],
  );

  const items = useMemo(() => {
    if (menu === null) return [];
    const copy = (text: string) => {
      void browserClipboardWriter(text).catch(() => clipboardWriteFailedToast(registry));
    };
    const openSurface = (surface: LinkSurfaceTarget) => {
      // The menu is gone by the time this answers, so a refusal is a toast.
      void run(openLinkInNewSurface(worktreeId, surface)).catch((error: unknown) =>
        showToast(registry, {
          id: 'link-open-failed',
          kind: 'error',
          title: toastCopy.linkOpenFailed.title,
          subtitle: formatRuntimeError(error),
        }),
      );
    };

    if (menu.kind === 'artifact') {
      return buildArtifactMenuItems(menu.artifact, {
        onOpenInSidePanel: () => onOpenInSidePanel(menu.artifact),
        onOpenInNewSurface: () =>
          openSurface({ kind: 'artifact', artifact: menu.artifact, fragment: null }),
        onCopy: copy,
      });
    }

    const verified = linkArtifactTarget(menu.target, byReply);
    const surface = linkSurfaceTarget(menu.target, byReply);
    return buildMarkdownLinkMenuItems(menu.target, {
      onOpenInSidePanel:
        verified === null ? null : () => onOpenInSidePanel(verified.artifact, verified.fragment),
      onOpenInNewSurface: surface === null ? null : () => openSurface(surface),
      onOpen: (href) => {
        window.open(href, '_blank', 'noopener,noreferrer');
      },
      onCopy: copy,
    });
  }, [menu, registry, byReply, worktreeId, run, onOpenInSidePanel]);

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
