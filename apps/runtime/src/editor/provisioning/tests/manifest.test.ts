import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { artifactForPlatform } from '../../../tools/index.js';
import { codeServerManifest, codeServerManifestSource } from '../../code-server-tool.js';

const repositorySource = resolve(
  dirname(fileURLToPath(import.meta.url)),
  '..',
  'code-server.manifest.json',
);

// The three targets `.github/workflows/release.yml` builds. `linux-arm64` exists
// upstream and is deliberately absent.
const supportedPlatformKeys = ['darwin-arm64', 'darwin-x64', 'linux-x64'] as const;

test('the shipped Code Server manifest decodes and pins the release matrix exactly', () => {
  assert.equal(codeServerManifest.manifestVersion, 1);
  assert.equal(codeServerManifest.version, '4.135.0');
  assert.deepEqual(Object.keys(codeServerManifest.artifacts).sort(), [...supportedPlatformKeys]);

  const raw = JSON.parse(codeServerManifestSource) as {
    readonly artifacts: Record<string, unknown>;
  };
  assert.deepEqual(Object.keys(raw.artifacts).sort(), [...supportedPlatformKeys]);
});

test('every Code Server artifact carries a 64-hex digest and a relative executable path', () => {
  for (const key of supportedPlatformKeys) {
    const artifact = artifactForPlatform(codeServerManifest, key);
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/, `${key} digest`);
    assert.equal(artifact.stripComponents, 1);
    assert.equal(artifact.executablePath, 'bin/code-server');
    assert.ok(!artifact.executablePath.startsWith('/'), `${key} executable path is relative`);
    assert.ok(
      artifact.url.startsWith(
        `https://github.com/coder/code-server/releases/download/v${codeServerManifest.version}/`,
      ),
      `${key} url points at the pinned release`,
    );
  }
});

test('the generated asset is byte-identical to the repository source', () => {
  assert.equal(codeServerManifestSource, readFileSync(repositorySource, 'utf8'));
});
