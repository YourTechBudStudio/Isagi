import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { codexWorkerSource } from './worker.js';

/** Voice: the Codex app-server worker with no hook `args` and no `thread`; recorded events are its only source. */
export const codexSdkDriver: SdkDriver = {
  worker: (session, context) => {
    const sessionId =
      context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
    const factory = context.workers?.codex ?? codexWorkerSource;
    // A bare name: the worker resolves `codex` on the environment's PATH when it launches.
    return factory({
      cwd: session.cwd,
      environment: context.environment,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  },
  observe: () => sdkObserver(),
};
