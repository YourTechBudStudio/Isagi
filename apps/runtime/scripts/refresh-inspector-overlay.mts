// Re-vendors Chromium's element-highlight script after a Chromium version bump (ADR 0014).
// Usage: pnpm -C apps/runtime refresh:inspector-overlay <path to resources.pak>
// The file must come from full Chrome for Testing at the version pinned in chrome-headless-shell.manifest.json.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { gunzipSync } from 'node:zlib';

import { decodePak } from '../src/browser/chromium-pak.js';

const pakPath = process.argv[2];
if (!pakPath) throw new Error('Pass the path to full Chrome for Testing’s resources.pak.');

const browserRoot = resolve(import.meta.dirname, '../src/browser');
const { version } = JSON.parse(
  readFileSync(resolve(browserRoot, 'chrome-headless-shell.manifest.json'), 'utf8'),
) as { version: string };

const matches = decodePak(readFileSync(resolve(process.env.INIT_CWD ?? '.', pakPath)))
  .resources.filter(({ data }) => data[0] === 0x1f && data[1] === 0x8b)
  .map(({ id, data }) => ({ id, source: gunzipSync(data) }))
  .filter(({ source }) => source.subarray(0, 200).includes('var InspectorOverlay='));
const [overlay] = matches;
if (!overlay || matches.length !== 1) {
  throw new Error(`Expected one element-highlight script in ${pakPath}, found ${matches.length}.`);
}

const target = resolve(browserRoot, 'inspector-overlay');
writeFileSync(resolve(target, 'inspector-overlay.js'), overlay.source);
writeFileSync(
  resolve(target, 'inspector-overlay.json'),
  `${JSON.stringify({ chromiumVersion: version, resourceId: overlay.id }, null, 2)}\n`,
);
process.stdout.write(
  `Vendored resource ${overlay.id} as Chromium ${version}. Now run pnpm -C apps/runtime test:chromium to prove it paints.\n`,
);
