import { Effect } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { ResumableSessionsUnavailableError, type ResumableSessionSummary } from './contract.js';

export type ExternalIdsProbeResult =
  | { readonly ok: true; readonly active: ReadonlySet<string> }
  | { readonly ok: false; readonly diagnostic: string };

/**
 * Unwraps an external-session probe result or logs a warning and fails with
 * `ResumableSessionsUnavailableError('probe_failed')`.
 */
export const requireExternalProbeOk = (
  harness: AgentHarness,
  probe: ExternalIdsProbeResult,
): Effect.Effect<ReadonlySet<string>, ResumableSessionsUnavailableError> => {
  if (probe.ok) return Effect.succeed(probe.active);
  return Effect.logWarning('External session probe failed for resumable listing').pipe(
    Effect.annotateLogs({ harness, diagnostic: probe.diagnostic }),
    Effect.andThen(
      Effect.fail(
        new ResumableSessionsUnavailableError({
          reason: 'probe_failed',
          diagnostic: probe.diagnostic,
        }),
      ),
    ),
  );
};

/** Builds a normalized `ResumableSessionSummary` with shared title/preview fallback semantics. */
export function buildResumableSummary(input: {
  readonly id: string;
  readonly title: string | null | undefined;
  readonly preview?: string | null | undefined;
  readonly gitBranch?: string | null | undefined;
  readonly updatedAt: string;
  readonly messageCount?: number | undefined;
  readonly activeExternally: boolean;
}): ResumableSessionSummary {
  const trimmedTitle = input.title?.trim() ?? '';
  const trimmedPreview = input.preview?.trim() ?? '';
  const title = trimmedTitle || trimmedPreview || input.id.slice(0, 8);
  const preview = trimmedPreview && trimmedPreview !== title ? trimmedPreview : undefined;
  const gitBranch = input.gitBranch?.trim() || undefined;
  return {
    id: input.id,
    title,
    ...(preview !== undefined ? { preview } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    updatedAt: input.updatedAt,
    ...(input.messageCount !== undefined ? { messageCount: input.messageCount } : {}),
    activeExternally: input.activeExternally,
  };
}
