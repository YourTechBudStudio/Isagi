/**
 * OpenCode v2 SDK driver (`openSession` + `sdkObserver` + `listResumableSessions`).
 * Imported exclusively by `opencode/harness.ts` (zero imports from `opencode/terminal/`).
 */
import { realpathSync } from 'node:fs';

import { Effect } from 'effect';

import { resolveExecutableOnPath } from '../../../platform/process/index.js';
import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { HarnessAdapterError } from '../../types.js';
import { OPENCODE_PROTOCOL_LABEL } from './capabilities.js';
import { listOpenCodeResumableSessions } from './resumable-sessions.js';
import { openCodeWorkerSource } from './worker.js';

function canonicalizeCwd(cwd: string): string {
  try {
    return realpathSync(cwd);
  } catch {
    return cwd;
  }
}

export const openCodeSdkDriver: SdkDriver = {
  protocolLabel: OPENCODE_PROTOCOL_LABEL,
  openSession: (session, context) =>
    resolveExecutableOnPath('opencode', context.environment.PATH).pipe(
      Effect.mapError(
        (cause) => new HarnessAdapterError('unsupported_harness', 'executable_not_found', cause),
      ),
      Effect.flatMap((executable) => {
        const sessionId =
          context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
        return openCodeWorkerSource({
          cwd: canonicalizeCwd(session.cwd),
          executable,
          environment: context.environment,
          initialSettings: context.initialSettings,
          lastUsedSettings: context.lastUsedSettings,
          onQuotaObserved: context.onQuotaObserved,
          ...(sessionId !== undefined ? { sessionId } : {}),
        });
      }),
    ),
  observe: () => sdkObserver(),
  listResumableSessions: listOpenCodeResumableSessions,
};
