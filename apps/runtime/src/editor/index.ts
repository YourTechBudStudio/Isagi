/**
 * The editor module's public surface: Code Server tool definition, shared editor
 * state, and durable editor contexts.
 */
export { editorRejection, registerEditorRoutes } from './api.js';
export type { EditorFailure, EditorRejection } from './api.js';
export {
  codeServerManifest,
  codeServerManifestSource,
  makeCodeServerTool,
} from './code-server-tool.js';
export { EditorUnavailable } from './contexts/errors.js';
export { deriveEditorContextFacts } from './contexts/projection.js';
// The canonical `editor_contexts` decoder. Exported because the surfaces read composition joins
// editor rows onto panes and must not carry a second attempt decoder; the dependency runs
// environment -> editor and never back.
export { editorContextRow } from './contexts/row-mapper.js';
export { EditorContextService, editorLockKey } from './contexts/service.js';
export type { EditorContextRow, EditorReadinessObservation } from './contexts/types.js';
export { EditorLayer } from './layer.js';
export {
  EditorSharedState,
  type EditorSharedStatePaths,
  type ResolvedEditorInstallation,
} from './provisioning/editor-state.js';
