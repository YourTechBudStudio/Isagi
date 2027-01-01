/**
 * The bytes a terminal expects for the keys a phone's keyboard does not have, and for a message sent
 * as a whole. Pure: the controller supplies the modes the running program has asked for.
 */

export type TerminalArrow = 'up' | 'down' | 'left' | 'right';

/** Keys whose bytes depend on application-cursor mode. */
export type TerminalCursorKey = TerminalArrow | 'home' | 'end';

export type TerminalKey =
  | TerminalCursorKey
  | 'escape'
  | 'tab'
  | 'shift-tab'
  | 'enter'
  /** A printable character, or any other key that is its own bytes. */
  | { readonly text: string };

const CURSOR_FINAL: Readonly<Record<TerminalCursorKey, string>> = {
  up: 'A',
  down: 'B',
  right: 'C',
  left: 'D',
  home: 'H',
  end: 'F',
};

export function terminalKeyBytes(
  key: TerminalKey,
  modes: { readonly applicationCursor: boolean },
): string {
  if (typeof key === 'object') return key.text;
  switch (key) {
    case 'escape':
      return '\x1b';
    case 'tab':
      return '\t';
    case 'shift-tab':
      return '\x1b[Z';
    case 'enter':
      return '\r';
    default:
      return `${modes.applicationCursor ? '\x1bO' : '\x1b['}${CURSOR_FINAL[key]}`;
  }
}

/**
 * What one key's bytes become with Ctrl held, as xterm itself encodes it: a control character, or a
 * modified cursor key. Anything Ctrl means nothing to (a word, Enter, Tab) is unchanged.
 */
export function withCtrl(data: string): string {
  // eslint-disable-next-line no-control-regex -- cursor-key sequences start with ESC
  const cursor = /^\x1b[[O]([A-DHF])$/.exec(data);
  if (cursor) return `\x1b[1;5${cursor[1]}`;
  if (data.length !== 1) return data;
  const code = data.toUpperCase().charCodeAt(0);
  // `@` A–Z `[` `\` `]` `^` `_` sit exactly 64 above their control characters.
  if (code >= 64 && code <= 95) return String.fromCharCode(code - 64);
  switch (data) {
    case ' ':
    case '2':
      return '\x00';
    case '/':
    case '-':
      return '\x1f';
    case '?':
    case '8':
      return '\x7f';
    default:
      return data;
  }
}

/** Who reads a pasted message: an agent's composer, or a shell's line editor. */
export type TerminalMessageTarget =
  /** `newline` is the harness's own line break inside its composer (ADR 0007). */
  { readonly kind: 'agent'; readonly newline: string | null } | { readonly kind: 'shell' };

/**
 * Text as one paste. An agent gets exactly what the runtime's own prompts get (`pastedPrompt`):
 * line feeds inside bracketed paste, so a message of several lines arrives as one. A program that
 * never asked for bracketed paste gets the harness's line break instead, since a bare carriage
 * return would submit the first line. A shell gets what pasting into a desktop terminal sends.
 */
export function terminalPasteBytes(
  text: string,
  target: TerminalMessageTarget,
  modes: { readonly bracketedPaste: boolean },
): string {
  // No control characters: an ESC in the text could close the paste early and run what follows.
  // eslint-disable-next-line no-control-regex -- removing control characters is the point
  const clean = text.replace(/\r\n?/g, '\n').replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  const bracket = (body: string) => `\x1b[200~${body}\x1b[201~`;
  if (target.kind === 'agent') {
    return modes.bracketedPaste ? bracket(clean) : clean.replaceAll('\n', target.newline ?? '\n');
  }
  const lines = clean.replaceAll('\n', '\r');
  return modes.bracketedPaste ? bracket(lines) : lines;
}

/** How long an agent's composer gets to take in a paste before Enter; the runtime's own gap. */
export const AGENT_SUBMIT_GAP_MS = 250;
