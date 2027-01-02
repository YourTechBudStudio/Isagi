import { FileCode2, FileText, Globe } from 'lucide-react';
import { useState, type MouseEvent } from 'react';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { artifactCopy as copy } from '../../copy/index.js';
import { artifactDir, artifactTone, visibleArtifactChips } from './artifact-model.js';

export function ArtifactIcon({
  artifact,
  size = 13,
}: {
  readonly artifact: ArtifactDescriptorWire;
  readonly size?: number;
}) {
  const tone = artifactTone(artifact);
  const Icon = tone === 'url' ? Globe : tone === 'md' ? FileText : FileCode2;
  return (
    <span className="art-ic" data-tone={tone} aria-hidden="true">
      <Icon size={size} strokeWidth={1.8} />
    </span>
  );
}

/**
 * Variant A: compact chips under a settled reply, one per verified artifact. After three, the rest
 * fold behind a `+N more` chip; expanded, a `Show fewer` chip folds them again.
 */
export function ArtifactChips({
  artifacts,
  activeKey,
  onOpen,
  onContextMenu,
}: {
  readonly artifacts: readonly ArtifactDescriptorWire[];
  readonly activeKey: string | null;
  readonly onOpen: (artifact: ArtifactDescriptorWire) => void;
  readonly onContextMenu?:
    | ((event: MouseEvent, artifact: ArtifactDescriptorWire) => void)
    | undefined;
}) {
  const [expanded, setExpanded] = useState(false);
  const { shown, hidden } = visibleArtifactChips(artifacts, expanded);
  return (
    <div
      className="art-strip"
      role="group"
      aria-label={copy.stripLabel}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
      }}
    >
      {shown.map((artifact) => {
        const dir = artifactDir(artifact);
        return (
          <button
            key={artifact.key}
            type="button"
            className={`art-chip ${activeKey === artifact.key ? 'active' : ''}`}
            data-tone={artifactTone(artifact)}
            title={copy.chipTitle(artifact.location)}
            aria-pressed={activeKey === artifact.key}
            onClick={() => onOpen(artifact)}
            onContextMenu={(event) => {
              event.preventDefault();
              event.stopPropagation();
              onContextMenu?.(event, artifact);
            }}
          >
            <ArtifactIcon artifact={artifact} />
            <span className="art-chip-name">{artifact.name}</span>
            {dir !== '' ? <span className="art-chip-dir">{dir}</span> : null}
          </button>
        );
      })}
      {hidden > 0 ? (
        <button
          type="button"
          className="art-more-chip"
          aria-expanded={expanded}
          onClick={() => setExpanded((current) => !current)}
        >
          {expanded ? copy.fewer : copy.more(hidden)}
        </button>
      ) : null}
    </div>
  );
}
