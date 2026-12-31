import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import type { LiveSdkEvent, SpawnRecord } from '../../drivers/sdk/index.js';
import { ClaudeBackgroundWork } from './background-work.js';
import { assistant, toolResult, toolUse } from './frames-testing.js';
import type { ClaudeSubagentRun, ReadSubagentRun } from './subagent-run.js';

const frame = (value: Readonly<Record<string, unknown>>) => value as unknown as SDKMessage;

const taskStarted = (
  taskId: string,
  toolUseId: string,
  taskType: string,
  extra: { readonly isBackgrounded?: boolean; readonly description?: string } = {},
) =>
  frame({
    type: 'system',
    subtype: 'task_started',
    task_id: taskId,
    tool_use_id: toolUseId,
    task_type: taskType,
    description: extra.description ?? 'Task',
    is_backgrounded: extra.isBackgrounded ?? true,
  });

const taskUpdated = (taskId: string, patch: Readonly<Record<string, unknown>>) =>
  frame({
    type: 'system',
    subtype: 'task_updated',
    task_id: taskId,
    patch,
  });

const liveTasks = (...taskIds: ReadonlyArray<string>) =>
  frame({
    type: 'system',
    subtype: 'background_tasks_changed',
    tasks: taskIds.map((task_id) => ({ task_id, task_type: 'local_agent', description: 'Task' })),
  });

const notification = (
  taskId: string,
  extra: { readonly summary?: string; readonly outputFile?: string; readonly status?: string } = {},
) =>
  frame({
    type: 'system',
    subtype: 'task_notification',
    task_id: taskId,
    status: extra.status ?? 'completed',
    summary: extra.summary ?? 'Task finished',
    output_file: extra.outputFile ?? `/tmp/tasks/${taskId}.output`,
  });

const userResult = (
  content: ReadonlyArray<Readonly<Record<string, unknown>>>,
  toolUseResult?: unknown,
  parent?: string,
) =>
  frame({
    type: 'user',
    message: { role: 'user', content },
    parent_tool_use_id: parent ?? null,
    ...(toolUseResult === undefined ? {} : { tool_use_result: toolUseResult }),
  });

/** Drives `ClaudeBackgroundWork` the way the Claude worker does. */
function harness(
  readOutputTail: (path: string) => string | null = () => null,
  readSubagentRun?: ReadSubagentRun,
) {
  const work = new ClaudeBackgroundWork(undefined, readSubagentRun);
  const spawns = new Map<string, SpawnRecord>();
  const emit = (events: ReadonlyArray<LiveSdkEvent>) => {
    for (const event of events) {
      if (event._tag === 'SpawnUpserted' && event.spawn.kind !== 'workflow') {
        work.register(event.spawn);
        spawns.set(event.spawn.id, event.spawn);
      }
    }
    return events;
  };
  return {
    work,
    spawns,
    /** A spawn the classifier intercepted from a tool call. */
    intercepted: (spawn: SpawnRecord) => emit([{ _tag: 'SpawnUpserted', spawn }]),
    frame: (value: SDKMessage) => emit(work.onFrame(value, readOutputTail, 1_000)),
  };
}

const spawnOf = (id: string, kind: 'subagent' | 'shell'): SpawnRecord => ({
  id,
  kind,
  title: kind === 'shell' ? 'Print ticks' : 'Sleep 90 then finish',
  subtitle: null,
  status: 'running',
  parentToolUseId: null,
  stretches: [{ state: 'running', startedAt: 0 }],
  canReply: false,
  canStop: true,
  ...(kind === 'shell' ? { outputTail: '', command: 'echo ticks' } : { entries: [] }),
});

describe('Claude background sub-agents', () => {
  test('an interim notification while the agent waits on its own background shell keeps it running', () => {
    const h = harness();
    h.frame(
      assistant([
        toolUse('agent_1', 'Agent', { description: 'Sleep 90', run_in_background: true }),
      ]),
    );
    h.intercepted(spawnOf('agent_1', 'subagent'));
    h.frame(taskStarted('a_task', 'agent_1', 'local_agent'));
    h.frame(liveTasks('a_task'));
    h.frame(userResult([toolResult('agent_1', 'Async agent launched successfully.')]));
    // Inside the agent: a background `sleep 90` of its own.
    h.frame(
      assistant([toolUse('bash_1', 'Bash', { command: 'sleep 90', run_in_background: true })], {
        parent: 'agent_1',
      }),
    );
    h.frame(taskStarted('b_task', 'bash_1', 'local_bash'));
    h.frame(liveTasks('a_task', 'b_task'));
    // The agent stops while its shell still runs: the level drops it, then the interim edge says `completed`.
    h.frame(liveTasks('b_task'));
    h.frame(
      notification('a_task', { summary: 'Agent "Sleep 90" is waiting on its own background work' }),
    );

    assert.equal(h.spawns.get('agent_1')?.status, 'running');

    // The shell finishes, the agent resumes, then really finishes.
    h.frame(liveTasks());
    h.frame(liveTasks('a_task'));
    h.frame(liveTasks());
    h.frame(notification('a_task', { summary: 'Agent "Sleep 90" finished' }));

    assert.equal(h.spawns.get('agent_1')?.status, 'completed');
    assert.partialDeepStrictEqual(h.spawns.get('agent_1')?.stretches.at(-1), {
      state: 'ended',
      endedAt: 1_000,
    });
  });

  test('a completion is not held back by an unrelated background task', () => {
    const h = harness();
    h.frame(assistant([toolUse('agent_1', 'Agent', { description: 'Count exports' })]));
    h.intercepted(spawnOf('agent_1', 'subagent'));
    h.frame(
      assistant([toolUse('bash_main', 'Bash', { command: 'sleep 5', run_in_background: true })]),
    );
    h.frame(taskStarted('a_task', 'agent_1', 'local_agent'));
    h.frame(taskStarted('b_task', 'bash_main', 'local_bash'));
    h.frame(liveTasks('a_task', 'b_task'));
    // Ordering of level and edge is unspecified: the agent's own task may still be listed.
    h.frame(notification('a_task'));

    assert.equal(h.spawns.get('agent_1')?.status, 'completed');
  });
});

describe('Claude background shells', () => {
  const outputPath = '/tmp/session/tasks/bsl9.output';

  const launch = (h: ReturnType<typeof harness>) => {
    h.frame(
      assistant([
        toolUse('shell_1', 'Bash', {
          command: 'for i in 1 2 3; do echo tick $i; sleep 4; done',
          run_in_background: true,
        }),
      ]),
    );
    h.intercepted(spawnOf('shell_1', 'shell'));
    h.frame(taskStarted('bsl9', 'shell_1', 'local_bash'));
    h.frame(
      userResult(
        [
          toolResult(
            'shell_1',
            `Command running in background with ID: bsl9. Output is being written to: ${outputPath}. You will be notified when it completes.`,
          ),
        ],
        { stdout: '', stderr: '', backgroundTaskId: 'bsl9', backgroundOutputPath: outputPath },
      ),
    );
  };

  test("Claude's reads of the output file become the shell's output tail", () => {
    const h = harness();
    launch(h);
    h.frame(assistant([toolUse('read_1', 'Read', { file_path: outputPath })]));
    h.frame(
      userResult([toolResult('read_1', '1\ttick 1\n2\ttick 2\n3\t')], {
        type: 'text',
        file: { filePath: outputPath, content: 'tick 1\ntick 2\n', numLines: 3 },
      }),
    );

    assert.equal(h.spawns.get('shell_1')?.outputTail, 'tick 1\ntick 2\n');
    assert.equal(h.spawns.get('shell_1')?.status, 'running');
  });

  test('a read without a structured result falls back to the rendered text without line numbers', () => {
    const h = harness();
    launch(h);
    h.frame(assistant([toolUse('read_1', 'Read', { file_path: outputPath })]));
    h.frame(userResult([toolResult('read_1', '1\ttick 1\n2\ttick 2\n')]));

    assert.equal(h.spawns.get('shell_1')?.outputTail, 'tick 1\ntick 2\n');
  });

  test('the completion notification reads the whole output file and ends the shell', () => {
    const reads: string[] = [];
    const h = harness((path) => {
      reads.push(path);
      return 'tick 1\ntick 2\ntick 3\n\n[exited with code 0]\n';
    });
    launch(h);
    h.frame(
      notification('bsl9', {
        outputFile: outputPath,
        summary: 'Background command "Print ticks" completed (exit code 0)',
      }),
    );

    assert.deepEqual(reads, [outputPath]);
    assert.equal(h.spawns.get('shell_1')?.status, 'completed');
    assert.match(h.spawns.get('shell_1')?.outputTail ?? '', /tick 3/);
  });

  test('a non-zero exit code ends the shell as failed, keeping the last output it saw', () => {
    const h = harness(() => null);
    launch(h);
    h.frame(assistant([toolUse('read_1', 'Read', { file_path: outputPath })]));
    h.frame(userResult([toolResult('read_1', '1\tboom\n')]));
    h.frame(
      notification('bsl9', {
        outputFile: outputPath,
        summary: 'Background command "Print ticks" completed (exit code 2)',
      }),
    );

    assert.equal(h.spawns.get('shell_1')?.status, 'failed');
    assert.equal(h.spawns.get('shell_1')?.outputTail, 'boom\n');
  });

  test('tracks local_agent task_started, exposes taskIdForSpawn, ignores mcp_task, and settles on notification', () => {
    const h = harness();
    assert.deepEqual(h.frame(taskStarted('task_mcp_1', 'toolu_mcp_1', 'mcp_task')), []);
    assert.equal(h.work.taskIdForSpawn('toolu_mcp_1'), null);

    const started = h.frame(taskStarted('task_sub_1', 'toolu_sub_1', 'local_agent'));
    assert.equal(started.length, 1);
    assert.equal(started[0]?._tag, 'SpawnUpserted');
    assert.equal(h.work.taskIdForSpawn('toolu_sub_1'), 'task_sub_1');

    const done = h.frame(notification('task_sub_1', { status: 'completed' }));
    assert.equal(done.length, 1);
    assert.equal(done[0]?._tag, 'SpawnUpserted');
    assert.equal(h.spawns.get('toolu_sub_1')?.status, 'completed');
  });

  test('foreground Bash with is_backgrounded: false finishes without creating a spawn', () => {
    const h = harness();
    h.frame(
      assistant([
        toolUse('fg_bash', 'Bash', {
          command: 'pnpm test',
          description: 'Run tests',
        }),
      ]),
    );
    assert.deepEqual(
      h.frame(taskStarted('fg_task', 'fg_bash', 'local_bash', { isBackgrounded: false })),
      [],
    );
    assert.equal(h.spawns.size, 0);

    assert.deepEqual(h.frame(userResult([toolResult('fg_bash', 'ok\n')])), []);
    assert.deepEqual(h.frame(notification('fg_task', { status: 'completed', outputFile: '' })), []);
    assert.equal(h.spawns.size, 0);
  });

  test('foreground Bash promoted via task_updated is_backgrounded: true preserves startedAt, command, subtitle, toolUseId, and parentToolUseId', () => {
    const work = new ClaudeBackgroundWork();
    const spawns = new Map<string, SpawnRecord>();
    const send = (value: SDKMessage, at: number) => {
      const events = work.onFrame(value, () => 'all tests passed\n[exited with code 0]\n', at);
      for (const ev of events) {
        if (ev._tag === 'SpawnUpserted') spawns.set(ev.spawn.id, ev.spawn);
      }
      return events;
    };

    send(
      assistant(
        [
          toolUse('shell_promoted', 'Bash', {
            command: 'pnpm test --watch',
            description: 'Run tests',
          }),
        ],
        { parent: 'agent_parent' },
      ),
      900,
    );
    assert.deepEqual(
      send(
        taskStarted('bsl_promoted', 'shell_promoted', 'local_bash', { isBackgrounded: false }),
        1_000,
      ),
      [],
    );
    assert.equal(spawns.size, 0);

    const promoted = send(taskUpdated('bsl_promoted', { is_backgrounded: true }), 3_500);
    assert.equal(promoted.length, 1);
    const running = spawns.get('shell_promoted');
    assert.ok(running);
    assert.equal(running.kind, 'shell');
    assert.equal(running.status, 'running');
    assert.equal(running.command, 'pnpm test --watch');
    assert.equal(running.subtitle, 'pnpm test --watch');
    assert.equal(running.title, 'Run tests');
    assert.equal(running.toolUseId, 'shell_promoted');
    assert.equal(running.parentToolUseId, 'agent_parent');
    assert.equal(running.outputTail, '');
    assert.deepEqual(running.stretches, [{ state: 'running', startedAt: 1_000 }]);

    send(
      userResult(
        [
          toolResult(
            'shell_promoted',
            `Command was manually backgrounded by user with ID: bsl_promoted. Output is being written to: ${outputPath}.`,
          ),
        ],
        {
          stdout: '',
          stderr: '',
          backgroundTaskId: 'bsl_promoted',
          backgroundOutputPath: outputPath,
        },
      ),
      3_600,
    );
    send(
      notification('bsl_promoted', {
        outputFile: outputPath,
        summary: 'Background command "Run tests" completed (exit code 0)',
      }),
      9_000,
    );

    const finished = spawns.get('shell_promoted');
    assert.equal(finished?.status, 'completed');
    assert.equal(finished?.command, 'pnpm test --watch');
    assert.deepEqual(finished?.stretches, [{ state: 'ended', startedAt: 1_000, endedAt: 9_000 }]);
    assert.match(finished?.outputTail ?? '', /all tests passed/);
  });

  test('foreground Bash promoted via tool_result backgroundTaskId creates spawn with original startedAt and outputPath', () => {
    const work = new ClaudeBackgroundWork();
    const spawns = new Map<string, SpawnRecord>();
    const send = (value: SDKMessage, at: number) => {
      const events = work.onFrame(value, () => 'done\n', at);
      for (const ev of events) {
        if (ev._tag === 'SpawnUpserted') spawns.set(ev.spawn.id, ev.spawn);
      }
      return events;
    };

    send(assistant([toolUse('shell_res', 'Bash', { command: 'pnpm build' })]), 500);
    send(taskStarted('bsl_res', 'shell_res', 'local_bash', { isBackgrounded: false }), 1_000);
    const events = send(
      userResult(
        [
          toolResult(
            'shell_res',
            `Command did not complete within its 120s timeout and was moved to the background (ID: bsl_res). Output is being written to: ${outputPath}.`,
          ),
        ],
        { backgroundTaskId: 'bsl_res', backgroundOutputPath: outputPath },
      ),
      4_000,
    );
    assert.equal(events.length, 1);
    const running = spawns.get('shell_res');
    assert.equal(running?.command, 'pnpm build');
    assert.equal(running?.toolUseId, 'shell_res');
    assert.deepEqual(running?.stretches, [{ state: 'running', startedAt: 1_000 }]);

    send(assistant([toolUse('read_res', 'Read', { file_path: outputPath })]), 5_000);
    send(userResult([toolResult('read_res', '1\tbuilding...\n')]), 5_100);
    assert.equal(spawns.get('shell_res')?.outputTail, 'building...\n');
  });

  test('shared toolMeta and hydrateParents supply command, title, and parentToolUseId if promoted after attach', () => {
    const toolMeta = new Map([
      [
        'shell_pre_attach',
        {
          name: 'Bash',
          category: 'cmd' as const,
          rawInput: { command: 'pnpm dev', description: 'Dev server' },
        },
      ],
    ]);
    const work = new ClaudeBackgroundWork(toolMeta);
    work.hydrateParents([
      {
        _tag: 'toolCall',
        parentToolUseId: 'agent_parent',
        toolUseId: 'shell_pre_attach',
        name: 'Bash',
        input: JSON.stringify({ command: 'pnpm dev', description: 'Dev server' }),
        truncated: false,
        startedAt: undefined,
        category: 'cmd',
        summary: 'pnpm dev',
      },
    ]);

    const started = work.onFrame(
      taskStarted('bsl_post_attach', 'shell_pre_attach', 'local_bash'),
      () => null,
      2_000,
    );
    assert.equal(started.length, 1);
    const spawn = started[0]?._tag === 'SpawnUpserted' ? started[0].spawn : undefined;
    assert.equal(spawn?.kind, 'shell');
    assert.equal(spawn?.command, 'pnpm dev');
    assert.equal(spawn?.subtitle, 'pnpm dev');
    assert.equal(spawn?.title, 'Dev server');
    assert.equal(spawn?.toolUseId, 'shell_pre_attach');
    assert.equal(spawn?.parentToolUseId, 'agent_parent');
  });
});

describe('Claude sub-agent metadata enrichment and lifecycle', () => {
  test('task_started preserves classified metadata and fills missing subtitle/prompt', () => {
    const work = new ClaudeBackgroundWork();
    work.register({
      id: 'toolu_agent_1',
      kind: 'subagent',
      title: 'Audit auth',
      subtitle: 'Explore',
      model: 'haiku',
      prompt: 'Inspect auth handlers',
      status: 'running',
      parentToolUseId: null,
      stretches: [{ state: 'running', startedAt: 100 }],
      canReply: false,
      canStop: true,
      entries: [],
    });

    const events = work.onFrame(
      frame({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_1',
        tool_use_id: 'toolu_agent_1',
        task_type: 'local_agent',
        subagent_type: 'Other',
        description: 'Overwritten description',
        prompt: 'Overwritten prompt',
        is_backgrounded: true,
      }),
      () => null,
      200,
    );

    assert.deepEqual(events, []);
    assert.equal(work.taskIdForSpawn('toolu_agent_1'), 'task_1');
  });

  test('task_started arriving before register merges cleanly without losing taskId or classified fields', () => {
    const work = new ClaudeBackgroundWork();
    const started = work.onFrame(
      frame({
        type: 'system',
        subtype: 'task_started',
        task_id: 'task_early',
        tool_use_id: 'toolu_early',
        task_type: 'local_agent',
        subagent_type: 'Explore',
        description: 'Early task',
        prompt: 'Find routes',
        is_backgrounded: true,
      }),
      () => null,
      100,
    );
    assert.equal(started.length, 1);
    const earlySpawn = started[0]?._tag === 'SpawnUpserted' ? started[0].spawn : undefined;
    assert.equal(earlySpawn?.subtitle, 'Explore');
    assert.equal(earlySpawn?.prompt, 'Find routes');
    assert.equal(earlySpawn?.effort, undefined);

    work.register({
      id: 'toolu_early',
      kind: 'subagent',
      title: 'Classified title',
      subtitle: null,
      model: 'haiku',
      status: 'running',
      parentToolUseId: null,
      stretches: [{ state: 'running', startedAt: 90 }],
      canReply: false,
      canStop: true,
      entries: [],
    });

    assert.equal(work.taskIdForSpawn('toolu_early'), 'task_early');
    const completed = work.onFrame(
      notification('task_early', { status: 'completed' }),
      () => null,
      500,
    );
    assert.equal(completed.length, 1);
    const finalSpawn = completed[0]?._tag === 'SpawnUpserted' ? completed[0].spawn : undefined;
    assert.equal(finalSpawn?.title, 'Classified title');
    assert.equal(finalSpawn?.subtitle, 'Explore');
    assert.equal(finalSpawn?.prompt, 'Find routes');
    assert.equal(finalSpawn?.model, 'haiku');
    assert.equal(finalSpawn?.effort, undefined);
    assert.equal(finalSpawn?.status, 'completed');
  });

  test('upgrades subagent model from tool_use_result.resolvedModel and child assistant message.model', () => {
    const h = harness();
    h.intercepted({
      ...spawnOf('agent_m', 'subagent'),
      model: 'haiku',
    });

    const asyncEvents = h.frame(
      userResult([toolResult('agent_m', 'Async agent launched successfully.\nagentId: sub_m')], {
        status: 'async_launched',
        isAsync: true,
        resolvedModel: 'claude-haiku-4-5-20251001',
        prompt: 'Check tests',
      }),
    );
    assert.equal(asyncEvents.length, 1);
    assert.equal(h.spawns.get('agent_m')?.status, 'running');
    assert.equal(h.spawns.get('agent_m')?.model, 'claude-haiku-4-5-20251001');
    assert.equal(h.spawns.get('agent_m')?.prompt, 'Check tests');

    // Child assistant frame with a different model updates the spawn model too.
    const childEvents = h.frame(
      frame({
        type: 'assistant',
        parent_tool_use_id: 'agent_m',
        message: {
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: 'Working...' }],
        },
      }),
    );
    assert.equal(childEvents.length, 1);
    assert.equal(h.spawns.get('agent_m')?.model, 'claude-sonnet-4-6');
  });

  test('foreground Agent settles to completed or failed on non-async tool_result', () => {
    const h = harness();
    h.intercepted(spawnOf('fg_ok', 'subagent'));
    h.intercepted(spawnOf('fg_err', 'subagent'));

    const okEvents = h.frame(
      userResult([toolResult('fg_ok', 'Done reading.')], {
        status: 'completed',
        resolvedModel: 'claude-sonnet-4-6',
      }),
    );
    assert.equal(okEvents.length, 1);
    assert.equal(h.spawns.get('fg_ok')?.status, 'completed');
    assert.partialDeepStrictEqual(h.spawns.get('fg_ok')?.stretches.at(-1), {
      state: 'ended',
      endedAt: 1_000,
    });
    assert.equal(h.spawns.get('fg_ok')?.model, 'claude-sonnet-4-6');

    const errEvents = h.frame(
      userResult([toolResult('fg_err', 'Subagent crashed', true)], {
        status: 'error',
      }),
    );
    assert.equal(errEvents.length, 1);
    assert.equal(h.spawns.get('fg_err')?.status, 'failed');
    assert.partialDeepStrictEqual(h.spawns.get('fg_err')?.stretches.at(-1), {
      state: 'ended',
      endedAt: 1_000,
    });
  });

  test('remote_agent and in_process_teammate task_started frames create subagent spawns', () => {
    const work = new ClaudeBackgroundWork();
    for (const [taskType, id] of [
      ['remote_agent', 'toolu_remote'],
      ['in_process_teammate', 'toolu_teammate'],
    ] as const) {
      const events = work.onFrame(
        frame({
          type: 'system',
          subtype: 'task_started',
          task_id: `task_${id}`,
          tool_use_id: id,
          task_type: taskType,
          description: `Spawn ${taskType}`,
        }),
        () => null,
        100,
      );
      assert.equal(events.length, 1);
      assert.equal(events[0]?._tag, 'SpawnUpserted');
      if (events[0]?._tag === 'SpawnUpserted') {
        assert.equal(events[0].spawn.kind, 'subagent');
        assert.equal(events[0].spawn.id, id);
      }
    }
  });

  test('SendMessage revival reuses and revives the original spawn instead of creating a duplicate', () => {
    const h = harness();
    h.frame(
      assistant([
        toolUse('toolu_agent_1', 'Agent', {
          description: 'Research auth',
          run_in_background: true,
        }),
      ]),
    );
    h.intercepted({
      ...spawnOf('toolu_agent_1', 'subagent'),
      title: 'Research auth',
    });
    h.frame(taskStarted('a_sub', 'toolu_agent_1', 'local_agent'));
    h.frame(
      userResult(
        [toolResult('toolu_agent_1', 'Async agent launched successfully.\nagentId: a_sub')],
        { status: 'async_launched', isAsync: true, agentId: 'a_sub' },
      ),
    );
    h.frame(
      frame({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a_sub',
        tool_use_id: 'toolu_agent_1',
        status: 'completed',
        summary: 'Turn 1 complete',
      }),
    );

    assert.equal(h.spawns.size, 1);
    assert.equal(h.spawns.get('toolu_agent_1')?.status, 'completed');
    assert.partialDeepStrictEqual(h.spawns.get('toolu_agent_1')?.stretches.at(-1), {
      state: 'ended',
      endedAt: 1_000,
    });

    // Turn 2: SendMessage resumes the same subagent task_id with a new tool_use_id.
    h.frame(assistant([toolUse('toolu_send_2', 'SendMessage', { to: 'a_sub', message: 'More' })]));
    const revived = h.frame(taskStarted('a_sub', 'toolu_send_2', 'local_agent'));

    assert.equal(revived.length, 1);
    assert.equal(revived[0]?._tag, 'SpawnUpserted');
    assert.equal(h.spawns.size, 1);
    assert.equal(h.spawns.has('toolu_send_2'), false);
    assert.equal(h.spawns.get('toolu_agent_1')?.status, 'running');
    assert.equal(h.spawns.get('toolu_agent_1')?.stretches.at(-1)?.state, 'running');
    assert.equal(h.work.taskIdForSpawn('toolu_agent_1'), 'a_sub');

    h.frame(
      userResult([toolResult('toolu_send_2', '{"success":true,"resumedAgentId":"a_sub"}')], {
        success: true,
        resumedAgentId: 'a_sub',
      }),
    );
    assert.equal(h.spawns.get('toolu_agent_1')?.status, 'running');

    // Turn 2 completion notification carries SendMessage's tool_use_id, but settles the original spawn.
    const settled = h.work.onFrame(
      frame({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a_sub',
        tool_use_id: 'toolu_send_2',
        status: 'completed',
        summary: 'Turn 2 complete',
      }),
      () => null,
      2_000,
    );
    assert.equal(settled.length, 1);
    assert.equal(settled[0]?._tag, 'SpawnUpserted');
    if (settled[0]?._tag === 'SpawnUpserted') {
      assert.equal(settled[0].spawn.id, 'toolu_agent_1');
      assert.equal(settled[0].spawn.status, 'completed');
      assert.partialDeepStrictEqual(settled[0].spawn.stretches.at(-1), {
        state: 'ended',
        endedAt: 2_000,
      });
    }
    assert.equal(h.spawns.size, 1);
  });

  test('hydrated task bindings from attach/rewind route Turn 2 revival and settlement to the original spawn', () => {
    const work = new ClaudeBackgroundWork();
    work.register({
      ...spawnOf('toolu_agent_1', 'subagent'),
      title: 'Restored worker',
      status: 'completed',
      stretches: [{ state: 'ended', startedAt: 0, endedAt: 500 }],
    });
    work.hydrateTaskBindings(new Map([['a_sub', 'toolu_agent_1']]));
    assert.equal(work.taskIdForSpawn('toolu_agent_1'), 'a_sub');

    const revived = work.onFrame(
      taskStarted('a_sub', 'toolu_send_2', 'local_agent'),
      () => null,
      1_500,
    );
    assert.equal(revived.length, 1);
    assert.equal(revived[0]?._tag, 'SpawnUpserted');
    if (revived[0]?._tag === 'SpawnUpserted') {
      assert.equal(revived[0].spawn.id, 'toolu_agent_1');
      assert.equal(revived[0].spawn.status, 'running');
      assert.equal(revived[0].spawn.stretches.at(-1)?.state, 'running');
    }

    const failed = work.onFrame(
      frame({
        type: 'system',
        subtype: 'task_notification',
        task_id: 'a_sub',
        tool_use_id: 'toolu_send_2',
        status: 'failed',
        summary: 'Turn 2 failed',
      }),
      () => null,
      2_500,
    );
    assert.equal(failed.length, 1);
    assert.equal(failed[0]?._tag, 'SpawnUpserted');
    if (failed[0]?._tag === 'SpawnUpserted') {
      assert.equal(failed[0].spawn.id, 'toolu_agent_1');
      assert.equal(failed[0].spawn.status, 'failed');
      assert.partialDeepStrictEqual(failed[0].spawn.stretches.at(-1), {
        state: 'ended',
        endedAt: 2_500,
      });
    }
  });

  test('resumedAgentId and revivedAgentId tool_results are treated as async launches', () => {
    const h = harness();
    h.intercepted(spawnOf('agent_resumed', 'subagent'));
    h.intercepted(spawnOf('agent_revived', 'subagent'));

    h.frame(
      userResult([toolResult('agent_resumed', 'Resumed')], {
        resumedAgentId: 'a_1',
      }),
    );
    h.frame(
      userResult([toolResult('agent_revived', 'Revived')], {
        revivedAgentId: 'a_2',
      }),
    );

    assert.equal(h.spawns.get('agent_resumed')?.status, 'running');
    assert.equal(h.spawns.get('agent_revived')?.status, 'running');
  });
});

describe('live job times', () => {
  const hour = 3_600_000;
  const updated = (taskId: string, patch: Readonly<Record<string, unknown>>) =>
    frame({ type: 'system', subtype: 'task_updated', task_id: taskId, patch });
  const ended = (taskId: string, extra: Readonly<Record<string, unknown>> = {}) =>
    frame({
      type: 'system',
      subtype: 'task_notification',
      task_id: taskId,
      status: 'completed',
      summary: 'Task finished',
      output_file: '/tmp/t.output',
      ...extra,
    });
  const ran = (
    kind: 'local_agent' | 'local_bash',
    ...frames: ReadonlyArray<[number, SDKMessage]>
  ) => {
    const work = new ClaudeBackgroundWork();
    let spawn: SpawnRecord | undefined;
    for (const [at, value] of [[1_000, taskStarted('t', 'call', kind)] as const, ...frames]) {
      for (const event of work.onFrame(value, () => null, at)) {
        if (event._tag === 'SpawnUpserted') spawn = event.spawn;
      }
    }
    return spawn?.stretches;
  };
  const stretch = (endedAt: number) => [{ state: 'ended', startedAt: 1_000, endedAt }];

  test("end at Claude's recorded end, else its duration, else when the notice arrives", () => {
    const usage = { total_tokens: 1, tool_uses: 1, duration_ms: 60_000 };
    for (const kind of ['local_agent', 'local_bash'] as const) {
      const recorded = updated('t', { status: 'completed', end_time: 51_000 });
      assert.deepEqual(ran(kind, [hour, recorded], [hour, ended('t', { usage })]), stretch(51_000));
      assert.deepEqual(ran(kind, [hour, ended('t', { usage })]), stretch(61_000));
      assert.deepEqual(ran(kind, [hour, ended('t')]), stretch(hour));
    }
  });

  test('an end recorded for an earlier stretch does not end a later one', () => {
    const frames: ReadonlyArray<[number, SDKMessage]> = [
      [5_000, updated('t', { end_time: 5_000 })],
      [5_000, ended('t')],
      [6_000, updated('t', { end_time: 5_000 })],
      [hour, taskStarted('t', 'send', 'local_agent')],
      [hour + 9_000, ended('t')],
    ];
    assert.deepEqual(ran('local_agent', ...frames), [
      ...stretch(5_000),
      { state: 'ended', startedAt: hour, endedAt: hour + 9_000 },
    ]);
  });

  test('a task a worker restart orphaned ended at an unknown time', () => {
    assert.deepEqual(
      ran('local_bash', [hour, ended('t', { status: 'stopped', reason: 'worker_restart' })]),
      [{ state: 'endUnknown', startedAt: 1_000, lastSeenAt: null }],
    );
  });
});

describe("a sub-agent's model and effort, from its transcript", () => {
  const reply = (toolUseId: string, model: string) =>
    frame({
      type: 'assistant',
      parent_tool_use_id: toolUseId,
      message: { role: 'assistant', model, content: [{ type: 'text', text: 'Working.' }] },
    });
  const setup = () => {
    const runs = new Map<string, ClaudeSubagentRun>();
    const h = harness(undefined, (agentId) => runs.get(agentId) ?? null);
    const shown = (id: string) => {
      const spawn = h.spawns.get(id);
      return [spawn?.model, spawn?.effort];
    };
    return { h, runs, shown };
  };

  test('appear at the first frame after they are recorded, and are not repeated', () => {
    const { h, runs, shown } = setup();
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.frame(reply('agent_1', 'opus-x'));
    assert.deepEqual(shown('agent_1'), ['opus-x', undefined]);

    runs.set('a1', { model: 'opus-x', effort: 'high' });
    h.frame(userResult([toolResult('call_1', 'ok')], undefined, 'agent_1'));
    assert.deepEqual(shown('agent_1'), ['opus-x', 'high']);
    assert.deepEqual(h.frame(reply('agent_1', 'opus-x')), []);
  });

  test('are kept apart between sub-agents running at once', () => {
    const { h, runs, shown } = setup();
    runs.set('a1', { model: 'opus-x', effort: 'high' });
    runs.set('a2', { model: 'haiku-x', effort: 'medium' });
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.frame(taskStarted('a2', 'agent_2', 'local_agent'));
    assert.deepEqual(shown('agent_1'), ['opus-x', 'high']);
    assert.deepEqual(shown('agent_2'), ['haiku-x', 'medium']);
  });

  test('are read when it finishes, in the background or the foreground', () => {
    const { h, runs, shown } = setup();
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.intercepted(spawnOf('agent_2', 'subagent'));
    runs.set('a1', { model: 'opus-x', effort: 'high' });
    runs.set('a2', { model: 'haiku-x', effort: 'medium' });
    h.frame(notification('a1'));
    h.frame(userResult([toolResult('agent_2', 'Report.')], { status: 'completed', agentId: 'a2' }));
    assert.deepEqual(shown('agent_1'), ['opus-x', 'high']);
    assert.deepEqual(shown('agent_2'), ['haiku-x', 'medium']);
    assert.equal(h.spawns.get('agent_1')?.status, 'completed');
    assert.equal(h.spawns.get('agent_2')?.status, 'completed');
  });

  test('follow a resumed sub-agent onto another model, dropping an effort it no longer has', () => {
    const { h, runs, shown } = setup();
    runs.set('a1', { model: 'opus-x', effort: 'high' });
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.frame(notification('a1'));
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    runs.set('a1', { model: 'haiku-x', effort: null });
    h.frame(reply('agent_1', 'haiku-x'));
    assert.deepEqual(shown('agent_1'), ['haiku-x', undefined]);
  });

  test('a transcript behind the frames neither restores the old model nor lends its effort', () => {
    const { h, runs, shown } = setup();
    runs.set('a1', { model: 'opus-x', effort: 'high' });
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.frame(notification('a1'));
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));

    assert.equal(h.frame(reply('agent_1', 'haiku-x')).length, 1);
    assert.deepEqual(shown('agent_1'), ['haiku-x', undefined]);
    h.frame(userResult([toolResult('call_1', 'ok')], undefined, 'agent_1'));
    assert.deepEqual(shown('agent_1'), ['haiku-x', undefined]);

    runs.set('a1', { model: 'haiku-x', effort: 'medium' });
    assert.equal(h.frame(notification('a1')).length, 1);
    assert.deepEqual(shown('agent_1'), ['haiku-x', 'medium']);
    assert.equal(h.spawns.get('agent_1')?.status, 'completed');
  });

  test('is not read for partial messages', () => {
    let reads = 0;
    const h = harness(undefined, () => {
      reads += 1;
      return null;
    });
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    const before = reads;
    h.frame(frame({ type: 'stream_event', parent_tool_use_id: 'agent_1', event: {} }));
    assert.equal(reads, before);
  });

  test('a synthetic reply does not replace the model', () => {
    const { h, shown } = setup();
    h.frame(taskStarted('a1', 'agent_1', 'local_agent'));
    h.frame(reply('agent_1', 'opus-x'));
    h.frame(reply('agent_1', '<synthetic>'));
    assert.deepEqual(shown('agent_1'), ['opus-x', undefined]);
  });
});
