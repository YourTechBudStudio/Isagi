import { RefreshCw, TriangleAlert, X } from 'lucide-react';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ClipboardEvent,
  type FormEvent,
  type KeyboardEvent,
  type PointerEvent,
  type ReactElement,
  type RefObject,
  type WheelEvent,
} from 'react';

import type {
  BrowserFailureReason,
  BrowserNavigationError,
  BrowserRuntimeStatus,
  BrowserStreamClientMessage,
  BrowserStreamErrorCode,
  BrowserStreamMouseButton,
  BrowserTargetId,
  BrowserViewportState,
} from '@isagi/shared/contracts';

import { Button } from '../../components/Button.js';
import { MonoAside } from '../../components/MonoAside.js';
import { browserCopy, browserFailureCopy, browserNavigationErrorCopy } from '../../copy/index.js';
import {
  createBrowserStreamClient,
  type BrowserStreamClient,
  type BrowserStreamConnectionStatus,
  type BrowserStreamErrorMessage,
  type BrowserStreamStateMessage,
} from '../../lib/browser/stream-client.js';
import { hasDesktopHost } from '../../lib/desktop-bridge.js';
import { RuntimeApi } from '../../lib/runtime/client.js';
import { useAppRun } from '../../lib/state/registry.js';
import {
  cdpModifiers,
  classifyBrowserTextareaKey,
  resolveBrowserKeyDispatch,
} from './input-keys.js';

const INPUT_SENTINEL = '\u200b';
const RENDER_SCALE = 2;
const WHEEL_LINE_PX = 16;
const MULTI_CLICK_MS = 500;
const MULTI_CLICK_SLOP_PX = 4;

export interface BrowserViewFailure {
  readonly code: BrowserStreamErrorCode | null;
  readonly reason: BrowserFailureReason | string | null;
  readonly missingLibraries: readonly string[];
  readonly diagnostic: string | null;
}

export interface BrowserViewProps {
  readonly targetId: BrowserTargetId | null;
  readonly onRestartTarget?: () => Promise<void> | void;
  readonly onRetryNavigation?: ((url: string) => void) | undefined;
  readonly onTargetGone?: () => void;
  readonly paused?: boolean;
  readonly statusOverride?: BrowserRuntimeStatus;
  readonly failure?: BrowserViewFailure | null;
  readonly navigationError?: BrowserNavigationError | null;
  readonly initialUrl?: string | null;
  readonly interactive?: boolean;
  readonly onStateChange?: (state: BrowserStreamStateMessage) => void;
  readonly onInteract?: () => void;
  readonly inputRef?: RefObject<HTMLTextAreaElement | null>;
  readonly className?: string;
  /**
   * The size a pane-sized page should take, when that is not this view's own box: a device is drawn smaller than the
   * pane around it. `null` while it is still being measured; omitted, the view's box is the page's size.
   */
  readonly pageSize?: { readonly width: number; readonly height: number } | null;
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
const getDocumentHidden = () => typeof document !== 'undefined' && document.hidden;
const getServerDocumentHidden = () => false;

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

export function BrowserView({
  targetId,
  onRestartTarget,
  onRetryNavigation,
  onTargetGone,
  paused = false,
  statusOverride,
  failure = null,
  navigationError = null,
  initialUrl = null,
  interactive = true,
  onStateChange,
  onInteract,
  inputRef: externalInputRef,
  className = '',
  pageSize,
  resolveStreamUrl,
  webSocketFactory,
}: BrowserViewProps): ReactElement {
  const runApp = useAppRun();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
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
  const [streamState, setStreamState] = useState<BrowserStreamStateMessage | null>(null);
  const [streamError, setStreamError] = useState<BrowserStreamErrorMessage | null>(null);
  const [clipboardNotice, setClipboardNotice] = useState<string | null>(null);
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
  const onTargetGoneRef = useRef(onTargetGone);
  onTargetGoneRef.current = onTargetGone;

  const pageSizeRef = useRef(pageSize);
  pageSizeRef.current = pageSize;
  /** The box a pane-sized page fills, or `null` while it has no usable size. */
  const readPageSize = useCallback(() => {
    const size =
      pageSizeRef.current === undefined
        ? containerRef.current?.getBoundingClientRect()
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
      client.setFrameCap(size.width * RENDER_SCALE, size.height * RENDER_SCALE);
      client.send({ type: 'resize', ...size });
    },
    [readPageSize],
  );

  // Coalesce high-frequency pointermove and wheel events onto requestAnimationFrame.
  const pendingMoveRef = useRef<Extract<BrowserStreamClientMessage, { type: 'mouse' }> | null>(
    null,
  );
  const pendingWheelRef = useRef<Extract<BrowserStreamClientMessage, { type: 'wheel' }> | null>(
    null,
  );
  const rafRef = useRef<number | null>(null);
  const lastClickRef = useRef<{
    button: BrowserStreamMouseButton;
    time: number;
    x: number;
    y: number;
    count: number;
  } | null>(null);

  const flushCoalescedInput = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    const move = pendingMoveRef.current;
    const wheel = pendingWheelRef.current;
    pendingMoveRef.current = null;
    pendingWheelRef.current = null;
    if (move) clientRef.current?.send(move);
    if (wheel) clientRef.current?.send(wheel);
  }, []);

  const scheduleFlush = useCallback(() => {
    if (rafRef.current === null) {
      rafRef.current = requestAnimationFrame(flushCoalescedInput);
    }
  }, [flushCoalescedInput]);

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
      const rect = node.getBoundingClientRect();
      const width = Math.round(rect.width);
      const height = Math.round(rect.height);
      if (width < 16 || height < 16) return;
      setContainerSize((prev) =>
        prev && prev.width === width && prev.height === height ? prev : { width, height },
      );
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
  }, [effectivePaused]);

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
      setHasPaintedFrame(false);
      return;
    }

    setStreamError(null);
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
      ? { maxWidth: size.width * RENDER_SCALE, maxHeight: size.height * RENDER_SCALE }
      : null;

    const client = createBrowserStreamClient({
      resolveUrl,
      initialPaused: effectivePausedRef.current,
      initialFrameCap,
      ...(webSocketFactory ? { webSocketFactory } : {}),
      onFrame: (bitmap) => {
        const canvas = canvasRef.current;
        if (canvas && bitmap) {
          if (canvas.width !== bitmap.width || canvas.height !== bitmap.height) {
            canvas.width = bitmap.width;
            canvas.height = bitmap.height;
          }
          setFrameAspect((prev) =>
            prev && prev.width === bitmap.width && prev.height === bitmap.height
              ? prev
              : { width: bitmap.width, height: bitmap.height },
          );
          const ctx = canvas.getContext('2d');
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
      },
      onClipboard: handleClipboardPush,
      onError: (err) => {
        setStreamError(err);
      },
      onTargetGone: () => {
        onTargetGoneRef.current?.();
      },
      onStatusChange: (nextStatus) => {
        setConnectionStatus(nextStatus);
        if (nextStatus === 'connected') reportPageSize(client);
      },
    });
    clientRef.current = client;

    return () => {
      flushCoalescedInput();
      client.dispose();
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
  ]);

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

  const handlePointerDown = (event: PointerEvent<HTMLCanvasElement>) => {
    if (!interactive) return;
    event.preventDefault();
    onInteract?.();
    focusInput();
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
    if (!interactive) return;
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
    if (!interactive) return;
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
    if (!interactive) return;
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
    const dx = event.deltaX * scale;
    const dy = event.deltaY * scale;
    const prev = pendingWheelRef.current;
    pendingWheelRef.current = {
      type: 'wheel',
      x: pt.x,
      y: pt.y,
      deltaX: (prev?.deltaX ?? 0) + dx,
      deltaY: (prev?.deltaY ?? 0) + dy,
      modifiers: cdpModifiers(event),
    };
    scheduleFlush();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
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
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLTextAreaElement>) => {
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

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (!interactive) return;
    event.preventDefault();
    const text = event.clipboardData.getData('text/plain');
    if (text.length > 0) {
      clientRef.current?.send({ type: 'insertText', text });
    }
    event.currentTarget.value = INPUT_SENTINEL;
  };

  const handleCopyOrCut =
    (kind: 'copy' | 'cut') => (event: ClipboardEvent<HTMLTextAreaElement>) => {
      if (!interactive) return;
      event.preventDefault();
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

  const handleRetryOrRestart = () => {
    setStreamError(null);
    if (onRestartTarget) {
      void Promise.resolve(onRestartTarget()).finally(() => {
        clientRef.current?.reconnect();
      });
      return;
    }
    clientRef.current?.reconnect();
  };

  // Compute aspect-ratio-preserving CSS dimensions inside the container so a viewer never sees
  // a stretched frame when another client owns a differently shaped viewport.
  const canvasBoxStyle = (() => {
    if (!containerSize || !frameAspect || frameAspect.width <= 0 || frameAspect.height <= 0) {
      return { width: '100%', height: '100%' } as const;
    }
    const scale = Math.min(
      containerSize.width / frameAspect.width,
      containerSize.height / frameAspect.height,
    );
    return {
      width: `${Math.max(1, Math.round(frameAspect.width * scale))}px`,
      height: `${Math.max(1, Math.round(frameAspect.height * scale))}px`,
    } as const;
  })();

  const failureCopy = showFailure
    ? browserFailureCopy(
        effectiveFailure?.code ?? (effectiveStatus === 'crashed' ? 'chromium_crashed' : null),
        effectiveFailure?.reason ?? (effectiveStatus === 'crashed' ? 'chromium_crashed' : null),
      )
    : null;
  const navErrorCopy = showNavError
    ? browserNavigationErrorCopy(effectiveNavigationError.url, effectiveNavigationError.errorText)
    : null;

  return (
    <div
      ref={containerRef}
      data-browser-view
      data-browser-status={effectiveStatus}
      data-browser-connection={connectionStatus}
      className={`relative flex h-full w-full items-center justify-center overflow-hidden ${showBlank ? '' : 'bg-canvas'} ${className}`}
    >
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
        className="pointer-events-none fixed -top-96 -left-96 h-px w-px opacity-0"
      />

      <canvas
        ref={canvasRef}
        data-browser-canvas
        style={canvasBoxStyle}
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={handlePointerUp}
        onPointerCancel={handlePointerCancel}
        onWheel={handleWheel}
        onContextMenu={(event) => event.preventDefault()}
        className={`block select-none ${showBlank || showFailure || showNavError ? 'opacity-0' : 'opacity-100'}`}
      />

      {clipboardNotice !== null && (
        <div
          role="status"
          data-browser-clipboard-notice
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
        <div
          role="alert"
          data-browser-navigation-failure
          className="absolute inset-0 z-20 grid place-items-center bg-canvas px-6"
        >
          <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-line/35 bg-elevated/80 p-5 shadow-soft">
            <div className="flex items-start gap-2.5">
              <TriangleAlert size={16} className="mt-0.5 flex-none text-error" />
              <div className="space-y-1">
                <p className="text-[13.5px] font-medium text-fg">{navErrorCopy.title}</p>
                <p className="text-[12.5px] text-fg-muted">{navErrorCopy.body}</p>
              </div>
            </div>
            <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
              <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
                {browserCopy.diagnosticLabel}
              </p>
              <pre className="overflow-auto whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-fg-muted">
                {effectiveNavigationError.errorText}
              </pre>
            </div>
            {onRetryNavigation && (
              <div className="flex items-center gap-2 pt-1">
                <Button
                  variant="secondary"
                  size="sm"
                  icon={RefreshCw}
                  onClick={() => onRetryNavigation(effectiveNavigationError.url)}
                >
                  {browserCopy.actions.retry}
                </Button>
              </div>
            )}
          </div>
        </div>
      )}

      {showBlank && (
        <div
          data-browser-blank
          onMouseDown={() => onInteract?.()}
          className="absolute inset-0 z-10 grid place-items-center px-6 text-center"
        >
          <div className="flex max-w-md flex-col items-center gap-1.5">
            <p className="text-[13px] text-fg-muted">{browserCopy.blank.body}</p>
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

      {showFailure && failureCopy && (
        <div
          role="alert"
          data-browser-failure
          className="absolute inset-0 z-20 grid place-items-center bg-canvas px-6"
        >
          <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-line/35 bg-elevated/80 p-5 shadow-soft">
            <div className="flex items-start gap-2.5">
              <TriangleAlert size={16} className="mt-0.5 flex-none text-error" />
              <div className="space-y-1">
                <p className="text-[13.5px] font-medium text-fg">{failureCopy.title}</p>
                <p className="text-[12.5px] text-fg-muted">{failureCopy.body}</p>
              </div>
            </div>

            {effectiveFailure && effectiveFailure.missingLibraries.length > 0 && (
              <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
                <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
                  {browserCopy.missingLibrariesLabel}
                </p>
                <ul className="font-mono text-[11.5px] text-fg-muted">
                  {effectiveFailure.missingLibraries.map((lib) => (
                    <li key={lib}>{lib}</li>
                  ))}
                </ul>
              </div>
            )}

            {effectiveFailure?.diagnostic && (
              <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
                <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
                  {browserCopy.diagnosticLabel}
                </p>
                <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-fg-muted">
                  {effectiveFailure.diagnostic}
                </pre>
              </div>
            )}

            <div className="flex items-center gap-2 pt-1">
              <Button variant="secondary" size="sm" icon={RefreshCw} onClick={handleRetryOrRestart}>
                {effectiveStatus === 'crashed' ||
                effectiveFailure?.code === 'chromium_crashed' ||
                effectiveFailure?.reason === 'chromium_crashed'
                  ? browserCopy.actions.restart
                  : browserCopy.actions.retry}
              </Button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
