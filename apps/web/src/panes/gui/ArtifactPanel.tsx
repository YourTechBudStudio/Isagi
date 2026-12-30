import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { ArtifactDescriptorWire, ReadGuiArtifactOutput } from '@isagi/shared/contracts';

import { artifactCopy as copy } from '../../copy/index.js';
import type { ArtifactLoad, ArtifactViewMode } from './artifact-model.js';
import { RawArtifact } from './artifact-parts.js';
import { ArtifactIcon } from './artifact-presentation.js';
import { LiveArtifactPanel } from './LiveArtifactPanel.js';
import { Markdown } from './Markdown.js';
import { SidebarHeader } from './sidebar-parts.js';
import { useArtifactLoad } from './useArtifactLoad.js';

export interface ArtifactPanelProps {
  readonly worktreeId: number;
  readonly artifact: ArtifactDescriptorWire;
  /** The place in the page a link named, without its `#`. */
  readonly fragment: string | null;
  readonly onClose: () => void;
  readonly readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>;
}

/** Markdown in the chat's own renderer; everything else as a live page. */
export function ArtifactPanel(props: ArtifactPanelProps) {
  const [isPage, setIsPage] = useState(props.artifact.format !== 'markdown');
  return isPage ? (
    <LiveArtifactPanel {...props} />
  ) : (
    <MarkdownArtifactPanel {...props} onPage={() => setIsPage(true)} />
  );
}

/**
 * A read-only viewer for a Markdown artifact: fresh content on open and on Refresh (no file watching),
 * Rendered by default with a Raw toggle. A missing, too large or unreadable artifact says so and
 * offers another try. An address that serves HTML by now is handed to `onPage`.
 */
function MarkdownArtifactPanel({
  artifact,
  onClose,
  readArtifact,
  onPage,
}: ArtifactPanelProps & { readonly onPage: () => void }) {
  const [mode, setMode] = useState<ArtifactViewMode>('rendered');
  const { load, refreshing, refresh } = useArtifactLoad(artifact, readArtifact);
  useEffect(refresh, [refresh]);
  const servesPage = load.status === 'loaded' && load.format === 'html';
  useEffect(() => {
    if (servesPage) onPage();
  }, [servesPage, onPage]);
  return (
    <ArtifactPanelView
      artifact={artifact}
      mode={mode}
      load={load}
      refreshing={refreshing}
      onMode={setMode}
      onRefresh={refresh}
      onClose={onClose}
    />
  );
}

/** The Markdown viewer as a function of its state, so every state renders in a test without a runtime. */
export function ArtifactPanelView({
  artifact,
  mode,
  load,
  refreshing,
  onMode,
  onRefresh,
  onClose,
}: {
  readonly artifact: ArtifactDescriptorWire;
  readonly mode: ArtifactViewMode;
  readonly load: ArtifactLoad;
  readonly refreshing: boolean;
  readonly onMode: (mode: ArtifactViewMode) => void;
  readonly onRefresh: () => void;
  readonly onClose: () => void;
}) {
  return (
    <div className="side-main art-panel">
      <SidebarHeader
        leading={<ArtifactIcon artifact={artifact} />}
        title={<span title={artifact.name}>{artifact.name}</span>}
        actions={
          <div className="side-head-actions">
            {load.status !== 'failed' ? (
              <div className="wf-seg-tabs" role="group" aria-label={copy.viewLabel}>
                {(['rendered', 'raw'] as const).map((value) => (
                  <button
                    key={value}
                    type="button"
                    className="wf-seg-btn"
                    aria-pressed={mode === value}
                    data-artifact-mode={value}
                    onClick={() => onMode(value)}
                  >
                    {value === 'rendered' ? copy.rendered : copy.raw}
                  </button>
                ))}
              </div>
            ) : null}
            <button
              type="button"
              className="side-close"
              title={copy.refresh}
              aria-label={copy.refresh}
              data-artifact-refresh="true"
              disabled={refreshing}
              onClick={onRefresh}
            >
              <RefreshCw size={13} strokeWidth={1.8} className={refreshing ? 'art-spin' : ''} />
            </button>
          </div>
        }
        onClose={onClose}
      />
      <div className="side-meta-bar art-meta">
        <span className="art-meta-path" title={artifact.location}>
          {artifact.location}
        </span>
        <CopyLocationButton artifact={artifact} />
      </div>
      {mode === 'rendered' && load.status === 'loaded' ? (
        <div className="side-body">
          <Markdown source={load.content} />
        </div>
      ) : (
        <RawArtifact artifact={artifact} load={load} onRetry={onRefresh} />
      )}
    </div>
  );
}

function CopyLocationButton({ artifact }: { readonly artifact: ArtifactDescriptorWire }) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    },
    [],
  );
  const label = artifact.source === 'url' ? copy.copyUrl : copy.copyPath;
  const onCopy = () => {
    const write = navigator.clipboard?.writeText(artifact.location);
    if (!write) return;
    void write
      .then(() => {
        setCopied(true);
        if (timerRef.current !== null) window.clearTimeout(timerRef.current);
        timerRef.current = window.setTimeout(() => {
          timerRef.current = null;
          setCopied(false);
        }, 1200);
      })
      .catch(() => undefined);
  };
  return (
    <button
      type="button"
      className="art-copy-btn"
      title={label}
      aria-label={copied ? copy.copied : label}
      onClick={onCopy}
    >
      {copied ? copy.copied : copy.copy}
    </button>
  );
}
