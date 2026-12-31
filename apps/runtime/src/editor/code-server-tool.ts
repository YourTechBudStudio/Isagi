import { Effect } from 'effect';

import { readTextAsset } from '../platform/assets/index.js';
import { decodeToolManifest, type ToolDefinition, type ToolManifest } from '../tools/index.js';
import { EditorSharedState } from './provisioning/editor-state.js';

/** The Code Server release pin, as shipped bytes (read at module load). */
export const codeServerManifestSource = readTextAsset('code-server.manifest.json');

export const codeServerManifest: ToolManifest = decodeToolManifest(codeServerManifestSource);

export const makeCodeServerTool: Effect.Effect<
  ToolDefinition<'codeServer'>,
  never,
  EditorSharedState
> = Effect.map(EditorSharedState, (sharedState) => ({
  id: 'codeServer',
  displayName: 'Code Server',
  installDirName: 'code-server',
  manifest: codeServerManifest,
  prepare: () => sharedState.prepare,
}));
