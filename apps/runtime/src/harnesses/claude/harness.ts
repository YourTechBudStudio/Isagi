/** Claude Code on the harness contract (program design §9.2). */
import { Effect } from 'effect';

import { conversationUnavailable, type Harness } from '../contract.js';
import { resolveDocsTarget } from '../docs-targets.js';
import { extractClaudeHeadlessOutput } from '../headless-output.js';
import { hookLedger } from '../hook-ledger.js';
import { bracketedPrompt, rawNewline } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { buildClaudeHeadlessLaunch } from './adapter.js';
import { claudeIdentityHookSource, claudeIdentitySettings } from './artifacts.js';
import { readClaudeLatestConversation, readClaudeTurnReply } from './conversation.js';
import { extractClaudeHeadlessProvenance } from './headless-provenance.js';
import { claudeIdentityTracker, claudeRecords } from './identity.js';
import { claudeSdkDriver } from './sdk.js';
import {
  claudeEnvRemove,
  claudeHookPath,
  claudeSettingsPath,
  claudeTerminalDriver,
} from './terminal.js';

export const claudeHarness = {
  id: 'claude',
  displayName: 'Claude',
  detect: { command: 'claude', args: ['--version'] },
  docsTarget: {
    resolveTarget: (environment) =>
      resolveDocsTarget({
        harness: 'claude',
        environment,
        configuredRoot: 'CLAUDE_CONFIG_DIR',
        defaultSegments: ['.claude'],
        targetSegments: ['skills', 'isagi-docs'],
      }),
    resolveLegacyTargets: () => [],
  },
  input: {
    newline: rawNewline,
    prepareInput: bracketedPrompt,
    promptToken: (_kind, name) => `/${name}`,
  },
  identity: claudeIdentityTracker,
  describe: (native) => ({
    displayName: 'Claude',
    nativeSessionId: native === null ? null : nativeValue(native),
  }),
  readConversation: (session, folder, turn) =>
    Effect.gen(function* () {
      const ledger = hookLedger(folder);
      yield* ledger.poll;
      const records = claudeRecords(ledger.records());
      if ('latest' in turn) {
        return yield* readClaudeLatestConversation({
          agentSessionId: session.id,
          cwd: session.cwd,
          conversation: turn.latest === null ? null : nativeValue(turn.latest),
          records,
        });
      }
      if (turn.conversation === null) {
        return yield* Effect.fail(conversationUnavailable('reply_not_found'));
      }
      const reply = yield* readClaudeTurnReply({
        agentSessionId: session.id,
        cwd: session.cwd,
        conversation: nativeValue(turn.conversation),
        records,
        window: replyWindow(turn),
        endedAt: turn.endedAt,
      });
      return reply ?? (yield* Effect.fail(conversationUnavailable('reply_not_found')));
    }),
  headless: {
    launch: (context) =>
      buildClaudeHeadlessLaunch({ ...context, harness: 'claude' }).pipe(
        Effect.map((launch) => ({ ...launch, envRemove: [...claudeEnvRemove] })),
      ),
    parse: (raw) => {
      const provenance = extractClaudeHeadlessProvenance(raw);
      return {
        reply: extractClaudeHeadlessOutput(raw),
        sessionId: provenance.harnessSessionId,
        usage: provenance.usage,
        error: null,
      };
    },
  },
  drivers: { terminal: claudeTerminalDriver, sdk: claudeSdkDriver },
  runtimeArtifacts: (dataRoot) => {
    const hookPath = claudeHookPath(dataRoot);
    return [
      { path: hookPath, content: claudeIdentityHookSource() },
      {
        path: claudeSettingsPath(dataRoot),
        content: `${JSON.stringify(claudeIdentitySettings({ hookPath }), null, 2)}\n`,
      },
    ];
  },
} as const satisfies Harness;
