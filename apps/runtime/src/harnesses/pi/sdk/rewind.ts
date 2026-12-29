/**
 * Pi conversation-only `fork` rewind (`program-design.md` §3.9, §4.3, D-9).
 *
 * Refuses while streaming, a dialog is open, active async runs exist, or inspect waiters are
 * pending (Pi itself does not refuse a fork mid-turn). Calls `fork { entryId }`, re-projects
 * history via `get_entries`, returns `sessionId: null` for a first-prompt target, and re-runs
 * `get_commands` because `fork` restarts extensions.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect } from 'effect';

import {
  RewindRefusedError,
  type RewindSourcePreview,
  type RewindSessionInput,
  type RewindSourceResult,
} from '../../drivers/sdk/contract.js';
import { parsePiCommands, parsePiStateData } from './capabilities.js';
import { parseGetEntriesResponse, projectPiEntriesToHistory } from './hydrate.js';
import type { PiRpcClient } from './rpc.js';
import { commandsIndicatePiSubagents, type ForegroundSubagentProjection } from './subagents.js';

export interface PiRewindGuardState {
  readonly piStreaming: boolean;
  readonly hasOpenDialog: boolean;
  readonly hasActiveAsyncRuns: boolean;
  readonly hasPendingInspectWaiters: boolean;
  readonly promptIdToEntryId: ReadonlyMap<string, string>;
  readonly previousSubagentsDetected?: boolean | undefined;
}

export interface PiRewindOutcome {
  readonly result: RewindSourceResult;
  /** Pi's actual forked session ID (even when `result.sessionId` is `null` for an empty fork). */
  readonly liveSessionId: string | null;
  readonly resetSessionStarted: boolean;
  readonly promptEntryIds: ReadonlySet<string>;
  readonly lastSeenEntryId: string | null;
  readonly piSubagentsDetected: boolean;
  readonly foregroundTranscripts: ReadonlyMap<string, ForegroundSubagentProjection['transcripts']>;
}

function resolveTargetEntryId(
  targetPromptId: string,
  promptIdToEntryId: ReadonlyMap<string, string>,
): string | null {
  return promptIdToEntryId.get(targetPromptId) ?? null;
}

export function previewPiRewind(
  targetPromptId: string,
  guard: PiRewindGuardState,
): Effect.Effect<RewindSourcePreview, RewindRefusedError> {
  if (
    guard.piStreaming ||
    guard.hasOpenDialog ||
    guard.hasActiveAsyncRuns ||
    guard.hasPendingInspectWaiters
  ) {
    return Effect.fail(
      new RewindRefusedError({
        reason: 'busy',
        diagnostic:
          'Cannot preview rewind while Pi is busy, awaiting input, or running background tasks.',
      }),
    );
  }
  if (resolveTargetEntryId(targetPromptId, guard.promptIdToEntryId) === null) {
    return Effect.fail(
      new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: `Unknown or ineligible Pi rewind target: ${targetPromptId}`,
      }),
    );
  }
  return Effect.succeed({
    canRewind: true,
    filesStatus: 'unsupported',
    files: null,
  });
}

function isInvalidEntryError(fault: ToolFault): boolean {
  const lower = fault.reason.toLowerCase();
  return (
    lower.includes('not found') ||
    lower.includes('unknown entry') ||
    lower.includes('invalid entry') ||
    lower.includes('entry id') ||
    lower.includes('cannot fork')
  );
}

export function executePiRewind(
  rpc: PiRpcClient,
  input: RewindSessionInput,
  guard: PiRewindGuardState,
): Effect.Effect<PiRewindOutcome, RewindRefusedError | ToolFault> {
  return Effect.gen(function* () {
    if (
      guard.piStreaming ||
      guard.hasOpenDialog ||
      guard.hasActiveAsyncRuns ||
      guard.hasPendingInspectWaiters
    ) {
      return yield* new RewindRefusedError({
        reason: 'busy',
        diagnostic:
          'Cannot rewind while Pi is streaming, awaiting dialog input, or running background tasks.',
      });
    }

    const entryId = resolveTargetEntryId(input.targetPromptId, guard.promptIdToEntryId);
    if (entryId === null) {
      return yield* new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: `Unknown or ineligible Pi rewind target: ${input.targetPromptId}`,
      });
    }

    const forkResponse = yield* rpc.request('fork', { entryId }).pipe(
      Effect.mapError((fault) => {
        // Only Pi's explicit `success: false` RPC responses (`PiRpcError(fork): ...`) are definite refusals.
        // Timeouts, frame errors, stdin errors, and exits leave fork outcome unknown and must fault.
        if (fault.reason.startsWith('PiRpcError(fork)')) {
          return new RewindRefusedError({
            reason: isInvalidEntryError(fault) ? 'invalid_target' : 'provider_failed',
            diagnostic: fault.reason,
          });
        }
        return new ToolFault({ reason: 'PiRewindOutcomeUnknown' });
      }),
    );

    const forkRec =
      forkResponse && typeof forkResponse === 'object'
        ? (forkResponse as Record<string, unknown>)
        : null;
    if (forkRec?.cancelled === true) {
      return yield* new RewindRefusedError({
        reason: 'provider_failed',
        diagnostic: 'Pi cancelled the fork operation.',
      });
    }

    const [rawState, rawEntries, commandsResult] = yield* Effect.all([
      rpc
        .request('get_state')
        .pipe(Effect.mapError(() => new ToolFault({ reason: 'PiRewindOutcomeUnknown' }))),
      rpc
        .request('get_entries')
        .pipe(Effect.mapError(() => new ToolFault({ reason: 'PiRewindOutcomeUnknown' }))),
      rpc.request('get_commands').pipe(
        Effect.map((raw) => ({ ok: true as const, raw })),
        Effect.catch((fault) =>
          Effect.logWarning('Pi post-fork get_commands failed; preserving previous detection').pipe(
            Effect.annotateLogs({ harness: 'pi', reason: fault.reason }),
            Effect.as({ ok: false as const }),
          ),
        ),
      ),
    ]);

    const stateData = parsePiStateData(rawState);
    const { entries, leafId } = parseGetEntriesResponse(rawEntries);
    const projected = projectPiEntriesToHistory(entries, leafId);
    const piSubagentsDetected = commandsResult.ok
      ? commandsIndicatePiSubagents(parsePiCommands(commandsResult.raw)) ||
        projected.piSubagentsDetected
      : (guard.previousSubagentsDetected ?? false) || projected.piSubagentsDetected;

    const isEmptyAfterFork = projected.promptEntryIds.size === 0;
    const sessionId = isEmptyAfterFork ? null : stateData.sessionId;

    return {
      result: {
        sessionId,
        history: projected.entries,
        spawns: projected.spawns,
        filesReverted: 0,
      },
      liveSessionId: stateData.sessionId,
      resetSessionStarted: isEmptyAfterFork,
      promptEntryIds: projected.promptEntryIds,
      lastSeenEntryId: projected.lastSeenEntryId,
      piSubagentsDetected,
      foregroundTranscripts: projected.foregroundTranscripts,
    };
  });
}
