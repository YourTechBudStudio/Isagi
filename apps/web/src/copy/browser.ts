import type { BrowserFailureReason, BrowserStreamErrorCode } from '@isagi/shared/contracts';

/**
 * User-facing copy for the live browser view and browser pane.
 * Runtime errors cross the boundary as stable codes/reasons; all voiced text lives here.
 */
export const browserCopy = {
  paneTitleFallback: 'Browser',
  blank: {
    body: 'Enter a URL or file path above to open it in this worktree.',
    bodyBelow: 'Enter a URL or file path below to open it in this worktree.',
    aside: '// files come from the machine running Isagi',
  },
  addressBar: {
    placeholder: 'URL or file path',
    ariaLabel: 'Address',
    suggestions: 'Matching files and folders',
  },
  toolbar: {
    back: 'Back',
    forward: 'Forward',
    reload: 'Reload',
    reloadHint: 'Reload · shift-click for hard reload',
    hardReload: 'Hard reload',
    copyUrl: 'Copy URL',
    copied: 'Copied',
    copyFailed: 'Copy failed',
    deviceSize: 'Device size',
    devTools: 'DevTools',
    more: 'More',
    openKeyboard: 'Open keyboard',
  },
  /** The palette's Browser group. */
  commands: {
    toggleDevTools: 'Toggle DevTools',
    reload: 'Reload page',
    hardReload: 'Hard reload page',
    back: 'Go back',
    forward: 'Go forward',
    focusAddress: 'Focus address bar',
    copyUrl: 'Copy page URL',
    rotateViewport: 'Rotate device',
    resetViewport: 'Back to pane size',
    takeControl: 'Take control of browser',
    releaseControl: 'Release control of browser',
  },
  device: {
    preset: 'Device preset',
    presets: {
      mobile_standard: 'Phone',
      mobile_compact: 'Small phone',
      tablet_standard: 'Tablet',
      tablet_large: 'Large tablet',
    },
    custom: 'Custom',
    width: 'Width',
    height: 'Height',
    rotate: 'Rotate',
    showFullSize: 'Show at 100%',
    shrinkToFit: 'Shrink to fit',
    off: 'Back to pane size',
    dragWidth: 'Drag to change width',
    dragHeight: 'Drag to change height',
  },
  /** Who drives the page: the user, an agent, or nobody. */
  control: {
    agent: 'Agent in control',
    agentShort: 'Agent',
    agentStarting: 'Starting for agent',
    startingPage: 'Starting the browser for an agent...',
    take: 'Take control',
    takeUnavailable: 'Available once the browser has started',
    release: 'Release control',
    driving: 'Agent is driving',
    requestLabel: 'Control request',
    request: 'Agent is requesting control',
    allow: 'Allow',
    keep: 'Keep control',
  },
  devTools: {
    title: 'DevTools',
    paused: 'Paused in DevTools. Resume in the Sources tab, or close DevTools to continue.',
    waiting: 'DevTools reconnects when the page is back.',
    resize: 'Resize DevTools',
    toBottom: 'Move DevTools to bottom',
    toRight: 'Move DevTools to right',
    tooNarrow: 'Too narrow to dock right',
    close: 'Close DevTools',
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
  dialog: {
    alertTitle: 'Page message',
    confirmTitle: 'Confirm action',
    promptTitle: 'Page prompt',
    beforeUnloadTitle: 'Leave this page?',
    beforeUnloadBody: 'Changes you made may not be saved.',
    ok: 'OK',
    cancel: 'Cancel',
    leave: 'Leave',
    stay: 'Stay',
  },
  selectMenu: {
    ariaLabel: 'Select an option',
  },
  fileChooser: {
    singlePrompt: 'This page is asking for a file.',
    multiplePrompt: 'This page is asking for files.',
    chooseSingle: 'Choose file',
    chooseMultiple: 'Choose files',
    uploading: 'Uploading...',
    cancel: 'Cancel',
    tooLarge: 'Uploads are limited to 48 MiB and 20 files.',
    chooserClosed: 'That file prompt closed before the files were uploaded.',
    pageGone: 'This page is no longer open. Files were not uploaded.',
    failed: "Couldn't upload those files.",
  },
  download: {
    started: 'Downloading...',
    completed: 'Ready to save',
    canceled: 'Download canceled',
    save: 'Save',
    dismiss: 'Dismiss download',
  },
  copyMessage: 'Copy message',
  diagnosticLabel: 'Diagnostic',
  missingLibrariesLabel: 'Missing shared libraries',
  failure: {
    browserUnavailable: {
      title: 'Chromium is not ready yet.',
      body: 'Wait for Chromium provisioning to finish, then try again.',
    },
    chromiumCrashed: {
      title: 'Chromium stopped unexpectedly.',
      body: 'Restart to open the page again.',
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
