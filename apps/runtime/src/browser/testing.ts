import { Effect, Layer } from 'effect';

import { BrowserRejected } from './errors.js';
import { BrowserDownloadsStore } from './session/downloads-gc.js';

/**
 * Test-only seams for other modules' tests (`environment/testing.ts`, etc.).
 * Never imported by production code.
 */
export {
  BrowserTargetDriver,
  type BrowserTargetCallbacks,
  type BrowserTargetDriverShape,
  type LiveBrowserTarget,
  type TargetEvent,
} from './session/target.js';
export { BrowserDownloadsStore, makeBrowserDownloadsStore } from './session/downloads-gc.js';

export const stubBrowserDownloadsStoreLayer = Layer.succeed(
  BrowserDownloadsStore,
  BrowserDownloadsStore.of({
    downloadsDir: '/tmp/isagi-stub-downloads',
    ensureDirectory: () => {},
    markStarted: () => {},
    markCompleted: () => {},
    markCanceled: () => {},
    openForStreaming: () =>
      Effect.fail(
        new BrowserRejected({
          reason: 'download_not_found',
          message: 'Download was not found.',
        }),
      ),
    onExpired: () => () => {},
  }),
);
