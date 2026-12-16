import { resolve } from 'node:path';

import { Effect } from 'effect';

import type { TerminalDriver } from '../../contract.js';
import { nativeValue } from '../../native-ref.js';
import {
  firstReportReadiness,
  reportOnlyObserver,
  type ParsedReport,
} from '../../observation/program-status.js';
import { readClaudeTranscriptLeafUuid } from '../conversation.js';
import { claudeEnvRemove } from '../environment.js';
import { readClaudeRewindPointResult, resolveClaudeRewindPoint } from '../rewind-point.js';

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
      const resumeSessionId =
        context.resume._tag === 'Resume' ? nativeValue(context.resume.native) : undefined;
      let resumeSessionAt: string | undefined;
      if (resumeSessionId !== undefined) {
        const initialRead = readClaudeRewindPointResult(
          context.folder.rewindStatePath,
          resumeSessionId,
        );
        if (initialRead._tag === 'Corrupt') {
          yield* Effect.logWarning('Claude terminal launch found corrupt rewind sidecar').pipe(
            Effect.annotateLogs({ agentSessionId: session.id, error: initialRead.error }),
          );
        } else if (initialRead.point !== undefined) {
          const currentLeafUuid =
            initialRead.point.tailUuid !== undefined
              ? yield* readClaudeTranscriptLeafUuid({
                  agentSessionId: session.id,
                  cwd: session.cwd,
                  harnessSessionId: resumeSessionId,
                  claudeDirectory: process.env['CLAUDE_CONFIG_DIR'] || undefined,
                })
              : undefined;
          const resolved = resolveClaudeRewindPoint(
            context.folder.rewindStatePath,
            resumeSessionId,
            currentLeafUuid,
          );
          if (resolved._tag === 'Active') {
            resumeSessionAt = resolved.point.resumeSessionAt;
          } else if (resolved._tag === 'Superseded' && resolved.clearError !== undefined) {
            yield* Effect.logWarning(
              'Claude terminal launch could not remove superseded rewind sidecar',
            ).pipe(Effect.annotateLogs({ agentSessionId: session.id, error: resolved.clearError }));
          }
        }
      }
      return {
        command: 'claude',
        args: [
          ...(resumeSessionId !== undefined ? ['--resume', resumeSessionId] : []),
          ...(resumeSessionAt !== undefined ? ['--resume-session-at', resumeSessionAt] : []),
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
