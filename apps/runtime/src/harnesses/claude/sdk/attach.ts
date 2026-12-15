/**
 * Preloading a stored Claude Code session, with the SDK's session readers as a parameter so it can
 * be driven by synthetic history.
 */
import type {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
} from '@anthropic-ai/claude-agent-sdk';
import { Effect } from 'effect';

import { WorkerSetupError, type LiveSdkEntry, type SpawnRecord } from '../../drivers/sdk/index.js';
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
  readonly workflowMeta: ReadonlyArray<RestoredWorkflowMeta>;
  readonly tasks: ClaudeTaskTracker;
}

/** The SDK's session readers. */
export interface SessionStore {
  readonly getSessionInfo: typeof getSessionInfo;
  readonly getSessionMessages: typeof getSessionMessages;
  readonly listSubagents: typeof listSubagents;
  readonly getSubagentMessages: typeof getSubagentMessages;
}

/**
 * Checks a session exists and reads its directory (its recorded one, else `cwd`), its history
 * (with each earlier subagent nested under its starting call), and restored spawns/workflows.
 * Spawns nothing.
 */
export const attachWith =
  (store: SessionStore, cwd: string, environment?: NodeJS.ProcessEnv) =>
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
      const [main, agentIds] = yield* Effect.all([
        read(() => store.getSessionMessages(sessionId, { dir })),
        read(() => store.listSubagents(sessionId, { dir })),
      ]);
      const subagents = yield* Effect.forEach(agentIds, (agentId) =>
        read(() => store.getSubagentMessages(sessionId, agentId, { dir })).pipe(
          Effect.map((messages) => ({ agentId, messages })),
        ),
      );
      const { history, spawns, tasks } = historyWithSpawns(main, subagents);
      const workflows = restoreClaudeWorkflowSpawnsWithMeta({
        sessionId,
        cwd: dir,
        mainMessages: main,
        environment,
      });
      return {
        cwd: dir,
        history,
        spawns: [...spawns, ...workflows.spawns],
        workflowMeta: workflows.meta,
        tasks,
      };
    });
