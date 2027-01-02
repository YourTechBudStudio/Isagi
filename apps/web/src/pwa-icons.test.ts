import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';

test('PWA icons and favicons match app-icon-transparent.png and manifest contracts', () => {
  const scriptPath = path.resolve(import.meta.dirname, '../scripts/generate-pwa-icons.mjs');
  const output = execFileSync(process.execPath, [scriptPath, '--check'], { encoding: 'utf8' });
  assert.match(output, /All PWA icons and favicons verified/);
});
