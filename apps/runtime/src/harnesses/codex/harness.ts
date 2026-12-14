/** Codex CLI on the harness contract (program design §9.3). */
import { Effect } from 'effect';

import { conversationUnavailable, type Harness, type HeadlessLaunchContext } from '../contract.js';
import { resolveDocsTarget } from '../docs-targets.js';
import { extractCodexHeadlessOutput } from '../headless-output.js';
import { hookLedger } from '../hook-ledger.js';
import { pastedPrompt, rawNewline, singleEscInterrupt } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { codexHookSource } from './artifacts.js';
import { readCodexLatestConversation, readCodexTurnReply } from './conversation.js';
import { codexIdentityTracker } from './identity.js';
import { codexHookPath } from './paths.js';
import { readCodexQuota } from './quota.js';
import { codexSdkDriver } from './sdk/sdk.js';
import { codexTerminalDriver } from './terminal/terminal.js';

export const codexHarness = {
  id: 'codex',
  displayName: 'Codex',
  detect: { command: 'codex', args: ['--version'] },
  docsTarget: {
    resolveTarget: (environment) =>
      resolveDocsTarget({
        harness: 'codex',
        environment,
        configuredRoot: 'CODEX_HOME',
        defaultSegments: ['.codex'],
        targetSegments: ['skills', 'isagi-docs'],
      }),
    resolveLegacyTargets: () => [],
  },
  input: {
    newline: rawNewline,
    ...pastedPrompt(({ name }) => `$${name}`),
    interrupt: singleEscInterrupt,
  },
  identity: codexIdentityTracker,
  describe: (native) => ({
    displayName: 'Codex',
    nativeSessionId: native === null ? null : nativeValue(native),
  }),
  readConversation: (session, folder, turn) =>
    Effect.gen(function* () {
      const ledger = hookLedger(folder);
      yield* ledger.poll;
      const records = ledger.records().filter((record) => record.harness === 'codex');
      if ('latest' in turn) {
        return yield* readCodexLatestConversation({
          agentSessionId: session.id,
          conversation: turn.latest === null ? null : nativeValue(turn.latest),
          records,
        });
      }
      if (turn.conversation === null) {
        return yield* Effect.fail(conversationUnavailable('reply_not_found'));
      }
      const reply = yield* readCodexTurnReply({
        agentSessionId: session.id,
        conversation: nativeValue(turn.conversation),
        records,
        window: replyWindow(turn),
      });
      return reply ?? (yield* Effect.fail(conversationUnavailable('reply_not_found')));
    }),
  headless: {
    launch: (context) => buildCodexHeadlessLaunch(context),
    parse: (raw) => ({
      reply: extractCodexHeadlessOutput(raw),
      sessionId: null,
      usage: null,
      error: null,
    }),
  },
  drivers: { terminal: codexTerminalDriver, sdk: codexSdkDriver },
  readQuota: readCodexQuota,
  runtimeArtifacts: (dataRoot) => [{ path: codexHookPath(dataRoot), content: codexHookSource() }],
} as const satisfies Harness;

const buildCodexHeadlessLaunch = Effect.fn('harnesses.buildCodexHeadlessLaunch')(function* (
  input: HeadlessLaunchContext,
) {
  yield* Effect.logInfo('Codex headless launch envelope prepared').pipe(
    Effect.annotateLogs({ cwd: input.cwd, model: input.model, effort: input.effort }),
  );
  return {
    command: 'codex',
    args: [
      'exec',
      '--json',
      '-C',
      input.cwd,
      ...(input.model ? ['--model', input.model] : []),
      ...(input.effort ? ['-c', `model_reasoning_effort=${JSON.stringify(input.effort)}`] : []),
      input.prompt,
    ],
    cwd: input.cwd,
    launchMode: 'user_shell' as const,
  };
});
