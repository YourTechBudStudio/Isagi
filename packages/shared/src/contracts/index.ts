import { agentSessionsEndpoints } from './agent-sessions/api.js';
import { authEndpoints } from './auth/api.js';
import { browserEndpoints } from './browser/api.js';
import { clientSettingsEndpoints } from './client-settings/api.js';
import { commandsEndpoints } from './commands/api.js';
import { configEndpoints } from './config/api.js';
import { controlPlaneEndpoints } from './control-plane/api.js';
import { editorEndpoints } from './editor/api.js';
import { guiEndpoints } from './gui/api.js';
import { healthEndpoint } from './health/api.js';
import { pathsEndpoints } from './paths/api.js';
import { projectsEndpoints } from './projects/api.js';
import { quotasEndpoints } from './quotas/api.js';
import { runtimeEventsWebSocketEndpoint } from './runtime-events/api.js';
import { surfacesEndpoints } from './surfaces/api.js';
import { toolsEndpoints } from './tools/api.js';
import { workflowsEndpoints } from './workflows/api.js';
import { workspaceEndpoints } from './workspace/api.js';
import { worktreesEndpoints } from './worktrees/api.js';

/**
 * Annotated with `typeof` references rather than inferred, so the emitted declaration names each
 * collection instead of inlining every endpoint's schemas, which exceeds the compiler's limit.
 */
export interface ApiEndpoints {
  readonly agentSessions: typeof agentSessionsEndpoints;
  readonly auth: typeof authEndpoints;
  readonly browser: typeof browserEndpoints;
  readonly commands: typeof commandsEndpoints;
  readonly clientSettings: typeof clientSettingsEndpoints;
  readonly config: typeof configEndpoints;
  readonly controlPlane: typeof controlPlaneEndpoints;
  readonly editor: typeof editorEndpoints;
  readonly gui: typeof guiEndpoints;
  readonly health: typeof healthEndpoint;
  readonly quotas: typeof quotasEndpoints;
  readonly workspace: typeof workspaceEndpoints;
  readonly projects: typeof projectsEndpoints;
  readonly runtimeEvents: typeof runtimeEventsWebSocketEndpoint;
  readonly worktrees: typeof worktreesEndpoints;
  readonly surfaces: typeof surfacesEndpoints;
  readonly tools: typeof toolsEndpoints;
  readonly workflows: typeof workflowsEndpoints;
  readonly paths: typeof pathsEndpoints;
}

export const apiEndpoints: ApiEndpoints = {
  agentSessions: agentSessionsEndpoints,
  auth: authEndpoints,
  browser: browserEndpoints,
  commands: commandsEndpoints,
  clientSettings: clientSettingsEndpoints,
  config: configEndpoints,
  controlPlane: controlPlaneEndpoints,
  editor: editorEndpoints,
  gui: guiEndpoints,
  health: healthEndpoint,
  quotas: quotasEndpoints,
  workspace: workspaceEndpoints,
  projects: projectsEndpoints,
  runtimeEvents: runtimeEventsWebSocketEndpoint,
  worktrees: worktreesEndpoints,
  surfaces: surfacesEndpoints,
  tools: toolsEndpoints,
  workflows: workflowsEndpoints,
  paths: pathsEndpoints,
};

export {
  agentBusyErrorSchema,
  agentBusyReasonSchema,
  agentConversationUnavailableReasonSchema,
  agentInVoiceModeErrorSchema,
  agentInputWriteFailedErrorSchema,
  agentInteractionChangedErrorSchema,
  agentInteractionModeApiErrorSchema,
  agentNotReadyErrorSchema,
  agentNotReadyReasonSchema,
  agentNotRunningErrorSchema,
  agentNotRunningReasonSchema,
  agentSessionActivityApiErrorSchema,
  agentSessionActivityUnavailableErrorSchema,
  agentSessionConversationApiErrorSchema,
  agentSessionDeletingErrorSchema,
  agentSessionMetadataUnusableErrorSchema,
  agentSessionNotFoundErrorSchema,
  agentSessionStatusApiErrorSchema,
  listAgentSessionsApiErrorSchema,
  agentSessionsEndpoints,
  agentTerminalStopFailedErrorSchema,
  conversationUnavailableErrorSchema,
  fluidcastSessionUnreadableErrorSchema,
  fluidcastStartFailedErrorSchema,
  fluidcastUnavailableErrorSchema,
  interruptAgentSessionApiErrorSchema,
  invalidPromptInputErrorSchema,
  invalidPromptInputReasonSchema,
  sendAgentPromptApiErrorSchema,
} from './agent-sessions/api.js';
export type {
  AgentBusyError,
  AgentBusyReason,
  AgentConversationUnavailableReason,
  AgentInVoiceModeError,
  AgentInputWriteFailedError,
  AgentInteractionModeApiError,
  AgentNotReadyError,
  AgentNotReadyReason,
  AgentNotRunningError,
  AgentNotRunningReason,
  AgentSessionConversationApiError,
  AgentSessionStatusApiError,
  ListAgentSessionsApiError,
  ConversationUnavailableError,
  InterruptAgentSessionApiError,
  InvalidPromptInputError,
  InvalidPromptInputReason,
  SendAgentPromptApiError,
} from './agent-sessions/api.js';
export {
  agentBlockedKindSchema,
  agentConversationMessageSchema,
  agentConversationRoleSchema,
  agentLatestTurnSchema,
  agentPromptModifierSchema,
  agentPromptReadyTimeoutDefaultMs,
  agentPromptReadyTimeoutMaxMs,
  agentSessionActivitySchema,
  agentSessionConversationOutputSchema,
  agentSessionConversationQuerySchema,
  agentSessionStatusOutputSchema,
  agentSessionControllerModeSchema,
  agentSessionSummarySchema,
  listAgentSessionsQuerySchema,
  listAgentSessionsOutputSchema,
  agentSessionStatusQuerySchema,
  agentSessionTurnSchema,
  agentTurnEndSchema,
  agentTurnFailedReasonSchema,
  interruptAgentSessionOutputSchema,
  sendAgentPromptInputSchema,
  sendAgentPromptOutputSchema,
} from './agent-sessions/control.js';
export type {
  AgentBlockedKind,
  AgentConversationMessage,
  AgentConversationRole,
  AgentLatestTurn,
  AgentPromptModifier,
  AgentSessionActivity,
  AgentSessionConversationOutput,
  AgentSessionConversationQuery,
  AgentSessionStatusOutput,
  AgentSessionControllerMode,
  AgentSessionSummary,
  ListAgentSessionsQuery,
  ListAgentSessionsOutput,
  AgentSessionStatusQuery,
  AgentSessionTurn,
  AgentTurnEnd,
  AgentTurnFailedReason,
  InterruptAgentSessionOutput,
  SendAgentPromptInput,
  SendAgentPromptOutput,
} from './agent-sessions/control.js';
export {
  agentSessionActivityOutputSchema,
  agentSessionInteractionModeSchema,
  agentSessionInteractionOriginSchema,
  fluidcastHandoffFailureSchema,
  fluidcastSessionUnreadableReasonSchema,
  fluidcastStartFailedReasonSchema,
  setAgentSessionInteractionModeInputSchema,
  setAgentSessionInteractionModeOutputSchema,
} from './agent-sessions/types.js';
export type {
  AgentSessionActivityOutput,
  AgentSessionInteractionMode,
  AgentSessionInteractionOrigin,
  FluidcastHandoffFailure,
  SetAgentSessionInteractionModeInput,
  SetAgentSessionInteractionModeOutput,
} from './agent-sessions/types.js';

export { authEndpoints, authLoginApiErrorSchema } from './auth/api.js';
export {
  authLoginFailedErrorSchema,
  authLoginInputSchema,
  authSessionOutputSchema,
} from './auth/types.js';
export type { AuthLoginFailedError, AuthLoginInput, AuthSessionOutput } from './auth/types.js';
export {
  clientSettingsEndpoints,
  clientSettingsInvalidErrorSchema,
  runtimeConfigWriteFailedErrorSchema,
  updateClientSettingsApiErrorSchema,
} from './client-settings/api.js';
export type {
  ClientSettingsInvalidError,
  RuntimeConfigWriteFailedError,
  UpdateClientSettingsApiError,
} from './client-settings/api.js';
export {
  appearanceSettingsDefaults,
  appearanceSettingsSchema,
  appearanceThemeSchema,
  chatSettingsDefaults,
  chatSettingsSchema,
  chatVerbositySchema,
  clientSettingsOutputSchema,
  terminalCacheSettingsSchema,
  terminalPalette,
  terminalSettingsBounds,
  terminalSettingsDefaults,
  terminalSettingsSchema,
  updateClientSettingsInputSchema,
} from './client-settings/types.js';
export type {
  AppearanceSettings,
  AppearanceTheme,
  ChatSettings,
  ChatVerbosity,
  ClientSettingsOutput,
  TerminalCacheSettings,
  TerminalPaletteEntry,
  TerminalSettings,
  UpdateClientSettingsInput,
} from './client-settings/types.js';

export * from './gui/index.js';
export * from './quotas/index.js';

export {
  configEndpoints,
  configPatchInvalidErrorSchema,
  patchConfigErrorSchema,
} from './config/api.js';
export type { ConfigPatchInvalidError, PatchConfigError } from './config/api.js';
export {
  patchConfigHarnessEntrySchema,
  patchConfigHarnessesSchema,
  patchConfigInputSchema,
  patchConfigOutputSchema,
} from './config/types.js';
export type {
  PatchConfigHarnessEntry,
  PatchConfigHarnesses,
  PatchConfigInput,
  PatchConfigOutput,
} from './config/types.js';

export { controlPlaneEndpoints, controlPlaneErrorSchema } from './control-plane/api.js';
export * from './control-plane/types.js';

export {
  apiBaseErrorResponseSchema,
  apiBasePath,
  apiErrorBaseSchema,
  apiErrorResponseSchema,
  apiInfrastructureErrorCodeSchema,
  apiInfrastructureErrorSchema,
  apiSuccessResponseSchema,
  responseMetaSchema,
} from './api/responses.js';

export {
  DESKTOP_UPDATE_PROTOCOL_VERSION,
  desktopUpdateFailureCodeSchema,
  desktopUpdateIntentSchema,
  desktopUpdateSnapshotSchema,
} from './desktop-update/types.js';
export type {
  DesktopUpdateFailureCode,
  DesktopUpdateIntent,
  DesktopUpdateSnapshot,
} from './desktop-update/types.js';
export type {
  ApiError,
  ApiErrorResponse,
  ApiInfrastructureError,
  ApiInfrastructureErrorCode,
  ApiSuccessResponse,
  ResponseMeta,
} from './api/responses.js';

export type {
  AnyApiBinaryUploadEndpoint,
  AnyApiContentEndpoint,
  AnyApiEndpoint,
  AnyApiEventStreamEndpoint,
  WireSchema,
  ApiBinaryUploadEndpoint,
  ApiBinaryUploadEndpointError,
  ApiBinaryUploadEndpointOutput,
  ApiBinaryUploadEndpointParams,
  ApiBinaryUploadEndpointQuery,
  ApiContentEndpoint,
  ApiContentEndpointError,
  ApiContentEndpointParams,
  ApiContentEndpointQuery,
  ApiEventStreamEndpoint,
  ApiEventStreamEndpointError,
  ApiEventStreamEndpointParams,
  ApiEndpoint,
  ApiEndpointBody,
  ApiEndpointError,
  ApiEndpointOutput,
  ApiEndpointParams,
  ApiEndpointQuery,
  ApiEndpointRequestArgs,
  ApiMethod,
} from './api/types.js';

export { HOST_RUNTIME_STATUS_PROTOCOL_VERSION } from './host-runtime/types.js';
export type {
  HostRuntimeDiagnostic,
  HostRuntimeFailureReason,
  HostRuntimeStatusSnapshot,
} from './host-runtime/types.js';

export {
  gitCommandFailedErrorSchema,
  projectApiErrorSchema,
  projectDeleteApiErrorSchema,
  projectDeleteRejectedErrorSchema,
  projectDeleteRejectionReasonSchema,
  projectOperationRejectedErrorSchema,
  projectOperationRejectionReasonSchema,
  projectOrderApiErrorSchema,
  projectOrderRejectedErrorSchema,
  projectOrderRejectionReasonSchema,
  projectPathRejectedErrorSchema,
  projectPathRejectionReasonSchema,
  projectRelocateApiErrorSchema,
  projectRelocationRejectedErrorSchema,
  projectRelocationRejectionReasonSchema,
  runtimeDataDirectoryFailedErrorSchema,
  runtimeDatabaseFailedErrorSchema,
  runtimeStateFileFailedErrorSchema,
  sessionLaunchApiErrorSchema,
  sessionLaunchRejectedErrorSchema,
  sessionLaunchRejectionReasonSchema,
  surfaceApiErrorSchema,
  surfaceOrderApiErrorSchema,
  surfaceOrderRejectedErrorSchema,
  surfaceOrderRejectionReasonSchema,
  editorApiErrorSchema,
  editorDiagnosticsUnavailableErrorSchema,
  editorProxyUnavailableErrorSchema,
  editorLaunchFailedErrorSchema,
  editorRejectedErrorSchema,
  editorRejectionReasonSchema,
  toolRejectedErrorSchema,
  toolRejectionReasonSchema,
  toolsApiErrorSchema,
  browserApiErrorSchema,
  browserHostSetupReasonSchema,
  browserHostSetupRequiredErrorSchema,
  browserLaunchFailedErrorSchema,
  browserLaunchFailureReasonSchema,
  browserRejectedErrorSchema,
  browserRejectionReasonSchema,
  browserUploadTooLargeErrorSchema,
  surfaceRejectedErrorSchema,
  surfaceRejectionReasonSchema,
  workspaceActiveContextApiErrorSchema,
  workspaceActiveContextRejectedErrorSchema,
  workspaceActiveContextRejectionReasonSchema,
  workspaceGetApiErrorSchema,
  workspaceReconcileApiErrorSchema,
  workspaceReconcileRejectedErrorSchema,
  workspaceReconcileRejectionReasonSchema,
  worktreeEnvironmentFocusApiErrorSchema,
  worktreeEnvironmentFocusRejectedErrorSchema,
  worktreeEnvironmentFocusRejectionReasonSchema,
  worktreeBranchListApiErrorSchema,
  worktreeBranchListRejectedErrorSchema,
  worktreeCommandsApiErrorSchema,
  worktreeCommandsRejectedErrorSchema,
  worktreeCommandsRejectionReasonSchema,
  workflowApiErrorSchema,
  workflowRejectedErrorSchema,
  workflowRejectionReasonSchema,
  worktreeDeleteApiErrorSchema,
  worktreeDeleteRejectedErrorSchema,
  worktreeDeleteRejectionReasonSchema,
  worktreeOpenApiErrorSchema,
  worktreeOpenRejectedErrorSchema,
  worktreeOperationRejectionReasonSchema,
  worktreeOrderApiErrorSchema,
  worktreeOrderRejectedErrorSchema,
  worktreeOrderRejectionReasonSchema,
  worktreeSetupApiErrorSchema,
  worktreeSetupRejectedErrorSchema,
  worktreeSetupRejectionReasonSchema,
} from './api/errors.js';
export type {
  ProjectPathRejectedError,
  ProjectPathRejectionReason,
  ProjectDeleteRejectedError,
  ProjectDeleteRejectionReason,
  ProjectOperationRejectedError,
  ProjectOperationRejectionReason,
  ProjectOrderRejectedError,
  ProjectOrderRejectionReason,
  ProjectRelocationRejectedError,
  ProjectRelocationRejectionReason,
  SessionLaunchRejectedError,
  SessionLaunchRejectionReason,
  SurfaceOrderRejectedError,
  SurfaceOrderRejectionReason,
  EditorDiagnosticsUnavailableError,
  EditorProxyUnavailableError,
  EditorLaunchFailedError,
  EditorRejectedError,
  EditorRejectionReason,
  ToolRejectedError,
  ToolRejectionReason,
  BrowserHostSetupReason,
  BrowserHostSetupRequiredError,
  BrowserLaunchFailedError,
  BrowserLaunchFailureReason,
  BrowserRejectedError,
  BrowserRejectionReason,
  BrowserUploadTooLargeError,
  SurfaceRejectedError,
  SurfaceRejectionReason,
  WorktreeCommandsRejectedError,
  WorktreeCommandsRejectionReason,
  WorkflowRejectionData,
  WorkflowRejectionReason,
  WorkspaceActiveContextRejectedError,
  WorkspaceActiveContextRejectionReason,
  WorkspaceReconcileRejectedError,
  WorkspaceReconcileRejectionReason,
  WorktreeEnvironmentFocusRejectedError,
  WorktreeEnvironmentFocusRejectionReason,
  WorktreeBranchListRejectedError,
  WorktreeDeleteRejectedError,
  WorktreeDeleteRejectionReason,
  WorktreeOpenRejectedError,
  WorktreeOperationRejectionReason,
  WorktreeOrderRejectedError,
  WorktreeOrderRejectionReason,
  WorktreeSetupRejectedError,
  WorktreeSetupRejectionReason,
} from './api/errors.js';

export { commandLogStreamWebSocketEndpoint, commandsEndpoints } from './commands/api.js';
export {
  commandConfigDiagnosticSchema,
  commandActionOutputSchema,
  commandLogMetadataLatestRunSchema,
  commandLogMetadataOutputSchema,
  commandLogsDefaultTail,
  commandLogsOutputSchema,
  commandLogsTailMaximum,
  commandLogStreamErrorCodeSchema,
  commandLogStreamErrorMessageSchema,
  commandLogStreamOutputMessageSchema,
  commandLogStreamStateMessageSchema,
  commandPortSchema,
  commandPortUrlSchema,
  commandRunDiagnosticReasonSchema,
  commandRunDiagnosticSchema,
  commandRunStatusSchema,
  commandStatusSchema,
  commandSummarySchema,
  worktreeCommandActionInputSchema,
  worktreeCommandLogsQuerySchema,
  worktreeCommandQuerySchema,
  worktreeCommandsOutputSchema,
  worktreeCommandsRouteParamsSchema,
} from './commands/types.js';
export type {
  CommandActionOutput,
  CommandConfigDiagnostic,
  CommandLogMetadataLatestRun,
  CommandLogMetadataOutput,
  CommandLogsOutput,
  CommandLogStreamErrorCode,
  CommandLogStreamOutputMessage,
  CommandLogStreamStateMessage,
  CommandPort,
  CommandPortUrl,
  CommandRunDiagnostic,
  CommandRunDiagnosticReason,
  CommandRunStatus,
  CommandStatus,
  CommandSummary,
  WorktreeCommandActionInput,
  WorktreeCommandLogsQuery,
  WorktreeCommandQuery,
  WorktreeCommandsOutput,
  WorktreeCommandsRouteParams,
} from './commands/types.js';

export { healthEndpoint } from './health/api.js';
export { healthOutputSchema } from './health/types.js';
export type { HealthOutput } from './health/types.js';

export {
  isoTimestampSchema,
  nonEmptyString,
  nonNegativeInteger,
  positiveInteger,
  queryTextSchema,
} from './scalars.js';

// The workflow surface is grouped into focused modules behind one barrel, so this index does not
// have to enumerate every schema and DTO as the read model grows.
export * from './workflows/types.js';
export { workflowContentEndpoints, workflowsEndpoints } from './workflows/api.js';

export {
  fluidcastContentEndpoints,
  fluidcastEndpoints,
  fluidcastEventStreamEndpoints,
} from './fluidcast/api.js';
export * from './fluidcast/types.js';

export { pathsEndpoints } from './paths/api.js';
export {
  pathSuggestInputSchema,
  pathSuggestOutputSchema,
  pathSuggestionSchema,
} from './paths/types.js';
export type { PathSuggestInput, PathSuggestOutput, PathSuggestion } from './paths/types.js';

export {
  ptyStreamErrorCodeSchema,
  ptyStreamErrorMessageSchema,
  ptyStreamKnownErrorCodeSchema,
  ptyStreamExitMessageSchema,
  ptyStreamOutputMessageSchema,
  ptyStreamOutputMessageSetSchema,
  ptyStreamReplayEndMessageSchema,
  ptyStreamReplayStartMessageSchema,
  ptyStreamTransportErrorCodeSchema,
} from './pty-stream/types.js';
export type {
  PtyStreamErrorCode,
  PtyStreamErrorMessage,
  PtyStreamExitMessage,
  PtyStreamOutputMessage,
  PtyStreamOutputMessageSet,
  PtyStreamReplayEndMessage,
  PtyStreamReplayStartMessage,
} from './pty-stream/types.js';

export { projectsEndpoints } from './projects/api.js';
export {
  addProjectInputSchema,
  addProjectOutputSchema,
  deleteProjectOutputSchema,
  moveProjectOrderInputSchema,
  moveProjectOrderOutputSchema,
  projectRouteParamsSchema,
  relocateProjectInputSchema,
  relocateProjectOutputSchema,
} from './projects/types.js';
export type {
  AddProjectInput,
  AddProjectOutput,
  DeleteProjectOutput,
  MoveProjectOrderInput,
  MoveProjectOrderOutput,
  ProjectRouteParams,
  RelocateProjectInput,
  RelocateProjectOutput,
} from './projects/types.js';
export { runtimeEventsWebSocketEndpoint } from './runtime-events/api.js';
export {
  attentionSnapshotEventSchema,
  attentionSourceChangedEventSchema,
  attentionSourceIdentitySchema,
  attentionSourceRemovedEventSchema,
  attentionSourceSchema,
  attentionStateSchema,
  commandChangedEventSchema,
  durableSessionDeletedEventSchema,
  editorContextChangedEventSchema,
  browserSessionChangedEventSchema,
  workflowRunChangedEventSchema,
  workflowRunEventSchema,
  workflowRunSnapshotEventSchema,
  terminalAttentionStateSchema,
  agentSessionChangedEventSchema,
  runtimeEventBaseSchema,
  runtimeEventInputMessageSchema,
  runtimeEventInputTypeSchema,
  runtimeEventSchema,
  runtimeEventTypeSchema,
  surfaceChangedEventSchema,
  terminalSessionChangedEventSchema,
  workspaceChangedEventSchema,
  focusRequestedEventSchema,
  quotasChangedEventSchema,
  clientSettingsChangedEventSchema,
} from './runtime-events/types.js';
export type {
  AgentSessionChangedEvent,
  CommandChangedEvent,
  AttentionSnapshotEvent,
  AttentionSource,
  AttentionSourceChangedEvent,
  AttentionSourceIdentity,
  AttentionSourceRemovedEvent,
  AttentionState,
  DurableSessionDeletedEvent,
  EditorContextChangedEvent,
  BrowserSessionChangedEvent,
  TerminalAttentionState,
  RuntimeEvent,
  RuntimeEventBase,
  RuntimeEventInputMessage,
  RuntimeEventInputType,
  RuntimeEventType,
  SurfaceChangedEvent,
  TerminalSessionChangedEvent,
  WorkflowRunChangedEvent,
  WorkflowRunEvent,
  WorkflowRunSnapshotEvent,
  WorkspaceChangedEvent,
  FocusRequestedEvent,
  QuotasChangedEvent,
  ClientSettingsChangedEvent,
} from './runtime-events/types.js';
export { toolsEndpoints } from './tools/api.js';
export {
  toolIdSchema,
  toolIds,
  toolProvisioningFailureReasonSchema,
  toolRouteParamsSchema,
  toolStateSchema,
  toolsStateSchema,
} from './tools/types.js';
export type {
  ToolId,
  ToolProvisioningFailureReason,
  ToolRouteParams,
  ToolState,
  ToolsState,
} from './tools/types.js';
export {
  browserEndpoints,
  browserOpenPlacementSchema,
  openBrowserInputSchema,
} from './browser/api.js';
export type { BrowserOpenPlacement, OpenBrowserInput } from './browser/api.js';
export {
  browserDevicePresetIdSchema,
  browserFailureReasonSchema,
  browserNavigationResultSchema,
  browserOrientationSchema,
  browserRuntimeStatusSchema,
  browserSessionFactsSchema,
  browserSessionMetadataSchema,
  browserTargetIdSchema,
  browserTargetRouteParamsSchema,
  browserViewportStateSchema,
  navigateBrowserInputSchema,
  navigateBrowserOutputSchema,
  openBrowserOutputSchema,
  reloadBrowserInputSchema,
  reloadBrowserOutputSchema,
  restartBrowserOutputSchema,
} from './browser/types.js';
export type {
  BrowserDevicePresetId,
  BrowserFailureReason,
  BrowserNavigationResult,
  BrowserOrientation,
  BrowserRuntimeStatus,
  BrowserSessionFacts,
  BrowserSessionMetadata,
  BrowserTargetId,
  BrowserTargetRouteParams,
  BrowserViewportState,
  NavigateBrowserInput,
  NavigateBrowserOutput,
  OpenBrowserOutput,
  ReloadBrowserInput,
  ReloadBrowserOutput,
  RestartBrowserOutput,
} from './browser/types.js';
export { editorEndpoints } from './editor/api.js';
export {
  editorAttemptFailureReasonSchema,
  editorAttemptSchema,
  editorContextFactsSchema,
  editorContextMetadataSchema,
  editorContextRouteParamsSchema,
  editorDiagnosticsOutputSchema,
  editorDiagnosticsQuerySchema,
  editorEndpointSchema,
  editorProcessDiagnosticSchema,
  editorWorkbenchReadinessSchema,
  ensureEditorRuntimeInputSchema,
  ensureEditorRuntimeOutputSchema,
  openEditorInputSchema,
  openEditorOutputSchema,
  openEditorRouteParamsSchema,
} from './editor/types.js';
export type {
  EditorAttempt,
  EditorAttemptFailureReason,
  EditorContextFacts,
  EditorContextMetadata,
  EditorContextRouteParams,
  EditorDiagnosticsOutput,
  EditorDiagnosticsQuery,
  EditorEndpoint,
  EditorProcessDiagnostic,
  EditorWorkbenchReadiness,
  EnsureEditorRuntimeInput,
  EnsureEditorRuntimeOutput,
  OpenEditorInput,
  OpenEditorOutput,
  OpenEditorRouteParams,
} from './editor/types.js';
export { sessionStatusSchema } from './processes/types.js';
export type { SessionStatus } from './processes/types.js';
export {
  agentSessionPtyWebSocketEndpoint,
  surfacesEndpoints,
  terminalSessionPtyWebSocketEndpoint,
} from './surfaces/api.js';
export {
  agentHarnesses,
  agentHarnessSchema,
  agentSessionInteractionSchema,
  agentSessionMetadataSchema,
  agentSessionRecoveryActionSchema,
  agentSessionRouteParamsSchema,
  agentSessionSdkFaultSchema,
  agentSessionStatusReasonSchema,
  composerOptionIdSchema,
  composerOptionKeySchema,
  createPaneOutputSchema,
  createSurfaceInputSchema,
  createSurfaceOutputSchema,
  deleteSurfaceOutputSchema,
  deletePaneOutputSchema,
  harnessInterfaceSchema,
  harnessLaunchBlockReasonSchema,
  moveSurfaceOrderInputSchema,
  moveSurfaceOrderOutputSchema,
  paneSessionKindSchema,
  paneSessionClaimInputSchema,
  paneSessionClaimOutputSchema,
  paneSessionCreateInputSchema,
  paneSessionSpecSchema,
  ptyProcessBackendSchema,
  ptyProcessLogModeSchema,
  ptyWebSocketErrorCodeSchema,
  ptyWebSocketErrorMessageSchema,
  ptyWebSocketInputMessageSchema,
  ptyWebSocketOutputMessageSchema,
  renameSurfaceInputSchema,
  renameSurfaceOutputSchema,
  requestSurfaceFocusInputSchema,
  requestSurfaceFocusOutputSchema,
  sessionDiagnosticCodeSchema,
  setSplitWeightsInputSchema,
  setSplitWeightsOutputSchema,
  setWorktreeEnvironmentFocusInputSchema,
  splitPaneDirectionSchema,
  splitPaneInputSchema,
  startPaneInputSchema,
  surfaceDetailSchema,
  surfaceLayoutAxisSchema,
  surfaceLayoutNodeSchema,
  surfaceLayoutSizingSchema,
  surfacePaneSchema,
  surfacePaneSessionSchema,
  surfacePaneRouteParamsSchema,
  surfaceRouteParamsSchema,
  terminalSessionMetadataSchema,
  terminalSessionRouteParamsSchema,
  terminalSessionStatusReasonSchema,
  worktreeEnvironmentFocusOutputSchema,
  worktreeEnvironmentFocusRouteParamsSchema,
  worktreeSurfaceRouteParamsSchema,
} from './surfaces/types.js';
export type {
  AgentHarness,
  AgentSessionInteraction,
  AgentSessionMetadata,
  AgentSessionRecoveryAction,
  AgentSessionRouteParams,
  AgentSessionSdkFault,
  AgentSessionStatusReason,
  ComposerOptionId,
  ComposerOptionKey,
  CreatePaneOutput,
  CreateSurfaceInput,
  CreateSurfaceOutput,
  DeleteSurfaceOutput,
  DeletePaneOutput,
  HarnessInterface,
  HarnessLaunchBlockReason,
  PaneSessionKind,
  PaneSessionClaimInput,
  PaneSessionClaimOutput,
  PaneSessionCreateInput,
  PaneSessionSpec,
  PtyProcessBackend,
  PtyProcessLogMode,
  PtyWebSocketErrorCode,
  PtyWebSocketInputMessage,
  PtyWebSocketOutputMessage,
  RenameSurfaceInput,
  RenameSurfaceOutput,
  RequestSurfaceFocusInput,
  RequestSurfaceFocusOutput,
  SessionDiagnosticCode,
  SetSplitWeightsInput,
  SetSplitWeightsOutput,
  SetWorktreeEnvironmentFocusInput,
  SplitPaneDirection,
  SplitPaneInput,
  StartPaneInput,
  SurfaceDetail,
  SurfaceLayoutLeaf,
  SurfaceLayoutNode,
  SurfaceLayoutSplit,
  SurfacePane,
  SurfacePaneRouteParams,
  SurfacePaneSession,
  SurfaceRouteParams,
  TerminalSessionMetadata,
  TerminalSessionRouteParams,
  TerminalSessionStatusReason,
  MoveSurfaceOrderInput,
  MoveSurfaceOrderOutput,
  WorktreeEnvironmentFocusOutput,
  WorktreeEnvironmentFocusRouteParams,
  WorktreeSurfaceRouteParams,
} from './surfaces/types.js';
export { workspaceEndpoints } from './workspace/api.js';
export {
  activeContextOutputSchema,
  activeContextPersistenceInputSchema,
  activeContextSchema,
  projectKindSchema,
  projectSchema,
  projectStatusSchema,
  reconcileWorkspaceInputSchema,
  reconcileWorkspaceOutputSchema,
  reconciliationFindingSchema,
  setActiveContextInputSchema,
  surfacePaneSummarySchema,
  surfaceSchema,
  workspaceSnapshotSchema,
  durablePtySessionKindSchema,
  durableSessionIdentitySchema,
  durableSessionInventorySchema,
  worktreeSchema,
} from './workspace/types.js';
export type {
  ActiveContext,
  ActiveContextOutput,
  ActiveContextPersistenceInput,
  Project,
  ProjectKind,
  ProjectStatus,
  ReconcileWorkspaceInput,
  ReconcileWorkspaceOutput,
  ReconciliationFinding,
  SetActiveContextInput,
  SetActiveContextOutput,
  SurfacePaneSummary,
  WorkspaceSurfaceMetadata,
  WorkspaceSnapshot,
  DurablePtySessionKind,
  DurableSessionIdentity,
  DurableSessionInventory,
  Worktree,
} from './workspace/types.js';

export { worktreesEndpoints } from './worktrees/api.js';
export {
  branchRemovalModeSchema,
  checkoutRemovalModeSchema,
  deleteWorktreeInputSchema,
  deleteWorktreeOutputSchema,
  deleteWorktreePreflightOutputSchema,
  listProjectBranchesOutputSchema,
  moveWorktreeOrderInputSchema,
  moveWorktreeOrderOutputSchema,
  openWorktreeInputSchema,
  openWorktreeOutputSchema,
  openWorktreeStatusSchema,
  projectWorktreeRouteParamsSchema,
  worktreeBranchRemovalSchema,
  worktreeBaseRefSchema,
  worktreeBranchSchema,
  worktreeDestinationIssueSchema,
  worktreeRouteParamsSchema,
  worktreeSetupHookTypeSchema,
  worktreeSetupLifecycleSchema,
  worktreeSetupPreflightOutputSchema,
  worktreeSetupPreflightStatusSchema,
  worktreeSetupResultSchema,
  worktreeSetupSummarySchema,
  worktreeSetupTrustInputSchema,
  worktreeSetupTrustOutputSchema,
} from './worktrees/types.js';
export type {
  BranchRemovalMode,
  CheckoutRemovalMode,
  DeleteWorktreeInput,
  DeleteWorktreeOutput,
  DeleteWorktreePreflightOutput,
  ListProjectBranchesOutput,
  MoveWorktreeOrderInput,
  MoveWorktreeOrderOutput,
  OpenWorktreeInput,
  OpenWorktreeOutput,
  OpenWorktreeStatus,
  ProjectWorktreeRouteParams,
  WorktreeBranchRemoval,
  WorktreeBaseRef,
  WorktreeBranch,
  WorktreeDestinationIssue,
  WorktreeRouteParams,
  WorktreeSetupHookType,
  WorktreeSetupLifecycle,
  WorktreeSetupPreflightOutput,
  WorktreeSetupPreflightStatus,
  WorktreeSetupResult,
  WorktreeSetupSummary,
  WorktreeSetupTrustInput,
  WorktreeSetupTrustOutput,
} from './worktrees/types.js';
