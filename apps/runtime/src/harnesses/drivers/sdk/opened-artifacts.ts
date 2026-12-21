import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect, Result, Schema } from 'effect';

import { artifactDescriptorSchema, type ArtifactDescriptorWire } from '@isagi/shared/contracts';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';

const openedArtifactsStoreSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  byNativeSessionId: Schema.Record(Schema.String, Schema.Array(artifactDescriptorSchema)),
});

type OpenedArtifactsStore = typeof openedArtifactsStoreSchema.Type;

const emptyOpenedArtifactsStore: OpenedArtifactsStore = {
  schemaVersion: 1,
  byNativeSessionId: {},
};

function isFileNotFoundError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false;
  const code = (error as { readonly code?: unknown }).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function readOpenedArtifactsStore(path: string): Effect.Effect<OpenedArtifactsStore> {
  return Effect.try({
    try: () => readFileSync(path, 'utf8'),
    catch: (cause) => cause,
  }).pipe(
    Effect.flatMap((raw) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (cause) {
        return Effect.logWarning(
          'Opened artifacts ledger is corrupt JSON; degrading to empty',
        ).pipe(
          Effect.annotateLogs({ path, cause: describeOperationalCause(cause) }),
          Effect.as(emptyOpenedArtifactsStore),
        );
      }
      const decoded = Schema.decodeUnknownResult(openedArtifactsStoreSchema)(parsed);
      if (Result.isFailure(decoded)) {
        return Effect.logWarning(
          'Opened artifacts ledger has invalid schema; degrading to empty',
        ).pipe(Effect.annotateLogs({ path }), Effect.as(emptyOpenedArtifactsStore));
      }
      return Effect.succeed(decoded.success);
    }),
    Effect.catch((cause) =>
      isFileNotFoundError(cause)
        ? Effect.succeed(emptyOpenedArtifactsStore)
        : Effect.logWarning('Failed to read opened artifacts ledger; degrading to empty').pipe(
            Effect.annotateLogs({ path, cause: describeOperationalCause(cause) }),
            Effect.as(emptyOpenedArtifactsStore),
          ),
    ),
  );
}

function writeOpenedArtifactsStoreAtomically(
  path: string,
  store: OpenedArtifactsStore,
): Effect.Effect<void, ToolFault> {
  return Effect.try({
    try: () => {
      const dir = dirname(path);
      mkdirSync(dir, { recursive: true });
      const tmpPath = join(dir, `.opened-artifacts.${randomUUID()}.tmp`);
      try {
        writeFileSync(tmpPath, `${JSON.stringify(store, null, 2)}\n`, 'utf8');
        renameSync(tmpPath, path);
      } catch (error) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Best-effort cleanup of temp file.
        }
        throw error;
      }
    },
    catch: (cause) =>
      new ToolFault({
        reason: `OpenedArtifactsWriteFailed: ${describeOperationalCause(cause)}`,
      }),
  });
}

/** Reads the persisted opened-artifacts list for one native session ID, degrading cleanly to empty. */
export function readOpenedArtifacts(
  path: string | null | undefined,
  sessionId: string | null,
): Effect.Effect<readonly ArtifactDescriptorWire[]> {
  if (!path || !sessionId) return Effect.succeed([]);
  return readOpenedArtifactsStore(path).pipe(
    Effect.map((store) => store.byNativeSessionId[sessionId] ?? []),
  );
}

/**
 * Records an opened artifact for one native session ID, deduplicating in place by `key` and
 * stamping runtime-owned `openedAt` (preserving original `openedAt` on re-open). When `sessionId`
 * is `null`, returns an empty list without writing to disk.
 */
export function upsertOpenedArtifact(input: {
  readonly path: string | null | undefined;
  readonly sessionId: string | null;
  readonly current: readonly ArtifactDescriptorWire[];
  readonly artifact: ArtifactDescriptorWire;
  readonly now: number;
}): Effect.Effect<readonly ArtifactDescriptorWire[], ToolFault> {
  if (input.sessionId === null) {
    return Effect.succeed([]);
  }
  const sessionId = input.sessionId;
  return Effect.gen(function* () {
    const existing = input.current;
    const existingIndex = existing.findIndex((item) => item.key === input.artifact.key);

    let nextArtifacts: ArtifactDescriptorWire[];
    if (existingIndex >= 0) {
      const previous = existing[existingIndex]!;
      const updated: ArtifactDescriptorWire = {
        ...input.artifact,
        openedAt: previous.openedAt ?? input.now,
      };
      nextArtifacts = existing.map((item, idx) => (idx === existingIndex ? updated : item));
    } else {
      nextArtifacts = [
        ...existing,
        {
          ...input.artifact,
          openedAt: input.now,
        },
      ];
    }

    if (input.path) {
      const store = yield* readOpenedArtifactsStore(input.path);
      const nextStore: OpenedArtifactsStore = {
        schemaVersion: 1,
        byNativeSessionId: {
          ...store.byNativeSessionId,
          [sessionId]: nextArtifacts,
        },
      };
      yield* writeOpenedArtifactsStoreAtomically(input.path, nextStore);
    }

    return nextArtifacts;
  });
}
