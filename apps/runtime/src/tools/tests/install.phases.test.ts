import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Effect } from 'effect';

import { provisionTool, type ToolInstallPhase } from '../install.js';
import { toolInstallReceiptPath } from '../receipt.js';
import {
  pinnedVersion,
  recordingInstallIo,
  testArtifact,
  writeExecutable,
} from './test-support.js';

function makeRoots() {
  const root = mkdtempSync(join(tmpdir(), 'isagi-tool-phases-'));
  return {
    root,
    toolsPath: join(root, 'tools'),
    installRoot: join(root, 'tools', 'sample-tool', pinnedVersion),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function provision(
  roots: ReturnType<typeof makeRoots>,
  phases: ToolInstallPhase[],
  behaviour = {},
) {
  const recorder = recordingInstallIo(behaviour);
  return provisionTool({
    io: recorder.io,
    toolsPath: roots.toolsPath,
    displayName: 'Sample Tool',
    installDirName: 'sample-tool',
    artifact: testArtifact,
    platformKey: 'darwin-arm64',
    version: pinnedVersion,
    onPhase: (phase) =>
      Effect.sync(() => {
        phases.push(phase);
      }),
  });
}

test('a full provision reports its phases in order, exactly once each', async () => {
  const roots = makeRoots();
  try {
    const phases: ToolInstallPhase[] = [];
    await Effect.runPromise(provision(roots, phases));
    assert.deepEqual(phases, ['downloading', 'verifying', 'extracting']);
  } finally {
    roots.cleanup();
  }
});

test('the reuse fast path reports no phases at all', async () => {
  const roots = makeRoots();
  try {
    writeExecutable(join(roots.installRoot, testArtifact.executablePath));
    writeFileSync(
      toolInstallReceiptPath(roots.installRoot),
      JSON.stringify({
        receiptVersion: 1,
        version: pinnedVersion,
        platformKey: 'darwin-arm64',
        artifactSha256: testArtifact.sha256,
        executablePath: testArtifact.executablePath,
        completedAt: '2026-08-31T00:00:00.000Z',
      }),
    );

    const phases: ToolInstallPhase[] = [];
    await Effect.runPromise(provision(roots, phases));
    assert.deepEqual(phases, []);
  } finally {
    roots.cleanup();
  }
});

test('a failure stops the phase sequence where it happened', async () => {
  const roots = makeRoots();
  try {
    const phases: ToolInstallPhase[] = [];
    await Effect.runPromiseExit(provision(roots, phases, { downloadedSha256: 'b'.repeat(64) }));
    assert.deepEqual(phases, ['downloading', 'verifying']);
  } finally {
    roots.cleanup();
  }
});
