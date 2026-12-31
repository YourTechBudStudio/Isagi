import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Cause, Deferred, Effect, Exit, Fiber, Logger, Option, References } from 'effect';

import { provisionTool, ToolPrepareError, ToolProvisioningFailure } from '../install.js';
import {
  pinnedVersion,
  recordingInstallIo,
  testArtifact,
  type InstallIoBehaviour,
} from './test-support.js';

function makeRoots() {
  const root = mkdtempSync(join(tmpdir(), 'isagi-tool-failure-'));
  return {
    root,
    toolsPath: join(root, 'tools'),
    installRoot: join(root, 'tools', 'sample-tool', pinnedVersion),
    stagingRoot: join(root, 'tools', '.staging'),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function stagingEntries(stagingRoot: string) {
  return existsSync(stagingRoot) ? readdirSync(stagingRoot) : [];
}

async function provisionExpectingFailure(
  roots: ReturnType<typeof makeRoots>,
  behaviour: InstallIoBehaviour,
) {
  const recorder = recordingInstallIo(behaviour);
  const exit = await Effect.runPromiseExit(
    provisionTool({
      io: recorder.io,
      toolsPath: roots.toolsPath,
      displayName: 'Sample Tool',
      installDirName: 'sample-tool',
      artifact: testArtifact,
      platformKey: 'darwin-arm64',
      version: pinnedVersion,
      prepare: recorder.prepare,
      onPhase: () => Effect.void,
    }),
  );
  assert.ok(Exit.isFailure(exit), 'the attempt failed');
  const failure = Exit.isFailure(exit) ? exit.cause : null;
  const error = failure ? Option.getOrNull(Cause.findErrorOption(failure)) : null;
  assert.ok(error instanceof ToolProvisioningFailure, 'it failed with a modelled reason');
  return error;
}

const failureCases = [
  {
    name: 'a withdrawn release',
    behaviour: { downloadFailure: { status: 404 } },
    reason: 'release_unavailable',
  },
  {
    name: 'a gone release',
    behaviour: { downloadFailure: { status: 410 } },
    reason: 'release_unavailable',
  },
  {
    name: 'a server error',
    behaviour: { downloadFailure: { status: 500 } },
    reason: 'download_failed',
  },
  {
    name: 'a transport fault',
    behaviour: { downloadFailure: { status: null } },
    reason: 'download_failed',
  },
  {
    name: 'a digest mismatch',
    behaviour: { downloadedSha256: 'a'.repeat(64) },
    reason: 'integrity_mismatch',
  },
  {
    name: 'an extractor failure',
    behaviour: { extractFailure: { output: 'tar: unexpected end of file' } },
    reason: 'extract_failed',
  },
  {
    name: 'an archive with no executable',
    behaviour: { extractWithoutExecutable: true },
    reason: 'install_unusable',
  },
  {
    name: 'unpreparable tool state',
    behaviour: { prepareFails: true },
    reason: 'install_unusable',
  },
] as const satisfies readonly {
  name: string;
  behaviour: InstallIoBehaviour;
  reason: string;
}[];

test('every modelled failure reports its own reason and leaves no staging behind', async () => {
  for (const item of failureCases) {
    const roots = makeRoots();
    try {
      const error = await provisionExpectingFailure(roots, item.behaviour);
      assert.equal(error.reason, item.reason, item.name);
      assert.deepEqual(stagingEntries(roots.stagingRoot), [], `${item.name} cleans up staging`);
    } finally {
      roots.cleanup();
    }
  }
});

test('a digest mismatch never creates an install root', async () => {
  const roots = makeRoots();
  try {
    const error = await provisionExpectingFailure(roots, { downloadedSha256: 'a'.repeat(64) });
    assert.equal(error.reason, 'integrity_mismatch');
    assert.ok(!existsSync(roots.installRoot));
    assert.ok(error.diagnostic?.includes(testArtifact.sha256));
    assert.ok(error.diagnostic?.includes('a'.repeat(64)));
  } finally {
    roots.cleanup();
  }
});

test('an extraction failure carries the extractor output it was given', async () => {
  const roots = makeRoots();
  try {
    const error = await provisionExpectingFailure(roots, {
      extractFailure: { output: 'tar: unexpected end of file' },
    });
    assert.ok(error.diagnostic?.includes('tar: unexpected end of file'));
  } finally {
    roots.cleanup();
  }
});

test('failure diagnostics name the stage without echoing foreign error text', async () => {
  const roots = makeRoots();
  try {
    const withStatus = await provisionExpectingFailure(roots, {
      downloadFailure: { status: 503 },
    });
    assert.ok(withStatus.diagnostic?.includes('503'));
    assert.ok(withStatus.diagnostic?.includes(pinnedVersion));
    assert.ok(!withStatus.diagnostic?.includes('download failed'));
  } finally {
    roots.cleanup();
  }
});

test('an interrupted attempt settles without leaving staging behind', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
    await Effect.runPromise(
      Effect.gen(function* () {
        const reachedDownload = yield* Deferred.make<void>();
        const blockForever = yield* Deferred.make<void>();
        const io = {
          ...recorder.io,
          downloadTo: () =>
            Effect.andThen(
              Deferred.succeed(reachedDownload, undefined),
              Effect.andThen(Deferred.await(blockForever), Effect.succeed({ sha256: '' })),
            ),
        };

        const fiber = yield* Effect.forkChild(
          provisionTool({
            io,
            toolsPath: roots.toolsPath,
            displayName: 'Sample Tool',
            installDirName: 'sample-tool',
            artifact: testArtifact,
            platformKey: 'darwin-arm64',
            version: pinnedVersion,
            onPhase: () => Effect.void,
          }),
        );
        yield* Deferred.await(reachedDownload);
        assert.equal(stagingEntries(roots.stagingRoot).length, 1);

        yield* Fiber.interrupt(fiber);
        const exit = yield* Fiber.await(fiber);
        assert.ok(Exit.hasInterrupts(exit));
      }),
    );

    assert.deepEqual(stagingEntries(roots.stagingRoot), []);
    assert.ok(!existsSync(roots.installRoot));
  } finally {
    roots.cleanup();
  }
});

test('a successful attempt also removes its staging directory', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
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
    assert.deepEqual(stagingEntries(roots.stagingRoot), []);
  } finally {
    roots.cleanup();
  }
});

test('a preparation failure logs its cause without the error text', async () => {
  const roots = makeRoots();
  const logs: { message: unknown; annotations: Record<string, unknown> }[] = [];
  const logger = Logger.make((entry) => {
    logs.push({
      message: entry.message,
      annotations: { ...entry.fiber.getRef(References.CurrentLogAnnotations) },
    });
  });
  const cause = Object.assign(new Error('/private/path is full'), { code: 'ENOSPC' });
  try {
    const recorder = recordingInstallIo();
    const error = await Effect.runPromise(
      provisionTool({
        io: recorder.io,
        toolsPath: roots.toolsPath,
        displayName: 'Sample Tool',
        installDirName: 'sample-tool',
        artifact: testArtifact,
        platformKey: 'darwin-arm64',
        version: pinnedVersion,
        prepare: () => Effect.fail(new ToolPrepareError({ what: 'it broke', cause })),
        onPhase: () => Effect.void,
      }).pipe(Effect.flip, Effect.provide(Logger.layer([logger]))),
    );
    assert.equal(error.reason, 'install_unusable');
    assert.equal(logs.length, 1);
    assert.deepEqual(logs[0]!.annotations, {
      tool: 'Sample Tool',
      version: pinnedVersion,
      cause: 'System error ENOSPC',
    });
  } finally {
    roots.cleanup();
  }
});
