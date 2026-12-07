import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { sdkForward } from '../../sdk-forward.js';
import { HarnessAdapterError } from '../../types.js';
import { claudeEnvRemove } from '../environment.js';

/** The worker's environment with every name Claude launches remove (`claudeEnvRemove`) deleted. */
export function claudeWorkerEnvironment(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result = { ...environment };
  for (const name of claudeEnvRemove) delete result[name];
  return result;
}

/** Voice: the Claude Code worker with no hook settings; recorded `WorkerEvent`s are its only observation source. */
export const claudeSdkDriver: SdkDriver = {
  worker: (session, context) =>
    // The SDK needs an absolute path, and must never fall back to its bundled Claude Code.
    resolveExecutableOnPath('claude', context.environment.PATH).pipe(
      Effect.mapError(
        (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
      ),
      Effect.map((executable) => ({
        worker: context.workers.claude({
          cwd: session.cwd,
          executable,
          permissionMode: 'auto',
          environment: claudeWorkerEnvironment(context.environment),
        }),
        forward: sdkForward(context.resume),
      })),
    ),
  observe: () => sdkObserver(),
};
