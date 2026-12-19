/**
 * The `openCodeHarness` value (program design §4.1, §4.5, §4.10, §3.2.5): detection, docs targets, input, runtime
 * artifacts, headless launch and parse. The detection test is the only one that spawns a process: `sh` against fake
 * `opencode` executables on a temporary PATH.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import { fixturesDirectory } from '../capture-fixtures.js';
import { nativeRef } from '../native-ref.js';
import { openCodeDetectScript, openCodeHarness } from './harness.js';

function detect(fakeOpencode: string | null) {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-opencode-detect-'));
  try {
    if (fakeOpencode !== null) {
      const path = join(directory, 'opencode');
      writeFileSync(path, `#!/bin/sh\n${fakeOpencode}\n`);
      chmodSync(path, 0o755);
    }
    const { command, args } = openCodeHarness.detect;
    const result = spawnSync(command, [...args], {
      encoding: 'utf8',
      env: { PATH: `${directory}:/usr/bin:/bin` },
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('detection runs the probe script through sh', () => {
  assert.deepEqual(openCodeHarness.detect, {
    command: 'sh',
    args: ['-c', openCodeDetectScript, 'isagi-opencode-probe'],
  });
});

test('detection matrix: 2.x prints its version; missing, 1.x and prereleases exit 127', () => {
  assert.equal(detect(null).status, 127);
  assert.deepEqual(detect("echo '1.1.49'").status, 127);
  const banner = detect("echo 'Update available'; echo '1.14.0'");
  assert.equal(banner.status, 127);
  assert.match(banner.stderr, /opencode 1\.14\.0 is older than 2\.0\./);
  assert.equal(detect("echo '0.0.0-dev-202611301200'").status, 127);
  assert.deepEqual(detect("echo 'opencode v2.4.2'"), { status: 0, stdout: '2.4.2\n', stderr: '' });
  assert.deepEqual(detect(String.raw`printf '\033[1mopencode\033[0m v3.0.1\n'`).stdout, '3.0.1\n');
  assert.equal(detect("echo '2.0.0'").stdout, '2.0.0\n');
});

test('detection matrix: a failing --version keeps its exit code; unrecognizable output exits 1', () => {
  const failing = detect("echo 'boom' >&2; exit 3");
  assert.equal(failing.status, 3);
  assert.match(failing.stderr, /boom/);
  const garbage = detect("echo 'no version here'");
  assert.equal(garbage.status, 1);
  assert.match(garbage.stderr, /Unrecognized opencode --version output: no version here/);
});

test('docs target: OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME/opencode, then HOME/.config/opencode', () => {
  const { resolveTarget, resolveLegacyTargets } = openCodeHarness.docsTarget;
  assert.deepEqual(
    resolveTarget({ OPENCODE_CONFIG_DIR: '/oc', XDG_CONFIG_HOME: '/x', HOME: '/h' }),
    {
      _tag: 'Resolved',
      path: '/oc/skills/isagi-docs',
    },
  );
  assert.deepEqual(resolveTarget({ XDG_CONFIG_HOME: '/x', HOME: '/h' }), {
    _tag: 'Resolved',
    path: '/x/opencode/skills/isagi-docs',
  });
  assert.deepEqual(resolveTarget({ HOME: '/h' }), {
    _tag: 'Resolved',
    path: '/h/.config/opencode/skills/isagi-docs',
  });
  assert.deepEqual(resolveTarget({}), {
    _tag: 'MissingEnvironmentRoot',
    harness: 'opencode',
    required: 'HOME',
  });
  assert.deepEqual(resolveLegacyTargets({ HOME: '/h' }), [
    { _tag: 'Resolved', path: '/h/.config/opencode/commands/isagi-docs.md' },
  ]);
});

test('input: skills and commands are both /name pastes; raw newline; double-Esc interrupt', () => {
  assert.equal(openCodeHarness.input.newline, '\n');
  assert.deepEqual(openCodeHarness.input.interrupt, [
    { write: '\x1b' },
    { pauseMs: 200 },
    { write: '\x1b' },
  ]);
  const steps = openCodeHarness.input.prepareInput({
    modifiers: [
      { kind: 'skill', name: 'review' },
      { kind: 'command', name: 'fix' },
    ],
    text: 'go',
  });
  const writes = steps.flatMap((step) => ('write' in step ? [step.write] : []));
  assert.ok(writes.some((write) => write.includes('/review ')));
  assert.ok(writes.some((write) => write.includes('/fix ')));
  assert.equal(writes.at(-1), '\r');
});

test('describe and runtime artifacts', () => {
  assert.deepEqual(openCodeHarness.describe(nativeRef('ses_a')), {
    displayName: 'OpenCode',
    nativeSessionId: 'ses_a',
  });
  assert.deepEqual(
    openCodeHarness.runtimeArtifacts('/data').map((file) => file.path),
    [
      '/data/harness-integrations/opencode/plugin/package.json',
      '/data/harness-integrations/opencode/plugin/server.js',
    ],
  );
  assert.deepEqual(JSON.parse(openCodeHarness.runtimeArtifacts('/data')[0]?.content ?? ''), {
    name: 'isagi-opencode',
    version: '0.0.0',
    private: true,
    type: 'module',
    main: 'server.js',
  });
});

const launchHeadless = (options: Record<string, unknown>, logs = makeLogCapture()) =>
  Effect.runPromiseExit(
    openCodeHarness.headless
      .launch({ cwd: '/work', prompt: '-starts with a dash', ...options })
      .pipe(Effect.provide(logs.layer)),
  );

test('headless launch: run --standalone --format json, agent, model#effort, then -- and the prompt', async () => {
  const logs = makeLogCapture();
  const exit = await launchHeadless(
    { opencode: { agent: 'plan' }, model: 'openai/gpt-5', effort: 'high' },
    logs,
  );
  assert.ok(Exit.isSuccess(exit));
  assert.deepEqual(exit.value, {
    command: 'opencode',
    args: [
      'run',
      '--standalone',
      '--format',
      'json',
      '--agent',
      'plan',
      '-m',
      'openai/gpt-5#high',
      '--',
      '-starts with a dash',
    ],
    cwd: '/work',
    launchMode: 'user_shell',
  });
  assert.deepEqual(
    logs.lines.find((line) => line.message === 'OpenCode headless launch envelope prepared')
      ?.annotations,
    { cwd: '/work', agent: 'plan', model: 'openai/gpt-5', effort: 'high' },
  );
  const bare = await launchHeadless({});
  assert.ok(Exit.isSuccess(bare));
  assert.deepEqual(bare.value.args, [
    'run',
    '--standalone',
    '--format',
    'json',
    '--',
    '-starts with a dash',
  ]);
});

test('headless launch: an effort without a model and a malformed model are refused', async () => {
  for (const options of [{ effort: 'high' }, { model: 'gpt-5' }]) {
    const exit = await launchHeadless(options);
    assert.ok(Exit.isFailure(exit));
    const error = exit.cause.reasons.find((reason) => reason._tag === 'Fail')?.error as {
      readonly code: string;
    };
    assert.equal(error.code, 'invalid_launch_options');
  }
});

const output = (name: string) =>
  readFileSync(join(fixturesDirectory('opencode'), 'headless', `${name}.out`), 'utf8');

test('headless parse: captured successes, piped and under a PTY', () => {
  for (const form of ['piped', 'pty']) {
    assert.equal(openCodeHarness.headless.parse(output(`plain.${form}`)).reply, 'pong');
    assert.equal(openCodeHarness.headless.parse(output(`tool.${form}`)).reply, 'marmalade');
  }
  assert.equal(openCodeHarness.headless.parse(output('multiline.piped')).reply, 'apple,banana');
  assert.equal(openCodeHarness.headless.parse(output('dash-prompt.piped')).reply, 'dash-ok');
  assert.deepEqual(openCodeHarness.headless.parse(output('tool.piped')), {
    reply: 'marmalade',
    sessionId: 'ses_dd15663e6ffe6LuV0DjgHDngyk',
    // Two steps: input 134 + 76, cache reads 6528 + 6656, output 39 + 6 with no reasoning.
    usage: {
      inputTokens: 210,
      cacheReadInputTokens: 13184,
      cacheCreationInputTokens: 0,
      outputTokens: 45,
      costUsd: 0,
    },
    error: null,
  });
});

test('headless parse: a permission auto-rejection succeeds with the model’s account; reasoning counts as output', () => {
  const parsed = openCodeHarness.headless.parse(output('perm-reject.pty'));
  assert.equal(parsed.error, null);
  assert.match(parsed.reply, /^I couldn't read `app\.env`/);
  // output 113 + 42 and reasoning 62.
  assert.equal(parsed.usage?.outputTokens, 217);
});

test('headless parse: errors', () => {
  assert.deepEqual(openCodeHarness.headless.parse(output('err-model.piped')), {
    reply: '',
    sessionId: 'ses_dd1563a61ffeVbF26KsdoaIIyB',
    usage: null,
    error: 'provider.no-route: Model unavailable: opencode/no-such-model',
  });
  assert.equal(
    openCodeHarness.headless.parse(output('err-model.pty')).error,
    'provider.no-route: Model unavailable: opencode/no-such-model',
  );
  assert.equal(
    openCodeHarness.headless.parse(output('err-auth-badkey.piped')).error,
    'provider.auth: invalid x-api-key',
  );
});

test('headless parse: no JSON events falls back to the cleaned output; an empty session ID is none', () => {
  assert.deepEqual(
    openCodeHarness.headless.parse('\u001b[31mError: Agent not found: nope\u001b[0m\r\n'),
    {
      reply: 'Error: Agent not found: nope',
      sessionId: null,
      usage: null,
      error: null,
    },
  );
  assert.equal(
    openCodeHarness.headless.parse('{"type":"step_start","sessionID":"","part":{}}\n').sessionId,
    null,
  );
});

test('headless parse: the reply is the message that stopped, else the last message with text', () => {
  const event = (type: string, messageID: string, extra: Record<string, unknown>) =>
    JSON.stringify({ type, sessionID: 'ses_s', part: { messageID, ...extra } });
  const raw = [
    event('text', 'msg_1', { text: 'first ' }),
    event('text', 'msg_1', { text: 'step' }),
    event('step_finish', 'msg_1', { reason: 'stop', tokens: { input: 1, output: 1 } }),
    event('text', 'msg_2', { text: 'late' }),
  ].join('\n');
  assert.equal(openCodeHarness.headless.parse(raw).reply, 'first step');
  assert.equal(
    openCodeHarness.headless.parse(
      [event('text', 'msg_1', { text: 'a' }), event('text', 'msg_2', { text: 'b' })].join('\n'),
    ).reply,
    'b',
  );
});

test('openCodeHarness wires its SDK driver (with /resume) and global quota reader', () => {
  assert.ok(openCodeHarness.drivers.sdk !== undefined);
  assert.equal(openCodeHarness.drivers.sdk.protocolLabel, 'OpenCode Server');
  assert.equal(typeof openCodeHarness.drivers.sdk.listResumableSessions, 'function');
  assert.equal(typeof openCodeHarness.readQuota, 'function');
});
