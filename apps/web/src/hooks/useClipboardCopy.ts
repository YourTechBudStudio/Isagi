import { useCallback, useEffect, useRef, useState } from 'react';

import {
  createClipboardCopy,
  type ClipboardCopy,
  type ClipboardCopyState,
} from './clipboard-copy.js';

/**
 * The one copy-with-confirmation mechanism. Every URL affordance uses it, so the
 * concurrency and reset behavior exists once (see `clipboard-copy.ts` for the
 * contract it binds).
 *
 * `onSettled` is read through a ref so a caller can pass an inline closure
 * without rebuilding the controller and losing an in-flight invocation's token.
 */
export function useClipboardCopy(onSettled?: (state: 'copied' | 'failed') => void): {
  readonly state: ClipboardCopyState;
  readonly copy: (text: string) => void;
  /** Stops the current copy from showing its outcome. */
  readonly cancel: () => void;
} {
  const [state, setState] = useState<ClipboardCopyState>('idle');
  const settledRef = useRef(onSettled);
  settledRef.current = onSettled;
  const controllerRef = useRef<ClipboardCopy | null>(null);

  // Owned by the effect so React StrictMode's mount → cleanup → remount cycle creates a fresh
  // controller instead of reusing a disposed one, and nothing survives a real unmount.
  useEffect(() => {
    const controller = createClipboardCopy({
      writeText:
        typeof navigator !== 'undefined' && navigator.clipboard
          ? (text) => navigator.clipboard.writeText(text)
          : null,
      onState: setState,
      onSettled: (settledState) => settledRef.current?.(settledState),
      setTimer: (run, ms) => setTimeout(run, ms),
      clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    });
    controllerRef.current = controller;
    return () => {
      controller.dispose();
      if (controllerRef.current === controller) {
        controllerRef.current = null;
      }
    };
  }, []);

  const copy = useCallback((text: string) => {
    controllerRef.current?.copy(text);
  }, []);

  const cancel = useCallback(() => {
    controllerRef.current?.cancel();
  }, []);

  return { state, copy, cancel };
}
