import { Schema } from 'effect';

import { browserApiErrorSchema } from '../api/errors.js';
import type { ApiContentEndpoint, ApiEndpoint } from '../api/types.js';
import { artifactDescriptorSchema } from '../gui/types.js';
import { positiveInteger } from '../scalars.js';
import { splitPaneDirectionSchema } from '../surfaces/types.js';
import {
  BROWSER_UPLOAD_MAX_BYTES,
  BROWSER_UPLOAD_MAX_FILES,
  browserDownloadRouteParamsSchema,
  browserNavigationResultSchema,
  browserStreamClientMessageSchema,
  browserStreamServerControlMessageSchema,
  browserTargetIdSchema,
  browserTargetRouteParamsSchema,
  browserUploadOutputSchema,
  browserUploadQuerySchema,
  browserViewportStateSchema,
  closeEphemeralBrowserOutputSchema,
  createEphemeralBrowserOutputSchema,
  navigateBrowserInputSchema,
  navigateBrowserOutputSchema,
  openBrowserForUrlInputSchema,
  openBrowserForUrlOutputSchema,
  openBrowserOutputSchema,
  reloadBrowserInputSchema,
  reloadBrowserOutputSchema,
  restartBrowserOutputSchema,
  setBrowserDevicePresetInputSchema,
} from './types.js';

export const browserStreamWebSocketEndpoint = {
  id: 'browser.stream',
  path: '/browser/targets/:targetId/stream',
  params: browserTargetRouteParamsSchema,
  clientMessages: browserStreamClientMessageSchema,
  serverMessages: browserStreamServerControlMessageSchema,
} as const;

export const browserUploadEndpoint = {
  id: 'browser.uploadFiles',
  method: 'POST',
  path: '/browser/targets/:targetId/upload',
  params: browserTargetRouteParamsSchema,
  query: browserUploadQuerySchema,
  output: browserUploadOutputSchema,
  errors: browserApiErrorSchema,
  maxBytes: BROWSER_UPLOAD_MAX_BYTES,
  maxFiles: BROWSER_UPLOAD_MAX_FILES,
} as const;

export const browserContentEndpoints = {
  downloadFile: {
    id: 'browser.downloadFile',
    method: 'GET',
    path: '/browser/downloads/:downloadId',
    params: browserDownloadRouteParamsSchema,
    errors: browserApiErrorSchema,
  },
} as const satisfies {
  readonly downloadFile: ApiContentEndpoint<
    typeof browserApiErrorSchema,
    typeof browserDownloadRouteParamsSchema
  >;
};

export const browserOpenPlacementSchema = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('new_surface') }),
  Schema.Struct({ kind: Schema.Literal('empty_surface'), surfaceId: positiveInteger }),
  Schema.Struct({
    kind: Schema.Literal('split'),
    paneId: positiveInteger,
    direction: splitPaneDirectionSchema,
  }),
]);

export const openBrowserInputSchema = Schema.Struct({
  worktreeId: positiveInteger,
  placement: browserOpenPlacementSchema,
  initialUrl: Schema.NullOr(Schema.String),
});

export const BROWSER_FRAGMENT_MAX_LENGTH = 2_048;

/** The `#fragment` a link named. An artifact's descriptor never carries one. */
const browserFragmentSchema = Schema.optional(
  Schema.String.check(Schema.isMaxLength(BROWSER_FRAGMENT_MAX_LENGTH)),
);

/** A live page for the chat sidebar. It closes by itself when nobody has been watching it for 10 seconds. */
export const createEphemeralBrowserInputSchema = Schema.Struct({
  worktreeId: positiveInteger,
  artifact: artifactDescriptorSchema,
  fragment: browserFragmentSchema,
});

/**
 * Puts an artifact in its own surface. `ephemeralTargetId` names the sidebar's live page, which moves without
 * reloading and keeps its current address, so `fragment` applies only when there is no live page to move.
 */
export const promoteBrowserInputSchema = Schema.Struct({
  worktreeId: positiveInteger,
  ephemeralTargetId: Schema.NullOr(browserTargetIdSchema),
  artifact: artifactDescriptorSchema,
  fragment: browserFragmentSchema,
});

export type BrowserOpenPlacement = typeof browserOpenPlacementSchema.Type;
export type OpenBrowserInput = typeof openBrowserInputSchema.Type;
export type CreateEphemeralBrowserInput = typeof createEphemeralBrowserInputSchema.Type;
export type PromoteBrowserInput = typeof promoteBrowserInputSchema.Type;

export const browserEndpoints = {
  open: {
    id: 'browser.open',
    method: 'POST',
    path: '/browser/open',
    body: openBrowserInputSchema,
    output: openBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  openForUrl: {
    id: 'browser.openForUrl',
    method: 'POST',
    path: '/browser/open-for-url',
    body: openBrowserForUrlInputSchema,
    output: openBrowserForUrlOutputSchema,
    errors: browserApiErrorSchema,
  },
  promote: {
    id: 'browser.promote',
    method: 'POST',
    path: '/browser/promote',
    body: promoteBrowserInputSchema,
    output: openBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  createEphemeral: {
    id: 'browser.createEphemeral',
    method: 'POST',
    path: '/browser/ephemeral',
    body: createEphemeralBrowserInputSchema,
    output: createEphemeralBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  closeEphemeral: {
    id: 'browser.closeEphemeral',
    method: 'DELETE',
    path: '/browser/ephemeral/:targetId',
    params: browserTargetRouteParamsSchema,
    output: closeEphemeralBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  navigate: {
    id: 'browser.navigate',
    method: 'POST',
    path: '/browser/targets/:targetId/navigate',
    params: browserTargetRouteParamsSchema,
    body: navigateBrowserInputSchema,
    output: navigateBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  goBack: {
    id: 'browser.goBack',
    method: 'POST',
    path: '/browser/targets/:targetId/back',
    params: browserTargetRouteParamsSchema,
    output: browserNavigationResultSchema,
    errors: browserApiErrorSchema,
  },
  goForward: {
    id: 'browser.goForward',
    method: 'POST',
    path: '/browser/targets/:targetId/forward',
    params: browserTargetRouteParamsSchema,
    output: browserNavigationResultSchema,
    errors: browserApiErrorSchema,
  },
  reload: {
    id: 'browser.reload',
    method: 'POST',
    path: '/browser/targets/:targetId/reload',
    params: browserTargetRouteParamsSchema,
    body: reloadBrowserInputSchema,
    output: reloadBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  restartTarget: {
    id: 'browser.restartTarget',
    method: 'POST',
    path: '/browser/targets/:targetId/restart',
    params: browserTargetRouteParamsSchema,
    output: restartBrowserOutputSchema,
    errors: browserApiErrorSchema,
  },
  setDevicePreset: {
    id: 'browser.setDevicePreset',
    method: 'POST',
    path: '/browser/targets/:targetId/viewport-preset',
    params: browserTargetRouteParamsSchema,
    body: setBrowserDevicePresetInputSchema,
    output: browserViewportStateSchema,
    errors: browserApiErrorSchema,
  },
} as const satisfies {
  readonly open: ApiEndpoint<
    typeof openBrowserInputSchema,
    typeof openBrowserOutputSchema,
    typeof browserApiErrorSchema
  >;
  readonly openForUrl: ApiEndpoint<
    typeof openBrowserForUrlInputSchema,
    typeof openBrowserForUrlOutputSchema,
    typeof browserApiErrorSchema
  >;
  readonly promote: ApiEndpoint<
    typeof promoteBrowserInputSchema,
    typeof openBrowserOutputSchema,
    typeof browserApiErrorSchema
  >;
  readonly createEphemeral: ApiEndpoint<
    typeof createEphemeralBrowserInputSchema,
    typeof createEphemeralBrowserOutputSchema,
    typeof browserApiErrorSchema
  >;
  readonly closeEphemeral: ApiEndpoint<
    undefined,
    typeof closeEphemeralBrowserOutputSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly navigate: ApiEndpoint<
    typeof navigateBrowserInputSchema,
    typeof navigateBrowserOutputSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly goBack: ApiEndpoint<
    undefined,
    typeof browserNavigationResultSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly goForward: ApiEndpoint<
    undefined,
    typeof browserNavigationResultSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly reload: ApiEndpoint<
    typeof reloadBrowserInputSchema,
    typeof reloadBrowserOutputSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly restartTarget: ApiEndpoint<
    undefined,
    typeof restartBrowserOutputSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
  readonly setDevicePreset: ApiEndpoint<
    typeof setBrowserDevicePresetInputSchema,
    typeof browserViewportStateSchema,
    typeof browserApiErrorSchema,
    typeof browserTargetRouteParamsSchema
  >;
};
