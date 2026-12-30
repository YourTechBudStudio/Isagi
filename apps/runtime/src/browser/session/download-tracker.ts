import type { Readable } from 'node:stream';

import { Effect } from 'effect';

import { BrowserRejected } from '../errors.js';
import type { ChromiumDownloadEvent } from '../host/process.js';
import type { BrowserLiveState, EphemeralOrigin } from '../types.js';
import { sanitizeDownloadFilename, type TrackedDownloadState } from './bridges.js';
import type { BrowserDownloadsStoreShape } from './downloads-gc.js';

export interface DownloadTargetEntry {
  readonly kind: 'durable' | 'ephemeral';
  readonly ephemeralId: string | null;
  readonly ephemeralOrigin: EphemeralOrigin | null;
  readonly openerCdpTargetId: string | null;
  readonly openedAsPopup: boolean;
  readonly popupReadyPublished: boolean;
  readonly liveTarget: unknown | null;
  attachmentReceived: boolean;
  state: BrowserLiveState;
  readonly downloads: Map<string, TrackedDownloadState>;
}

interface DownloadMeta<TEntry extends DownloadTargetEntry> {
  readonly fileName: string;
  readonly entry: TEntry;
}

export interface DownloadTrackerDeps<TEntry extends DownloadTargetEntry> {
  readonly downloadsStore: BrowserDownloadsStoreShape;
  readonly findOwnerByFrameId: (frameId: string) => TEntry | null;
  readonly findOpenerByCdpTarget: (cdpTargetId: string) => TEntry | null;
  readonly disposeAttachmentPopup: (entry: TEntry, ephemId: string) => Effect.Effect<void>;
  readonly broadcastDownload: (entry: TEntry, download: TrackedDownloadState) => void;
  readonly settlePopupLoading: (entry: TEntry) => Effect.Effect<void>;
}

export interface DownloadTracker<TEntry extends DownloadTargetEntry = DownloadTargetEntry> {
  readonly handleDownloadEvent: (event: ChromiumDownloadEvent) => Effect.Effect<void>;
  readonly handleDownloadsExpired: (downloadIds: readonly string[]) => Effect.Effect<void>;
  readonly openDownload: (downloadId: string) => Effect.Effect<
    {
      readonly stream: Readable;
      readonly byteSize: number;
      readonly fileName: string;
    },
    BrowserRejected
  >;
  readonly rebindCompletedDownloads: (previous: TEntry, next: TEntry) => void;
  readonly forgetEntryDownloads: (entry: TEntry) => void;
}

/**
 * Owns per-target download attribution, attachment-popup handoff, expiry withdrawal, and safe
 * download opening (ADR 0010).
 */
export function createDownloadTracker<TEntry extends DownloadTargetEntry>(
  deps: DownloadTrackerDeps<TEntry>,
): DownloadTracker<TEntry> {
  const downloadMeta = new Map<string, DownloadMeta<TEntry>>();

  const handleDownloadEvent = (event: ChromiumDownloadEvent): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (event.kind === 'will_begin') {
        let owner = deps.findOwnerByFrameId(event.frameId);
        // Attachment popup: a pending popup that triggers a download before becoming a surface
        // closes without creating a surface and hands its single download to the opener.
        if (
          owner &&
          owner.kind === 'ephemeral' &&
          owner.ephemeralOrigin === 'pending_popup' &&
          !owner.popupReadyPublished
        ) {
          const popupEntry = owner;
          popupEntry.attachmentReceived = true;
          const opener = popupEntry.openerCdpTargetId
            ? deps.findOpenerByCdpTarget(popupEntry.openerCdpTargetId)
            : null;
          owner = opener;
          if (popupEntry.ephemeralId !== null) {
            yield* deps.disposeAttachmentPopup(popupEntry, popupEntry.ephemeralId);
          }
        }

        if (!owner) {
          yield* Effect.logWarning('Ignoring browser download for unknown frame').pipe(
            Effect.annotateLogs({ frameId: event.frameId }),
          );
          return;
        }

        deps.downloadsStore.markStarted(event.guid);
        const fileName = sanitizeDownloadFilename(event.suggestedFilename);
        const tracked: TrackedDownloadState = {
          downloadId: event.guid,
          fileName,
          state: 'started',
          receivedBytes: 0,
          totalBytes: 0,
        };
        owner.downloads.set(event.guid, tracked);
        downloadMeta.set(event.guid, { fileName, entry: owner });
        deps.broadcastDownload(owner, tracked);

        // If a slow attachment popup already became its own surface at the 2 s fallback before
        // committing any document (no `liveTarget` yet), settle its loading state now.
        if (owner.openedAsPopup && owner.liveTarget === null && owner.state.isLoading) {
          yield* deps.settlePopupLoading(owner);
        }
        return;
      }

      const meta = downloadMeta.get(event.guid);
      if (!meta) return;
      const nextState: TrackedDownloadState['state'] =
        event.state === 'completed'
          ? 'completed'
          : event.state === 'canceled'
            ? 'canceled'
            : 'started';
      if (nextState === 'completed') {
        deps.downloadsStore.markCompleted(event.guid);
      } else if (nextState === 'canceled') {
        deps.downloadsStore.markCanceled(event.guid);
      }
      const updated: TrackedDownloadState = {
        downloadId: event.guid,
        fileName: meta.fileName,
        state: nextState,
        receivedBytes: event.receivedBytes,
        totalBytes: event.totalBytes,
      };
      meta.entry.downloads.set(event.guid, updated);
      deps.broadcastDownload(meta.entry, updated);

      if (
        (nextState === 'completed' || nextState === 'canceled') &&
        meta.entry.openedAsPopup &&
        meta.entry.liveTarget === null &&
        meta.entry.state.isLoading
      ) {
        yield* deps.settlePopupLoading(meta.entry);
      }
    });

  const handleDownloadsExpired = (downloadIds: readonly string[]): Effect.Effect<void> =>
    Effect.sync(() => {
      for (const downloadId of downloadIds) {
        const meta = downloadMeta.get(downloadId);
        if (!meta) continue;
        downloadMeta.delete(downloadId);
        const existing = meta.entry.downloads.get(downloadId);
        meta.entry.downloads.delete(downloadId);
        if (existing) {
          deps.broadcastDownload(meta.entry, {
            ...existing,
            state: 'expired',
          });
        }
      }
    });

  const openDownload: DownloadTracker['openDownload'] = (downloadId) =>
    Effect.gen(function* () {
      const meta = downloadMeta.get(downloadId);
      if (!meta) {
        return yield* new BrowserRejected({
          reason: 'download_not_found',
          message: 'Download was not found.',
        });
      }
      const opened = yield* deps.downloadsStore.openForStreaming(downloadId);
      return {
        stream: opened.stream,
        byteSize: opened.byteSize,
        fileName: meta.fileName,
      };
    });

  const rebindCompletedDownloads = (previous: TEntry, next: TEntry) => {
    for (const [dlId, dl] of previous.downloads) {
      if (dl.state === 'completed') {
        next.downloads.set(dlId, dl);
        downloadMeta.set(dlId, { fileName: dl.fileName, entry: next });
      }
    }
  };

  const forgetEntryDownloads = (entry: TEntry) => {
    for (const downloadId of entry.downloads.keys()) {
      downloadMeta.delete(downloadId);
    }
    entry.downloads.clear();
  };

  return {
    handleDownloadEvent,
    handleDownloadsExpired,
    openDownload,
    rebindCompletedDownloads,
    forgetEntryDownloads,
  };
}
