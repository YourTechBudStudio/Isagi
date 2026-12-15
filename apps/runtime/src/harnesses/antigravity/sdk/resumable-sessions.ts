import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import Database from 'better-sqlite3';
import { Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { findOpenFilePaths, type OpenPathsProbeResult } from '../../../platform/process/index.js';
import { makePathCanonicalizer } from '../../canonical-path.js';
import type {
  ListResumableSessionsContext,
  ResumableSessionsUnavailable,
  ResumableSessionSummary,
} from '../../contract.js';
import {
  buildResumableSummary,
  requireExternalProbeOk,
  ResumableSessionsUnavailableError,
  type ExternalIdsProbeResult,
} from '../../drivers/sdk/index.js';
import {
  agyGeminiRoot,
  agyPresenceLockPaths,
  agySummariesDbPath,
  isAgyConversationId,
} from '../paths.js';

export type AntigravityExternalProbeResult = ExternalIdsProbeResult;

interface AntigravitySummaryRow {
  readonly conversation_id: string;
  readonly title: string | null;
  readonly preview: string | null;
  readonly step_count: number | null;
  readonly workspace_uris: string | null;
  readonly last_modified_time: string | null;
  readonly last_user_input_time: string | null;
}

export const findActiveAntigravityExternalIds = (
  geminiRoot: string,
  candidateIds: readonly string[],
  openPathsProbe: (
    paths: readonly string[],
  ) => Effect.Effect<OpenPathsProbeResult> = findOpenFilePaths,
): Effect.Effect<AntigravityExternalProbeResult> =>
  Effect.gen(function* () {
    if (candidateIds.length === 0) return { ok: true, active: new Set<string>() };

    const lockPaths: string[] = [];
    const pathToId = new Map<string, string>();
    for (const id of candidateIds) {
      for (const lockPath of agyPresenceLockPaths(geminiRoot, id)) {
        lockPaths.push(lockPath);
        pathToId.set(lockPath, id);
      }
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
         ORDER BY COALESCE(last_modified_time, last_user_input_time) DESC, conversation_id DESC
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
    const geminiRoot = agyGeminiRoot(context.environment);
    const dbPath = agySummariesDbPath(geminiRoot);
    if (!existsSync(dbPath)) return [];

    const canonicalize = makePathCanonicalizer();
    const targetCwd = yield* canonicalize(context.cwd);
    const matched: AntigravitySummaryRow[] = [];

    if (context.targetId !== undefined) {
      if (!isAgyConversationId(context.targetId)) return [];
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
          isAgyConversationId(row.conversation_id) &&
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
          if (typeof row.conversation_id !== 'string' || !isAgyConversationId(row.conversation_id))
            continue;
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
    const activeIds = yield* requireExternalProbeOk('antigravity', probe);

    return matched.map((row): ResumableSessionSummary => {
      const updatedAt =
        row.last_modified_time ?? row.last_user_input_time ?? new Date(0).toISOString();
      return buildResumableSummary({
        id: row.conversation_id,
        title: row.title?.trim() || row.preview?.trim() || 'Untitled conversation',
        preview: row.preview,
        updatedAt,
        ...(typeof row.step_count === 'number' && row.step_count > 0
          ? { messageCount: row.step_count }
          : {}),
        activeExternally: activeIds.has(row.conversation_id),
      });
    });
  });
