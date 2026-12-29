import { forwardRef, useCallback, useImperativeHandle, useMemo, useState } from 'react';

import { PointContextMenu, type ContextMenuPoint } from '../../components/ContextMenu.js';
import { useRegistry } from '../../lib/state/registry.js';
import { clipboardWriteFailedToast } from '../../lib/toast/index.js';
import { browserClipboardWriter } from '../../lib/workspace/terminal-host-integration/index.js';
import {
  buildMarkdownLinkMenuItems,
  findMarkdownLinkTarget,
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
export const MarkdownLinkMenu = forwardRef<MarkdownLinkMenuHandle>(
  function MarkdownLinkMenu(_props, ref) {
    const registry = useRegistry();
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

    const items = useMemo(
      () =>
        menu === null
          ? []
          : buildMarkdownLinkMenuItems(menu.target, {
              onOpen: (href) => {
                window.open(href, '_blank', 'noopener,noreferrer');
              },
              onCopy: (text) => {
                void browserClipboardWriter(text).catch(() => clipboardWriteFailedToast(registry));
              },
            }),
      [menu, registry],
    );

    return <PointContextMenu point={menu?.point ?? null} items={items} onClose={close} />;
  },
);
