import { WebglAddon } from '@xterm/addon-webgl';
import { Terminal } from '@xterm/xterm';
import { useCallback, useEffect, useRef, useState } from 'react';

import { ptyCopy } from '../../copy/index.js';
import { useRegistry } from '../../lib/state/registry.js';
import { clipboardWriteFailedToast } from '../../lib/toast/index.js';
import type {
  PtyStreamSink,
  PtyStreamSurfaceTransport,
} from '../../lib/workspace/pty-stream/index.js';
import { loadTerminalFonts, terminalInitOptions } from '../../lib/workspace/terminal-appearance.js';
import {
  clearTerminalRenderCache,
  measureTerminalFit,
} from '../../lib/workspace/terminal-geometry.js';
import {
  browserClipboardWriter,
  installTerminalSelectionCopy,
} from '../../lib/workspace/terminal-host-integration/index.js';
import { installTerminalTouch } from '../../lib/workspace/terminal-touch/index.js';

type TerminalFitResult = 'fit' | 'unready';

export type XtermSurfaceKeyHandler = (
  event: KeyboardEvent,
  helpers: { readonly sendInput: (data: string) => void },
) => boolean;

const TERMINAL_FIT_RETRY_FRAMES = 12;

export function XtermSurface({
  transport,
  initiallyInteractive,
  disableScrollback = false,
  touchScroll = false,
  className = 'isagi-xterm isagi-xterm-edge min-h-0 flex-1',
  onInput,
  onFit,
  onReadyChange,
  onFocusHandleChange,
  onInteractiveChange,
  onRendererWarning,
  onCustomKey,
}: {
  readonly transport: PtyStreamSurfaceTransport;
  readonly initiallyInteractive: boolean;
  readonly disableScrollback?: boolean | undefined;
  /** Scroll by dragging, as the phone's terminals do. */
  readonly touchScroll?: boolean | undefined;
  readonly className?: string | undefined;
  readonly onInput?: ((data: string) => void) | undefined;
  readonly onFit?: ((cols: number, rows: number) => void) | undefined;
  readonly onReadyChange?: ((ready: boolean) => void) | undefined;
  readonly onFocusHandleChange?: ((focus: (() => void) | null) => void) | undefined;
  readonly onInteractiveChange?: ((interactive: boolean) => void) | undefined;
  readonly onRendererWarning: (message: string | null) => void;
  readonly onCustomKey?: XtermSurfaceKeyHandler | undefined;
}) {
  const registry = useRegistry();
  const containerRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const interactiveRef = useRef(initiallyInteractive);
  const [ready, setReady] = useState(false);

  const setSurfaceReady = useCallback(
    (next: boolean) => {
      setReady(next);
      onReadyChange?.(next);
    },
    [onReadyChange],
  );

  useEffect(() => {
    interactiveRef.current = initiallyInteractive;
  }, [initiallyInteractive]);

  useEffect(() => {
    const host = containerRef.current;
    if (!host) {
      return;
    }

    let disposed = false;
    let teardown: (() => void) | undefined;

    void loadTerminalFonts().then(() => {
      if (disposed || !host) {
        return;
      }
      teardown = startXtermSurface(host);
    });

    return () => {
      disposed = true;
      teardown?.();
    };

    function startXtermSurface(container: HTMLElement) {
      let resizeObserver: ResizeObserver | null = null;
      let pendingResizeFrame: number | null = null;
      let warnedFitUnavailable = false;
      const terminal = new Terminal(
        terminalInitOptions({
          disableStdin: !initiallyInteractive || !onInput,
          ...(disableScrollback ? { scrollback: 0 } : {}),
        }),
      );
      terminal.open(container);
      terminalRef.current = terminal;
      onFocusHandleChange?.(() => terminal.focus());

      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          webgl.dispose();
          onRendererWarning(ptyCopy.renderer.webglFallback);
        });
        terminal.loadAddon(webgl);
        onRendererWarning(null);
      } catch {
        onRendererWarning(ptyCopy.renderer.webglUnavailable);
      }

      const sendInput = (data: string) => {
        if (!onInput) {
          return;
        }
        terminal.scrollToBottom();
        onInput(data);
      };

      const fit = () => {
        try {
          if (disposed) {
            return 'unready' as const;
          }
          const result = fitTerminalToHost(terminal, container);
          if (result === 'fit') {
            onFit?.(terminal.cols, terminal.rows);
          }
          return result;
        } catch {
          return 'unready' as const;
        }
      };

      const scheduleFit = (attempt = 0) => {
        if (pendingResizeFrame !== null) {
          window.cancelAnimationFrame(pendingResizeFrame);
        }
        pendingResizeFrame = window.requestAnimationFrame(() => {
          pendingResizeFrame = null;
          if (fit() === 'fit' || disposed) {
            return;
          }
          const hostRect = container.getBoundingClientRect();
          const hostVisible = hostRect.width > 0 && hostRect.height > 0;
          if (hostVisible && attempt < TERMINAL_FIT_RETRY_FRAMES) {
            scheduleFit(attempt + 1);
            return;
          }
          if (hostVisible && !warnedFitUnavailable) {
            warnedFitUnavailable = true;
            console.warn('xterm fit skipped because render cell dimensions were unavailable.', {
              hostWidth: hostRect.width,
              hostHeight: hostRect.height,
            });
          }
        });
      };

      resizeObserver = new ResizeObserver(() => scheduleFit());
      resizeObserver.observe(container);
      scheduleFit();

      const inputDisposable = terminal.onData(sendInput);

      // Selection copy only. OSC 52 is deliberately not installed: this stream replays its full
      // history on every open with no replay gate, so a program's old copies would fire again.
      // Protect replays first if this surface ever needs OSC 52.
      const uninstallSelectionCopy = installTerminalSelectionCopy({
        host: container,
        terminal,
        writeText: browserClipboardWriter,
        onWriteFailed: () => clipboardWriteFailedToast(registry),
        onKeyDown: (event) => onCustomKey?.(event, { sendInput }),
      });

      const touch = touchScroll ? installTerminalTouch({ host: container, terminal }) : null;

      fit();
      const sink: PtyStreamSink = {
        write: (data) => terminal.write(data),
        setInteractive: (interactive) => {
          interactiveRef.current = interactive;
          terminal.options.disableStdin = !interactive || !onInput;
          onInteractiveChange?.(interactive);
        },
        onConnected: () => scheduleFit(),
      };
      const disconnect = transport.connect(sink);
      setSurfaceReady(true);

      return () => {
        disposed = true;
        setSurfaceReady(false);
        disconnect();
        if (pendingResizeFrame !== null) {
          window.cancelAnimationFrame(pendingResizeFrame);
        }
        resizeObserver?.disconnect();
        inputDisposable.dispose();
        uninstallSelectionCopy();
        touch?.dispose();
        terminalRef.current = null;
        onFocusHandleChange?.(null);
        terminal.dispose();
      };
    }
  }, [
    registry,
    transport,
    initiallyInteractive,
    disableScrollback,
    touchScroll,
    onInput,
    onFit,
    onRendererWarning,
    onFocusHandleChange,
    onInteractiveChange,
    onCustomKey,
    setSurfaceReady,
  ]);

  return <div ref={containerRef} className={className} data-ready={ready ? 'true' : 'false'} />;
}

function fitTerminalToHost(terminal: Terminal, host: HTMLElement): TerminalFitResult {
  const size = measureTerminalFit(terminal, host);
  if (!size) {
    return 'unready';
  }

  if (terminal.cols !== size.cols || terminal.rows !== size.rows) {
    clearTerminalRenderCache(terminal);
    terminal.resize(size.cols, size.rows);
  }
  return 'fit';
}
