import { resolve } from 'node:path';

import { Effect } from 'effect';

import type { TerminalDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import { firstReportReadiness, reportOnlyObserver } from '../../observation/program-status.js';

export const piExtensionPath = (dataRoot: string) =>
  resolve(dataRoot, 'harness-integrations/pi/isagi-session.ts');

/**
 * Pi enables reporting through the OSC 7501 handshake, which the PTY answers in stream order before DA1, so no
 * environment switch is set.
 */
export const piTerminalDriver: TerminalDriver = {
  launch: (session, context) =>
    Effect.gen(function* () {
      const extensionPath = piExtensionPath(context.dataRoot);
      yield* Effect.logInfo('Pi harness launch envelope prepared').pipe(
        Effect.annotateLogs({
          agentSessionId: session.id,
          cwd: session.cwd,
          resume: context.resume._tag,
          model: context.model,
          effort: context.effort,
          extensionPath,
        }),
      );
      return {
        command: 'pi',
        args: [
          ...(context.resume._tag === 'Resume'
            ? ['--session', nativeValue(context.resume.native)]
            : []),
          ...(context.model ? ['--model', context.model] : []),
          ...(context.effort ? ['--thinking', context.effort] : []),
          '-e',
          extensionPath,
        ],
        cwd: session.cwd,
        launchMode: 'user_shell' as const,
        envForProcess: context.envForProcess,
        programStatus: { recordPath: context.folder.programStatusPath },
      };
    }),
  observe: () => reportOnlyObserver({ readiness: firstReportReadiness }),
  readiness: (lines) => firstReportReadiness(lines),
};
