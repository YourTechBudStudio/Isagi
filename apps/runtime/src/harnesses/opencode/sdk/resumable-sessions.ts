/**
 * OpenCode v2 `/resume` session listing via `opencode api --standalone` (`program-design.md`
 * §3.9, D-9).
 *
 * Lists non-archived root sessions for the canonical and (if distinct) raw `cwd`, merged by id,
 * dropping sessions that never ran (`time.busy === undefined`), and setting `activeExternally:
 * false`. Maps missing binary, non-zero exit, or malformed JSON to `store_unreadable`.
 */
import { realpathSync } from 'node:fs';

import { Effect } from 'effect';

import {
  ResumableSessionsUnavailableError,
  type ListResumableSessionsContext,
  type ResumableSessionSummary,
} from '../../drivers/sdk/contract.js';
import { buildResumableSummary } from '../../drivers/sdk/resumable-candidates.js';
import {
  runOpenCodeStandaloneApi,
  type OpenCodeStandaloneApiError,
  type RunOpenCodeStandaloneApiOptions,
} from '../standalone-api.js';
import { decodeSessionInfo, unwrapOpenCodeData, type OpenCodeSessionInfo } from './client.js';

export type StandaloneApiRunner = (
  options: RunOpenCodeStandaloneApiOptions,
) => Effect.Effect<unknown, OpenCodeStandaloneApiError>;

function canonicalizeCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

function sessionUpdatedIso(session: OpenCodeSessionInfo): string {
  const epochMs = session.updated ?? session.created ?? Date.now();
  const date = new Date(epochMs);
  return Number.isNaN(date.getTime()) ? new Date().toISOString() : date.toISOString();
}

function toSummary(session: OpenCodeSessionInfo): ResumableSessionSummary {
  return buildResumableSummary({
    id: session.id,
    title: session.title,
    updatedAt: sessionUpdatedIso(session),
    activeExternally: false,
  });
}

function isNotFoundStandaloneError(error: OpenCodeStandaloneApiError): boolean {
  return error.reason === 'probe_failed' && /\bHTTP\s+404\b/i.test(error.diagnostic);
}

function toUnavailableError(error: OpenCodeStandaloneApiError): ResumableSessionsUnavailableError {
  return new ResumableSessionsUnavailableError({
    reason: 'store_unreadable',
    diagnostic: error.diagnostic,
  });
}

export function listOpenCodeResumableSessionsWith(
  runApi: StandaloneApiRunner,
): (
  ctx: ListResumableSessionsContext,
) => Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailableError> {
  return (ctx) =>
    Effect.gen(function* () {
      const canonical = canonicalizeCwd(ctx.cwd);
      const allowedDirs = new Set<string>([ctx.cwd, canonical]);

      if (ctx.targetId !== undefined) {
        const raw = yield* runApi({
          environment: ctx.environment,
          method: 'GET',
          path: `/api/session/${encodeURIComponent(ctx.targetId)}`,
        }).pipe(
          Effect.catch((error) =>
            isNotFoundStandaloneError(error)
              ? Effect.succeed(null)
              : Effect.fail(toUnavailableError(error)),
          ),
        );
        if (raw === null) return [];
        const info = decodeSessionInfo(unwrapOpenCodeData(raw));
        if (
          info === null ||
          info.parentID !== null ||
          info.archived !== null ||
          info.busy === null ||
          info.directory === null ||
          !allowedDirs.has(info.directory)
        ) {
          return [];
        }
        return [toSummary(info)];
      }

      const directories = canonical === ctx.cwd ? [canonical] : [canonical, ctx.cwd];
      const byId = new Map<string, OpenCodeSessionInfo>();

      for (const dir of directories) {
        const query = `directory=${encodeURIComponent(dir)}&parentID=null&archived=false&order=desc&limit=100`;
        const raw = yield* runApi({
          environment: ctx.environment,
          method: 'GET',
          path: `/api/session?${query}`,
        }).pipe(Effect.mapError(toUnavailableError));

        const data = unwrapOpenCodeData(raw);
        if (!Array.isArray(data)) {
          return yield* new ResumableSessionsUnavailableError({
            reason: 'store_unreadable',
            diagnostic: 'Unexpected response shape from OpenCode /api/session listing.',
          });
        }

        for (const item of data) {
          const info = decodeSessionInfo(item);
          if (info === null) continue;
          if (info.parentID !== null || info.archived !== null || info.busy === null) continue;
          const existing = byId.get(info.id);
          if (existing === undefined || (info.updated ?? 0) > (existing.updated ?? 0)) {
            byId.set(info.id, info);
          }
        }
      }

      return [...byId.values()]
        .sort((a, b) => (b.updated ?? b.created ?? 0) - (a.updated ?? a.created ?? 0))
        .map(toSummary);
    });
}

export const listOpenCodeResumableSessions =
  listOpenCodeResumableSessionsWith(runOpenCodeStandaloneApi);
