import { createReadStream, lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Readable } from 'node:stream';

import { Clock, Context, Duration, Effect, Layer } from 'effect';

import { diagnosticPhase } from '../../platform/diagnostics/index.js';
import { runPeriodically } from '../../platform/fibers/index.js';
import {
  DataDirectory,
  emptyOrphanSweepStats,
  listOrphanCandidates,
  openCollectorRoot,
  sweepOrphans,
  type OrphanSweepStats,
} from '../../platform/persistence/index.js';
import { BrowserRejected } from '../errors.js';

export const DOWNLOAD_GC_INTERVAL = Duration.minutes(5);
export const DOWNLOAD_GRACE_MS = 15 * 60 * 1000;

const DOWNLOAD_FILENAME_PATTERN = /^[0-9a-f-]{8,64}(?:\.crdownload)?$/iu;
const DOWNLOAD_GUID_PATTERN = /^[0-9a-f-]{8,64}$/iu;

export function isDownloadFileName(name: string): boolean {
  return DOWNLOAD_FILENAME_PATTERN.test(name);
}

export function downloadGuidFromFileName(name: string): string {
  return name.endsWith('.crdownload') ? name.slice(0, -'.crdownload'.length) : name;
}

export interface OpenedDownloadStream {
  readonly stream: Readable;
  readonly byteSize: number;
}

export interface BrowserDownloadsStoreShape {
  readonly downloadsDir: string;
  readonly ensureDirectory: () => void;
  readonly markStarted: (downloadId: string) => void;
  readonly markCompleted: (downloadId: string, nowMs?: number) => void;
  readonly markCanceled: (downloadId: string) => void;
  readonly openForStreaming: (
    downloadId: string,
  ) => Effect.Effect<OpenedDownloadStream, BrowserRejected>;
  readonly onExpired: (listener: (downloadIds: readonly string[]) => void) => () => void;
}

export interface BrowserDownloadsStoreInstance {
  readonly service: BrowserDownloadsStoreShape;
  readonly collectGarbage: (input: {
    readonly nowMs: number;
    readonly minAgeMs?: number;
  }) => Effect.Effect<OrphanSweepStats>;
}

/**
 * ADR 0010 flat-file downloads store and orphan collector for `<dataRoot>/browsers/downloads/`.
 *
 * Chromium writes `<guid>.crdownload` while downloading and renames it to `<guid>` on completion.
 * Display filenames live in memory in `BrowserService`. The collector removes files older than
 * `DOWNLOAD_GRACE_MS` (15 minutes) that are not:
 * - currently downloading (`activeGuids`),
 * - completed within the grace period (`completedAtMs`),
 * - currently streaming over HTTP (`streamingCounts`), or
 * - released while a sweep is running (`releasedDuringSweep`).
 *
 * When a completed download expires and its file is removed (or already gone), registered
 * `onExpired` listeners are notified so connected viewers withdraw the `Save` button.
 */
export function makeBrowserDownloadsStore(dataRoot: string): BrowserDownloadsStoreInstance {
  const downloadsDir = join(dataRoot, 'browsers', 'downloads');
  const activeGuids = new Set<string>();
  const completedAtMs = new Map<string, number>();
  const streamingCounts = new Map<string, number>();
  const expiredListeners = new Set<(downloadIds: readonly string[]) => void>();

  let releasedDuringSweep: Set<string> | null = null;
  let sweeping = false;

  const noteReleased = (downloadId: string) => {
    releasedDuringSweep?.add(downloadId);
  };

  const ensureDirectory = () => {
    mkdirSync(downloadsDir, { recursive: true, mode: 0o700 });
  };

  const markStarted = (downloadId: string) => {
    activeGuids.add(downloadId);
    completedAtMs.delete(downloadId);
  };

  const markCompleted = (downloadId: string, nowMs = Date.now()) => {
    if (activeGuids.delete(downloadId)) {
      noteReleased(downloadId);
    }
    completedAtMs.set(downloadId, nowMs);
  };

  const markCanceled = (downloadId: string) => {
    if (activeGuids.delete(downloadId)) {
      noteReleased(downloadId);
    }
    completedAtMs.delete(downloadId);
  };

  const openForStreaming = (
    downloadId: string,
  ): Effect.Effect<OpenedDownloadStream, BrowserRejected> =>
    Effect.suspend(() => {
      if (!DOWNLOAD_GUID_PATTERN.test(downloadId)) {
        return Effect.fail(
          new BrowserRejected({
            reason: 'download_not_found',
            message: 'Download was not found.',
          }),
        );
      }
      const filePath = join(downloadsDir, downloadId);
      let stat;
      try {
        stat = lstatSync(filePath);
      } catch {
        return Effect.fail(
          new BrowserRejected({
            reason: 'download_not_found',
            message: 'Download file is no longer available.',
          }),
        );
      }
      if (!stat.isFile()) {
        return Effect.fail(
          new BrowserRejected({
            reason: 'download_not_found',
            message: 'Download file is no longer available.',
          }),
        );
      }

      streamingCounts.set(downloadId, (streamingCounts.get(downloadId) ?? 0) + 1);
      const stream = createReadStream(filePath);
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        const current = streamingCounts.get(downloadId) ?? 0;
        if (current <= 1) {
          streamingCounts.delete(downloadId);
          noteReleased(downloadId);
        } else {
          streamingCounts.set(downloadId, current - 1);
        }
      };
      stream.once('close', release);
      stream.once('error', release);
      stream.once('end', release);

      return Effect.succeed({
        stream,
        byteSize: stat.size,
      });
    });

  const onExpired = (listener: (downloadIds: readonly string[]) => void): (() => void) => {
    expiredListeners.add(listener);
    return () => {
      expiredListeners.delete(listener);
    };
  };

  const collectGarbage = Effect.fnUntraced(function* (input: {
    readonly nowMs: number;
    readonly minAgeMs?: number;
  }) {
    if (sweeping) return emptyOrphanSweepStats;
    const minAgeMs = input.minAgeMs ?? DOWNLOAD_GRACE_MS;
    sweeping = true;
    releasedDuringSweep = new Set<string>();
    const expiredGuids = new Set<string>();

    try {
      const rootResult = yield* openCollectorRoot(
        dataRoot,
        ['browsers', 'downloads'],
        'Browser Downloads GC',
      );
      if (rootResult.status !== 'ready') {
        // If the directory is absent, any completed download past grace is no longer available.
        if (rootResult.status === 'absent') {
          for (const [guid, completedAt] of completedAtMs) {
            if (
              !activeGuids.has(guid) &&
              !streamingCounts.has(guid) &&
              !releasedDuringSweep.has(guid) &&
              input.nowMs - completedAt >= minAgeMs
            ) {
              completedAtMs.delete(guid);
              expiredGuids.add(guid);
            }
          }
        }
        return emptyOrphanSweepStats;
      }

      const listing = yield* listOrphanCandidates(
        rootResult.directory,
        'file',
        isDownloadFileName,
        'Browser Downloads GC',
      );
      if (listing.status !== 'listed') {
        return emptyOrphanSweepStats;
      }

      const presentGuids = new Set(listing.candidates.map((c) => downloadGuidFromFileName(c.name)));

      const stats = yield* sweepOrphans({
        label: 'Browser Downloads GC',
        candidates: listing.candidates,
        minAgeMs,
        nowMs: input.nowMs,
        isLive: (candidate) => {
          const guid = downloadGuidFromFileName(candidate.name);
          if (activeGuids.has(guid)) return true;
          if ((streamingCounts.get(guid) ?? 0) > 0) return true;
          if (releasedDuringSweep?.has(guid)) return true;
          const completedAt = completedAtMs.get(guid);
          if (completedAt !== undefined && input.nowMs - completedAt < minAgeMs) {
            return true;
          }
          return false;
        },
      });

      for (const deletedName of stats.deleted) {
        const guid = downloadGuidFromFileName(deletedName);
        if (completedAtMs.delete(guid)) {
          expiredGuids.add(guid);
        }
      }

      // Also expire any completed download whose file vanished on disk and is past grace.
      for (const [guid, completedAt] of completedAtMs) {
        if (
          !presentGuids.has(guid) &&
          !activeGuids.has(guid) &&
          !streamingCounts.has(guid) &&
          !releasedDuringSweep.has(guid) &&
          input.nowMs - completedAt >= minAgeMs
        ) {
          completedAtMs.delete(guid);
          expiredGuids.add(guid);
        }
      }

      return stats;
    } finally {
      sweeping = false;
      releasedDuringSweep = null;
      if (expiredGuids.size > 0) {
        const ids = [...expiredGuids];
        for (const listener of expiredListeners) {
          listener(ids);
        }
      }
    }
  });

  return {
    service: {
      downloadsDir,
      ensureDirectory,
      markStarted,
      markCompleted,
      markCanceled,
      openForStreaming,
      onExpired,
    },
    collectGarbage,
  };
}

const make = Effect.gen(function* () {
  const dataDir = yield* DataDirectory;
  const store = makeBrowserDownloadsStore(dataDir.paths.root);
  yield* runPeriodically(
    'Browser Downloads GC',
    DOWNLOAD_GC_INTERVAL,
    diagnosticPhase(
      'browser.downloads_gc',
      {},
      Effect.flatMap(Clock.currentTimeMillis, (nowMs) => store.collectGarbage({ nowMs })),
    ),
  );
  return store.service;
});

export class BrowserDownloadsStore extends Context.Service<
  BrowserDownloadsStore,
  BrowserDownloadsStoreShape
>()('isagi/runtime/browser/BrowserDownloadsStore') {
  static readonly layer = Layer.effect(BrowserDownloadsStore, make);
}
