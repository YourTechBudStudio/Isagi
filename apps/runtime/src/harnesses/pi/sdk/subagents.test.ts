import assert from 'node:assert/strict';
import test from 'node:test';

import {
  commandsIndicatePiSubagents,
  isValidPiSubagentId,
  parseAsyncStatusSnapshot,
  parseSubagentInspectReply,
  PI_SUBAGENT_ASYNC_PREFIX,
  PI_SUBAGENT_INSPECT_PREFIX,
  projectAsyncRunToSpawn,
  projectForegroundSubagentResult,
  toolEndIndicatesPiSubagents,
  widgetIndicatesPiSubagents,
} from './subagents.js';

test('passive pi-subagents detection never triggers on /subagents alone or task tool', () => {
  // Plain /subagents extension command does NOT activate
  assert.equal(
    commandsIndicatePiSubagents([
      { name: 'subagents', description: 'Local subagents', source: 'extension' },
    ]),
    false,
  );
  // subagents-inspect-rpc activates
  assert.equal(
    commandsIndicatePiSubagents([
      { name: 'subagents-inspect-rpc', description: 'Inspect', source: 'extension' },
    ]),
    true,
  );

  // task tool never activates even with mode/asyncId
  assert.equal(toolEndIndicatesPiSubagents('task', { mode: 'async', asyncId: 'run-1' }), false);
  // subagent tool without asyncId/missionId/workflowChildren does NOT activate
  assert.equal(toolEndIndicatesPiSubagents('subagent', { mode: 'single' }), false);
  // subagent tool with mode + asyncId activates
  assert.equal(toolEndIndicatesPiSubagents('subagent', { mode: 'chain', asyncId: 'run-1' }), true);

  // widget check
  assert.equal(widgetIndicatesPiSubagents('subagent-async', undefined), false);
  assert.equal(widgetIndicatesPiSubagents('subagent-async', ['plain text']), false);
  assert.equal(
    widgetIndicatesPiSubagents('subagent-async', [`${PI_SUBAGENT_ASYNC_PREFIX}{}`]),
    true,
  );
});

test('projectAsyncRunToSpawn implements deterministic 3-case phases/agents flattening with Ledger | Timeline only', () => {
  // Case 1: no children
  const single = projectAsyncRunToSpawn(
    {
      id: 'run-single',
      kind: 'subagent',
      label: 'scout',
      state: 'running',
      startedAt: 1000,
      agent: 'scout',
      model: 'anthropic/claude-sonnet-4',
      activity: { toolCount: 3, lastActivityAt: 1200 },
      progressText: 'Reading files',
    },
    1500,
    'tool-1',
  );
  assert.equal(single.kind, 'workflow');
  assert.equal(single.canStop, true);
  assert.equal(single.canReply, false);
  assert.equal(single.toolUseId, 'tool-1');
  assert.deepEqual(single.workflow?.tabs, ['ledger', 'timeline']);
  assert.equal(single.workflow?.script, null);
  assert.deepEqual(single.workflow?.phases, [{ index: 0, title: 'Agents', kind: null }]);
  assert.equal(single.workflow?.agents.length, 1);
  assert.equal(single.workflow?.agents[0]?.agentId, 'run-single');
  assert.equal(single.workflow?.agents[0]?.toolCalls, 3);

  // Case 2: flat children
  const flat = projectAsyncRunToSpawn(
    {
      id: 'run-flat',
      kind: 'workflow',
      label: 'scout, worker',
      state: 'running',
      startedAt: 1000,
      children: [
        {
          id: 'scan',
          kind: 'step',
          label: 'Scan',
          state: 'complete',
          endedAt: 1100,
          activity: { toolCount: 2 },
        },
        {
          id: 'impl',
          kind: 'step',
          label: 'Impl',
          state: 'running',
          startedAt: 1101,
          activity: { toolCount: 5 },
        },
      ],
    },
    1500,
  );
  assert.deepEqual(flat.workflow?.phases, [{ index: 0, title: 'Agents', kind: 'workflow' }]);
  assert.deepEqual(
    flat.workflow?.agents.map((a) => [a.index, a.phaseIndex, a.agentId, a.state]),
    [
      [0, 0, 'scan', 'completed'],
      [1, 0, 'impl', 'running'],
    ],
  );
  assert.equal(flat.workflow?.totalToolCalls, 7);

  // Case 3: nested children
  const nested = projectAsyncRunToSpawn(
    {
      id: 'run-nested',
      kind: 'workflow',
      label: 'Pipeline',
      state: 'complete',
      startedAt: 1000,
      endedAt: 2000,
      children: [
        {
          id: 'p1',
          kind: 'parallel',
          label: 'Research',
          state: 'complete',
          children: [
            { id: 'leaf-a', label: 'A', state: 'complete' },
            { id: 'leaf-b', label: 'B', state: 'failed', progressText: 'timed out' },
          ],
        },
        {
          id: 'p2',
          kind: 'step',
          label: 'Synthesize',
          state: 'complete',
        },
      ],
    },
    2000,
  );
  assert.equal(nested.status, 'completed');
  assert.equal(nested.canStop, false);
  assert.deepEqual(nested.workflow?.phases, [
    { index: 0, title: 'Research', kind: 'parallel' },
    { index: 1, title: 'Synthesize', kind: 'step' },
  ]);
  assert.deepEqual(
    nested.workflow?.agents.map((a) => [a.index, a.phaseIndex, a.phaseTitle, a.agentId, a.state]),
    [
      [0, 0, 'Research', 'leaf-a', 'completed'],
      [1, 0, 'Research', 'leaf-b', 'failed'],
      [2, 1, 'Synthesize', 'p2', 'completed'],
    ],
  );
  assert.equal(nested.workflow?.agents[1]?.error, 'timed out');
});

test('projectForegroundSubagentResult builds workflow spawn and cached fg transcripts', () => {
  const fg = projectForegroundSubagentResult({
    toolUseId: 'call-fg',
    details: {
      mode: 'parallel',
      results: [
        {
          agent: 'scout',
          finalOutput: 'found it',
          messages: [{ role: 'assistant', content: [{ type: 'text', text: 'found it' }] }],
        },
        { agent: 'checker', exitCode: 1, error: 'failed check' },
      ],
    },
    startedAt: 100,
    endedAt: 500,
  });
  assert.ok(fg !== null);
  assert.equal(fg.spawn.status, 'failed');
  assert.equal(fg.spawn.canStop, false);
  assert.deepEqual(fg.spawn.workflow?.tabs, ['ledger', 'timeline']);
  assert.deepEqual(
    fg.spawn.workflow?.agents.map((a) => [a.agentId, a.state]),
    [
      ['fg:0', 'completed'],
      ['fg:1', 'failed'],
    ],
  );
  assert.equal(fg.transcripts.get('fg:0')?.fallbackText, 'found it');
});

test('parseAsyncStatusSnapshot, parseSubagentInspectReply, and isValidPiSubagentId', () => {
  const snap = parseAsyncStatusSnapshot([
    `${PI_SUBAGENT_ASYNC_PREFIX}${JSON.stringify({
      kind: 'pi-subagents.async-status-snapshot',
      version: 1,
      generatedAt: 1234,
      runs: [{ id: 'r1', state: 'running', label: 'Run 1' }],
    })}`,
  ]);
  assert.equal(snap?.runs.length, 1);
  assert.equal(snap?.runs[0]?.id, 'r1');

  const reply = parseSubagentInspectReply([
    `${PI_SUBAGENT_INSPECT_PREFIX}${JSON.stringify({
      kind: 'pi-subagents.inspect-reply',
      version: 1,
      requestId: 'req_1',
      asyncId: 'r1',
      finalOutput: 'hello',
    })}`,
  ]);
  assert.equal(reply?.requestId, 'req_1');
  assert.equal(reply?.finalOutput, 'hello');

  assert.equal(isValidPiSubagentId('run-1:step.0_a'), true);
  assert.equal(isValidPiSubagentId('bad id with spaces'), false);
  assert.equal(isValidPiSubagentId(''), false);
});

test('an async run is timed by what Pi reports, over what a reopened session could not say', () => {
  const run = (state: string, times: { startedAt?: number; endedAt?: number } = {}) => ({
    id: 'run-1',
    kind: 'subagent' as const,
    label: 'scout',
    state,
    ...times,
  });
  const reopened = {
    ...projectAsyncRunToSpawn(run('running', { startedAt: 900 }), 900),
    status: 'stopped' as const,
    stretches: [{ state: 'endUnknown' as const, startedAt: 900, lastSeenAt: null }],
  };
  const times = { startedAt: 1_000, endedAt: 61_000 };
  assert.deepEqual(
    projectAsyncRunToSpawn(run('complete', times), 500_000, undefined, reopened).stretches,
    [{ state: 'ended', ...times }],
  );
  const running = projectAsyncRunToSpawn(
    run('running', { startedAt: 1_000 }),
    500_000,
    undefined,
    reopened,
  );
  assert.deepEqual(running.stretches, [{ state: 'running', startedAt: 1_000 }]);
  assert.deepEqual(
    projectAsyncRunToSpawn(
      run('complete', { startedAt: 1_000, endedAt: 510_000 }),
      520_000,
      undefined,
      running,
    ).stretches,
    [{ state: 'ended', startedAt: 1_000, endedAt: 510_000 }],
  );
  // Over, but still undated: the snapshot's own time is not its end.
  assert.deepEqual(
    projectAsyncRunToSpawn(run('complete'), 500_000, undefined, reopened).stretches,
    reopened.stretches,
  );
});

test('an async run without an end of its own ends when it was first seen over, if it was seen running', () => {
  const run = (state: string) => ({
    id: 'run-1',
    kind: 'subagent' as const,
    label: 'scout',
    state,
    startedAt: 1_000,
  });
  const running = projectAsyncRunToSpawn(run('running'), 2_000);
  const over = projectAsyncRunToSpawn(run('complete'), 61_000, undefined, running);
  const ended = [{ state: 'ended', startedAt: 1_000, endedAt: 61_000 }];
  assert.deepEqual(over.stretches, ended);
  assert.deepEqual(
    projectAsyncRunToSpawn(run('complete'), 90_000, undefined, over).stretches,
    ended,
  );
  const unseen = projectAsyncRunToSpawn(run('complete'), 61_000);
  const unknown = [{ state: 'endUnknown', startedAt: 1_000, lastSeenAt: null }];
  assert.deepEqual(unseen.stretches, unknown);
  assert.deepEqual(
    projectAsyncRunToSpawn(run('complete'), 90_000, undefined, unseen).stretches,
    unknown,
  );
});

test('a run that went back to work never counts its earlier work or the gap again', () => {
  const timesOf = (restartedAt: number | undefined) => {
    let spawn: ReturnType<typeof projectAsyncRunToSpawn> | undefined;
    const show = (
      state: string,
      generatedAt: number,
      times: { readonly startedAt: number; readonly endedAt?: number },
    ) => {
      spawn = projectAsyncRunToSpawn(
        { id: 'run-1', kind: 'subagent', label: 'scout', state, ...times },
        generatedAt,
        undefined,
        spawn,
      );
      return spawn.stretches;
    };
    const first = { state: 'ended', startedAt: 1_000, endedAt: 61_000 };
    show('running', 2_000, { startedAt: 1_000 });
    assert.deepEqual(show('complete', 61_000, { startedAt: 1_000, endedAt: 61_000 }), [first]);
    // Pi keeps reporting the run's first start, or reports the new one.
    const startedAt = restartedAt ?? 1_000;
    const again = { state: 'running', startedAt: restartedAt ?? 600_000 };
    for (const at of [600_000, 601_000, 602_000]) {
      assert.deepEqual(show('running', at, { startedAt }), [first, again]);
    }
    for (const at of [660_000, 670_000]) {
      assert.deepEqual(show('complete', at, { startedAt, endedAt: 660_000 }), [
        first,
        { ...again, state: 'ended', endedAt: 660_000 },
      ]);
    }
  };
  timesOf(undefined);
  timesOf(599_000);
});
