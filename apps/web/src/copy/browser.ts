import type { BrowserFailureReason, BrowserStreamErrorCode } from '@isagi/shared/contracts';

/**
 * User-facing copy for the live browser view and browser pane.
 * Runtime errors cross the boundary as stable codes/reasons; all voiced text lives here.
 */
export const browserCopy = {
  paneTitleFallback: 'Browser',
  blank: {
    body: 'Enter a URL or file path above to open it in this worktree.',
    aside: '// files come from the machine running Isagi',
  },
  addressBar: {
    placeholder: 'Enter a URL or file path...',
    ariaLabel: 'Address',
    submitLabel: 'Go',
  },
  status: {
    connecting: 'Connecting to browser...',
    reconnecting: 'Reconnecting to browser...',
    starting: 'Starting Chromium...',
    paused: 'Paused while hidden.',
    targetGone: 'This browser page was closed.',
  },
  actions: {
    restart: 'Restart',
    retry: 'Retry',
    dismiss: 'Dismiss',
  },
  clipboard: {
    unavailable: 'Page copied text, but this browser context cannot write to the system clipboard.',
    denied: 'Page copied text, but clipboard write was denied.',
  },
  diagnosticLabel: 'Diagnostic',
  missingLibrariesLabel: 'Missing shared libraries',
  failure: {
    browserUnavailable: {
      title: 'Chromium is not ready yet.',
      body: 'Wait for Chromium provisioning to finish, then try again.',
    },
    chromiumCrashed: {
      title: 'Chromium stopped unexpectedly.',
      body: 'Restart this pane to reopen it at its last address.',
    },
    launchFailed: {
      title: "Couldn't start Chromium.",
      body: 'Isagi could not launch or reach the headless browser process.',
    },
    missingLibraries: {
      title: 'Chromium needs system libraries on this host.',
      body: 'Install the missing shared libraries on the machine running Isagi, then retry.',
    },
    sandboxBlocked: {
      title: 'Linux sandboxing blocked Chromium.',
      body: 'Allow unprivileged user namespaces on the host running Isagi, then retry.',
    },
    rootSandboxUnsupported: {
      title: "Chromium won't run as root.",
      body: 'Run the Isagi runtime as a non-root user, then retry.',
    },
  },
} as const;

export function browserFailureCopy(
  code: BrowserStreamErrorCode | null,
  reason: BrowserFailureReason | string | null,
): { readonly title: string; readonly body: string } {
  if (reason === 'missing_libraries') return browserCopy.failure.missingLibraries;
  if (reason === 'sandbox_blocked') return browserCopy.failure.sandboxBlocked;
  if (reason === 'root_sandbox_unsupported') return browserCopy.failure.rootSandboxUnsupported;
  if (code === 'browser_unavailable' || reason === 'browser_unavailable') {
    return browserCopy.failure.browserUnavailable;
  }
  if (code === 'chromium_crashed' || reason === 'chromium_crashed') {
    return browserCopy.failure.chromiumCrashed;
  }
  return browserCopy.failure.launchFailed;
}

export function browserNavigationErrorCopy(
  url: string,
  errorText: string,
): { readonly title: string; readonly body: string } {
  if (errorText.includes('ERR_FILE_NOT_FOUND')) {
    let displayPath = url;
    try {
      const parsed = new URL(url);
      if (parsed.protocol === 'file:') {
        displayPath = decodeURIComponent(parsed.pathname);
      }
    } catch {
      // keep raw url
    }
    return {
      title: 'File not found.',
      body: `Isagi couldn't find ${displayPath} on the machine running the runtime.`,
    };
  }
  if (errorText.includes('ERR_CONNECTION_REFUSED')) {
    return {
      title: "Couldn't connect to that address.",
      body: `Nothing answered at ${url}. Start the server, then retry.`,
    };
  }
  if (errorText.includes('ERR_NAME_NOT_RESOLVED')) {
    return {
      title: "Couldn't resolve that host.",
      body: `Check the address (${url}) and network connection, then retry.`,
    };
  }
  return {
    title: "Couldn't load that page.",
    body: `Navigation to ${url} failed.`,
  };
}
