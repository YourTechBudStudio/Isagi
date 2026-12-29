import { Pencil, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import type { QueuedPromptWire } from '@isagi/shared/contracts';

import { queueStripCopy as copy } from '../../copy/index.js';

export interface QueueStripProps {
  readonly items: readonly QueuedPromptWire[];
  /** True when the session settled without auto-dispatching (e.g. after interrupt or error). */
  readonly paused: boolean;
  readonly onUpdate: (promptId: string, prompt: string) => Promise<void>;
  readonly onDelete: (promptId: string) => Promise<void>;
  readonly onSendNext: () => Promise<void>;
}

function previewText(item: QueuedPromptWire): string {
  const modifiers = item.modifiers.map((m) => (m.name.startsWith('/') ? m.name : `/${m.name}`));
  const parts = [...modifiers, item.prompt.trim()].filter((part) => part.length > 0);
  if (parts.length > 0) return parts.join(' ');
  if (item.attachments.length > 0) {
    return item.attachments.map((attachment) => attachment.filename).join(', ');
  }
  return item.prompt;
}

/**
 * Runtime-owned queued prompts docked onto the composer's top edge (Variant A stepped stack).
 * Expanded by default so queued follow-ups stay visible, collapsible on click, with 2-line
 * clamped previews and inline edit / delete controls that never disturb the active composer draft.
 */
export function QueueStrip({ items, paused, onUpdate, onDelete, onSendNext }: QueueStripProps) {
  const [open, setOpen] = useState(true);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);
  const [sendingNext, setSendingNext] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editInputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    if (editingId !== null && !items.some((item) => item.id === editingId)) {
      setEditingId(null);
      setEditDraft('');
    }
  }, [items, editingId]);

  useEffect(() => {
    const input = editInputRef.current;
    if (editingId !== null && input !== null) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    }
  }, [editingId]);

  if (items.length === 0) return null;

  const firstPreview = previewText(items[0]!);

  const startEdit = (item: QueuedPromptWire) => {
    setError(null);
    setEditingId(item.id);
    setEditDraft(item.prompt);
  };

  const cancelEdit = () => {
    setError(null);
    setEditingId(null);
    setEditDraft('');
  };

  const saveEdit = async (item: QueuedPromptWire) => {
    const trimmed = editDraft.trim();
    if (trimmed === item.prompt.trim()) {
      cancelEdit();
      return;
    }
    if (trimmed.length === 0) {
      if (item.attachments.length === 0 && item.modifiers.length === 0) {
        await handleDelete(item.id);
      } else {
        cancelEdit();
      }
      return;
    }
    setBusyId(item.id);
    setError(null);
    try {
      await onUpdate(item.id, editDraft);
      setEditingId(null);
      setEditDraft('');
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleDelete = async (promptId: string) => {
    setBusyId(promptId);
    setError(null);
    try {
      await onDelete(promptId);
      if (editingId === promptId) {
        setEditingId(null);
        setEditDraft('');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const handleSendNext = async () => {
    setSendingNext(true);
    setError(null);
    try {
      await onSendNext();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSendingNext(false);
    }
  };

  return (
    <div className="deck-strip queue-strip" data-paused={paused ? 'true' : undefined}>
      <div className="queue-strip-head">
        <button
          type="button"
          className="queue-strip-toggle"
          aria-expanded={open}
          onClick={() => setOpen((current) => !current)}
        >
          <span className="queue-strip-tag">
            <span aria-hidden="true">↳</span> {copy.label(items.length)}
            {paused ? ` · ${copy.paused}` : ''}
          </span>
          <span className="queue-strip-summary">{open ? '' : firstPreview}</span>
          <span className="queue-strip-caret" aria-hidden="true">
            {open ? '▾' : '▸'}
          </span>
        </button>
        {paused ? (
          <button
            type="button"
            className="queue-strip-send-next"
            disabled={sendingNext}
            onClick={() => void handleSendNext()}
          >
            {copy.sendNext}
          </button>
        ) : null}
      </div>
      <div
        className="queue-strip-body-wrap"
        data-open={open ? 'true' : 'false'}
        inert={!open}
        aria-hidden={!open}
      >
        <div className="queue-strip-body-inner">
          {error !== null ? (
            <div className="queue-strip-error" role="alert">
              {error}
            </div>
          ) : null}
          <ul className="queue-strip-list">
            {items.map((item, index) => {
              const isEditing = editingId === item.id;
              const isBusy = busyId === item.id || sendingNext;
              return (
                <li key={item.id} className="queue-strip-row">
                  <span className="queue-strip-idx" aria-hidden="true">
                    {index + 1}.
                  </span>
                  {isEditing ? (
                    <div className="queue-strip-edit-wrap">
                      <textarea
                        ref={editInputRef}
                        className="queue-strip-edit-input"
                        value={editDraft}
                        disabled={isBusy}
                        onChange={(event) => setEditDraft(event.currentTarget.value)}
                        onKeyDown={(event) => {
                          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
                          if (event.key === 'Escape') {
                            event.preventDefault();
                            cancelEdit();
                          } else if (event.key === 'Enter' && !event.shiftKey) {
                            event.preventDefault();
                            void saveEdit(item);
                          }
                        }}
                      />
                      <div className="queue-strip-edit-bar">
                        <button
                          type="button"
                          className="queue-strip-edit-btn"
                          disabled={isBusy}
                          onClick={cancelEdit}
                        >
                          {copy.cancel}
                        </button>
                        <button
                          type="button"
                          className="queue-strip-edit-btn is-save"
                          disabled={isBusy}
                          onClick={() => void saveEdit(item)}
                        >
                          {copy.save}
                        </button>
                      </div>
                    </div>
                  ) : (
                    <>
                      <div className="queue-strip-text">{previewText(item)}</div>
                      <span className="queue-strip-actions">
                        {item.kind !== 'compact' ? (
                          <button
                            type="button"
                            className="queue-strip-icon-btn"
                            aria-label={copy.edit}
                            title={copy.edit}
                            disabled={isBusy}
                            onClick={() => startEdit(item)}
                          >
                            <Pencil size={12} aria-hidden="true" />
                          </button>
                        ) : null}
                        <button
                          type="button"
                          className="queue-strip-icon-btn is-danger"
                          aria-label={copy.remove}
                          title={copy.remove}
                          disabled={isBusy}
                          onClick={() => void handleDelete(item.id)}
                        >
                          <X size={12} aria-hidden="true" />
                        </button>
                      </span>
                    </>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </div>
  );
}
