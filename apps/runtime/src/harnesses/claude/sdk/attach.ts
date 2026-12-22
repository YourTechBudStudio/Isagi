/**
 * Preloading a stored Claude Code session, with the SDK's session readers as a parameter so it can
 * be driven by synthetic history.
 */
import type {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  SessionMessage,
} from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { WorkerSetupError, type LiveSdkEntry, type SpawnRecord } from '../../drivers/sdk/index.js';
import type { PersistedClaudeRewindPoint } from '../rewind-point.js';
import type { ClaudeTaskTracker } from './tasks.js';
import { historyWithSpawns } from './transcript.js';
import {
  restoreClaudeWorkflowSpawnsWithMeta,
  type RestoredWorkflowMeta,
} from './workflow-tracker.js';

/** A stored Claude Code session's recorded directory, normalized history, and restored spawns. */
export interface AttachedClaudeSession {
  readonly cwd: string;
  readonly history: ReadonlyArray<LiveSdkEntry>;
  readonly spawns: ReadonlyArray<SpawnRecord>;
  readonly spawnIdByTaskId: ReadonlyMap<string, string>;
  readonly workflowMeta: ReadonlyArray<RestoredWorkflowMeta>;
  readonly tasks: ClaudeTaskTracker;
  /** True when a persisted rewind point was superseded by newer native transcript entries. */
  readonly supersededRewindPoint?: boolean;
}

/** The SDK's session readers. */
export interface SessionStore {
  readonly getSessionInfo: typeof getSessionInfo;
  readonly getSessionMessages: typeof getSessionMessages;
  readonly listSubagents: typeof listSubagents;
  readonly getSubagentMessages: typeof getSubagentMessages;
}

/** Shared projection used by both `attachWith` and in-place rewind (single source of truth). */
export const projectClaudeSession = (
  store: SessionStore,
  sessionId: string,
  dir: string,
  mainMessages: ReadonlyArray<SessionMessage>,
  environment?: NodeJS.ProcessEnv,
): Effect.Effect<AttachedClaudeSession, WorkerSetupError> =>
  Effect.gen(function* () {
    const read = <A>(promise: () => Promise<A>) =>
      Effect.tryPromise({
        try: promise,
        catch: () => new WorkerSetupError({ sessionId, reason: 'SessionUnreadable' }),
      });
    const agentIds = yield* read(() => store.listSubagents(sessionId, { dir }));
    const subagents = yield* Effect.forEach(agentIds, (agentId) =>
      read(() => store.getSubagentMessages(sessionId, agentId, { dir })).pipe(
        Effect.map((messages) => ({ agentId, messages })),
      ),
    );
    const { history, spawns, tasks, spawnIdByTaskId } = historyWithSpawns(mainMessages, subagents);
    const workflows = restoreClaudeWorkflowSpawnsWithMeta({
      sessionId,
      cwd: dir,
      mainMessages,
      environment,
    });
    return {
      cwd: dir,
      history,
      spawns: [...spawns, ...workflows.spawns],
      spawnIdByTaskId,
      workflowMeta: workflows.meta,
      tasks,
    };
  });

/**
 * Checks a session exists and reads its directory (its recorded one, else `cwd`), its history
 * (with each earlier subagent nested under its starting call), and restored spawns/workflows.
 * When `rewindPoint` is provided (from a persisted rewind point), truncates `main` at
 * `rewindPoint.resumeSessionAt` unless the native transcript's leaf UUID has moved past
 * `rewindPoint.tailUuid` (in which case the point is self-invalidated and `supersededRewindPoint`
 * is returned as `true`). Spawns nothing.
 */
export const attachWith =
  (
    store: SessionStore,
    cwd: string,
    environment?: NodeJS.ProcessEnv,
    rewindPoint?: PersistedClaudeRewindPoint | undefined,
  ) =>
  (sessionId: string): Effect.Effect<AttachedClaudeSession, WorkerSetupError> =>
    Effect.gen(function* () {
      const read = <A>(promise: () => Promise<A>) =>
        Effect.tryPromise({
          try: promise,
          catch: () => new WorkerSetupError({ sessionId, reason: 'SessionUnreadable' }),
        });
      const info = yield* read(() => store.getSessionInfo(sessionId));
      if (info === undefined) {
        return yield* new WorkerSetupError({ sessionId, reason: 'SessionNotFound' });
      }
      const dir = info.cwd ?? cwd;
      const allMain = yield* read(() => store.getSessionMessages(sessionId, { dir }));
      let main = allMain;
      let supersededRewindPoint = false;
      if (rewindPoint !== undefined) {
        const currentLeafUuid = allMain.at(-1)?.uuid;
        if (
          rewindPoint.tailUuid !== undefined &&
          currentLeafUuid !== undefined &&
          currentLeafUuid !== rewindPoint.tailUuid
        ) {
          supersededRewindPoint = true;
        } else {
          const cutIdx = allMain.findIndex((m) => m.uuid === rewindPoint.resumeSessionAt);
          if (cutIdx !== -1) {
            main = allMain.slice(0, cutIdx + 1);
          }
        }
      }
      const projected = yield* projectClaudeSession(store, sessionId, dir, main, environment);
      return supersededRewindPoint ? { ...projected, supersededRewindPoint: true } : projected;
    });
