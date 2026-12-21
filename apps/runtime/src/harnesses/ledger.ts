import {
  constants,
  chmodSync,
  closeSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

import { Context, Data, Effect, Layer, Result, Schema, SchemaIssue } from 'effect';

import { agentHarnessSchema, type AgentHarness } from '@isagi/shared/contracts';

import {
  describeOperationalCause,
  describeSafely,
  type SafeDiagnostic,
} from '../platform/diagnostics/index.js';
import {
  DataDirectory,
  emptyOrphanSweepStats,
  isIdName,
  listOrphanCandidates,
  openCollectorRoot,
  sweepOrphans,
  type OrphanSweepStats,
} from '../platform/persistence/index.js';

// Below the data root; the folder writer and the orphan-folder collector share it.
const artifactRootSegments = ['sessions', 'agent-sessions'] as const;

/** The legacy (v1) `harness.json`, which carried the native session ID. Read only, as a resume seed. */
interface AgentSessionHarnessMetadataV1 {
  readonly schemaVersion: 1;
  readonly harnessSessionId: string | null;
  readonly updatedAt: string;
}

export interface AgentSessionHarnessJsonlRecord {
  readonly schemaVersion: 1;
  readonly recordedAt: string;
  readonly agentSessionId: number;
  readonly harnessSessionId: string;
  readonly ptyProcessId: number | null;
  readonly sdkExecutionId: string | null;
  readonly harness: AgentHarness;
  readonly nativeEvent: string;
  readonly event: unknown;
}

export class AgentSessionArtifactError
  extends Data.TaggedError('AgentSessionArtifactError')<{
    readonly code: 'metadata_init_failed' | 'jsonl_init_failed' | 'artifact_permissions_insecure';
    readonly agentSessionId: number;
    readonly path: string;
    readonly cause: unknown;
  }>
  implements SafeDiagnostic
{
  // The path is deliberately left out: it is user data, and callers log it as its own field.
  [describeSafely]() {
    return { label: `Harness artifact operation failed (${this.code})`, cause: this.cause };
  }
}

/**
 * Why the artifact policy refused a path it was about to read or write. Each reason keeps the
 * message the policy used to throw, because a refused marker read persists that message as the
 * session's status reason (`diagnosticForInvalidMetadata`).
 */
const artifactPathRejections = {
  not_real_directory: 'Harness artifact directory is not a real directory.',
  directory_permissions_insecure: 'Harness artifact directory permissions are insecure.',
  not_regular_directory: 'Harness artifact path is not a regular directory.',
  not_regular_file: 'Harness artifact path is not a regular file.',
  opened_not_regular_file: 'Harness artifact is not a regular file.',
  file_permissions_insecure: 'Harness artifact permissions are insecure.',
  nofollow_unavailable: 'Secure no-follow file writes are unavailable.',
} as const;

class HarnessArtifactPathRejected
  extends Data.TaggedError('HarnessArtifactPathRejected')<{
    readonly reason: keyof typeof artifactPathRejections;
  }>
  implements SafeDiagnostic
{
  override get message() {
    return artifactPathRejections[this.reason];
  }

  [describeSafely]() {
    return { label: `Harness artifact path rejected (${this.reason})`, cause: null };
  }
}

function rejectArtifactPath(reason: keyof typeof artifactPathRejections): never {
  throw new HarnessArtifactPathRejected({ reason });
}

const make = Effect.gen(function* () {
  const directory = yield* DataDirectory;
  const root = join(directory.paths.root, ...artifactRootSegments);
  yield* Effect.try(() => ensureSecureArtifactDirectory(root)).pipe(
    Effect.catchTag('UnknownError', (error) =>
      Effect.logWarning(
        'Harness artifact root could not be secured; observation will degrade.',
      ).pipe(Effect.annotateLogs({ root, cause: describeOperationalCause(error.cause) })),
    ),
  );

  const service = AgentSessionArtifacts.of({
    paths: (input) => artifactPaths(root, input),
    initializeMarker: Effect.fn('AgentSessionArtifacts.initializeMarker')(
      function* (agentSessionId) {
        const paths = artifactPaths(root, { agentSessionId });
        return yield* Effect.try({
          try: () => {
            ensureSecureArtifactDirectory(root);
            ensureSecureArtifactDirectory(paths.directory);
            writeSecureArtifactFile(paths.markerPath, encodeMarkerV2(new Date().toISOString()));
          },
          catch: (cause) =>
            new AgentSessionArtifactError({
              code: 'metadata_init_failed',
              agentSessionId,
              path: paths.markerPath,
              cause,
            }),
        });
      },
    ),
    prepareProcessArtifacts: Effect.fn('AgentSessionArtifacts.prepareProcessArtifacts')(
      function* (input) {
        const paths = artifactPaths(root, input);
        return yield* Effect.try({
          try: () => {
            ensureSecureArtifactDirectory(root);
            ensureSecureArtifactDirectory(paths.directory);
            return paths;
          },
          catch: (cause) =>
            new AgentSessionArtifactError({
              code: 'jsonl_init_failed',
              agentSessionId: input.agentSessionId,
              path: paths.directory,
              cause,
            }),
        });
      },
    ),
    // Read on every session entry build and fresh refresh, and on every launch, so it is not traced.
    readMarker: (agentSessionId) =>
      Effect.sync(() => readMarkerFile(artifactPaths(root, { agentSessionId }))),
    listAgentSessionIds: Effect.try({
      try: () => {
        assertSecureArtifactPath(root, 'directory');
        return readdirSync(root, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => Number(entry.name))
          .filter((id) => Number.isSafeInteger(id) && id > 0);
      },
      catch: (cause) => cause,
    }).pipe(
      // Inventory is best effort: a missing root is an empty inventory, anything else degrades to one too.
      Effect.catch((error) =>
        isMissingFileError(error)
          ? Effect.succeed([])
          : Effect.logWarning('Harness artifact inventory is unavailable').pipe(
              Effect.annotateLogs({ root, cause: describeOperationalCause(error) }),
              Effect.as([]),
            ),
      ),
    ),
    collectOrphanFolders: Effect.fn('AgentSessionArtifacts.collectOrphanFolders')(
      function* (input) {
        const label = 'agent session folder';
        const opened = yield* openCollectorRoot(directory.paths.root, artifactRootSegments, label);
        if (opened.status !== 'ready') return emptyOrphanSweepStats;
        const listing = yield* listOrphanCandidates(opened.directory, 'directory', isIdName, label);
        if (listing.status !== 'listed') return emptyOrphanSweepStats;
        return yield* sweepOrphans({
          label,
          candidates: listing.candidates,
          isLive: (candidate) => input.liveIds.has(Number(candidate.name)),
          minAgeMs: input.minAgeMs,
          nowMs: input.nowMs,
        });
      },
    ),
  });

  return service;
});

export class AgentSessionArtifacts extends Context.Service<
  AgentSessionArtifacts,
  {
    readonly paths: (input: { readonly agentSessionId: number }) => SessionFolder;
    /** Writes the v2 marker, once, when the session is created. It carries no identity. */
    readonly initializeMarker: (
      agentSessionId: number,
    ) => Effect.Effect<void, AgentSessionArtifactError>;
    /** Ensures the folder exists before a process's first append. */
    readonly prepareProcessArtifacts: (input: {
      readonly agentSessionId: number;
    }) => Effect.Effect<SessionFolder, AgentSessionArtifactError>;
    readonly readMarker: (agentSessionId: number) => Effect.Effect<MarkerRead>;
    readonly listAgentSessionIds: Effect.Effect<readonly number[]>;
    /**
     * Deletes session folders that no `agent_sessions` row references once they are older than
     * `minAgeMs`. Deleting a session removes its row only; this collector reclaims the folder later.
     */
    readonly collectOrphanFolders: (input: {
      readonly liveIds: ReadonlySet<number>;
      readonly minAgeMs: number;
      readonly nowMs: number;
    }) => Effect.Effect<OrphanSweepStats>;
  }
>()('isagi/runtime/harnesses/AgentSessionArtifacts') {
  static readonly layer = Layer.effect(AgentSessionArtifacts, make);
}

function artifactPaths(root: string, input: { readonly agentSessionId: number }): SessionFolder {
  return sessionFolder(join(root, String(input.agentSessionId)));
}

function ensureSecureArtifactDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const stat = lstatSync(path);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    rejectArtifactPath('not_real_directory');
  }
  if (process.platform === 'win32') return;
  // `mkdir` leaves an existing directory's mode untouched, so every write path
  // deliberately re-applies the sensitive-artifact policy.
  chmodSync(path, 0o700);
  const secured = lstatSync(path);
  if ((secured.mode & 0o777) !== 0o700) {
    rejectArtifactPath('directory_permissions_insecure');
  }
}

function assertSecureArtifactPath(path: string, kind: 'directory' | 'file') {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink() || (kind === 'directory' ? !stat.isDirectory() : !stat.isFile())) {
    rejectArtifactPath(kind === 'directory' ? 'not_regular_directory' : 'not_regular_file');
  }
}

function writeSecureArtifactFile(path: string, content: string) {
  try {
    assertSecureArtifactPath(path, 'file');
    if (process.platform !== 'win32') chmodSync(path, 0o600);
  } catch (error) {
    if (!isMissingFileError(error)) throw error;
  }
  if (process.platform !== 'win32' && !constants.O_NOFOLLOW) {
    rejectArtifactPath('nofollow_unavailable');
  }
  const fd = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_TRUNC |
      (process.platform === 'win32' ? 0 : constants.O_NOFOLLOW),
    0o600,
  );
  try {
    if (!fstatSync(fd).isFile()) rejectArtifactPath('opened_not_regular_file');
    writeFileSync(fd, content, 'utf8');
    if (process.platform === 'win32') return;
    chmodSync(path, 0o600);
    if ((lstatSync(path).mode & 0o777) !== 0o600) {
      rejectArtifactPath('file_permissions_insecure');
    }
  } finally {
    // `writeFileSync` does not own a caller-provided descriptor.
    closeSync(fd);
  }
}

export function parseJsonlRecord(line: string): AgentSessionHarnessJsonlRecord | null {
  const parsed = JSON.parse(line) as unknown;
  if (!parsed || typeof parsed !== 'object') return null;
  const record = parsed as Record<string, unknown>;
  if (record.schemaVersion !== 1) return null;
  if (typeof record.recordedAt !== 'string' || !record.recordedAt) return null;
  if (!isPositiveInteger(record.agentSessionId)) return null;
  if (typeof record.harnessSessionId !== 'string' || !record.harnessSessionId) return null;
  if (
    record.ptyProcessId !== undefined &&
    record.ptyProcessId !== null &&
    !isPositiveInteger(record.ptyProcessId)
  ) {
    return null;
  }
  const sdkExecutionId = optionalNonEmptyString(record.sdkExecutionId);
  if (sdkExecutionId === undefined) return null;
  if (!Schema.is(agentHarnessSchema)(record.harness)) return null;
  if (typeof record.nativeEvent !== 'string' || !record.nativeEvent) return null;
  if (!('event' in record)) return null;
  return {
    schemaVersion: 1,
    recordedAt: record.recordedAt,
    agentSessionId: record.agentSessionId,
    harnessSessionId: record.harnessSessionId,
    ptyProcessId: record.ptyProcessId ?? null,
    sdkExecutionId,
    harness: record.harness,
    nativeEvent: record.nativeEvent,
    event: record.event,
  };
}

/** Missing or `null` reads as `null`; anything but a non-empty string is invalid (`undefined`). */
function optionalNonEmptyString(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  return typeof value === 'string' && value ? value : undefined;
}

function isPositiveInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/**
 * The legacy v1 `harness.json`. Unknown keys are accepted and dropped; `harnessSessionId` is required and is
 * `null` when no native session was recorded.
 */
const harnessMetadataSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  harnessSessionId: Schema.NullOr(Schema.NonEmptyString),
  updatedAt: Schema.NonEmptyString,
});

const formatMetadataIssue = SchemaIssue.makeFormatterStandardSchemaV1();

/**
 * Decodes the text of a v1 `harness.json`.
 *
 * It accepts exactly what the hand-written parser it replaced accepted, and words each rejection
 * the same way, because the diagnostic is persisted and shown as the session's status reason. The
 * schema checks its keys in declaration order and stops at the first problem, which is the order
 * the old parser checked them in.
 */
function decodeHarnessMetadata(
  raw: string,
):
  | { readonly status: 'valid'; readonly metadata: AgentSessionHarnessMetadataV1 }
  | { readonly status: 'invalid'; readonly diagnostic: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { status: 'invalid', diagnostic: diagnosticForInvalidMetadata(error) };
  }
  const decoded = Schema.decodeUnknownResult(harnessMetadataSchema)(parsed);
  if (Result.isSuccess(decoded)) return { status: 'valid', metadata: decoded.success };
  const [key] = formatMetadataIssue(decoded.failure.issue).issues[0]?.path ?? [];
  return {
    status: 'invalid',
    diagnostic: `Invalid harness metadata: ${metadataProblem(parsed, key)}`,
  };
}

function metadataProblem(parsed: unknown, key: unknown) {
  switch (key) {
    case 'harnessSessionId':
      return 'Invalid harnessSessionId.';
    case 'updatedAt':
      return 'Invalid updatedAt.';
    case 'schemaVersion':
      return 'Unsupported metadata schema version.';
    default:
      // The schema rejects an array as a whole; the old parser saw an object without a schema version.
      return parsed !== null && typeof parsed === 'object'
        ? 'Unsupported metadata schema version.'
        : 'Metadata must be an object.';
  }
}

function isMissingFileError(error: unknown) {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error as { readonly code?: unknown }).code === 'ENOENT'
  );
}

function diagnosticForInvalidMetadata(error: unknown) {
  return error instanceof Error && error.message
    ? `Invalid harness metadata: ${error.message}`
    : 'Invalid harness metadata.';
}

/**
 * Every file of one agent session's folder, by role. Each harness tails its own `*.harness.jsonl` files under
 * `directory`; the PTY capture and the SDK recorder append the two runtime files.
 */
export interface SessionFolder {
  readonly directory: string;
  readonly markerPath: string;
  readonly programStatusPath: string;
  readonly sdkEventsPath: string;
  readonly approvedPlanPath: string;
  /** The model, effort and approval mode the person chose for the session's SDK controller. */
  readonly chosenSettingsPath: string;
  /** The GUI transcript's markers and prompt tags, re-placed when the session is resumed. */
  readonly transcriptMarksPath: string;
  /** Optional durable rewind point when an in-place rewind awaits the next prompt. */
  readonly rewindStatePath: string;
  /** Opened chat artifacts persisted per native harness session ID for Overview. */
  readonly openedArtifactsPath: string;
}

export function sessionFolder(directory: string): SessionFolder {
  return {
    directory,
    markerPath: join(directory, 'harness.json'),
    programStatusPath: join(directory, 'program-status.jsonl'),
    sdkEventsPath: join(directory, 'sdk-events.jsonl'),
    approvedPlanPath: join(directory, 'approved-plan.json'),
    chosenSettingsPath: join(directory, 'gui-settings.json'),
    transcriptMarksPath: join(directory, 'transcript-markers.jsonl'),
    rewindStatePath: join(directory, 'rewind-point.json'),
    openedArtifactsPath: join(directory, 'opened-artifacts.json'),
  };
}

/** Resolves one agent session's ledger folder under `dataRoot`, sharing the collector's root layout. */
export function agentSessionFolder(dataRoot: string, agentSessionId: number): SessionFolder {
  return sessionFolder(join(dataRoot, ...artifactRootSegments, String(agentSessionId)));
}

/** `harness.json`, read: v2 is written at creation and carries no identity; v1 may carry a legacy native ID. */
export type MarkerRead =
  | { readonly status: 'valid'; readonly version: 2 }
  | { readonly status: 'valid'; readonly version: 1; readonly legacySeed: string | null }
  | { readonly status: 'missing'; readonly path: string }
  | { readonly status: 'invalid'; readonly path: string; readonly diagnostic: string };

const markerV2Schema = Schema.Struct({
  schemaVersion: Schema.Literal(2),
  createdAt: Schema.NonEmptyString,
});

/** The v2 marker's text. Session creation writes it once. */
export function encodeMarkerV2(createdAt: string): string {
  return `${JSON.stringify({ schemaVersion: 2, createdAt }, null, 2)}\n`;
}

/** Decodes a marker's text as v2, else as v1 with the same diagnostics `decodeHarnessMetadata` gives. */
export function decodeMarker(
  raw: string,
  path: string,
): Exclude<MarkerRead, { readonly status: 'missing' }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { status: 'invalid', path, diagnostic: diagnosticForInvalidMetadata(error) };
  }
  if (
    parsed !== null &&
    typeof parsed === 'object' &&
    (parsed as { readonly schemaVersion?: unknown }).schemaVersion === 2
  ) {
    return Schema.is(markerV2Schema)(parsed)
      ? { status: 'valid', version: 2 }
      : { status: 'invalid', path, diagnostic: 'Invalid harness metadata: Invalid createdAt.' };
  }
  const v1 = decodeHarnessMetadata(raw);
  return v1.status === 'valid'
    ? { status: 'valid', version: 1, legacySeed: v1.metadata.harnessSessionId }
    : { status: 'invalid', path, diagnostic: v1.diagnostic };
}

/** Reads a session's marker from disk; a refused path reads as invalid, with the policy's message. */
export function readMarkerFile(folder: SessionFolder): MarkerRead {
  let raw: string;
  try {
    assertSecureArtifactPath(folder.directory, 'directory');
    assertSecureArtifactPath(folder.markerPath, 'file');
    raw = readFileSync(folder.markerPath, 'utf8');
  } catch (error) {
    if (isMissingFileError(error)) return { status: 'missing', path: folder.markerPath };
    return {
      status: 'invalid',
      path: folder.markerPath,
      diagnostic: diagnosticForInvalidMetadata(error),
    };
  }
  return decodeMarker(raw, folder.markerPath);
}
