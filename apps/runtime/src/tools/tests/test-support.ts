import { constants as fsConstants, accessSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { Effect } from 'effect';

import { ToolInstallIoError, type ToolInstallIo } from '../install-io.js';
import { ToolPrepareError } from '../install.js';
import type { ToolArtifact, ToolManifest } from '../manifest.js';
import type { ToolDefinition } from '../service.js';

export const pinnedVersion = '4.135.0';

export const testArtifact: ToolArtifact = {
  url: 'https://example.invalid/releases/v4.135.0/tool-darwin-arm64.tar.gz',
  sha256: '30e8c2fcf3cb7d125c06401ed7f24ff0609634b7ee01f259a52c7d462b90bd4e',
  stripComponents: 1,
  executablePath: 'bin/sample-tool',
};

/**
 * Every platform pins the same digest, the one `recordingInstallIo` reports by default: the service picks the artifact
 * for the host running the tests, so per-platform digests would verify on only one of them.
 */
export const testManifest: ToolManifest = {
  manifestVersion: 1,
  version: pinnedVersion,
  artifacts: {
    'darwin-arm64': testArtifact,
    'darwin-x64': {
      ...testArtifact,
      url: 'https://example.invalid/releases/v4.135.0/tool-darwin-x64.tar.gz',
    },
    'linux-x64': {
      ...testArtifact,
      url: 'https://example.invalid/releases/v4.135.0/tool-linux-x64.tar.gz',
    },
  },
};

export function makeTestToolDefinition<Id extends string>(
  id: Id,
  overrides: Partial<ToolDefinition<Id>> = {},
): ToolDefinition<Id> {
  return {
    id,
    displayName: 'Sample Tool',
    installDirName: 'sample-tool',
    manifest: testManifest,
    ...overrides,
  };
}

export interface InstallIoRecorder {
  readonly io: ToolInstallIo['Service'];
  /** Operation names in call order — the evidence behind "the receipt fast path
   *  performs zero IO". */
  readonly calls: string[];
  readonly prepare: (installRoot: string) => Effect.Effect<void, ToolPrepareError>;
}

export interface InstallIoBehaviour {
  /** Digest the download reports. Defaults to the pinned artifact's, i.e. a
   *  successful verification. */
  readonly downloadedSha256?: string;
  readonly downloadFailure?: { readonly status: number | null };
  readonly extractFailure?: { readonly output: string | null };
  /** When true, extraction produces a tree with no executable at all. */
  readonly extractWithoutExecutable?: boolean;
  readonly prepareFails?: boolean;
  readonly executablePath?: string;
  /** Runs before each operation; lets a test observe published state at each stage. */
  readonly observe?: () => Effect.Effect<void>;
}

/**
 * A substituted IO seam that still performs the *filesystem* half of its work
 * for real.
 */
export function recordingInstallIo(behaviour: InstallIoBehaviour = {}): InstallIoRecorder {
  const calls: string[] = [];
  const executableRelPath = behaviour.executablePath ?? testArtifact.executablePath;
  const record = (operation: string) =>
    Effect.andThen(
      Effect.sync(() => {
        calls.push(operation);
      }),
      behaviour.observe?.() ?? Effect.void,
    );

  const io: ToolInstallIo['Service'] = {
    downloadTo: ({ destination }) =>
      Effect.andThen(
        record('downloadTo'),
        Effect.suspend(() => {
          if (behaviour.downloadFailure) {
            return Effect.fail(
              new ToolInstallIoError({
                operation: 'download',
                status: behaviour.downloadFailure.status,
                output: null,
                cause: new Error('download failed'),
              }),
            );
          }
          mkdirSync(dirname(destination), { recursive: true });
          writeFileSync(destination, 'archive bytes');
          return Effect.succeed({
            sha256: behaviour.downloadedSha256 ?? testArtifact.sha256,
          });
        }),
      ),

    extractArchive: ({ into }) =>
      Effect.andThen(
        record('extractArchive'),
        Effect.suspend(() => {
          if (behaviour.extractFailure) {
            return Effect.fail(
              new ToolInstallIoError({
                operation: 'extract',
                status: null,
                output: behaviour.extractFailure.output,
                cause: new Error('extract failed'),
              }),
            );
          }
          mkdirSync(into, { recursive: true });
          if (!behaviour.extractWithoutExecutable) {
            writeExecutable(join(into, executableRelPath));
          }
          return Effect.void;
        }),
      ),

    assertExecutable: (path) =>
      Effect.andThen(
        record('assertExecutable'),
        Effect.try({
          try: () => accessSync(path, fsConstants.X_OK),
          catch: (cause) =>
            new ToolInstallIoError({
              operation: 'assert_executable',
              status: null,
              output: null,
              cause,
            }),
        }),
      ),
  };

  const prepare: Effect.Effect<void, ToolPrepareError> = Effect.andThen(
    record('prepare'),
    Effect.suspend(() =>
      behaviour.prepareFails
        ? Effect.fail(new ToolPrepareError({ what: 'the tool state could not be prepared' }))
        : Effect.void,
    ),
  );

  return { io, calls, prepare: () => prepare };
}

export function writeExecutable(path: string) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
}
