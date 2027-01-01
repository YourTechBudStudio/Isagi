/**
 * Typing on a phone's own keyboard, straight into a terminal.
 *
 * Phone keyboards do not press keys: they edit text. They compose a word, correct it afterwards, and
 * report deletion as an edit. xterm waits for a composition to finish before it sends anything, so a
 * `/` would not open an agent's menu until the word was done. This sends every change as it happens
 * instead, and takes back what an edit replaced, so the program always ends up with the text the
 * keyboard shows.
 *
 * Keys with an identity (a hardware keyboard, and the plain keys some phone keyboards do send) stay
 * with xterm.
 */

/**
 * Kept at the start of the text field. A phone keyboard reports nothing for backspace in an empty
 * field; with this there is always something to delete, and deleting it is one backspace.
 */
export const SENTINEL = '\u200b';
const DELETE = '\x7f';
/** Long enough to correct a sentence, short enough that an edit never retypes an essay. */
const MAX_FIELD_LENGTH = 400;

export interface TypedChange {
  /** Characters to take back from the end, as that many presses of backspace. */
  readonly erase: number;
  readonly text: string;
}

/** What turns the text already sent into the text the field holds now. */
export function typedChange(sent: string, now: string): TypedChange {
  if (now.startsWith(sent)) return { erase: 0, text: now.slice(sent.length) };
  const before = characters(sent);
  const after = characters(now);
  let same = 0;
  while (same < before.length && same < after.length && before[same] === after[same]) same += 1;
  return { erase: before.length - same, text: after.slice(same).join('') };
}

/** What a person would call characters, because that is what one backspace removes. */
function characters(text: string): readonly string[] {
  return Array.from(segmenter.segment(text), (part) => part.segment);
}
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

export interface OnScreenKeyboard {
  /** Forget what was typed: something else moved the cursor, so nothing before it can be edited. */
  readonly reset: () => void;
  readonly dispose: () => void;
}

export function installOnScreenKeyboard(input: {
  /** An ancestor of the text field, so these listeners run before xterm's. */
  readonly host: HTMLElement;
  readonly field: HTMLTextAreaElement;
  readonly send: (data: string) => boolean;
  /** Several lines at once, from the keyboard's clipboard. */
  readonly paste: (text: string) => boolean;
  readonly ctrlArmed: () => boolean;
}): OnScreenKeyboard {
  const { host, field } = input;
  let sent = '';
  let composing = false;
  /** The input event to come belongs to a key xterm has already sent. */
  let keyHandled = false;

  const reset = () => {
    field.value = SENTINEL;
    field.setSelectionRange(1, 1);
    sent = SENTINEL;
  };

  const sync = () => {
    const now = field.value;
    if (now === sent) return;
    const change = typedChange(sent, now);
    const text = change.text.replaceAll(SENTINEL, '');
    const ctrl = input.ctrlArmed();
    sent = now;
    let taken = change.erase === 0 || input.send(DELETE.repeat(change.erase));
    if (text === '\n') taken = input.send('\r');
    else if (text.includes('\n')) taken = input.paste(text);
    else if (text !== '') taken = input.send(text);
    // After Enter the line is gone; a held Ctrl sent something other than the letter; and a refused
    // send never arrived. Nothing typed so far can be edited from here.
    if (!taken || ctrl || text.includes('\n')) reset();
    else if (!composing && (now.length > MAX_FIELD_LENGTH || !now.startsWith(SENTINEL))) reset();
  };

  const onKeyDown = (event: KeyboardEvent) => {
    const anonymous =
      event.keyCode === 229 || event.isComposing || event.key === 'Unidentified' || composing;
    keyHandled = !anonymous;
    if (anonymous) {
      event.stopPropagation();
      return;
    }
    // Backspace, Enter, arrows: xterm sends them, and the text before the cursor has changed.
    if (event.key.length > 1 && !MODIFIERS.has(event.key)) reset();
  };
  const onKeyUp = () => {
    keyHandled = false;
  };
  const onInput = (event: Event) => {
    if (keyHandled) {
      keyHandled = false;
      sent = field.value;
      return;
    }
    event.stopPropagation();
    sync();
  };
  const onComposition = (event: Event) => {
    event.stopPropagation();
    composing = event.type !== 'compositionend';
    if (!composing) sync();
  };
  const onFocus = () => reset();

  const listeners = [
    ['keydown', onKeyDown],
    ['keyup', onKeyUp],
    ['input', onInput],
    ['compositionstart', onComposition],
    ['compositionupdate', onComposition],
    ['compositionend', onComposition],
    ['focusin', onFocus],
  ] as const;
  for (const [type, listener] of listeners)
    host.addEventListener(type, listener as EventListener, true);
  reset();

  return {
    reset,
    dispose: () => {
      for (const [type, listener] of listeners)
        host.removeEventListener(type, listener as EventListener, true);
      field.value = '';
    },
  };
}

const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'AltGraph', 'Fn']);
