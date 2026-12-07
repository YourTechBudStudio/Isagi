import type { WorkerEntry } from '@yourtechbudstudio/fluidcast-tool-agent';
/**
 * Reading a stored Codex thread through a short-lived app-server, with the transport as a parameter
 * so it can be driven by synthetic replies. It starts no turn and no model call.
 */
import { Effect, Schema } from 'effect';

import { WorkerSetupError } from '../../sdk/index.js';
import type { OpenTransport } from './process.js';
import { itemOf, ThreadReadResponse, TurnsPage, type Item } from './protocol.js';
import { failureAnnotations, shortLived, type Rpc } from './rpc.js';
import { historyEntries, spawnedThreads } from './transcript.js';

/** `thread/turns/list` on a thread that has no turns yet. */
const noTurnsCode = -32601;

/** Every item of a thread, oldest first, across all pages of its turns. No turns: none. */
const threadItems = (rpc: Rpc, threadId: string) =>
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
      for (const turn of page.data) items.push(...turn.items.flatMap((item) => itemOf(item) ?? []));
      cursor = page.nextCursor ?? undefined;
    } while (cursor !== undefined);
    return items;
  }).pipe(
    Effect.catchIf(
      (error) => error._tag === 'RpcFailure' && error.code === noTurnsCode,
      () => Effect.succeed<ReadonlyArray<Item>>([]),
    ),
  );

/** A stored thread as one read: its record and its items, in a fresh app-server. */
const readThread = <A, E extends { readonly _tag: string }>(
  open: OpenTransport,
  threadId: string,
  read: (rpc: Rpc) => Effect.Effect<A, E>,
): Effect.Effect<A, WorkerSetupError> =>
  shortLived(open, read).pipe(
    // The one record of why.
    Effect.tapError((error) =>
      Effect.logWarning('Codex SDK worker stored thread unreadable').pipe(
        Effect.annotateLogs({ threadId, ...failureAnnotations(error) }),
      ),
    ),
    // Codex has no stable not-found code, so every failure is the same: unreadable.
    Effect.mapError(
      () => new WorkerSetupError({ sessionId: threadId, reason: 'SessionUnreadable' }),
    ),
  );

const threadRecord = (rpc: Rpc, threadId: string) =>
  rpc.request('thread/read', { threadId }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ThreadReadResponse)),
    Effect.map(({ thread }) => thread),
  );

/** A stored Codex thread's recorded directory, reasoning effort, and full normalized history. */
export interface AttachedCodexThread {
  readonly cwd: string;
  readonly effort: string | undefined;
  readonly history: ReadonlyArray<WorkerEntry>;
}

/**
 * Reads a stored thread's recorded directory, reasoning effort, and history (the main thread, with
 * each subagent thread its items start read too, recursively, and nested under the item that
 * started it) in a single short-lived app-server.
 */
export const attachWith =
  (open: OpenTransport) =>
  (sessionId: string): Effect.Effect<AttachedCodexThread, WorkerSetupError> =>
    readThread(open, sessionId, (rpc) =>
      Effect.gen(function* () {
        const thread = yield* threadRecord(rpc, sessionId);
        const threads = new Map<string, ReadonlyArray<Item>>();
        const toRead = [sessionId];
        while (toRead.length > 0) {
          const threadId = toRead.shift()!;
          if (threads.has(threadId)) continue;
          const items = yield* threadItems(rpc, threadId);
          threads.set(threadId, items);
          toRead.push(...items.flatMap(spawnedThreads));
        }
        return {
          cwd: thread.cwd,
          effort: thread.reasoningEffort ?? undefined,
          history: historyEntries(sessionId, threads),
        };
      }),
    );
