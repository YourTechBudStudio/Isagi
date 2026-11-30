/** Codex CLI on the harness contract (program design §9.3). */
import { Effect } from 'effect';

import { conversationUnavailable, type Harness } from '../contract.js';
import { resolveDocsTarget } from '../docs-targets.js';
import { extractCodexHeadlessOutput } from '../headless-output.js';
import { hookLedger } from '../hook-ledger.js';
import { bracketedPrompt, rawNewline } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { buildCodexHeadlessLaunch } from './adapter.js';
import { codexIdentityHookSource } from './artifacts.js';
import { readCodexLatestConversation, readCodexTurnReply } from './conversation.js';
import { codexIdentityTracker } from './identity.js';
import { codexHookPath } from './paths.js';
import { codexSdkDriver } from './sdk.js';
import { codexTerminalDriver } from './terminal.js';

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
    prepareInput: bracketedPrompt,
    promptToken: (_kind, name) => `$${name}`,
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
    launch: (context) => buildCodexHeadlessLaunch({ ...context, harness: 'codex' }),
    parse: (raw) => ({
      reply: extractCodexHeadlessOutput(raw),
      sessionId: null,
      usage: null,
      error: null,
    }),
  },
  drivers: { terminal: codexTerminalDriver, sdk: codexSdkDriver },
  runtimeArtifacts: (dataRoot) => [
    { path: codexHookPath(dataRoot), content: codexIdentityHookSource() },
  ],
} as const satisfies Harness;
