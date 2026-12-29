import { chatRewindCopy } from '../../copy/index.js';
import type { RewindPreviewView } from './rewind-extent.js';

export interface RewindStripProps {
  readonly harnessName: string;
  readonly supportsFiles: boolean;
  /** 1-based ordinal of the selected user turn among eligible turns. */
  readonly turnIndex: number;
  readonly totalTurns: number;
  readonly preview: RewindPreviewView;
  readonly pending: 'conversation' | 'files' | null;
  readonly error: string | null;
  readonly onCancel: () => void;
  readonly onRewindConversation: () => void;
  readonly onRewindWithCode: () => void;
  readonly onRetryPreview: () => void;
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
  preview,
  pending,
  error,
  onCancel,
  onRewindConversation,
  onRewindWithCode,
  onRetryPreview,
}: RewindStripProps) {
  const busy = pending !== null;
  const ready = preview.status === 'ready' ? preview : null;
  const changedFiles =
    ready?.filesStatus === 'checked' && ready.files !== null && ready.files.count > 0
      ? ready.files
      : null;
  const headline =
    preview.status === 'ready'
      ? chatRewindCopy.headline(preview.discardedTurns)
      : preview.status === 'loading'
        ? chatRewindCopy.checkingExtent
        : chatRewindCopy.extentUnknown;
  const shownError = error ?? (preview.status === 'failed' ? preview.message : null);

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
            <span>{headline}</span>
          </div>
          <span className="rewind-kbd">
            {preview.status === 'failed' ? chatRewindCopy.kbdHintRetry : chatRewindCopy.kbdHint}
          </span>
        </div>
        <div className="rewind-bottom-row">
          <div className="rewind-detail">
            {ready !== null && ready.promptsBeforeTarget > 0 ? (
              <span>{chatRewindCopy.unansweredRemoved(ready.promptsBeforeTarget)}</span>
            ) : null}
            {!supportsFiles ? (
              <span>{chatRewindCopy.filesKept}</span>
            ) : preview.status === 'loading' ? (
              <span>{chatRewindCopy.checkingFiles}</span>
            ) : changedFiles !== null ? (
              <>
                <span>{chatRewindCopy.filesEdited(harnessName, changedFiles.count)}</span>
                <span className="rewind-diff-stat">
                  <span className="add">+{changedFiles.insertions}</span>
                  <span className="del">−{changedFiles.deletions}</span>
                </span>
              </>
            ) : ready?.filesStatus === 'checked' ? (
              <span>{chatRewindCopy.noFilesEdited(harnessName)}</span>
            ) : (
              <span>{chatRewindCopy.filesUnknown}</span>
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
                disabled={busy || changedFiles === null}
                onClick={onRewindWithCode}
              >
                {pending === 'files' ? chatRewindCopy.rewinding : chatRewindCopy.rewindWithCode}
              </button>
            ) : null}
            {preview.status === 'failed' ? (
              <button
                type="button"
                className="rewind-strip-btn"
                disabled={busy}
                onClick={onRetryPreview}
              >
                {chatRewindCopy.checkAgain}
              </button>
            ) : (
              <button
                type="button"
                className="rewind-strip-btn"
                disabled={busy || ready === null}
                onClick={onRewindConversation}
              >
                {pending === 'conversation'
                  ? chatRewindCopy.rewinding
                  : chatRewindCopy.rewindConversation}
              </button>
            )}
          </div>
        </div>
      </div>
      {shownError !== null ? (
        <div className="rewind-strip-error" role="alert">
          {shownError}
        </div>
      ) : null}
    </section>
  );
}
