import type { Chord } from './chord.js';
import { isEditableEventTarget } from './editable.js';

/**
 * A keymap entry: the chord, which window listener sees it, and the key-ownership rules that decide
 * whether the app takes it at all. What the shortcut *does* is not here; the component that owns the
 * command binds it by id (`useShortcut`), so the keymap stays a table of chords → commands (ADR 0003).
 *
 * - `phase: 'bubble'` yields to everything inside the page: a surface that consumes the key (xterm
 *   sending ^N to the PTY) keeps it.
 * - `phase: 'capture'` sees the key before the page does, but still only `preventDefault`s it.
 * - `priority: true` (capture only) also stops the event, so no focused surface (terminal, editor,
 *   text input) ever sees the key, and is the only kind of entry embedded same-origin documents
 *   such as the editor frame forward (`attachShortcutSource`).
 */
export type ShortcutEntry =
  | {
      readonly chord: Chord;
      readonly phase: 'bubble';
      readonly when?: (event: KeyboardEvent) => boolean;
    }
  | {
      readonly chord: Chord;
      readonly phase: 'capture';
      readonly priority?: true;
      readonly when?: (event: KeyboardEvent) => boolean;
    };

export type Keymap = Readonly<Record<string, ShortcutEntry>>;

/**
 * Isagi's app shortcuts. Only the palette takes priority over focused surfaces: it is how a user
 * gets anywhere from anywhere. The rest yield, because their chords belong to shells and editors
 * too (^N, ^W), and Mod+W deletes a pane that may hold a live session.
 */
export const appKeymap = {
  'toggle-palette': { chord: 'Mod+K', phase: 'capture', priority: true },
  'add-project': { chord: 'Mod+N', phase: 'bubble' },
  'toggle-zen': { chord: 'Mod+.', phase: 'bubble' },
  // Capture so it is decided before page handlers run, but it yields to anything already claimed
  // and to editable targets, which keeps shell ^W (xterm's helper textarea is one) and text editing.
  'delete-active-pane': {
    chord: 'Mod+W',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !isEditableEventTarget(event.target),
  },
  // The browser pane's own shortcuts, bound only by the active one and only for keys pressed inside
  // it (its bindings own that check). Capture so the page's key forwarding sees them as claimed.
  'browser-focus-address': {
    chord: 'Mod+L',
    phase: 'capture',
    when: (event) => !event.defaultPrevented,
  },
  'browser-reload': { chord: 'Mod+R', phase: 'capture', when: (event) => !event.defaultPrevented },
  'browser-hard-reload': {
    chord: 'Mod+Shift+R',
    phase: 'capture',
    when: (event) => !event.defaultPrevented,
  },
  'browser-back': { chord: 'Mod+[', phase: 'capture', when: (event) => !event.defaultPrevented },
  'browser-forward': { chord: 'Mod+]', phase: 'capture', when: (event) => !event.defaultPrevented },
  // Bubble so Escape-to-dismiss handlers (reader, popovers, sidebar, overview, slash menu) run
  // first. The GUI chat binding owns the editable-target check so its own composer can interrupt
  // while every other text input still yields.
  'interrupt-active-chat': {
    chord: 'Escape',
    phase: 'bubble',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  // Bubble so local Escape-to-dismiss overlays and `interrupt-active-chat` run first; the GUI
  // rewind hook owns the editable-target check (composer allowed, other inputs yield) and
  // double-Esc timing when idle.
  'rewind-active-chat': {
    chord: 'Escape',
    phase: 'bubble',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  // Capture while the rewind strip is active so arrow stepping and Enter confirm before the
  // composer textarea can move its caret or send the draft; bindings only enable while rewind
  // is active inside the focused pane and yield to unrelated editable inputs.
  'rewind-step-prev': {
    chord: 'ArrowUp',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  'rewind-step-prev-left': {
    chord: 'ArrowLeft',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  'rewind-step-next': {
    chord: 'ArrowDown',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  'rewind-step-next-right': {
    chord: 'ArrowRight',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !event.isComposing,
  },
  'rewind-confirm': {
    chord: 'Enter',
    phase: 'capture',
    when: (event) => !event.defaultPrevented && !event.isComposing && !event.shiftKey,
  },
} as const satisfies Keymap;

export type AppShortcutId = keyof typeof appKeymap;
