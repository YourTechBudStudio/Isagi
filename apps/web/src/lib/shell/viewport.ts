import { useEffect, useState } from 'react';

import { useShellKind } from './detect.js';

/**
 * Minimum drop from the unshrunk baseline height (in CSS px) required to treat
 * a shrink as an open software keyboard. Chosen well above mobile browser
 * address-bar transitions (~56–100 px) and well below phone keyboards (~240+ px).
 */
export const KEYBOARD_HEIGHT_DROP_THRESHOLD_PX = 150;

const NON_TEXT_INPUT_TYPES = new Set([
  'button',
  'checkbox',
  'color',
  'file',
  'hidden',
  'image',
  'radio',
  'range',
  'reset',
  'submit',
]);

/** Whether `element` is a text-entry control that opens a software keyboard on focus. */
export function isTextEntryElement(element: Element | null): boolean {
  if (!element) return false;
  const tag = element.tagName;
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = (element.getAttribute('type') ?? 'text').toLowerCase();
    return !NON_TEXT_INPUT_TYPES.has(type);
  }
  if (
    typeof HTMLElement !== 'undefined' &&
    element instanceof HTMLElement &&
    element.isContentEditable
  ) {
    return true;
  }
  return (
    element.getAttribute('contenteditable') === '' ||
    element.getAttribute('contenteditable') === 'true'
  );
}

export interface PhoneViewportState {
  /** Unzoomed visible layout height in CSS px (`visualViewport.height * scale`), or `null` on desktop. */
  readonly height: number | null;
  /** Top offset of the visual viewport in CSS px (iOS Safari scroll-into-view shift). */
  readonly offsetTop: number;
  /** True only when a text-entry element has focus and unzoomed height dropped well beyond an address bar. */
  readonly keyboardOpen: boolean;
}

export const DESKTOP_VIEWPORT_STATE: PhoneViewportState = Object.freeze({
  height: null,
  offsetTop: 0,
  keyboardOpen: false,
});

export type PhoneViewportSampleReason = 'init' | 'resize' | 'scroll' | 'focusin' | 'focusout';

export interface PhoneViewportSample {
  /** Layout width (`window.innerWidth`), used to key per-width baselines independently of keyboard height. */
  readonly width: number;
  /** Visual viewport height (`visualViewport.height` or `window.innerHeight`). */
  readonly height: number;
  /** Visual viewport pinch/auto-zoom scale (`visualViewport.scale` or `1`). */
  readonly scale?: number | undefined;
  readonly offsetTop: number;
  readonly textInputFocused: boolean;
  readonly reason: PhoneViewportSampleReason;
}

export interface PhoneViewportTracker {
  sample(input: PhoneViewportSample): PhoneViewportState;
}

/**
 * Stateful tracker for phone viewport height and software-keyboard detection.
 *
 * - Baselines are keyed by layout width (`Math.round(width)`), which the keyboard
 *   cannot change (unlike `innerWidth > innerHeight`, which flips on short phones
 *   when Android shrinks `innerHeight`).
 * - Zoom is factored out (`height * scale`) so pinch-zoom or iOS auto-zoom on
 *   small inputs neither shrinks the shell nor triggers a false keyboard signal.
 * - `focusout` never lowers the baseline, so moving between two text fields while
 *   the keyboard stays open never clobbers the baseline.
 */
export function createPhoneViewportTracker(): PhoneViewportTracker {
  const baselines = new Map<number, number>();

  return {
    sample(input) {
      const widthKey = Math.round(input.width);
      const scale = input.scale !== undefined && input.scale > 0 ? input.scale : 1;
      const effectiveHeight = Math.round(input.height * scale);
      const existingBaseline = baselines.get(widthKey);

      let baseline = existingBaseline ?? effectiveHeight;
      if (!input.textInputFocused) {
        if (input.reason === 'focusout') {
          // Never lower the baseline on focusout (the user may be moving between fields
          // while the keyboard is still open, or the keyboard may still be animating shut).
          baseline = Math.max(baseline, effectiveHeight);
        } else {
          // Non-focusout height change without text focus (orientation, split screen,
          // address bar): refresh the baseline to the current height.
          baseline = effectiveHeight;
        }
      } else if (existingBaseline === undefined || effectiveHeight > baseline) {
        baseline = effectiveHeight;
      }

      baselines.set(widthKey, baseline);
      const drop = baseline - effectiveHeight;
      const keyboardOpen = input.textInputFocused && drop >= KEYBOARD_HEIGHT_DROP_THRESHOLD_PX;

      return {
        height: effectiveHeight,
        offsetTop: input.offsetTop,
        keyboardOpen,
      };
    },
  };
}

function readWindowViewport() {
  const vv = window.visualViewport;
  return {
    width: window.innerWidth,
    height: vv ? vv.height : window.innerHeight,
    scale: vv ? vv.scale : 1,
    offsetTop: vv ? vv.offsetTop : 0,
  };
}

/**
 * Phone-only viewport tracker backed by `window.visualViewport`. Keeps the phone
 * shell's height equal to the visible area on iPhone (which ignores
 * `interactive-widget=resizes-content`) and reports whether the software keyboard
 * is open on both Android and iPhone. On desktop, attaches no listeners and
 * returns `DESKTOP_VIEWPORT_STATE`.
 */
export function usePhoneViewport(): PhoneViewportState {
  const shell = useShellKind();
  const [state, setState] = useState<PhoneViewportState>(() => {
    if (shell !== 'phone' || typeof window === 'undefined') return DESKTOP_VIEWPORT_STATE;
    const initial = readWindowViewport();
    const scale = initial.scale > 0 ? initial.scale : 1;
    return {
      height: Math.round(initial.height * scale),
      offsetTop: initial.offsetTop,
      keyboardOpen: false,
    };
  });

  useEffect(() => {
    if (shell !== 'phone' || typeof window === 'undefined') {
      setState(DESKTOP_VIEWPORT_STATE);
      return;
    }

    const vv = window.visualViewport;
    const tracker = createPhoneViewportTracker();
    let pendingFocusOutTimer: number | null = null;

    const applySample = (reason: PhoneViewportSampleReason) => {
      const current = readWindowViewport();
      const next = tracker.sample({
        ...current,
        textInputFocused: isTextEntryElement(document.activeElement),
        reason,
      });
      setState((prev) =>
        prev.height === next.height &&
        prev.offsetTop === next.offsetTop &&
        prev.keyboardOpen === next.keyboardOpen
          ? prev
          : next,
      );
    };

    const cancelPendingFocusOut = () => {
      if (pendingFocusOutTimer !== null) {
        window.clearTimeout(pendingFocusOutTimer);
        pendingFocusOutTimer = null;
      }
    };

    const onResize = () => applySample('resize');
    const onScroll = () => applySample('scroll');
    const onFocusIn = () => {
      cancelPendingFocusOut();
      applySample('focusin');
    };
    const onFocusOut = () => {
      // Defer until focus settles so moving between two text inputs never observes a
      // transient unfocused frame.
      cancelPendingFocusOut();
      pendingFocusOutTimer = window.setTimeout(() => {
        pendingFocusOutTimer = null;
        applySample('focusout');
      }, 0);
    };

    applySample('init');

    vv?.addEventListener('resize', onResize);
    vv?.addEventListener('scroll', onScroll);
    window.addEventListener('resize', onResize);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);

    return () => {
      cancelPendingFocusOut();
      vv?.removeEventListener('resize', onResize);
      vv?.removeEventListener('scroll', onScroll);
      window.removeEventListener('resize', onResize);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
    };
  }, [shell]);

  return shell === 'phone' ? state : DESKTOP_VIEWPORT_STATE;
}
