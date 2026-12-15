import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { HarnessAdapterError } from '../../types.js';
import { canonicalWorkingDirectory } from '../working-directory.js';
import { antigravityWorkerSource } from './fluidcast-worker.js';
import { listAntigravityResumableSessions } from './resumable-sessions.js';

/** Antigravity (`agy acp`) SDK driver (`openSession` + `sdkObserver`). */
export const antigravitySdkDriver: SdkDriver = {
  protocolLabel: 'Antigravity ACP',
  openSession: (session, context) =>
    Effect.gen(function* () {
      const executable = yield* resolveExecutableOnPath('agy', context.environment.PATH).pipe(
        Effect.mapError(
          (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
        ),
      );
      const cwd = yield* canonicalWorkingDirectory(session.cwd);
      const sessionId =
        context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
      return yield* antigravityWorkerSource({
        cwd,
        executable,
        environment: context.environment,
        initialSettings: context.initialSettings,
        cachedCapabilities: context.cachedCapabilities,
        onCapabilitiesRefreshed: context.onCapabilitiesRefreshed,
        onQuotaObserved: context.onQuotaObserved,
        ...(sessionId === undefined ? {} : { sessionId }),
      });
    }),
  observe: () => sdkObserver(),
  listResumableSessions: listAntigravityResumableSessions,
};
