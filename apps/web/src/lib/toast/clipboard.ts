import type { AtomRegistry } from 'effect/reactivity';

import { toastCopy } from '../../copy/index.js';
import { showToast } from './store.js';

/** One fixed id: repeated clipboard failures replace the toast instead of stacking. */
const CLIPBOARD_WRITE_FAILED_TOAST_ID = 'clipboard-write-failed';

/**
 * Reports a failed clipboard write when the triggering surface is gone or out-of-band (a closed
 * context menu, a terminal copy shortcut, or an OSC 52 write).
 */
export function clipboardWriteFailedToast(registry: AtomRegistry.AtomRegistry): void {
  showToast(registry, {
    id: CLIPBOARD_WRITE_FAILED_TOAST_ID,
    kind: 'warning',
    title: toastCopy.clipboardWriteFailed.title,
    subtitle: toastCopy.clipboardWriteFailed.subtitle,
  });
}
