/**
 * OpenCode's SQLite store, read-only (program design §4.4, §4.9). Each read opens its own short-lived read-only
 * connection and closes it, so OpenCode's WAL writer is never blocked. Paths resolve on the runtime host (A D-10).
 */
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import BetterSqlite from 'better-sqlite3';
import { Data, Effect } from 'effect';

import type { StoredSessionModel } from './launch.js';

export class OpenCodeStoreUnreadable extends Data.TaggedError('OpenCodeStoreUnreadable')<{
  readonly path: string;
  readonly cause: unknown;
}> {}

/**
 * `OPENCODE_DB` (relative → against the data dir), else `<data dir>/opencode.db`, where the data dir is
 * `$XDG_DATA_HOME/opencode`, else `~/.local/share/opencode` (OpenCode 2.4.2 `cli/src/database-path.ts`). A build from
 * another release channel names its store differently (R-4); its replies then read as unreadable, honestly.
 */
export function openCodeStorePath(environment: NodeJS.ProcessEnv): string {
  const dataDirectory = environment['XDG_DATA_HOME']
    ? join(environment['XDG_DATA_HOME'], 'opencode')
    : join(environment['HOME'] || homedir(), '.local', 'share', 'opencode');
  const configured = environment['OPENCODE_DB'];
  if (configured) return isAbsolute(configured) ? configured : resolve(dataDirectory, configured);
  return join(dataDirectory, 'opencode.db');
}

function withStore<T>(dbPath: string, read: (database: BetterSqlite.Database) => T) {
  return Effect.try({
    try: () => {
      const database = new BetterSqlite(dbPath, { readonly: true, fileMustExist: true });
      try {
        return read(database);
      } finally {
        database.close();
      }
    },
    catch: (cause) => new OpenCodeStoreUnreadable({ path: dbPath, cause }),
  });
}

/** The session's stored model (`session_v2.model`), or null for a missing row, a null column or another shape. */
export const readOpenCodeSessionModel = (
  dbPath: string,
  sessionId: string,
): Effect.Effect<StoredSessionModel | null, OpenCodeStoreUnreadable> =>
  withStore(dbPath, (database) => {
    const row = database.prepare('select model from session_v2 where id = ?').get(sessionId) as
      | { readonly model?: unknown }
      | undefined;
    return typeof row?.model === 'string' ? storedSessionModel(row.model) : null;
  });

function storedSessionModel(text: string): StoredSessionModel | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const { id, providerID, variant } = value as Record<string, unknown>;
  if (typeof id !== 'string' || typeof providerID !== 'string') return null;
  if (variant !== undefined && variant !== null && typeof variant !== 'string') return null;
  return { id, providerID, variant: typeof variant === 'string' ? variant : null };
}

export interface OpenCodeSessionRows {
  /** Raw JSON text of `session_v2.revert`. */
  readonly revert: string | null;
  /** `seq` of the message `revert.messageID` names, of any type. */
  readonly revertSeq: number | null;
  readonly messages: readonly {
    readonly id: string;
    readonly type: 'user' | 'assistant';
    readonly seq: number;
    readonly timeCreated: number;
    readonly data: string;
  }[];
  readonly textParts: readonly {
    readonly messageId: string;
    readonly ordinal: number;
    readonly data: string;
  }[];
}

/** The rows a conversation is assembled from; null when `session_v2` has no row for the session. */
export const readOpenCodeSessionRows = (
  dbPath: string,
  sessionId: string,
): Effect.Effect<OpenCodeSessionRows | null, OpenCodeStoreUnreadable> =>
  withStore(dbPath, (database) => {
    const session = database
      .prepare('select revert from session_v2 where id = ?')
      .get(sessionId) as { readonly revert: string | null } | undefined;
    if (session === undefined) return null;
    const revertMessage = revertMessageId(session.revert);
    const revertRow =
      revertMessage === null
        ? undefined
        : (database.prepare('select seq from session_message where id = ?').get(revertMessage) as
            | { readonly seq: number }
            | undefined);
    const messages = database
      .prepare(
        `select id, type, seq, time_created as timeCreated, data from session_message
         where session_id = ? and type in ('user', 'assistant') order by seq`,
      )
      .all(sessionId) as OpenCodeSessionRows['messages'][number][];
    const textParts = database
      .prepare(
        `select message_id as messageId, ordinal, data from session_part
         where session_id = ? and type = 'text' order by message_id, ordinal`,
      )
      .all(sessionId) as OpenCodeSessionRows['textParts'][number][];
    return {
      revert: session.revert,
      revertSeq: revertRow?.seq ?? null,
      messages,
      textParts,
    };
  });

/** The message a staged revert names (`{messageID, snapshot, files}`), or null. */
export function revertMessageId(revert: string | null): string | null {
  if (revert === null) return null;
  try {
    const value = JSON.parse(revert) as unknown;
    if (typeof value !== 'object' || value === null) return null;
    const messageId = (value as { readonly messageID?: unknown }).messageID;
    return typeof messageId === 'string' && messageId ? messageId : null;
  } catch {
    return null;
  }
}
