import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { defineConfig } from 'vite';

/**
 * The fixture bundle is multi-entry: `/` is the terminal harness, `/update/` is
 * the update-surface gallery, `/rail-reorder/` is the rail drag playground, and
 * `/command-palette/` is the configured-commands palette section,
 * `/folder-project/` is the folder-project presentation and recovery playground,
 * `/workflow-bar/` is the attached-run bar and its shared input flow,
 * `/workflow-inspector/` is the read-only Declared/Trace inspector over a fake runtime,
 * `/test-support/editor/` is the editor-pane harness, and `/test-support/fluidcast/` is the
 * Fluidcast-pane harness over in-page Harness sessions, `/test-support/gui-chat/` is the Chat UI
 * pane over a scripted hosted SDK session, `/test-support/startup/` is the production
 * app behind a runtime the spec plays from outside the page. Each entry is an isolated
 * page built from the production sources, so nothing here reaches the shipped app
 * bundle.
 */
const entry = (path: string) => fileURLToPath(new URL(path, import.meta.url));

export default defineConfig({
  // Anchored to this file rather than the working directory, so the explicit
  // multi-entry inputs below are always inside the root Vite computes.
  root: entry('./fixture'),
  base: '/',
  plugins: [react(), tailwindcss()],
  build: {
    outDir: '../../.browser-dist',
    emptyOutDir: true,
    rollupOptions: {
      input: {
        terminal: entry('./fixture/index.html'),
        update: entry('./fixture/update/index.html'),
        railReorder: entry('./fixture/rail-reorder/index.html'),
        commandPalette: entry('./fixture/command-palette/index.html'),
        folderProject: entry('./fixture/folder-project/index.html'),
        workflowBar: entry('./fixture/workflow-bar/index.html'),
        workflowInspector: entry('./fixture/workflow-inspector/index.html'),
        editorTestSupport: entry('./fixture/test-support/editor/index.html'),
        fluidcastTestSupport: entry('./fixture/test-support/fluidcast/index.html'),
        guiChatTestSupport: entry('./fixture/test-support/gui-chat/index.html'),
        startupTestSupport: entry('./fixture/test-support/startup/index.html'),
        phoneContainers: entry('./fixture/phone-containers/index.html'),
        // The stand-in workbench the editor pane frames, emitted so the iframe
        // has a real document to load.
        editorWorkbench: entry('./fixture/test-support/editor/workbench.html'),
      },
    },
  },
});
