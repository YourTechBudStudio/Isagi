import type { PreviewGuiRewindOutput, RewindFilesPreviewWire } from '@isagi/shared/contracts';

import { chatRewindCopy } from '../../copy/index.js';

export interface RewindStripProps {
  readonly harnessName: string;
  readonly supportsFiles: boolean;
  /** 1-based ordinal of the selected user turn among eligible turns. */
  readonly turnIndex: number;
  readonly totalTurns: number;
  /** Number of eligible turns (including the selected one) that will be discarded. */
  readonly discardedTurns: number;
  readonly previewLoading: boolean;
  readonly filesStatus: PreviewGuiRewindOutput['filesStatus'] | null;
  readonly filesPreview: RewindFilesPreviewWire | null;
  readonly pending: 'conversation' | 'files' | null;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onRewindConversation: () => void;
  readonly onRewindWithCode: () => void;
}

/**
 * Balanced two-row confirmation strip docked onto the composer's top edge (same stepped-stack
 * geometry as `TodoStrip` and `PlanStrip`).
 */
export function RewindStrip({
  harnessName,
  supportsFiles,
  turnIndex,
  totalTurns,
  discardedTurns,
  previewLoading,
  filesStatus,
  filesPreview,
  pending,
  error,
  onCancel,
  onRewindConversation,
  onRewindWithCode,
}: RewindStripProps) {
  const busy = pending !== null;
  const canRevertFiles =
    supportsFiles && filesStatus === 'checked' && filesPreview !== null && filesPreview.count > 0;

  return (
    <section className="rewind-strip" role="region" aria-label={chatRewindCopy.rewindConversation}>
      {busy ? (
        <div
          className={`command-sweep ${pending === 'files' ? 'command-sweep-danger' : ''}`}
          aria-hidden="true"
        />
      ) : null}
      <div className="rewind-strip-inner">
        <div className="rewind-top-row">
          <div className="rewind-headline">
            <span className="rewind-tag">{chatRewindCopy.tag(turnIndex, totalTurns)}</span>
            <span>{chatRewindCopy.headline(discardedTurns)}</span>
          </div>
          <span className="rewind-kbd">{chatRewindCopy.kbdHint}</span>
        </div>
        <div className="rewind-bottom-row">
          <div className="rewind-detail">
            {supportsFiles ? (
              previewLoading ? (
                <span>{chatRewindCopy.checkingFiles}</span>
              ) : filesStatus === 'checked' && filesPreview !== null && filesPreview.count > 0 ? (
                <>
                  <span>{chatRewindCopy.filesEdited(harnessName, filesPreview.count)}</span>
                  <span className="rewind-diff-stat">
                    <span className="add">+{filesPreview.insertions}</span>
                    <span className="del">−{filesPreview.deletions}</span>
                  </span>
                </>
              ) : filesStatus === 'checked' ? (
                <span>{chatRewindCopy.noFilesEdited(harnessName)}</span>
              ) : (
                <span>{chatRewindCopy.filesUnknown}</span>
              )
            ) : (
              <span>{chatRewindCopy.filesKept}</span>
            )}
          </div>
          <div className="rewind-actions">
            <button
              type="button"
              className="rewind-strip-btn ghost"
              disabled={busy}
              onClick={onCancel}
            >
              {chatRewindCopy.cancel}
            </button>
            {supportsFiles ? (
              <button
                type="button"
                className="rewind-strip-btn danger"
                disabled={busy || previewLoading || !canRevertFiles}
                onClick={onRewindWithCode}
              >
                {pending === 'files' ? chatRewindCopy.rewinding : chatRewindCopy.rewindWithCode}
              </button>
            ) : null}
            <button
              type="button"
              className="rewind-strip-btn"
              disabled={busy}
              onClick={onRewindConversation}
            >
              {pending === 'conversation'
                ? chatRewindCopy.rewinding
                : chatRewindCopy.rewindConversation}
            </button>
          </div>
        </div>
      </div>
      {error !== null ? (
        <div className="rewind-strip-error" role="alert">
          {error}
        </div>
      ) : null}
    </section>
  );
}
