/**
 * Pi SDK driver (`openSession` + `sdkObserver` + `listResumableSessions`).
 * Imported exclusively by `pi/harness.ts` (zero imports from `pi/terminal/`).
 */
import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { WorkerSetupError } from '../../drivers/sdk/shared.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { HarnessAdapterError } from '../../types.js';
import { resolvePiSessionFile } from '../session-files.js';
import { PI_PROTOCOL_LABEL } from './capabilities.js';
import { listPiResumableSessions } from './resumable-sessions.js';
import { piWorkerSource } from './worker.js';

export const piSdkDriver: SdkDriver = {
  protocolLabel: PI_PROTOCOL_LABEL,
  openSession: (session, context) =>
    Effect.gen(function* () {
      const executable = yield* resolveExecutableOnPath('pi', context.environment.PATH).pipe(
        Effect.mapError(
          (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
        ),
      );

      let sessionId: string | undefined;
      let sessionFilePath: string | undefined;

      if (context.resume._tag === 'Resume') {
        sessionId = nativeValue(context.resume.native);
        const resolvedPath = yield* resolvePiSessionFile({
          cwd: session.cwd,
          sessionId,
          environment: context.environment,
        });
        if (resolvedPath === null) {
          return yield* new WorkerSetupError({
            sessionId,
            reason: 'SessionNotFound',
          });
        }
        sessionFilePath = resolvedPath;
      }

      return yield* piWorkerSource({
        cwd: session.cwd,
        executable,
        environment: context.environment,
        initialSettings: context.initialSettings,
        lastUsedSettings: context.lastUsedSettings,
        onQuotaObserved: context.onQuotaObserved,
        ...(sessionId !== undefined ? { sessionId } : {}),
        ...(sessionFilePath !== undefined ? { sessionFilePath } : {}),
      });
    }),
  observe: () => sdkObserver(),
  listResumableSessions: listPiResumableSessions,
};
