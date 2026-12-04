/**
 * The generated plugin (A D-4, program design §3.3.1) run as OpenCode would run it: `server.js` imported as a module
 * and fed bus events through a fake `ctx.event.subscribe`. Events are shaped like the captured 2.4.2 bus; no OpenCode
 * process runs.
 */
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { replayOpenCodePlugin } from './plugin-replay.js';
import { openCodePluginFiles, openCodePluginSource } from './plugin.js';

const fileOf = (sessionId: string) =>
  `${Buffer.from(sessionId, 'utf8').toString('hex')}.harness.jsonl`;

async function run(
  events: readonly unknown[],
  ids: { agentSessionId?: number; ptyProcessId?: number } = {},
) {
  const directory = mkdtempSync(join(tmpdir(), 'isagi-opencode-plugin-'));
  try {
    return await replayOpenCodePlugin({
      source: openCodePluginSource(),
      workDirectory: join(directory, 'plugin'),
      artifactDirectory: join(directory, 'artifacts'),
      events,
      ...ids,
    });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test('events are filed by data.sessionID, data.info.sessionID or data.form.sessionID, in bus order', async () => {
  const events = [
    { id: 'evt_1', type: 'session.created', data: { sessionID: 'ses_a', info: { id: 'ses_a' } } },
    { id: 'evt_2', type: 'session.execution.started', data: { sessionID: 'ses_a' } },
    {
      id: 'evt_3',
      type: 'experimental.job.updated',
      data: { info: { id: 'job_1', status: 'running', sessionID: 'ses_a' } },
    },
    { id: 'evt_4', type: 'form.created', data: { form: { id: 'frm_1', sessionID: 'ses_b' } } },
    { id: 'evt_5', type: 'session.execution.succeeded', data: { sessionID: 'ses_a' } },
  ];
  const files = await run(events, { agentSessionId: 7, ptyProcessId: 3 });
  assert.deepEqual([...files.keys()].sort(), [fileOf('ses_a'), fileOf('ses_b')].sort());
  const a = files.get(fileOf('ses_a')) ?? [];
  assert.deepEqual(
    a.map((record) => record.nativeEvent),
    [
      'session.created',
      'session.execution.started',
      'experimental.job.updated',
      'session.execution.succeeded',
    ],
  );
  for (const record of a) {
    assert.equal(record.harness, 'opencode');
    assert.equal(record.harnessSessionId, 'ses_a');
    assert.equal(record.agentSessionId, 7);
    assert.equal(record.ptyProcessId, 3);
    assert.equal(record.sdkExecutionId, null);
  }
  assert.deepEqual(a[2]?.event, events[2]);
  assert.deepEqual(
    files.get(fileOf('ses_b'))?.map((record) => record.nativeEvent),
    ['form.created'],
  );
});

test('unrecorded types, events with no owning session and non-objects are not written', async () => {
  const files = await run([
    { type: 'message.part.updated', data: { sessionID: 'ses_a' } },
    { type: 'session.execution.started', data: {} },
    { type: 'session.execution.started', data: { sessionID: '' } },
    { type: 'session.execution.started' },
    null,
    'session.execution.started',
    { type: 'permission.asked', data: { sessionID: 'ses_a', id: 'per_1' } },
  ]);
  assert.deepEqual([...files.keys()], [fileOf('ses_a')]);
  assert.deepEqual(
    files.get(fileOf('ses_a'))?.map((record) => record.nativeEvent),
    ['permission.asked'],
  );
});

test('plugin files: a module package with server.js under harness-integrations/opencode/plugin', () => {
  const [packageFile, server] = openCodePluginFiles('/data');
  assert.equal(packageFile?.path, '/data/harness-integrations/opencode/plugin/package.json');
  assert.equal(server?.path, '/data/harness-integrations/opencode/plugin/server.js');
  assert.equal(server?.content, openCodePluginSource());
  assert.match(server?.content ?? '', /id: "isagi-opencode"/);
});
