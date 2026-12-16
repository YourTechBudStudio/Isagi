import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { HarnessAdapterError } from '../../types.js';
import { claudeEnvRemove } from '../environment.js';
import { listClaudeResumableSessions } from './resumable-sessions.js';
import { claudeWorkerSource } from './worker.js';

/** The worker's environment with every name Claude launches remove (`claudeEnvRemove`) deleted. */
export function claudeWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment };
  for (const name of claudeEnvRemove) delete result[name];
  return result;
}

/** Claude Code SDK driver (`openSession` + `sdkObserver`). */
export const claudeSdkDriver: SdkDriver = {
  protocolLabel: 'Claude Agent SDK',
  openSession: (session, context) =>
    // The SDK needs an absolute path, and must never fall back to its bundled Claude Code.
    resolveExecutableOnPath('claude', context.environment.PATH).pipe(
      Effect.mapError(
        (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
      ),
      Effect.flatMap((executable) => {
        const sessionId =
          context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
        return claudeWorkerSource({
          cwd: session.cwd,
          executable,
          environment: claudeWorkerEnvironment(context.environment),
          initialSettings: context.initialSettings,
          lastUsedSettings: context.lastUsedSettings,
          onQuotaObserved: context.onQuotaObserved,
          ...(context.rewindStatePath === undefined
            ? {}
            : { rewindStatePath: context.rewindStatePath }),
          ...(sessionId === undefined ? {} : { sessionId }),
        });
      }),
    ),
  observe: () => sdkObserver(),
  listResumableSessions: listClaudeResumableSessions,
};
