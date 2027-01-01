/**
 * Typing on a phone's own keyboard, straight into a terminal. xterm waits for a composition to finish
 * before it sends anything, so a `/` would not open an agent's menu until the word was done; keys with
 * an identity stay with xterm.
 */
import { installTyping, type OnScreenKeyboard } from '../../touch/typing.js';

const DELETE = '\x7f';

export function installOnScreenKeyboard(input: {
  /** An ancestor of the text field, so these listeners run before xterm's. */
  readonly host: HTMLElement;
  readonly field: HTMLTextAreaElement;
  readonly send: (data: string) => boolean;
  /** Several lines at once, from the keyboard's clipboard. */
  readonly paste: (text: string) => boolean;
  readonly ctrlArmed: () => boolean;
}): OnScreenKeyboard {
  const { host, field, send, paste, ctrlArmed } = input;
  return installTyping({
    host,
    field,
    sink: {
      erase: (count) => send(DELETE.repeat(count)),
      text: send,
      enter: () => send('\r'),
      paste,
      altersNext: ctrlArmed,
    },
  });
}
