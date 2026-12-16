import type { SdkDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { sdkObserver } from '../../observation/sdk-events.js';
import { listCodexResumableSessions } from './resumable-sessions.js';
import { codexWorkerSource } from './worker.js';

/** Codex SDK driver (`openSession` + `sdkObserver`). */
export const codexSdkDriver: SdkDriver = {
  protocolLabel: 'Codex App Server',
  openSession: (session, context) => {
    const sessionId =
      context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
    return codexWorkerSource({
      cwd: session.cwd,
      environment: context.environment,
      initialSettings: context.initialSettings,
      lastUsedSettings: context.lastUsedSettings,
      onQuotaObserved: context.onQuotaObserved,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  },
  observe: () => sdkObserver(),
  listResumableSessions: listCodexResumableSessions,
};
