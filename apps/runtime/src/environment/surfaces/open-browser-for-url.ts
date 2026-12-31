import { Effect } from 'effect';

import type { OpenBrowserForUrlInput, OpenBrowserForUrlOutput } from '@isagi/shared/contracts';

import { BrowserRejected, durableTargetId } from '../../browser/index.js';
import type { EntityLock } from '../../platform/locks/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import type { SurfaceError } from './errors.js';
import { openBrowser, type OpenBrowserDependencies } from './open-browser.js';

export interface BrowserPaneCandidate {
  readonly paneId: number;
  /** Where the page is now, or `null` for a blank pane. */
  readonly url: string | null;
  /** False when the pane is agent-controlled (focus-only match allowed, navigation skipped). */
  readonly canNavigate?: boolean;
}

export type BrowserPaneMatch<C> =
  | { readonly kind: 'focus'; readonly pane: C }
  | { readonly kind: 'navigate'; readonly pane: C };

const withoutTrailingSlash = (path: string) => (path.endsWith('/') ? path.slice(0, -1) : path);

const portOf = (url: URL) => url.port || (url.protocol === 'https:' ? '443' : '80');

function isSameApp(page: URL, badge: URL): boolean {
  return (
    (page.protocol === 'http:' || page.protocol === 'https:') &&
    page.hostname === badge.hostname &&
    portOf(page) === portOf(badge)
  );
}

/**
 * Which existing pane a command's URL belongs in, so a badge never opens a second browser for the same app:
 *
 * 1. A page already at the badge's path or below it is focused as it is.
 * 2. Otherwise a page of the same app (host and port) is navigated.
 * 3. Otherwise the focused pane is used if it is blank.
 *
 * Ties go to the exact path (step 1 only), then the focused pane, then surface order. A badge for `/` covers its whole
 * port, so clicking it with any page of that app open only focuses the pane.
 */
export function matchBrowserPane<C extends BrowserPaneCandidate>(
  candidates: readonly C[],
  badgeUrl: string,
  preferredPaneId: number | null,
): BrowserPaneMatch<C> | null {
  const badge = new URL(badgeUrl);
  const base = withoutTrailingSlash(badge.pathname);
  const sameApp = candidates.flatMap((pane) => {
    if (pane.url === null || !URL.canParse(pane.url)) return [];
    const page = new URL(pane.url);
    return isSameApp(page, badge) ? [{ pane, path: page.pathname }] : [];
  });
  const preferred = <T extends { readonly pane: C }>(matches: readonly T[]) =>
    matches.find((match) => match.pane.paneId === preferredPaneId) ?? matches[0];

  const under = sameApp.filter(({ path }) => path === base || path.startsWith(`${base}/`));
  const exact = under.filter(({ path }) => withoutTrailingSlash(path) === base);
  const focus = preferred(exact) ?? preferred(under);
  if (focus) return { kind: 'focus', pane: focus.pane };

  const navigate = preferred(sameApp.filter(({ pane }) => pane.canNavigate !== false));
  if (navigate) return { kind: 'navigate', pane: navigate.pane };

  const blank = candidates.find(
    (pane) => pane.paneId === preferredPaneId && pane.url === null && pane.canNavigate !== false,
  );
  return blank ? { kind: 'navigate', pane: blank } : null;
}

/**
 * Focuses, navigates or creates the browser pane for a command's URL.
 *
 * One worktree at a time, so a double click cannot create two panes. The lock covers matching and placement only: a
 * navigation is started here, never waited for.
 */
export const openBrowserForUrl = Effect.fnUntraced(function* (
  deps: OpenBrowserDependencies & { readonly entityLock: EntityLock['Service'] },
  input: OpenBrowserForUrlInput,
): Effect.fn.Return<OpenBrowserForUrlOutput, DatabaseError | SurfaceError | BrowserRejected> {
  const { repository, browsers, entityLock } = deps;
  const { worktreeId, preferredPaneId } = input;
  const url = yield* browsers.validateUserUrl(input.url);
  if (!/^https?:/u.test(url)) {
    return yield* new BrowserRejected({
      reason: 'scheme_not_allowed',
      message: 'A command URL must be http or https.',
    });
  }

  return yield* entityLock.withLock({ kind: 'browser_open_for_url', id: worktreeId }, () =>
    Effect.gen(function* () {
      const placed = yield* repository.listPlacedBrowserSessions(worktreeId);
      const facts = yield* browsers.factsForSessions(placed.map((pane) => pane.session));
      let candidates = placed.map((pane, index) => ({
        browserSessionId: pane.session.id,
        surfaceId: pane.surfaceId,
        paneId: pane.paneId,
        url: facts[index]?.lastUrl ?? null,
        canNavigate: facts[index]?.control?.mode !== 'agent',
      }));

      for (;;) {
        const match = matchBrowserPane(candidates, url, preferredPaneId);
        if (match === null) {
          const opened = yield* openBrowser(deps, {
            worktreeId,
            placement: { kind: 'new_surface' },
            initialUrl: url,
          }).pipe(
            Effect.catchTags({
              BrowserUnavailable: (e) =>
                Effect.fail(
                  new BrowserRejected({
                    reason: 'browser_unavailable',
                    message: 'Chromium is not ready yet.',
                    diagnostic: e.diagnostic,
                  }),
                ),
              BrowserLaunchFailed: (e) =>
                Effect.fail(
                  new BrowserRejected({
                    reason: 'browser_unavailable',
                    message: 'Could not start or reach Chromium.',
                    diagnostic: e.diagnostic,
                  }),
                ),
              BrowserHostSetupRequired: (e) =>
                Effect.fail(
                  new BrowserRejected({
                    reason: 'browser_unavailable',
                    message: 'Host setup is required before Chromium can run.',
                    diagnostic: e.diagnostic,
                  }),
                ),
            }),
          );
          return { ...opened, reused: false };
        }
        const { browserSessionId, surfaceId, paneId } = match.pane;
        const targetId = durableTargetId(browserSessionId);
        if (match.kind === 'navigate') {
          const navigated = yield* browsers.navigate(targetId, url).pipe(
            Effect.as(true),
            Effect.catchTags({
              BrowserRejected: (error) =>
                error.reason === 'target_not_found' ? Effect.succeed(false) : Effect.fail(error),
              BrowserControlHeldByAgent: () => Effect.succeed(false),
            }),
          );
          if (!navigated) {
            // Deleted or taken by an agent since it was listed. Every pass drops one candidate.
            candidates = candidates.filter((pane) => pane.paneId !== paneId);
            continue;
          }
        }
        return { worktreeId, surfaceId, paneId, browserSessionId, targetId, reused: true };
      }
    }),
  );
});
