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
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type MouseEvent,
  type ReactElement,
  type ReactNode,
} from 'react';

import type { BrowserSessionMetadata, SetBrowserDevicePresetInput } from '@isagi/shared/contracts';

import {
  PointContextMenu,
  type ContextMenuItem,
  type ContextMenuPoint,
} from '../../components/ContextMenu.js';
import { PaneActionCluster } from '../../components/PaneActionCluster.js';
import { ToolIconTile } from '../../components/ToolIcons.js';
import { browserCopy } from '../../copy/index.js';
import { useClipboardCopy } from '../../hooks/useClipboardCopy.js';
import { editableAddress } from '../../lib/browser/address.js';
import type { BrowserViewFailure } from '../../lib/browser/failure.js';
import { useFocusedBrowserPane } from '../../lib/browser/focused-pane.js';
import { pendingAddressFocusPaneIdAtom } from '../../lib/browser/queries.js';
import type { BrowserStreamStateMessage } from '../../lib/browser/stream-client.js';
import { isEditableEventTarget } from '../../lib/shortcuts/editable.js';
import { useShortcut } from '../../lib/shortcuts/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { paneFocusAllowed, usePaneFocusTarget } from '../../lib/workspace/activation.js';
import type { PaneChromeActions } from '../chrome/usePaneChromeActions.js';
import { usePaneMenu } from '../chrome/usePaneMenu.js';
import { AddressBar } from './AddressBar.js';
import { BrowserView } from './BrowserView.js';
import { DeviceControls } from './DeviceControls.js';
import { DeviceStage } from './DeviceStage.js';
import { DevToolsSplit } from './DevToolsFrame.js';
import { ToolButton } from './ToolButton.js';
import { useBrowserDevice } from './useBrowserDevice.js';

/** What the pane asks of its page. Failures come back through `error`. */
export interface BrowserPageActions {
  readonly navigate: (url: string) => Promise<boolean>;
  readonly back: () => void;
  readonly forward: () => void;
  readonly reload: (hard: boolean) => void;
  readonly restart: () => Promise<void>;
  readonly setDevice: (input: SetBrowserDevicePresetInput) => Promise<void>;
  readonly openPopup?: (placement: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly paneId: number;
  }) => void;
}

const copy = browserCopy.toolbar;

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
  const [devToolsOpen, setDevToolsOpen] = useState(false);
  const [fit, setFit] = useState(true);
  const [scale, setScale] = useState(1);
  const [menu, setMenu] = useState<{
    readonly kind: 'more' | 'reload';
    readonly point: ContextMenuPoint;
  } | null>(null);
  const clipboard = useClipboardCopy();
  const withPaneMenu = usePaneMenu(chrome, true);

  const url = liveState ? liveState.url : browserSession.lastUrl;
  const blank = url === null;
  // Chromium names a window for as long as the page has one, so this is also "the page is live".
  const devToolsTargetId = liveState?.devToolsTargetId ?? null;
  const live = !blank && devToolsTargetId !== null;
  const canGoBack = live && liveState?.canGoBack === true;
  const canGoForward = live && liveState?.canGoForward === true;
  const canToggleDevTools = devToolsOpen || live;

  const device = useBrowserDevice({
    viewport: live ? (liveState?.viewport ?? null) : null,
    apply: page.setDevice,
  });
  // A page that failed to load shows its error at a readable size, not inside the device.
  const framed = liveState?.navigationError ? null : device.view;

  const focusPage = useCallback(() => pageInputRef.current?.focus({ preventScroll: true }), []);
  const focusAddress = useCallback(() => {
    const input = addressRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, []);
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
      if (spendPendingAddressFocus()) focusAddress();
      else if (holdsOwnFocus(paneRef.current)) return;
      else if (blank) focusAddress();
      else focusPage();
    },
  });
  // A pane that mounts already active was not asked to take focus, but may still owe its address bar.
  useEffect(() => {
    if (focused && spendPendingAddressFocus()) focusAddress();
  }, [focused, spendPendingAddressFocus, focusAddress]);

  const toggleDevTools = () => {
    if (!canToggleDevTools) return;
    // Closing removes the frame, which would leave the keyboard nowhere.
    if (devToolsOpen && document.activeElement === devToolsRef.current) focusPage();
    setDevToolsOpen(!devToolsOpen);
  };
  const reload = (hard: boolean) => {
    if (!blank) page.reload(hard);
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
      devToolsOpen,
      isEmulated: device.view !== null,
      commands: {
        toggleDevTools,
        reload,
        back,
        forward,
        copyUrl,
        rotateViewport: device.rotate,
        resetViewport: device.off,
        containsActiveElement: () => paneRef.current?.contains(document.activeElement) === true,
      },
    },
    focused,
  );

  const reloadItems: readonly ContextMenuItem[] = [
    { label: copy.reload, icon: RotateCw, disabled: blank, onSelect: () => reload(false) },
    { label: copy.hardReload, icon: RotateCw, disabled: blank, onSelect: () => reload(true) },
  ];
  const moreItems: readonly ContextMenuItem[] = [
    { label: copy.forward, icon: ArrowRight, disabled: !canGoForward, onSelect: forward },
    reloadItems[1]!,
    { label: copy.copyUrl, icon: Copy, disabled: blank, onSelect: copyUrl },
    {
      label: copy.deviceSize,
      icon: device.view ? Check : Smartphone,
      disabled: !live,
      onSelect: device.toggle,
    },
    {
      label: copy.devTools,
      icon: devToolsOpen ? Check : SquareCode,
      disabled: !canToggleDevTools,
      onSelect: toggleDevTools,
    },
  ];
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
          disabled={blank}
          onClick={(event) => reload(event.shiftKey)}
        >
          <RotateCw size={13} />
        </ToolButton>
      </span>
      <AddressBar
        url={url}
        inputRef={addressRef}
        onSubmit={page.navigate}
        onLeave={focusPage}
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
      <Wide>
        <ToolButton
          label={copy.deviceSize}
          pressed={device.view !== null}
          disabled={!live}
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

  return (
    <section
      ref={paneRef}
      tabIndex={-1}
      aria-label={
        (liveState?.title ?? browserSession.title ?? title) || browserCopy.paneTitleFallback
      }
      data-pane-kind="browser_session"
      data-browser-target={browserSession.targetId}
      onPointerDown={chrome.locked ? undefined : onFocus}
      className={`@container group relative flex h-full min-h-0 w-full min-w-0 flex-1 flex-col overflow-hidden rounded-md border bg-elevated/50 outline-none backdrop-blur-sm transition-colors duration-ui ease-expo ${
        focused ? 'border-blue/40' : 'border-line/20'
      }`}
    >
      {/* z-20 keeps the path suggestions above the page. */}
      <div className="relative z-20 flex-none border-b border-line/15">
        {withPaneMenu(toolbar)}
        {device.view ? (
          <div className="flex h-8 items-center justify-center border-t border-line/15 px-2">
            <DeviceControls
              device={{ ...device, view: device.view }}
              scale={scale}
              fit={fit}
              onToggleFit={() => setFit(!fit)}
            />
          </div>
        ) : null}
        {liveState?.isLoading ? (
          <span aria-hidden data-browser-progress className="command-sweep command-sweep-pinned" />
        ) : null}
      </div>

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

      <DevToolsSplit
        open={devToolsOpen}
        targetId={devToolsTargetId}
        frameRef={devToolsRef}
        onClose={toggleDevTools}
        onActivate={focused || chrome.locked ? null : onFocus}
      >
        <DeviceStage device={framed} fit={fit} onResize={device.resize} onScaleChange={setScale}>
          {(area, overlayHost) => (
            <BrowserView
              targetId={browserSession.targetId}
              initialUrl={browserSession.lastUrl}
              failure={projectionFailure(browserSession)}
              navigationError={browserSession.navigationError}
              onRestartTarget={page.restart}
              onRetryNavigation={(failedUrl) => void page.navigate(failedUrl)}
              onPopupOpened={page.openPopup}
              onStateChange={setLiveState}
              onInteract={onFocus}
              paneFocused={focused}
              inputRef={pageInputRef}
              pageSize={area}
              overlayHost={overlayHost}
            />
          )}
        </DeviceStage>
      </DevToolsSplit>
      <PointContextMenu
        point={menu?.point ?? null}
        items={menu?.kind === 'reload' ? reloadItems : moreItems}
        onClose={() => setMenu(null)}
      />
    </section>
  );
}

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

/** Whether the user is already working inside the pane: docked DevTools, the address bar, a size field, or an open prompt. */
const holdsOwnFocus = (pane: HTMLElement | null) => {
  const active = document.activeElement;
  return (
    pane !== null &&
    active !== null &&
    active !== pane &&
    pane.contains(active) &&
    (active.closest('[data-browser-overlay-layer]') !== null ||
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
