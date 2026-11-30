import { resolve } from 'node:path';

import { Effect } from 'effect';

import type { TerminalDriver } from '../contract.js';
import { nativeValue } from '../native-ref.js';
import {
  firstReportReadiness,
  reportOnlyObserver,
  type ParsedReport,
} from '../observation/program-status.js';

/**
 * Removed from every Claude launch: with it set (a runtime started from inside Claude Code), Claude stops writing its
 * transcript, which breaks reply reading.
 */
export const claudeEnvRemove = ['CLAUDE_CODE_CHILD_SESSION'] as const;

export const claudeSettingsPath = (dataRoot: string) =>
  resolve(dataRoot, 'harness-integrations/claude/settings.json');

export const claudeHookPath = (dataRoot: string) =>
  resolve(dataRoot, 'harness-integrations/claude/isagi-claude-hook.mjs');

/**
 * Background shells and monitors report as children with `id=`; main-agent reports never carry it. Children are not
 * the main agent's status, so they affect neither turns nor live activity. An open child keeps the main turn open
 * through its own `working:msg=…` reports instead.
 */
export const ignoreClaudeChildReport = (report: ParsedReport) => report.id !== undefined;

export const claudeTerminalDriver: TerminalDriver = {
  launch: (session, context) =>
    Effect.gen(function* () {
      const settingsPath = claudeSettingsPath(context.dataRoot);
      yield* Effect.logInfo('Claude harness launch envelope prepared').pipe(
        Effect.annotateLogs({
          agentSessionId: session.id,
          cwd: session.cwd,
          resume: context.resume._tag,
          model: context.model,
          effort: context.effort,
          settingsPath,
        }),
      );
      return {
        command: 'claude',
        args: [
          ...(context.resume._tag === 'Resume'
            ? ['--resume', nativeValue(context.resume.native)]
            : []),
          ...(context.model ? ['--model', context.model] : []),
          ...(context.effort ? ['--effort', context.effort] : []),
          '--settings',
          settingsPath,
        ],
        cwd: session.cwd,
        launchMode: 'user_shell' as const,
        envForProcess: context.envForProcess,
        programStatus: { recordPath: context.folder.programStatusPath },
        envRemove: [...claudeEnvRemove],
      };
    }),
  observe: () =>
    reportOnlyObserver({ readiness: firstReportReadiness, ignore: ignoreClaudeChildReport }),
  readiness: (lines) => firstReportReadiness(lines),
  ignoreReport: ignoreClaudeChildReport,
};
