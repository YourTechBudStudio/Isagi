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
    }
  | { readonly status: 'failed'; readonly failure: ArtifactReadFailure };

/** One read of an artifact as the viewer's next state; it never rejects. */
export function loadArtifact(
  readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>,
  artifact: ArtifactDescriptorWire,
): Promise<Exclude<ArtifactLoad, { readonly status: 'loading' }>> {
  return readArtifact(artifact).then(
    (output) => ({ status: 'loaded', content: output.content, format: output.format }),
    (error: unknown) => ({ status: 'failed', failure: artifactReadFailure(error) }),
  );
}
