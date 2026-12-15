import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';

import Database from 'better-sqlite3';
import { Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { canonicalizePathQuiet } from '../../canonical-path.js';
import type {
  ListResumableSessionsContext,
  ResumableSessionsUnavailable,
  ResumableSessionSummary,
} from '../../contract.js';
import {
  findOpenFilePaths,
  isProcessAlive,
  ResumableSessionsUnavailableError,
  type OpenPathsProbeResult,
} from '../../drivers/sdk/index.js';

function codexHomeDir(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CODEX_HOME?.trim();
  if (configured && configured.length > 0) return configured;
  const home = environment.HOME?.trim() || homedir();
  return join(home, '.codex');
}

interface CodexThreadRow {
  readonly id: string;
  readonly title: string | null;
  readonly name: string | null;
  readonly preview: string | null;
  readonly first_user_message: string | null;
  readonly git_branch: string | null;
  readonly updated_ms: number | null;
}

export type CodexExternalProbeResult =
  | { readonly ok: true; readonly active: ReadonlySet<string> }
  | { readonly ok: false; readonly diagnostic: string };

function readDaemonLoadedThreads(
  codexHome: string,
  pidAlive: (pid: number) => boolean = isProcessAlive,
): CodexExternalProbeResult {
  const daemonDir = join(codexHome, 'app-server-daemon');
  const pidPath = join(daemonDir, 'daemon.pid');
  let pidRaw: string;
  try {
    pidRaw = readFileSync(pidPath, 'utf8').trim();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, active: new Set() };
    }
    return { ok: false, diagnostic: describeOperationalCause(error) };
  }

  const pid = Number.parseInt(pidRaw, 10);
  if (!pidAlive(pid)) return { ok: true, active: new Set() };

  try {
    const loaded = JSON.parse(
      readFileSync(join(daemonDir, 'loaded-threads.json'), 'utf8'),
    ) as unknown;
    const ids = new Set<string>();
    if (Array.isArray(loaded)) {
      for (const item of loaded) {
        if (typeof item === 'string' && item.length > 0) ids.add(item);
        else if (
          item &&
          typeof item === 'object' &&
          'threadId' in item &&
          typeof (item as { threadId?: unknown }).threadId === 'string'
        ) {
          ids.add((item as { threadId: string }).threadId);
        }
      }
    }
    return { ok: true, active: ids };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, active: new Set() };
    }
    return { ok: false, diagnostic: describeOperationalCause(error) };
  }
}

function lockFilenameMatchesId(filename: string, id: string): boolean {
  return filename === id || filename === `${id}.lock`;
}

export const findActiveCodexExternalThreadIds = (
  codexHome: string,
  candidateIds: readonly string[],
  openPathsProbe: (
    paths: readonly string[],
  ) => Effect.Effect<OpenPathsProbeResult> = findOpenFilePaths,
  pidAlive: (pid: number) => boolean = isProcessAlive,
): Effect.Effect<CodexExternalProbeResult> =>
  Effect.gen(function* () {
    const daemonResult = readDaemonLoadedThreads(codexHome, pidAlive);
    if (!daemonResult.ok) return daemonResult;

    const active = new Set<string>(daemonResult.active);
    if (candidateIds.length === 0) return { ok: true, active };

    const lockDir = join(codexHome, 'thread-writer-locks');
    let entries: string[];
    try {
      entries = readdirSync(lockDir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return { ok: true, active };
      }
      return { ok: false, diagnostic: describeOperationalCause(error) };
    }

    const candidateSet = new Set(candidateIds);
    const matchingLockPaths: string[] = [];
    const pathToId = new Map<string, string>();
    for (const name of entries) {
      if (name === '.coordination.lock') continue;
      const stem = name.endsWith('.lock') ? name.slice(0, -'.lock'.length) : name;
      if (candidateSet.has(stem) && lockFilenameMatchesId(name, stem)) {
        const fullPath = join(lockDir, name);
        matchingLockPaths.push(fullPath);
        pathToId.set(fullPath, stem);
      }
    }
    if (matchingLockPaths.length === 0) return { ok: true, active };

    const openResult = yield* openPathsProbe(matchingLockPaths);
    if (!openResult.ok) return openResult;

    for (const openPath of openResult.open) {
      const id = pathToId.get(openPath) ?? basename(openPath, '.lock');
      if (candidateSet.has(id)) {
        active.add(id);
      }
    }
    return { ok: true, active };
  });

export function queryCodexResumableRows(
  dbPath: string,
  rawCwd: string,
  canonicalCwd: string,
  targetId?: string,
): readonly CodexThreadRow[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    const baseWhere = `archived = 0
      AND preview <> ''
      AND attached_thread_parent_id IS NULL
      AND source IN ('cli', 'vscode', '{"custom":"atlas"}', '{"custom":"chatgpt"}')
      AND cwd IN (?, ?)`;
    if (targetId !== undefined) {
      return db
        .prepare(
          `SELECT id, title, name, preview, first_user_message, git_branch,
                  COALESCE(recency_at_ms, updated_at_ms, created_at_ms) AS updated_ms
           FROM threads
           WHERE ${baseWhere}
             AND id = ?
           LIMIT 1`,
        )
        .all(rawCwd, canonicalCwd, targetId) as CodexThreadRow[];
    }
    return db
      .prepare(
        `SELECT id, title, name, preview, first_user_message, git_branch,
                COALESCE(recency_at_ms, updated_at_ms, created_at_ms) AS updated_ms
         FROM threads
         WHERE ${baseWhere}
         ORDER BY updated_ms DESC, id DESC
         LIMIT 100`,
      )
      .all(rawCwd, canonicalCwd) as CodexThreadRow[];
  } finally {
    db.close();
  }
}

export const listCodexResumableSessions = (
  context: ListResumableSessionsContext,
): Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailable> =>
  Effect.gen(function* () {
    const codexHome = codexHomeDir(context.environment);
    const dbPath = join(codexHome, 'state_5.sqlite');
    if (!existsSync(dbPath)) return [];

    const canonicalCwd = yield* canonicalizePathQuiet(context.cwd);
    const rows = yield* Effect.try({
      try: () => queryCodexResumableRows(dbPath, context.cwd, canonicalCwd, context.targetId),
      catch: (cause) =>
        new ResumableSessionsUnavailableError({
          reason: 'store_unreadable',
          diagnostic: describeOperationalCause(cause),
        }),
    });

    const probe = yield* findActiveCodexExternalThreadIds(
      codexHome,
      rows.map((row) => row.id),
    );
    if (!probe.ok) {
      yield* Effect.logWarning('Codex external thread lock probe failed').pipe(
        Effect.annotateLogs({ diagnostic: probe.diagnostic }),
      );
      return yield* new ResumableSessionsUnavailableError({
        reason: 'probe_failed',
        diagnostic: probe.diagnostic,
      });
    }

    return rows
      .filter((row) => typeof row.id === 'string' && row.id.length > 0)
      .map((row): ResumableSessionSummary => {
        const title =
          row.name?.trim() ||
          row.title?.trim() ||
          row.preview?.trim() ||
          row.first_user_message?.trim() ||
          'Untitled thread';
        const previewText = row.preview?.trim() || row.first_user_message?.trim();
        const preview = previewText && previewText !== title ? previewText : undefined;
        const updatedAt =
          typeof row.updated_ms === 'number' && Number.isFinite(row.updated_ms)
            ? new Date(row.updated_ms).toISOString()
            : new Date(0).toISOString();
        return {
          id: row.id,
          title,
          ...(preview ? { preview } : {}),
          ...(row.git_branch ? { gitBranch: row.git_branch } : {}),
          updatedAt,
          activeExternally: probe.active.has(row.id),
        };
      });
  });
