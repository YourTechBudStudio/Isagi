#!/usr/bin/env node
// Runs the live-Chromium integration suite (`pnpm -C apps/runtime test:chromium`).
// Provisions the pinned chrome-headless-shell binary through Isagi's real installer
// into a persistent gitignored cache (`apps/runtime/.cache/chromium-test-tools`)
// and fails if provisioning fails — never skips silently.
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const runtimeRoot = fileURLToPath(new URL('..', import.meta.url));
const cacheRoot = resolve(runtimeRoot, '.cache', 'chromium-test-tools');
mkdirSync(cacheRoot, { recursive: true });

const child = spawn(
  process.execPath,
  [
    '--import',
    'tsx',
    '--test',
    '--experimental-test-isolation=none',
    'src/browser/tests/chromium.integration.test.ts',
  ],
  {
    cwd: runtimeRoot,
    stdio: 'inherit',
    env: {
      ...process.env,
      ISAGI_RUN_CHROMIUM_TESTS: '1',
      ISAGI_CHROMIUM_TEST_CACHE: cacheRoot,
    },
  },
);

child.on('exit', (code, signal) => {
  if (signal) {
    process.stderr.write(`test-chromium: exited with signal ${signal}\n`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
