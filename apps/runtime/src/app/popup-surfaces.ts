import { Effect, Layer, Stream } from 'effect';

import { BrowserService } from '../browser/index.js';
import { SurfaceService } from '../environment/index.js';
import { describeOperationalCause } from '../platform/diagnostics/index.js';

/**
 * Composition-root bridge between `browser/` and `environment/` (program design §2.2, §4.3):
 * `browser/` never imports `environment/`, so this scoped layer subscribes to
 * `BrowserService.popupEvents` during layer build and turns popup lifecycle events into
 * `SurfaceService` placements and removals.
 */
export const PopupSurfacesLayer = Layer.effectDiscard(
  Effect.gen(function* () {
    const browsers = yield* BrowserService;
    const surfaces = yield* SurfaceService;
    const scope = yield* Effect.scope;

    yield* Stream.runForEach(browsers.popupEvents, (event) => {
      if (event.kind === 'popup_ready') {
        return surfaces
          .openBrowserPopup({
            worktreeId: event.worktreeId,
            ephemeralTargetId: event.ephemeralTargetId,
            url: event.url,
            title: event.title,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.logWarning('Failed to open surface for browser popup').pipe(
                Effect.annotateLogs({
                  worktreeId: event.worktreeId,
                  targetId: event.ephemeralTargetId,
                  cause: describeOperationalCause(error),
                }),
              ),
            ),
            Effect.asVoid,
            Effect.forkIn(scope),
          );
      }

      return surfaces.closeBrowserPopupSession(event.browserSessionId).pipe(
        Effect.catch((error) =>
          Effect.logWarning('Failed to close surface for browser popup').pipe(
            Effect.annotateLogs({
              browserSessionId: event.browserSessionId,
              cause: describeOperationalCause(error),
            }),
          ),
        ),
        Effect.forkIn(scope),
      );
    }).pipe(Effect.forkIn(scope));
  }),
);
