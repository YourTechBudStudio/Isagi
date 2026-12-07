/**
 * OpenCode's terminal driver (program design §4.3–§4.5): `opencode --standalone [-s <id>]` with the per-invocation
 * config in `envOverrides`. The agent check and the stored-model read are injected so tests spawn nothing and open no
 * real store.
 */
import { Effect } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import type { TerminalDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { HarnessAdapterError } from '../../types.js';
import {
  aliasOfStoredModel,
  freshConfigContent,
  openCodeCliConfigContent,
  openCodeLaunchRequest,
  openCodeModelAlias,
  resumeConfigContent,
  type OpenCodeConfigContent,
  type StoredSessionModel,
} from '../launch.js';
import { openCodePluginDirectory } from '../plugin.js';
import {
  openCodeStorePath,
  readOpenCodeSessionModel,
  type OpenCodeStoreUnreadable,
} from '../store.js';
import { checkOpenCodeAgent, type OpenCodeAgentCheck } from './agents.js';
import { openCodeObserver } from './observe.js';
import { ignoreOpenCodeSessionRecord, openCodeReadiness } from './readiness.js';

export interface OpenCodeTerminalDeps {
  readonly checkAgent: (input: {
    readonly agent: string;
    readonly cwd: string;
  }) => Effect.Effect<OpenCodeAgentCheck>;
  readonly sessionModel: (
    sessionId: string,
  ) => Effect.Effect<StoredSessionModel | null, OpenCodeStoreUnreadable>;
}

const refusalReasons = {
  subagent: 'it is a subagent',
  hidden: 'it is hidden',
} as const;

export function makeOpenCodeTerminalDriver(deps: OpenCodeTerminalDeps): TerminalDriver {
  return {
    launch: (session, context) =>
      Effect.gen(function* () {
        const pluginDirectory = openCodePluginDirectory(context.dataRoot);
        let content: OpenCodeConfigContent;
        let args: readonly string[];
        if (context.resume._tag === 'Resume') {
          // OpenCode's session keeps its agent, model and effort; only an Isagi alias must be declared again.
          const sessionId = nativeValue(context.resume.native);
          const stored = yield* deps.sessionModel(sessionId).pipe(
            Effect.catchTag('OpenCodeStoreUnreadable', (error) =>
              Effect.logWarning('OpenCode session model could not be read for resume').pipe(
                Effect.annotateLogs({
                  agentSessionId: session.id,
                  sessionId,
                  path: error.path,
                  cause: describeOperationalCause(error.cause),
                }),
                Effect.as(null),
              ),
            ),
          );
          content = resumeConfigContent({ pluginDirectory, stored });
          args = ['--standalone', '-s', sessionId];
          yield* Effect.logInfo('OpenCode harness launch envelope prepared').pipe(
            Effect.annotateLogs({
              agentSessionId: session.id,
              cwd: session.cwd,
              resume: 'Resume',
              alias: stored === null ? null : (aliasOfStoredModel(stored)?.alias ?? null),
              pluginDirectory,
            }),
          );
        } else {
          const check = openCodeLaunchRequest(context, 'terminal');
          if (check._tag === 'Refused') {
            return yield* Effect.fail(
              new HarnessAdapterError('invalid_launch_options', check.message),
            );
          }
          const { request } = check;
          let agentCheck: OpenCodeAgentCheck['_tag'] | null = null;
          if (request.agent !== null) {
            const result = yield* deps.checkAgent({ agent: request.agent, cwd: session.cwd });
            agentCheck = result._tag;
            if (result._tag === 'Refused') {
              const reason =
                result.reason === 'unknown'
                  ? `it is not defined for ${session.cwd}`
                  : refusalReasons[result.reason];
              return yield* Effect.fail(
                new HarnessAdapterError(
                  'invalid_launch_options',
                  `OpenCode agent "${request.agent}" cannot run this session: ${reason}. Use a primary agent, such as build or plan.`,
                ),
              );
            }
            if (result._tag === 'Unchecked') {
              yield* Effect.logWarning('OpenCode agent check could not run').pipe(
                Effect.annotateLogs({
                  agentSessionId: session.id,
                  agent: request.agent,
                  cwd: session.cwd,
                  diagnostic: result.diagnostic,
                }),
              );
            }
          }
          content = freshConfigContent({ pluginDirectory, agentSessionId: session.id, request });
          args = ['--standalone'];
          yield* Effect.logInfo('OpenCode harness launch envelope prepared').pipe(
            Effect.annotateLogs({
              agentSessionId: session.id,
              cwd: session.cwd,
              resume: 'Fresh',
              agent: request.agent,
              model: context.model,
              effort: context.effort,
              alias:
                request.model !== null && request.effort !== null
                  ? openCodeModelAlias(request.model.model, session.id)
                  : null,
              pluginDirectory,
              agentCheck,
            }),
          );
        }
        return {
          command: 'opencode',
          args,
          cwd: session.cwd,
          launchMode: 'user_shell' as const,
          envOverrides: {
            OPENCODE_CONFIG_CONTENT: JSON.stringify(content),
            OPENCODE_CLI_CONFIG_CONTENT: openCodeCliConfigContent,
          },
          envForProcess: context.envForProcess,
          programStatus: { recordPath: context.folder.programStatusPath },
        };
      }),
    observe: openCodeObserver,
    readiness: openCodeReadiness,
    ignoreReport: ignoreOpenCodeSessionRecord,
  };
}

/** The live driver: the agent check through the login shell; the stored model from the runtime host's store. */
export const openCodeTerminalDriver: TerminalDriver = makeOpenCodeTerminalDriver({
  checkAgent: checkOpenCodeAgent,
  sessionModel: (sessionId) => readOpenCodeSessionModel(openCodeStorePath(process.env), sessionId),
});
