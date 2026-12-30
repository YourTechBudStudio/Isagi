import { Schema } from 'effect';

import { browserApiErrorSchema } from '../api/errors.js';
import type { ApiContentEndpoint, ApiEndpoint } from '../api/types.js';
import { positiveInteger } from '../scalars.js';
import { splitPaneDirectionSchema } from '../surfaces/types.js';
import {
  BROWSER_UPLOAD_MAX_BYTES,
  BROWSER_UPLOAD_MAX_FILES,
  browserDownloadRouteParamsSchema,
  browserNavigationResultSchema,
  browserStreamClientMessageSchema,
  browserStreamServerControlMessageSchema,
  browserTargetRouteParamsSchema,
  browserUploadOutputSchema,
  browserUploadQuerySchema,
  browserViewportStateSchema,
  navigateBrowserInputSchema,
  navigateBrowserOutputSchema,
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

export type BrowserOpenPlacement = typeof browserOpenPlacementSchema.Type;
export type OpenBrowserInput = typeof openBrowserInputSchema.Type;

export const browserEndpoints = {
  open: {
    id: 'browser.open',
    method: 'POST',
    path: '/browser/open',
    body: openBrowserInputSchema,
    output: openBrowserOutputSchema,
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
