import { Context, Effect, Layer, Option, Schema, Stream } from 'effect';
import { HttpClient } from 'effect/http';

import {
  apiBasePath,
  apiEndpoints,
  apiErrorResponseSchema,
  apiSuccessResponseSchema,
  browserContentEndpoints,
  browserUploadEndpoint,
  browserUploadOutputSchema,
  fluidcastEndpoints,
  guiBinaryUploadEndpoints,
  guiContentEndpoints,
  guiEventStreamEndpoints,
  workflowContentEndpoints,
  agentSessionPtyWebSocketEndpoint,
  browserStreamWebSocketEndpoint,
  commandLogStreamWebSocketEndpoint,
  terminalSessionPtyWebSocketEndpoint,
  runtimeEventsWebSocketEndpoint,
  type AuthLoginInput,
  type AuthSessionOutput,
  type BrowserNavigationResult,
  type BrowserTargetId,
  type BrowserUploadOutput,
  type BrowserViewportState,
  type NavigateBrowserInput,
  type NavigateBrowserOutput,
  type CloseEphemeralBrowserOutput,
  type CreateEphemeralBrowserInput,
  type CreateEphemeralBrowserOutput,
  type OpenBrowserForUrlInput,
  type OpenBrowserForUrlOutput,
  type OpenBrowserInput,
  type OpenBrowserOutput,
  type PromoteBrowserInput,
  type ReleaseBrowserControlInput,
  type ReleaseBrowserControlOutput,
  type ReloadBrowserInput,
  type ReloadBrowserOutput,
  type RespondBrowserControlRequestInput,
  type RespondBrowserControlRequestOutput,
  type RestartBrowserOutput,
  type SetBrowserDevicePresetInput,
  type TakeBrowserControlOutput,
  type CompactGuiSessionInput,
  type CompactGuiSessionOutput,
  type SetAgentSessionInteractionModeInput,
  type SetAgentSessionInteractionModeOutput,
  type PatchConfigInput,
  type PatchConfigOutput,
  type ControlPlaneSnapshot,
  type EditorDiagnosticsOutput,
  type EnsureEditorRuntimeInput,
  type EnsureEditorRuntimeOutput,
  type OpenEditorInput,
  type OpenEditorOutput,
  type RefreshInventoryOutput,
  type ToolId,
  type ToolState,
  type CreatePaneOutput,
  type CreateSurfaceInput,
  type CreateSurfaceOutput,
  type DeleteWorktreeInput,
  type DeleteWorktreeOutput,
  type PaneSessionClaimInput,
  type PaneSessionClaimOutput,
  type PaneSessionCreateInput,
  type SetSplitWeightsInput,
  type SetSplitWeightsOutput,
  type SetWorktreeEnvironmentFocusInput,
  type SplitPaneInput,
  type StartPaneInput,
  type SurfaceDetail,
  type DeletePaneOutput,
  type DeleteSurfaceOutput,
  type RenameSurfaceOutput,
  type WorktreeEnvironmentFocusOutput,
  type ActiveContextOutput,
  type ActiveContextPersistenceInput,
  type AddProjectOutput,
  type DeleteProjectOutput,
  type ListProjectBranchesOutput,
  type MoveProjectOrderInput,
  type MoveProjectOrderOutput,
  type MoveSurfaceOrderInput,
  type MoveSurfaceOrderOutput,
  type MoveWorktreeOrderInput,
  type MoveWorktreeOrderOutput,
  type OpenWorktreeInput,
  type OpenWorktreeOutput,
  type DeleteWorktreePreflightOutput,
  type PathSuggestOutput,
  type WorktreeSetupPreflightOutput,
  type WorktreeSetupTrustInput,
  type WorktreeSetupTrustOutput,
  type ReconcileWorkspaceInput,
  type ReconcileWorkspaceOutput,
  type RelocateProjectOutput,
  type WorktreeCommandsOutput,
  type CommandActionOutput,
  type DeleteCommandOutput,
  type CommandLogMetadataOutput,
  type ClientSettingsOutput,
  type UpdateClientSettingsInput,
  type AttachmentRefWire,
  type OpenGuiArtifactInput,
  type OpenGuiArtifactOutput,
  type ProbeGuiArtifactsInput,
  type ProbeGuiArtifactsOutput,
  type ReadGuiArtifactInput,
  type ReadGuiArtifactOutput,
  type InteractionResponseWire,
  type ListResumableGuiSessionsOutput,
  type OpenGuiSessionInput,
  type OpenGuiSessionOutput,
  type PreviewGuiRewindInput,
  type PreviewGuiRewindOutput,
  type ResetGuiSessionInput,
  type QuotasSnapshotOutput,
  type RefreshQuotasInput,
  type ResumeGuiSessionInput,
  type ResumeGuiSessionOutput,
  type RewindGuiSessionInput,
  type RewindGuiSessionOutput,
  type SendGuiMessageInput,
  type SendGuiMessageOutput,
  type DeleteQueuedPromptOutput,
  type SendNextQueuedPromptOutput,
  type UpdateQueuedPromptInput,
  type UpdateQueuedPromptOutput,
  type UpdateGuiSettingsInput,
  type UpdateGuiSettingsOutput,
  type WorkflowAgentTranscriptOutput,
  type AdvanceWorkflowInput,
  type GetWorkflowExecutionOutput,
  type GetWorkflowRunOutput,
  type GetWorkflowStructureOutput,
  type ListWorkflowDescriptorsInput,
  type ListWorkflowDescriptorsOutput,
  type ListWorkflowEventsQuery,
  type ListWorkflowEventsOutput,
  type GetWorkflowCheckpointOutput,
  type ListWorkflowCheckpointsOutput,
  type ListWorkflowCheckpointsQuery,
  type ListWorkflowRunsQuery,
  type ListWorkflowRunsOutput,
  type StartWorkflowInput,
  type StartWorkflowOutput,
  type WorkflowRunControlOutput,
  type WorkspaceSnapshot,
  type DurableSessionInventory,
  type AnyApiContentEndpoint,
  type AnyApiEndpoint,
  type ApiEndpointRequestArgs,
} from '@isagi/shared/contracts';
import {
  contentEndpointUrl,
  interpolatePath,
  RuntimeClient as RuntimeHttpApi,
  RuntimeHttpClient,
  type ContentQuery,
  type RuntimeBinaryUploadError,
  type RuntimeContentEndpointError,
  type RuntimeEndpointError,
  type RuntimeEventStreamError,
} from '@isagi/shared/runtime-client';

import { signalAuthRequired } from '../auth/signal.js';
import { resolveRuntimeUrl, RuntimeUrlUnavailable } from './resolve.js';

/**
 * The web's one runtime `HttpClient`: the platform `fetch` client, plus the page's single 401
 * detector. Any runtime response with status 401 raises `signalAuthRequired()`. The runtime answers
 * 401 only for `auth_required` and a failed login, and the sign-in view is already signed out, so
 * the signal is idempotent there. Reading the status rather than the decoded body also covers
 * content and stream requests. `RuntimeApi` and the Fluidcast connection both provide it.
 */
export const authAwareRuntimeHttpClient: Layer.Layer<HttpClient.HttpClient> = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    return HttpClient.tap(client, (response) =>
      response.status === 401 ? Effect.sync(signalAuthRequired) : Effect.void,
    );
  }),
).pipe(Layer.provide(RuntimeHttpClient));

/** A typed endpoint call's failure: the runtime-client failures, or no runtime URL to call. */
export type RuntimeCallError<Endpoint> = RuntimeEndpointError<Endpoint> | RuntimeUrlUnavailable;
/** An event stream's failure: on opening or while it runs. */
export type RuntimeEventStreamCallError<Endpoint> =
  | RuntimeEventStreamError<Endpoint>
  | RuntimeUrlUnavailable;
/** A binary upload's failure. */
export type RuntimeUploadCallError<Endpoint> =
  | RuntimeBinaryUploadError<Endpoint>
  | RuntimeUrlUnavailable;
/** A content endpoint call's failure. */
export type RuntimeContentCallError<Endpoint> =
  | RuntimeContentEndpointError<Endpoint>
  | RuntimeUrlUnavailable;

/**
 * The web app's view of the runtime API: one method per endpoint the UI calls, plus the socket and
 * download URLs it opens. Every member resolves the runtime URL when it runs, so a desktop runtime
 * restarting on a new port is picked up by the next call.
 */
export interface RuntimeApiShape {
  /** How this page's requests are admitted; also the events loop's auth probe after a close. */
  readonly fetchAuthSession: () => Effect.Effect<
    AuthSessionOutput,
    RuntimeCallError<typeof apiEndpoints.auth.session>
  >;
  /** Checks the pair; on success the runtime sets this browser's session cookie. */
  readonly signIn: (
    input: AuthLoginInput,
  ) => Effect.Effect<null, RuntimeCallError<typeof apiEndpoints.auth.login>>;
  readonly fetchClientSettings: () => Effect.Effect<
    ClientSettingsOutput,
    RuntimeCallError<typeof apiEndpoints.clientSettings.get>
  >;
  /** Writes the live sections of `config.yaml`; the runtime broadcasts `client_settings_changed`. */
  readonly updateClientSettings: (
    input: UpdateClientSettingsInput,
  ) => Effect.Effect<
    ClientSettingsOutput,
    RuntimeCallError<typeof apiEndpoints.clientSettings.update>
  >;
  /** The last account-quota read per harness; a plain read that never probes. */
  readonly fetchQuotas: () => Effect.Effect<
    QuotasSnapshotOutput,
    RuntimeCallError<typeof apiEndpoints.quotas.get>
  >;
  /** Probes one harness (or every enabled one) now, zero-token, and returns the new reads. */
  readonly refreshQuotas: (
    input: RefreshQuotasInput,
  ) => Effect.Effect<QuotasSnapshotOutput, RuntimeCallError<typeof apiEndpoints.quotas.refresh>>;
  readonly fetchWorkspace: () => Effect.Effect<
    WorkspaceSnapshot,
    RuntimeCallError<typeof apiEndpoints.workspace.get>
  >;
  readonly fetchDurableSessions: () => Effect.Effect<
    DurableSessionInventory,
    RuntimeCallError<typeof apiEndpoints.workspace.durableSessions>
  >;
  readonly fetchWorktreeCommands: (
    worktreeId: number,
  ) => Effect.Effect<
    WorktreeCommandsOutput,
    RuntimeCallError<typeof apiEndpoints.commands.listForWorktree>
  >;
  readonly fetchCommandLogMetadata: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<
    CommandLogMetadataOutput,
    RuntimeCallError<typeof apiEndpoints.commands.logMetadata>
  >;
  readonly resolveCommandLogStreamWebSocketUrl: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly runCommand: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<CommandActionOutput, RuntimeCallError<typeof apiEndpoints.commands.run>>;
  readonly stopCommand: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<CommandActionOutput, RuntimeCallError<typeof apiEndpoints.commands.stop>>;
  readonly restartCommand: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<CommandActionOutput, RuntimeCallError<typeof apiEndpoints.commands.restart>>;
  readonly deleteCommand: (
    worktreeId: number,
    commandName: string,
  ) => Effect.Effect<DeleteCommandOutput, RuntimeCallError<typeof apiEndpoints.commands.delete>>;
  readonly fetchActiveContext: () => Effect.Effect<
    ActiveContextOutput,
    RuntimeCallError<typeof apiEndpoints.workspace.getActiveContext>
  >;
  readonly updateActiveContext: (
    input: ActiveContextPersistenceInput,
  ) => Effect.Effect<
    ActiveContextOutput,
    RuntimeCallError<typeof apiEndpoints.workspace.setActiveContext>
  >;
  readonly reconcileWorkspace: (
    input: ReconcileWorkspaceInput,
  ) => Effect.Effect<
    ReconcileWorkspaceOutput,
    RuntimeCallError<typeof apiEndpoints.workspace.reconcile>
  >;
  readonly getSurfaceDetail: (
    surfaceId: number,
  ) => Effect.Effect<SurfaceDetail, RuntimeCallError<typeof apiEndpoints.surfaces.get>>;
  readonly renameSurfaceTitle: (
    surfaceId: number,
    title: string,
  ) => Effect.Effect<RenameSurfaceOutput, RuntimeCallError<typeof apiEndpoints.surfaces.rename>>;
  readonly deleteSurface: (
    surfaceId: number,
  ) => Effect.Effect<DeleteSurfaceOutput, RuntimeCallError<typeof apiEndpoints.surfaces.delete>>;
  readonly deleteSurfacePane: (
    surfaceId: number,
    paneId: number,
  ) => Effect.Effect<DeletePaneOutput, RuntimeCallError<typeof apiEndpoints.surfaces.deletePane>>;
  readonly setWorktreeEnvironmentFocus: (
    worktreeId: number,
    input: SetWorktreeEnvironmentFocusInput,
  ) => Effect.Effect<
    WorktreeEnvironmentFocusOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.setWorktreeEnvironmentFocus>
  >;
  readonly createSurface: (
    worktreeId: number,
    input: CreateSurfaceInput,
  ) => Effect.Effect<
    CreateSurfaceOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.createSurface>
  >;
  readonly splitPane: (
    worktreeId: number,
    input: SplitPaneInput,
  ) => Effect.Effect<CreatePaneOutput, RuntimeCallError<typeof apiEndpoints.surfaces.splitPane>>;
  readonly startPane: (
    surfaceId: number,
    input: StartPaneInput,
  ) => Effect.Effect<CreatePaneOutput, RuntimeCallError<typeof apiEndpoints.surfaces.startPane>>;
  readonly setSplitWeights: (
    surfaceId: number,
    input: SetSplitWeightsInput,
  ) => Effect.Effect<
    SetSplitWeightsOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.setSplitWeights>
  >;
  readonly createPaneSession: (
    worktreeId: number,
    input: PaneSessionCreateInput,
  ) => Effect.Effect<
    PaneSessionClaimOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.createPaneSession>
  >;
  readonly claimPaneSession: (
    worktreeId: number,
    input: PaneSessionClaimInput,
  ) => Effect.Effect<
    PaneSessionClaimOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.claimPaneSession>
  >;
  readonly resolveAgentSessionPtyWebSocketUrl: (
    agentSessionId: number,
    attachToken?: string,
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly resolveTerminalSessionPtyWebSocketUrl: (
    terminalSessionId: number,
    attachToken?: string,
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly resolveRuntimeEventsWebSocketUrl: () => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly addProject: (
    path: string,
  ) => Effect.Effect<AddProjectOutput, RuntimeCallError<typeof apiEndpoints.projects.add>>;
  readonly relocateProject: (
    projectId: number,
    path: string,
  ) => Effect.Effect<
    RelocateProjectOutput,
    RuntimeCallError<typeof apiEndpoints.projects.relocate>
  >;
  readonly deleteProject: (
    projectId: number,
  ) => Effect.Effect<DeleteProjectOutput, RuntimeCallError<typeof apiEndpoints.projects.delete>>;
  /**
   * The three sibling reorder mutations. Each carries a `before…Id | null`
   * anchor — `null` appends — and returns only identifiers, so a caller that
   * needs the new order must refetch the workspace snapshot.
   */
  readonly moveProjectOrder: (
    projectId: number,
    input: MoveProjectOrderInput,
  ) => Effect.Effect<
    MoveProjectOrderOutput,
    RuntimeCallError<typeof apiEndpoints.projects.moveOrder>
  >;
  readonly moveWorktreeOrder: (
    projectId: number,
    worktreeId: number,
    input: MoveWorktreeOrderInput,
  ) => Effect.Effect<
    MoveWorktreeOrderOutput,
    RuntimeCallError<typeof apiEndpoints.worktrees.moveOrder>
  >;
  readonly moveSurfaceOrder: (
    worktreeId: number,
    surfaceId: number,
    input: MoveSurfaceOrderInput,
  ) => Effect.Effect<
    MoveSurfaceOrderOutput,
    RuntimeCallError<typeof apiEndpoints.surfaces.moveOrder>
  >;
  readonly listProjectBranches: (
    projectId: number,
  ) => Effect.Effect<
    ListProjectBranchesOutput,
    RuntimeCallError<typeof apiEndpoints.worktrees.branches>
  >;
  readonly preflightWorktreeSetup: (
    projectId: number,
  ) => Effect.Effect<
    WorktreeSetupPreflightOutput,
    RuntimeCallError<typeof apiEndpoints.worktrees.setupPreflight>
  >;
  readonly trustWorktreeSetup: (
    projectId: number,
    input: WorktreeSetupTrustInput,
  ) => Effect.Effect<
    WorktreeSetupTrustOutput,
    RuntimeCallError<typeof apiEndpoints.worktrees.setupTrust>
  >;
  readonly openWorktree: (
    projectId: number,
    input: OpenWorktreeInput,
  ) => Effect.Effect<OpenWorktreeOutput, RuntimeCallError<typeof apiEndpoints.worktrees.open>>;
  readonly preflightDeleteWorktree: (
    projectId: number,
    worktreeId: number,
  ) => Effect.Effect<
    DeleteWorktreePreflightOutput,
    RuntimeCallError<typeof apiEndpoints.worktrees.deletePreflight>
  >;
  readonly deleteWorktree: (
    projectId: number,
    worktreeId: number,
    input: DeleteWorktreeInput,
  ) => Effect.Effect<DeleteWorktreeOutput, RuntimeCallError<typeof apiEndpoints.worktrees.delete>>;
  readonly suggestProjectPaths: (
    input: string,
    limit?: number,
    includeFiles?: boolean,
  ) => Effect.Effect<PathSuggestOutput, RuntimeCallError<typeof apiEndpoints.paths.suggestions>>;
  readonly pauseWorkflow: (
    runId: number,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.pause>
  >;
  readonly resumeWorkflow: (
    runId: number,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.resume>
  >;
  readonly retryWorkflow: (
    runId: number,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.retry>
  >;
  /** Stops graph work and new effects. History is retained and the run stays inspectable. */
  readonly cancelWorkflow: (
    runId: number,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.cancel>
  >;
  /** Releases a terminal run's surface attachment. It removes the bar, never the history. */
  readonly dismissWorkflow: (
    runId: number,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.dismiss>
  >;
  readonly advanceWorkflow: (
    runId: number,
    input: AdvanceWorkflowInput,
  ) => Effect.Effect<
    WorkflowRunControlOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.advance>
  >;
  readonly getWorkflowRun: (
    runId: number,
  ) => Effect.Effect<GetWorkflowRunOutput, RuntimeCallError<typeof apiEndpoints.workflows.getRun>>;
  readonly listWorkflowRuns: (
    query: ListWorkflowRunsQuery,
  ) => Effect.Effect<
    ListWorkflowRunsOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.listRuns>
  >;
  /** The structure of one verified build the run has used. */
  readonly getWorkflowStructure: (
    runId: number,
    artifactHash: string,
  ) => Effect.Effect<
    GetWorkflowStructureOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.getStructure>
  >;
  readonly listWorkflowEvents: (
    runId: number,
    query: ListWorkflowEventsQuery,
  ) => Effect.Effect<
    ListWorkflowEventsOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.listEvents>
  >;
  /** One execution in full, with every operation it performed. */
  readonly getWorkflowExecution: (
    executionId: number,
  ) => Effect.Effect<
    GetWorkflowExecutionOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.getExecution>
  >;
  readonly listWorkflowCheckpoints: (
    runId: number,
    query: ListWorkflowCheckpointsQuery,
  ) => Effect.Effect<
    ListWorkflowCheckpointsOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.listCheckpoints>
  >;
  readonly getWorkflowCheckpoint: (
    checkpointId: number,
  ) => Effect.Effect<
    GetWorkflowCheckpointOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.getCheckpoint>
  >;
  /**
   * The bytes of one saved checkpoint file.
   *
   * The content requester rather than the typed requester, because the success body is not the JSON
   * envelope every other route returns. A failure still is, so a non-OK response is decoded exactly
   * as the typed requester decodes one and the caller sees the same error shape.
   */
  readonly fetchWorkflowCheckpointFile: (
    checkpointId: number,
    path: string,
  ) => Effect.Effect<
    Blob,
    RuntimeContentCallError<typeof workflowContentEndpoints.getCheckpointFile>
  >;
  /** The URL a download action points at. No request is made; anchors and previews use it. */
  readonly workflowCheckpointFileUrl: (
    checkpointId: number,
    path: string,
    options?: { readonly download?: boolean },
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly listWorkflowDescriptors: (
    input: ListWorkflowDescriptorsInput,
  ) => Effect.Effect<
    ListWorkflowDescriptorsOutput,
    RuntimeCallError<typeof apiEndpoints.workflows.descriptors>
  >;
  readonly startWorkflow: (
    input: StartWorkflowInput,
  ) => Effect.Effect<StartWorkflowOutput, RuntimeCallError<typeof apiEndpoints.workflows.start>>;
  readonly getControlPlane: () => Effect.Effect<
    ControlPlaneSnapshot,
    RuntimeCallError<typeof apiEndpoints.controlPlane.get>
  >;
  readonly refreshInventory: () => Effect.Effect<
    RefreshInventoryOutput,
    RuntimeCallError<typeof apiEndpoints.controlPlane.refreshInventory>
  >;
  readonly patchConfig: (
    input: PatchConfigInput,
  ) => Effect.Effect<PatchConfigOutput, RuntimeCallError<typeof apiEndpoints.config.patch>>;
  readonly openEditor: (
    worktreeId: number,
    input: OpenEditorInput,
  ) => Effect.Effect<OpenEditorOutput, RuntimeCallError<typeof apiEndpoints.editor.open>>;
  readonly ensureEditorRuntime: (
    editorContextId: number,
    input: EnsureEditorRuntimeInput,
  ) => Effect.Effect<
    EnsureEditorRuntimeOutput,
    RuntimeCallError<typeof apiEndpoints.editor.ensureRuntime>
  >;
  readonly editorDiagnostics: (
    editorContextId: number,
    ptyProcessId: number,
  ) => Effect.Effect<
    EditorDiagnosticsOutput,
    RuntimeCallError<typeof apiEndpoints.editor.diagnostics>
  >;
  readonly retryToolProvisioning: (
    toolId: ToolId,
  ) => Effect.Effect<ToolState, RuntimeCallError<typeof apiEndpoints.tools.retry>>;
  readonly openBrowser: (
    input: OpenBrowserInput,
  ) => Effect.Effect<OpenBrowserOutput, RuntimeCallError<typeof apiEndpoints.browser.open>>;
  readonly openBrowserForUrl: (
    input: OpenBrowserForUrlInput,
  ) => Effect.Effect<
    OpenBrowserForUrlOutput,
    RuntimeCallError<typeof apiEndpoints.browser.openForUrl>
  >;
  readonly promoteBrowserArtifact: (
    input: PromoteBrowserInput,
  ) => Effect.Effect<OpenBrowserOutput, RuntimeCallError<typeof apiEndpoints.browser.promote>>;
  readonly createEphemeralBrowser: (
    input: CreateEphemeralBrowserInput,
  ) => Effect.Effect<
    CreateEphemeralBrowserOutput,
    RuntimeCallError<typeof apiEndpoints.browser.createEphemeral>
  >;
  readonly closeEphemeralBrowser: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<
    CloseEphemeralBrowserOutput,
    RuntimeCallError<typeof apiEndpoints.browser.closeEphemeral>
  >;
  readonly navigateBrowser: (
    targetId: BrowserTargetId,
    input: NavigateBrowserInput,
  ) => Effect.Effect<NavigateBrowserOutput, RuntimeCallError<typeof apiEndpoints.browser.navigate>>;
  readonly goBackBrowser: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<BrowserNavigationResult, RuntimeCallError<typeof apiEndpoints.browser.goBack>>;
  readonly goForwardBrowser: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<
    BrowserNavigationResult,
    RuntimeCallError<typeof apiEndpoints.browser.goForward>
  >;
  readonly reloadBrowser: (
    targetId: BrowserTargetId,
    input: ReloadBrowserInput,
  ) => Effect.Effect<ReloadBrowserOutput, RuntimeCallError<typeof apiEndpoints.browser.reload>>;
  readonly restartBrowserTarget: (
    targetId: BrowserTargetId,
  ) => Effect.Effect<
    RestartBrowserOutput,
    RuntimeCallError<typeof apiEndpoints.browser.restartTarget>
  >;
  readonly setBrowserDevicePreset: (
    targetId: BrowserTargetId,
    input: SetBrowserDevicePresetInput,
  ) => Effect.Effect<
    BrowserViewportState,
    RuntimeCallError<typeof apiEndpoints.browser.setDevicePreset>
  >;
  readonly takeBrowserControl: (
    browserSessionId: number,
  ) => Effect.Effect<
    TakeBrowserControlOutput,
    RuntimeCallError<typeof apiEndpoints.browser.takeControl>
  >;
  readonly releaseBrowserControl: (
    browserSessionId: number,
    input: ReleaseBrowserControlInput,
  ) => Effect.Effect<
    ReleaseBrowserControlOutput,
    RuntimeCallError<typeof apiEndpoints.browser.releaseControl>
  >;
  readonly respondBrowserControlRequest: (
    browserSessionId: number,
    requestId: string,
    input: RespondBrowserControlRequestInput,
  ) => Effect.Effect<
    RespondBrowserControlRequestOutput,
    RuntimeCallError<typeof apiEndpoints.browser.respondControlRequest>
  >;
  readonly uploadBrowserFiles: (
    targetId: BrowserTargetId,
    chooserId: string,
    files: readonly File[],
  ) => Effect.Effect<
    | { readonly ok: true; readonly data: BrowserUploadOutput }
    | {
        readonly ok: false;
        readonly code: string;
        readonly reason: string | null;
        readonly message: string;
      },
    RuntimeUrlUnavailable
  >;
  readonly resolveBrowserDownloadUrl: (
    downloadId: string,
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly resolveBrowserStreamWebSocketUrl: (
    targetId: BrowserTargetId,
    query?: {
      readonly maxWidth?: number;
      readonly maxHeight?: number;
      readonly quality?: number;
      readonly paused?: boolean;
    },
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
  /**
   * A stable name for the runtime this app is talking to: the normalized runtime URL, since no
   * runtime-issued identifier is on the wire and the app resolves one runtime URL per session.
   */
  readonly runtimeIdentity: () => Effect.Effect<string, RuntimeUrlUnavailable>;
  /**
   * The runtime URL itself, checked to parse. For a client that keeps one URL for its lifetime, such
   * as an embedded Fluidcast player, which builds its own requesters and speech URLs from it.
   */
  readonly resolveRuntimeUrl: () => Effect.Effect<string, RuntimeUrlUnavailable>;
  readonly setAgentInteractionMode: (
    agentSessionId: number,
    input: SetAgentSessionInteractionModeInput,
  ) => Effect.Effect<
    SetAgentSessionInteractionModeOutput,
    RuntimeCallError<typeof apiEndpoints.agentSessions.setInteractionMode>
  >;
  /** One player command; the body is the Fluidcast SDK's encoded `Command`, opaque to contracts. */
  readonly sendFluidcastCommand: (
    fluidcastSessionId: string,
    command: unknown,
  ) => Effect.Effect<null, RuntimeCallError<typeof fluidcastEndpoints.command>>;
  /** Starts (or joins) the agent's hosted SDK session; idempotent while it is starting or live. */
  readonly openGuiSession: (
    agentSessionId: number,
    input: OpenGuiSessionInput,
  ) => Effect.Effect<OpenGuiSessionOutput, RuntimeCallError<typeof apiEndpoints.gui.open>>;
  readonly listResumableGuiSessions: (
    agentSessionId: number,
  ) => Effect.Effect<
    ListResumableGuiSessionsOutput,
    RuntimeCallError<typeof apiEndpoints.gui.listResumableSessions>
  >;
  readonly resumeGuiSession: (
    agentSessionId: number,
    input: ResumeGuiSessionInput,
  ) => Effect.Effect<ResumeGuiSessionOutput, RuntimeCallError<typeof apiEndpoints.gui.resume>>;
  /** Clears the current conversation and starts a fresh hosted execution for the same session. */
  readonly resetGuiSession: (
    agentSessionId: number,
    input: ResetGuiSessionInput,
  ) => Effect.Effect<OpenGuiSessionOutput, RuntimeCallError<typeof apiEndpoints.gui.reset>>;
  /** Sends one prompt; the runtime deduplicates on `input.id`, so a resend is safe. */
  readonly sendGuiMessage: (
    agentSessionId: number,
    input: SendGuiMessageInput,
  ) => Effect.Effect<SendGuiMessageOutput, RuntimeCallError<typeof apiEndpoints.gui.send>>;
  readonly updateQueuedPrompt: (
    agentSessionId: number,
    promptId: string,
    input: UpdateQueuedPromptInput,
  ) => Effect.Effect<
    UpdateQueuedPromptOutput,
    RuntimeCallError<typeof apiEndpoints.gui.updateQueuedPrompt>
  >;
  readonly deleteQueuedPrompt: (
    agentSessionId: number,
    promptId: string,
  ) => Effect.Effect<
    DeleteQueuedPromptOutput,
    RuntimeCallError<typeof apiEndpoints.gui.deleteQueuedPrompt>
  >;
  readonly sendNextQueuedPrompt: (
    agentSessionId: number,
  ) => Effect.Effect<
    SendNextQueuedPromptOutput,
    RuntimeCallError<typeof apiEndpoints.gui.sendNextQueuedPrompt>
  >;
  readonly interruptGuiSession: (
    agentSessionId: number,
  ) => Effect.Effect<unknown, RuntimeCallError<typeof apiEndpoints.gui.interrupt>>;
  readonly compactGuiSession: (
    agentSessionId: number,
    input: CompactGuiSessionInput,
  ) => Effect.Effect<CompactGuiSessionOutput, RuntimeCallError<typeof apiEndpoints.gui.compact>>;
  readonly previewGuiRewind: (
    agentSessionId: number,
    input: PreviewGuiRewindInput,
  ) => Effect.Effect<
    PreviewGuiRewindOutput,
    RuntimeCallError<typeof apiEndpoints.gui.previewRewind>
  >;
  readonly rewindGuiSession: (
    agentSessionId: number,
    input: RewindGuiSessionInput,
  ) => Effect.Effect<RewindGuiSessionOutput, RuntimeCallError<typeof apiEndpoints.gui.rewind>>;
  readonly respondGuiInteraction: (
    agentSessionId: number,
    requestId: string,
    response: InteractionResponseWire,
  ) => Effect.Effect<unknown, RuntimeCallError<typeof apiEndpoints.gui.respond>>;
  readonly updateGuiSettings: (
    agentSessionId: number,
    input: UpdateGuiSettingsInput,
  ) => Effect.Effect<
    UpdateGuiSettingsOutput,
    RuntimeCallError<typeof apiEndpoints.gui.updateSettings>
  >;
  /** Sends a follow-up message to a running sub-agent the harness lets the user reply to. */
  readonly messageGuiSubagent: (
    agentSessionId: number,
    spawnId: string,
    text: string,
  ) => Effect.Effect<unknown, RuntimeCallError<typeof apiEndpoints.gui.messageSubagent>>;
  /** Stops a running sub-agent or background shell the harness can stop. */
  readonly stopGuiSpawn: (
    agentSessionId: number,
    spawnId: string,
  ) => Effect.Effect<unknown, RuntimeCallError<typeof apiEndpoints.gui.stopSpawn>>;
  /** Stops the session's swarm, whether or not the chat itself is busy. */
  readonly stopGuiSwarm: (
    agentSessionId: number,
  ) => Effect.Effect<unknown, RuntimeCallError<typeof apiEndpoints.gui.stopSwarm>>;
  /** One dynamic-workflow agent's transcript, read when the user drills into it. */
  readonly workflowAgentTranscript: (
    agentSessionId: number,
    spawnId: string,
    agentId: string,
  ) => Effect.Effect<
    WorkflowAgentTranscriptOutput,
    RuntimeCallError<typeof apiEndpoints.gui.workflowAgentTranscript>
  >;
  /** Verifies which candidate paths and URLs from a reply are readable artifacts. */
  readonly probeGuiArtifacts: (
    agentSessionId: number,
    input: ProbeGuiArtifactsInput,
  ) => Effect.Effect<
    ProbeGuiArtifactsOutput,
    RuntimeCallError<typeof apiEndpoints.gui.probeArtifacts>
  >;
  /** Reads one artifact's current content (a local file or a URL) through the runtime. */
  readonly readGuiArtifact: (
    agentSessionId: number,
    input: ReadGuiArtifactInput,
  ) => Effect.Effect<ReadGuiArtifactOutput, RuntimeCallError<typeof apiEndpoints.gui.readArtifact>>;
  /** Records an artifact the user opened in the native session's Overview list. */
  readonly openGuiArtifact: (
    agentSessionId: number,
    input: OpenGuiArtifactInput,
  ) => Effect.Effect<OpenGuiArtifactOutput, RuntimeCallError<typeof apiEndpoints.gui.openArtifact>>;
  /**
   * The session's observation stream: one `Snapshot`, then every live event. A pure read: it never
   * starts a session. Frames are undecoded; `lib/chat/transport.ts` decodes them.
   */
  readonly guiEvents: (
    agentSessionId: number,
  ) => Stream.Stream<unknown, RuntimeEventStreamCallError<typeof guiEventStreamEndpoints.events>>;
  /** Uploads one pasted or dropped image for a later prompt. */
  readonly uploadGuiAttachment: (
    agentSessionId: number,
    file: { readonly bytes: Uint8Array; readonly contentType: string; readonly filename: string },
  ) => Effect.Effect<
    AttachmentRefWire,
    RuntimeUploadCallError<typeof guiBinaryUploadEndpoints.uploadAttachment>
  >;
  /** The URL an uploaded attachment's thumbnail loads from. No request is made. */
  readonly guiAttachmentUrl: (
    agentSessionId: number,
    attachmentId: string,
  ) => Effect.Effect<string, RuntimeUrlUnavailable>;
}

/**
 * The runtime API as a per-app service. `layer` resolves the runtime URL per request
 * (`resolveRuntimeUrl`): the page's own http(s) origin, else a `RuntimeUrlUnavailable` failure. It reads `window` only when a request runs, so modules
 * that import it load cleanly in node tests.
 */
export class RuntimeApi extends Context.Service<RuntimeApi, RuntimeApiShape>()(
  'isagi/web/RuntimeApi',
) {
  static readonly layer: Layer.Layer<RuntimeApi> = Layer.sync(RuntimeApi, () =>
    makeRuntimeApi(Effect.suspend(() => resolveRuntimeUrl())),
  );
}

/** Never derived from the URL or its parser error, so it cannot echo credentials the URL carries. */
const invalidRuntimeUrlMessage = 'The runtime URL is not a valid URL.';

/**
 * The runtime API against whatever URL `currentRuntimeUrl` yields when each call runs.
 * `RuntimeApi.layer` passes the per-request resolver; tests pass `Effect.succeed(url)`.
 */
export function makeRuntimeApi(
  currentRuntimeUrl: Effect.Effect<string, RuntimeUrlUnavailable>,
): RuntimeApiShape {
  // `@isagi/shared/runtime-client` builds its requesters from an `HttpClient`. Providing the platform `fetch`
  // client per call keeps every method requirement-free, so callers run them exactly as before.
  const withHttpApi = <A, E>(
    use: (api: RuntimeHttpApi['Service']) => Effect.Effect<A, E>,
  ): Effect.Effect<A, E | RuntimeUrlUnavailable> =>
    currentRuntimeUrl.pipe(
      Effect.flatMap((runtimeUrl) => RuntimeHttpApi.make(runtimeUrl)),
      Effect.flatMap(use),
      Effect.provide(authAwareRuntimeHttpClient),
    );
  const request = <Endpoint extends AnyApiEndpoint>(
    endpoint: Endpoint,
    ...args: ApiEndpointRequestArgs<Endpoint>
  ) => withHttpApi((api) => api.request(endpoint, ...args));
  /**
   * A socket or download URL under the runtime URL; no request is made. A runtime URL `new URL`
   * rejects is a runtime this client cannot reach, a typed
   * failure as it is for requests, never a defect. The message is fixed and the parser's error stays
   * in `cause`: a runtime URL can carry credentials, and the parser's message differs by engine
   * (Chromium and Node say `Invalid URL`; other engines may quote the input).
   */
  const atRuntimeUrl = (build: (runtimeUrl: string) => string) =>
    Effect.flatMap(currentRuntimeUrl, (runtimeUrl) =>
      Effect.try({
        try: () => build(runtimeUrl),
        catch: (cause) => new RuntimeUrlUnavailable({ message: invalidRuntimeUrlMessage, cause }),
      }),
    );

  return {
    fetchAuthSession: () => request(apiEndpoints.auth.session),
    signIn: (input) => request(apiEndpoints.auth.login, input),
    fetchClientSettings: () => request(apiEndpoints.clientSettings.get),
    updateClientSettings: (input) => request(apiEndpoints.clientSettings.update, input),
    fetchQuotas: () => request(apiEndpoints.quotas.get),
    refreshQuotas: (input) => request(apiEndpoints.quotas.refresh, input),
    fetchWorkspace: () => request(apiEndpoints.workspace.get),
    fetchDurableSessions: () => request(apiEndpoints.workspace.durableSessions),
    fetchWorktreeCommands: (worktreeId) =>
      request(apiEndpoints.commands.listForWorktree, { worktreeId }),
    fetchCommandLogMetadata: (worktreeId, commandName) =>
      request(apiEndpoints.commands.logMetadata, { worktreeId }, { commandName }),
    resolveCommandLogStreamWebSocketUrl: (worktreeId, commandName) =>
      atRuntimeUrl((runtimeUrl) => {
        const httpUrl = new URL(
          `${apiBasePath}${interpolatePath(commandLogStreamWebSocketEndpoint.path, { worktreeId })}`,
          runtimeUrl,
        );
        httpUrl.searchParams.set('commandName', commandName);
        httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        return httpUrl.toString();
      }),
    runCommand: (worktreeId, commandName) =>
      request(apiEndpoints.commands.run, { worktreeId }, { commandName }),
    stopCommand: (worktreeId, commandName) =>
      request(apiEndpoints.commands.stop, { worktreeId }, { commandName }),
    restartCommand: (worktreeId, commandName) =>
      request(apiEndpoints.commands.restart, { worktreeId }, { commandName }),
    deleteCommand: (worktreeId, commandName) =>
      request(apiEndpoints.commands.delete, { worktreeId }, { commandName }),
    fetchActiveContext: () => request(apiEndpoints.workspace.getActiveContext),
    updateActiveContext: (input) => request(apiEndpoints.workspace.setActiveContext, input),
    reconcileWorkspace: (input) => request(apiEndpoints.workspace.reconcile, input),
    getSurfaceDetail: (surfaceId) => request(apiEndpoints.surfaces.get, { surfaceId }),
    renameSurfaceTitle: (surfaceId, title) =>
      request(apiEndpoints.surfaces.rename, { surfaceId }, { title }),
    deleteSurface: (surfaceId) => request(apiEndpoints.surfaces.delete, { surfaceId }),
    deleteSurfacePane: (surfaceId, paneId) =>
      request(apiEndpoints.surfaces.deletePane, { surfaceId, paneId }),
    setWorktreeEnvironmentFocus: (worktreeId, input) =>
      request(apiEndpoints.surfaces.setWorktreeEnvironmentFocus, { worktreeId }, input),
    createSurface: (worktreeId, input) =>
      request(apiEndpoints.surfaces.createSurface, { worktreeId }, input),
    splitPane: (worktreeId, input) =>
      request(apiEndpoints.surfaces.splitPane, { worktreeId }, input),
    startPane: (surfaceId, input) => request(apiEndpoints.surfaces.startPane, { surfaceId }, input),
    setSplitWeights: (surfaceId, input) =>
      request(apiEndpoints.surfaces.setSplitWeights, { surfaceId }, input),
    createPaneSession: (worktreeId, input) =>
      request(apiEndpoints.surfaces.createPaneSession, { worktreeId }, input),
    claimPaneSession: (worktreeId, input) =>
      request(apiEndpoints.surfaces.claimPaneSession, { worktreeId }, input),
    resolveAgentSessionPtyWebSocketUrl: (agentSessionId, attachToken) =>
      atRuntimeUrl((runtimeUrl) => {
        const httpUrl = new URL(
          `${apiBasePath}${interpolatePath(agentSessionPtyWebSocketEndpoint.path, { agentSessionId })}`,
          runtimeUrl,
        );
        if (attachToken) httpUrl.searchParams.set('attachToken', attachToken);
        httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        return httpUrl.toString();
      }),
    resolveTerminalSessionPtyWebSocketUrl: (terminalSessionId, attachToken) =>
      atRuntimeUrl((runtimeUrl) => {
        const httpUrl = new URL(
          `${apiBasePath}${interpolatePath(terminalSessionPtyWebSocketEndpoint.path, { terminalSessionId })}`,
          runtimeUrl,
        );
        if (attachToken) httpUrl.searchParams.set('attachToken', attachToken);
        httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        return httpUrl.toString();
      }),
    resolveRuntimeEventsWebSocketUrl: () =>
      atRuntimeUrl((runtimeUrl) => {
        const httpUrl = new URL(`${apiBasePath}${runtimeEventsWebSocketEndpoint.path}`, runtimeUrl);
        httpUrl.protocol = httpUrl.protocol === 'https:' ? 'wss:' : 'ws:';
        return httpUrl.toString();
      }),
    addProject: (path) => request(apiEndpoints.projects.add, { path }),
    relocateProject: (projectId, path) =>
      request(apiEndpoints.projects.relocate, { projectId }, { path }),
    deleteProject: (projectId) => request(apiEndpoints.projects.delete, { projectId }),
    moveProjectOrder: (projectId, input) =>
      request(apiEndpoints.projects.moveOrder, { projectId }, input),
    moveWorktreeOrder: (projectId, worktreeId, input) =>
      request(apiEndpoints.worktrees.moveOrder, { projectId, worktreeId }, input),
    moveSurfaceOrder: (worktreeId, surfaceId, input) =>
      request(apiEndpoints.surfaces.moveOrder, { worktreeId, surfaceId }, input),
    listProjectBranches: (projectId) => request(apiEndpoints.worktrees.branches, { projectId }),
    preflightWorktreeSetup: (projectId) =>
      request(apiEndpoints.worktrees.setupPreflight, { projectId }),
    trustWorktreeSetup: (projectId, input) =>
      request(apiEndpoints.worktrees.setupTrust, { projectId }, input),
    openWorktree: (projectId, input) => request(apiEndpoints.worktrees.open, { projectId }, input),
    preflightDeleteWorktree: (projectId, worktreeId) =>
      request(apiEndpoints.worktrees.deletePreflight, { projectId, worktreeId }),
    deleteWorktree: (projectId, worktreeId, input) =>
      request(apiEndpoints.worktrees.delete, { projectId, worktreeId }, input),
    suggestProjectPaths: (input, limit = 25, includeFiles = false) =>
      request(apiEndpoints.paths.suggestions, {
        input,
        limit,
        ...(includeFiles ? { includeFiles } : {}),
      }),
    pauseWorkflow: (runId) => request(apiEndpoints.workflows.pause, { runId }),
    resumeWorkflow: (runId) => request(apiEndpoints.workflows.resume, { runId }),
    retryWorkflow: (runId) => request(apiEndpoints.workflows.retry, { runId }),
    cancelWorkflow: (runId) => request(apiEndpoints.workflows.cancel, { runId }),
    dismissWorkflow: (runId) => request(apiEndpoints.workflows.dismiss, { runId }),
    advanceWorkflow: (runId, input) => request(apiEndpoints.workflows.advance, { runId }, input),
    getWorkflowRun: (runId) => request(apiEndpoints.workflows.getRun, { runId }),
    listWorkflowRuns: (query) => request(apiEndpoints.workflows.listRuns, query),
    getWorkflowStructure: (runId, artifactHash) =>
      request(apiEndpoints.workflows.getStructure, { runId }, { artifactHash }),
    listWorkflowEvents: (runId, query) =>
      request(apiEndpoints.workflows.listEvents, { runId }, query),
    getWorkflowExecution: (executionId) =>
      request(apiEndpoints.workflows.getExecution, { executionId }),
    listWorkflowCheckpoints: (runId, query) =>
      request(apiEndpoints.workflows.listCheckpoints, { runId }, query),
    getWorkflowCheckpoint: (checkpointId) =>
      request(apiEndpoints.workflows.getCheckpoint, { checkpointId }),
    workflowCheckpointFileUrl: (checkpointId, path, options) =>
      atRuntimeUrl((runtimeUrl) =>
        contentEndpointUrl(
          runtimeUrl,
          workflowContentEndpoints.getCheckpointFile,
          { checkpointId },
          { path, ...(options?.download ? { download: true } : {}) },
        ),
      ),
    fetchWorkflowCheckpointFile: (checkpointId, path) =>
      withHttpApi((api) =>
        fetchContent(api, workflowContentEndpoints.getCheckpointFile, { checkpointId }, { path }),
      ),
    listWorkflowDescriptors: (input) => request(apiEndpoints.workflows.descriptors, input),
    startWorkflow: (input) => request(apiEndpoints.workflows.start, input),
    getControlPlane: () => request(apiEndpoints.controlPlane.get),
    refreshInventory: () => request(apiEndpoints.controlPlane.refreshInventory),
    patchConfig: (input) => request(apiEndpoints.config.patch, input),
    openEditor: (worktreeId, input) => request(apiEndpoints.editor.open, { worktreeId }, input),
    ensureEditorRuntime: (editorContextId, input) =>
      request(apiEndpoints.editor.ensureRuntime, { editorContextId }, input),
    // Params, then query — the argument order `ApiEndpointRequestArgs` derives for
    // a params+query endpoint, the same shape `fetchCommandLogMetadata` uses. The
    // incarnation is named because the durable context outlives its incarnations.
    editorDiagnostics: (editorContextId, ptyProcessId) =>
      request(apiEndpoints.editor.diagnostics, { editorContextId }, { ptyProcessId }),
    retryToolProvisioning: (toolId) => request(apiEndpoints.tools.retry, { toolId }),
    openBrowser: (input) => request(apiEndpoints.browser.open, input),
    openBrowserForUrl: (input) => request(apiEndpoints.browser.openForUrl, input),
    promoteBrowserArtifact: (input) => request(apiEndpoints.browser.promote, input),
    createEphemeralBrowser: (input) => request(apiEndpoints.browser.createEphemeral, input),
    closeEphemeralBrowser: (targetId) => request(apiEndpoints.browser.closeEphemeral, { targetId }),
    navigateBrowser: (targetId, input) =>
      request(apiEndpoints.browser.navigate, { targetId }, input),
    goBackBrowser: (targetId) => request(apiEndpoints.browser.goBack, { targetId }),
    goForwardBrowser: (targetId) => request(apiEndpoints.browser.goForward, { targetId }),
    reloadBrowser: (targetId, input) => request(apiEndpoints.browser.reload, { targetId }, input),
    restartBrowserTarget: (targetId) => request(apiEndpoints.browser.restartTarget, { targetId }),
    setBrowserDevicePreset: (targetId, input) =>
      request(apiEndpoints.browser.setDevicePreset, { targetId }, input),
    takeBrowserControl: (browserSessionId) =>
      request(apiEndpoints.browser.takeControl, { browserSessionId }),
    releaseBrowserControl: (browserSessionId, input) =>
      request(apiEndpoints.browser.releaseControl, { browserSessionId }, input),
    respondBrowserControlRequest: (browserSessionId, requestId, input) =>
      request(apiEndpoints.browser.respondControlRequest, { browserSessionId, requestId }, input),
    uploadBrowserFiles: (targetId, chooserId, files) =>
      Effect.gen(function* () {
        const uploadUrl = yield* atRuntimeUrl((runtimeUrl) => {
          const url = new URL(
            `${apiBasePath}${interpolatePath(browserUploadEndpoint.path, { targetId })}`,
            runtimeUrl,
          );
          url.searchParams.set('chooserId', chooserId);
          return url.toString();
        });
        const formData = new FormData();
        for (const file of files) {
          formData.append('files', file, file.name);
        }
        return yield* Effect.tryPromise({
          try: async () => {
            const response = await fetch(uploadUrl, {
              method: 'POST',
              body: formData,
              credentials: 'include',
            });
            if (response.status === 401) {
              signalAuthRequired();
            }
            const payload: unknown = await response.json().catch(() => null);
            if (!response.ok) {
              const decodedErr = Schema.decodeUnknownOption(
                apiErrorResponseSchema(browserUploadEndpoint.errors),
              )(payload);
              if (Option.isSome(decodedErr)) {
                const err = decodedErr.value.error;
                const data = err.data as { readonly reason?: unknown } | undefined;
                const reason = typeof data?.reason === 'string' ? data.reason : null;
                return {
                  ok: false as const,
                  code: err.code,
                  reason,
                  message: err.message,
                };
              }
              return {
                ok: false as const,
                code: response.status === 413 ? 'browser_upload_too_large' : 'upload_failed',
                reason: null,
                message: 'Upload failed.',
              };
            }
            const decodedOk = Schema.decodeUnknownOption(
              apiSuccessResponseSchema(browserUploadOutputSchema),
            )(payload);
            if (Option.isNone(decodedOk)) {
              return {
                ok: false as const,
                code: 'unexpected_response',
                reason: null,
                message: 'Unexpected upload response.',
              };
            }
            return { ok: true as const, data: decodedOk.value.data };
          },
          catch: () => ({
            ok: false as const,
            code: 'network_error',
            reason: null,
            message: 'Upload request failed.',
          }),
        }).pipe(Effect.catch((fallback) => Effect.succeed(fallback)));
      }),
    resolveBrowserDownloadUrl: (downloadId) =>
      atRuntimeUrl((runtimeUrl) =>
        contentEndpointUrl(runtimeUrl, browserContentEndpoints.downloadFile, { downloadId }),
      ),
    resolveBrowserStreamWebSocketUrl: (targetId, query) =>
      atRuntimeUrl((runtimeUrl) => {
        const ws = new URL(
          `${apiBasePath}${interpolatePath(browserStreamWebSocketEndpoint.path, { targetId })}`,
          runtimeUrl,
        );
        ws.protocol = ws.protocol === 'https:' ? 'wss:' : 'ws:';
        if (query?.maxWidth !== undefined) ws.searchParams.set('maxWidth', String(query.maxWidth));
        if (query?.maxHeight !== undefined) {
          ws.searchParams.set('maxHeight', String(query.maxHeight));
        }
        if (query?.quality !== undefined) ws.searchParams.set('quality', String(query.quality));
        if (query?.paused) ws.searchParams.set('paused', 'true');
        return ws.toString();
      }),
    runtimeIdentity: () => atRuntimeUrl(normalizeRuntimeIdentity),
    resolveRuntimeUrl: () => atRuntimeUrl((runtimeUrl) => new URL(runtimeUrl).href),
    setAgentInteractionMode: (agentSessionId, input) =>
      request(apiEndpoints.agentSessions.setInteractionMode, { agentSessionId }, input),
    sendFluidcastCommand: (fluidcastSessionId, command) =>
      request(fluidcastEndpoints.command, { fluidcastSessionId }, command),
    openGuiSession: (agentSessionId, input) =>
      request(apiEndpoints.gui.open, { agentSessionId }, input),
    listResumableGuiSessions: (agentSessionId) =>
      request(apiEndpoints.gui.listResumableSessions, { agentSessionId }),
    resumeGuiSession: (agentSessionId, input) =>
      request(apiEndpoints.gui.resume, { agentSessionId }, input),
    resetGuiSession: (agentSessionId, input) =>
      request(apiEndpoints.gui.reset, { agentSessionId }, input),
    sendGuiMessage: (agentSessionId, input) =>
      request(apiEndpoints.gui.send, { agentSessionId }, input),
    updateQueuedPrompt: (agentSessionId, promptId, input) =>
      request(apiEndpoints.gui.updateQueuedPrompt, { agentSessionId, promptId }, input),
    deleteQueuedPrompt: (agentSessionId, promptId) =>
      request(apiEndpoints.gui.deleteQueuedPrompt, { agentSessionId, promptId }),
    sendNextQueuedPrompt: (agentSessionId) =>
      request(apiEndpoints.gui.sendNextQueuedPrompt, { agentSessionId }),
    interruptGuiSession: (agentSessionId) =>
      request(apiEndpoints.gui.interrupt, { agentSessionId }),
    compactGuiSession: (agentSessionId, input) =>
      request(apiEndpoints.gui.compact, { agentSessionId }, input),
    previewGuiRewind: (agentSessionId, input) =>
      request(apiEndpoints.gui.previewRewind, { agentSessionId }, input),
    rewindGuiSession: (agentSessionId, input) =>
      request(apiEndpoints.gui.rewind, { agentSessionId }, input),
    respondGuiInteraction: (agentSessionId, requestId, response) =>
      request(apiEndpoints.gui.respond, { agentSessionId, requestId }, response),
    updateGuiSettings: (agentSessionId, input) =>
      request(apiEndpoints.gui.updateSettings, { agentSessionId }, input),
    messageGuiSubagent: (agentSessionId, spawnId, text) =>
      request(apiEndpoints.gui.messageSubagent, { agentSessionId, spawnId }, { text }),
    stopGuiSpawn: (agentSessionId, spawnId) =>
      request(apiEndpoints.gui.stopSpawn, { agentSessionId, spawnId }),
    stopGuiSwarm: (agentSessionId) => request(apiEndpoints.gui.stopSwarm, { agentSessionId }),
    workflowAgentTranscript: (agentSessionId, spawnId, agentId) =>
      request(apiEndpoints.gui.workflowAgentTranscript, { agentSessionId, spawnId, agentId }),
    probeGuiArtifacts: (agentSessionId, input) =>
      request(apiEndpoints.gui.probeArtifacts, { agentSessionId }, input),
    readGuiArtifact: (agentSessionId, input) =>
      request(apiEndpoints.gui.readArtifact, { agentSessionId }, input),
    openGuiArtifact: (agentSessionId, input) =>
      request(apiEndpoints.gui.openArtifact, { agentSessionId }, input),
    guiEvents: (agentSessionId) =>
      Stream.unwrap(
        currentRuntimeUrl.pipe(
          Effect.flatMap((runtimeUrl) => RuntimeHttpApi.make(runtimeUrl)),
          Effect.map((api) =>
            api.requestEventStream(guiEventStreamEndpoints.events, { agentSessionId }),
          ),
          Effect.provide(authAwareRuntimeHttpClient),
        ),
      ).pipe(Stream.provide(authAwareRuntimeHttpClient)),
    uploadGuiAttachment: (agentSessionId, file) =>
      withHttpApi((api) =>
        api.requestBinaryUpload(guiBinaryUploadEndpoints.uploadAttachment, {
          params: { agentSessionId },
          query: { filename: file.filename },
          body: { bytes: file.bytes, contentType: file.contentType },
        }),
      ),
    guiAttachmentUrl: (agentSessionId, attachmentId) =>
      atRuntimeUrl((runtimeUrl) =>
        contentEndpointUrl(runtimeUrl, guiContentEndpoints.attachment, {
          agentSessionId,
          attachmentId,
        }),
      ),
  };
}

/**
 * The runtime URL reduced to a stable identity: origin plus path without trailing slashes, so two
 * spellings of one runtime URL name the same runtime.
 */
export function normalizeRuntimeIdentity(runtimeUrl: string): string {
  try {
    const url = new URL(runtimeUrl);
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    // An unparseable value is still a distinct configuration, and using it verbatim keeps two
    // different broken values apart rather than collapsing them onto one namespace.
    return runtimeUrl;
  }
}

/**
 * One content route's bytes, buffered: the web renders or downloads a capture whole. The request and
 * its error decoding are the shared client's, so a failure has the same shape as any other route's.
 * The `Blob` carries the response's content type, as the platform `response.blob()` did.
 */
function fetchContent<Endpoint extends AnyApiContentEndpoint>(
  api: RuntimeHttpApi['Service'],
  endpoint: Endpoint,
  params: Record<string, string | number>,
  query?: ContentQuery,
): Effect.Effect<Blob, RuntimeContentEndpointError<Endpoint>> {
  return api
    .requestContent(endpoint, params, query)
    .pipe(
      Effect.flatMap((content) =>
        content.arrayBuffer.pipe(
          Effect.map((buffer) => new Blob([buffer], { type: content.contentType ?? '' })),
        ),
      ),
    );
}
