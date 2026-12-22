/**
 * Reading a stored Codex thread through a short-lived app-server, with the transport as a parameter
 * so it can be driven by synthetic replies. It starts no turn and no model call.
 */
import { Effect, Schema } from 'effect';

import { WorkerSetupError, type LiveSdkEntry, type SpawnRecord } from '../../drivers/sdk/index.js';
import type { OpenTransport } from './process.js';
import { itemOf, ThreadReadResponse, TurnsPage, type Item } from './protocol.js';
import { failureAnnotations, shortLived, type Rpc } from './rpc.js';
import { historyWithSpawns, spawnedThreads, type CodexSubagentHydration } from './transcript.js';

const noTurnsCode = -32601;

const threadItems = (rpc: Rpc, threadId: string, turnIdsByItemId: Map<string, string>) =>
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

export const readCodexThreadHistory = (rpc: Rpc, sessionId: string) =>
  Effect.gen(function* () {
    const threads = new Map<string, ReadonlyArray<Item>>();
    const turnIdsByItemId = new Map<string, string>();
    const toRead = [sessionId];
    while (toRead.length > 0) {
      const threadId = toRead.shift()!;
      if (threads.has(threadId)) continue;
      const items = yield* threadItems(rpc, threadId, turnIdsByItemId);
      threads.set(threadId, items);
      toRead.push(...items.flatMap(spawnedThreads));
    }
    return historyWithSpawns(sessionId, threads, turnIdsByItemId);
  });

export const attachWith =
  (open: OpenTransport) =>
  (sessionId: string): Effect.Effect<AttachedCodexThread, WorkerSetupError> =>
    readThread(open, sessionId, (rpc) =>
      Effect.gen(function* () {
        const thread = yield* threadRecord(rpc, sessionId);
        const { history, spawns, hydration } = yield* readCodexThreadHistory(rpc, sessionId);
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
