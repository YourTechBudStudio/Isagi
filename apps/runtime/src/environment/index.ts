export { registerEnvironmentRoutes } from './api.js';
export { sessionLaunchRejection } from './surfaces/api.js';
export { SurfaceError, SurfaceOrderError } from './surfaces/errors.js';
export {
  SurfaceService, // Re-exported so launch-time placement validation refuses a title by the same rule that creation
  // and rename apply, rather than carrying a second copy of it.
  validateSurfaceTitle,
} from './surfaces/service.js';
export {
  insertPaneIntoLayout,
  layoutContainsPane,
  prunePaneFromLayout,
} from './surfaces/layout.js';
export type {
  CreateSinglePaneSurfaceInput,
  CreateSinglePaneSurfaceOutput,
  DeleteSurfaceRowsOutput,
  EnvironmentFocusRow,
  RenameSurfaceOutput,
  SurfaceDeletePaneTarget,
  SurfaceDeleteTarget,
  SurfaceMetadataRow,
  SurfacePaneRow,
  SurfaceRow,
  SplitSurfacePaneInput,
  SplitSurfacePaneOutput,
} from './surfaces/types.js';
export type {
  ActiveExecutionRef,
  AgentSessionRow,
  PaneSessionBinding,
  TerminalSessionRow,
} from './sessions/types.js';
// Observation's `HarnessObservationTargets` port, implemented over agent sessions. Only the
// composition root wires it.
export { HarnessObservationTargetsLayer } from './agent-sessions/observation-targets.js';
export { AgentSessionAttentionProjection } from './agent-sessions/attention.js';
export { isSdkExecutionInterruptedByRuntime } from './agent-sessions/control.js';
export {
  AgentSessionService,
  type OpenGuiSessionError,
  type ResetGuiSessionError,
} from './agent-sessions/service.js';
export {
  admitPrompt,
  defaultSendReadyTimeoutMs,
  PromptAdmissionError,
} from './agent-sessions/prompt-admission.js';
export {
  classifyLatestTurn,
  hasGapSince,
  lastAssistantText,
} from './agent-sessions/latest-turn.js';
export { EnvironmentLayer } from './layer.js';
// The port through which deleting a surface or worktree ends the work other modules run there.
// Only the composition root wires its implementation.
export { EnvironmentDeletionParticipant, type DoomedEnvironment } from './deletion-participant.js';
