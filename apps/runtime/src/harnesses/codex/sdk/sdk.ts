import { Effect } from 'effect';

import type { SdkDriver } from '../../contract.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { sdkForward } from '../../sdk-forward.js';

/** Voice: the Codex app-server worker with no hook `args` and no `thread`; recorded events are its only source. */
export const codexSdkDriver: SdkDriver = {
  worker: (session, context) =>
    Effect.succeed({
      // A bare name: the worker resolves `codex` on the environment's PATH when it launches.
      worker: context.workers.codex({ cwd: session.cwd, environment: context.environment }),
      forward: sdkForward(context.resume),
    }),
  observe: () => sdkObserver(),
};
