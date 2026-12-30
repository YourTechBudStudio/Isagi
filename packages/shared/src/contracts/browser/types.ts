import { Schema } from 'effect';

import { nonEmptyString, positiveInteger } from '../scalars.js';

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

export type BrowserTargetId = typeof browserTargetIdSchema.Type;
export type BrowserDevicePresetId = typeof browserDevicePresetIdSchema.Type;
export type BrowserOrientation = typeof browserOrientationSchema.Type;
export type BrowserViewportState = typeof browserViewportStateSchema.Type;
export type BrowserRuntimeStatus = typeof browserRuntimeStatusSchema.Type;
export type BrowserFailureReason = typeof browserFailureReasonSchema.Type;
export type BrowserSessionFacts = typeof browserSessionFactsSchema.Type;
export type BrowserSessionMetadata = typeof browserSessionMetadataSchema.Type;
export type BrowserTargetRouteParams = typeof browserTargetRouteParamsSchema.Type;
export type OpenBrowserOutput = typeof openBrowserOutputSchema.Type;
export type NavigateBrowserInput = typeof navigateBrowserInputSchema.Type;
export type NavigateBrowserOutput = typeof navigateBrowserOutputSchema.Type;
export type BrowserNavigationResult = typeof browserNavigationResultSchema.Type;
export type ReloadBrowserInput = typeof reloadBrowserInputSchema.Type;
export type ReloadBrowserOutput = typeof reloadBrowserOutputSchema.Type;
export type RestartBrowserOutput = typeof restartBrowserOutputSchema.Type;
