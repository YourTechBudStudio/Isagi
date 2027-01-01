import { ArrowUp, CornerDownLeft } from 'lucide-react';
import { useLayoutEffect, type Ref, type RefObject } from 'react';

import { RaisedPanel } from '../../../components/phone/index.js';
import { terminalTouchCopy } from '../../../copy/index.js';

/** About six lines; longer messages scroll inside the box. */
const MAX_TEXT_HEIGHT_PX = 140;

/**
 * A message written with the phone keyboard's full help, then sent whole. With nothing written the
 * button is the terminal's Enter.
 */
export function MessageBox({
  open,
  draft,
  placeholder,
  fieldRef,
  boxRef,
  onDraft,
  onSubmit,
}: {
  readonly open: boolean;
  readonly draft: string;
  readonly placeholder: string;
  readonly fieldRef: RefObject<HTMLTextAreaElement | null>;
  readonly boxRef: Ref<HTMLDivElement>;
  readonly onDraft: (draft: string) => void;
  readonly onSubmit: () => void;
}) {
  const sending = draft.trim() !== '';

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (!field) return;
    field.style.height = 'auto';
    field.style.height = `${Math.min(MAX_TEXT_HEIGHT_PX, field.scrollHeight)}px`;
  }, [draft, fieldRef]);

  return (
    <RaisedPanel open={open}>
      <div ref={boxRef} data-message-box className="flex items-end gap-1 py-0.75 pr-1 pl-4">
        <textarea
          ref={fieldRef}
          rows={1}
          value={draft}
          aria-label={terminalTouchCopy.messageField}
          placeholder={placeholder}
          autoCapitalize="sentences"
          autoCorrect="on"
          spellCheck
          onChange={(event) => onDraft(event.target.value)}
          className="min-w-0 flex-1 resize-none bg-transparent py-2.5 font-sans text-[16px] leading-6 text-fg outline-none select-text placeholder:text-fg-subtle"
        />
        <button
          type="button"
          aria-label={sending ? terminalTouchCopy.send : terminalTouchCopy.enter}
          onClick={onSubmit}
          className="group grid size-11 flex-none place-items-center"
        >
          <span className="grid size-8.5 place-items-center rounded-[11px] bg-blue text-on-accent transition-transform duration-micro group-active:scale-95 motion-reduce:transition-none">
            {sending ? <ArrowUp size={18} aria-hidden /> : <CornerDownLeft size={18} aria-hidden />}
          </span>
        </button>
      </div>
    </RaisedPanel>
  );
}
