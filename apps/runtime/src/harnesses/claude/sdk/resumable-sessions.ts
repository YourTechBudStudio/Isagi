import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { listSessions } from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import { makePathCanonicalizer } from '../../canonical-path.js';
import type {
  ListResumableSessionsContext,
  ResumableSessionsUnavailable,
  ResumableSessionSummary,
} from '../../contract.js';
import { isProcessAlive, ResumableSessionsUnavailableError } from '../../drivers/sdk/index.js';

function claudeConfigDir(environment: NodeJS.ProcessEnv): string {
  const configured = environment.CLAUDE_CONFIG_DIR?.trim();
  if (configured && configured.length > 0) return configured;
  const home = environment.HOME?.trim() || homedir();
  return join(home, '.claude');
}

export type ExternalIdsProbeResult =
  | { readonly ok: true; readonly active: ReadonlySet<string> }
  | { readonly ok: false; readonly diagnostic: string };

/**
 * Reads `$CLAUDE_CONFIG_DIR/sessions/<pid>.json` and returns the set of session IDs owned by
 * processes that are still alive (`process.kill(pid, 0)`). Missing `sessions/` directory (`ENOENT`)
 * means no live sessions; any other read failure returns `{ ok: false }` so callers degrade
 * honestly instead of assuming sessions are idle.
 */
export function readLiveClaudeExternalSessionIds(
  environment: NodeJS.ProcessEnv,
  pidAlive: (pid: number) => boolean = isProcessAlive,
): ExternalIdsProbeResult {
  const dir = join(claudeConfigDir(environment), 'sessions');
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { ok: true, active: new Set() };
    }
    return { ok: false, diagnostic: describeOperationalCause(error) };
  }

  const active = new Set<string>();
  for (const name of entries) {
    if (!name.endsWith('.json')) continue;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, name), 'utf8')) as {
        pid?: unknown;
        sessionId?: unknown;
      };
      if (
        typeof parsed.pid === 'number' &&
        typeof parsed.sessionId === 'string' &&
        parsed.sessionId.length > 0 &&
        pidAlive(parsed.pid)
      ) {
        active.add(parsed.sessionId);
      }
    } catch {
      // Ignore a single partially-written or removed PID file while scanning.
    }
  }
  return { ok: true, active };
}

export const listClaudeResumableSessions = (
  context: ListResumableSessionsContext,
): Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailable> =>
  Effect.gen(function* () {
    const canonicalize = makePathCanonicalizer();
    const targetCwd = yield* canonicalize(context.cwd);
    const probe = readLiveClaudeExternalSessionIds(context.environment);
    if (!probe.ok) {
      yield* Effect.logWarning('Claude external session probe failed').pipe(
        Effect.annotateLogs({ diagnostic: probe.diagnostic }),
      );
      return yield* new ResumableSessionsUnavailableError({
        reason: 'probe_failed',
        diagnostic: probe.diagnostic,
      });
    }

    const sessions = yield* Effect.tryPromise({
      try: () =>
        listSessions({
          dir: targetCwd,
          limit: 100,
          includeWorktrees: false,
          includeProgrammatic: true,
        }),
      catch: (cause) =>
        new ResumableSessionsUnavailableError({
          reason: 'store_unreadable',
          diagnostic: describeOperationalCause(cause),
        }),
    });

    const results: ResumableSessionSummary[] = [];
    for (const info of sessions) {
      if (!info.sessionId) continue;
      if (context.targetId !== undefined && info.sessionId !== context.targetId) continue;
      if (info.cwd && info.cwd !== context.cwd && info.cwd !== targetCwd) {
        const infoCwd = yield* canonicalize(info.cwd);
        if (infoCwd !== targetCwd) continue;
      }
      const title =
        info.customTitle?.trim() ||
        info.summary?.trim() ||
        info.firstPrompt?.trim() ||
        'Untitled session';
      const preview =
        info.firstPrompt?.trim() && info.firstPrompt.trim() !== title
          ? info.firstPrompt.trim()
          : undefined;
      results.push({
        id: info.sessionId,
        title,
        ...(preview ? { preview } : {}),
        ...(info.gitBranch ? { gitBranch: info.gitBranch } : {}),
        updatedAt: new Date(info.lastModified).toISOString(),
        activeExternally: probe.active.has(info.sessionId),
      });
    }
    results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return results;
  });
