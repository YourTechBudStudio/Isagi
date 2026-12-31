import { AlertTriangle } from 'lucide-react';

import { guiArtifactMaxBytes, type ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { artifactCopy as copy } from '../../copy/index.js';
import type { ArtifactReadFailure } from '../../lib/chat/artifacts.js';
import { formatBytes } from '../../lib/chat/draft-store.js';
import type { ArtifactLoad } from './artifact-model.js';

/** An artifact's source, or why there is none. */
export function RawArtifact({
  artifact,
  load,
  onRetry,
}: {
  readonly artifact: ArtifactDescriptorWire;
  readonly load: ArtifactLoad;
  readonly onRetry: () => void;
}) {
  return (
    <div className="side-body">
      {load.status === 'loading' ? (
        <div className="side-empty" role="status">
          {copy.loading}
        </div>
      ) : load.status === 'failed' ? (
        <ArtifactRecovery artifact={artifact} failure={load.failure} onRetry={onRetry} />
      ) : (
        <RawSource content={load.content} />
      )}
    </div>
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

export function ArtifactRecovery({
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
