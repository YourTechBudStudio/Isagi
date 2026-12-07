import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { HarnessAdapterError } from '../../types.js';
import { canonicalWorkingDirectory } from '../working-directory.js';
import { antigravityWorkerSource } from './fluidcast-worker.js';

/**
 * Voice: Isagi's Antigravity worker over `agy acp`, with the user's own installation and conversation store, so a
 * Voice session and the agy TUI share conversations both ways. agy is resolved up front, so a missing binary fails
 * before any worker runs, and the worker runs in the directory the terminal driver would use. Recorded `WorkerEvent`s
 * are its only observation source.
 */
export const antigravitySdkDriver: SdkDriver = {
  worker: (session, context) =>
    Effect.gen(function* () {
      const executable = yield* resolveExecutableOnPath('agy', context.environment.PATH).pipe(
        Effect.mapError(
          (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
        ),
      );
      const cwd = yield* canonicalWorkingDirectory(session.cwd);
      const sessionId =
        context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
      const factory = context.workers?.antigravity ?? antigravityWorkerSource;
      return yield* factory({
        cwd,
        executable,
        environment: context.environment,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
    }),
  observe: () => sdkObserver(),
};
