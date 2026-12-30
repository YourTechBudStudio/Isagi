import assert from 'node:assert/strict';
import { test } from 'node:test';

import { artifactForPlatform, decodeToolManifest, toolPlatformKey } from '../manifest.js';
import { testManifest } from './test-support.js';

const supportedPlatformKeys = ['darwin-arm64', 'darwin-x64', 'linux-x64'] as const;

test('decodeToolManifest decodes a valid manifest without an archive field', () => {
  const decoded = decodeToolManifest(JSON.stringify(testManifest));
  assert.equal(decoded.manifestVersion, 1);
  assert.equal(decoded.version, testManifest.version);
  for (const key of supportedPlatformKeys) {
    const artifact = artifactForPlatform(decoded, key);
    assert.match(artifact.sha256, /^[0-9a-f]{64}$/, `${key} digest`);
    assert.equal(artifact.stripComponents, 1);
    assert.ok(!artifact.executablePath.startsWith('/'));
  }
});

test('platform mapping covers the supported matrix and refuses everything else', () => {
  assert.equal(toolPlatformKey({ platform: 'darwin', arch: 'arm64' }), 'darwin-arm64');
  assert.equal(toolPlatformKey({ platform: 'darwin', arch: 'x64' }), 'darwin-x64');
  assert.equal(toolPlatformKey({ platform: 'linux', arch: 'x64' }), 'linux-x64');

  assert.equal(toolPlatformKey({ platform: 'win32', arch: 'x64' }), null);
  assert.equal(toolPlatformKey({ platform: 'linux', arch: 'arm64' }), null);
  assert.equal(toolPlatformKey({ platform: 'freebsd', arch: 'x64' }), null);
});
