import assert from 'node:assert/strict';
import { existsSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { Effect, Layer } from 'effect';

import { bootRuntime } from '../../../app/tests/runtime-harness.js';
import { DataDirectory } from '../../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../../platform/persistence/testing.js';
import { hostToolPlatformKey, ToolProvisioning } from '../../../tools/index.js';
import { writeToolInstallReceipt } from '../../../tools/testing.js';
import { codeServerManifest } from '../../code-server-tool.js';
import { editorIncarnationSockets, maxSessionSocketPathBytes } from '../../contexts/launch-spec.js';
import { EditorContextService } from '../../contexts/service.js';
import { EditorSharedState, runtimeSessionSocketDirectory } from '../editor-state.js';

/**
 * The session socket is the one shared editor path anchored outside the data
 * directory. A data root's depth is unbounded — Isagi's own worktrees nest
 * under `data/.isagi/worktrees/<n>/<hash>/` — and a UNIX socket path is capped
 * near 104 bytes by the kernel, so anchoring it there made whether the editor
 * can launch a property of where the user keeps their projects.
 */
test('the session socket directory is anchored outside the data directory', () => {
  const directory = runtimeSessionSocketDirectory();
  assert.equal(path.dirname(directory), tmpdir());
  assert.match(path.basename(directory), /^isagi-editor-[0-9a-f]{12}$/u);
});

test('two runtimes never share a session socket directory', () => {
  const directories = new Set(Array.from({ length: 32 }, () => runtimeSessionSocketDirectory()));
  assert.equal(directories.size, 32);
});

/**
 * The regression this fixes. Every one of these launched before only by
 * accident of path length; the deep-worktree case did not launch at all.
 */
test('both incarnation socket paths fit the cap regardless of how deep the data directory is', () => {
  for (const dataDirectory of [
    '/Users/somebody/Library/Application Support/Isagi',
    '/Users/somebody/Work/projects/Isagi/data/.isagi/worktrees/1/eefa16ee8e081094/data/.isagi',
    `/home/${'a'.repeat(32)}/very/deeply/nested/checkout/data/.isagi`,
  ]) {
    const sockets = editorIncarnationSockets(runtimeSessionSocketDirectory(), 999_999, 'abcdef');
    for (const socketPath of [sockets.listenSocketPath, sockets.sessionSocketPath]) {
      assert.ok(
        Buffer.byteLength(socketPath) <= maxSessionSocketPathBytes,
        `${socketPath} (${Buffer.byteLength(socketPath)} bytes) for ${dataDirectory}`,
      );
    }
  }
});

test('shared editor state creates a private socket directory and reuses it', async () => {
  const dataRoot = path.join(tmpdir(), `isagi-editors-${Math.random().toString(16).slice(2)}`);
  const editorsPath = path.join(dataRoot, 'editors');
  const run = Effect.scoped(
    Effect.gen(function* () {
      const state = yield* EditorSharedState;
      yield* state.prepare;
      const first = state.paths;
      yield* state.prepare;
      const second = state.paths;
      assert.equal(first.sessionSocketDirectory, second.sessionSocketDirectory);
      assert.equal(path.dirname(first.sessionSocketDirectory), tmpdir());
      assert.equal(statSync(first.sessionSocketDirectory).mode & 0o777, 0o700);
      assert.equal(path.dirname(path.dirname(first.userDataPath)), editorsPath);
    }).pipe(
      Effect.provide(
        EditorSharedState.layer.pipe(
          Layer.provide(Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot))),
        ),
      ),
    ),
  );

  try {
    await Effect.runPromise(run);
  } finally {
    await rm(dataRoot, { force: true, recursive: true });
  }
});

/**
 * The directory is the one editor path outside the data directory, so nothing
 * else in shutdown would ever reclaim it.
 */
test('the session socket directory is removed when the runtime shuts down', async () => {
  const dataRoot = path.join(tmpdir(), `isagi-editors-${Math.random().toString(16).slice(2)}`);
  const run = Effect.scoped(
    Effect.gen(function* () {
      const state = yield* EditorSharedState;
      yield* state.prepare;
      const { sessionSocketDirectory } = state.paths;
      assert.equal(existsSync(sessionSocketDirectory), true);
      return sessionSocketDirectory;
    }).pipe(
      Effect.provide(
        EditorSharedState.layer.pipe(
          Layer.provide(Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot))),
        ),
      ),
    ),
  );

  try {
    const sessionSocketDirectory = await Effect.runPromise(run);
    assert.equal(existsSync(sessionSocketDirectory), false);
  } finally {
    await rm(dataRoot, { force: true, recursive: true });
  }
});

/**
 * Single-instance guarantee on the composed runtime layer: the directory that
 * Code Server's `prepare` hook creates during tool provisioning must be the
 * exact same directory `EditorContextService.requireAvailable` hands out.
 */
test('composed runtime layer shares one EditorSharedState between ToolProvisioning and EditorContextService', async () => {
  const platformKey = hostToolPlatformKey();
  if (!platformKey) return;

  const dataRoot = path.join(tmpdir(), `isagi-shared-state-${Math.random().toString(16).slice(2)}`);
  const artifact = codeServerManifest.artifacts[platformKey];
  const installRoot = path.join(dataRoot, 'tools', 'code-server', codeServerManifest.version);
  const executablePath = path.join(installRoot, artifact.executablePath);
  mkdirSync(path.dirname(executablePath), { recursive: true });
  writeFileSync(executablePath, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  writeToolInstallReceipt(installRoot, {
    receiptVersion: 1,
    version: codeServerManifest.version,
    platformKey,
    artifactSha256: artifact.sha256,
    executablePath: artifact.executablePath,
    completedAt: '2026-08-31T00:00:00.000Z',
  });

  const runtime = await bootRuntime({ dataDirectory: dataRoot });
  try {
    const result = await runtime.run(
      Effect.gen(function* () {
        const provisioning = yield* ToolProvisioning;
        const editors = yield* EditorContextService;
        const sharedState = yield* EditorSharedState;
        const settled = yield* provisioning.retry('codeServer');
        const resolved = yield* editors.requireAvailable;
        return {
          settled,
          resolvedSocketDir: resolved.sessionSocketDirectory,
          sharedSocketDir: sharedState.paths.sessionSocketDirectory,
          existsOnDisk: existsSync(resolved.sessionSocketDirectory),
        };
      }),
    );

    assert.equal(result.settled.status, 'ready');
    assert.equal(result.resolvedSocketDir, result.sharedSocketDir);
    assert.equal(result.existsOnDisk, true);
  } finally {
    await runtime.close();
    await rm(dataRoot, { force: true, recursive: true });
  }
});
