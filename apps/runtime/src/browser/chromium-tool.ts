import { readTextAsset } from '../platform/assets/index.js';
import { decodeToolManifest, type ToolDefinition, type ToolManifest } from '../tools/index.js';
import { installInspectorOverlay } from './inspector-overlay.js';

/** The Chromium (chrome-headless-shell) release pin, as shipped bytes (read at module load). */
export const chromiumManifestSource = readTextAsset('chrome-headless-shell.manifest.json');

export const chromiumManifest: ToolManifest = decodeToolManifest(chromiumManifestSource);

export const chromiumTool: ToolDefinition<'chromium'> = {
  id: 'chromium',
  displayName: 'Chromium',
  installDirName: 'chrome-headless-shell',
  manifest: chromiumManifest,
  prepare: installInspectorOverlay,
};
