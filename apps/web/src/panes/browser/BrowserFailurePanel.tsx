import { browserCopy, browserFailureCopy } from '../../copy/index.js';
import type { BrowserViewFailure } from '../../lib/browser/failure.js';
import { BrowserErrorCard } from './BrowserErrorCard.js';

/** Covers its positioned parent with why Chromium is not showing a page, and what to do about it on the host. */
export function BrowserFailurePanel({
  failure,
  crashed = false,
  restartable = true,
  onRetry,
}: {
  readonly failure: BrowserViewFailure | null;
  /** The page is known to have crashed, whether or not a failure says so. */
  readonly crashed?: boolean;
  /** Whether `onRetry` may start the page again; otherwise it only looks again. */
  readonly restartable?: boolean;
  readonly onRetry: () => void;
}) {
  const fallback = crashed ? 'chromium_crashed' : null;
  const copy = browserFailureCopy(failure?.code ?? fallback, failure?.reason ?? fallback);
  const restarts =
    restartable &&
    (crashed || failure?.code === 'chromium_crashed' || failure?.reason === 'chromium_crashed');

  return (
    <BrowserErrorCard
      data-browser-failure
      title={copy.title}
      body={copy.body}
      missingLibraries={failure?.missingLibraries}
      diagnostic={failure?.diagnostic}
      action={{
        label: restarts ? browserCopy.actions.restart : browserCopy.actions.retry,
        run: onRetry,
      }}
    />
  );
}
