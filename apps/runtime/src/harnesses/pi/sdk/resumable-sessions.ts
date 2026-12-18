/**
 * Pi `/resume` session listing (`program-design.md` §3.9, D-9).
 *
 * Delegates to shared `pi/session-files.ts`, keeps sessions whose header `cwd` matches raw or
 * canonical `cwd` with `messageCount > 0` (forks included), and sets `activeExternally: false`.
 */
import { Effect } from 'effect';

import {
  ResumableSessionsUnavailableError,
  type ListResumableSessionsContext,
  type ResumableSessionSummary,
} from '../../drivers/sdk/contract.js';
import { buildResumableSummary } from '../../drivers/sdk/resumable-candidates.js';
import {
  listPiSessionFiles,
  piCandidateCwds,
  readPiSessionFileSummary,
  resolvePiSessionFile,
  type PiSessionFileSummary,
} from '../session-files.js';

function matchesCwd(headerCwd: string | null, allowedCwds: ReadonlySet<string>): boolean {
  if (!headerCwd) return false;
  return allowedCwds.has(headerCwd);
}

function toResumableSummary(summary: PiSessionFileSummary): ResumableSessionSummary {
  return buildResumableSummary({
    id: summary.id,
    title: summary.name || summary.firstMessage,
    preview: summary.firstMessage,
    updatedAt: summary.modifiedAt,
    messageCount: summary.messageCount,
    activeExternally: false,
  });
}

export function listPiResumableSessions(
  context: ListResumableSessionsContext,
): Effect.Effect<readonly ResumableSessionSummary[], ResumableSessionsUnavailableError> {
  const allowedCwds = new Set(piCandidateCwds(context.cwd));

  if (context.targetId) {
    const targetId = context.targetId;
    return resolvePiSessionFile({
      cwd: context.cwd,
      sessionId: targetId,
      environment: context.environment,
    }).pipe(
      Effect.flatMap((path) =>
        path === null ? Effect.succeed(null) : readPiSessionFileSummary(path),
      ),
      Effect.map((summary) => {
        if (
          summary === null ||
          summary.messageCount <= 0 ||
          !matchesCwd(summary.headerCwd, allowedCwds)
        ) {
          return [];
        }
        return [toResumableSummary(summary)];
      }),
    );
  }

  return listPiSessionFiles({
    cwd: context.cwd,
    environment: context.environment,
  }).pipe(
    Effect.mapError(
      (error) =>
        new ResumableSessionsUnavailableError({
          reason: 'store_unreadable',
          diagnostic: error.diagnostic,
        }),
    ),
    Effect.map((files) =>
      files
        .filter((file) => file.messageCount > 0 && matchesCwd(file.headerCwd, allowedCwds))
        .map(toResumableSummary),
    ),
  );
}
