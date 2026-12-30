/** CDP modifier bitmask: Alt = 1, Ctrl = 2, Meta = 4, Shift = 8. */
export function cdpModifiers(event: {
  readonly altKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly shiftKey: boolean;
}): number {
  return (
    (event.altKey ? 1 : 0) |
    (event.ctrlKey ? 2 : 0) |
    (event.metaKey ? 4 : 0) |
    (event.shiftKey ? 8 : 0)
  );
}

export type BrowserTextareaKeyDecision =
  | 'exempt'
  | 'swallow_close_window'
  | 'blur_escape'
  | 'ignore_ime'
  | 'forward_copy_cut'
  | 'forward';

/**
 * Decides how the hidden `<textarea data-browser-input="true">` handles a `keydown` event per
 * program design §4.5:
 * - Paste chords, Electron DevTools chord (desktop only), and macOS Quit/Hide/Minimize chords are
 *   neither prevented nor forwarded so native DOM paste / Electron menu accelerators run.
 * - `Cmd/Ctrl+W` is prevented & stopped (protecting Electron's window while `appKeymap` already
 *   yields to `<textarea>`).
 * - `Shift+Escape` blurs the textarea as a keyboard escape hatch.
 * - IME composition events are ignored in `keydown` and handled in `onInput`.
 * - `Cmd/Ctrl+C`/`X` are forwarded AND prevented so the host doesn't copy the `\u200b` sentinel.
 */
export function classifyBrowserTextareaKey(
  event: {
    readonly key: string;
    readonly code: string;
    readonly keyCode: number;
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
    readonly isComposing?: boolean;
  },
  env: { readonly isMac: boolean; readonly isDesktop: boolean },
): BrowserTextareaKeyDecision {
  if (
    event.isComposing ||
    event.keyCode === 229 ||
    event.key === 'Process' ||
    event.key === 'Unidentified'
  ) {
    return 'ignore_ime';
  }

  const lower = event.key.toLowerCase();

  // 1. Paste chords: let native DOM `paste` fire on the textarea.
  if (
    ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && lower === 'v') ||
    (event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && event.key === 'Insert')
  ) {
    return 'exempt';
  }

  // 2. Electron DevTools chord (desktop host only).
  if (env.isDesktop) {
    const isMacDevTools =
      env.isMac &&
      event.metaKey &&
      event.altKey &&
      !event.ctrlKey &&
      !event.shiftKey &&
      event.code === 'KeyI';
    const isOtherDevTools =
      !env.isMac &&
      event.ctrlKey &&
      event.shiftKey &&
      !event.metaKey &&
      !event.altKey &&
      event.code === 'KeyI';
    if (isMacDevTools || isOtherDevTools) {
      return 'exempt';
    }
  }

  // 3. macOS app/window menu chords (Quit, Hide, Hide Others, Minimize).
  if (env.isMac && event.metaKey && !event.ctrlKey && !event.shiftKey) {
    if ((!event.altKey && (lower === 'q' || lower === 'm')) || lower === 'h') {
      return 'exempt';
    }
  }

  // 4. Mod+W: prevent Electron's Close Window menu item; `delete-active-pane` already yields to textarea.
  if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && lower === 'w') {
    return 'swallow_close_window';
  }

  // 5. Shift+Escape: keyboard escape hatch out of page focus.
  if (
    event.shiftKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.altKey &&
    event.key === 'Escape'
  ) {
    return 'blur_escape';
  }

  // 6. Copy / Cut chords: forward to Chromium AND preventDefault so `\u200b` isn't copied locally.
  if (
    (event.ctrlKey || event.metaKey) &&
    !event.altKey &&
    !event.shiftKey &&
    (lower === 'c' || lower === 'x')
  ) {
    return 'forward_copy_cut';
  }

  return 'forward';
}

/**
 * Resolves the printable text and CDP modifier bitmask to send for a forwarded `keydown`.
 * Preserves characters produced with AltGr (Windows/Linux) or Option (macOS, without Cmd/Ctrl)
 * such as `@`, `{`, `[`, `\`, and `€`, stripping Alt/Ctrl modifier bits so Chromium inserts the
 * character instead of interpreting it as a shortcut.
 */
export function resolveBrowserKeyDispatch(
  event: {
    readonly key: string;
    readonly altKey: boolean;
    readonly ctrlKey: boolean;
    readonly metaKey: boolean;
    readonly shiftKey: boolean;
    readonly getModifierState?: (key: 'AltGraph') => boolean;
  },
  env: { readonly isMac: boolean },
): { readonly text: string | undefined; readonly modifiers: number } {
  const isAltGraph = Boolean(event.getModifierState?.('AltGraph'));
  const isMacOptionChar =
    env.isMac && event.altKey && !event.ctrlKey && !event.metaKey && event.key.length === 1;

  if ((isAltGraph && event.key.length === 1) || isMacOptionChar) {
    return {
      text: event.key,
      modifiers: event.shiftKey ? 8 : 0,
    };
  }

  const modifiers = cdpModifiers(event);
  if (event.ctrlKey || event.metaKey || event.altKey) {
    return { text: undefined, modifiers };
  }
  if (event.key === 'Enter') {
    return { text: '\r', modifiers };
  }
  if (event.key.length === 1) {
    return { text: event.key, modifiers };
  }
  return { text: undefined, modifiers };
}
