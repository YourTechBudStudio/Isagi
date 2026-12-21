import { createHash, randomUUID } from 'node:crypto';
import {
  readFileSync,
  renameSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher,
} from 'node:fs';
import { basename, dirname, resolve } from 'node:path';

import {
  type Cause,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Queue,
  Ref,
  Schema,
  Semaphore,
  Stream,
} from 'effect';
import { Document, isMap, isScalar, type YAMLMap } from 'yaml';

import {
  agentHarnessSchema,
  agentHarnesses,
  appearanceThemeSchema,
  chatVerbositySchema,
  harnessInterfaceSchema,
  type AgentHarness,
  type AppearanceTheme,
  type ChatVerbosity,
  type HarnessInterface,
  type PatchConfigInput,
} from '@isagi/shared/contracts';
import {
  globalConfigDocumentValue,
  globalConfigPath,
  parseGlobalConfig,
  readGlobalConfigFile,
  type GlobalConfigReadFailure,
  type RuntimeConfigPtyBackend,
} from '@isagi/shared/global-config';

import {
  describeOperationalCause,
  describeSafely,
  safeSystemErrorCode,
  type SafeDescription,
  type SafeDiagnostic,
} from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import {
  defaultRuntimeConfig,
  parseAppearance,
  parseChat,
  parseHarnesses,
  parseRuntimeConfigWithWarnings,
  RuntimeConfigIssues,
  type RuntimeConfigShape,
  type RuntimeConfigWarning,
} from './policy.js';

export type RuntimeConfigSection = 'appearance' | 'chat' | 'harnesses';

export interface RuntimeConfigPatchResult {
  readonly prior: RuntimeConfigShape;
  readonly next: RuntimeConfigShape;
  readonly changedSections: ReadonlySet<RuntimeConfigSection>;
}

/**
 * Why `config.yaml` could not be used, kept to fields that cannot carry config text: an allowlisted
 * system error code, a YAML error code and position, or schema issue paths. Never a parser or schema
 * message, which can quote the file, and the file can hold inline keys.
 */
export type RuntimeConfigFailure =
  | { readonly reason: 'read_failed' | 'write_failed'; readonly errno: string | null }
  | {
      readonly reason: 'yaml_syntax';
      readonly yamlCode: string;
      readonly line: number | null;
      readonly column: number | null;
    }
  | { readonly reason: 'schema_invalid'; readonly issuePaths: ReadonlyArray<string> };

export class RuntimeConfigError
  extends Data.TaggedError('RuntimeConfigError')<{
    readonly path: string;
    readonly failure: RuntimeConfigFailure;
    /** Authored from `path` and `failure` only, so `Cause.pretty` at startup stays safe. */
    readonly message: string;
  }>
  implements SafeDiagnostic
{
  [describeSafely](): SafeDescription {
    return { label: this.message, cause: null };
  }
}

/** The only way to build a `RuntimeConfigError`: it composes the safe `message`. */
export function runtimeConfigError(path: string, failure: RuntimeConfigFailure) {
  return new RuntimeConfigError({
    path,
    failure,
    message: runtimeConfigFailureMessage(path, failure),
  });
}

function runtimeConfigFailureMessage(path: string, failure: RuntimeConfigFailure): string {
  switch (failure.reason) {
    case 'read_failed':
    case 'write_failed': {
      const verb = failure.reason === 'read_failed' ? 'read' : 'written';
      return `config.yaml could not be ${verb}${failure.errno ? ` (${failure.errno})` : ''}: ${path}`;
    }
    case 'yaml_syntax': {
      const at = failure.line === null ? '' : ` at ${failure.line}:${failure.column ?? 0}`;
      return `config.yaml is not valid YAML (${failure.yamlCode}${at}): ${path}`;
    }
    case 'schema_invalid':
      return `config.yaml is invalid at ${failure.issuePaths.join(', ')}: ${path}`;
  }
}

function ioFailure(reason: 'read_failed' | 'write_failed', cause: unknown): RuntimeConfigFailure {
  const code =
    typeof cause === 'object' && cause !== null ? (cause as { code?: unknown }).code : null;
  return { reason, errno: safeSystemErrorCode(code) };
}

/** The shared reader's failure with its system error code passed through the runtime's allowlist. */
function readFailure(failure: GlobalConfigReadFailure): RuntimeConfigFailure {
  return failure.reason === 'read_failed'
    ? { reason: 'read_failed', errno: safeSystemErrorCode(failure.systemErrorCode) }
    : failure;
}

export class RuntimeConfigConflict extends Data.TaggedError('RuntimeConfigConflict')<{
  readonly expectedRevision: string;
  readonly actualRevision: string;
}> {}

export class RuntimeHarnessConfigInvalid extends Data.TaggedError('RuntimeHarnessConfigInvalid')<{
  readonly diagnostic: string;
}> {}

const WATCH_DEBOUNCE_MS = 50;

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const events = yield* InternalEvents;
  const path = globalConfigPath(directory.paths.root);
  const {
    config: initial,
    digest: initialDigest,
    warnings,
  } = yield* readOrCreateRuntimeConfig(path);
  yield* logConfigWarnings(warnings);
  const state = yield* Ref.make(initial);
  const lastDigest = yield* Ref.make(initialDigest);
  const semaphore = yield* Semaphore.make(1);

  const reloadLiveSafeKeysFromDisk = semaphore.withPermits(1)(
    Effect.gen(function* () {
      const bytes = yield* readBytes(path).pipe(
        Effect.catch((error) =>
          Effect.logWarning('config.yaml could not be read during live reload').pipe(
            Effect.annotateLogs({ path, reason: error.failure.reason }),
            Effect.as(null as string | null),
          ),
        ),
      );
      if (bytes === null) return;
      const digest = identity(bytes);
      const previousDigest = yield* Ref.get(lastDigest);
      if (digest === previousDigest) return;
      yield* Ref.set(lastDigest, digest);

      const parsed = parseGlobalConfig(bytes);
      if (parsed.status === 'failed') {
        yield* Effect.logWarning('config.yaml edit ignored because YAML is invalid').pipe(
          Effect.annotateLogs({ path, reason: parsed.failure.reason }),
        );
        return;
      }
      const value = parsed.value;
      if (
        value !== null &&
        value !== undefined &&
        (typeof value !== 'object' || Array.isArray(value))
      ) {
        yield* Effect.logWarning('config.yaml edit ignored because root is not a mapping').pipe(
          Effect.annotateLogs({ path }),
        );
        return;
      }

      const current = yield* Ref.get(state);
      let nextAppearance = current.appearance;
      try {
        nextAppearance = parseAppearance(value);
      } catch (cause) {
        if (cause instanceof RuntimeConfigIssues) {
          yield* Effect.logWarning('config.yaml live reload ignored invalid appearance').pipe(
            Effect.annotateLogs({ path, issuePaths: cause.issuePaths.join(',') }),
          );
        } else {
          yield* Effect.logWarning('config.yaml live reload failed parsing appearance').pipe(
            Effect.annotateLogs({ path, cause: describeOperationalCause(cause) }),
          );
        }
      }

      let nextChat = current.chat;
      try {
        nextChat = parseChat(value);
      } catch (cause) {
        if (cause instanceof RuntimeConfigIssues) {
          yield* Effect.logWarning('config.yaml live reload ignored invalid chat').pipe(
            Effect.annotateLogs({ path, issuePaths: cause.issuePaths.join(',') }),
          );
        } else {
          yield* Effect.logWarning('config.yaml live reload failed parsing chat').pipe(
            Effect.annotateLogs({ path, cause: describeOperationalCause(cause) }),
          );
        }
      }

      const reloadWarnings: RuntimeConfigWarning[] = [];
      const parsedHarnesses = parseHarnesses(value, reloadWarnings);
      yield* logConfigWarnings(reloadWarnings);

      const nextHarnesses =
        parsedHarnesses.status === 'invalid'
          ? {
              ...current.harnesses,
              interfaces: parsedHarnesses.interfaces,
              options: parsedHarnesses.options,
            }
          : parsedHarnesses;

      const themeChanged = nextAppearance.theme !== current.appearance.theme;
      const verbosityChanged = nextChat.verbosity !== current.chat.verbosity;
      const policyChanged = nextHarnesses.revision !== current.harnesses.revision;
      const onboardingChanged =
        nextHarnesses.onboardingComplete !== current.harnesses.onboardingComplete;
      const interfacesChanged = agentHarnesses.some(
        (h) => nextHarnesses.interfaces[h] !== current.harnesses.interfaces[h],
      );
      const optionsChanged = agentHarnesses.some((h) => {
        const nextMap = nextHarnesses.options[h];
        const prevMap = current.harnesses.options[h];
        const nextKeys = Object.keys(nextMap);
        const prevKeys = Object.keys(prevMap);
        return (
          nextKeys.length !== prevKeys.length ||
          nextKeys.some((key) => nextMap[key] !== prevMap[key])
        );
      });

      if (
        !themeChanged &&
        !verbosityChanged &&
        !policyChanged &&
        !onboardingChanged &&
        !interfacesChanged &&
        !optionsChanged
      ) {
        return;
      }

      const next: RuntimeConfigShape = {
        ...current,
        appearance: nextAppearance,
        chat: nextChat,
        harnesses: nextHarnesses,
      };
      yield* Ref.set(state, next);

      if (themeChanged || verbosityChanged) {
        yield* events.publish({
          type: 'client_settings_changed',
          theme: next.appearance.theme,
          chatVerbosity: next.chat.verbosity,
        });
      }
      if (policyChanged) {
        yield* events.publish({ type: 'harness_policy_changed' });
      }
    }),
  );

  // Watch the parent directory so atomic rename replacements on macOS/Linux are observed.
  const scope = yield* Effect.scope;
  const reloadQueue = yield* Queue.unbounded<void, Cause.Done>();
  const configDir = dirname(path);
  const configFile = basename(path);
  let closed = false;
  let watcher: FSWatcher | null = null;

  // Every watcher event restarts the window; one reload runs once the directory has been quiet for WATCH_DEBOUNCE_MS.
  // Ending the queue flushes a pending event, so `closed` keeps shutdown from reloading.
  yield* Stream.fromQueue(reloadQueue).pipe(
    Stream.debounce(Duration.millis(WATCH_DEBOUNCE_MS)),
    Stream.runForEach(() =>
      Effect.suspend(() => (closed ? Effect.void : reloadLiveSafeKeysFromDisk)),
    ),
    Effect.forkIn(scope),
  );

  const scheduleReload = () => {
    if (closed) return;
    Queue.offerUnsafe(reloadQueue, undefined);
  };

  try {
    watcher = watch(configDir, (_eventType, filename) => {
      if (filename == null || filename === configFile) {
        scheduleReload();
      }
    });
    let watcherErrorLogged = false;
    watcher.on('error', (error) => {
      if (!watcherErrorLogged) {
        watcherErrorLogged = true;
        // Non-fatal: explicit mutations still work even if OS file watching degrades.
        void Effect.runPromise(
          Effect.logWarning('config.yaml file watcher reported an error').pipe(
            Effect.annotateLogs({ path, cause: describeOperationalCause(error) }),
          ),
        );
      }
    });
  } catch (error) {
    yield* Effect.logWarning('config.yaml file watcher could not be started').pipe(
      Effect.annotateLogs({ path, cause: describeOperationalCause(error) }),
    );
  }

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      closed = true;
      if (watcher !== null) {
        try {
          watcher.close();
        } catch {}
        watcher = null;
      }
    }).pipe(Effect.andThen(Queue.end(reloadQueue)), Effect.asVoid),
  );

  return RuntimeConfig.of({
    get: Ref.get(state),
    // One mutation at a time: each re-reads the file, so a second writer sees the first one's revision.
    patchConfig: Effect.fn('RuntimeConfig.patchConfig')(function* (input: PatchConfigInput) {
      const changedSections = patchedConfigSections(input);
      const bytes = yield* readBytes(path);
      const sourceIdentity = identity(bytes);
      const { document, config: current } = yield* readRuntimeConfigDocument(path, bytes);
      const prior = yield* Ref.get(state);

      if (hasPatchedHarnessFields(input.harnesses) || input.expectedPolicyRevision !== undefined) {
        if (current.harnesses.status === 'invalid')
          return yield* new RuntimeHarnessConfigInvalid({
            diagnostic: current.harnesses.diagnostic ?? 'Invalid harnesses configuration.',
          });
        if (
          input.expectedPolicyRevision !== undefined &&
          current.harnesses.revision !== input.expectedPolicyRevision
        )
          return yield* new RuntimeConfigConflict({
            expectedRevision: input.expectedPolicyRevision,
            actualRevision: current.harnesses.revision,
          });
      }

      yield* patchConfigInPlace(document, input, current, path);
      const nextBytes = document.toString();
      // Preserve edits made by an external YAML editor after this mutation read its source.
      const latest = yield* readBytes(path);
      if (identity(latest) !== sourceIdentity) {
        const { config: latestConfig } = yield* readRuntimeConfigDocument(path, latest);
        return yield* new RuntimeConfigConflict({
          expectedRevision: input.expectedPolicyRevision ?? current.harnesses.revision,
          actualRevision: latestConfig.harnesses.revision,
        });
      }
      const next = yield* decodeRuntimeConfig(path, yield* documentValue(path, document));
      yield* atomicWrite(path, nextBytes);
      yield* Ref.set(lastDigest, identity(nextBytes));
      yield* Ref.set(state, next);
      return { prior, next, changedSections };
    }, semaphore.withPermits(1)),

    updateHarnessInterface: Effect.fn('RuntimeConfig.updateHarnessInterface')(function* (input: {
      readonly harness: AgentHarness;
      readonly interface: HarnessInterface;
    }) {
      if (
        !Schema.is(agentHarnessSchema)(input.harness) ||
        !Schema.is(harnessInterfaceSchema)(input.interface)
      ) {
        return yield* runtimeConfigError(path, {
          reason: 'schema_invalid',
          issuePaths: [`harnesses.${String(input.harness)}.interface`],
        });
      }
      const bytes = yield* readBytes(path);
      const sourceIdentity = identity(bytes);
      const document = yield* parseDocumentOnly(path, bytes);
      yield* setYamlPath(
        document,
        ['harnesses', input.harness, 'interface'],
        input.interface,
        path,
      );
      const nextBytes = document.toString();
      const latest = yield* readBytes(path);
      if (identity(latest) !== sourceIdentity) {
        // Re-read and re-apply once on concurrent file change.
        const latestDoc = yield* parseDocumentOnly(path, latest);
        yield* setYamlPath(
          latestDoc,
          ['harnesses', input.harness, 'interface'],
          input.interface,
          path,
        );
        const retryBytes = latestDoc.toString();
        yield* atomicWrite(path, retryBytes);
        yield* Ref.set(lastDigest, identity(retryBytes));
      } else {
        yield* atomicWrite(path, nextBytes);
        yield* Ref.set(lastDigest, identity(nextBytes));
      }
      const current = yield* Ref.get(state);
      const next: RuntimeConfigShape = {
        ...current,
        harnesses: {
          ...current.harnesses,
          interfaces: {
            ...current.harnesses.interfaces,
            [input.harness]: input.interface,
          },
        },
      };
      yield* Ref.set(state, next);
      return next;
    }, semaphore.withPermits(1)),

    updateClientSettings: Effect.fn('RuntimeConfig.updateClientSettings')(function* (input: {
      readonly appearance?: { readonly theme: AppearanceTheme } | undefined;
      readonly chat?: { readonly verbosity: ChatVerbosity } | undefined;
    }) {
      if (input.appearance === undefined && input.chat === undefined) {
        return yield* runtimeConfigError(path, {
          reason: 'schema_invalid',
          issuePaths: ['clientSettings'],
        });
      }
      if (
        input.appearance !== undefined &&
        !Schema.is(appearanceThemeSchema)(input.appearance.theme)
      ) {
        return yield* runtimeConfigError(path, {
          reason: 'schema_invalid',
          issuePaths: ['appearance.theme'],
        });
      }
      if (input.chat !== undefined && !Schema.is(chatVerbositySchema)(input.chat.verbosity)) {
        return yield* runtimeConfigError(path, {
          reason: 'schema_invalid',
          issuePaths: ['chat.verbosity'],
        });
      }

      const applyEdits = (doc: Document) =>
        Effect.gen(function* () {
          if (input.appearance !== undefined) {
            yield* setYamlPath(doc, ['appearance', 'theme'], input.appearance.theme, path);
          }
          if (input.chat !== undefined) {
            yield* setYamlPath(doc, ['chat', 'verbosity'], input.chat.verbosity, path);
          }
        });

      const bytes = yield* readBytes(path);
      const sourceIdentity = identity(bytes);
      const document = yield* parseDocumentOnly(path, bytes);
      yield* applyEdits(document);
      const nextBytes = document.toString();
      const latest = yield* readBytes(path);
      if (identity(latest) !== sourceIdentity) {
        const latestDoc = yield* parseDocumentOnly(path, latest);
        yield* applyEdits(latestDoc);
        const retryBytes = latestDoc.toString();
        yield* atomicWrite(path, retryBytes);
        yield* Ref.set(lastDigest, identity(retryBytes));
      } else {
        yield* atomicWrite(path, nextBytes);
        yield* Ref.set(lastDigest, identity(nextBytes));
      }

      const current = yield* Ref.get(state);
      const next: RuntimeConfigShape = {
        ...current,
        appearance: input.appearance ? { theme: input.appearance.theme } : current.appearance,
        chat: input.chat ? { verbosity: input.chat.verbosity } : current.chat,
      };
      yield* Ref.set(state, next);
      if (
        next.appearance.theme !== current.appearance.theme ||
        next.chat.verbosity !== current.chat.verbosity
      ) {
        yield* events.publish({
          type: 'client_settings_changed',
          theme: next.appearance.theme,
          chatVerbosity: next.chat.verbosity,
        });
      }
      return next;
    }, semaphore.withPermits(1)),
  });
});

export class RuntimeConfig extends Context.Service<
  RuntimeConfig,
  {
    readonly get: Effect.Effect<RuntimeConfigShape>;
    readonly patchConfig: (
      input: PatchConfigInput,
    ) => Effect.Effect<
      RuntimeConfigPatchResult,
      RuntimeConfigError | RuntimeConfigConflict | RuntimeHarnessConfigInvalid
    >;
    readonly updateHarnessInterface: (input: {
      readonly harness: AgentHarness;
      readonly interface: HarnessInterface;
    }) => Effect.Effect<RuntimeConfigShape, RuntimeConfigError>;
    readonly updateClientSettings: (input: {
      readonly appearance?: { readonly theme: AppearanceTheme } | undefined;
      readonly chat?: { readonly verbosity: ChatVerbosity } | undefined;
    }) => Effect.Effect<RuntimeConfigShape, RuntimeConfigError>;
  }
>()('isagi/runtime/runtime-config/RuntimeConfig') {
  static readonly layerNoDeps = Layer.effect(RuntimeConfig, make);
  static readonly layer = RuntimeConfig.layerNoDeps.pipe(Layer.provide(InternalEvents.layer));
}

function logConfigWarnings(warnings: readonly RuntimeConfigWarning[]) {
  return Effect.forEach(
    warnings,
    (warning) =>
      Effect.logWarning('Ignored invalid optional config field; using default').pipe(
        Effect.annotateLogs({ path: warning.path, reason: warning.reason }),
      ),
    { discard: true },
  );
}

function readOrCreateRuntimeConfig(path: string) {
  return Effect.gen(function* () {
    const read = yield* Effect.sync(() => readGlobalConfigFile(path));
    if (read.status === 'failed')
      return yield* Effect.fail(runtimeConfigError(path, readFailure(read.failure)));
    if (read.status === 'missing') {
      const document = new Document({ pty: { backend: defaultRuntimeConfig.pty.backend } });
      const content = document.toString();
      yield* Effect.try({
        try: () => writeFileSync(path, content, 'utf8'),
        catch: (cause) => runtimeConfigError(path, ioFailure('write_failed', cause)),
      });
      return {
        config: defaultRuntimeConfig,
        digest: identity(content),
        warnings: [] as readonly RuntimeConfigWarning[],
      };
    }
    const bytes = yield* readBytes(path);
    const { config, warnings } = yield* decodeRuntimeConfigWithWarnings(path, read.value);
    return { config, digest: identity(bytes), warnings };
  });
}

function decodeRuntimeConfig(path: string, value: unknown) {
  return decodeRuntimeConfigWithWarnings(path, value).pipe(Effect.map((r) => r.config));
}

function decodeRuntimeConfigWithWarnings(path: string, value: unknown) {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(parseRuntimeConfigWithWarnings(value));
    } catch (cause) {
      // Anything else `parseRuntimeConfig` throws is a defect, not a config failure.
      return cause instanceof RuntimeConfigIssues
        ? Effect.fail(
            runtimeConfigError(path, { reason: 'schema_invalid', issuePaths: cause.issuePaths }),
          )
        : Effect.die(cause);
    }
  });
}

function readBytes(path: string) {
  return Effect.try({
    try: () => readFileSync(path, 'utf8'),
    catch: (cause) => runtimeConfigError(path, ioFailure('read_failed', cause)),
  });
}

function parseDocumentOnly(path: string, bytes: string) {
  const parsed = parseGlobalConfig(bytes);
  if (parsed.status === 'failed') {
    return Effect.fail(runtimeConfigError(path, readFailure(parsed.failure)));
  }
  return Effect.succeed(parsed.document);
}

/** The document as plain values, with a conversion failure as a safe `RuntimeConfigError`. */
function documentValue(path: string, document: Document) {
  const converted = globalConfigDocumentValue(document);
  return converted.status === 'converted'
    ? Effect.succeed(converted.value)
    : Effect.fail(runtimeConfigError(path, readFailure(converted.failure)));
}

/** Parses and converts `bytes`, then decodes the config: every failure is a safe `RuntimeConfigError`. */
function readRuntimeConfigDocument(path: string, bytes: string) {
  return Effect.gen(function* () {
    const parsed = parseGlobalConfig(bytes);
    if (parsed.status === 'failed')
      return yield* Effect.fail(runtimeConfigError(path, readFailure(parsed.failure)));
    const config = yield* decodeRuntimeConfig(path, parsed.value);
    return { document: parsed.document, config };
  });
}

/**
 * Safely patches a YAML AST path on `document`:
 * - Initializes an empty or null root to `{}`; refuses scalar/sequence roots with `schema_invalid`.
 * - Replaces missing or null-scalar intermediate nodes with `{}` while migrating comments.
 * - Refuses non-null scalar or sequence intermediate nodes with `schema_invalid`.
 */
export function setYamlPath(
  document: Document,
  pathSegments: readonly [string, ...string[]],
  value: unknown,
  configPath: string,
): Effect.Effect<void, RuntimeConfigError> {
  return Effect.suspend(() => {
    const root = document.contents;
    let current: YAMLMap;
    if (root === null || root === undefined) {
      current = document.createNode({}) as YAMLMap;
      document.contents = current;
    } else if (isScalar(root) && root.value === null) {
      const nextRoot = document.createNode({}) as YAMLMap;
      if (root.comment) nextRoot.comment = root.comment;
      if (root.commentBefore) nextRoot.commentBefore = root.commentBefore;
      document.contents = nextRoot;
      current = nextRoot;
    } else if (isMap(root)) {
      current = root;
    } else {
      return Effect.fail(
        runtimeConfigError(configPath, {
          reason: 'schema_invalid',
          issuePaths: [pathSegments.join('.')],
        }),
      );
    }

    for (let i = 0; i < pathSegments.length - 1; i++) {
      const segment = pathSegments[i]!;
      const existing = current.get(segment, true);
      if (existing === undefined) {
        const nextMap = document.createNode({}) as YAMLMap;
        current.set(segment, nextMap);
        current = nextMap;
      } else if (isScalar(existing) && existing.value === null) {
        const nextMap = document.createNode({}) as YAMLMap;
        if (existing.comment) nextMap.comment = existing.comment;
        if (existing.commentBefore) nextMap.commentBefore = existing.commentBefore;
        current.set(segment, nextMap);
        current = nextMap;
      } else if (isMap(existing)) {
        current = existing;
      } else {
        return Effect.fail(
          runtimeConfigError(configPath, {
            reason: 'schema_invalid',
            issuePaths: [pathSegments.slice(0, i + 1).join('.')],
          }),
        );
      }
    }

    const leaf = pathSegments[pathSegments.length - 1]!;
    current.set(leaf, value);
    return Effect.void;
  });
}

export function hasPatchedHarnessFields(harnesses: PatchConfigInput['harnesses']): boolean {
  return (
    harnesses !== undefined &&
    agentHarnesses.some((harness) => {
      const entry = harnesses[harness];
      return (
        entry !== undefined &&
        (entry.enabled !== undefined ||
          entry.installIsagiDocs !== undefined ||
          entry.interface !== undefined)
      );
    })
  );
}

function patchedConfigSections(input: PatchConfigInput): ReadonlySet<RuntimeConfigSection> {
  const sections = new Set<RuntimeConfigSection>();
  if (input.appearance?.theme !== undefined) sections.add('appearance');
  if (input.chat?.verbosity !== undefined) sections.add('chat');
  if (hasPatchedHarnessFields(input.harnesses)) {
    sections.add('harnesses');
  }
  return sections;
}

function patchConfigInPlace(
  document: Document,
  input: PatchConfigInput,
  current: RuntimeConfigShape,
  configPath: string,
) {
  return Effect.gen(function* () {
    if (input.appearance?.theme !== undefined) {
      yield* setYamlPath(document, ['appearance', 'theme'], input.appearance.theme, configPath);
    }
    if (input.chat?.verbosity !== undefined) {
      yield* setYamlPath(document, ['chat', 'verbosity'], input.chat.verbosity, configPath);
    }
    if (input.harnesses !== undefined) {
      for (const harness of agentHarnesses) {
        const entry = input.harnesses[harness];
        if (entry === undefined) continue;
        const effectiveEnabled = entry.enabled ?? current.harnesses.policy[harness].enabled;
        if (entry.enabled !== undefined) {
          yield* setYamlPath(
            document,
            ['harnesses', harness, 'enabled'],
            entry.enabled,
            configPath,
          );
        }
        if (!effectiveEnabled) {
          if (entry.enabled === false || entry.installIsagiDocs !== undefined) {
            yield* setYamlPath(
              document,
              ['harnesses', harness, 'installIsagiDocs'],
              false,
              configPath,
            );
          }
        } else if (entry.installIsagiDocs !== undefined) {
          yield* setYamlPath(
            document,
            ['harnesses', harness, 'installIsagiDocs'],
            entry.installIsagiDocs,
            configPath,
          );
        }
        if (entry.interface !== undefined) {
          yield* setYamlPath(
            document,
            ['harnesses', harness, 'interface'],
            entry.interface,
            configPath,
          );
        }
      }
    }
    if (isMap(document.contents)) {
      const index = document.contents.items.findIndex(
        (pair) => isScalar(pair.key) && pair.key.value === 'onboardingComplete',
      );
      if (index !== -1) {
        const removed = document.contents.items[index]!;
        const leadingComment = isScalar(removed.key) ? removed.key.commentBefore : undefined;
        document.contents.items.splice(index, 1);
        if (leadingComment) {
          const nextPair = document.contents.items[index];
          if (nextPair && isScalar(nextPair.key)) {
            nextPair.key.commentBefore = nextPair.key.commentBefore
              ? `${leadingComment}\n${nextPair.key.commentBefore}`
              : leadingComment;
          } else {
            document.commentBefore = document.commentBefore
              ? `${document.commentBefore}\n${leadingComment}`
              : leadingComment;
          }
        }
      }
    }
  });
}

function atomicWrite(path: string, content: string) {
  return Effect.try({
    try: () => {
      const temp = resolve(dirname(path), `.config.yaml.isagi-${randomUUID()}`);
      try {
        writeFileSync(temp, content, { encoding: 'utf8', flag: 'wx' });
        renameSync(temp, path);
      } catch (error) {
        try {
          unlinkSync(temp);
        } catch {}
        throw error;
      }
    },
    catch: (cause) => runtimeConfigError(path, ioFailure('write_failed', cause)),
  });
}

function identity(bytes: string) {
  return createHash('sha256').update(bytes).digest('hex');
}

export type { RuntimeConfigPtyBackend, RuntimeConfigShape };
