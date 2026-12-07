/**
 * OpenCode's terminal launch (program design §4.3, §4.4) with fake dependencies: no shell is spawned and no store is
 * opened.
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Exit } from 'effect';

import { makeLogCapture } from '../../../../test/test-support.js';
import { unusedFolder } from '../../capture-fixtures.js';
import type { LaunchablePlan } from '../../contract.js';
import { nativeRef } from '../../native-ref.js';
import type { HarnessLaunchOptions } from '../../types.js';
import type { StoredSessionModel } from '../launch.js';
import { OpenCodeStoreUnreadable } from '../store.js';
import type { OpenCodeAgentCheck } from './agents.js';
import { makeOpenCodeTerminalDriver } from './terminal.js';

const P = '/data/harness-integrations/opencode/plugin';
const cli = '{"highlights":false}';

function setup(
  options: {
    readonly agentCheck?: OpenCodeAgentCheck;
    readonly stored?: StoredSessionModel | null | 'unreadable';
  } = {},
) {
  const calls = { checkAgent: [] as unknown[], sessionModel: [] as string[] };
  const driver = makeOpenCodeTerminalDriver({
    checkAgent: (input) => {
      calls.checkAgent.push(input);
      return Effect.succeed(options.agentCheck ?? { _tag: 'Usable' });
    },
    sessionModel: (sessionId) => {
      calls.sessionModel.push(sessionId);
      return options.stored === 'unreadable'
        ? Effect.fail(new OpenCodeStoreUnreadable({ path: '/store/opencode.db', cause: 'locked' }))
        : Effect.succeed(options.stored ?? null);
    },
  });
  const logs = makeLogCapture();
  const envForProcess = () => Effect.succeed({ ISAGI_AGENT_SESSION_ID: '42' });
  const launch = (resume: LaunchablePlan, launchOptions: HarnessLaunchOptions = {}) =>
    Effect.runPromiseExit(
      driver
        .launch(
          { id: 42, harness: 'opencode', cwd: '/work/project' },
          { resume, folder: unusedFolder, dataRoot: '/data', envForProcess, ...launchOptions },
        )
        .pipe(Effect.provide(logs.layer)),
    );
  return { launch, calls, logs, envForProcess };
}

const fresh: LaunchablePlan = { _tag: 'Fresh' };

test('fresh workflow launch: args, envOverrides, envForProcess passthrough and program status', async () => {
  const { launch, calls, logs, envForProcess } = setup();
  const exit = await launch(fresh, {
    model: 'mockv/mock-r',
    effort: 'high',
    opencode: { agent: 'build' },
  });
  assert.ok(Exit.isSuccess(exit));
  assert.deepEqual(exit.value, {
    command: 'opencode',
    args: ['--standalone'],
    cwd: '/work/project',
    launchMode: 'user_shell',
    envOverrides: {
      OPENCODE_CONFIG_CONTENT: `{"plugins":["${P}"],"default_agent":"build","providers":{"mockv":{"models":{"mock-r@isagi-42":{"modelID":"mock-r","capabilities":{"reasoning":{"supported":true,"effort":["high"]}}}}}},"agents":{"build":{"model":"mockv/mock-r@isagi-42#high"}}}`,
      OPENCODE_CLI_CONFIG_CONTENT: cli,
    },
    envForProcess: exit.value.envForProcess,
    programStatus: { recordPath: unusedFolder.programStatusPath },
  });
  assert.equal(
    await Effect.runPromise(
      exit.value.envForProcess?.({ ptyProcessId: 1 }) ??
        Effect.succeed<Readonly<Record<string, string>>>({}),
    ).then((env) => env['ISAGI_AGENT_SESSION_ID']),
    await Effect.runPromise(envForProcess()).then((env) => env['ISAGI_AGENT_SESSION_ID']),
  );
  assert.deepEqual(calls.checkAgent, [{ agent: 'build', cwd: '/work/project' }]);
  const envelope = logs.lines.find(
    (line) => line.message === 'OpenCode harness launch envelope prepared',
  );
  assert.deepEqual(envelope?.annotations, {
    agentSessionId: 42,
    cwd: '/work/project',
    resume: 'Fresh',
    agent: 'build',
    model: 'mockv/mock-r',
    effort: 'high',
    alias: 'mock-r@isagi-42',
    pluginDirectory: P,
    agentCheck: 'Usable',
  });
});

test('fresh launch with a refused agent fails invalid_launch_options and builds no envelope', async () => {
  for (const [reason, text] of [
    ['unknown', 'it is not defined for /work/project'],
    ['subagent', 'it is a subagent'],
    ['hidden', 'it is hidden'],
  ] as const) {
    const { launch, logs } = setup({ agentCheck: { _tag: 'Refused', reason } });
    const exit = await launch(fresh, { opencode: { agent: 'helper' } });
    assert.ok(Exit.isFailure(exit));
    const error = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
      readonly code: string;
      readonly message: string;
    };
    assert.equal(error.code, 'invalid_launch_options');
    assert.equal(
      error.message,
      `OpenCode agent "helper" cannot run this session: ${text}. Use a primary agent, such as build or plan.`,
    );
    assert.equal(
      logs.lines.some((line) => line.message.includes('envelope prepared')),
      false,
    );
  }
});

test('fresh launch with invalid options is refused before the agent check', async () => {
  const { launch, calls } = setup();
  const exit = await launch(fresh, { model: 'mock-r', opencode: { agent: 'build' } });
  assert.ok(Exit.isFailure(exit));
  assert.deepEqual(calls.checkAgent, []);
});

test('an agent check that cannot run logs a warning and the launch proceeds', async () => {
  const { launch, logs } = setup({
    agentCheck: { _tag: 'Unchecked', diagnostic: 'timed out after 10000 ms' },
  });
  const exit = await launch(fresh, { opencode: { agent: 'build' } });
  assert.ok(Exit.isSuccess(exit));
  assert.equal(
    exit.value.envOverrides?.['OPENCODE_CONFIG_CONTENT'],
    `{"plugins":["${P}"],"default_agent":"build"}`,
  );
  const warning = logs.lines.find((line) => line.message === 'OpenCode agent check could not run');
  assert.equal(warning?.level, 'Warn');
  assert.deepEqual(warning?.annotations, {
    agentSessionId: 42,
    agent: 'build',
    cwd: '/work/project',
    diagnostic: 'timed out after 10000 ms',
  });
});

test('a pane the person opens: plugins only, no agent check', async () => {
  const { launch, calls } = setup();
  const exit = await launch(fresh);
  assert.ok(Exit.isSuccess(exit));
  assert.deepEqual(exit.value.args, ['--standalone']);
  assert.equal(exit.value.envOverrides?.['OPENCODE_CONFIG_CONTENT'], `{"plugins":["${P}"]}`);
  assert.deepEqual(calls.checkAgent, []);
});

const resume: LaunchablePlan = { _tag: 'Resume', native: nativeRef('ses_abc') };

test('resume: the stored alias is rebuilt with its variant; -s, no default_agent, no agent check', async () => {
  const { launch, calls } = setup({
    stored: { id: 'mock-r@isagi-17', providerID: 'mockv', variant: 'high' },
  });
  // Launch options on a resume are ignored: OpenCode's session keeps agent, model and effort.
  const exit = await launch(resume, { opencode: { agent: 'plan' }, model: 'x/y' });
  assert.ok(Exit.isSuccess(exit));
  assert.deepEqual(exit.value.args, ['--standalone', '-s', 'ses_abc']);
  assert.deepEqual(exit.value.envOverrides, {
    OPENCODE_CONFIG_CONTENT: `{"plugins":["${P}"],"providers":{"mockv":{"models":{"mock-r@isagi-17":{"modelID":"mock-r","capabilities":{"reasoning":{"supported":true,"effort":["high"]}}}}}}}`,
    OPENCODE_CLI_CONFIG_CONTENT: cli,
  });
  assert.deepEqual(calls.sessionModel, ['ses_abc']);
  assert.deepEqual(calls.checkAgent, []);
});

test('resume with a non-alias model or a missing row: plugins only', async () => {
  for (const stored of [{ id: 'mock-r', providerID: 'mockv', variant: 'low' }, null]) {
    const { launch, logs } = setup({ stored });
    const exit = await launch(resume);
    assert.ok(Exit.isSuccess(exit));
    assert.equal(exit.value.envOverrides?.['OPENCODE_CONFIG_CONTENT'], `{"plugins":["${P}"]}`);
    // The envelope log names an alias only when one is re-declared.
    const envelope = logs.lines.find(
      (line) => line.message === 'OpenCode harness launch envelope prepared',
    );
    assert.equal(envelope?.annotations['alias'], null);
  }
});

test('resume with an unreadable store: a warning and plugins only', async () => {
  const { launch, logs } = setup({ stored: 'unreadable' });
  const exit = await launch(resume);
  assert.ok(Exit.isSuccess(exit));
  assert.equal(exit.value.envOverrides?.['OPENCODE_CONFIG_CONTENT'], `{"plugins":["${P}"]}`);
  const warning = logs.lines.find(
    (line) => line.message === 'OpenCode session model could not be read for resume',
  );
  assert.equal(warning?.annotations['sessionId'], 'ses_abc');
  assert.equal(warning?.annotations['path'], '/store/opencode.db');
});
