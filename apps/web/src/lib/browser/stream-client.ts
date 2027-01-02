import { Option, Schema } from 'effect';

import {
  BROWSER_STREAM_CLOSE_CODES,
  browserStreamServerControlMessageSchema,
  type BrowserPageFocus,
  type BrowserStreamClientMessage,
  type BrowserStreamServerControlMessage,
} from '@isagi/shared/contracts';

import { createFramePresenter } from './frame-presenter.js';

export type BrowserStreamConnectionStatus =
  | 'connecting'
  | 'connected'
  | 'reconnecting'
  | 'closed'
  | 'gone'
  | 'error';

export type BrowserStreamStateMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'state' }
>;

export type BrowserStreamAgentCursorMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'agentCursor' }
>;

export type BrowserStreamErrorMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'error' }
>;

export type BrowserStreamSelectMenuMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'selectMenu' }
>;

export type BrowserStreamDialogMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'dialog' }
>;

export type BrowserStreamFileChooserMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'fileChooser' }
>;

export type BrowserStreamDownloadMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'download' }
>;

export type BrowserStreamPopupOpenedMessage = Extract<
  BrowserStreamServerControlMessage,
  { readonly type: 'popupOpened' }
>;

export interface BrowserStreamClientOptions {
  readonly resolveUrl: (params: {
    readonly paused: boolean;
    readonly maxWidth?: number;
    readonly maxHeight?: number;
  }) => Promise<string>;
  readonly initialPaused?: boolean;
  readonly initialFrameCap?: { readonly maxWidth: number; readonly maxHeight: number } | null;
  readonly onFrame: (bitmap: ImageBitmap | null, rawBytes: Uint8Array) => void;
  readonly onState: (state: BrowserStreamStateMessage) => void;
  readonly onAgentCursor?: (cursor: BrowserStreamAgentCursorMessage) => void;
  readonly onClipboard: (text: string) => void;
  readonly onSelectMenu?: (menu: BrowserStreamSelectMenuMessage) => void;
  readonly onSelectMenuClosed?: (selectId: string) => void;
  /** What has focus inside the page, for viewers that open a keyboard for it. */
  readonly onPageFocus?: (focus: BrowserPageFocus | null) => void;
  readonly onDialog?: (dialog: BrowserStreamDialogMessage) => void;
  readonly onDialogClosed?: (dialogId: string) => void;
  readonly onFileChooser?: (chooser: BrowserStreamFileChooserMessage) => void;
  readonly onFileChooserClosed?: (chooserId: string) => void;
  readonly onDownload?: (download: BrowserStreamDownloadMessage) => void;
  readonly onPopupOpened?: (popup: BrowserStreamPopupOpenedMessage) => void;
  readonly onError: (error: BrowserStreamErrorMessage) => void;
  readonly onTargetGone: () => void;
  readonly onStatusChange?: (status: BrowserStreamConnectionStatus) => void;
  readonly webSocketFactory?: (url: string) => WebSocket;
}

export interface BrowserStreamClient {
  readonly send: (message: BrowserStreamClientMessage) => void;
  readonly setPaused: (paused: boolean) => void;
  readonly setFrameCap: (maxWidth: number, maxHeight: number) => void;
  readonly reconnect: () => void;
  /** Retries now if the client is only waiting to retry. */
  readonly skipRetryWait: () => void;
  /** Treats a socket opened before this wall-clock time as closed, and reconnects. */
  readonly loseConnection: (openedBefore: number) => void;
  /** `leave` first tells the runtime this viewer moved on, which lets go of human control. */
  readonly dispose: (options?: { readonly leave?: boolean }) => void;
}

const RECONNECT_DELAYS_MS = [250, 500, 1_000, 2_000] as const;

export function createBrowserStreamClient(
  options: BrowserStreamClientOptions,
): BrowserStreamClient {
  const createSocket = options.webSocketFactory ?? ((url: string) => new WebSocket(url));

  let socket: WebSocket | null = null;
  let socketOpenedAt = 0;
  let disposed = false;
  let terminalStop = false;
  let paused = options.initialPaused === true;
  let frameCap = options.initialFrameCap ?? null;
  let reconnectAttempt = 0;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  /** Frames decode side by side and may finish out of order. */
  let receivedFrames = 0;
  let presentedFrame = 0;
  const presenter = createFramePresenter<{
    readonly bitmap: ImageBitmap;
    readonly bytes: Uint8Array;
  }>(
    ({ bitmap, bytes }) => options.onFrame(bitmap, bytes),
    ({ bitmap }) => bitmap.close(),
  );
  let status: BrowserStreamConnectionStatus = 'connecting';

  const setStatus = (next: BrowserStreamConnectionStatus) => {
    if (status === next) return;
    status = next;
    options.onStatusChange?.(next);
  };

  const clearReconnectTimer = () => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const sendRaw = (message: BrowserStreamClientMessage) => {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(message));
    }
  };

  const scheduleReconnect = () => {
    if (disposed || terminalStop) return;
    clearReconnectTimer();
    const delay =
      RECONNECT_DELAYS_MS[Math.min(reconnectAttempt, RECONNECT_DELAYS_MS.length - 1)] ?? 2_000;
    reconnectAttempt += 1;
    setStatus('reconnecting');
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connect();
    }, delay);
  };

  const handleBinaryFrame = (buffer: ArrayBuffer, expectedSocket: WebSocket) => {
    const bytes = new Uint8Array(buffer);
    if (bytes.byteLength === 0) {
      // A runtime from before the send window stopped measuring latency with empty messages waits for this.
      if (socket === expectedSocket) sendRaw({ type: 'ack' });
      return;
    }
    const frame = ++receivedFrames;
    if (typeof createImageBitmap !== 'function') {
      if (!disposed && socket === expectedSocket) {
        options.onFrame(null, bytes);
        sendRaw({ type: 'ack' });
      }
      return;
    }
    const blob = new Blob([bytes], { type: 'image/jpeg' });
    void createImageBitmap(blob).then(
      (bitmap) => {
        if (disposed || socket !== expectedSocket || frame < presentedFrame) {
          bitmap.close();
          if (!disposed && socket === expectedSocket) sendRaw({ type: 'ack' });
          return;
        }
        presentedFrame = frame;
        presenter.push({ bitmap, bytes });
        sendRaw({ type: 'ack' });
      },
      () => {
        if (!disposed && socket === expectedSocket) sendRaw({ type: 'ack' });
      },
    );
  };

  const decodeServerMessage = Schema.decodeUnknownOption(browserStreamServerControlMessageSchema);

  const handleTextMessage = (raw: string) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const decoded = decodeServerMessage(parsed);
    if (Option.isNone(decoded)) return;
    const msg = decoded.value;
    switch (msg.type) {
      case 'state':
        options.onState(msg);
        return;
      case 'agentCursor':
        options.onAgentCursor?.(msg);
        return;
      case 'clipboard':
        options.onClipboard(msg.text);
        return;
      case 'selectMenu':
        options.onSelectMenu?.(msg);
        return;
      case 'selectMenuClosed':
        options.onSelectMenuClosed?.(msg.selectId);
        return;
      case 'pageFocus':
        options.onPageFocus?.(msg.focus);
        return;
      case 'dialog':
        options.onDialog?.(msg);
        return;
      case 'dialogClosed':
        options.onDialogClosed?.(msg.dialogId);
        return;
      case 'fileChooser':
        options.onFileChooser?.(msg);
        return;
      case 'fileChooserClosed':
        options.onFileChooserClosed?.(msg.chooserId);
        return;
      case 'download':
        options.onDownload?.(msg);
        return;
      case 'popupOpened':
        options.onPopupOpened?.(msg);
        return;
      case 'error':
        terminalStop = true;
        setStatus('error');
        options.onError(msg);
        return;
    }
  };

  const connect = async () => {
    if (disposed || terminalStop) return;
    clearReconnectTimer();
    if (socket) {
      const prev = socket;
      socket = null;
      prev.close();
    }

    let url: string;
    try {
      url = await options.resolveUrl({
        paused,
        ...(frameCap ? { maxWidth: frameCap.maxWidth, maxHeight: frameCap.maxHeight } : {}),
      });
    } catch {
      scheduleReconnect();
      return;
    }
    if (disposed || terminalStop) return;

    const ws = createSocket(url);
    ws.binaryType = 'arraybuffer';
    socket = ws;
    socketOpenedAt = Date.now();

    ws.addEventListener('open', () => {
      if (disposed || socket !== ws) return;
      reconnectAttempt = 0;
      setStatus('connected');
    });

    ws.addEventListener('message', (event) => {
      if (disposed || socket !== ws) return;
      if (typeof event.data === 'string') {
        handleTextMessage(event.data);
        return;
      }
      if (event.data instanceof ArrayBuffer) {
        handleBinaryFrame(event.data, ws);
        return;
      }
      if (event.data instanceof Blob) {
        void event.data.arrayBuffer().then((buf) => {
          if (!disposed && socket === ws) handleBinaryFrame(buf, ws);
        });
      }
    });

    ws.addEventListener('close', (event) => {
      if (disposed || socket !== ws) return;
      socket = null;
      if (event.code === BROWSER_STREAM_CLOSE_CODES.TARGET_CLOSED) {
        terminalStop = true;
        setStatus('gone');
        options.onTargetGone();
        return;
      }
      if (event.code === BROWSER_STREAM_CLOSE_CODES.TERMINAL_ERROR || terminalStop) {
        terminalStop = true;
        setStatus('error');
        return;
      }
      scheduleReconnect();
    });

    ws.addEventListener('error', () => {
      // `close` fires right after `error` and drives reconnect or terminal state.
    });
  };

  const skipRetryWait = () => {
    if (reconnectTimer === null) return;
    reconnectAttempt = 0;
    void connect();
  };

  void connect();

  return {
    send: (message) => {
      sendRaw(message);
    },
    setPaused: (nextPaused) => {
      if (paused === nextPaused) return;
      paused = nextPaused;
      sendRaw({ type: paused ? 'pause' : 'resume' });
    },
    setFrameCap: (maxWidth, maxHeight) => {
      const w = Math.max(1, Math.round(maxWidth));
      const h = Math.max(1, Math.round(maxHeight));
      if (frameCap && frameCap.maxWidth === w && frameCap.maxHeight === h) return;
      frameCap = { maxWidth: w, maxHeight: h };
      sendRaw({ type: 'frameCap', maxWidth: w, maxHeight: h });
    },
    reconnect: () => {
      if (disposed) return;
      terminalStop = false;
      reconnectAttempt = 0;
      setStatus('connecting');
      void connect();
    },
    skipRetryWait,
    loseConnection: (openedBefore) => {
      if (disposed || terminalStop || socket === null || socketOpenedAt >= openedBefore) return;
      const lost = socket;
      socket = null;
      lost.close();
      scheduleReconnect();
      skipRetryWait();
    },
    dispose: (disposeOptions) => {
      if (disposeOptions?.leave) sendRaw({ type: 'leave' });
      disposed = true;
      terminalStop = true;
      clearReconnectTimer();
      presenter.dispose();
      const active = socket;
      socket = null;
      if (active && active.readyState !== WebSocket.CLOSED) {
        active.close();
      }
      setStatus('closed');
    },
  };
}
