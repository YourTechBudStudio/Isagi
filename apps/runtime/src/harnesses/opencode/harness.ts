/**
 * OpenCode 2.x on the harness contract (program design §1.3, story #84): a terminal driver observing the root OSC 7501
 * summary and Isagi's plugin ledger, a conversation read from OpenCode's store, and `opencode run` for headless runs.
 * No SDK driver (A D-13).
 */
import { Effect } from 'effect';

import { conversationUnavailable, type Harness, type HeadlessLaunchContext } from '../contract.js';
import { resolveDocsTarget, type ApprovedHostEnvironment } from '../docs-targets.js';
import { parseOpenCodeHeadlessOutput } from '../headless-output.js';
import { doubleEscInterrupt, pastedPrompt, rawNewline } from '../input.js';
import { nativeValue } from '../native-ref.js';
import { replyWindow } from '../observation/reply-window.js';
import { HarnessAdapterError } from '../types.js';
import { readOpenCodeConversation } from './conversation.js';
import { openCodeIdentityTracker } from './identity.js';
import { openCodeLaunchRequest } from './launch.js';
import { openCodePluginFiles } from './plugin.js';
import { readOpenCodeQuota } from './quota.js';
import { openCodeSdkDriver } from './sdk/sdk.js';
import { openCodeStorePath } from './store.js';
import { openCodeTerminalDriver } from './terminal/terminal.js';

/**
 * Detection (program design §4.1): prints the version of a 2.x or later `opencode` and exits 127 ("missing") when
 * there is none or it is older, including `0.0.0-*` prereleases. The only version logic in the harness.
 */
export const openCodeDetectScript = `command -v opencode >/dev/null 2>&1 || exit 127
out=$(NO_COLOR=1 opencode --version 2>&1)
status=$?
if [ "$status" -ne 0 ]; then printf '%s\\n' "$out" >&2; exit "$status"; fi
version=$(printf '%s\\n' "$out" | grep -oE '[0-9]+\\.[0-9]+\\.[0-9]+[0-9A-Za-z.+-]*' | tail -n 1)
if [ -z "$version" ]; then printf 'Unrecognized opencode --version output: %s\\n' "$out" >&2; exit 1; fi
if [ "\${version%%.*}" -lt 2 ]; then printf 'opencode %s is older than 2.0.\\n' "$version" >&2; exit 127; fi
printf '%s\\n' "$version"
`;

const openCodeDocsTarget = (
  environment: ApprovedHostEnvironment,
  targetSegments: readonly string[],
) =>
  resolveDocsTarget({
    harness: 'opencode',
    environment,
    configuredRoot: 'OPENCODE_CONFIG_DIR',
    xdgConfigSegments: ['opencode'],
    defaultSegments: ['.config', 'opencode'],
    targetSegments,
  });

export const openCodeHarness = {
  id: 'opencode',
  displayName: 'OpenCode',
  detect: { command: 'sh', args: ['-c', openCodeDetectScript, 'isagi-opencode-probe'] },
  docsTarget: {
    resolveTarget: (environment) => openCodeDocsTarget(environment, ['skills', 'isagi-docs']),
    resolveLegacyTargets: (environment) => [
      openCodeDocsTarget(environment, ['commands', 'isagi-docs.md']),
    ],
  },
  // OpenCode invokes skills and commands alike as `/<name>` (A D-9).
  input: {
    newline: rawNewline,
    ...pastedPrompt(({ name }) => `/${name}`),
    interrupt: doubleEscInterrupt(200),
  },
  identity: openCodeIdentityTracker,
  describe: (native) => ({
    displayName: 'OpenCode',
    nativeSessionId: native === null ? null : nativeValue(native),
  }),
  readConversation: (session, _folder, turn) => {
    const dbPath = openCodeStorePath(process.env);
    if ('latest' in turn) {
      return turn.latest === null
        ? Effect.succeed([])
        : readOpenCodeConversation({
            agentSessionId: session.id,
            dbPath,
            sessionId: nativeValue(turn.latest),
            window: null,
          });
    }
    if (turn.conversation === null) return Effect.fail(conversationUnavailable('reply_not_found'));
    return readOpenCodeConversation({
      agentSessionId: session.id,
      dbPath,
      sessionId: nativeValue(turn.conversation),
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
    launch: (context) => buildOpenCodeHeadlessLaunch(context),
    parse: parseOpenCodeHeadlessOutput,
  },
  drivers: { terminal: openCodeTerminalDriver, sdk: openCodeSdkDriver },
  readQuota: readOpenCodeQuota,
  runtimeArtifacts: (dataRoot) => openCodePluginFiles(dataRoot),
} as const satisfies Harness;

/**
 * `opencode run --standalone --format json [--agent A] [-m p/m[#e]] -- <prompt>` (§4.10). No agent check (`run` fails
 * with "Agent not found" itself), no plugin and no config content; `--` keeps a prompt starting with `-` a prompt.
 */
export const buildOpenCodeHeadlessLaunch = Effect.fn('harnesses.buildOpenCodeHeadlessLaunch')(
  function* (context: HeadlessLaunchContext) {
    const check = openCodeLaunchRequest(context, 'headless');
    if (check._tag === 'Refused') {
      return yield* Effect.fail(new HarnessAdapterError('invalid_launch_options', check.message));
    }
    const { agent, model, effort } = check.request;
    yield* Effect.logInfo('OpenCode headless launch envelope prepared').pipe(
      Effect.annotateLogs({ cwd: context.cwd, agent, model: context.model, effort }),
    );
    return {
      command: 'opencode',
      args: [
        'run',
        '--standalone',
        '--format',
        'json',
        ...(agent ? ['--agent', agent] : []),
        ...(model ? ['-m', `${model.provider}/${model.model}${effort ? `#${effort}` : ''}`] : []),
        '--',
        context.prompt,
      ],
      cwd: context.cwd,
      launchMode: 'user_shell' as const,
    };
  },
);
