/**
 * Antigravity (`agy`) on the harness contract (program design §3.2). A terminal driver and a Live Voice driver over
 * `agy acp`; hookless, so nothing is generated at startup.
 */
import { join } from 'node:path';

import { Effect } from 'effect';

import { conversationUnavailable, type Harness } from '../contract.js';
import { pastedPrompt, rawNewline, singleEscInterrupt } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { readAntigravityConversation } from './conversation.js';
import { buildAntigravityHeadlessLaunch, parseAntigravityHeadless } from './headless.js';
import { antigravityIdentityTracker } from './identity.js';
import { readAntigravityQuota } from './quota.js';
import { antigravitySdkDriver } from './sdk/sdk.js';
import { antigravityTerminalDriver } from './terminal/terminal.js';

export const antigravityHarness = {
  id: 'antigravity',
  displayName: 'Antigravity',
  detect: { command: 'agy', args: ['--version'] },
  docsTarget: {
    // agy has no config-root variable; it discovers global skills in `~/.gemini/config/skills/<name>/SKILL.md`.
    resolveTarget: (environment) =>
      environment.HOME
        ? {
            _tag: 'Resolved',
            path: join(environment.HOME, '.gemini', 'config', 'skills', 'isagi-docs'),
          }
        : { _tag: 'MissingEnvironmentRoot', harness: 'antigravity', required: 'HOME' },
    resolveLegacyTargets: () => [],
  },
  // agy has no custom commands besides skills, so both kinds of modifier are `/<name>`.
  input: {
    newline: rawNewline,
    ...pastedPrompt(({ name }) => `/${name}`),
    interrupt: singleEscInterrupt,
  },
  identity: antigravityIdentityTracker,
  describe: (native) => ({
    displayName: 'Antigravity',
    nativeSessionId: native === null ? null : nativeValue(native),
  }),
  readConversation: (session, _folder, turn) => {
    if ('latest' in turn) {
      return turn.latest === null
        ? Effect.succeed([])
        : readAntigravityConversation({
            agentSessionId: session.id,
            conversation: nativeValue(turn.latest),
          });
    }
    if (turn.conversation === null) return Effect.fail(conversationUnavailable('reply_not_found'));
    return readAntigravityConversation({
      agentSessionId: session.id,
      conversation: nativeValue(turn.conversation),
      turn: { startedAt: turn.startedAt, endedAt: turn.endedAt },
    });
  },
  headless: { launch: buildAntigravityHeadlessLaunch, parse: parseAntigravityHeadless },
  drivers: { terminal: antigravityTerminalDriver, sdk: antigravitySdkDriver },
  readQuota: readAntigravityQuota,
  runtimeArtifacts: () => [],
} as const satisfies Harness;
