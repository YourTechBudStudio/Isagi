/**
 * Composition-root barrel for `app/layer.ts` and `app/routes.ts`.
 *
 * `controllers/gui` depends on `environment` while `environment` depends on the lower-level
 * sub-modules `controllers/registry`, `controllers/terminal`, and `controllers/fluidcast`.
 * Modules outside `app/` import only those sub-module `index.ts` entrypoints directly so the
 * runtime module graph stays acyclic.
 */
export { ControllersLayer } from './layer.js';
export {
  ControllerRegistry,
  makeControllerRegistry,
  sdkExecutionStartTimeout,
  type DeletionScope,
  type FluidcastSessionId,
  type HostedSdkExecution,
  type HostedSdkExecutionSummary,
  type StartSdkExecutionInput,
  type VoiceOverlay,
} from './registry/index.js';
export {
  admissionPollMs,
  admitTerminalPrompt,
  AgentInputWriteError,
  defaultSendReadyTimeoutMs,
  interruptTerminal,
  PromptAdmissionError,
  TerminalController,
  writeInputSteps,
  type AdmitPromptError,
  type PromptAdmissionCode,
  type PromptAdmissionDeps,
  type PromptAdmissionReason,
} from './terminal/index.js';
export {
  FluidcastLayer,
  FluidcastSessionNotFound,
  FluidcastSessionUnreadable,
  FluidcastSessions,
  FluidcastStartFailed,
  FluidcastUnavailable,
  registerFluidcastRoutes,
  type FluidcastAttachInput,
  type FluidcastAvailability,
  type FluidcastExecution,
} from './fluidcast/index.js';
export {
  guiAttachmentPreviewUrl,
  guiAttachmentsDirectory,
  GuiAttachmentError,
  openGuiAttachmentContent,
  registerGuiRoutes,
  resolveGuiAttachment,
  saveGuiAttachment,
} from './gui/index.js';
