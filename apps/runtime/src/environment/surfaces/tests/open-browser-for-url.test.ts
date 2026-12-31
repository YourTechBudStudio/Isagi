import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect } from 'effect';

import { BrowserRejected, durableTargetId } from '../../../browser/index.js';
import { matchBrowserPane, openBrowserForUrl } from '../open-browser-for-url.js';

const pane = (paneId: number, url: string | null) => ({ paneId, url });
const app = 'http://localhost:5173/app';

function match(
  candidates: readonly { readonly paneId: number; readonly url: string | null }[],
  url: string,
  preferred: number | null = null,
) {
  const found = matchBrowserPane(candidates, url, preferred);
  return found === null ? null : [found.kind, found.pane.paneId];
}

test('a page at or below the badge path is focused, and a lookalike path is not', () => {
  assert.deepEqual(match([pane(1, `${app}/home?x=1`)], app), ['focus', 1]);
  assert.deepEqual(match([pane(1, `${app}/`)], app), ['focus', 1]);
  assert.deepEqual(match([pane(1, app)], `${app}/`), ['focus', 1]);
  assert.deepEqual(match([pane(1, 'http://localhost:5173/apple')], app), ['navigate', 1]);
  // Known limit: `/` covers the whole port.
  assert.deepEqual(match([pane(1, 'http://localhost:5173/docs')], 'http://localhost:5173/'), [
    'focus',
    1,
  ]);
});

test('the exact path wins, then the focused pane, then surface order', () => {
  const panes = [pane(1, `${app}/a`), pane(2, `${app}/b`), pane(3, app)];
  assert.deepEqual(match(panes, app, 2), ['focus', 3]);
  assert.deepEqual(match(panes.slice(0, 2), app, 2), ['focus', 2]);
  assert.deepEqual(match(panes.slice(0, 2), app), ['focus', 1]);
  const sameApp = [pane(1, 'http://localhost:5173/x'), pane(2, 'http://localhost:5173/y')];
  assert.deepEqual(match(sameApp, app, 2), ['navigate', 2]);
});

test('another host, port or scheme of page is another app; only the focused blank pane is used', () => {
  const others = [
    pane(1, 'http://localhost:4000/app'),
    pane(2, 'http://127.0.0.1:5173/app'),
    pane(3, 'file:///app'),
    pane(4, null),
  ];
  assert.equal(match(others, app), null);
  assert.equal(match(others, app, 1), null);
  assert.deepEqual(match(others, app, 4), ['navigate', 4]);
});

test('a pane deleted between matching and navigating is dropped, and matching runs again', async () => {
  const session = (id: number, lastUrl: string) => ({
    session: { id, lastUrl },
    surfaceId: id * 10,
    paneId: id * 100,
  });
  const attempted: string[] = [];
  const result = await Effect.runPromise(
    openBrowserForUrl(
      {
        repository: {
          listPlacedBrowserSessions: () =>
            Effect.succeed([
              session(1, 'http://localhost:5173/x'),
              session(2, 'http://localhost:5173/y'),
            ]),
        },
        browsers: {
          validateUserUrl: (url: string) => Effect.succeed(url),
          factsForSessions: (rows: readonly { lastUrl: string }[]) => Effect.succeed(rows),
          navigate: (targetId: string, url: string) => {
            attempted.push(targetId);
            return targetId === durableTargetId(1)
              ? Effect.fail(new BrowserRejected({ reason: 'target_not_found', message: 'gone' }))
              : Effect.succeed({ url });
          },
        },
        entityLock: { withLock: (_key: unknown, run: () => unknown) => run() },
        eventBus: {},
      } as never,
      { worktreeId: 1, url: app, preferredPaneId: null },
    ),
  );
  assert.deepEqual(attempted, [durableTargetId(1), durableTargetId(2)]);
  assert.equal(result.paneId, 200);
  assert.equal(result.reused, true);
});
