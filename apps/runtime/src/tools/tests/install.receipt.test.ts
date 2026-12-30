import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Effect } from 'effect';

import { provisionTool } from '../install.js';
import { readToolInstallReceipt, toolInstallReceiptPath } from '../receipt.js';
import {
  pinnedVersion,
  recordingInstallIo,
  testArtifact,
  writeExecutable,
} from './test-support.js';

function makeRoots() {
  const root = mkdtempSync(join(tmpdir(), 'isagi-tool-provisioning-'));
  return {
    root,
    toolsPath: join(root, 'tools'),
    installRoot: join(root, 'tools', 'sample-tool', pinnedVersion),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function run(toolsPath: string, behaviour = {}) {
  const recorder = recordingInstallIo(behaviour);
  const effect = provisionTool({
    io: recorder.io,
    toolsPath,
    displayName: 'Sample Tool',
    installDirName: 'sample-tool',
    artifact: testArtifact,
    platformKey: 'darwin-arm64',
    version: pinnedVersion,
    prepare: recorder.prepare,
    onPhase: () => Effect.void,
  });
  return { recorder, effect };
}

function writeCompleteInstall(
  installRoot: string,
  overrides: Partial<{
    receiptVersion: number;
    version: string;
    platformKey: string;
    artifactSha256: string;
    executablePath: string;
  }> = {},
) {
  writeExecutable(join(installRoot, testArtifact.executablePath));
  writeFileSync(
    toolInstallReceiptPath(installRoot),
    JSON.stringify({
      receiptVersion: 1,
      version: pinnedVersion,
      platformKey: 'darwin-arm64',
      artifactSha256: testArtifact.sha256,
      executablePath: testArtifact.executablePath,
      completedAt: '2026-08-31T00:00:00.000Z',
      ...overrides,
    }),
  );
}

test('a matching receipt is reused without a download, a hash, or an extraction', async () => {
  const roots = makeRoots();
  try {
    writeCompleteInstall(roots.installRoot);
    const { recorder, effect } = run(roots.toolsPath);
    const resolved = await Effect.runPromise(effect);

    assert.equal(resolved.installRoot, roots.installRoot);
    assert.equal(resolved.executablePath, join(roots.installRoot, testArtifact.executablePath));
    assert.deepEqual(recorder.calls, ['assertExecutable', 'prepare']);
    assert.ok(!existsSync(join(roots.toolsPath, '.staging')));
  } finally {
    roots.cleanup();
  }
});

test('a literal receipt written in the pre-change format takes the fast path with no download', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-tool-legacy-receipt-'));
  try {
    const toolsPath = join(root, 'tools');
    const installRoot = join(toolsPath, 'code-server', '4.135.0');
    writeExecutable(join(installRoot, 'bin/code-server'));
    // Written verbatim in the pre-change receipt format.
    const preChangeReceiptJson = `{
  "receiptVersion": 1,
  "version": "4.135.0",
  "platformKey": "darwin-arm64",
  "artifactSha256": "30e8c2fcf3cb7d125c06401ed7f24ff0609634b7ee01f259a52c7d462b90bd4e",
  "executablePath": "bin/code-server",
  "completedAt": "2026-08-31T00:00:00.000Z"
}
`;
    writeFileSync(join(installRoot, '.isagi-install.json'), preChangeReceiptJson, 'utf8');

    const recorder = recordingInstallIo({ executablePath: 'bin/code-server' });
    const resolved = await Effect.runPromise(
      provisionTool({
        io: recorder.io,
        toolsPath,
        displayName: 'Code Server',
        installDirName: 'code-server',
        artifact: {
          ...testArtifact,
          executablePath: 'bin/code-server',
        },
        platformKey: 'darwin-arm64',
        version: '4.135.0',
        prepare: recorder.prepare,
        onPhase: () => Effect.void,
      }),
    );

    assert.equal(resolved.installRoot, installRoot);
    assert.equal(resolved.executablePath, join(installRoot, 'bin/code-server'));
    assert.deepEqual(recorder.calls, ['assertExecutable', 'prepare']);
    assert.ok(!existsSync(join(toolsPath, '.staging')));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('a receipt that does not describe the pinned installation forces a re-provision', async () => {
  const cases = [
    { name: 'version mismatch', overrides: { version: '4.0.0' } },
    { name: 'platform mismatch', overrides: { platformKey: 'linux-x64' } },
    { name: 'digest mismatch', overrides: { artifactSha256: 'f'.repeat(64) } },
    { name: 'future receipt version', overrides: { receiptVersion: 2 } },
    { name: 'executable path mismatch', overrides: { executablePath: 'bin/other' } },
    {
      name: 'executable path escaping the install root',
      overrides: { executablePath: '../../../../bin/sh' },
    },
  ];

  for (const item of cases) {
    const roots = makeRoots();
    try {
      writeCompleteInstall(roots.installRoot, item.overrides);
      const { recorder, effect } = run(roots.toolsPath);
      await Effect.runPromise(effect);
      assert.ok(recorder.calls.includes('downloadTo'), `${item.name} re-downloads`);

      const receipt = readToolInstallReceipt(roots.installRoot);
      assert.equal(receipt?.version, pinnedVersion);
      assert.equal(receipt?.platformKey, 'darwin-arm64');
      assert.equal(receipt?.artifactSha256, testArtifact.sha256);
    } finally {
      roots.cleanup();
    }
  }
});

test('an undecodable receipt is re-provisioned rather than repaired', async () => {
  const roots = makeRoots();
  try {
    writeExecutable(join(roots.installRoot, testArtifact.executablePath));
    writeFileSync(toolInstallReceiptPath(roots.installRoot), '{ not json');
    const { recorder, effect } = run(roots.toolsPath);
    await Effect.runPromise(effect);
    assert.ok(recorder.calls.includes('downloadTo'));
    assert.equal(readToolInstallReceipt(roots.installRoot)?.version, pinnedVersion);
  } finally {
    roots.cleanup();
  }
});

test('a receipt whose executable is gone is re-provisioned', async () => {
  const roots = makeRoots();
  try {
    writeCompleteInstall(roots.installRoot);
    rmSync(join(roots.installRoot, testArtifact.executablePath));
    const { recorder, effect } = run(roots.toolsPath);
    await Effect.runPromise(effect);
    assert.equal(recorder.calls[0], 'assertExecutable');
    assert.ok(recorder.calls.includes('downloadTo'));
  } finally {
    roots.cleanup();
  }
});

test('the receipt is written last, so its presence is the completion record', async () => {
  const roots = makeRoots();
  try {
    let receiptExistedDuringExtract = true;
    const recorder = recordingInstallIo({
      observe: () =>
        Effect.sync(() => {
          receiptExistedDuringExtract =
            receiptExistedDuringExtract && existsSync(toolInstallReceiptPath(roots.installRoot));
        }),
    });
    await Effect.runPromise(
      provisionTool({
        io: recorder.io,
        toolsPath: roots.toolsPath,
        displayName: 'Sample Tool',
        installDirName: 'sample-tool',
        artifact: testArtifact,
        platformKey: 'darwin-arm64',
        version: pinnedVersion,
        onPhase: () => Effect.void,
      }),
    );
    assert.equal(receiptExistedDuringExtract, false);

    const receipt = JSON.parse(readFileSync(toolInstallReceiptPath(roots.installRoot), 'utf8'));
    assert.equal(receipt.receiptVersion, 1);
    assert.equal(receipt.executablePath, testArtifact.executablePath);
    assert.ok(!String(receipt.executablePath).startsWith('/'));
    assert.ok(!existsSync(`${toolInstallReceiptPath(roots.installRoot)}.tmp`));
  } finally {
    roots.cleanup();
  }
});

test('an incomplete previous attempt is replaced rather than merged into', async () => {
  const roots = makeRoots();
  try {
    writeExecutable(join(roots.installRoot, 'leftover', 'junk'));
    const { effect } = run(roots.toolsPath);
    await Effect.runPromise(effect);
    assert.ok(!existsSync(join(roots.installRoot, 'leftover')));
    assert.ok(existsSync(join(roots.installRoot, testArtifact.executablePath)));
  } finally {
    roots.cleanup();
  }
});

test('a receipt cannot redirect the resolved executable outside the install root', async () => {
  const roots = makeRoots();
  try {
    writeCompleteInstall(roots.installRoot, { executablePath: '../../../../../../../bin/sh' });
    const { recorder, effect } = run(roots.toolsPath);
    const resolved = await Effect.runPromise(effect);

    assert.equal(resolved.executablePath, join(roots.installRoot, testArtifact.executablePath));
    assert.ok(recorder.calls.includes('downloadTo'));
    assert.equal(
      readToolInstallReceipt(roots.installRoot)?.executablePath,
      testArtifact.executablePath,
    );
  } finally {
    roots.cleanup();
  }
});
