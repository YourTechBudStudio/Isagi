import { Schema } from 'effect';

import { nonEmptyString, nonNegativeInteger, positiveInteger } from '../scalars.js';

/**
 * Opaque target id: `durable:<browserSessionId>` for durable panes, `ephemeral:<uuid>` for
 * sidebar previews and popups waiting for their surface.
 */
export const browserTargetIdSchema = Schema.String.check(
  Schema.isPattern(/^(?:durable:[1-9][0-9]*|ephemeral:[0-9a-f-]{8,64})$/u),
);

export const browserDevicePresetIdSchema = Schema.Literals([
  'responsive',
  'mobile_standard',
  'mobile_compact',
  'tablet_standard',
  'tablet_large',
]);

/** Upright sizes in CSS pixels, in menu order. `responsive` has none: it follows the last active viewer. */
export const browserDevicePresetSizes = {
  mobile_standard: { width: 390, height: 844 },
  mobile_compact: { width: 375, height: 667 },
  tablet_standard: { width: 768, height: 1024 },
  tablet_large: { width: 834, height: 1194 },
} as const satisfies Record<
  Exclude<typeof browserDevicePresetIdSchema.Type, 'responsive'>,
  { readonly width: number; readonly height: number }
>;

/** The sizes the runtime clamps every page viewport to. */
export const browserViewportBounds = {
  width: { minimum: 320, maximum: 3_840 },
  height: { minimum: 240, maximum: 2_160 },
} as const;

export const browserOrientationSchema = Schema.Literals(['portrait', 'landscape']);

export const browserViewportStateSchema = Schema.Struct({
  width: positiveInteger,
  height: positiveInteger,
  deviceScaleFactor: Schema.Number.check(Schema.isGreaterThan(0)),
  presetId: browserDevicePresetIdSchema,
  orientation: browserOrientationSchema,
  mobile: Schema.Boolean,
});

export const browserRuntimeStatusSchema = Schema.Literals([
  'idle',
  'starting',
  'ready',
  'frozen',
  'crashed',
  'failed',
]);

export const browserFailureReasonSchema = Schema.Literals([
  'browser_unavailable',
  'launch_failed',
  'chromium_crashed',
  'sandbox_blocked',
  'missing_libraries',
  'root_sandbox_unsupported',
]);

export const browserNavigationErrorSchema = Schema.Struct({
  url: Schema.String,
  errorText: Schema.String,
});

/**
 * Everything the browser domain itself can answer for. Placement (`paneId`) is composed by the
 * surfaces layer in `browserSessionMetadataSchema`, matching `editorContextFactsSchema`.
 */
export const browserSessionFactsSchema = Schema.Struct({
  id: positiveInteger,
  worktreeId: positiveInteger,
  targetId: browserTargetIdSchema,
  lastUrl: Schema.NullOr(Schema.String),
  title: Schema.NullOr(Schema.String),
  profileId: nonEmptyString,
  originArtifactKey: Schema.NullOr(Schema.String),
  status: browserRuntimeStatusSchema,
  canGoBack: Schema.Boolean,
  canGoForward: Schema.Boolean,
  isLoading: Schema.Boolean,
  devToolsTargetId: Schema.NullOr(nonEmptyString),
  debuggerPaused: Schema.Boolean,
  viewport: browserViewportStateSchema,
  navigationError: Schema.NullOr(browserNavigationErrorSchema),
  failureReason: Schema.NullOr(browserFailureReasonSchema),
  failureDiagnostic: Schema.NullOr(Schema.String),
  missingLibraries: Schema.Array(nonEmptyString),
});

export const browserSessionMetadataSchema = Schema.Struct({
  paneId: positiveInteger,
  ...browserSessionFactsSchema.fields,
});

export const browserTargetRouteParamsSchema = Schema.Struct({
  targetId: browserTargetIdSchema,
});

export const openBrowserOutputSchema = Schema.Struct({
  worktreeId: positiveInteger,
  surfaceId: positiveInteger,
  paneId: positiveInteger,
  browserSessionId: positiveInteger,
  targetId: browserTargetIdSchema,
});

/** Opens or focuses a browser pane for a command's URL. `preferredPaneId` is the focused browser pane. */
export const openBrowserForUrlInputSchema = Schema.Struct({
  worktreeId: positiveInteger,
  url: nonEmptyString,
  preferredPaneId: Schema.NullOr(positiveInteger),
});

export const openBrowserForUrlOutputSchema = Schema.Struct({
  ...openBrowserOutputSchema.fields,
  /** An existing pane was focused or navigated instead of creating one. */
  reused: Schema.Boolean,
});

export const createEphemeralBrowserOutputSchema = Schema.Struct({
  targetId: browserTargetIdSchema,
  url: Schema.String,
  title: Schema.NullOr(Schema.String),
});

export const closeEphemeralBrowserOutputSchema = Schema.Struct({
  closed: Schema.Boolean,
});

export const navigateBrowserInputSchema = Schema.Struct({
  url: nonEmptyString,
});

export const navigateBrowserOutputSchema = Schema.Struct({
  url: Schema.String,
});

export const browserNavigationResultSchema = Schema.Struct({
  navigated: Schema.Boolean,
});

export const reloadBrowserInputSchema = Schema.Struct({
  hard: Schema.Boolean,
});

export const reloadBrowserOutputSchema = Schema.Struct({
  reloaded: Schema.Boolean,
});

export const restartBrowserOutputSchema = Schema.Struct({
  restarted: Schema.Boolean,
});

/**
 * `width` and `height` are the custom size of a device preset; `null` uses the preset's own size in
 * the requested orientation. `responsive` ignores them and follows the last active viewer.
 */
export const setBrowserDevicePresetInputSchema = Schema.Struct({
  presetId: browserDevicePresetIdSchema,
  orientation: browserOrientationSchema,
  width: Schema.NullOr(positiveInteger),
  height: Schema.NullOr(positiveInteger),
});

/** Upload limits enforced by the runtime before forwarding to Playwright `setFiles`. */
export const BROWSER_UPLOAD_MAX_BYTES = 48 * 1024 * 1024;
export const BROWSER_UPLOAD_MAX_FILES = 20;

export const browserDialogTypeSchema = Schema.Literals([
  'alert',
  'confirm',
  'prompt',
  'beforeunload',
]);

export const browserSelectOptionSchema = Schema.Struct({
  label: Schema.String,
  disabled: Schema.Boolean,
});

export const browserDownloadStateSchema = Schema.Literals([
  'started',
  'completed',
  'canceled',
  'expired',
]);

export const browserUploadQuerySchema = Schema.Struct({
  chooserId: nonEmptyString,
});

export const browserUploadOutputSchema = Schema.Struct({
  acceptedCount: nonNegativeInteger,
});

export const browserDownloadRouteParamsSchema = Schema.Struct({
  downloadId: Schema.String.check(Schema.isPattern(/^[0-9a-f-]{8,64}$/iu)),
});

export const BROWSER_STREAM_CLOSE_CODES = {
  /** Target no longer exists (deleted or closed). Clients stop reconnecting. */
  TARGET_CLOSED: 4404,
  /** Terminal error sent ahead of close (`error` control frame). Clients wait for Retry/Restart. */
  TERMINAL_ERROR: 4410,
  /** Transient shutdown/respawn; clients may reconnect. */
  RECONNECT: 1012,
} as const;

export const browserStreamErrorCodeSchema = Schema.Literals([
  'browser_unavailable',
  'browser_launch_failed',
  'browser_host_setup_required',
  'chromium_crashed',
]);

export const browserStreamServerControlMessageSchema = Schema.Union([
  Schema.Struct({
    type: Schema.Literal('state'),
    url: Schema.NullOr(Schema.String),
    title: Schema.NullOr(Schema.String),
    canGoBack: Schema.Boolean,
    canGoForward: Schema.Boolean,
    isLoading: Schema.Boolean,
    status: browserRuntimeStatusSchema,
    devToolsTargetId: Schema.NullOr(nonEmptyString),
    debuggerPaused: Schema.Boolean,
    viewport: browserViewportStateSchema,
    navigationError: Schema.NullOr(browserNavigationErrorSchema),
  }),
  Schema.Struct({
    type: Schema.Literal('clipboard'),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal('selectMenu'),
    selectId: nonEmptyString,
    x: Schema.Number,
    y: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
    selectedIndex: Schema.Int,
    options: Schema.Array(browserSelectOptionSchema),
  }),
  Schema.Struct({
    type: Schema.Literal('selectMenuClosed'),
    selectId: nonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal('dialog'),
    dialogId: nonEmptyString,
    dialogType: browserDialogTypeSchema,
    message: Schema.String,
    defaultPrompt: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal('dialogClosed'),
    dialogId: nonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal('fileChooser'),
    chooserId: nonEmptyString,
    multiple: Schema.Boolean,
    accept: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('fileChooserClosed'),
    chooserId: nonEmptyString,
  }),
  Schema.Struct({
    type: Schema.Literal('download'),
    downloadId: nonEmptyString,
    fileName: Schema.String,
    state: browserDownloadStateSchema,
    receivedBytes: Schema.Number,
    totalBytes: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal('popupOpened'),
    worktreeId: positiveInteger,
    surfaceId: positiveInteger,
    paneId: positiveInteger,
  }),
  Schema.Struct({
    type: Schema.Literal('error'),
    code: browserStreamErrorCodeSchema,
    reason: Schema.String,
    missingLibraries: Schema.Array(nonEmptyString),
    diagnostic: Schema.NullOr(Schema.String),
  }),
]);

export const browserStreamMouseActionSchema = Schema.Literals(['move', 'down', 'up']);
export const browserStreamMouseButtonSchema = Schema.Literals(['none', 'left', 'middle', 'right']);
export const browserStreamKeyActionSchema = Schema.Literals(['down', 'up']);

export const browserStreamClientMessageSchema = Schema.Union([
  Schema.Struct({ type: Schema.Literal('ack') }),
  Schema.Struct({ type: Schema.Literal('pause') }),
  Schema.Struct({ type: Schema.Literal('resume') }),
  Schema.Struct({
    type: Schema.Literal('resize'),
    width: positiveInteger,
    height: positiveInteger,
  }),
  Schema.Struct({
    type: Schema.Literal('frameCap'),
    maxWidth: positiveInteger,
    maxHeight: positiveInteger,
  }),
  Schema.Struct({
    type: Schema.Literal('mouse'),
    action: browserStreamMouseActionSchema,
    x: Schema.Number,
    y: Schema.Number,
    button: browserStreamMouseButtonSchema,
    buttons: Schema.Number,
    clickCount: Schema.Number,
    modifiers: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal('wheel'),
    x: Schema.Number,
    y: Schema.Number,
    deltaX: Schema.Number,
    deltaY: Schema.Number,
    modifiers: Schema.Number,
  }),
  Schema.Struct({
    type: Schema.Literal('key'),
    action: browserStreamKeyActionSchema,
    key: Schema.String,
    code: Schema.String,
    text: Schema.optional(Schema.String),
    windowsVirtualKeyCode: Schema.Number,
    modifiers: Schema.Number,
    autoRepeat: Schema.Boolean,
  }),
  Schema.Struct({
    type: Schema.Literal('insertText'),
    text: Schema.String,
  }),
  Schema.Struct({
    type: Schema.Literal('dialogReply'),
    dialogId: nonEmptyString,
    accept: Schema.Boolean,
    promptText: Schema.NullOr(Schema.String),
  }),
  Schema.Struct({
    type: Schema.Literal('selectReply'),
    selectId: nonEmptyString,
    index: Schema.NullOr(Schema.Int),
  }),
  Schema.Struct({
    type: Schema.Literal('fileChooserCancel'),
    chooserId: nonEmptyString,
  }),
]);

export type BrowserTargetId = typeof browserTargetIdSchema.Type;
export type BrowserDevicePresetId = typeof browserDevicePresetIdSchema.Type;
export type BrowserOrientation = typeof browserOrientationSchema.Type;
export type BrowserViewportState = typeof browserViewportStateSchema.Type;
export type BrowserRuntimeStatus = typeof browserRuntimeStatusSchema.Type;
export type BrowserFailureReason = typeof browserFailureReasonSchema.Type;
export type BrowserNavigationError = typeof browserNavigationErrorSchema.Type;
export type BrowserSessionFacts = typeof browserSessionFactsSchema.Type;
export type BrowserSessionMetadata = typeof browserSessionMetadataSchema.Type;
export type BrowserTargetRouteParams = typeof browserTargetRouteParamsSchema.Type;
export type OpenBrowserOutput = typeof openBrowserOutputSchema.Type;
export type OpenBrowserForUrlInput = typeof openBrowserForUrlInputSchema.Type;
export type OpenBrowserForUrlOutput = typeof openBrowserForUrlOutputSchema.Type;
export type CreateEphemeralBrowserOutput = typeof createEphemeralBrowserOutputSchema.Type;
export type CloseEphemeralBrowserOutput = typeof closeEphemeralBrowserOutputSchema.Type;
export type NavigateBrowserInput = typeof navigateBrowserInputSchema.Type;
export type NavigateBrowserOutput = typeof navigateBrowserOutputSchema.Type;
export type BrowserNavigationResult = typeof browserNavigationResultSchema.Type;
export type ReloadBrowserInput = typeof reloadBrowserInputSchema.Type;
export type ReloadBrowserOutput = typeof reloadBrowserOutputSchema.Type;
export type SetBrowserDevicePresetInput = typeof setBrowserDevicePresetInputSchema.Type;
export type RestartBrowserOutput = typeof restartBrowserOutputSchema.Type;
export type BrowserDialogType = typeof browserDialogTypeSchema.Type;
export type BrowserSelectOption = typeof browserSelectOptionSchema.Type;
export type BrowserDownloadState = typeof browserDownloadStateSchema.Type;
export type BrowserUploadQuery = typeof browserUploadQuerySchema.Type;
export type BrowserUploadOutput = typeof browserUploadOutputSchema.Type;
export type BrowserDownloadRouteParams = typeof browserDownloadRouteParamsSchema.Type;
export type BrowserStreamErrorCode = typeof browserStreamErrorCodeSchema.Type;
export type BrowserStreamServerControlMessage = typeof browserStreamServerControlMessageSchema.Type;
export type BrowserStreamMouseAction = typeof browserStreamMouseActionSchema.Type;
export type BrowserStreamMouseButton = typeof browserStreamMouseButtonSchema.Type;
export type BrowserStreamKeyAction = typeof browserStreamKeyActionSchema.Type;
export type BrowserStreamClientMessage = typeof browserStreamClientMessageSchema.Type;
