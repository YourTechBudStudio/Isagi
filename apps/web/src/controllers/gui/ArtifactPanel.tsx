import { AlertTriangle, ExternalLink, RefreshCw } from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  guiArtifactMaxBytes,
  type ArtifactDescriptorWire,
  type ReadGuiArtifactOutput,
} from '@isagi/shared/contracts';

import { artifactCopy as copy } from '../../copy/index.js';
import type { ArtifactReadFailure } from '../../lib/chat/artifacts.js';
import { formatBytes } from '../../lib/chat/draft-store.js';
import {
  loadArtifact,
  staticPreviewDocument,
  type ArtifactLoad,
  type ArtifactViewMode,
} from './artifact-model.js';
import { ArtifactIcon } from './artifact-presentation.js';
import { Markdown } from './Markdown.js';
import { SidebarHeader } from './sidebar-parts.js';

export interface ArtifactPanelProps {
  readonly artifact: ArtifactDescriptorWire;
  readonly onClose: () => void;
  readonly readArtifact: (artifact: ArtifactDescriptorWire) => Promise<ReadGuiArtifactOutput>;
}

/**
 * A read-only viewer for one artifact: fresh content on open and on Refresh (no file watching),
 * Rendered by default with a Raw toggle. Markdown renders through the chat's own renderer; HTML
 * renders in a frame with an empty `sandbox`, so no script runs and nothing it links to loads, and
 * `staticPreviewDocument` keeps a link click from navigating the frame away from the preview.
 * A missing, too large or unreadable artifact says so and offers another try.
 */
export function ArtifactPanel({ artifact, onClose, readArtifact }: ArtifactPanelProps) {
  const [mode, setMode] = useState<ArtifactViewMode>('rendered');
  const [load, setLoad] = useState<ArtifactLoad>({ status: 'loading' });
  const [refreshing, setRefreshing] = useState(false);
  // Only the latest read lands; a late answer for an earlier one is dropped.
  const requestRef = useRef(0);

  const fetchContent = useCallback(() => {
    const request = ++requestRef.current;
    setRefreshing(true);
    void loadArtifact(readArtifact, artifact, request).then((next) => {
      if (requestRef.current !== request) return;
      setLoad(next);
      setRefreshing(false);
    });
  }, [artifact, readArtifact]);

  useEffect(() => {
    fetchContent();
    return () => {
      requestRef.current++;
    };
  }, [fetchContent]);

  return (
    <ArtifactPanelView
      artifact={artifact}
      mode={mode}
      load={load}
      refreshing={refreshing}
      onMode={setMode}
      onRefresh={fetchContent}
      onClose={onClose}
    />
  );
}

/** The viewer as a function of its state, so every state renders in a test without a runtime. */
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
  const isUrl = artifact.source === 'url';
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
            {isUrl ? (
              <button
                type="button"
                className="side-close"
                title={copy.openExternal}
                aria-label={copy.openExternal}
                onClick={() => window.open(artifact.location, '_blank', 'noopener,noreferrer')}
              >
                <ExternalLink size={13} strokeWidth={1.8} />
              </button>
            ) : null}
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
      <ArtifactBody artifact={artifact} mode={mode} load={load} onRetry={onRefresh} />
    </div>
  );
}

function ArtifactBody({
  artifact,
  mode,
  load,
  onRetry,
}: {
  readonly artifact: ArtifactDescriptorWire;
  readonly mode: ArtifactViewMode;
  readonly load: ArtifactLoad;
  readonly onRetry: () => void;
}) {
  if (load.status === 'loading') {
    return (
      <div className="side-body">
        <div className="side-empty" role="status">
          {copy.loading}
        </div>
      </div>
    );
  }
  if (load.status === 'failed') {
    return (
      <div className="side-body">
        <ArtifactRecovery artifact={artifact} failure={load.failure} onRetry={onRetry} />
      </div>
    );
  }
  if (mode === 'raw') {
    return (
      <div className="side-body">
        <RawSource content={load.content} />
      </div>
    );
  }
  if (load.format === 'markdown') {
    return (
      <div className="side-body">
        <Markdown source={load.content} />
      </div>
    );
  }
  return (
    <div className="side-body art-html-body">
      <p className="art-html-note">{copy.htmlStatic}</p>
      {/* The key remounts the frame on every read, so Refresh restores it even when the content
          is unchanged. */}
      <HtmlPreview key={load.revision} name={artifact.name} content={load.content} />
    </div>
  );
}

/**
 * Empty `sandbox`: no scripts, no same origin, no forms, no popups, no top-level navigation. The
 * frame navigating itself is what `staticPreviewDocument` stops.
 */
function HtmlPreview({ name, content }: { readonly name: string; readonly content: string }) {
  const previewHtml = useMemo(() => staticPreviewDocument(content), [content]);
  return (
    <iframe
      className="art-html-frame"
      title={copy.previewTitle(name)}
      sandbox=""
      referrerPolicy="no-referrer"
      srcDoc={previewHtml}
    />
  );
}

function RawSource({ content }: { readonly content: string }) {
  const lines = content.split('\n');
  return (
    <div className="art-raw" data-artifact-raw="true">
      {lines.map((line, index) => (
        <div key={index} className="art-raw-line">
          <span className="art-raw-ln" aria-hidden="true">
            {index + 1}
          </span>
          <span>{line === '' ? ' ' : line}</span>
        </div>
      ))}
    </div>
  );
}

function ArtifactRecovery({
  artifact,
  failure,
  onRetry,
}: {
  readonly artifact: ArtifactDescriptorWire;
  readonly failure: ArtifactReadFailure;
  readonly onRetry: () => void;
}) {
  const { title, body, action } = recoveryText(artifact, failure);
  return (
    <div className="art-recovery" role="alert" data-artifact-failure={failure.kind}>
      <span className="art-recovery-ic">
        <AlertTriangle size={16} strokeWidth={1.8} />
      </span>
      <div className="art-recovery-title">{title}</div>
      <div className="art-recovery-body">{body}</div>
      <button type="button" className="shell-btn" onClick={onRetry}>
        {action}
      </button>
    </div>
  );
}

function recoveryText(
  artifact: ArtifactDescriptorWire,
  failure: ArtifactReadFailure,
): { readonly title: string; readonly body: string; readonly action: string } {
  switch (failure.kind) {
    case 'not_found':
      return artifact.source === 'url'
        ? { title: copy.missing.urlTitle, body: copy.missing.urlBody, action: copy.missing.action }
        : {
            title: copy.missing.fileTitle,
            body: copy.missing.fileBody,
            action: copy.missing.action,
          };
    case 'too_large':
      return {
        title: copy.tooLarge.title,
        body: copy.tooLarge.body(formatBytes(failure.maxBytes ?? guiArtifactMaxBytes)),
        action: copy.unreadable.action,
      };
    case 'unreadable':
      return {
        title: copy.unreadable.title,
        body:
          failure.reason === null
            ? copy.unreadable.reasons.read_failed
            : copy.unreadable.reasons[failure.reason],
        action: copy.unreadable.action,
      };
    case 'failed':
      return {
        title: copy.failed.title,
        body: copy.failed.body(failure.message),
        action: copy.failed.action,
      };
  }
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
