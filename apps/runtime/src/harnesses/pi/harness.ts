/** Pi on the harness contract (program design §9.5, §3.6). Omits `readQuota`. */
import { Effect } from 'effect';

import { conversationUnavailable, type Harness, type HeadlessLaunchContext } from '../contract.js';
import { resolveDocsTarget } from '../docs-targets.js';
import { extractPiHeadlessOutput, piHeadlessSemanticError } from '../headless-output.js';
import { pastedPrompt, rawNewline, singleEscInterrupt } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { piExtensionSource } from './artifacts.js';
import { readPiConversationIn } from './conversation.js';
import { piIdentityTracker } from './identity.js';
import { piSdkDriver } from './sdk/sdk.js';
import { piExtensionPath, piTerminalDriver } from './terminal/terminal.js';

export const piHarness = {
  id: 'pi',
  displayName: 'Pi',
  detect: { command: 'pi', args: ['--version'] },
  docsTarget: {
    resolveTarget: (environment) =>
      resolveDocsTarget({
        harness: 'pi',
        environment,
        configuredRoot: 'PI_CODING_AGENT_DIR',
        defaultSegments: ['.pi', 'agent'],
        targetSegments: ['skills', 'isagi-docs'],
      }),
    resolveLegacyTargets: (environment) => [
      resolveDocsTarget({
        harness: 'pi',
        environment,
        configuredRoot: 'PI_CODING_AGENT_DIR',
        defaultSegments: ['.pi', 'agent'],
        targetSegments: ['prompts', 'isagi-docs.md'],
      }),
    ],
  },
  input: {
    newline: rawNewline,
    ...pastedPrompt(({ kind, name }) => (kind === 'skill' ? `/skill:${name}` : `/${name}`)),
    interrupt: singleEscInterrupt,
  },
  identity: piIdentityTracker,
  describe: (native) => ({
    displayName: 'Pi',
    nativeSessionId: native === null ? null : nativeValue(native),
  }),
  readConversation: (session, _folder, turn) => {
    if ('latest' in turn) {
      return turn.latest === null
        ? Effect.succeed([])
        : readPiConversationIn({
            agentSessionId: session.id,
            cwd: session.cwd,
            conversation: nativeValue(turn.latest),
          });
    }
    if (turn.conversation === null) return Effect.fail(conversationUnavailable('reply_not_found'));
    return readPiConversationIn({
      agentSessionId: session.id,
      cwd: session.cwd,
      conversation: nativeValue(turn.conversation),
      window: replyWindow(turn),
    }).pipe(
      Effect.flatMap((messages) =>
        messages.some((message) => message.role === 'assistant')
          ? Effect.succeed(messages)
          : Effect.fail(conversationUnavailable('reply_not_found')),
      ),
    );
  },
  headless: {
    launch: (context) => buildPiHeadlessLaunch(context),
    parse: (raw) => ({
      reply: extractPiHeadlessOutput(raw),
      sessionId: null,
      usage: null,
      error: piHeadlessSemanticError(raw),
    }),
  },
  drivers: { terminal: piTerminalDriver, sdk: piSdkDriver },
  runtimeArtifacts: (dataRoot) => [
    { path: piExtensionPath(dataRoot), content: piExtensionSource() },
  ],
} as const satisfies Harness;

const buildPiHeadlessLaunch = Effect.fn('harnesses.buildPiHeadlessLaunch')(function* (
  input: HeadlessLaunchContext,
) {
  yield* Effect.logInfo('Pi headless launch envelope prepared').pipe(
    Effect.annotateLogs({ cwd: input.cwd, model: input.model, effort: input.effort }),
  );
  return {
    command: 'pi',
    args: [
      '--print',
      '--mode',
      'json',
      '--no-session',
      ...(input.model ? ['--model', input.model] : []),
      ...(input.effort ? ['--thinking', input.effort] : []),
      input.prompt,
    ],
    cwd: input.cwd,
    launchMode: 'user_shell' as const,
  };
});
