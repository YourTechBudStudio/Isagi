/** When a tap on a page may open the phone's keyboard, and how typing reaches the page. */
import type { BrowserPageFocus, BrowserStreamClientMessage } from '@isagi/shared/contracts';

import { contains, type Point } from '../../../lib/browser/touch-view.js';
import type { TypingSink } from '../../../lib/touch/typing.js';

/**
 * How long after a tap the page may still answer that a field took focus. A slow mobile connection
 * needs a second or two for the round trip; later than this, the page moved focus for its own reasons.
 */
export const RECENT_TAP_MS = 3_000;

export interface PageTap {
  /** Where on the page, in its own pixels. */
  readonly point: Point;
  readonly at: number;
}

/**
 * Whether a report of the page's focus is the answer to `tap`. A field that had focus all along and
 * only moved is not, unless it is what was tapped. Another site's frame never is: nobody knows
 * whether it holds a field.
 */
export function tapOpensKeyboard(input: {
  readonly tap: PageTap | null;
  readonly now: number;
  readonly before: BrowserPageFocus | null;
  readonly focus: BrowserPageFocus | null;
}): boolean {
  const { tap, now, before, focus } = input;
  if (tap === null || focus?.kind !== 'field' || now - tap.at > RECENT_TAP_MS) return false;
  return before?.kind !== 'field' || contains(focus, tap.point);
}

const pressKey = (
  send: (message: BrowserStreamClientMessage) => void,
  key: {
    readonly key: string;
    readonly code: string;
    readonly windowsVirtualKeyCode: number;
    readonly text?: string;
  },
) => {
  const { text, ...identity } = key;
  send({
    type: 'key',
    action: 'down',
    ...identity,
    ...(text === undefined ? {} : { text }),
    modifiers: 0,
    autoRepeat: false,
  });
  send({ type: 'key', action: 'up', ...identity, modifiers: 0, autoRepeat: false });
};

/** Types into the page. A lone plain character goes as a key, which date fields and code boxes listen for. */
export function pageTypingSink(
  send: (message: BrowserStreamClientMessage) => void,
  connected: () => boolean,
): TypingSink {
  const insert = (text: string) => {
    send({ type: 'insertText', text });
    return connected();
  };
  return {
    erase: (count) => {
      for (let press = 0; press < count; press += 1)
        pressKey(send, { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
      return connected();
    },
    text: (text) => {
      if (!/^[ -~]$/u.test(text)) return insert(text);
      const named = /^[a-z0-9 ]$/iu.test(text);
      pressKey(send, {
        key: text,
        code: '',
        windowsVirtualKeyCode: named ? text.toUpperCase().charCodeAt(0) : 0,
        text,
      });
      return connected();
    },
    enter: () => {
      pressKey(send, { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, text: '\r' });
      return connected();
    },
    paste: insert,
  };
}
