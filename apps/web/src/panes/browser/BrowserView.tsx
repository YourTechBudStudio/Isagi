import { Download, FileUp, TriangleAlert, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ChangeEvent,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type WheelEvent,
} from 'react';
import { createPortal } from 'react-dom';

import type {
  BrowserControlState,
  BrowserNavigationError,
  BrowserPageFocus,
  BrowserRuntimeStatus,
  BrowserStreamClientMessage,
  BrowserStreamMouseButton,
  BrowserTargetId,
  BrowserViewportState,
} from '@isagi/shared/contracts';

import { Button } from '../../components/Button.js';
import { MonoAside } from '../../components/MonoAside.js';
import { browserCopy, browserNavigationErrorCopy } from '../../copy/index.js';
import type { BrowserViewFailure } from '../../lib/browser/failure.js';
import {
  createBrowserStreamClient,
  type BrowserStreamAgentCursorMessage,
  type BrowserStreamClient,
  type BrowserStreamConnectionStatus,
  type BrowserStreamDialogMessage,
  type BrowserStreamDownloadMessage,
  type BrowserStreamErrorMessage,
  type BrowserStreamFileChooserMessage,
  type BrowserStreamPopupOpenedMessage,
  type BrowserStreamSelectMenuMessage,
  type BrowserStreamStateMessage,
} from '../../lib/browser/stream-client.js';
import { restingSize } from '../../lib/browser/touch-view.js';
import {
  createWheelGlide,
  isWheelNotch,
  type WheelDelta,
  type WheelGlide,
} from '../../lib/browser/wheel-glide.js';
import { hasDesktopHost } from '../../lib/desktop-bridge.js';
import { RuntimeApi } from '../../lib/runtime/client.js';
import { isTextEntryElement } from '../../lib/shell/index.js';
import { connectionLostAtom } from '../../lib/state/connection.js';
import { revalidationSignalAtom } from '../../lib/state/policy.js';
import { useRegistry } from '../../lib/state/registry.js';
import { useAppRun } from '../../lib/state/registry.js';
import { focusProgrammatically } from '../../lib/workspace/activation.js';
import { AgentCursorOverlay } from './AgentCursorOverlay.js';
import { BrowserErrorCard } from './BrowserErrorCard.js';
import { BrowserFailurePanel } from './BrowserFailurePanel.js';
import { DialogOverlay } from './DialogOverlay.js';
import {
  cdpModifiers,
  classifyBrowserTextareaKey,
  resolveBrowserKeyDispatch,
} from './input-keys.js';
import { SelectMenuOverlay, type SelectMenuAnchorRect } from './SelectMenuOverlay.js';
import { usePageTouch, type PageTouchOptions } from './touch/usePageTouch.js';

const INPUT_SENTINEL = '\u200b';
const RENDER_SCALE = 2;
const WHEEL_LINE_PX = 16;
const TOUCH_INPUT = 'pointer-events-none absolute top-0 left-0 h-px w-px text-[16px] opacity-0';
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;

export interface BrowserViewProps {
  readonly targetId: BrowserTargetId | null;
  readonly onRestartTarget?: () => Promise<void> | void;
  readonly onRetryNavigation?: ((url: string) => void) | undefined;
  readonly onTargetGone?: () => void;
  readonly onPopupOpened?: ((placement: BrowserStreamPopupOpenedMessage) => void) | undefined;
  readonly paused?: boolean;
  readonly statusOverride?: BrowserRuntimeStatus;
  readonly failure?: BrowserViewFailure | null;
  readonly navigationError?: BrowserNavigationError | null;
  readonly initialUrl?: string | null;
  readonly interactive?: boolean;
  /** An agent holds the page: the user cannot touch it, and once it is `driving` its cursor shows. */
  readonly agentControl?: 'starting' | 'driving' | null;
  /**
   * The runtime reports the browser running for an agent. A stream that had stopped for good looks again, once each
   * time this turns true.
   */
  readonly runningForAgent?: boolean;
  /** Who is in control according to the stream; `null` whenever the stream cannot say. */
  readonly onControlChange?: (control: BrowserControlState | null) => void;
  /** The user pressed the page while an agent was driving it. */
  readonly onBlockedPress?: (press: { readonly clientX: number; readonly clientY: number }) => void;
  /** Asked as the view goes away: whether the user left this page, which lets go of their control. */
  readonly shouldLeaveOnUnmount?: () => boolean;
  readonly onStateChange?: (state: BrowserStreamStateMessage) => void;
  readonly onInteract?: () => void;
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
  readonly className?: string;
  /**
   * Optional overlay host covering the pane's page area outside any device frame and its
   * scrolling. When omitted (e.g. chat sidebar), prompts render inside `<BrowserView>` itself.
   */
  readonly overlayHost?: HTMLDivElement | null;
  /** Whether the hosting browser pane currently holds keyboard focus; prompts only auto-focus when true. */
  readonly paneFocused?: boolean;
  /**
   * The size a pane-sized page should take, when that is not this view's own box: a device is drawn smaller than the
   * pane around it. `null` while it is still being measured; omitted, the view's box is the page's size.
   */
  readonly pageSize?: { readonly width: number; readonly height: number } | null;
  /** The page is used with fingers, and is only focused to open the phone's keyboard for a field. */
  readonly touch?: PageTouchOptions | undefined;
  /** Test seam for injecting a custom stream URL resolver. */
  readonly resolveStreamUrl?: (params: {
    readonly paused: boolean;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
  }) => Promise<string>;
  /** Test seam for injecting a mock WebSocket constructor. */
  readonly webSocketFactory?: (url: string) => WebSocket;
}

const subscribeDocumentVisibility = (onStoreChange: () => void) => {
  if (typeof document === 'undefined') return () => {};
  document.addEventListener('visibilitychange', onStoreChange);
  return () => document.removeEventListener('visibilitychange', onStoreChange);
};
const prefersReducedMotion = () =>
  typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches;

/** Whether two frame sizes are one shape, each side rounded to whole pixels. */
const hasSameShape = (
  a: { readonly width: number; readonly height: number },
  b: { readonly width: number; readonly height: number },
) =>
  Math.abs(a.width * b.height - b.width * a.height) <=
  (a.width + a.height + b.width + b.height) / 2 + 1;

const getDocumentHidden = () => typeof document !== 'undefined' && document.hidden;
const getServerDocumentHidden = () => false;

/** The hidden fields that type into the page. */
type PageInput = HTMLTextAreaElement | HTMLInputElement;

function isMacPlatform(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
}

function mouseButtonOf(button: number): BrowserStreamMouseButton {
  if (button === 0) return 'left';
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'none';
}

function pressedButtonOf(bit: number): BrowserStreamMouseButton {
  if (bit === 1) return 'left';
  if (bit === 2) return 'right';
  if (bit === 4) return 'middle';
  return 'none';
}

/**
 * The size an element is laid out at. Its client rect would include the scale of a surface still animating into zen or
 * out of it, and no resize follows when that ends.
 */
const layoutSize = (node: HTMLElement) => ({ width: node.offsetWidth, height: node.offsetHeight });

export function BrowserView({
  targetId,
  onRestartTarget,
  onRetryNavigation,
  onTargetGone,
  onPopupOpened,
  paused = false,
  statusOverride,
  failure = null,
  navigationError = null,
  initialUrl = null,
  interactive: interactiveProp = true,
  agentControl = null,
  runningForAgent = false,
  onControlChange,
  onBlockedPress,
  shouldLeaveOnUnmount,
  onStateChange,
  onInteract,
  paneFocused,
  inputRef: externalInputRef,
  className = '',
  overlayHost = null,
  pageSize,
  touch,
  resolveStreamUrl,
  webSocketFactory,
}: BrowserViewProps): ReactElement {
  const registry = useRegistry();
  const runApp = useAppRun();
  const interactive = interactiveProp && agentControl === null;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  /** The page's box, which a phone moves and scales. */
  const canvasBoxRef = useRef<HTMLDivElement | null>(null);
  const localInputRef = useRef<HTMLTextAreaElement | null>(null);
  const inputRef = externalInputRef ?? localInputRef;
  const clientRef = useRef<BrowserStreamClient | null>(null);
  const viewportRef = useRef<BrowserViewportState | null>(null);
  const activeButtonsRef = useRef(0);
  /** Keys whose press an Isagi shortcut took. Forgotten on blur, so a missed release cannot hide a later one. */
  const claimedKeysRef = useRef(new Set<string>());
  const lastPointRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const [connectionStatus, setConnectionStatus] =
    useState<BrowserStreamConnectionStatus>('connecting');
  const [agentCursor, setAgentCursor] = useState<BrowserStreamAgentCursorMessage | null>(null);
  const [streamState, setStreamState] = useState<BrowserStreamStateMessage | null>(null);
  const [streamError, setStreamError] = useState<BrowserStreamErrorMessage | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
  const [selectMenu, setSelectMenu] = useState<BrowserStreamSelectMenuMessage | null>(null);
  const [dialog, setDialog] = useState<BrowserStreamDialogMessage | null>(null);
  const [fileChooser, setFileChooser] = useState<BrowserStreamFileChooserMessage | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [uploadNotice, setUploadNotice] = useState<string | null>(null);
  const [downloads, setDownloads] = useState<
    readonly (BrowserStreamDownloadMessage & { readonly url?: string })[]
  >([]);
  const [dismissedDownloads, setDismissedDownloads] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [isIntersecting, setIsIntersecting] = useState(true);
  const [hasPaintedFrame, setHasPaintedFrame] = useState(false);
  const [containerSize, setContainerSize] = useState<{ width: number; height: number } | null>(
    null,
  );
  const [frameAspect, setFrameAspect] = useState<{ width: number; height: number } | null>(null);

  const documentHidden = useSyncExternalStore(
    subscribeDocumentVisibility,
    getDocumentHidden,
    getServerDocumentHidden,
  );
  const effectivePaused = paused || documentHidden || !isIntersecting;
  const effectivePausedRef = useRef(effectivePaused);
  effectivePausedRef.current = effectivePaused;

  const onStateChangeRef = useRef(onStateChange);
  onStateChangeRef.current = onStateChange;
  const onControlChangeRef = useRef(onControlChange);
  onControlChangeRef.current = onControlChange;
  const shouldLeaveRef = useRef(shouldLeaveOnUnmount);
  shouldLeaveRef.current = shouldLeaveOnUnmount;
  const onTargetGoneRef = useRef(onTargetGone);
  onTargetGoneRef.current = onTargetGone;
  const onPopupOpenedRef = useRef(onPopupOpened);
  onPopupOpenedRef.current = onPopupOpened;

  const [pageFocus, setPageFocus] = useState<BrowserPageFocus | null>(null);
  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;
  const touchRef = useRef(touch);
  touchRef.current = touch;
  /** On a phone, the view's own box with the keyboard closed: a keyboard never resizes the page. */
  const restingBoxRef = useRef<{ readonly width: number; readonly height: number } | null>(null);
  /** Frames twice the page's size, except on a phone that shows all of a large page on a small screen. */
  const frameScaleRef = useRef(touch?.zoomable ? 1 : RENDER_SCALE);
  /** The box a pane-sized page fills, or `null` while it has no usable size. */
  const readPageSize = useCallback(() => {
    const size =
      pageSizeRef.current === undefined
        ? (restingBoxRef.current ?? (containerRef.current && layoutSize(containerRef.current)))
        : pageSizeRef.current;
    if (!size) return null;
    const width = Math.round(size.width);
    const height = Math.round(size.height);
    return width < 16 || height < 16 ? null : { width, height };
  }, []);
  const reportPageSize = useCallback(
    (client: BrowserStreamClient | null) => {
      const size = readPageSize();
      if (!client || !size) return;
      const scale = frameScaleRef.current;
      client.setFrameCap(size.width * scale, size.height * scale);
      client.send({ type: 'resize', ...size });
    },
    [readPageSize],
  );

  // Coalesce high-frequency pointermove and wheel events onto requestAnimationFrame.
  const pendingMoveRef = useRef<Extract<BrowserStreamClientMessage, { type: 'mouse' }> | null>(
    null,
  );
  /** Where the latest scroll was aimed, and with which modifiers; how far is up to the glide. */
  const wheelAimRef = useRef({ x: 0, y: 0, modifiers: 0 });
  const wheelGlideRef = useRef<WheelGlide | null>(null);
  wheelGlideRef.current ??= createWheelGlide();
  const rafRef = useRef<number | null>(null);
  const lastClickRef = useRef<{
    button: BrowserStreamMouseButton;
    time: number;
    x: number;
    y: number;
    count: number;
  } | null>(null);

  const sendQueuedInput = useCallback((scroll: WheelDelta | null) => {
    const move = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (move) clientRef.current?.send(move);
    if (scroll) {
      clientRef.current?.send({
        type: 'wheel',
        ...wheelAimRef.current,
        deltaX: scroll.x,
        deltaY: scroll.y,
      });
    }
  }, []);

  /** Sends everything queued at once, so that input sent next lands after it. */
  const flushCoalescedInput = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    sendQueuedInput(wheelGlideRef.current?.finish() ?? null);
  }, [sendQueuedInput]);

  const scheduleFlush = useCallback(() => {
    const tick = (now: number) => {
      const glide = wheelGlideRef.current;
      rafRef.current = null;
      sendQueuedInput(glide?.step(now) ?? null);
      if (glide?.pending()) rafRef.current = requestAnimationFrame(tick);
    };
    rafRef.current ??= requestAnimationFrame(tick);
  }, [sendQueuedInput]);

  // Losing the page drops input still on its way to it, and takes the keyboard off it.
  useEffect(() => {
    if (interactive) return;
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
    pendingMoveRef.current = null;
    wheelGlideRef.current = createWheelGlide();
    activeButtonsRef.current = 0;
    lastClickRef.current = null;
    const input = inputRef.current;
    if (input && document.activeElement === input) input.blur();
  }, [interactive, inputRef]);

  // Track intersection visibility so hidden panes pause screencasting automatically.
  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[entries.length - 1];
        if (entry) setIsIntersecting(entry.isIntersecting);
      },
      { threshold: 0.01 },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  // Track the container box for aspect-ratio-preserving canvas layout, and keep the runtime's page
  // size and 2x frame cap in step with it.
  useEffect(() => {
    const node = containerRef.current;
    if (!node || typeof ResizeObserver === 'undefined') return;
    const pushSize = () => {
      const { width, height } = layoutSize(node);
      if (width < 16 || height < 16) return;
      setContainerSize((prev) =>
        prev && prev.width === width && prev.height === height ? prev : { width, height },
      );
      if (touchRef.current) {
        restingBoxRef.current = restingSize(
          restingBoxRef.current,
          { width, height },
          isTextEntryElement(document.activeElement),
        );
      }
      if (pageSizeRef.current === undefined) reportPageSize(clientRef.current);
    };
    pushSize();
    const observer = new ResizeObserver(pushSize);
    observer.observe(node);
    return () => observer.disconnect();
  }, [reportPageSize]);
  useEffect(() => {
    if (pageSizeRef.current) reportPageSize(clientRef.current);
  }, [pageSize?.width, pageSize?.height, reportPageSize]);

  // Synchronize effectivePaused -> stream client.
  useEffect(() => {
    clientRef.current?.setPaused(effectivePaused);
    // Coming back to a page on a phone is using it, even before the first touch. A desktop window that
    // is merely still open would otherwise keep the page at its own size.
    if (!effectivePaused && touchRef.current) reportPageSize(clientRef.current);
  }, [effectivePaused, reportPageSize]);

  const handleClipboardPush = useCallback((text: string) => {
    const writeText =
      typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
        ? navigator.clipboard.writeText.bind(navigator.clipboard)
        : null;
    if (!writeText) {
      setClipboardNotice(browserCopy.clipboard.unavailable);
      return;
    }
    void writeText(text).then(
      () => {
        setClipboardNotice(null);
      },
      () => {
        setClipboardNotice(browserCopy.clipboard.denied);
      },
    );
  }, []);

  // Open and maintain the WebSocket stream for `targetId`.
  useEffect(() => {
    if (!targetId) {
      setStreamState(null);
      setStreamError(null);
      setSelectMenu(null);
      setDialog(null);
      setFileChooser(null);
      setPageFocus(null);
      setUploadError(null);
      setHasPaintedFrame(false);
      return;
    }

    setAgentCursor(null);
    setStreamError(null);
    setSelectMenu(null);
    setDialog(null);
    setFileChooser(null);
    setPageFocus(null);
    setUploadError(null);
    setConnectionStatus('connecting');
    setHasPaintedFrame(false);

    const resolveUrl =
      resolveStreamUrl ??
      ((params: {
        readonly paused: boolean;
        readonly maxWidth?: number;
        readonly maxHeight?: number;
      }) =>
        runApp(RuntimeApi.use((api) => api.resolveBrowserStreamWebSocketUrl(targetId, params))));

    const size = readPageSize();
    const initialFrameCap = size
      ? {
          maxWidth: size.width * frameScaleRef.current,
          maxHeight: size.height * frameScaleRef.current,
        }
      : null;

    const client = createBrowserStreamClient({
      resolveUrl,
      initialPaused: effectivePausedRef.current,
      initialFrameCap,
      ...(webSocketFactory ? { webSocketFactory } : {}),
      onFrame: (bitmap) => {
        const canvas = canvasRef.current;
        if (canvas && bitmap) {
          // Read before `close()`, which zeroes both: the updater below can run after it.
          const { width, height } = bitmap;
          if (canvas.width !== width || canvas.height !== height) {
            canvas.width = width;
            canvas.height = height;
          }
          // A moving page streams smaller frames of the same shape, which must not shift the layout.
          setFrameAspect((prev) =>
            prev && hasSameShape(prev, { width, height }) ? prev : { width, height },
          );
          const ctx = canvas.getContext('2d', { alpha: false });
          if (ctx) {
            ctx.drawImage(bitmap, 0, 0);
          }
          bitmap.close();
        } else if (bitmap) {
          bitmap.close();
        }
        setHasPaintedFrame(true);
      },
      onState: (nextState) => {
        viewportRef.current = nextState.viewport;
        setStreamState(nextState);
        if (nextState.status === 'ready') {
          setStreamError(null);
        }
        onStateChangeRef.current?.(nextState);
        onControlChangeRef.current?.(nextState.control);
      },
      onAgentCursor: setAgentCursor,
      onClipboard: handleClipboardPush,
      onSelectMenu: (menu) => {
        setSelectMenu(menu);
      },
      onSelectMenuClosed: (selectId) => {
        setSelectMenu((prev) => (prev?.selectId === selectId ? null : prev));
      },
      onPageFocus: (focus) => {
        // Every report would otherwise render the desktop view, which has no use for it.
        if (touchRef.current) setPageFocus(focus);
      },
      onDialog: (nextDialog) => {
        setDialog(nextDialog);
      },
      onDialogClosed: (dialogId) => {
        setDialog((prev) => (prev?.dialogId === dialogId ? null : prev));
      },
      onFileChooser: (chooser) => {
        setUploadError(null);
        setUploadNotice(null);
        setUploading(false);
        setFileChooser(chooser);
      },
      onFileChooserClosed: (chooserId) => {
        setFileChooser((prev) => (prev?.chooserId === chooserId ? null : prev));
        setUploading(false);
      },
      onDownload: (nextDownload) => {
        if (nextDownload.state === 'expired') {
          setDownloads((prev) =>
            prev.filter((item) => item.downloadId !== nextDownload.downloadId),
          );
          return;
        }
        setDownloads((prev) => {
          const existing = prev.find((item) => item.downloadId === nextDownload.downloadId);
          if (existing) {
            return prev.map((item) =>
              item.downloadId === nextDownload.downloadId
                ? { ...nextDownload, ...(existing.url ? { url: existing.url } : {}) }
                : item,
            );
          }
          return [...prev, nextDownload];
        });
        if (nextDownload.state === 'completed') {
          void runApp(
            RuntimeApi.use((api) => api.resolveBrowserDownloadUrl(nextDownload.downloadId)),
          ).then(
            (url) => {
              setDownloads((prev) =>
                prev.map((item) =>
                  item.downloadId === nextDownload.downloadId ? { ...item, url } : item,
                ),
              );
            },
            () => {
              // ignore url resolution failure
            },
          );
        }
      },
      onPopupOpened: (placement) => {
        onPopupOpenedRef.current?.(placement);
      },
      onError: (err) => {
        setStreamError(err);
        setSelectMenu(null);
        setDialog(null);
        setFileChooser(null);
        setPageFocus(null);
      },
      onTargetGone: () => {
        setSelectMenu(null);
        setDialog(null);
        setFileChooser(null);
        setPageFocus(null);
        onTargetGoneRef.current?.();
      },
      onStatusChange: (nextStatus) => {
        setConnectionStatus(nextStatus);
        if (nextStatus !== 'connected') onControlChangeRef.current?.(null);
        if (nextStatus === 'connected') reportPageSize(client);
      },
    });
    clientRef.current = client;
    const unsubscribeLost = registry
      .get(connectionLostAtom)
      .subscribe(({ openedBefore }) => client.loseConnection(openedBefore));
    const unsubscribeReturn = registry.subscribe(revalidationSignalAtom, client.skipRetryWait);

    return () => {
      unsubscribeLost();
      unsubscribeReturn();
      flushCoalescedInput();
      client.dispose({ leave: shouldLeaveRef.current?.() === true });
      if (clientRef.current === client) clientRef.current = null;
    };
  }, [
    targetId,
    runApp,
    resolveStreamUrl,
    webSocketFactory,
    handleClipboardPush,
    flushCoalescedInput,
    readPageSize,
    reportPageSize,
    registry,
  ]);

  // The cursor belongs to one agent's stay; the next one starts without it.
  useEffect(() => {
    if (agentControl === null) setAgentCursor(null);
  }, [agentControl]);

  const connectionStatusRef = useRef(connectionStatus);
  connectionStatusRef.current = connectionStatus;
  useEffect(() => {
    if (runningForAgent && connectionStatusRef.current === 'error') clientRef.current?.reconnect();
  }, [runningForAgent]);

  // Keep the hidden textarea initialized with the `\u200b` sentinel.
  useEffect(() => {
    const el = inputRef.current;
    if (el && el.value.length === 0) {
      el.value = INPUT_SENTINEL;
    }
  }, [inputRef]);

  const mapPoint = useCallback((clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return { x: 0, y: 0 };
    const vp = viewportRef.current;
    const targetW = vp ? vp.width : rect.width;
    const targetH = vp ? vp.height : rect.height;
    const x = Math.max(0, Math.min(targetW, ((clientX - rect.left) / rect.width) * targetW));
    const y = Math.max(0, Math.min(targetH, ((clientY - rect.top) / rect.height) * targetH));
    return { x, y };
  }, []);

  const focusInput = useCallback(() => {
    if (!interactive) return;
    const el = inputRef.current;
    if (el) {
      if (el.value.length === 0) el.value = INPUT_SENTINEL;
      el.focus({ preventScroll: true });
    }
  }, [interactive, inputRef]);

  const focusInputProgrammatically = useCallback(() => {
    if (!interactive) return;
    const el = inputRef.current;
    if (el) {
      if (el.value.length === 0) el.value = INPUT_SENTINEL;
      focusProgrammatically(registry, el, { preventScroll: true });
    }
  }, [interactive, inputRef, registry]);

  const reportBlockedPress = (event: PointerEvent<HTMLElement>) => {
    if (agentControl === 'driving') {
      onBlockedPress?.({ clientX: event.clientX, clientY: event.clientY });
    }
  };

  const queueWheel = useCallback(
    (at: { x: number; y: number }, delta: WheelDelta, modifiers: number, glides: boolean) => {
      // A modifier can turn scrolling into zooming, which must not apply to scrolling still on its way.
      if (wheelAimRef.current.modifiers !== modifiers) flushCoalescedInput();
      wheelAimRef.current = { x: at.x, y: at.y, modifiers };
      wheelGlideRef.current?.add(delta, glides);
      scheduleFlush();
    },
    [flushCoalescedInput, scheduleFlush],
  );

  const viewport = streamState?.viewport ?? null;
  const pageTouch = usePageTouch({
    options: interactiveProp ? (touch ?? null) : null,
    container: containerSize,
    page: viewport ?? pageSize ?? containerSize,
    boxRef: canvasBoxRef,
    canvasRef,
    textRef: inputRef,
    focus: pageFocus,
    active: interactive && paneFocused !== false && !paused && isIntersecting,
    connected: connectionStatus === 'connected',
    send: (message) => clientRef.current?.send(message),
    onClick: (point) => {
      onInteract?.();
      flushCoalescedInput();
      const click = { type: 'mouse', ...point, modifiers: 0 } as const;
      const send = (message: BrowserStreamClientMessage) => clientRef.current?.send(message);
      // The pointer arrives before it presses, as a mouse would, for menus that open on hover.
      send({ ...click, action: 'move', button: 'none', buttons: 0, clickCount: 0 });
      send({ ...click, action: 'down', button: 'left', buttons: 1, clickCount: 1 });
      send({ ...click, action: 'up', button: 'left', buttons: 0, clickCount: 1 });
    },
    onBlockedTap:
      agentControl === null
        ? null
        : (press) => {
            onInteract?.();
            if (agentControl === 'driving') onBlockedPress?.(press);
          },
    onScroll: (at, by) => {
      if (interactive) queueWheel(at, by, 0, false);
    },
    onDetail: (magnified) => {
      const scale = touch?.zoomable && !magnified ? 1 : RENDER_SCALE;
      if (frameScaleRef.current === scale) return;
      frameScaleRef.current = scale;
      const size = readPageSize();
      if (size) clientRef.current?.setFrameCap(size.width * scale, size.height * scale);
    },
  });
  /** Fingers have their own handling; the mouse events a phone makes up for them are not wanted. */
  const isFinger = (event: PointerEvent) => touch !== undefined && event.pointerType !== 'mouse';

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (isFinger(event)) return;
    if (!interactive) {
      reportBlockedPress(event);
      return;
    }
    event.preventDefault();
    onInteract?.();
    if (touch) pageTouch.noteClick(mapPoint(event.clientX, event.clientY));
    else focusInput();
    flushCoalescedInput();

    try {
      event.currentTarget.setPointerCapture?.(event.pointerId);
    } catch {
      // ignore if synthetic event has no active pointerId
    }

    const button = mouseButtonOf(event.button);
    const pt = mapPoint(event.clientX, event.clientY);
    lastPointRef.current = pt;
    activeButtonsRef.current = event.buttons;

    const now = Date.now();
    const prev = lastClickRef.current;
    const isMulti =
      prev !== null &&
      prev.button === button &&
      now - prev.time <= MULTI_CLICK_MS &&
      Math.hypot(pt.x - prev.x, pt.y - prev.y) <= MULTI_CLICK_SLOP_PX;
    const clickCount = isMulti ? Math.min(3, prev.count + 1) : 1;
    lastClickRef.current = { button, time: now, x: pt.x, y: pt.y, count: clickCount };

    clientRef.current?.send({
      type: 'mouse',
      action: 'down',
      x: pt.x,
      y: pt.y,
      button,
      buttons: event.buttons,
      clickCount,
      modifiers: cdpModifiers(event),
    });
  };

  const handlePointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || isFinger(event)) return;
    const pt = mapPoint(event.clientX, event.clientY);
    lastPointRef.current = pt;
    pendingMoveRef.current = {
      type: 'mouse',
      action: 'move',
      x: pt.x,
      y: pt.y,
      button: 'none',
      buttons: event.buttons,
      clickCount: 0,
      modifiers: cdpModifiers(event),
    };
    scheduleFlush();
  };

  const handlePointerUp = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || isFinger(event)) return;
    event.preventDefault();
    flushCoalescedInput();
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // ignore
    }
    const button = mouseButtonOf(event.button);
    const pt = mapPoint(event.clientX, event.clientY);
    lastPointRef.current = pt;
    activeButtonsRef.current = event.buttons;
    const clickCount =
      lastClickRef.current && lastClickRef.current.button === button
        ? lastClickRef.current.count
        : 1;
    clientRef.current?.send({
      type: 'mouse',
      action: 'up',
      x: pt.x,
      y: pt.y,
      button,
      buttons: event.buttons,
      clickCount,
      modifiers: cdpModifiers(event),
    });
  };

  const handlePointerCancel = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || isFinger(event)) return;
    flushCoalescedInput();
    try {
      if (event.currentTarget.hasPointerCapture?.(event.pointerId)) {
        event.currentTarget.releasePointerCapture?.(event.pointerId);
      }
    } catch {
      // ignore
    }
    let remaining = activeButtonsRef.current;
    activeButtonsRef.current = 0;
    if (remaining === 0) return;
    const pt = lastPointRef.current;
    for (const bit of [1, 2, 4]) {
      if ((remaining & bit) === 0) continue;
      remaining ^= bit;
      clientRef.current?.send({
        type: 'mouse',
        action: 'up',
        x: pt.x,
        y: pt.y,
        button: pressedButtonOf(bit),
        buttons: remaining,
        clickCount: 1,
        modifiers: 0,
      });
    }
  };

  const handleWheel = (event: WheelEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    const pt = mapPoint(event.clientX, event.clientY);
    const scale = event.deltaMode === 1 ? WHEEL_LINE_PX : 1;
    const modifiers = cdpModifiers(event);
    queueWheel(
      pt,
      { x: event.deltaX * scale, y: event.deltaY * scale },
      modifiers,
      modifiers === 0 && isWheelNotch(event.nativeEvent) && !prefersReducedMotion(),
    );
  };

  const handleKeyDown = (event: KeyboardEvent<PageInput>) => {
    if (!interactive) return;
    // An Isagi shortcut took this key, so the page sees neither its press nor its release.
    if (event.nativeEvent.defaultPrevented) {
      claimedKeysRef.current.add(event.code);
      return;
    }
    claimedKeysRef.current.delete(event.code);
    const decision = classifyBrowserTextareaKey(
      {
        key: event.key,
        code: event.code,
        keyCode: event.keyCode,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: event.nativeEvent.isComposing,
      },
      { isMac: isMacPlatform(), isDesktop: hasDesktopHost() },
    );

    if (decision === 'exempt' || decision === 'ignore_ime') {
      return;
    }
    if (decision === 'swallow_close_window') {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (decision === 'blur_escape') {
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.blur();
      return;
    }

    event.preventDefault();
    event.stopPropagation();

    const isMac = isMacPlatform();
    const dispatched =
      decision === 'forward_copy_cut'
        ? { text: undefined, modifiers: cdpModifiers(event) }
        : resolveBrowserKeyDispatch(
            {
              key: event.key,
              altKey: event.altKey,
              ctrlKey: event.ctrlKey,
              metaKey: event.metaKey,
              shiftKey: event.shiftKey,
              getModifierState: (k) => event.getModifierState(k),
            },
            { isMac },
          );
    flushCoalescedInput();
    clientRef.current?.send({
      type: 'key',
      action: 'down',
      key: event.key,
      code: event.code,
      ...(dispatched.text !== undefined ? { text: dispatched.text } : {}),
      windowsVirtualKeyCode: event.keyCode,
      modifiers: dispatched.modifiers,
      autoRepeat: event.repeat,
    });
    pageTouch.forgetTyping();
  };

  const handleKeyUp = (event: KeyboardEvent<PageInput>) => {
    if (!interactive) return;
    if (claimedKeysRef.current.delete(event.code)) return;
    if (
      event.nativeEvent.isComposing ||
      event.keyCode === 229 ||
      event.key === 'Process' ||
      event.key === 'Unidentified'
    ) {
      return;
    }
    const decision = classifyBrowserTextareaKey(
      {
        key: event.key,
        code: event.code,
        keyCode: event.keyCode,
        altKey: event.altKey,
        ctrlKey: event.ctrlKey,
        metaKey: event.metaKey,
        shiftKey: event.shiftKey,
        isComposing: false,
      },
      { isMac: isMacPlatform(), isDesktop: hasDesktopHost() },
    );
    if (
      decision === 'exempt' ||
      decision === 'swallow_close_window' ||
      decision === 'blur_escape'
    ) {
      return;
    }
    event.preventDefault();
    event.stopPropagation();
    clientRef.current?.send({
      type: 'key',
      action: 'up',
      key: event.key,
      code: event.code,
      windowsVirtualKeyCode: event.keyCode,
      modifiers: cdpModifiers(event),
      autoRepeat: false,
    });
  };

  const handleInput = (event: FormEvent<HTMLTextAreaElement>) => {
    if (!interactive) return;
    const native = event.nativeEvent as InputEvent;
    if (native.isComposing) return;
    const el = event.currentTarget;
    const raw = el.value;
    const inputType = native.inputType;
    el.value = INPUT_SENTINEL;
    flushCoalescedInput();

    if (inputType === 'deleteContentBackward') {
      clientRef.current?.send({
        type: 'key',
        action: 'down',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        modifiers: 0,
        autoRepeat: false,
      });
      clientRef.current?.send({
        type: 'key',
        action: 'up',
        key: 'Backspace',
        code: 'Backspace',
        windowsVirtualKeyCode: 8,
        modifiers: 0,
        autoRepeat: false,
      });
      return;
    }
    if (inputType === 'deleteContentForward') {
      clientRef.current?.send({
        type: 'key',
        action: 'down',
        key: 'Delete',
        code: 'Delete',
        windowsVirtualKeyCode: 46,
        modifiers: 0,
        autoRepeat: false,
      });
      clientRef.current?.send({
        type: 'key',
        action: 'up',
        key: 'Delete',
        code: 'Delete',
        windowsVirtualKeyCode: 46,
        modifiers: 0,
        autoRepeat: false,
      });
      return;
    }

    const text = raw.replaceAll(INPUT_SENTINEL, '');
    if (text.length > 0) {
      clientRef.current?.send({ type: 'insertText', text });
    }
  };

  const handlePaste = (event: ClipboardEvent<PageInput>) => {
    if (!interactive) return;
    event.preventDefault();
    flushCoalescedInput();
    const text = event.clipboardData.getData('text/plain');
    if (text.length > 0) {
      clientRef.current?.send({ type: 'insertText', text });
    }
    event.currentTarget.value = INPUT_SENTINEL;
    pageTouch.forgetTyping();
  };

  const handleCopyOrCut =
    (kind: 'copy' | 'cut') => (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (!interactive) return;
      event.preventDefault();
      flushCoalescedInput();
      const key = kind === 'copy' ? 'c' : 'x';
      const code = kind === 'copy' ? 'KeyC' : 'KeyX';
      const vk = kind === 'copy' ? 67 : 88;
      const modifiers = isMacPlatform() ? 4 : 2;
      clientRef.current?.send({
        type: 'key',
        action: 'down',
        key,
        code,
        windowsVirtualKeyCode: vk,
        modifiers,
        autoRepeat: false,
      });
      clientRef.current?.send({
        type: 'key',
        action: 'up',
        key,
        code,
        windowsVirtualKeyCode: vk,
        modifiers,
        autoRepeat: false,
      });
    };

  const effectiveFailure: BrowserViewFailure | null = streamError
    ? {
        code: streamError.code,
        reason: streamError.reason,
        missingLibraries: streamError.missingLibraries,
        diagnostic: streamError.diagnostic,
      }
    : failure;

  const currentUrl = streamState ? streamState.url : initialUrl;
  const effectiveStatus = statusOverride ?? streamState?.status ?? 'idle';
  const effectiveNavigationError = streamState ? streamState.navigationError : navigationError;
  const showFailure =
    effectiveFailure !== null || effectiveStatus === 'crashed' || effectiveStatus === 'failed';
  const showNavError = !showFailure && effectiveNavigationError !== null;
  const showBlank =
    !showFailure && !showNavError && connectionStatus !== 'gone' && currentUrl === null;

  const pageHidden = showBlank || showFailure || showNavError;

  const handleRetryOrRestart = () => {
    setStreamError(null);
    // Restarting is the agent's call while it holds the page; the user can still look again.
    if (onRestartTarget && agentControl === null) {
      void Promise.resolve(onRestartTarget()).finally(() => {
        clientRef.current?.reconnect();
      });
      return;
    }
    clientRef.current?.reconnect();
  };

  // Compute aspect-ratio-preserving CSS dimensions inside the container so a viewer never sees
  // a stretched frame when another client owns a differently shaped viewport.
  const canvasBox = (() => {
    // A phone draws the page at its own size and moves it with a transform.
    if (touch) return pageTouch.drawnSize ?? { width: 0, height: 0 };
    if (!containerSize || !frameAspect || frameAspect.width <= 0 || frameAspect.height <= 0) {
      return containerSize;
    }
    const scale = Math.min(
      containerSize.width / frameAspect.width,
      containerSize.height / frameAspect.height,
    );
    return {
      width: Math.max(1, Math.round(frameAspect.width * scale)),
      height: Math.max(1, Math.round(frameAspect.height * scale)),
    };
  })();
  const canvasBoxStyle = canvasBox ?? { width: '100%', height: '100%' };

  const holdsFocusInside = useCallback(() => {
    const active = typeof document !== 'undefined' ? document.activeElement : null;
    if (!active) return false;
    if (containerRef.current?.contains(active)) return true;
    if (overlayHost?.contains(active)) return true;
    return false;
  }, [overlayHost]);

  const canTakePromptFocus = useCallback(
    () => paneFocused === true || holdsFocusInside(),
    [paneFocused, holdsFocusInside],
  );

  const handleSelectOption = (index: number) => {
    if (!selectMenu) return;
    const id = selectMenu.selectId;
    setSelectMenu(null);
    clientRef.current?.send({ type: 'selectReply', selectId: id, index });
    if (canTakePromptFocus()) focusInputProgrammatically();
  };

  const handleDismissSelect = () => {
    if (!selectMenu) return;
    const id = selectMenu.selectId;
    setSelectMenu(null);
    clientRef.current?.send({ type: 'selectReply', selectId: id, index: null });
    if (canTakePromptFocus()) focusInputProgrammatically();
  };

  const handleDialogReply = (accept: boolean, promptText: string | null) => {
    if (!dialog) return;
    const id = dialog.dialogId;
    setDialog(null);
    clientRef.current?.send({ type: 'dialogReply', dialogId: id, accept, promptText });
    if (canTakePromptFocus()) focusInputProgrammatically();
  };

  const handleCancelFileChooser = () => {
    if (!fileChooser) return;
    const id = fileChooser.chooserId;
    setFileChooser(null);
    setUploadError(null);
    setUploading(false);
    clientRef.current?.send({ type: 'fileChooserCancel', chooserId: id });
    if (canTakePromptFocus()) focusInputProgrammatically();
  };

  const handleFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const selected = event.target.files ? Array.from(event.target.files) : [];
    event.target.value = '';
    if (!fileChooser || !targetId || selected.length === 0) return;
    const chooserId = fileChooser.chooserId;
    setUploading(true);
    setUploadError(null);
    void runApp(
      RuntimeApi.use((api) => api.uploadBrowserFiles(targetId, chooserId, selected)),
    ).then(
      (result) => {
        setUploading(false);
        if (result.ok) {
          setFileChooser((prev) => (prev?.chooserId === chooserId ? null : prev));
          if (canTakePromptFocus()) focusInputProgrammatically();
          return;
        }
        if (result.code === 'browser_upload_too_large') {
          setUploadError(browserCopy.fileChooser.tooLarge);
        } else if (result.reason === 'file_chooser_not_open') {
          setFileChooser((prev) => (prev?.chooserId === chooserId ? null : prev));
          setUploadError(null);
          setUploadNotice(browserCopy.fileChooser.chooserClosed);
        } else if (result.reason === 'target_not_found') {
          setFileChooser((prev) => (prev?.chooserId === chooserId ? null : prev));
          setUploadError(null);
          setUploadNotice(browserCopy.fileChooser.pageGone);
        } else {
          setUploadError(browserCopy.fileChooser.failed);
        }
      },
      () => {
        setUploading(false);
        setUploadError(browserCopy.fileChooser.failed);
      },
    );
  };

  const handleDismissDownload = (downloadId: string) => {
    setDismissedDownloads((prev) => {
      const next = new Set(prev);
      next.add(downloadId);
      return next;
    });
  };

  const visibleDownloads = downloads.filter((item) => !dismissedDownloads.has(item.downloadId));

  // Map the <select> control's page coordinates through the drawn canvas rectangle relative to
  // the overlay host so the menu stays anchored under device zoom and letterboxing.
  const selectAnchor: SelectMenuAnchorRect | null = (() => {
    if (!selectMenu) return null;
    const canvas = canvasRef.current;
    const host = overlayHost ?? containerRef.current;
    if (!canvas || !host) return null;
    const canvasRect = canvas.getBoundingClientRect();
    const hostRect = host.getBoundingClientRect();
    if (
      canvasRect.width <= 0 ||
      canvasRect.height <= 0 ||
      hostRect.width <= 0 ||
      hostRect.height <= 0
    ) {
      return {
        left: selectMenu.x,
        top: selectMenu.y,
        width: selectMenu.width,
        height: selectMenu.height,
        hostWidth: hostRect.width > 0 ? hostRect.width : 400,
        hostHeight: hostRect.height > 0 ? hostRect.height : 300,
      };
    }
    const vp = viewportRef.current;
    const scaleX = vp && vp.width > 0 ? canvasRect.width / vp.width : 1;
    const scaleY = vp && vp.height > 0 ? canvasRect.height / vp.height : 1;
    return {
      left: canvasRect.left - hostRect.left + selectMenu.x * scaleX,
      top: canvasRect.top - hostRect.top + selectMenu.y * scaleY,
      width: selectMenu.width * scaleX,
      height: selectMenu.height * scaleY,
      hostWidth: hostRect.width,
      hostHeight: hostRect.height,
    };
  })();

  const shouldAutoFocusPrompt = paneFocused === true || holdsFocusInside();
  // Prompts wait on whoever holds the page. Finished downloads stay the user's to save.
  const hasBottomBars =
    (interactive && fileChooser !== null) || uploadNotice !== null || visibleDownloads.length > 0;
  const promptOverlays = (
    <>
      {interactive && selectMenu && selectAnchor ? (
        <SelectMenuOverlay
          menu={selectMenu}
          anchor={selectAnchor}
          autoFocus={shouldAutoFocusPrompt}
          touch={touch !== undefined}
          onSelect={handleSelectOption}
          onDismiss={handleDismissSelect}
        />
      ) : null}

      {interactive && dialog ? (
        <DialogOverlay
          dialog={dialog}
          autoFocus={shouldAutoFocusPrompt}
          onReply={handleDialogReply}
        />
      ) : null}

      {hasBottomBars ? (
        <div
          data-browser-prompt-tray
          className="pointer-events-none absolute inset-x-2 bottom-2 z-25 flex flex-col items-center gap-1.5"
        >
          {interactive && fileChooser ? (
            <div
              role="region"
              aria-label={
                fileChooser.multiple
                  ? browserCopy.fileChooser.multiplePrompt
                  : browserCopy.fileChooser.singlePrompt
              }
              data-browser-file-chooser={fileChooser.chooserId}
              className="pointer-events-auto flex w-full max-w-md flex-col gap-1.5 rounded-lg border border-line/40 bg-elevated/95 px-3 py-2 shadow-lift backdrop-blur-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2 text-[12.5px] text-fg">
                  <FileUp size={14} aria-hidden className="shrink-0 text-blue" />
                  <span className="truncate">
                    {fileChooser.multiple
                      ? browserCopy.fileChooser.multiplePrompt
                      : browserCopy.fileChooser.singlePrompt}
                  </span>
                </div>
                <div className="flex shrink-0 items-center gap-1.5">
                  <input
                    ref={fileInputRef}
                    type="file"
                    multiple={fileChooser.multiple}
                    accept={
                      fileChooser.accept.length > 0 ? fileChooser.accept.join(',') : undefined
                    }
                    onChange={handleFileInputChange}
                    data-browser-file-input
                    className="sr-only"
                  />
                  <Button
                    type="button"
                    variant="primary"
                    size="sm"
                    className="phone:min-h-11"
                    disabled={uploading}
                    onClick={() => fileInputRef.current?.click()}
                    data-browser-file-choose
                  >
                    {uploading
                      ? browserCopy.fileChooser.uploading
                      : fileChooser.multiple
                        ? browserCopy.fileChooser.chooseMultiple
                        : browserCopy.fileChooser.chooseSingle}
                  </Button>
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="phone:min-h-11"
                    disabled={uploading}
                    onClick={handleCancelFileChooser}
                    data-browser-file-cancel
                  >
                    {browserCopy.fileChooser.cancel}
                  </Button>
                </div>
              </div>
              {uploadError ? (
                <p role="alert" data-browser-file-error className="text-[12px] text-error">
                  {uploadError}
                </p>
              ) : null}
            </div>
          ) : null}

          {uploadNotice !== null ? (
            <div
              role="alert"
              data-browser-upload-notice
              className="pointer-events-auto flex w-full max-w-md items-center gap-2 rounded-lg border border-error/35 bg-elevated/95 px-3 py-2 text-[12.5px] text-fg shadow-lift backdrop-blur-sm"
            >
              <TriangleAlert size={14} aria-hidden className="shrink-0 text-error" />
              <span className="min-w-0 flex-1">{uploadNotice}</span>
              <button
                type="button"
                aria-label={browserCopy.actions.dismiss}
                onClick={() => setUploadNotice(null)}
                className="grid size-6 shrink-0 place-items-center rounded text-fg-muted transition-colors duration-fast ease-expo hover:bg-tint/10 hover:text-fg"
              >
                <X size={13} aria-hidden />
              </button>
            </div>
          ) : null}

          {visibleDownloads.length > 0 ? (
            <div
              data-browser-downloads
              className="pointer-events-auto flex w-full max-w-md flex-col gap-1"
            >
              {visibleDownloads.map((item) => (
                <div
                  key={item.downloadId}
                  role="status"
                  data-browser-download={item.downloadId}
                  data-browser-download-state={item.state}
                  className="flex items-center gap-2 rounded-lg border border-line/40 bg-elevated/95 px-3 py-1.5 text-[12.5px] text-fg shadow-lift backdrop-blur-sm"
                >
                  <Download size={14} aria-hidden className="shrink-0 text-blue" />
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-fg">{item.fileName}</p>
                    <p className="font-mono text-[11px] text-fg-muted">
                      {item.state === 'started'
                        ? item.totalBytes > 0
                          ? `${Math.min(100, Math.round((item.receivedBytes / item.totalBytes) * 100))}%`
                          : browserCopy.download.started
                        : item.state === 'completed'
                          ? browserCopy.download.completed
                          : browserCopy.download.canceled}
                    </p>
                  </div>
                  {item.state === 'completed' && item.url ? (
                    <a
                      href={item.url}
                      download={item.fileName}
                      data-browser-download-save={item.downloadId}
                      className="inline-flex shrink-0 items-center rounded-md border border-blue/32 bg-blue/15 px-3 py-1.5 text-[12.5px] font-medium text-fg transition duration-micro ease-expo hover:bg-blue/22 focus-visible:outline-2 focus-visible:outline-blue"
                    >
                      {browserCopy.download.save}
                    </a>
                  ) : null}
                  <button
                    type="button"
                    aria-label={browserCopy.download.dismiss}
                    data-browser-download-dismiss={item.downloadId}
                    onClick={() => handleDismissDownload(item.downloadId)}
                    className="grid size-6 shrink-0 place-items-center rounded text-fg-muted transition-colors duration-fast ease-expo hover:bg-tint/10 hover:text-fg"
                  >
                    <X size={13} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );

  const navErrorCopy = showNavError
    ? browserNavigationErrorCopy(effectiveNavigationError.url, effectiveNavigationError.errorText)
    : null;

  const canvas = (
    <div
      ref={canvasBoxRef}
      className={touch ? 'absolute top-0 left-0 origin-top-left' : 'relative flex-none'}
      style={canvasBoxStyle}
    >
      <canvas
        ref={canvasRef}
        data-browser-canvas
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onWheel={handleWheel}
        onContextMenu={(event) => event.preventDefault()}
        className={`block size-full select-none ${touch ? 'shadow-soft' : ''} ${pageHidden ? 'opacity-0' : 'opacity-100'}`}
      />
      <AgentCursorOverlay
        cursor={agentControl === 'driving' && !pageHidden ? agentCursor : null}
        viewport={streamState?.viewport ?? null}
        box={canvasBox}
      />
    </div>
  );

  return (
    <div
      ref={containerRef}
      data-browser-view
      data-browser-status={effectiveStatus}
      data-browser-connection={connectionStatus}
      className={`relative flex h-full w-full items-center justify-center overflow-hidden ${showBlank ? '' : touch ? 'bg-scrim/70' : 'bg-canvas'} ${className}`}
    >
      <div ref={pageTouch.textHostRef} className="contents">
        <textarea
          ref={inputRef}
          data-browser-input="true"
          aria-label="Browser page input"
          tabIndex={interactive ? 0 : -1}
          autoCapitalize="off"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          defaultValue={INPUT_SENTINEL}
          onKeyDown={handleKeyDown}
          onKeyUp={handleKeyUp}
          onBlur={() => claimedKeysRef.current.clear()}
          onInput={handleInput}
          onPaste={handlePaste}
          onCopy={handleCopyOrCut('copy')}
          onCut={handleCopyOrCut('cut')}
          // On a phone, in view and at a size Safari does not zoom in on.
          className={
            touch ? TOUCH_INPUT : 'pointer-events-none fixed -top-96 -left-96 h-px w-px opacity-0'
          }
        />
      </div>
      {touch ? (
        // A real password field, so the phone's keyboard neither suggests nor learns what is typed.
        <div ref={pageTouch.passwordHostRef} className="contents">
          <input
            ref={pageTouch.passwordRef}
            type="password"
            data-browser-input="true"
            data-browser-password-input
            aria-label="Browser page password input"
            tabIndex={-1}
            autoComplete="off"
            defaultValue={INPUT_SENTINEL}
            onKeyDown={handleKeyDown}
            onKeyUp={handleKeyUp}
            onBlur={() => claimedKeysRef.current.clear()}
            onPaste={handlePaste}
            className={TOUCH_INPUT}
          />
        </div>
      ) : null}

      {touch ? (
        <div
          ref={pageTouch.surfaceRef}
          data-browser-touch
          className="absolute inset-0 touch-none overflow-hidden select-none"
        >
          {canvas}
        </div>
      ) : (
        canvas
      )}

      {clipboardNotice !== null && (
        <div
          role="status"
          data-browser-clipboard-notice
          style={touch ? { bottom: touch.reserve + 12 } : undefined}
          className="absolute right-3 bottom-3 z-20 flex max-w-md items-center gap-2 rounded-md border border-line/40 bg-elevated/95 px-3 py-2 text-[12px] text-fg shadow-soft backdrop-blur-sm"
        >
          <span className="flex-1">{clipboardNotice}</span>
          <button
            type="button"
            aria-label={browserCopy.actions.dismiss}
            onClick={() => setClipboardNotice(null)}
            className="grid size-5 place-items-center rounded text-fg-muted hover:bg-tint/10 hover:text-fg"
          >
            <X size={12} />
          </button>
        </div>
      )}

      {connectionStatus === 'reconnecting' && !showFailure && (
        <div
          role="status"
          data-browser-reconnecting
          className="pointer-events-none absolute top-2.5 right-3 z-20 rounded-md border border-line/35 bg-elevated/90 px-2.5 py-1 text-[11.5px] text-fg-muted shadow-soft backdrop-blur-sm"
        >
          {browserCopy.status.reconnecting}
        </div>
      )}

      {!showFailure &&
        !showNavError &&
        !showBlank &&
        !hasPaintedFrame &&
        connectionStatus !== 'gone' && (
          <div
            data-browser-loading
            className="pointer-events-none absolute inset-0 z-10 grid place-items-center bg-canvas/70"
          >
            <p className="text-[12.5px] text-fg-muted">
              {connectionStatus === 'reconnecting'
                ? browserCopy.status.reconnecting
                : browserCopy.status.connecting}
            </p>
          </div>
        )}

      {showNavError && navErrorCopy && effectiveNavigationError && (
        <BrowserErrorCard
          data-browser-navigation-failure
          title={navErrorCopy.title}
          body={navErrorCopy.body}
          diagnostic={effectiveNavigationError.errorText}
          action={
            onRetryNavigation && {
              label: browserCopy.actions.retry,
              disabled: agentControl !== null,
              run: () => onRetryNavigation(effectiveNavigationError.url),
            }
          }
        />
      )}

      {showBlank && (
        <div
          data-browser-blank
          onPointerDown={reportBlockedPress}
          onMouseDown={() => onInteract?.()}
          className="absolute inset-0 z-10 grid place-items-center px-6 text-center"
        >
          <div className="flex max-w-md flex-col items-center gap-1.5">
            <p className="text-[13px] text-fg-muted">
              {touch ? browserCopy.blank.bodyBelow : browserCopy.blank.body}
            </p>
            <MonoAside>{browserCopy.blank.aside}</MonoAside>
          </div>
        </div>
      )}

      {connectionStatus === 'gone' && !showFailure && (
        <div
          data-browser-gone
          className="absolute inset-0 z-20 grid place-items-center bg-canvas/95 px-6 text-center"
        >
          <p className="text-[13px] text-fg-muted">{browserCopy.status.targetGone}</p>
        </div>
      )}

      {showFailure && (
        <BrowserFailurePanel
          failure={effectiveFailure}
          crashed={effectiveStatus === 'crashed'}
          restartable={agentControl === null}
          onRetry={handleRetryOrRestart}
        />
      )}

      {overlayHost ? createPortal(promptOverlays, overlayHost) : promptOverlays}
    </div>
  );
}
