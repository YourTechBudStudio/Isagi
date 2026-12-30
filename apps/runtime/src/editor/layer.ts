import { Layer } from 'effect';

import { EditorContextService } from './contexts/service.js';
import { EditorSharedState } from './provisioning/editor-state.js';

/**
 * The editor module's public services. `EditorSharedState.layer` is exported
 * here so the composition root shares the exact same instance between
 * `ToolProvisioning` and `EditorContextService`.
 */
export const EditorLayer = Layer.mergeAll(EditorContextService.layer, EditorSharedState.layer);
