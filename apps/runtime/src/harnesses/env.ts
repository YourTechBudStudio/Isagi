import { Effect } from 'effect';

import { describeOperationalCause } from '../platform/diagnostics/index.js';
import type { AgentSessionArtifacts } from './ledger.js';

/**
 * The `ISAGI_*` variables a terminal harness's hooks and extension need: which session and PTY they report for, and
 * the folder their ledger goes in. SDK workers get none, because they run no hooks.
 */
export const harnessEnvForProcess = Effect.fn('harnesses.harnessEnvForProcess')(function* (input: {
  readonly agentSessionId: number;
  readonly ptyProcessId: number;
  readonly artifacts: AgentSessionArtifacts['Service'];
}) {
  const folder = yield* input.artifacts
    .prepareProcessArtifacts({ agentSessionId: input.agentSessionId })
    .pipe(
      Effect.catch((error) =>
        Effect.logWarning('Agent session process artifact preparation failed').pipe(
          Effect.annotateLogs({
            agentSessionId: input.agentSessionId,
            ptyProcessId: input.ptyProcessId,
            path: error.path,
            code: error.code,
            cause: describeOperationalCause(error.cause),
          }),
          Effect.as(input.artifacts.paths({ agentSessionId: input.agentSessionId })),
        ),
      ),
    );
  const environment: NodeJS.ProcessEnv = {
    ISAGI_AGENT_SESSION_ID: String(input.agentSessionId),
    ISAGI_PTY_PROCESS_ID: String(input.ptyProcessId),
    ISAGI_HARNESS_ARTIFACT_DIRECTORY: folder.directory,
  };
  return environment;
});
