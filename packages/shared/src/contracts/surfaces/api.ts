import {
  surfaceApiErrorSchema,
  surfaceOrderApiErrorSchema,
  worktreeEnvironmentFocusApiErrorSchema,
} from '../api/errors.js';
import type { ApiEndpoint } from '../api/types.js';
import {
  agentSessionRouteParamsSchema,
  createPaneOutputSchema,
  createSurfaceInputSchema,
  createSurfaceOutputSchema,
  deletePaneOutputSchema,
  deleteSurfaceOutputSchema,
  moveSurfaceOrderInputSchema,
  moveSurfaceOrderOutputSchema,
  paneSessionClaimInputSchema,
  paneSessionClaimOutputSchema,
  paneSessionCreateInputSchema,
  ptyWebSocketInputMessageSchema,
  ptyWebSocketOutputMessageSchema,
  renameSurfaceInputSchema,
  renameSurfaceOutputSchema,
  requestSurfaceFocusInputSchema,
  requestSurfaceFocusOutputSchema,
  setSplitWeightsInputSchema,
  setSplitWeightsOutputSchema,
  setWorktreeEnvironmentFocusInputSchema,
  splitPaneInputSchema,
  startPaneInputSchema,
  surfaceDetailSchema,
  surfacePaneRouteParamsSchema,
  surfaceRouteParamsSchema,
  terminalSessionRouteParamsSchema,
  worktreeEnvironmentFocusOutputSchema,
  worktreeEnvironmentFocusRouteParamsSchema,
  worktreeSurfaceRouteParamsSchema,
} from './types.js';

export const agentSessionPtyWebSocketEndpoint = {
  id: 'agentSessions.attachPty',
  path: '/agent-sessions/:agentSessionId/attach',
  params: agentSessionRouteParamsSchema,
  clientMessages: ptyWebSocketInputMessageSchema,
  serverMessages: ptyWebSocketOutputMessageSchema,
} as const;

export const terminalSessionPtyWebSocketEndpoint = {
  id: 'terminalSessions.attachPty',
  path: '/terminal-sessions/:terminalSessionId/attach',
  params: terminalSessionRouteParamsSchema,
  clientMessages: ptyWebSocketInputMessageSchema,
  serverMessages: ptyWebSocketOutputMessageSchema,
} as const;

export const surfacesEndpoints = {
  get: {
    id: 'surfaces.get',
    method: 'GET',
    path: '/surfaces/:surfaceId',
    params: surfaceRouteParamsSchema,
    output: surfaceDetailSchema,
    errors: surfaceApiErrorSchema,
  },
  rename: {
    id: 'surfaces.rename',
    method: 'PUT',
    path: '/surfaces/:surfaceId/title',
    params: surfaceRouteParamsSchema,
    body: renameSurfaceInputSchema,
    output: renameSurfaceOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  delete: {
    id: 'surfaces.delete',
    method: 'DELETE',
    path: '/surfaces/:surfaceId',
    params: surfaceRouteParamsSchema,
    output: deleteSurfaceOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  deletePane: {
    id: 'surfaces.deletePane',
    method: 'DELETE',
    path: '/surfaces/:surfaceId/panes/:paneId',
    params: surfacePaneRouteParamsSchema,
    output: deletePaneOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  setWorktreeEnvironmentFocus: {
    id: 'worktrees.setEnvironmentFocus',
    method: 'PUT',
    path: '/worktrees/:worktreeId/environment-focus',
    params: worktreeEnvironmentFocusRouteParamsSchema,
    body: setWorktreeEnvironmentFocusInputSchema,
    output: worktreeEnvironmentFocusOutputSchema,
    errors: worktreeEnvironmentFocusApiErrorSchema,
  },
  createSurface: {
    id: 'worktrees.createSurface',
    method: 'POST',
    path: '/worktrees/:worktreeId/surfaces',
    params: worktreeEnvironmentFocusRouteParamsSchema,
    body: createSurfaceInputSchema,
    output: createSurfaceOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  splitPane: {
    id: 'worktrees.splitPane',
    method: 'POST',
    path: '/worktrees/:worktreeId/pane-splits',
    params: worktreeEnvironmentFocusRouteParamsSchema,
    body: splitPaneInputSchema,
    output: createPaneOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  startPane: {
    id: 'surfaces.startPane',
    method: 'POST',
    path: '/surfaces/:surfaceId/panes',
    params: surfaceRouteParamsSchema,
    body: startPaneInputSchema,
    output: createPaneOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  setSplitWeights: {
    id: 'surfaces.setSplitWeights',
    method: 'PUT',
    path: '/surfaces/:surfaceId/layout/weights',
    params: surfaceRouteParamsSchema,
    body: setSplitWeightsInputSchema,
    output: setSplitWeightsOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  createPaneSession: {
    id: 'worktrees.createPaneSession',
    method: 'POST',
    path: '/worktrees/:worktreeId/pane-sessions',
    params: worktreeEnvironmentFocusRouteParamsSchema,
    body: paneSessionCreateInputSchema,
    output: paneSessionClaimOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  claimPaneSession: {
    id: 'worktrees.claimPaneSession',
    method: 'POST',
    path: '/worktrees/:worktreeId/pane-session-claims',
    params: worktreeEnvironmentFocusRouteParamsSchema,
    body: paneSessionClaimInputSchema,
    output: paneSessionClaimOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  /**
   * Asks every open Isagi app window to select the surface's worktree and focus the surface (and
   * the pane, when given). Changes nothing when no window is open.
   */
  requestFocus: {
    id: 'surfaces.requestFocus',
    method: 'POST',
    path: '/surfaces/:surfaceId/focus-requests',
    params: surfaceRouteParamsSchema,
    body: requestSurfaceFocusInputSchema,
    output: requestSurfaceFocusOutputSchema,
    errors: surfaceApiErrorSchema,
  },
  moveOrder: {
    id: 'surfaces.moveOrder',
    method: 'PUT',
    path: '/worktrees/:worktreeId/surfaces/:surfaceId/order',
    params: worktreeSurfaceRouteParamsSchema,
    body: moveSurfaceOrderInputSchema,
    output: moveSurfaceOrderOutputSchema,
    errors: surfaceOrderApiErrorSchema,
  },
} as const satisfies {
  readonly get: ApiEndpoint<
    undefined,
    typeof surfaceDetailSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly rename: ApiEndpoint<
    typeof renameSurfaceInputSchema,
    typeof renameSurfaceOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly delete: ApiEndpoint<
    undefined,
    typeof deleteSurfaceOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly deletePane: ApiEndpoint<
    undefined,
    typeof deletePaneOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfacePaneRouteParamsSchema
  >;
  readonly setWorktreeEnvironmentFocus: ApiEndpoint<
    typeof setWorktreeEnvironmentFocusInputSchema,
    typeof worktreeEnvironmentFocusOutputSchema,
    typeof worktreeEnvironmentFocusApiErrorSchema,
    typeof worktreeEnvironmentFocusRouteParamsSchema
  >;
  readonly createSurface: ApiEndpoint<
    typeof createSurfaceInputSchema,
    typeof createSurfaceOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof worktreeEnvironmentFocusRouteParamsSchema
  >;
  readonly splitPane: ApiEndpoint<
    typeof splitPaneInputSchema,
    typeof createPaneOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof worktreeEnvironmentFocusRouteParamsSchema
  >;
  readonly startPane: ApiEndpoint<
    typeof startPaneInputSchema,
    typeof createPaneOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly setSplitWeights: ApiEndpoint<
    typeof setSplitWeightsInputSchema,
    typeof setSplitWeightsOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly createPaneSession: ApiEndpoint<
    typeof paneSessionCreateInputSchema,
    typeof paneSessionClaimOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof worktreeEnvironmentFocusRouteParamsSchema
  >;
  readonly claimPaneSession: ApiEndpoint<
    typeof paneSessionClaimInputSchema,
    typeof paneSessionClaimOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof worktreeEnvironmentFocusRouteParamsSchema
  >;
  readonly requestFocus: ApiEndpoint<
    typeof requestSurfaceFocusInputSchema,
    typeof requestSurfaceFocusOutputSchema,
    typeof surfaceApiErrorSchema,
    typeof surfaceRouteParamsSchema
  >;
  readonly moveOrder: ApiEndpoint<
    typeof moveSurfaceOrderInputSchema,
    typeof moveSurfaceOrderOutputSchema,
    typeof surfaceOrderApiErrorSchema,
    typeof worktreeSurfaceRouteParamsSchema
  >;
};
