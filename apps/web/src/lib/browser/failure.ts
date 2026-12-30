import type { BrowserFailureReason, BrowserStreamErrorCode } from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

/** Why Chromium is not showing a page, with what someone needs to fix it on the host. */
export interface BrowserViewFailure {
  readonly code: BrowserStreamErrorCode | null;
  readonly reason: BrowserFailureReason | string | null;
  readonly missingLibraries: readonly string[];
  readonly diagnostic: string | null;
}

/**
 * The browser failure behind a refused request, or `null` when the browser was not the problem. A request that starts
 * Chromium reports it as an API error, because no page exists yet whose stream could.
 */
export function browserRequestFailure(error: unknown): BrowserViewFailure | null {
  if (!(error instanceof RuntimeApiError)) return null;
  const { apiError } = error;
  switch (apiError.code) {
    case 'browser_host_setup_required':
      return {
        code: apiError.code,
        reason: apiError.data.reason,
        missingLibraries: apiError.data.missingLibraries,
        diagnostic: apiError.data.diagnostic,
      };
    case 'browser_launch_failed':
      return {
        code: apiError.code,
        reason: apiError.data.reason,
        missingLibraries: [],
        diagnostic: apiError.data.diagnostic,
      };
    case 'browser_rejected':
      return apiError.data.reason === 'browser_unavailable'
        ? {
            code: 'browser_unavailable',
            reason: apiError.data.reason,
            missingLibraries: [],
            diagnostic: apiError.data.diagnostic ?? null,
          }
        : null;
    default:
      return null;
  }
}
