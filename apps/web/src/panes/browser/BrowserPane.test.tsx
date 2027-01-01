import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type { BrowserControlState, BrowserSessionMetadata } from '@isagi/shared/contracts';

import { browserCopy } from '../../copy/index.js';
import { AppStateProvider } from '../../lib/state/AppStateProvider.js';
import { makeTestRegistry } from '../../lib/state/testing.js';
import type { PaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { BrowserPane, type BrowserPageActions } from './BrowserPane.js';
import { offerAnchor } from './control-parts.js';

// What each control state renders. Focus, clicks, timers and `leave` need a DOM: see `browser/specs/browser-pane.spec.ts`.

const LATER = '2099-01-01T00:00:00.000Z';
const unclaimed: BrowserControlState = {
  mode: 'unclaimed',
  idleExpiresAt: null,
  leaseExpiresAt: null,
  pendingRequest: null,
};
const human: BrowserControlState = { ...unclaimed, mode: 'human', idleExpiresAt: LATER };
const starting: BrowserControlState = { ...unclaimed, mode: 'agent' };
const driving: BrowserControlState = { ...starting, leaseExpiresAt: LATER };

const noop = () => {};
const pageActions: BrowserPageActions = {
  navigate: () => Promise.resolve(true),
  back: noop,
  forward: noop,
  reload: noop,
  restart: () => Promise.resolve(),
  setDevice: () => Promise.resolve(),
  takeControl: noop,
  releaseControl: noop,
  respondControlRequest: () => Promise.resolve(true),
};
const chrome: PaneChromeActions = {
  focusPane: noop,
  onSplitRight: noop,
  onSplitDown: noop,
  onToggleInteraction: noop,
  onToggleInterface: noop,
  onDelete: noop,
  locked: false,
  menuDeletePending: false,
  clusterDeletePending: false,
  deleteError: null,
  onDeleteResultDismissed: noop,
};

function render(
  t: TestContext,
  control: BrowserControlState,
  session: Partial<BrowserSessionMetadata> = {},
) {
  const registry = makeTestRegistry();
  t.after(() => registry.dispose());
  const browserSession: BrowserSessionMetadata = {
    paneId: 601,
    id: 1,
    worktreeId: 10,
    targetId: 'durable:1',
    lastUrl: 'http://localhost:3000/',
    title: 'Orders',
    profileId: 'default',
    originArtifactKey: null,
    status: 'ready',
    canGoBack: false,
    canGoForward: false,
    isLoading: false,
    devToolsTargetId: null,
    debuggerPaused: false,
    viewport: {
      width: 1280,
      height: 800,
      deviceScaleFactor: 2,
      presetId: 'responsive',
      orientation: 'portrait',
      mobile: false,
    },
    navigationError: null,
    failureReason: null,
    failureDiagnostic: null,
    missingLibraries: [],
    control,
    ...session,
  };
  const html = renderToStaticMarkup(
    <AppStateProvider registry={registry}>
      <BrowserPane
        title="Browser"
        browserSession={browserSession}
        surfaceId={501}
        paneId={601}
        focused
        onFocus={noop}
        page={pageActions}
        error={null}
        chrome={chrome}
      />
    </AppStateProvider>,
  );
  /** The opening tag of the element carrying `mark`, or `null`. */
  const tag = (mark: string) => new RegExp(`<[a-z]+[^>]*${mark}[^>]*>`).exec(html)?.[0] ?? null;
  return { html, tag };
}

const isDisabled = (tag: string | null) => tag !== null && / disabled=""/.test(tag);

test('nobody in control: the toolbar says nothing about it', (t) => {
  const { tag } = render(t, unclaimed);
  for (const mark of [
    'data-browser-control-status',
    'data-browser-take-control',
    'data-browser-release-control',
    'data-browser-edge-glow',
    'data-browser-control-request',
  ]) {
    assert.equal(tag(mark), null, mark);
  }
  assert.equal(isDisabled(tag('aria-label="Reload"')), false);
});

test('the user in control can let go', (t) => {
  const { tag } = render(t, human);
  assert.ok(tag('data-browser-release-control'));
  assert.equal(tag('data-browser-take-control'), null);
  assert.equal(tag('data-browser-edge-glow'), null);
});

test('an agent driving lights the pane and locks the page’s tools', (t) => {
  const { html, tag } = render(t, driving);
  assert.ok(html.includes(browserCopy.control.agent));
  assert.ok(tag('data-browser-edge-glow="working"'));
  assert.ok(tag('data-pane-kind="browser_session"')!.includes('border-working/45'));
  assert.equal(isDisabled(tag('data-browser-take-control')), false);
  assert.ok(isDisabled(tag('aria-label="Reload"')));
  assert.equal(isDisabled(tag('aria-label="Copy URL"')), false);
  assert.match(tag('data-browser-address-input')!, / readOnly=""/i);
  assert.equal(tag('data-browser-starting-for-agent'), null);
});

test('a browser still starting for an agent cannot be taken, whatever its status says', (t) => {
  const { tag } = render(t, starting, { status: 'ready' });
  assert.ok(tag('data-browser-starting-for-agent'));
  assert.ok(isDisabled(tag('data-browser-take-control')));
  // With a lease the runtime hands it over, even while the page itself reports `starting`.
  const leased = render(t, driving, { status: 'starting' });
  assert.equal(isDisabled(leased.tag('data-browser-take-control')), false);
});

test('a request waits on the user, over the page', (t) => {
  const { tag } = render(t, {
    ...human,
    pendingRequest: { requestId: 'r1', requestedAt: LATER, expiresAt: LATER },
  });
  assert.ok(tag('data-browser-control-request="r1"')!.includes('aria-live="polite"'));
  assert.ok(tag('data-browser-edge-glow="waiting"'));
  assert.ok(tag('data-pane-kind="browser_session"')!.includes('border-waiting/50'));
  assert.equal(isDisabled(tag('data-browser-control-allow')), false);
  assert.equal(isDisabled(tag('data-browser-control-deny')), false);
});

test('an agent’s page offers no way to navigate or restart it', (t) => {
  const navigationError = { url: 'http://localhost:3000/', errorText: 'net::ERR_FAILED' };
  const retry = (html: string) => /<button[^>]*>(?:(?!<\/button>).)*Retry/s.exec(html)?.[0] ?? null;
  assert.ok(retry(render(t, driving, { navigationError }).html)?.includes(' disabled=""'));
  assert.equal(retry(render(t, human, { navigationError }).html)?.includes(' disabled=""'), false);
});

test('the offer stays inside the page area, however close to an edge the press was', () => {
  const area = { left: 100, top: 50, width: 600, height: 400 };
  assert.deepEqual(offerAnchor({ clientX: 400, clientY: 200 }, area), { x: 300, y: 150 });
  assert.deepEqual(offerAnchor({ clientX: 100, clientY: 50 }, area), { x: 100, y: 0 });
  assert.deepEqual(offerAnchor({ clientX: 700, clientY: 450 }, area), { x: 500, y: 340 });
});
