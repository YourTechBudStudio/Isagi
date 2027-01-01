import { Check, Copy, RefreshCw, TriangleAlert } from 'lucide-react';

import { Button } from '../../components/Button.js';
import { browserCopy } from '../../copy/index.js';
import { useClipboardCopy } from '../../hooks/useClipboardCopy.js';
import { browserErrorText, type BrowserErrorMessage } from './browser-error-text.js';
import { ToolButton } from './ToolButton.js';

/** Covers its positioned parent with why there is no page to show, and one thing to do about it. */
export function BrowserErrorCard({
  action,
  title,
  body,
  missingLibraries = [],
  diagnostic,
  ...marker
}: BrowserErrorMessage & {
  readonly action?:
    | { readonly label: string; readonly disabled?: boolean; readonly run: () => void }
    | undefined;
  readonly 'data-browser-failure'?: boolean;
  readonly 'data-browser-navigation-failure'?: boolean;
}) {
  return (
    <div
      role="alert"
      {...marker}
      className="absolute inset-0 z-20 grid place-items-center overflow-y-auto bg-canvas px-6 py-4"
    >
      <div className="group/error relative flex w-full max-w-md flex-col gap-3 rounded-lg border border-line/35 bg-elevated/80 p-5 shadow-soft">
        <div className="flex items-start gap-2.5 pr-6">
          <TriangleAlert size={16} className="mt-0.5 flex-none text-error" />
          <div className="min-w-0 space-y-1 wrap-break-word">
            <p className="text-[13.5px] font-medium text-fg">{title}</p>
            <p className="text-[12.5px] text-fg-muted">{body}</p>
          </div>
        </div>
        <CopyMessageButton text={browserErrorText({ title, body, missingLibraries, diagnostic })} />

        {missingLibraries.length > 0 && (
          <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
            <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
              {browserCopy.missingLibrariesLabel}
            </p>
            <ul className="font-mono text-[11.5px] text-fg-muted">
              {missingLibraries.map((lib) => (
                <li key={lib}>{lib}</li>
              ))}
            </ul>
          </div>
        )}

        {diagnostic && (
          <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
            <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
              {browserCopy.diagnosticLabel}
            </p>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-fg-muted">
              {diagnostic}
            </pre>
          </div>
        )}

        {action && (
          <div className="flex items-center gap-2 pt-1">
            <Button
              variant="secondary"
              size="sm"
              icon={RefreshCw}
              disabled={action.disabled}
              onClick={action.run}
            >
              {action.label}
            </Button>
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * Shows on card hover or keyboard focus, and until its outcome has been read. Without a hovering
 * pointer it always shows.
 */
function CopyMessageButton({ text }: { readonly text: string }) {
  const { state, copy } = useClipboardCopy();
  return (
    <div
      className={`absolute top-3 right-3 transition-opacity duration-micro ease-expo group-hover/error:opacity-100! has-focus-visible:opacity-100! ${
        state === 'idle' ? '[@media(hover:hover)]:opacity-0' : ''
      }`}
    >
      <ToolButton
        label={
          state === 'copied'
            ? browserCopy.toolbar.copied
            : state === 'failed'
              ? browserCopy.toolbar.copyFailed
              : browserCopy.copyMessage
        }
        onClick={() => copy(text)}
      >
        {state === 'copied' ? (
          <Check size={13} className="text-green" />
        ) : state === 'failed' ? (
          <TriangleAlert size={13} className="text-amber" />
        ) : (
          <Copy size={13} />
        )}
      </ToolButton>
    </div>
  );
}
