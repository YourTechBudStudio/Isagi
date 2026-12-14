#!/usr/bin/env node

// Completes the CLI build: copies the runtime's build output (`index.js`, `assets/`, `drizzle/`) into `dist/` beside the
// `isagi.mjs` bundle Vite just wrote, the web build into `web/`, and the repository's `NOTICE` and `LOGO-LICENSE.md`
// beside them so the bundled web favicons ship with their CC BY 4.0 notice. The result is what the npm package ships
// and what the desktop app stages (`dist/` only). With `--check` (the package's `prepack`), it only confirms that
// `dist/`, `web/`, `NOTICE` and `LOGO-LICENSE.md` are a complete distribution without build caches, because the CLI's
// own `bundle` (run by `dev`, `test` and `check`) leaves `dist/` holding `isagi.mjs` alone.

import { chmodSync, copyFileSync, cpSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { serveDistributionFiles } from '../distribution.mjs';

const cliRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const [entryFile, ...runtimeFiles] = serveDistributionFiles;
const distributionNoticeFiles = Object.freeze(['NOTICE', 'LOGO-LICENSE.md']);

/**
 * Assembles `<cliRoot>/dist`, `<cliRoot>/web`, and the license notices from the runtime, web, and repository sources.
 * Fails, naming every missing input, before it copies anything.
 */
export function assembleDistribution({
  root = cliRoot,
  runtimeDist = resolve(root, '../runtime/dist'),
  webDist = resolve(root, '../web/dist'),
  noticeFile = resolve(root, '../../NOTICE'),
  logoLicenseFile = resolve(root, '../desktop/assets/LOGO-LICENSE.md'),
} = {}) {
  const distRoot = resolve(root, 'dist');
  const webRoot = resolve(root, 'web');
  const missing = [
    resolve(distRoot, entryFile),
    ...runtimeFiles.map((file) => resolve(runtimeDist, file)),
    resolve(webDist, 'index.html'),
    noticeFile,
    logoLicenseFile,
  ].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(`Missing build output ${missing.join(', ')}; run pnpm build first.`);
  }

  // TypeScript's build cache lands in build outputs when a typecheck follows a build; it lists local paths, so it
  // never ships.
  const withoutBuildCache = {
    recursive: true,
    filter: (/** @type {string} */ source) => !source.endsWith('.tsbuildinfo'),
  };
  cpSync(runtimeDist, distRoot, withoutBuildCache);
  rmSync(webRoot, { recursive: true, force: true });
  cpSync(webDist, webRoot, withoutBuildCache);
  copyFileSync(noticeFile, resolve(root, 'NOTICE'));
  copyFileSync(logoLicenseFile, resolve(root, 'LOGO-LICENSE.md'));
  // `isagi.mjs` is the package's `bin` and the desktop stage's entry; keep it executable.
  chmodSync(resolve(distRoot, entryFile), 0o755);
  return { distRoot, webRoot };
}

/**
 * Fails, naming what is wrong, unless `<root>/dist`, `<root>/web`, and the license notices are a complete assembled
 * distribution with no TypeScript build cache in either directory.
 */
export function checkDistribution({ root = cliRoot } = {}) {
  const missing = [
    ...serveDistributionFiles.map((file) => resolve(root, 'dist', file)),
    resolve(root, 'web/index.html'),
    ...distributionNoticeFiles.map((file) => resolve(root, file)),
  ].filter((path) => !existsSync(path));
  if (missing.length > 0) {
    throw new Error(
      `Incomplete distribution: missing ${missing.join(', ')}; run pnpm -w build (or pnpm -w package:npm) before packing.`,
    );
  }
  const caches = ['dist', 'web']
    .filter((directory) => existsSync(resolve(root, directory)))
    .flatMap((directory) =>
      readdirSync(resolve(root, directory), { recursive: true, encoding: 'utf8' })
        .filter((entry) => entry.endsWith('.tsbuildinfo'))
        .map((entry) => relative(root, resolve(root, directory, entry))),
    );
  if (caches.length > 0) {
    throw new Error(
      `The distribution holds build caches ${caches.join(', ')}; run pnpm -w build before packing.`,
    );
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes('--check')) {
    checkDistribution();
  } else {
    const { distRoot, webRoot } = assembleDistribution();
    console.log(`assembled ${distRoot} and ${webRoot}`);
  }
}
