/** The `antigravityHarness` value (program design §3.2, §3.4, §3.7, §3.8). */
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import { unusedFolder } from '../capture-fixtures.js';
import type { ConversationTurn, LaunchablePlan } from '../contract.js';
import { ptyIncarnation } from '../incarnation.js';
import type { HarnessPrompt } from '../input.js';
import { nativeRef } from '../native-ref.js';
import { antigravityHarness } from './harness.js';

const conversation = '0c5587cf-81fd-42ee-8037-779266a9db13';

const launchIn = (
  cwd: string,
  resume: LaunchablePlan,
  options: { readonly model?: string; readonly effort?: string } = {},
  logs = makeLogCapture(),
) =>
  Effect.runPromise(
    antigravityHarness.drivers.terminal
      .launch(
        { id: 7, harness: 'antigravity', cwd },
        {
          resume,
          folder: unusedFolder,
          dataRoot: '/data',
          envForProcess: () => Effect.succeed({}),
          ...options,
        },
      )
      .pipe(Effect.provide(logs.layer)),
  );

/** A real directory reached through a symbolic link, so the given path differs from the canonical one. */
const withLinkedDirectory = async (run: (linked: string, canonical: string) => Promise<void>) => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-agy-cwd-'));
  try {
    const real = join(root, 'Real');
    mkdirSync(real);
    const linked = join(root, 'linked');
    symlinkSync(real, linked);
    await run(linked, realpathSync.native(real));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const logFile = join(unusedFolder.directory, 'agy.log');

test('terminal launch, Fresh and Resume: one canonical path for cwd, PWD and the trusted workspace', () =>
  withLinkedDirectory(async (linked, canonical) => {
    const logs = makeLogCapture();
    const fresh = await launchIn(linked, { _tag: 'Fresh' }, {}, logs);
    assert.deepEqual(fresh, {
      command: 'agy',
      args: [
        '--settings',
        JSON.stringify({ trustedWorkspaces: [canonical] }),
        '--log-file',
        logFile,
      ],
      cwd: canonical,
      launchMode: 'user_shell',
      envOverrides: { PWD: canonical, AGY_CLI_OSC7501: 'on' },
      envForProcess: fresh.envForProcess,
      programStatus: { recordPath: unusedFolder.programStatusPath },
    });
    const envelope = logs.lines.find(
      (line) => line.message === 'Antigravity harness launch envelope prepared',
    );
    assert.equal(envelope?.annotations.cwd, canonical);
    assert.equal(envelope?.annotations.requestedCwd, linked);
    assert.equal(envelope?.annotations.resume, 'Fresh');

    const resumed = await launchIn(
      canonical,
      { _tag: 'Resume', native: nativeRef(conversation) },
      { model: 'gemini-3.8-flash', effort: 'low' },
    );
    assert.deepEqual(resumed.args, [
      '--settings',
      JSON.stringify({ trustedWorkspaces: [canonical] }),
      '--log-file',
      logFile,
      '--conversation',
      conversation,
      '--model',
      'gemini-3.8-flash',
      '--effort',
      'low',
    ]);
    assert.equal(resumed.cwd, canonical);
    const freshWithModel = await launchIn(canonical, { _tag: 'Fresh' }, { model: 'm' });
    assert.deepEqual(freshWithModel.args.slice(4), ['--model', 'm']);
  }));

test('a working directory that cannot be resolved is used as given, with a warning', async () => {
  const logs = makeLogCapture();
  const missing = join(tmpdir(), 'isagi-agy-missing', 'worktree');
  const launched = await launchIn(missing, { _tag: 'Fresh' }, {}, logs);
  assert.equal(launched.cwd, missing);
  assert.deepEqual(launched.envOverrides, { PWD: missing, AGY_CLI_OSC7501: 'on' });
  assert.equal(launched.args[1], JSON.stringify({ trustedWorkspaces: [missing] }));
  const warning = logs.lines.find(
    (line) => line.message === 'Antigravity working directory could not be canonicalized',
  );
  assert.equal(warning?.annotations.cwd, missing);
  assert.equal(typeof warning?.annotations.cause, 'string');
});

test('headless launch: flags first, -p <prompt> last, and none of the interactive envelope', async () => {
  const launch = (options: { readonly model?: string; readonly effort?: string }) =>
    Effect.runPromise(
      antigravityHarness.headless
        .launch({ cwd: '/work/repo', prompt: '/review check this', ...options })
        .pipe(Effect.provide(makeLogCapture().layer)),
    );
  assert.deepEqual(await launch({ model: 'gemini-3.8-flash', effort: 'low' }), {
    command: 'agy',
    args: [
      '--output-format',
      'json',
      '--model',
      'gemini-3.8-flash',
      '--effort',
      'low',
      '-p',
      '/review check this',
    ],
    cwd: '/work/repo',
    launchMode: 'user_shell',
  });
  assert.deepEqual((await launch({})).args, [
    '--output-format',
    'json',
    '-p',
    '/review check this',
  ]);
});

const paste = (text: string) => ({ write: `\x1b[200~${text}\x1b[201~` });
const skill = (name: string) => ({ kind: 'skill', name }) as const;

test('input: each invocation is its own /name paste with a trailing space, then the text, then Enter', () => {
  const cases: readonly (readonly [HarnessPrompt, readonly unknown[], string])[] = [
    [
      { invocations: [], text: 'fix it' },
      [paste('fix it'), { pauseMs: 250 }, { write: '\r' }],
      'fix it',
    ],
    [
      { invocations: [skill('a')], text: 'say hi' },
      [paste('/a '), { pauseMs: 100 }, paste('say hi'), { pauseMs: 250 }, { write: '\r' }],
      '/a say hi',
    ],
    [
      { invocations: [skill('a'), skill('b')], text: undefined },
      [paste('/a '), { pauseMs: 100 }, paste('/b '), { pauseMs: 250 }, { write: '\r' }],
      '/a /b',
    ],
    [
      { invocations: [{ kind: 'command', name: 'c' }], text: undefined },
      [paste('/c '), { pauseMs: 250 }, { write: '\r' }],
      '/c',
    ],
  ];
  for (const [prompt, steps, text] of cases) {
    assert.deepEqual(antigravityHarness.input.prepareInput(prompt), steps, text);
    assert.equal(antigravityHarness.input.promptText(prompt), text);
  }
  assert.equal(antigravityHarness.input.newline, '\n');
});

test('docs target: ~/.gemini/config/skills/isagi-docs, or a missing HOME; no legacy targets', () => {
  assert.deepEqual(antigravityHarness.docsTarget.resolveTarget({ HOME: '/home/ada' }), {
    _tag: 'Resolved',
    path: '/home/ada/.gemini/config/skills/isagi-docs',
  });
  assert.deepEqual(antigravityHarness.docsTarget.resolveTarget({}), {
    _tag: 'MissingEnvironmentRoot',
    harness: 'antigravity',
    required: 'HOME',
  });
  assert.deepEqual(antigravityHarness.docsTarget.resolveLegacyTargets(), []);
});

test('detection, description, no SDK driver (no Live Voice), and nothing generated at startup', () => {
  assert.equal(antigravityHarness.id, 'antigravity');
  assert.deepEqual(antigravityHarness.detect, { command: 'agy', args: ['--version'] });
  assert.deepEqual(antigravityHarness.describe(null), {
    displayName: 'Antigravity',
    nativeSessionId: null,
  });
  assert.deepEqual(antigravityHarness.describe(nativeRef(conversation)), {
    displayName: 'Antigravity',
    nativeSessionId: conversation,
  });
  assert.equal('sdk' in antigravityHarness.drivers, false);
  assert.deepEqual(antigravityHarness.runtimeArtifacts(), []);
});

test('reply reads that need no transcript: no latest conversation, and a turn with no conversation', async () => {
  const session = { id: 7, harness: 'antigravity' as const, cwd: '/work' };
  assert.deepEqual(
    await Effect.runPromise(
      antigravityHarness.readConversation(session, unusedFolder, { latest: null }),
    ),
    [],
  );
  const turn: ConversationTurn = {
    incarnation: ptyIncarnation(1),
    startedAt: '2026-11-30T22:13:05.430Z',
    endedAt: '2026-11-30T22:13:06.000Z',
    notBefore: null,
    notAfter: null,
    conversation: null,
  };
  const exit = await Effect.runPromiseExit(
    antigravityHarness.readConversation(session, unusedFolder, turn),
  );
  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(exit.cause.reasons[0]?._tag === 'Fail' ? exit.cause.reasons[0].error : null, {
    _tag: 'ConversationUnavailable',
    reason: 'reply_not_found',
  });
});
