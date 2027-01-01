import { useAtomValue } from '@effect/atom-react';
import { MessageSquare } from 'lucide-react';
import { useEffect, useRef, useState, type PointerEvent } from 'react';
import { flushSync } from 'react-dom';

import {
  FLOATING_PANELS_RESERVE_PX,
  FloatingPanel,
  FloatingPanelButton,
  FloatingPanels,
} from '../../../components/phone/index.js';
import { terminalTouchCopy } from '../../../copy/index.js';
import { useRegistry } from '../../../lib/state/registry.js';
import type { TerminalPresentationController } from '../../../lib/workspace/terminal-presentation/controller.js';
import type {
  TerminalKey,
  TerminalMessageTarget,
} from '../../../lib/workspace/terminal-presentation/terminal-keys.js';
import {
  installOnScreenKeyboard,
  installTerminalTouch,
  type OnScreenKeyboard,
} from '../../../lib/workspace/terminal-touch/index.js';
import { Joystick } from './Joystick.js';
import { messageDraftAtom } from './message-draft.js';
import { MessageBox } from './MessageBox.js';

/** What the message box and the keys need to know about the program in the terminal. */
export interface TerminalTouchTarget {
  readonly message: TerminalMessageTarget;
  /** The message box's placeholder. */
  readonly placeholder: string;
}

interface KeyCap {
  readonly key: TerminalKey;
  readonly cap: string;
  readonly label: string;
  /** Only one of the two kinds of program has a use for it. */
  readonly only?: TerminalMessageTarget['kind'];
}

const { key: spoken } = terminalTouchCopy;
const KEYS_BEFORE_CTRL: readonly KeyCap[] = [
  { key: 'escape', cap: 'esc', label: spoken.escape },
  { key: { text: '\x03' }, cap: '^C', label: spoken.interrupt },
  { key: 'tab', cap: 'tab', label: spoken.tab },
  { key: 'shift-tab', cap: '⇧tab', label: spoken.shiftTab, only: 'agent' },
];
const KEYS_AFTER_CTRL: readonly KeyCap[] = [
  { key: { text: '/' }, cap: '/', label: spoken.slash },
  { key: { text: '|' }, cap: '|', label: spoken.pipe, only: 'shell' },
  { key: { text: '~' }, cap: '~', label: spoken.tilde, only: 'shell' },
  { key: { text: '-' }, cap: '-', label: spoken.dash, only: 'shell' },
  { key: 'home', cap: 'home', label: spoken.home, only: 'shell' },
  { key: 'end', cap: 'end', label: spoken.end, only: 'shell' },
];

/** How far up a finger travels on the keys before the message box comes with it. */
const SWIPE_UP_PX = 26;
const COPY_BUTTON_PX = 44;

/**
 * A terminal under a thumb: touch gestures and the on-screen keyboard for the terminal itself, and,
 * while it is live, the floating panels over it. `onReserve` says how much of the pane's bottom the
 * panels need, so the terminal's last line stops above them.
 */
export function TerminalTouchControls({
  presentation,
  target,
  paneId,
  active,
  live,
  onReserve,
}: {
  readonly presentation: TerminalPresentationController;
  readonly target: TerminalTouchTarget;
  readonly paneId: number;
  /** The pane on screen; the others stay mounted beside it. */
  readonly active: boolean;
  /** The terminal is connected, shown and taking input. */
  readonly live: boolean;
  readonly onReserve: (px: number) => void;
}) {
  const registry = useRegistry();
  const draft = useAtomValue(messageDraftAtom(paneId));
  const [open, setOpen] = useState(false);
  const [selectionY, setSelectionY] = useState<number | null>(null);
  const [ctrlArmed, setCtrlArmed] = useState(presentation.getSnapshot().ctrlArmed);
  const keyboardRef = useRef<OnScreenKeyboard | null>(null);
  const touchRef = useRef<ReturnType<typeof installTerminalTouch> | null>(null);
  const fieldRef = useRef<HTMLTextAreaElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const shown = live && open && active;

  useEffect(() => {
    const read = () => setCtrlArmed(presentation.getSnapshot().ctrlArmed);
    read();
    return presentation.subscribe(read);
  }, [presentation]);

  useEffect(() => {
    const { host, terminal, input } = presentation;
    const field = terminal.textarea;
    const touch = installTerminalTouch({
      host,
      terminal,
      onSelection: (anchor) => setSelectionY(anchor?.y ?? null),
      onTap: () => {
        // Hiding the keyboard leaves the field focused, and focusing it again would do nothing.
        if (field && document.activeElement === field) {
          field.blur();
          field.focus({ preventScroll: true });
        }
      },
    });
    touchRef.current = touch;
    const keyboard = field
      ? installOnScreenKeyboard({
          host,
          field,
          send: input.sendTyped,
          paste: (text) => input.paste(text, target.message),
          ctrlArmed: () => presentation.getSnapshot().ctrlArmed,
        })
      : null;
    keyboardRef.current = keyboard;
    // Typing straight into the terminal replaces the message box; its draft stays.
    const onFocus = () => setOpen(false);
    host.addEventListener('focusin', onFocus);
    return () => {
      touch.dispose();
      keyboard?.dispose();
      host.removeEventListener('focusin', onFocus);
      touchRef.current = null;
      keyboardRef.current = null;
      setSelectionY(null);
    };
  }, [presentation, target.message]);

  useEffect(() => {
    if (active) return;
    touchRef.current?.stop();
    setOpen(false);
  }, [active]);

  useEffect(() => {
    const box = boxRef.current;
    if (!shown || !box) {
      onReserve(FLOATING_PANELS_RESERVE_PX);
      return;
    }
    const measure = () => onReserve(FLOATING_PANELS_RESERVE_PX + box.offsetHeight + 8);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, [shown, onReserve]);

  const press = (key: TerminalKey): boolean => {
    // The cursor is about to move, so what was typed before it can no longer be corrected.
    keyboardRef.current?.reset();
    return presentation.input.sendKey(key);
  };
  const openBox = () => {
    // Synchronous, because a phone opens its keyboard only for a focus made inside the gesture.
    flushSync(() => setOpen(true));
    fieldRef.current?.focus({ preventScroll: true });
  };
  const closeBox = () => {
    setOpen(false);
    fieldRef.current?.blur();
  };
  const submit = () => {
    const text = draft.trim();
    if (text === '') press('enter');
    else {
      keyboardRef.current?.reset();
      if (!presentation.input.sendMessage(text, target.message)) return;
      registry.set(messageDraftAtom(paneId), '');
    }
    closeBox();
  };

  const swipe = useRef<{ readonly pointerId: number; readonly y: number; opened: boolean } | null>(
    null,
  );
  const onSwipeStart = (event: PointerEvent<HTMLDivElement>) => {
    if (event.target instanceof Element && event.target.closest('[data-joystick]')) return;
    swipe.current = { pointerId: event.pointerId, y: event.clientY, opened: false };
  };
  const onSwipeMove = (event: PointerEvent<HTMLDivElement>) => {
    const current = swipe.current;
    if (!current || current.opened || current.pointerId !== event.pointerId) return;
    if (current.y - event.clientY <= SWIPE_UP_PX) return;
    current.opened = true;
    openBox();
  };
  const onSwipeEnd = () => {
    const opened = swipe.current?.opened === true;
    // Some phones only allow the keyboard once the finger lifts.
    if (opened) fieldRef.current?.focus({ preventScroll: true });
    setTimeout(() => {
      swipe.current = null;
    });
  };

  const keyButton = ({ key, cap, label }: KeyCap) => (
    <FloatingPanelButton
      key={cap}
      label={label}
      onClick={() => {
        if (swipe.current?.opened) return;
        navigator.vibrate?.(6);
        press(key);
      }}
    >
      {cap}
    </FloatingPanelButton>
  );
  const fits = (key: KeyCap) => key.only === undefined || key.only === target.message.kind;

  return (
    <>
      {selectionY === null ? null : (
        <button
          type="button"
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => {
            presentation.copySelection();
            setSelectionY(null);
          }}
          style={{
            top: selectionY >= COPY_BUTTON_PX + 8 ? selectionY - COPY_BUTTON_PX : selectionY + 28,
          }}
          className="absolute left-1/2 z-10 h-11 -translate-x-1/2 rounded-[11px] bg-overlay px-4 font-sans text-[14px] font-medium text-fg shadow-soft outline outline-1 -outline-offset-1 outline-line/60 active:bg-elevated"
        >
          {terminalTouchCopy.copy}
        </button>
      )}
      {live ? (
        <FloatingPanels
          raised={
            <MessageBox
              open={shown}
              draft={draft}
              placeholder={target.placeholder}
              fieldRef={fieldRef}
              boxRef={boxRef}
              onDraft={(next) => registry.set(messageDraftAtom(paneId), next)}
              onSubmit={submit}
            />
          }
        >
          <FloatingPanel className="flex-none">
            <FloatingPanelButton
              label={terminalTouchCopy.messageBox}
              expanded={shown}
              onClick={() => (shown ? closeBox() : openBox())}
            >
              <MessageSquare size={19} aria-hidden />
            </FloatingPanelButton>
          </FloatingPanel>
          <FloatingPanel
            role="toolbar"
            aria-label={terminalTouchCopy.keys}
            className="flex min-w-0 touch-pan-x items-center gap-1.5 !py-0.5 !pr-0.5"
            onPointerDown={onSwipeStart}
            onPointerMove={onSwipeMove}
            onPointerUp={onSwipeEnd}
            onPointerCancel={onSwipeEnd}
          >
            <div className="flex min-w-0 flex-1 touch-pan-x gap-0.5 overflow-x-auto pr-4.5 mask-[linear-gradient(90deg,#000_calc(100%-22px),transparent)] scrollbar-none">
              {KEYS_BEFORE_CTRL.filter(fits).map(keyButton)}
              <FloatingPanelButton
                label={spoken.ctrl}
                pressed={ctrlArmed}
                onClick={() => {
                  if (swipe.current?.opened) return;
                  navigator.vibrate?.(6);
                  presentation.input.setCtrlArmed(!ctrlArmed);
                }}
              >
                ctrl
              </FloatingPanelButton>
              {KEYS_AFTER_CTRL.filter(fits).map(keyButton)}
            </div>
            <Joystick active={active} onArrow={press} onEnter={() => void press('enter')} />
          </FloatingPanel>
        </FloatingPanels>
      ) : null}
    </>
  );
}
