import { randomBytes } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Layer } from 'effect';

import { DataDirectory } from '../../platform/persistence/index.js';
import { ToolPrepareError, type ResolvedTool } from '../../tools/index.js';

export interface EditorSharedStatePaths {
  readonly userDataPath: string;
  readonly extensionsPath: string;
  readonly sessionSocketDirectory: string;
  readonly configPath: string;
}

export interface ResolvedEditorInstallation extends ResolvedTool, EditorSharedStatePaths {}

/**
 * The directory this runtime's session sockets live in.
 *
 * Deliberately *not* under the data directory: a UNIX socket path is capped
 * near 104 bytes by the kernel, and a data directory's depth is unbounded.
 * Anchoring under `tmpdir()` with a random per-runtime token keeps paths short
 * and isolated across concurrent runtimes. Created `0700` because on Linux
 * `/tmp` is world-writable.
 */
export function runtimeSessionSocketDirectory(): string {
  return join(tmpdir(), `isagi-editor-${randomBytes(6).toString('hex')}`);
}

// code-server generates a config with a random password when none exists. Isagi
// launches with explicit flags that are authoritative, but the file is written
// anyway so the provider never invents state Isagi did not choose. `auth: none`
// on IPv4 loopback is this milestone's accepted posture; hardening is separate
// work.
const codeServerConfig = `# Managed by Isagi. Launch flags are authoritative; this file exists so
# code-server never generates a configuration Isagi did not choose.
auth: none
`;

/**
 * The editor settings Isagi seeds on first setup, and never again.
 *
 * `chat.disableAIFeatures` is VS Code's own master switch for the chat stack
 * bundled into this Code Server build — the workbench sets it itself when the
 * builtin chat extension is disabled. Isagi turns it off by default because an
 * embedded editor opened from a coding agent should not arrive with a second,
 * unrelated assistant already running in it.
 *
 * A default, not a policy. It is written with `wx`, so the moment this file
 * exists it belongs to the user: they can turn the feature back on in the
 * workbench and no later launch will argue. Rewriting it on every start would
 * both override that choice and destroy every other setting they had added.
 */
const codeServerUserSettings = `${JSON.stringify({ 'chat.disableAIFeatures': true }, null, 2)}\n`;

export function buildEditorSharedStatePaths(
  editorsPath: string,
  sessionSocketDirectory: string,
): EditorSharedStatePaths {
  const providerRoot = join(editorsPath, 'code-server');
  return {
    userDataPath: join(providerRoot, 'user-data'),
    extensionsPath: join(providerRoot, 'extensions'),
    sessionSocketDirectory,
    configPath: join(providerRoot, 'config.yaml'),
  };
}

export function prepareEditorSharedState(
  paths: EditorSharedStatePaths,
): Effect.Effect<void, ToolPrepareError> {
  return Effect.tryPromise({
    try: async () => {
      await mkdir(paths.userDataPath, { recursive: true });
      await mkdir(join(paths.userDataPath, 'User'), { recursive: true });
      await mkdir(paths.extensionsPath, { recursive: true });
      await mkdir(paths.sessionSocketDirectory, { recursive: true, mode: 0o700 });
      try {
        // `wx` rather than an exists-check: the write either creates the file
        // or reports that someone else already did, with no window in between.
        await writeFile(paths.configPath, codeServerConfig, { encoding: 'utf8', flag: 'wx' });
      } catch (cause) {
        if (!isExistingFile(cause)) throw cause;
      }
      try {
        // `wx` keeps this a seed-once default: `prepare` runs on both fresh
        // installs and receipt reuse, so overwriting here would wipe user edits.
        await writeFile(join(paths.userDataPath, 'User', 'settings.json'), codeServerUserSettings, {
          encoding: 'utf8',
          flag: 'wx',
        });
      } catch (cause) {
        if (!isExistingFile(cause)) throw cause;
      }
    },
    catch: (cause) =>
      new ToolPrepareError({
        what: 'the shared editor state directories could not be prepared',
        cause,
      }),
  }).pipe(Effect.withSpan('EditorSharedState.prepare'));
}

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const sessionSocketDirectory = runtimeSessionSocketDirectory();
  yield* Effect.addFinalizer(() =>
    Effect.ignore(
      Effect.tryPromise(() => rm(sessionSocketDirectory, { recursive: true, force: true })),
    ),
  );
  const paths = buildEditorSharedStatePaths(directory.paths.editorsPath, sessionSocketDirectory);
  return EditorSharedState.of({
    paths,
    prepare: prepareEditorSharedState(paths),
  });
});

/**
 * Owns the shared editor directories and the runtime's scoped session socket
 * directory. Shared by reference across `ToolProvisioning` (which runs
 * `prepare`) and `EditorContextService` (which reads `paths` and depends on
 * this service so shutdown removes the socket directory only after editor
 * processes have stopped).
 */
export class EditorSharedState extends Context.Service<
  EditorSharedState,
  {
    readonly paths: EditorSharedStatePaths;
    readonly prepare: Effect.Effect<void, ToolPrepareError>;
  }
>()('isagi/runtime/editor/EditorSharedState') {
  static readonly layer = Layer.effect(EditorSharedState, make);
}

function isExistingFile(cause: unknown) {
  return cause instanceof Error && (cause as { readonly code?: unknown }).code === 'EEXIST';
}
