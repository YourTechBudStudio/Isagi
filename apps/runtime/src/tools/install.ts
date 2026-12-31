import { randomBytes } from 'node:crypto';
import { mkdir, rename, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { Data, Effect } from 'effect';

import type { ToolProvisioningFailureReason } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import type { ToolInstallIo, ToolInstallIoError } from './install-io.js';
import type { ToolArtifact, ToolPlatformKey } from './manifest.js';
import {
  readToolInstallReceipt,
  toolInstallReceiptMatches,
  writeToolInstallReceipt,
} from './receipt.js';

/**
 * A modelled provisioning outcome, carrying the contract's own reason literal so
 * the failure, the service state, and the control-plane projection can never
 * disagree about what went wrong.
 */
export class ToolProvisioningFailure extends Data.TaggedError('ToolProvisioningFailure')<{
  readonly reason: ToolProvisioningFailureReason;
  readonly diagnostic: string | null;
}> {}

/**
 * Failure raised by a tool's optional `prepare` hook. `what` supplies the
 * tool-specific phrase appended to `"<displayName> could not be installed
 * because <what>."` so `tools/` names no specific program.
 */
export class ToolPrepareError extends Data.TaggedError('ToolPrepareError')<{
  readonly what: string;
  readonly cause?: unknown;
}> {}

export interface ResolvedTool {
  readonly version: string;
  readonly installRoot: string;
  readonly executablePath: string;
}

export type ToolInstallPhase = 'downloading' | 'verifying' | 'extracting';

export interface ProvisionToolInput {
  readonly io: ToolInstallIo['Service'];
  readonly toolsPath: string;
  readonly displayName: string;
  readonly installDirName: string;
  readonly artifact: ToolArtifact;
  readonly platformKey: ToolPlatformKey;
  readonly version: string;
  readonly prepare?: (installRoot: string) => Effect.Effect<void, ToolPrepareError>;
  readonly onPhase: (phase: ToolInstallPhase) => Effect.Effect<void>;
}

/**
 * Resolve one pinned tool installation, downloading and verifying it only if a
 * matching receipt is not already on disk.
 */
export const provisionTool = Effect.fn('ToolProvisioning.provisionTool')(function* (
  input: ProvisionToolInput,
): Effect.fn.Return<ResolvedTool, ToolProvisioningFailure> {
  const {
    io,
    toolsPath,
    displayName,
    installDirName,
    artifact,
    platformKey,
    version,
    prepare,
    onPhase,
  } = input;
  const installRoot = join(toolsPath, installDirName, version);
  const executablePath = join(installRoot, artifact.executablePath);

  const runPrepare = () =>
    prepare
      ? prepare(installRoot).pipe(
          Effect.tapError((error) =>
            Effect.logWarning('Tool preparation failed').pipe(
              Effect.annotateLogs({
                tool: displayName,
                version,
                cause: describeOperationalCause(error.cause),
              }),
            ),
          ),
          Effect.mapError((error) => unusable(displayName, error.what)),
        )
      : Effect.void;

  // 1. The reuse fast path. A matching receipt plus a still-executable binary
  //    is a complete answer: no network call, and no re-hash.
  const receipt = readToolInstallReceipt(installRoot);
  const reusable =
    receipt !== null && toolInstallReceiptMatches(receipt, { version, platformKey, artifact });
  if (reusable) {
    const usable = yield* io.assertExecutable(executablePath).pipe(
      Effect.as(true),
      Effect.catch(() => Effect.succeed(false)),
    );
    if (usable) {
      yield* runPrepare();
      return { version, installRoot, executablePath };
    }
  }

  return yield* Effect.scoped(
    Effect.gen(function* () {
      // 2. Staging, owned by a finalizer so it is removed on success, on every
      //    modelled failure, on interruption, and on the attempt deadline.
      const staging = yield* acquireStaging(toolsPath, displayName);
      const archivePath = join(staging, 'artifact');
      const treePath = join(staging, 'tree');

      // 3. Download, hashing in flight.
      yield* onPhase('downloading');
      const downloaded = yield* io
        .downloadTo({ url: artifact.url, destination: archivePath })
        .pipe(Effect.mapError((error) => downloadFailure(error, displayName, version)));

      // 4. Verify before anything is extracted, let alone published.
      yield* onPhase('verifying');
      if (downloaded.sha256 !== artifact.sha256) {
        return yield* new ToolProvisioningFailure({
          reason: 'integrity_mismatch',
          diagnostic: `Downloaded ${displayName} ${version} did not match its pinned checksum. Expected sha-256 ${artifact.sha256}, received ${downloaded.sha256}.`,
        });
      }

      // 5. Extract.
      yield* onPhase('extracting');
      yield* Effect.tryPromise({
        try: () => mkdir(treePath, { recursive: true }),
        catch: (cause) => cause,
      }).pipe(
        Effect.mapError(() => unusable(displayName, 'could not create an extraction directory')),
      );
      yield* io
        .extractArchive({
          archive: archivePath,
          into: treePath,
          stripComponents: artifact.stripComponents,
        })
        .pipe(
          Effect.mapError(
            (error) =>
              new ToolProvisioningFailure({
                reason: 'extract_failed',
                diagnostic: `Extracting ${displayName} ${version} failed.${error.output ? ` ${error.output}` : ''}`,
              }),
          ),
        );

      // 6. Prove the tree is usable before a receipt is allowed to claim it is.
      yield* io
        .assertExecutable(join(treePath, artifact.executablePath))
        .pipe(
          Effect.mapError(() =>
            unusable(
              displayName,
              `the extracted archive has no executable at ${artifact.executablePath}`,
            ),
          ),
        );

      // 7. Publish. Uninterruptible so a deadline cannot split rename and receipt.
      yield* publish({ displayName, installRoot, treePath, version, platformKey, artifact });

      // 8. Optional tool-specific preparation.
      yield* runPrepare();

      return { version, installRoot, executablePath };
    }),
  );
});

function acquireStaging(toolsPath: string, displayName: string) {
  return Effect.acquireRelease(
    Effect.tryPromise({
      try: async () => {
        const staging = join(toolsPath, '.staging', randomBytes(8).toString('hex'));
        await mkdir(staging, { recursive: true });
        return staging;
      },
      catch: (cause) => cause,
    }).pipe(Effect.mapError(() => unusable(displayName, 'could not create a staging directory'))),
    (staging) =>
      Effect.promise(() => rm(staging, { recursive: true, force: true }).catch(() => {})),
  );
}

function publish(input: {
  readonly displayName: string;
  readonly installRoot: string;
  readonly treePath: string;
  readonly version: string;
  readonly platformKey: ToolPlatformKey;
  readonly artifact: ToolArtifact;
}) {
  const { displayName, installRoot, treePath, version, platformKey, artifact } = input;
  return Effect.tryPromise({
    try: async () => {
      // Anything already here is an incomplete previous attempt: a complete one
      // would have returned on the receipt fast path. It is replaced rather than
      // repaired.
      await rm(installRoot, { recursive: true, force: true });
      await mkdir(dirname(installRoot), { recursive: true });
      // Staging and the install root share `toolsPath`, so this is always a
      // same-filesystem rename and `EXDEV` cannot occur.
      await rename(treePath, installRoot);
      writeToolInstallReceipt(installRoot, {
        receiptVersion: 1,
        version,
        platformKey,
        artifactSha256: artifact.sha256,
        executablePath: artifact.executablePath,
        completedAt: new Date().toISOString(),
      });
    },
    catch: (cause) => cause,
  }).pipe(
    Effect.mapError(() =>
      unusable(displayName, 'the verified installation could not be published'),
    ),
    Effect.uninterruptible,
  );
}

function downloadFailure(error: ToolInstallIoError, displayName: string, version: string) {
  // A withdrawn or renamed release is a different operational fact from a
  // network fault: one is a pin that no longer resolves and will never succeed
  // on retry, the other is worth retrying immediately.
  if (error.status === 404 || error.status === 410) {
    return new ToolProvisioningFailure({
      reason: 'release_unavailable',
      diagnostic: `${displayName} ${version} is no longer available at its pinned release URL (HTTP ${error.status}).`,
    });
  }
  return new ToolProvisioningFailure({
    reason: 'download_failed',
    diagnostic:
      error.status === null
        ? `Downloading ${displayName} ${version} did not complete.`
        : `Downloading ${displayName} ${version} failed with HTTP ${error.status}.`,
  });
}

function unusable(displayName: string, what: string) {
  return new ToolProvisioningFailure({
    reason: 'install_unusable',
    diagnostic: `${displayName} could not be installed because ${what}.`,
  });
}
