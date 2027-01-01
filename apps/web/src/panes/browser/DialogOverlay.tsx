import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type KeyboardEvent,
  type ReactElement,
} from 'react';

import { Button } from '../../components/Button.js';
import { browserCopy } from '../../copy/index.js';
import type { BrowserStreamDialogMessage } from '../../lib/browser/stream-client.js';
import { useRegistry } from '../../lib/state/registry.js';
import { focusProgrammatically } from '../../lib/workspace/activation.js';

export function DialogOverlay({
  dialog,
  autoFocus = true,
  onReply,
}: {
  readonly dialog: BrowserStreamDialogMessage;
  readonly autoFocus?: boolean;
  readonly onReply: (accept: boolean, promptText: string | null) => void;
}): ReactElement {
  const registry = useRegistry();
  const [promptText, setPromptText] = useState(dialog.defaultPrompt);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);

  useEffect(() => {
    setPromptText(dialog.defaultPrompt);
  }, [dialog.dialogId, dialog.defaultPrompt]);

  useLayoutEffect(() => {
    if (!autoFocus) return;
    if (dialog.dialogType === 'prompt') {
      if (focusProgrammatically(registry, inputRef.current, { preventScroll: true })) {
        inputRef.current?.select();
      }
    } else {
      formRef.current
        ?.querySelector<HTMLButtonElement>('[data-browser-dialog-accept]')
        ?.focus({ preventScroll: true });
    }
  }, [autoFocus, dialog.dialogId, dialog.dialogType, registry]);

  const title =
    dialog.dialogType === 'confirm'
      ? browserCopy.dialog.confirmTitle
      : dialog.dialogType === 'prompt'
        ? browserCopy.dialog.promptTitle
        : dialog.dialogType === 'beforeunload'
          ? browserCopy.dialog.beforeUnloadTitle
          : browserCopy.dialog.alertTitle;

  const body =
    dialog.dialogType === 'beforeunload' && dialog.message.trim().length === 0
      ? browserCopy.dialog.beforeUnloadBody
      : dialog.message;

  const acceptLabel =
    dialog.dialogType === 'beforeunload' ? browserCopy.dialog.leave : browserCopy.dialog.ok;
  const cancelLabel =
    dialog.dialogType === 'beforeunload' ? browserCopy.dialog.stay : browserCopy.dialog.cancel;
  const showCancel = dialog.dialogType !== 'alert';

  const handleAccept = () => {
    onReply(true, dialog.dialogType === 'prompt' ? promptText : null);
  };

  const handleDismiss = () => {
    if (dialog.dialogType === 'alert') {
      onReply(true, null);
    } else {
      onReply(false, null);
    }
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    handleAccept();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      handleDismiss();
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      data-browser-dialog={dialog.dialogType}
      data-browser-dialog-id={dialog.dialogId}
      onKeyDown={handleKeyDown}
      className="pointer-events-auto absolute inset-0 z-30 flex items-center justify-center bg-scrim/60 p-3 backdrop-blur-[1px] transition-opacity duration-fast ease-expo"
    >
      <form
        ref={formRef}
        onSubmit={handleSubmit}
        className="w-full max-w-85 rounded-lg border border-line/35 bg-elevated p-3.5 shadow-lift"
      >
        <p className="text-[11px] font-medium tracking-[0.02em] text-fg-muted uppercase">{title}</p>
        {body.length > 0 ? (
          <p className="mt-1.5 max-h-40 overflow-y-auto wrap-break-word whitespace-pre-wrap text-[13px] leading-relaxed text-fg">
            {body}
          </p>
        ) : null}
        {dialog.dialogType === 'prompt' ? (
          <input
            ref={inputRef}
            type="text"
            value={promptText}
            onChange={(event) => setPromptText(event.target.value)}
            data-browser-dialog-input
            className="mt-2.5 h-8 phone:h-11 w-full rounded-md border border-line/40 bg-canvas px-2.5 text-[13px] phone:text-[16px] text-fg outline-none focus:border-blue/70 focus:ring-1 focus:ring-blue/40"
          />
        ) : null}
        <div className="mt-3 flex items-center justify-end gap-2">
          {showCancel ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="phone:min-h-11"
              onClick={handleDismiss}
              data-browser-dialog-cancel
            >
              {cancelLabel}
            </Button>
          ) : null}
          <Button
            type="submit"
            variant="primary"
            size="sm"
            className="phone:min-h-11"
            data-browser-dialog-accept
          >
            {acceptLabel}
          </Button>
        </div>
      </form>
    </div>
  );
}
