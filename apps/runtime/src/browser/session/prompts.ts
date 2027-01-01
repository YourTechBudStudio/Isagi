import type { BrowserPageFocus } from '@isagi/shared/contracts';

import type { BrowserViewerHandle } from '../types.js';
import type {
  OpenDialogState,
  OpenFileChooserState,
  OpenSelectMenuState,
  TrackedDownloadState,
} from './bridges.js';
import type { BrowserDownloadsStoreShape } from './downloads-gc.js';

export interface ViewerSlot {
  readonly handle: BrowserViewerHandle;
}

export interface PromptStateEntry {
  readonly viewers: ReadonlyMap<string, ViewerSlot>;
  openDialog: OpenDialogState | null;
  openSelectMenu: OpenSelectMenuState | null;
  openFileChooser: OpenFileChooserState | null;
  pageFocus: BrowserPageFocus | null;
  readonly downloads: Map<string, TrackedDownloadState>;
}

/**
 * Invokes a viewer callback across all attached viewers of a target, isolating any callback error.
 */
export function notifyViewers(
  viewers: ReadonlyMap<string, ViewerSlot>,
  call: (viewer: BrowserViewerHandle) => void,
): void {
  for (const viewer of viewers.values()) {
    try {
      call(viewer.handle);
    } catch {
      // isolate viewer callback errors
    }
  }
}

/**
 * Replays all currently open prompts, the focused field and available downloads to a newly attached
 * viewer so late/reconnecting viewers never miss a blocking dialog, menu, file chooser, or download.
 */
export function replayOpenPromptsToViewer(
  entry: PromptStateEntry,
  viewer: BrowserViewerHandle,
): void {
  try {
    if (entry.openDialog) viewer.onDialog?.(entry.openDialog);
    if (entry.openSelectMenu) viewer.onSelectMenu?.(entry.openSelectMenu);
    if (entry.openFileChooser) viewer.onFileChooser?.(entry.openFileChooser);
    // Sent even when nothing has focus: a viewer that reconnects may remember a field that lost it.
    viewer.onPageFocus?.(entry.pageFocus);
    for (const download of entry.downloads.values()) {
      if (download.state === 'started' || download.state === 'completed') {
        viewer.onDownload?.(download);
      }
    }
  } catch {
    // isolate viewer callback errors
  }
}

/**
 * Clears live-window prompts (dialog, `<select>`, file chooser) and the focused field on crash, restart, or close
 * so no viewer sees a prompt for a page that no longer exists. Completed downloads stay
 * available until they expire as long as the pane exists.
 */
export function clearLivePrompts(
  entry: PromptStateEntry,
  downloadsStore: Pick<BrowserDownloadsStoreShape, 'markCanceled'>,
  cancelInFlightDownloads: boolean,
): void {
  if (entry.openDialog) {
    const id = entry.openDialog.dialogId;
    entry.openDialog = null;
    notifyViewers(entry.viewers, (v) => v.onDialogClosed?.(id));
  }
  if (entry.openSelectMenu) {
    const id = entry.openSelectMenu.selectId;
    entry.openSelectMenu = null;
    notifyViewers(entry.viewers, (v) => v.onSelectMenuClosed?.(id));
  }
  if (entry.openFileChooser) {
    const id = entry.openFileChooser.chooserId;
    entry.openFileChooser = null;
    notifyViewers(entry.viewers, (v) => v.onFileChooserClosed?.(id));
  }
  if (entry.pageFocus) {
    entry.pageFocus = null;
    notifyViewers(entry.viewers, (v) => v.onPageFocus?.(null));
  }
  if (cancelInFlightDownloads) {
    for (const [id, dl] of entry.downloads) {
      if (dl.state === 'started') {
        const canceled: TrackedDownloadState = { ...dl, state: 'canceled' };
        entry.downloads.set(id, canceled);
        downloadsStore.markCanceled(id);
        notifyViewers(entry.viewers, (v) => v.onDownload?.(canceled));
      }
    }
  }
}
