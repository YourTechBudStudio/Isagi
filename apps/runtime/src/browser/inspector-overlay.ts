import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { Effect, Schema } from 'effect';

import { readTextAsset } from '../platform/assets/index.js';
import { ToolPrepareError } from '../tools/index.js';
import { withPakResource } from './chromium-pak.js';

// Chromium draws DevTools' element highlights with a script that full Chrome ships and
// chrome-headless-shell omits: the shell accepts every Overlay command and paints nothing. Isagi
// carries that script and adds it to the installed shell's resources (ADR 0014).

const overlayPin = Schema.decodeUnknownSync(
  Schema.Struct({ chromiumVersion: Schema.String, resourceId: Schema.Int }),
)(JSON.parse(readTextAsset('inspector-overlay/inspector-overlay.json')));

/** The Chromium release the script and its resource id were taken from. Ids change between releases. */
export const inspectorOverlayChromiumVersion = overlayPin.chromiumVersion;

const overlayResource = {
  id: overlayPin.resourceId,
  data: Buffer.from(readTextAsset('inspector-overlay/inspector-overlay.js'), 'utf8'),
};

/**
 * Adds the overlay script to an installed shell. Runs on every provisioning, so installs that
 * predate the patch receive it too; an already patched install is left untouched. The rename keeps
 * an interrupted patch, or a Chromium still running from this install, on the complete old file.
 * Uninterruptible, so a retry never overlaps a patch that is still writing.
 */
export const installInspectorOverlay = (
  installRoot: string,
): Effect.Effect<void, ToolPrepareError> =>
  Effect.tryPromise({
    try: async () => {
      const pakPath = join(installRoot, 'headless_lib_data.pak');
      const patched = withPakResource(await readFile(pakPath), overlayResource);
      if (patched === null) return;
      const temporaryPath = `${pakPath}.isagi-tmp`;
      try {
        await writeFile(temporaryPath, patched);
        await rename(temporaryPath, pakPath);
      } finally {
        await rm(temporaryPath, { force: true });
      }
    },
    catch: (cause) =>
      new ToolPrepareError({ what: 'its element highlighting could not be added', cause }),
  }).pipe(Effect.uninterruptible);
