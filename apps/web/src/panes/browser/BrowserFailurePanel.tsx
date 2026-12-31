import { RefreshCw, TriangleAlert } from 'lucide-react';

import { Button } from '../../components/Button.js';
import { browserCopy, browserFailureCopy } from '../../copy/index.js';
import type { BrowserViewFailure } from '../../lib/browser/failure.js';

/** Covers its positioned parent with why Chromium is not showing a page, and what to do about it on the host. */
export function BrowserFailurePanel({
  failure,
  crashed = false,
  onRetry,
}: {
  readonly failure: BrowserViewFailure | null;
  /** The page is known to have crashed, whether or not a failure says so. */
  readonly crashed?: boolean;
  readonly onRetry: () => void;
}) {
  const fallback = crashed ? 'chromium_crashed' : null;
  const copy = browserFailureCopy(failure?.code ?? fallback, failure?.reason ?? fallback);
  const restarts =
    crashed || failure?.code === 'chromium_crashed' || failure?.reason === 'chromium_crashed';
  const missingLibraries = failure?.missingLibraries ?? [];

  return (
    <div
      role="alert"
      data-browser-failure
      className="absolute inset-0 z-20 grid place-items-center overflow-y-auto bg-canvas px-6 py-4"
    >
      <div className="flex w-full max-w-md flex-col gap-3 rounded-lg border border-line/35 bg-elevated/80 p-5 shadow-soft">
        <div className="flex items-start gap-2.5">
          <TriangleAlert size={16} className="mt-0.5 flex-none text-error" />
          <div className="space-y-1">
            <p className="text-[13.5px] font-medium text-fg">{copy.title}</p>
            <p className="text-[12.5px] text-fg-muted">{copy.body}</p>
          </div>
        </div>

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

        {failure?.diagnostic && (
          <div className="space-y-1 rounded-md border border-line/25 bg-canvas/70 px-3 py-2">
            <p className="font-mono text-[10.5px] uppercase tracking-wider text-fg-subtle">
              {browserCopy.diagnosticLabel}
            </p>
            <pre className="max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word font-mono text-[11px] text-fg-muted">
              {failure.diagnostic}
            </pre>
          </div>
        )}

        <div className="flex items-center gap-2 pt-1">
          <Button variant="secondary" size="sm" icon={RefreshCw} onClick={onRetry}>
            {restarts ? browserCopy.actions.restart : browserCopy.actions.retry}
          </Button>
        </div>
      </div>
    </div>
  );
}
