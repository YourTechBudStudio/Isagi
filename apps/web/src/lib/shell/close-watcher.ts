import { useEffect, useRef, useState } from 'react';

import { useShellKind } from './detect.js';

interface CloseWatcherInstance extends EventTarget {
  close(): void;
  destroy(): void;
}

interface CloseWatcherConstructor {
  new (): CloseWatcherInstance;
}

function getCloseWatcherConstructor(): CloseWatcherConstructor | null {
  if (typeof window === 'undefined') return null;
  const candidate = (window as unknown as { readonly CloseWatcher?: unknown }).CloseWatcher;
  return typeof candidate === 'function' ? (candidate as CloseWatcherConstructor) : null;
}

/**
 * Integrates with the browser's `CloseWatcher` API on the phone shell so Android's
 * system back gesture closes the topmost layer without touching browser history.
 *
 * No-op on desktop and on browsers without `CloseWatcher` (such as Safari).
 * When `allowClose` is `false` (for example, an action sheet with a pending write)
 * and the browser fires `close` anyway, the sheet stays open and a fresh watcher
 * is created so subsequent back gestures remain intercepted.
 */
export function useCloseWatcher(input: {
  readonly open: boolean;
  readonly onClose: () => void;
  readonly allowClose?: boolean | undefined;
}): void {
  const shell = useShellKind();
  const [generation, setGeneration] = useState(0);
  const onCloseRef = useRef(input.onClose);
  const allowCloseRef = useRef(input.allowClose ?? true);
  onCloseRef.current = input.onClose;
  allowCloseRef.current = input.allowClose ?? true;

  useEffect(() => {
    if (shell !== 'phone' || !input.open) return;
    const WatcherCtor = getCloseWatcherConstructor();
    if (!WatcherCtor) return;

    let watcher: CloseWatcherInstance;
    try {
      watcher = new WatcherCtor();
    } catch {
      return;
    }

    let disposed = false;
    const handleClose = () => {
      if (disposed) return;
      if (allowCloseRef.current) {
        onCloseRef.current();
      } else {
        // Browsers do not always honour `cancel` on `CloseWatcher` (e.g. without
        // recent user activation), so re-arm a fresh watcher instead.
        setGeneration((value) => value + 1);
      }
    };

    watcher.addEventListener('close', handleClose);
    return () => {
      disposed = true;
      watcher.removeEventListener('close', handleClose);
      try {
        watcher.destroy();
      } catch {
        // Already closed or destroyed.
      }
    };
  }, [shell, input.open, generation]);
}
