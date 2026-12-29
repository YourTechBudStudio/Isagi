/**
 * OpenCode v2 in-place conversation + file rewind (`program-design.md` §3.9, D-9).
 *
 * Previews file diffs via `GET /api/session/{id}/diff`, stages and commits reverts via
 * `POST .../revert/stage` + `POST .../revert/commit` with `DELETE .../revert` rollback on
 * pre-commit failure, wraps execution in `rewindLatch` to suppress phantom `session.execution.*`
 * events, and re-hydrates surviving children only.
 */
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect } from 'effect';

import {
  RewindRefusedError,
  type RewindSourcePreview,
  type RewindSourceResult,
  type SpawnRecord,
} from '../../drivers/sdk/contract.js';
import { OpenCodeHttpError, OpenCodeTransportError, type OpenCodeClient } from './client.js';
import { hydrateOpenCodeSession } from './hydrate.js';
import type { OpenCodeChildState, OpenCodeTurnState } from './turn.js';

export interface OpenCodeRewindContext {
  readonly client: OpenCodeClient;
  readonly rootSessionId: string | null;
  readonly getTurnState: () => OpenCodeTurnState;
  readonly turnOpeningUserMessageIds: readonly string[];
  readonly allUserMessageIds: readonly string[];
}

function resolveTargetMessageId(
  turnState: OpenCodeTurnState,
  targetPromptId: string,
  turnOpeningUserMessageIds: readonly string[],
): string | null {
  const mapped = turnState.promptIdToInboxId.get(targetPromptId) ?? targetPromptId;
  return turnOpeningUserMessageIds.includes(mapped) ? mapped : null;
}

export function previewOpenCodeRewind(
  ctx: OpenCodeRewindContext,
  targetPromptId: string,
): Effect.Effect<RewindSourcePreview, RewindRefusedError> {
  return Effect.gen(function* () {
    const turnState = ctx.getTurnState();
    if (turnState.turnOpen || turnState.rootExecuting) {
      return yield* new RewindRefusedError({
        reason: 'busy',
        diagnostic: 'Cannot preview rewind while OpenCode session is busy.',
      });
    }
    if (ctx.rootSessionId === null) {
      return yield* new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: 'No OpenCode session has started yet.',
      });
    }
    const targetMessageId = resolveTargetMessageId(
      turnState,
      targetPromptId,
      ctx.turnOpeningUserMessageIds,
    );
    if (targetMessageId === null) {
      return yield* new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: `Prompt ${targetPromptId} is not an eligible OpenCode rewind target.`,
      });
    }

    const newestUserMessageId = ctx.allUserMessageIds.at(-1);
    const diffResult = yield* ctx.client
      .getDiff(ctx.rootSessionId, targetMessageId, newestUserMessageId)
      .pipe(Effect.result);

    if (diffResult._tag === 'Failure') {
      return {
        canRewind: true,
        filesStatus: 'unknown',
        files: null,
      };
    }

    const files = diffResult.success;
    const insertions = files.reduce((sum, f) => sum + f.additions, 0);
    const deletions = files.reduce((sum, f) => sum + f.deletions, 0);

    return {
      canRewind: true,
      filesStatus: 'checked',
      files: { count: files.length, insertions, deletions },
    };
  });
}

export interface ExecuteOpenCodeRewindOptions extends OpenCodeRewindContext {
  readonly targetPromptId: string;
  readonly revertFiles: boolean;
  readonly onRewindStarted: () => Effect.Effect<void>;
  readonly onRewindFinished: (result: {
    readonly survivingUserMessageIds: ReadonlySet<string>;
    readonly children?: ReadonlyMap<string, OpenCodeChildState> | undefined;
    readonly shells?: ReadonlyMap<string, SpawnRecord> | undefined;
    readonly emittedEntryKeys?: ReadonlySet<string> | undefined;
    readonly turnOpeningUserMessageIds: readonly string[];
    readonly allUserMessageIds: readonly string[];
  }) => Effect.Effect<void>;
}

function mapStageHttpError(error: OpenCodeHttpError): RewindRefusedError {
  if (error.status === 409) {
    return new RewindRefusedError({
      reason: 'busy',
      diagnostic: error.message,
    });
  }
  if (error.status === 404) {
    return new RewindRefusedError({
      reason: 'invalid_target',
      diagnostic: error.message,
    });
  }
  return new RewindRefusedError({
    reason: 'provider_failed',
    diagnostic: error.message,
  });
}

export function executeOpenCodeRewind(
  options: ExecuteOpenCodeRewindOptions,
): Effect.Effect<RewindSourceResult, RewindRefusedError | ToolFault> {
  return Effect.gen(function* () {
    const turnState = options.getTurnState();
    if (turnState.turnOpen || turnState.rootExecuting) {
      return yield* new RewindRefusedError({
        reason: 'busy',
        diagnostic: 'Cannot rewind while OpenCode session is busy.',
      });
    }
    if (options.rootSessionId === null) {
      return yield* new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: 'No OpenCode session has started yet.',
      });
    }
    const targetMessageId = resolveTargetMessageId(
      turnState,
      options.targetPromptId,
      options.turnOpeningUserMessageIds,
    );
    if (targetMessageId === null) {
      return yield* new RewindRefusedError({
        reason: 'invalid_target',
        diagnostic: `Prompt ${options.targetPromptId} is not an eligible OpenCode rewind target.`,
      });
    }

    const sessionId = options.rootSessionId;
    yield* options.onRewindStarted();
    let latchReleased = false;

    const releaseFallbackLatch = () =>
      latchReleased
        ? Effect.void
        : Effect.suspend(() => {
            latchReleased = true;
            return options.onRewindFinished({
              survivingUserMessageIds: new Set(options.allUserMessageIds),
              turnOpeningUserMessageIds: options.turnOpeningUserMessageIds,
              allUserMessageIds: options.allUserMessageIds,
            });
          });

    return yield* Effect.gen(function* () {
      const stagedResult = yield* options.client
        .stageRevert(sessionId, {
          messageID: targetMessageId,
          files: options.revertFiles,
        })
        .pipe(Effect.result);

      if (stagedResult._tag === 'Failure') {
        const err = stagedResult.failure;
        if (err instanceof OpenCodeHttpError) {
          return yield* mapStageHttpError(err);
        }
        // Transport failure during stage: server may have applied the stage before failing;
        // attempt rollback and report unknown outcome rather than a definite refusal.
        yield* options.client.clearRevert(sessionId).pipe(Effect.catch(() => Effect.void));
        return yield* new ToolFault({ reason: 'OpenCodeRewindOutcomeUnknown' });
      }

      const staged = stagedResult.success;

      const commitResult = yield* options.client.commitRevert(sessionId).pipe(Effect.result);
      if (commitResult._tag === 'Failure') {
        const err = commitResult.failure;
        // Roll back staged revert on failure
        yield* options.client.clearRevert(sessionId).pipe(Effect.catch(() => Effect.void));
        if (err instanceof OpenCodeTransportError) {
          return yield* new ToolFault({ reason: 'OpenCodeRewindOutcomeUnknown' });
        }
        return yield* mapStageHttpError(err);
      }

      // Re-hydrate in place, filtering children to surviving subagent references only
      const hydrated = yield* hydrateOpenCodeSession(options.client, sessionId, {
        mode: 'resume',
        fallbackMaxTokens: turnState.activeModelLimitContext,
        filterChildrenToSurviving: true,
        normalizeAlias: false,
      }).pipe(Effect.mapError(() => new ToolFault({ reason: 'OpenCodeRewindOutcomeUnknown' })));

      const survivingUserMessageIds = new Set(hydrated.allUserMessageIds);
      latchReleased = true;
      yield* options.onRewindFinished({
        survivingUserMessageIds,
        children: hydrated.children,
        shells: hydrated.shells,
        emittedEntryKeys: hydrated.emittedEntryKeys,
        turnOpeningUserMessageIds: hydrated.turnOpeningUserMessageIds,
        allUserMessageIds: hydrated.allUserMessageIds,
      });

      return {
        sessionId,
        history: hydrated.history,
        spawns: hydrated.spawns,
        filesReverted: options.revertFiles ? staged.files.length : 0,
      };
    }).pipe(Effect.onExit(() => releaseFallbackLatch()));
  });
}
