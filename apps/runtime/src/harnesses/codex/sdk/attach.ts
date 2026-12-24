/**
 * Reading a stored Codex thread through a short-lived app-server, with the transport as a parameter
 * so it can be driven by synthetic replies. It starts no turn and no model call.
 */
import { readFile } from 'node:fs/promises';

import { Effect, Schema } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { WorkerSetupError, type LiveSdkEntry, type SpawnRecord } from '../../drivers/sdk/index.js';
import type { OpenTransport } from './process.js';
import { itemOf, ThreadReadResponse, TurnsPage, type Item } from './protocol.js';
import { parseCodexRolloutCompactionSizes } from './rollout-compaction.js';
import { failureAnnotations, shortLived, type Rpc } from './rpc.js';
import {
  historyWithSpawns,
  spawnedThreads,
  type CodexCompactionMeta,
  type CodexSubagentHydration,
} from './transcript.js';

const noTurnsCode = -32601;

const threadItems = (
  rpc: Rpc,
  threadId: string,
  turnIdsByItemId: Map<string, string>,
  compactionMetaByItemId?: Map<string, CodexCompactionMeta>,
) =>
  Effect.gen(function* () {
    const items: Array<Item> = [];
    let cursor: string | undefined;
    do {
      const page = yield* rpc
        .request('thread/turns/list', {
          threadId,
          itemsView: 'full',
          sortDirection: 'asc',
          ...(cursor === undefined ? {} : { cursor }),
        })
        .pipe(Effect.flatMap(Schema.decodeUnknownEffect(TurnsPage)));
      for (const turn of page.data) {
        const decoded = turn.items.flatMap((item) => itemOf(item) ?? []);
        if (typeof turn.id === 'string' && turn.id.length > 0) {
          for (const item of decoded) {
            turnIdsByItemId.set(item.id, turn.id);
          }
        }
        if (compactionMetaByItemId !== undefined) {
          const turnDurationMs =
            typeof turn.durationMs === 'number' && Number.isFinite(turn.durationMs)
              ? turn.durationMs
              : null;
          const isAloneInTurn = decoded.length === 1;
          for (const item of decoded) {
            if (item.type === 'contextCompaction') {
              compactionMetaByItemId.set(item.id, {
                trigger: isAloneInTurn ? 'manual' : 'auto',
                turnDurationMs,
                before: null,
                after: null,
              });
            }
          }
        }
        items.push(...decoded);
      }
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return items;
  }).pipe(
    Effect.catchIf(
      (error) => error._tag === 'RpcFailure' && error.code === noTurnsCode,
      () => Effect.succeed<ReadonlyArray<Item>>([]),
    ),
  );

const readThread = <A, E extends { readonly _tag: string }>(
  open: OpenTransport,
  threadId: string,
  read: (rpc: Rpc) => Effect.Effect<A, E>,
): Effect.Effect<A, WorkerSetupError> =>
  shortLived(open, read).pipe(
    Effect.tapError((error) =>
      Effect.logWarning('Codex SDK worker stored thread unreadable').pipe(
        Effect.annotateLogs({ threadId, ...failureAnnotations(error) }),
      ),
    ),
    Effect.mapError(
      () => new WorkerSetupError({ sessionId: threadId, reason: 'SessionUnreadable' }),
    ),
  );

const threadRecord = (rpc: Rpc, threadId: string) =>
  rpc.request('thread/read', { threadId }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ThreadReadResponse)),
    Effect.map(({ thread }) => thread),
  );

export interface AttachedCodexThread {
  readonly cwd: string;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly history: ReadonlyArray<LiveSdkEntry>;
  readonly spawns: ReadonlyArray<SpawnRecord>;
  readonly hydration: CodexSubagentHydration;
}

export const readCodexThreadHistory = (
  rpc: Rpc,
  sessionId: string,
  options?: {
    readonly rolloutPath?: string | null | undefined;
    readonly readRolloutFile?: ((path: string) => Promise<string | null>) | undefined;
  },
) =>
  Effect.gen(function* () {
    const threads = new Map<string, ReadonlyArray<Item>>();
    const turnIdsByItemId = new Map<string, string>();
    const compactionMetaByItemId = new Map<string, CodexCompactionMeta>();
    const toRead = [sessionId];
    while (toRead.length > 0) {
      const threadId = toRead.shift()!;
      if (threads.has(threadId)) continue;
      const items = yield* threadItems(
        rpc,
        threadId,
        turnIdsByItemId,
        threadId === sessionId ? compactionMetaByItemId : undefined,
      );
      threads.set(threadId, items);
      toRead.push(...items.flatMap(spawnedThreads));
    }

    const mainItems = threads.get(sessionId) ?? [];
    const compactionItemIds = mainItems
      .filter((item) => item.type === 'contextCompaction')
      .map((item) => item.id);

    if (compactionItemIds.length > 0) {
      let rolloutPath = options?.rolloutPath;
      if (rolloutPath === undefined) {
        rolloutPath = yield* threadRecord(rpc, sessionId).pipe(
          Effect.map((thread) => thread.path ?? null),
          Effect.catch(() => Effect.succeed(null)),
        );
      }
      if (rolloutPath) {
        const raw = yield* Effect.tryPromise({
          try: () =>
            options?.readRolloutFile
              ? options.readRolloutFile(rolloutPath!)
              : readFile(rolloutPath!, 'utf8'),
          catch: (cause) => cause,
        }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning('Codex rollout could not be read for compaction sizes').pipe(
              Effect.annotateLogs({
                threadId: sessionId,
                path: rolloutPath,
                cause: describeOperationalCause(cause),
              }),
              Effect.as(null),
            ),
          ),
        );
        if (raw !== null) {
          const sizesByItemId = parseCodexRolloutCompactionSizes(raw, compactionItemIds);
          for (const [id, sizes] of sizesByItemId) {
            const existing = compactionMetaByItemId.get(id);
            if (existing) {
              compactionMetaByItemId.set(id, {
                ...existing,
                before: sizes.before,
                after: sizes.after,
              });
            }
          }
        }
      }
    }

    return historyWithSpawns(sessionId, threads, turnIdsByItemId, compactionMetaByItemId);
  });

export const attachWith =
  (open: OpenTransport) =>
  (sessionId: string): Effect.Effect<AttachedCodexThread, WorkerSetupError> =>
    readThread(open, sessionId, (rpc) =>
      Effect.gen(function* () {
        const thread = yield* threadRecord(rpc, sessionId);
        const { history, spawns, hydration } = yield* readCodexThreadHistory(rpc, sessionId, {
          rolloutPath: thread.path ?? null,
        });
        return {
          cwd: thread.cwd,
          model: thread.model ?? undefined,
          effort: thread.reasoningEffort ?? undefined,
          history,
          spawns,
          hydration,
        };
      }),
    );
