import { useEffect, useRef } from 'react';

import { didPendingActionSettleSuccessfully } from '../context-menu-state.js';
import type { ContextMenuItem } from '../ContextMenu.js';
import { BottomSheet } from './BottomSheet.js';

export interface ActionSheetProps {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly title?: string | undefined;
  readonly ariaLabel?: string | undefined;
  readonly items: readonly ContextMenuItem[];
  /** Failure from the last action, shown inside the sheet that owns the result. */
  readonly error?: string | null | undefined;
  /** The sheet is done with `error`; callers should drop it. */
  readonly onResultDismissed?: (() => void) | undefined;
}

/**
 * Touch action sheet rendering shared `ContextMenuItem` lists inside a `BottomSheet`.
 * Mirrors `ContextMenu`'s pending/error lifecycle (ADR 0004): while an item is
 * `pending`, dismissal is held back, rows go inert, and the running row shows
 * the sweep bar. A successful settlement closes the sheet automatically.
 */
export function ActionSheet({
  open,
  onClose,
  title,
  ariaLabel,
  items,
  error = null,
  onResultDismissed,
}: ActionSheetProps) {
  const pending = items.some((item) => item.pending);
  const previouslyPending = useRef(pending);
  const wasOpen = useRef(open);

  useEffect(() => {
    const settledSuccessfully = didPendingActionSettleSuccessfully({
      previouslyPending: previouslyPending.current,
      pending,
      error: error ?? null,
    });
    previouslyPending.current = pending;
    if (settledSuccessfully && open) {
      onClose();
    }
  }, [error, onClose, open, pending]);

  useEffect(() => {
    if (wasOpen.current && !open && error) {
      onResultDismissed?.();
    } else if (!wasOpen.current && open && error) {
      onResultDismissed?.();
    }
    wasOpen.current = open;
  }, [error, onResultDismissed, open]);

  const handleClose = () => {
    if (pending) return;
    onClose();
  };

  return (
    <BottomSheet
      open={open}
      onClose={handleClose}
      title={title}
      ariaLabel={ariaLabel ?? title}
      dismissible={!pending}
    >
      <div role="menu" className="flex flex-col p-2">
        {items.map((item) => {
          const Icon = item.icon;
          const inert = Boolean(item.disabled || pending);
          return (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={inert}
              onClick={() => {
                if (inert) return;
                item.onSelect();
                if (!item.keepsMenuOpen) {
                  onClose();
                }
              }}
              className={`relative flex min-h-11 w-full items-center gap-3 overflow-hidden rounded-sm px-3 py-2.5 text-left text-[14px] outline-none transition-colors duration-micro ease-expo select-none focus-visible:bg-tint/8 ${
                item.danger ? 'text-error active:bg-error/12' : 'text-fg active:bg-tint/8'
              } ${inert && !item.pending ? 'opacity-40' : ''}`}
            >
              {Icon ? <Icon size={16} className="shrink-0" /> : null}
              <span className="truncate">{item.label}</span>
              {item.pending ? (
                <span
                  aria-hidden
                  className="command-sweep command-sweep-danger command-sweep-pinned"
                />
              ) : null}
            </button>
          );
        })}
        {error ? (
          <p
            role="status"
            className="mt-1 border-t border-line/15 px-3 pt-2.5 pb-1.5 font-mono text-[11px] leading-relaxed text-error"
          >
            {error}
          </p>
        ) : null}
      </div>
    </BottomSheet>
  );
}
