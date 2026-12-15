import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { makePathCanonicalizer } from '../../canonical-path.js';
import type {
  ListResumableSessionsContext,
  ResumableSessionsUnavailable,
  ResumableSessionSummary,
} from '../../contract.js';
import {
  findOpenFilePaths,
  ResumableSessionsUnavailableError,
  type OpenPathsProbeResult,
} from '../../drivers/sdk/index.js';

function geminiRootDir(environment: NodeJS.ProcessEnv): string {
  const home = environment.HOME?.trim() || homedir();
  return join(home, '.gemini');
}

interface AntigravitySummaryRow {
  readonly conversation_id: string;
  readonly title: string | null;
  readonly preview: string | null;
  readonly step_count: number | null;
  readonly workspace_uris: string | null;
  readonly last_modified_time: string | null;
  readonly last_user_input_time: string | null;
}

export type AntigravityExternalProbeResult =
  | { readonly ok: true; readonly active: ReadonlySet<string> }
  | { readonly ok: false; readonly diagnostic: string };

export const findActiveAntigravityExternalIds = (
  geminiRoot: string,
  candidateIds: readonly string[],
  openPathsProbe: (
    paths: readonly string[],
  ) => Effect.Effect<OpenPathsProbeResult> = findOpenFilePaths,
): Effect.Effect<AntigravityExternalProbeResult> =>
  Effect.gen(function* () {
    if (candidateIds.length === 0) return { ok: true, active: new Set<string>() };

    const cliPresenceDir = join(geminiRoot, 'antigravity-cli', 'presence');
    const idePresenceDir = join(geminiRoot, 'antigravity', 'presence');
    const lockPaths: string[] = [];
    const pathToId = new Map<string, string>();
    for (const id of candidateIds) {
      const cliLock = join(cliPresenceDir, `${id}.lock`);
      const ideLock = join(idePresenceDir, `${id}.lock`);
      lockPaths.push(cliLock, ideLock);
      pathToId.set(cliLock, id);
      pathToId.set(ideLock, id);
    }

    const openResult = yield* openPathsProbe(lockPaths);
    if (!openResult.ok) return openResult;

    const active = new Set<string>();
    for (const openPath of openResult.open) {
      const id = pathToId.get(openPath);
      if (id) active.add(id);
    }
    return { ok: true, active };
  });

const antigravityPageSize = 500;
const antigravityMaxScannedRows = 5000;

export function queryAntigravitySummaryRows(
  dbPath: string,
  options?: {
    readonly targetId?: string | undefined;
    readonly limit?: number | undefined;
    readonly offset?: number | undefined;
  },
): readonly AntigravitySummaryRow[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    if (options?.targetId !== undefined) {
      return db
        .prepare(
          `SELECT conversation_id, title, preview, step_count, workspace_uris,
                  last_modified_time, last_user_input_time
           FROM conversation_summaries
           WHERE app_data_dir = 'antigravity-cli'
             AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
             AND conversation_id = ?
           LIMIT 1`,
        )
        .all(options.targetId) as AntigravitySummaryRow[];
    }
    const limit = options?.limit ?? antigravityPageSize;
    const offset = options?.offset ?? 0;
    return db
      .prepare(
        `SELECT conversation_id, title, preview, step_count, workspace_uris,
                last_modified_time, last_user_input_time
         FROM conversation_summaries
         WHERE app_data_dir = 'antigravity-cli'
           AND (parent_conversation_id IS NULL OR parent_conversation_id = '')
         ORDER BY COALESCE(last_modified_time, last_user_input_time) DESC
         LIMIT ? OFFSET ?`,
      )
      .all(limit, offset) as AntigravitySummaryRow[];
  } finally {
    db.close();
  }
}

const workspaceMatchesCwd = Effect.fnUntraced(function* (
  workspaceUrisJson: string | null,
  rawCwd: string,
  targetCwd: string,
  canonicalize: (path: string) => Effect.Effect<string>,
) {
  if (!workspaceUrisJson) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(workspaceUrisJson);
  } catch {
    return false;
  }
  if (!Array.isArray(parsed)) return false;
  for (const uri of parsed) {
    if (typeof uri !== 'string') continue;
    let filePath = uri;
    if (uri.startsWith('file://')) {
      try {
        filePath = fileURLToPath(uri);
      } catch {
        continue;
      }
    }
    if (filePath === rawCwd || filePath === targetCwd) return true;
    const canonical = yield* canonicalize(filePath);
    if (canonical === targetCwd) return true;
  }
  return false;
});

export const listAntigravityResumableSessions = (
  context: ListResumableSessionsContext,
): Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailable> =>
  Effect.gen(function* () {
    const geminiRoot = geminiRootDir(context.environment);
    const dbPath = join(geminiRoot, 'antigravity', 'conversation_summaries.db');
    if (!existsSync(dbPath)) return [];

    const canonicalize = makePathCanonicalizer();
    const targetCwd = yield* canonicalize(context.cwd);
    const matched: AntigravitySummaryRow[] = [];

    if (context.targetId !== undefined) {
      const rows = yield* Effect.try({
        try: () => queryAntigravitySummaryRows(dbPath, { targetId: context.targetId }),
        catch: (cause) =>
          new ResumableSessionsUnavailableError({
            reason: 'store_unreadable',
            diagnostic: describeOperationalCause(cause),
          }),
      });
      for (const row of rows) {
        if (
          typeof row.conversation_id === 'string' &&
          row.conversation_id.length > 0 &&
          (yield* workspaceMatchesCwd(row.workspace_uris, context.cwd, targetCwd, canonicalize))
        ) {
          matched.push(row);
        }
      }
    } else {
      for (
        let offset = 0;
        offset < antigravityMaxScannedRows && matched.length < 100;
        offset += antigravityPageSize
      ) {
        const page = yield* Effect.try({
          try: () => queryAntigravitySummaryRows(dbPath, { limit: antigravityPageSize, offset }),
          catch: (cause) =>
            new ResumableSessionsUnavailableError({
              reason: 'store_unreadable',
              diagnostic: describeOperationalCause(cause),
            }),
        });
        if (page.length === 0) break;
        for (const row of page) {
          if (typeof row.conversation_id !== 'string' || row.conversation_id.length === 0) continue;
          if (
            yield* workspaceMatchesCwd(row.workspace_uris, context.cwd, targetCwd, canonicalize)
          ) {
            matched.push(row);
            if (matched.length >= 100) break;
          }
        }
        if (page.length < antigravityPageSize) break;
      }
    }

    const probe = yield* findActiveAntigravityExternalIds(
      geminiRoot,
      matched.map((row) => row.conversation_id),
    );
    if (!probe.ok) {
      yield* Effect.logWarning('Antigravity external presence lock probe failed').pipe(
        Effect.annotateLogs({ diagnostic: probe.diagnostic }),
      );
      return yield* new ResumableSessionsUnavailableError({
        reason: 'probe_failed',
        diagnostic: probe.diagnostic,
      });
    }

    return matched.map((row): ResumableSessionSummary => {
      const title = row.title?.trim() || row.preview?.trim() || 'Untitled conversation';
      const preview =
        row.preview?.trim() && row.preview.trim() !== title ? row.preview.trim() : undefined;
      const updatedAt =
        row.last_modified_time ?? row.last_user_input_time ?? new Date(0).toISOString();
      return {
        id: row.conversation_id,
        title,
        ...(preview ? { preview } : {}),
        updatedAt,
        ...(typeof row.step_count === 'number' && row.step_count > 0
          ? { messageCount: row.step_count }
          : {}),
        activeExternally: probe.active.has(row.conversation_id),
      };
    });
  });
