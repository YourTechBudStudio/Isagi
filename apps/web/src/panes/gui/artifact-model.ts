import type {
  ArtifactDescriptorWire,
  ArtifactFormatWire,
  ReadGuiArtifactOutput,
} from '@isagi/shared/contracts';

import { artifactReadFailure, type ArtifactReadFailure } from '../../lib/chat/artifacts.js';

/** Chips shown before a reply's strip collapses the rest behind `+N more`. */
export const artifactChipLimit = 3;

/** The tint family of an artifact: Markdown blue, local HTML amber, a web page cyan. */
export function artifactTone(artifact: ArtifactDescriptorWire): 'md' | 'html' | 'url' {
  if (artifact.source === 'url') return 'url';
  return artifact.format === 'markdown' ? 'md' : 'html';
}

/** The folder part of an artifact's display path (`docs/plans/a.md` → `docs/plans`), if any. */
export function artifactDir(artifact: ArtifactDescriptorWire): string {
  const display = artifact.displayPath;
  if (artifact.source === 'url') {
    const slash = display.indexOf('/');
    return slash === -1 ? display : display.slice(0, slash);
  }
  const at = display.lastIndexOf('/');
  return at <= 0 ? '' : display.slice(0, at);
}

/** The chips a strip shows, and how many fold behind `+N more` while collapsed. */
export function visibleArtifactChips(
  artifacts: readonly ArtifactDescriptorWire[],
  expanded: boolean,
): { readonly shown: readonly ArtifactDescriptorWire[]; readonly hidden: number } {
  const hidden = Math.max(0, artifacts.length - artifactChipLimit);
  return {
    shown: expanded || hidden === 0 ? artifacts : artifacts.slice(0, artifactChipLimit),
    hidden,
  };
}

export type ArtifactViewMode = 'rendered' | 'raw';

export type ArtifactLoad =
  | { readonly status: 'loading' }
  | {
      readonly status: 'loaded';
      readonly content: string;
      readonly format: ArtifactFormatWire;
      /** Which read this is; the HTML frame remounts on each, so Refresh always restores it. */
      readonly revision: number;
    }
  | { readonly status: 'failed'; readonly failure: ArtifactReadFailure };

/** One read of an artifact as the viewer's next state; it never rejects. */
export function loadArtifact(
  readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>,
  artifact: ArtifactDescriptorWire,
  revision: number,
): Promise<Exclude<ArtifactLoad, { readonly status: 'loading' }>> {
  return readArtifact(artifact).then(
    (output) => ({ status: 'loaded', content: output.content, format: output.format, revision }),
    (error: unknown) => ({ status: 'failed', failure: artifactReadFailure(error) }),
  );
}

const doctype = /^\s*<!doctype[^>]*>/i;
const headOpen = /<head(?:\s[^>]*)?>/i;
const htmlOpen = /<html(?:\s[^>]*)?>/i;
const selfTarget = /(\starget\s*=\s*)(["']?)_self\2/gi;
const metaRefresh = /<meta\b[^>]*http-equiv\s*=\s*["']?refresh\b[^>]*>/gi;

/**
 * An HTML artifact made safe to click around in a sandboxed `srcdoc` frame. `sandbox=""` blocks
 * popups and top-level navigation but not the frame navigating itself, so a plain link would
 * replace the preview with an error page or the host's own URL. Every link is sent to a new browsing
 * context instead, which the sandbox (no `allow-popups`) then refuses, so a click does nothing:
 *
 * - a leading `<base target="_blank">` (no `href`, which `base-uri 'none'` would refuse; the first
 *   `base` with a target wins, so it outranks one the document declares);
 * - `target="_self"` rewritten to `_blank` (`_parent` and `_top` are the host, which the sandbox
 *   already refuses);
 * - `<meta http-equiv="refresh">` dropped.
 *
 * An in-page anchor (`#section`) stops working too; that is the price of a frame that cannot leave.
 */
export function staticPreviewDocument(html: string): string {
  const base = '<base target="_blank">';
  const cleaned = html.replace(metaRefresh, '').replace(selfTarget, '$1$2_blank$2');
  for (const opener of [headOpen, htmlOpen, doctype]) {
    const match = opener.exec(cleaned);
    if (match !== null) {
      const at = match.index + match[0].length;
      return `${cleaned.slice(0, at)}${base}${cleaned.slice(at)}`;
    }
  }
  return `${base}${cleaned}`;
}
