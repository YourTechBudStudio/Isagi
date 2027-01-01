import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Ellipsis,
  Pause,
  RotateCw,
  Smartphone,
  SquareCode,
  TriangleAlert,
} from 'lucide-react';
import { AnimatePresence } from 'motion/react';
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';

import type {
  BrowserControlState,
  BrowserSessionMetadata,
  SetBrowserDevicePresetInput,
} from '@isagi/shared/contracts';

import { PointContextMenu, type ContextMenuPoint } from '../../components/ContextMenu.js';
import { PaneActionCluster } from '../../components/PaneActionCluster.js';
import { FLOATING_PANELS_RESERVE_PX } from '../../components/phone/index.js';
import { ToolIconTile } from '../../components/ToolIcons.js';
import { browserCopy } from '../../copy/index.js';
import { useClipboardCopy } from '../../hooks/useClipboardCopy.js';
import { editableAddress } from '../../lib/browser/address.js';
import type { Size } from '../../lib/browser/device.js';
import type { BrowserViewFailure } from '../../lib/browser/failure.js';
import { useFocusedBrowserPane } from '../../lib/browser/focused-pane.js';
import { pendingAddressFocusPaneIdAtom } from '../../lib/browser/queries.js';
import type { BrowserStreamStateMessage } from '../../lib/browser/stream-client.js';
import { useShellKind } from '../../lib/shell/index.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { showToast } from '../../lib/toast/index.js';
import {
  focusProgrammatically,
  hasLeftSurface,
  paneFocusAllowed,
  programmaticTextFocusAllowed,
  usePaneFocusTarget,
} from '../../lib/workspace/activation.js';
import type { PaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { usePaneMenu } from '../chrome/usePaneMenu.js';
import { AddressBar } from './AddressBar.js';
import { browserMoreItems, browserReloadItems } from './browser-menu.js';
import { BrowserView } from './BrowserView.js';
import {
  controlButtonClass,
  controlPrimaryClass,
  offerAnchor,
  type OfferAnchor,
} from './control-parts.js';
import { AgentStatus, EdgeGlow } from './ControlIndicators.js';
import { ControlRequestCard } from './ControlRequestCard.js';
import { DeviceControls } from './DeviceControls.js';
import { DeviceStage } from './DeviceStage.js';
import { DevToolsSplit } from './DevToolsFrame.js';
import { TakeControlOffer } from './TakeControlOffer.js';
import { ToolButton } from './ToolButton.js';
import { AgentPanel, BrowserPanels } from './touch/BrowserPanels.js';
import { PhoneStage } from './touch/PhoneStage.js';
import type { PageTouchOptions } from './touch/usePageTouch.js';
import { useBrowserDevice } from './useBrowserDevice.js';

/** What the pane asks of its page. Failures come back through `error`. */
export interface BrowserPageActions {
  readonly navigate: (url: string) => Promise<boolean>;
  readonly back: () => void;
  readonly forward: () => void;
  readonly reload: (hard: boolean) => void;
  readonly restart: () => Promise<void>;
  readonly setDevice: (input: SetBrowserDevicePresetInput) => Promise<void>;
  readonly takeControl: () => void;
  readonly releaseControl: () => void;
  /** Settles `false` when the answer did not reach the runtime. */
  readonly respondControlRequest: (
    requestId: string,
    decision: 'allow' | 'deny',
  ) => Promise<boolean>;
  readonly openPopup?: (placement: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly paneId: number;
  }) => void;
}

const copy = browserCopy.toolbar;
const controlCopy = browserCopy.control;

/** A phone looks at a desktop page through a small window, so the page keeps a desktop's size. */
const PHONE_PAGE_SIZE = { width: 1_280, height: 800 } as const;

/**
 * One browser pane: a single row of chrome (the toolbar is the pane's header), the page inside an optional device,
 * and Chrome's DevTools docked beside it.
 */
export function BrowserPane({
  title,
  browserSession,
  surfaceId,
  paneId,
  focused,
  onFocus,
  page,
  error,
  chrome,
}: {
  readonly title: string;
  readonly browserSession: BrowserSessionMetadata;
  readonly surfaceId: number;
  readonly paneId: number;
  readonly focused: boolean;
  readonly onFocus: () => void;
  readonly page: BrowserPageActions;
  /** Why the last request was refused; page failures show inside the page instead. */
  readonly error: string | null;
  readonly chrome: PaneChromeActions;
}): ReactElement {
  const registry = useRegistry();
  const paneRef = useRef<HTMLElement | null>(null);
  const addressRef = useRef<HTMLInputElement | null>(null);
  const pageInputRef = useRef<HTMLTextAreaElement | null>(null);
  const devToolsRef = useRef<HTMLIFrameElement | null>(null);
  const [liveState, setLiveState] = useState<BrowserStreamStateMessage | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [liveControl, setLiveControl] = useState<BrowserControlState | null>(null);
  const [offer, setOffer] = useState<OfferAnchor | null>(null);
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [fit, setFit] = useState(true);
  const [scale, setScale] = useState(1);
  const [menu, setMenu] = useState<{
    readonly kind: 'more' | 'reload';
    readonly point: ContextMenuPoint;
  } | null>(null);
  const phone = useShellKind() === 'phone';
  const [openKeyboard, setOpenKeyboard] = useState<(() => void) | null>(null);
  const touch = useMemo(
    (): PageTouchOptions | undefined =>
      phone
        ? {
            zoomable: true,
            reserve: FLOATING_PANELS_RESERVE_PX,
            onKeyboardOffer: (open) => setOpenKeyboard(() => open),
          }
        : undefined,
    [phone],
  );
  const clipboard = useClipboardCopy((outcome) => {
    // On a phone the address is copied from a sheet that has closed by now.
    if (!phone) return;
    showToast(registry, {
      kind: outcome === 'copied' ? 'success' : 'error',
      title: outcome === 'copied' ? copy.copied : copy.copyFailed,
    });
  });
  const withPaneMenu = usePaneMenu(chrome, true);

  // The stream says it first, but only while it is connected: a page that failed to start closes it before control moves on.
  const control = liveControl ?? browserSession.control;
  // Without a lease the browser is still starting for the agent, and the runtime refuses to hand it over.
  const agentControl =
    control.mode !== 'agent' ? null : control.leaseExpiresAt === null ? 'starting' : 'driving';
  const agentControlled = agentControl !== null;
  const requestId = control.pendingRequest?.requestId ?? null;

  const url = liveState ? liveState.url : browserSession.lastUrl;
  const blank = url === null;
  // Chromium names a window for as long as the page has one, so this is also "the page is live".
  const devToolsTargetId = liveState?.devToolsTargetId ?? null;
  const live = !blank && devToolsTargetId !== null;
  const canGoBack = !agentControlled && live && liveState?.canGoBack === true;
  const canGoForward = !agentControlled && live && liveState?.canGoForward === true;
  const canReload = !agentControlled && !blank;
  const canSetDevice = !agentControlled && live;
  const canToggleDevTools = !phone && (devToolsOpen || live);

  const device = useBrowserDevice({
    viewport: live ? (liveState?.viewport ?? null) : null,
    apply: page.setDevice,
  });
  // A page that failed to load shows its error at a readable size, not inside the device.
  const framed = liveState?.navigationError ? null : device.view;

  const focusPage = useCallback(
    () => void focusProgrammatically(registry, pageInputRef.current, { preventScroll: true }),
    [registry],
  );
  const focusAddress = useCallback(() => {
    const input = addressRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);
  const focusAddressProgrammatically = useCallback(() => {
    if (programmaticTextFocusAllowed(registry)) focusAddress();
  }, [focusAddress, registry]);
  /** The page, or what stands in for it: the address of a blank one, the pane itself while an agent drives. */
  const focusContent = () => {
    if (agentControlled) paneRef.current?.focus({ preventScroll: true });
    else if (blank) focusAddressProgrammatically();
    else focusPage();
  };
  const spendPendingAddressFocus = useCallback(() => {
    if (registry.get(pendingAddressFocusPaneIdAtom) !== paneId) return false;
    registry.set(pendingAddressFocusPaneIdAtom, null);
    return true;
  }, [registry, paneId]);

  usePaneFocusTarget({
    surfaceId,
    paneId,
    priority: 10,
    focus: () => {
      // Focus is also re-asserted whenever the workspace changes, as it does on every navigation.
      if (spendPendingAddressFocus()) focusAddressProgrammatically();
      else if (holdsOwnFocus(paneRef.current)) return;
      else focusContent();
    },
  });
  // A pane that mounts already active was not asked to take focus, but may still owe its address bar.
  useEffect(() => {
    if (focused && spendPendingAddressFocus()) focusAddressProgrammatically();
  }, [focused, spendPendingAddressFocus, focusAddressProgrammatically]);

  // Control changing hands removes or disables whatever had the keyboard. It stays in the pane, or Reload would fall
  // through to the desktop and reload Isagi.
  const settled = useRef({ mode: control.mode, requestId });
  useEffect(() => {
    const before = settled.current;
    if (before.mode === control.mode && before.requestId === requestId) return;
    settled.current = { mode: control.mode, requestId };
    if (!focused || !paneFocusAllowed(registry)) return;
    const active = document.activeElement;
    const stranded =
      active === null ||
      active === document.body ||
      (before.requestId !== requestId && active.closest('[data-browser-control-request]') !== null);
    const disabled =
      active instanceof HTMLButtonElement && active.disabled && paneRef.current?.contains(active);
    if (stranded || disabled || (before.mode === 'agent' && active === paneRef.current)) {
      focusContent();
    }
  });

  useEffect(() => setOffer(null), [agentControl]);
  const closeOffer = useCallback(() => setOffer(null), []);

  const toggleDevTools = () => {
    if (!canToggleDevTools) return;
    // Closing removes the frame, which would leave the keyboard nowhere.
    if (devToolsOpen && document.activeElement === devToolsRef.current) focusContent();
    setDevToolsOpen(!devToolsOpen);
  };
  const reload = (hard: boolean) => {
    if (canReload) page.reload(hard);
  };
  const back = () => {
    if (canGoBack) page.back();
  };
  const forward = () => {
    if (canGoForward) page.forward();
  };
  const copyUrl = () => {
    if (url !== null) clipboard.copy(editableAddress(url));
  };

  useBrowserShortcuts({
    applies: (event) =>
      focused &&
      paneFocusAllowed(registry) &&
      event.target instanceof Node &&
      paneRef.current?.contains(event.target) === true,
    focusAddress,
    reload,
    back,
    forward,
  });
  useFocusedBrowserPane(
    {
      surfaceId,
      paneId,
      browserSessionId: browserSession.id,
      targetId: browserSession.targetId,
      hasPage: !blank,
      canGoBack,
      canGoForward,
      canToggleDevTools,
      canFocusAddress: !phone,
      devToolsOpen,
      isEmulated: device.view !== null,
      control: agentControl ?? (control.mode === 'human' ? 'human' : 'unclaimed'),
      commands: {
        toggleDevTools,
        reload,
        back,
        forward,
        copyUrl,
        rotateViewport: () => {
          if (canSetDevice) device.rotate();
        },
        resetViewport: () => {
          if (canSetDevice) device.off();
        },
        takeControl: page.takeControl,
        releaseControl: page.releaseControl,
        containsActiveElement: () => paneRef.current?.contains(document.activeElement) === true,
      },
    },
    focused,
  );

  const reloadItems = browserReloadItems({ canReload, onReload: reload });
  const moreItems = browserMoreItems({
    blank,
    canReload,
    canSetDevice,
    canGoForward,
    canToggleDevTools,
    deviceEmulated: device.view !== null,
    devToolsOpen,
    onReleaseControl: control.mode === 'human' ? page.releaseControl : null,
    onForward: forward,
    onReload: reload,
    onCopyUrl: copyUrl,
    onToggleDevice: device.toggle,
    onToggleDevTools: toggleDevTools,
  });
  const openMore = (event: MouseEvent<HTMLButtonElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    setMenu({ kind: 'more', point: { x: rect.left, y: rect.bottom + 6 } });
  };

  const copyLabel =
    clipboard.state === 'copied'
      ? copy.copied
      : clipboard.state === 'failed'
        ? copy.copyFailed
        : copy.copyUrl;
  const toolbar = (
    <div data-browser-toolbar className="flex min-h-9 items-center gap-1 py-1 pr-2 pl-3">
      <ToolIconTile tool="browser" />
      <span className="w-1" />
      {/* Disabled anyway while an agent drives, so a narrow pane gives their room to who is in control. */}
      <span
        className={`flex-none items-center gap-1 ${agentControlled ? 'hidden @[560px]:flex' : 'flex'}`}
      >
        <ToolButton label={copy.back} disabled={!canGoBack} onClick={back}>
          <ArrowLeft size={14} />
        </ToolButton>
        <Wide>
          <ToolButton label={copy.forward} disabled={!canGoForward} onClick={forward}>
            <ArrowRight size={14} />
          </ToolButton>
        </Wide>
        <span
          className="flex"
          onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
            setMenu({ kind: 'reload', point: { x: event.clientX, y: event.clientY } });
          }}
        >
          <ToolButton
            label={copy.reload}
            hint={copy.reloadHint}
            disabled={!canReload}
            onClick={(event) => reload(event.shiftKey)}
          >
            <RotateCw size={13} />
          </ToolButton>
        </span>
      </span>
      <span className={`min-w-0 flex-1 ${agentControlled ? 'hidden @[400px]:flex' : 'flex'}`}>
        <AddressBar
          url={url}
          inputRef={addressRef}
          onSubmit={page.navigate}
          onLeave={agentControlled ? focusContent : focusPage}
          readOnly={agentControlled}
          trailing={
            <Wide>
              <ToolButton label={copyLabel} disabled={blank} onClick={copyUrl}>
                {clipboard.state === 'copied' ? (
                  <Check size={13} className="text-green" />
                ) : clipboard.state === 'failed' ? (
                  <TriangleAlert size={13} className="text-amber" />
                ) : (
                  <Copy size={13} />
                )}
              </ToolButton>
            </Wide>
          }
        />
      </span>
      {agentControlled ? <span className="flex-1 @[400px]:hidden" /> : null}
      <Wide>
        <ToolButton
          label={copy.deviceSize}
          pressed={device.view !== null}
          disabled={!canSetDevice}
          onClick={device.toggle}
        >
          <Smartphone size={14} />
        </ToolButton>
        <ToolButton
          label={copy.devTools}
          pressed={devToolsOpen}
          disabled={!canToggleDevTools}
          onClick={toggleDevTools}
        >
          <SquareCode size={14} />
        </ToolButton>
      </Wide>
      {agentControlled ? <AgentStatus starting={agentControl === 'starting'} /> : null}
      {agentControlled ? (
        <button
          type="button"
          data-browser-take-control
          disabled={agentControl === 'starting'}
          title={agentControl === 'starting' ? controlCopy.takeUnavailable : undefined}
          onClick={page.takeControl}
          className={`${controlButtonClass} ${controlPrimaryClass}`}
        >
          {controlCopy.take}
        </button>
      ) : null}
      {control.mode === 'human' ? (
        <Wide>
          <button
            type="button"
            data-browser-release-control
            onClick={page.releaseControl}
            className="h-6 rounded-sm px-2 text-[11.5px] whitespace-nowrap text-fg-subtle transition duration-micro ease-expo hover:bg-tint/8 hover:text-fg"
          >
            {controlCopy.release}
          </button>
        </Wide>
      ) : null}
      <span className="flex flex-none @[560px]:hidden">
        <ToolButton label={copy.more} onClick={openMore}>
          <Ellipsis size={14} />
        </ToolButton>
      </span>
      <span aria-hidden className="mx-0.5 h-3.5 w-px flex-none bg-line/30" />
      <PaneActionCluster
        onSplitRight={chrome.onSplitRight}
        onSplitDown={chrome.onSplitDown}
        onDelete={() => chrome.onDelete('pane')}
        disabled={chrome.locked}
        deletePending={chrome.clusterDeletePending}
      />
    </div>
  );

  const borderClass = agentControlled
    ? 'border-working/45'
    : requestId !== null
      ? 'border-waiting/50'
      : focused
        ? 'border-blue/40'
        : 'border-line/20';

  const view = (pageSize: Size | null, overlayHost: HTMLDivElement | null) => (
    <BrowserView
      targetId={browserSession.targetId}
      initialUrl={browserSession.lastUrl}
      failure={projectionFailure(browserSession)}
      navigationError={browserSession.navigationError}
      onRestartTarget={page.restart}
      onRetryNavigation={(failedUrl) => void page.navigate(failedUrl)}
      onPopupOpened={page.openPopup}
      onStateChange={setLiveState}
      agentControl={agentControl}
      runningForAgent={runningForAgent(browserSession)}
      onControlChange={setLiveControl}
      onBlockedPress={(press) => {
        const area = stageRef.current?.getBoundingClientRect();
        if (!area) return;
        const { left, top, width } = area;
        // On a phone the floating panels cover the bottom of the page.
        const height = area.height - (phone ? FLOATING_PANELS_RESERVE_PX : 0);
        setOffer(offerAnchor(press, { left, top, width, height }));
      }}
      shouldLeaveOnUnmount={() =>
        hasLeftSurface(registry, { worktreeId: browserSession.worktreeId, surfaceId })
      }
      onInteract={onFocus}
      paneFocused={focused}
      inputRef={pageInputRef}
      pageSize={pageSize}
      overlayHost={overlayHost}
      touch={touch}
    />
  );

  /** Who holds the page, and asking for it, shown over the page. */
  const controlLayer = (
    <>
      {agentControl === 'starting' ? (
        <div
          data-browser-starting-for-agent
          className="absolute inset-0 z-30 grid place-items-center bg-canvas px-6 text-center"
        >
          <p className="text-[12.5px] text-fg-muted">{controlCopy.startingPage}</p>
        </div>
      ) : null}
      {agentControlled || requestId !== null ? (
        <EdgeGlow tone={agentControlled ? 'working' : 'waiting'} />
      ) : null}
      <AnimatePresence>
        {agentControl === 'driving' && offer ? (
          <TakeControlOffer key="offer" at={offer} onTake={page.takeControl} onClose={closeOffer} />
        ) : null}
      </AnimatePresence>
      <AnimatePresence>
        {requestId !== null ? (
          <ControlRequestCard
            key={requestId}
            requestId={requestId}
            onRespond={(decision) => page.respondControlRequest(requestId, decision)}
          />
        ) : null}
      </AnimatePresence>
    </>
  );

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      aria-label={
        (liveState?.title ?? browserSession.title ?? title) || browserCopy.paneTitleFallback
      }
      data-pane-kind="browser_session"
      data-browser-target={browserSession.targetId}
      data-browser-control={control.mode}
      onPointerDown={chrome.locked ? undefined : onFocus}
      className={`@container group relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden bg-elevated/50 outline-none transition-colors duration-ui ease-expo ${
        phone ? '' : `rounded-md border backdrop-blur-sm ${borderClass}`
      }`}
    >
      {phone ? null : (
        // z-20 keeps the path suggestions above the page.
        <div className="relative z-20 flex-none border-b border-line/15">
          {withPaneMenu(toolbar)}
          {device.view ? (
            <div className="flex h-8 items-center justify-center border-t border-line/15 px-2">
              <DeviceControls
                device={{ ...device, view: device.view }}
                scale={scale}
                fit={fit}
                disabled={agentControlled}
                onToggleFit={() => setFit(!fit)}
              />
            </div>
          ) : null}
          {liveState?.isLoading ? (
            <span
              aria-hidden
              data-browser-progress
              className="command-sweep command-sweep-pinned"
            />
          ) : null}
        </div>
      )}

      {liveState?.debuggerPaused ? (
        <div
          role="status"
          data-browser-paused
          className="flex flex-none items-start gap-2 border-b border-amber/20 bg-amber/7 px-3 py-2 text-[12px] leading-relaxed text-amber"
        >
          <Pause size={13} aria-hidden className="mt-0.5 shrink-0" />
          <p>{browserCopy.devTools.paused}</p>
        </div>
      ) : null}
      {error !== null ? (
        <div
          role="alert"
          data-browser-navigation-error
          className="flex-none border-b border-error/25 bg-error/10 px-3 py-1.5 text-[12px] text-error"
        >
          {error}
        </div>
      ) : null}

      {phone ? (
        <PhoneStage
          stageRef={stageRef}
          over={controlLayer}
          panels={
            agentControlled ? (
              <AgentPanel starting={agentControl === 'starting'} onTake={page.takeControl} />
            ) : (
              <BrowserPanels
                canGoBack={canGoBack}
                blank={blank}
                loading={liveState?.isLoading === true}
                address={
                  <AddressBar
                    floating
                    url={url}
                    inputRef={addressRef}
                    onSubmit={page.navigate}
                    onLeave={() => addressRef.current?.blur()}
                  />
                }
                onBack={back}
                onReload={() => reload(false)}
                onOpenKeyboard={openKeyboard}
              />
            )
          }
        >
          {(overlayHost) => view(PHONE_PAGE_SIZE, overlayHost)}
        </PhoneStage>
      ) : (
        <DevToolsSplit
          open={devToolsOpen}
          targetId={devToolsTargetId}
          frameRef={devToolsRef}
          onClose={toggleDevTools}
          onActivate={focused || chrome.locked ? null : onFocus}
        >
          {/* Isolated, so what floats over the page never covers the toolbar's menus. */}
          <div ref={stageRef} className="relative isolate flex min-h-0 min-w-0 flex-1 flex-col">
            <DeviceStage
              device={framed}
              fit={fit}
              locked={agentControlled}
              onResize={device.resize}
              onScaleChange={setScale}
            >
              {view}
            </DeviceStage>
            {controlLayer}
          </div>
        </DevToolsSplit>
      )}
      <PointContextMenu
        point={menu?.point ?? null}
        items={menu?.kind === 'reload' ? reloadItems : moreItems}
        onClose={() => setMenu(null)}
      />
    </section>
  );
}

/** Read from the session and not the stream: it is asked about a stream that has stopped. */
const runningForAgent = ({ control }: BrowserSessionMetadata) =>
  control.mode === 'agent' && control.leaseExpiresAt !== null;

/** Shown only when the pane itself (a container query, not the window) has room for every tool. */
function Wide({ children }: { readonly children: ReactNode }) {
  return <span className="hidden flex-none items-center gap-1 @[560px]:flex">{children}</span>;
}

/**
 * The pane's shortcuts, live only while it is active and the key was pressed inside it. Reload and the address bar's
 * own shortcut work everywhere in the pane, so they never reach the desktop's Reload; Back and Forward leave text
 * fields their brackets.
 */
function useBrowserShortcuts(input: {
  readonly applies: (event: KeyboardEvent) => boolean;
  readonly focusAddress: () => void;
  readonly reload: (hard: boolean) => void;
  readonly back: () => void;
  readonly forward: () => void;
}): void {
  const outsideText = (event: KeyboardEvent) =>
    input.applies(event) && (isPageInput(event.target) || !isEditableEventTarget(event.target));
  useShortcut('browser-focus-address', { enabled: input.applies, run: input.focusAddress });
  useShortcut('browser-reload', { enabled: input.applies, run: () => input.reload(false) });
  useShortcut('browser-hard-reload', { enabled: input.applies, run: () => input.reload(true) });
  useShortcut('browser-back', { enabled: outsideText, run: input.back });
  useShortcut('browser-forward', { enabled: outsideText, run: input.forward });
}

/** Whether the user is already working inside the pane: docked DevTools, the address bar, a size field, an open prompt, or a control request. */
const holdsOwnFocus = (pane: HTMLElement | null) => {
  const active = document.activeElement;
  return (
    pane !== null &&
    active !== null &&
    active !== pane &&
    pane.contains(active) &&
    (active.closest('[data-browser-overlay-layer], [data-browser-control-request]') !== null ||
      !(active instanceof HTMLButtonElement))
  );
};

/** The hidden field that types into the page: text to the browser, but the page to the user. */
const isPageInput = (target: EventTarget | null) =>
  target instanceof Element && target.matches('[data-browser-input="true"]');

function projectionFailure(session: BrowserSessionMetadata): BrowserViewFailure | null {
  const reason = session.failureReason;
  if (!reason) return null;
  return {
    code:
      reason === 'browser_unavailable' || reason === 'chromium_crashed'
        ? reason
        : reason === 'launch_failed'
          ? 'browser_launch_failed'
          : 'browser_host_setup_required',
    reason,
    missingLibraries: session.missingLibraries,
    diagnostic: session.failureDiagnostic,
  };
}
