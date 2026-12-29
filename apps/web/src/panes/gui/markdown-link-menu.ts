import { Copy, ExternalLink, Link2 } from 'lucide-react';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { markdownLinkMenuCopy } from '../../copy/index.js';

/** A link right-clicked inside rendered agent markdown (`.md`). */
export type MarkdownLinkTarget =
  | { readonly kind: 'web'; readonly href: string; readonly text: string }
  | { readonly kind: 'file'; readonly path: string; readonly text: string };

/** Minimal DOM shape `findMarkdownLinkTarget` inspects, so it stays testable without a browser. */
export interface LinkLookupNode {
  readonly closest?: (selector: string) => LinkLookupElement | null;
  readonly parentElement?: LinkLookupElement | null;
}

export interface LinkLookupElement {
  readonly tagName: string;
  readonly textContent: string | null;
  getAttribute(name: string): string | null;
  closest(selector: string): LinkLookupElement | null;
}

const openableWebScheme = /^https?:/i;

function isLinkLookupElement(value: unknown): value is LinkLookupElement {
  return (
    value !== null &&
    typeof value === 'object' &&
    'closest' in value &&
    typeof value.closest === 'function' &&
    'getAttribute' in value &&
    typeof value.getAttribute === 'function' &&
    'tagName' in value &&
    typeof value.tagName === 'string'
  );
}

/**
 * Finds the markdown link under `target`, if any: either a rendered `<a href>` or a local
 * `.md-file-link` inside a `.md` container. Returns `null` for clicks outside links so normal
 * context menus (such as the pane menu) keep handling them.
 */
export function findMarkdownLinkTarget(
  target: EventTarget | LinkLookupNode | null,
): MarkdownLinkTarget | null {
  if (target === null) return null;
  let element: LinkLookupElement | null = null;
  if (isLinkLookupElement(target)) {
    element = target;
  } else if ('parentElement' in target && isLinkLookupElement(target.parentElement)) {
    element = target.parentElement;
  }
  if (!element) return null;

  const link = element.closest('a[href], .md-file-link');
  if (!link || link.closest('.md') === null) return null;

  const text = (link.textContent ?? '').trim();
  if (link.tagName.toUpperCase() === 'A') {
    const href = link.getAttribute('href')?.trim() ?? '';
    return href === '' ? null : { kind: 'web', href, text };
  }
  const path = (link.getAttribute('data-file-path') ?? link.getAttribute('title') ?? '').trim();
  return path === '' ? null : { kind: 'file', path, text };
}

/** Builds the right-click menu items for a markdown link target. */
export function buildMarkdownLinkMenuItems(
  target: MarkdownLinkTarget,
  actions: {
    readonly onOpen: (href: string) => void;
    readonly onCopy: (text: string) => void;
  },
): readonly ContextMenuItem[] {
  if (target.kind === 'web') {
    const items: ContextMenuItem[] = [];
    if (openableWebScheme.test(target.href)) {
      items.push({
        label: markdownLinkMenuCopy.openLink,
        icon: ExternalLink,
        onSelect: () => actions.onOpen(target.href),
      });
    }
    items.push({
      label: markdownLinkMenuCopy.copyLinkAddress,
      icon: Link2,
      onSelect: () => actions.onCopy(target.href),
    });
    if (target.text !== '' && target.text !== target.href) {
      items.push({
        label: markdownLinkMenuCopy.copyLinkText,
        icon: Copy,
        onSelect: () => actions.onCopy(target.text),
      });
    }
    return items;
  }

  const items: ContextMenuItem[] = [
    {
      label: markdownLinkMenuCopy.copyPath,
      icon: Link2,
      onSelect: () => actions.onCopy(target.path),
    },
  ];
  if (target.text !== '' && target.text !== target.path) {
    items.push({
      label: markdownLinkMenuCopy.copyLinkText,
      icon: Copy,
      onSelect: () => actions.onCopy(target.text),
    });
  }
  return items;
}
