import { Copy, ExternalLink, Link2, PanelRight, SquareArrowOutUpRight } from 'lucide-react';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import type { ContextMenuItem } from '../../components/ContextMenu.js';
import { markdownLinkMenuCopy } from '../../copy/index.js';
import { linkCandidate, linkFragment, type ReplyArtifacts } from '../../lib/chat/artifacts.js';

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

/** A verified artifact a markdown link names, plus any `#fragment` on that link. */
export interface LinkArtifactTarget {
  readonly artifact: ArtifactDescriptorWire;
  readonly fragment: string | null;
}

export function linkArtifactTarget(
  target: MarkdownLinkTarget,
  byReply: ReadonlyMap<string, ReplyArtifacts>,
): LinkArtifactTarget | null {
  const candidate = linkCandidate(target);
  if (candidate === null) return null;
  for (const reply of byReply.values()) {
    const artifact = reply.byCandidate.get(candidate);
    if (artifact !== undefined) return { artifact, fragment: linkFragment(target) };
  }
  return null;
}

/**
 * What **Open in new surface** opens: any verified artifact a link names (including local Markdown,
 * intentionally offered ahead of runtime Markdown surface support), or any other web address as it is.
 */
export type LinkSurfaceTarget =
  | ({ readonly kind: 'artifact' } & LinkArtifactTarget)
  | { readonly kind: 'url'; readonly url: string };

export function linkSurfaceTarget(
  target: MarkdownLinkTarget,
  byReply: ReadonlyMap<string, ReplyArtifacts>,
): LinkSurfaceTarget | null {
  const verified = linkArtifactTarget(target, byReply);
  if (verified !== null) return { kind: 'artifact', ...verified };
  return target.kind === 'web' && openableWebScheme.test(target.href)
    ? { kind: 'url', url: target.href }
    : null;
}

/** Builds the right-click menu items for a verified artifact chip below a chat reply. */
export function buildArtifactMenuItems(
  artifact: ArtifactDescriptorWire,
  actions: {
    readonly onOpenInSidePanel: () => void;
    readonly onOpenInNewSurface: () => void;
    readonly onCopy: (text: string) => void;
  },
): readonly ContextMenuItem[] {
  return [
    {
      label: markdownLinkMenuCopy.openInSidePanel,
      icon: PanelRight,
      onSelect: actions.onOpenInSidePanel,
    },
    {
      label: markdownLinkMenuCopy.openInNewSurface,
      icon: SquareArrowOutUpRight,
      onSelect: actions.onOpenInNewSurface,
    },
    {
      label:
        artifact.source === 'url'
          ? markdownLinkMenuCopy.copyLinkAddress
          : markdownLinkMenuCopy.copyPath,
      icon: Link2,
      onSelect: () => actions.onCopy(artifact.location),
    },
  ];
}

/** Builds the right-click menu items for a markdown link target. */
export function buildMarkdownLinkMenuItems(
  target: MarkdownLinkTarget,
  actions: {
    readonly onOpen: (href: string) => void;
    /** Present when the link resolves to a verified artifact that opens in the side panel. */
    readonly onOpenInSidePanel?: (() => void) | null | undefined;
    /** Present for verified artifacts (including local Markdown ahead of runtime support) and http(s) links. */
    readonly onOpenInNewSurface: (() => void) | null;
    readonly onCopy: (text: string) => void;
  },
): readonly ContextMenuItem[] {
  const sidePanel: ContextMenuItem[] =
    actions.onOpenInSidePanel == null
      ? []
      : [
          {
            label: markdownLinkMenuCopy.openInSidePanel,
            icon: PanelRight,
            onSelect: actions.onOpenInSidePanel,
          },
        ];
  const newSurface: ContextMenuItem[] =
    actions.onOpenInNewSurface === null
      ? []
      : [
          {
            label: markdownLinkMenuCopy.openInNewSurface,
            icon: SquareArrowOutUpRight,
            onSelect: actions.onOpenInNewSurface,
          },
        ];
  if (target.kind === 'web') {
    const items: ContextMenuItem[] = [...sidePanel];
    if (openableWebScheme.test(target.href)) {
      items.push({
        label: markdownLinkMenuCopy.openLink,
        icon: ExternalLink,
        onSelect: () => actions.onOpen(target.href),
      });
    }
    items.push(...newSurface, {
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
    ...sidePanel,
    ...newSurface,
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
