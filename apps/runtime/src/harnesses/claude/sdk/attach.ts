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
import type { WorkerEntry } from '@yourtechbudstudio/fluidcast-tool-agent';
import { Effect } from 'effect';

import { WorkerSetupError } from '../../sdk/index.js';
import { historyEntries } from './transcript.js';

/** A stored Claude Code session's recorded directory and normalized history. */
export interface AttachedClaudeSession {
  readonly cwd: string;
  readonly history: ReadonlyArray<WorkerEntry>;
}

/** The SDK's session readers. */
export interface SessionStore {
  readonly getSessionInfo: typeof getSessionInfo;
  readonly getSessionMessages: typeof getSessionMessages;
  readonly listSubagents: typeof listSubagents;
  readonly getSubagentMessages: typeof getSubagentMessages;
}

/**
 * Checks a session exists and reads its directory (its recorded one, else `cwd`) and its history,
 * with each earlier subagent nested under its starting call. Spawns nothing.
 */
export const attachWith =
  (store: SessionStore, cwd: string) =>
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
      return { cwd: dir, history: historyEntries(main, subagents) };
    });
