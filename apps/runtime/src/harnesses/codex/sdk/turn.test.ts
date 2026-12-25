import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  agentMessage,
  command,
  itemCompleted,
  itemStarted,
  main,
  rateLimits,
  reasoning,
  spawn,
  status,
  subagentStarted,
  turnCompleted,
  turnStarted,
  userMessage,
} from './frames-testing.js';
import { itemOf, type Item, type Notification } from './protocol.js';
import { historyWithSpawns } from './transcript.js';
import { initialTurnState, step, type TrackerOutput } from './turn.js';

/** Runs notifications through the tracker from a fresh state, collecting every output. */
const run = (notifications: ReadonlyArray<Notification>) => {
  let state = initialTurnState(main);
  const outputs: Array<TrackerOutput> = [];
  for (const notification of notifications) {
    const [next, out] = step(state, notification);
    state = next;
    outputs.push(...out);
  }
  return { state, outputs };
};

const tags = (outputs: ReadonlyArray<TrackerOutput>) =>
  outputs.map((output) => (output._tag === 'Entry' ? `Entry:${output.entry._tag}` : output._tag));

/** The entries' tags, top-level ones bare and nested ones as `parent/tag`. */
const entryTags = (outputs: ReadonlyArray<TrackerOutput>) =>
  outputs.flatMap((output) =>
    output._tag === 'Entry'
      ? [
          output.entry.parentToolUseId === null
            ? output.entry._tag
            : `${output.entry.parentToolUseId}/${output.entry._tag}`,
        ]
      : [],
  );

describe('step', () => {
  it('reports a main-thread user message with a client ID as consumed, once', () => {
    const { outputs } = run([
      itemStarted(userMessage('m1')),
      itemCompleted(userMessage('m1')),
      itemStarted(userMessage(null)),
      itemStarted(userMessage('m2'), 'thread-child'),
    ]);
    assert.deepEqual(outputs, [{ _tag: 'Consumed', ids: ['m1'] }]);
  });

  it('marks live reasoning when it starts, never when it completes, and maps what follows', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(reasoning()),
      itemCompleted(reasoning()),
      itemCompleted(agentMessage('Done.')),
    ]);
    assert.deepEqual(outputs, [
      {
        _tag: 'Entry',
        entry: { _tag: 'thinking', parentToolUseId: null, summary: 'Invented summary.' },
      },
      { _tag: 'Entry', entry: { _tag: 'text', parentToolUseId: null, text: 'Done.' } },
    ]);
  });

  it('marks a stretch split into several reasoning items once', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(reasoning('r1')),
      itemCompleted(reasoning('r1')),
      itemStarted(reasoning('r2')),
      itemCompleted(reasoning('r2')),
      itemStarted(command('cmd-1')),
      itemCompleted(command('cmd-1')),
      itemStarted(reasoning('r3')),
      itemCompleted(reasoning('r3')),
      itemCompleted(agentMessage('Done.')),
    ]);
    assert.deepEqual(entryTags(outputs), [
      'thinking',
      'toolCall',
      'toolResult',
      'thinking',
      'text',
    ]);
  });

  it("keeps each thread's stretch apart, nests subagent thinking, and ends it with the thread's turn", () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(spawn('spawn-1', ['thread-child'], 'inProgress')),
      itemStarted(reasoning('r-main')),
      turnStarted('thread-child'),
      itemStarted(reasoning('r-child'), 'thread-child'),
      // The child's text ends only the child's stretch.
      itemCompleted(agentMessage('Child done.', 'a-child'), 'thread-child'),
      itemStarted(reasoning('r-main-2')),
      itemStarted(reasoning('r-child-2'), 'thread-child'),
      // A child turn completes with no entry, yet a later turn's reasoning is a new stretch.
      turnCompleted('thread-child'),
      turnStarted('thread-child'),
      itemStarted(reasoning('r-child-3'), 'thread-child'),
    ]);
    assert.deepEqual(entryTags(outputs), [
      'toolCall',
      'thinking',
      'spawn-1/thinking',
      'spawn-1/text',
      'spawn-1/thinking',
      'spawn-1/thinking',
    ]);
  });

  it('settles on turn completion after idle, in either order, and not before', () => {
    const idleFirst = run([
      turnStarted(),
      status('active'),
      itemCompleted(agentMessage('Done.')),
      status('idle'),
      turnCompleted(),
    ]);
    assert.deepEqual(tags(idleFirst.outputs), [
      'Entry:text',
      'Entry:turnEnd',
      'MainTurnCompleted',
      'Settled',
    ]);
    const completedFirst = run([turnStarted(), status('active'), turnCompleted(), status('idle')]);
    assert.deepEqual(tags(completedFirst.outputs), [
      'Entry:turnEnd',
      'MainTurnCompleted',
      'Settled',
    ]);
    const stillActive = run([turnStarted(), status('active'), turnCompleted()]);
    assert.ok(!tags(stillActive.outputs).includes('Settled'));
  });

  it('settles after a failed turn that leaves the thread in systemError', () => {
    const { outputs } = run([
      turnStarted(),
      status('active'),
      status('systemError'),
      turnCompleted(main, 'failed', { httpConnectionFailed: { httpStatusCode: 401 } }),
    ]);
    assert.deepEqual(outputs.slice(0, 1), [
      {
        _tag: 'Entry',
        entry: {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'error',
          message: 'httpConnectionFailed',
        },
      },
    ]);
    assert.deepEqual(tags(outputs), ['Entry:turnEnd', 'MainTurnCompleted', 'Settled']);
  });

  it('waits for a busy subagent that outlives the main turn', () => {
    const { outputs } = run([
      turnStarted(),
      status('active'),
      itemStarted(spawn('call-spawn', ['thread-child'], 'inProgress')),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      status('idle'),
      turnCompleted(),
      turnStarted('thread-child'),
      itemCompleted(agentMessage('Found it.', 'item-child'), 'thread-child'),
      turnCompleted('thread-child'),
    ]);
    assert.deepEqual(tags(outputs), [
      'Entry:toolCall',
      'SpawnUpserted',
      'Entry:toolResult',
      'Entry:turnEnd',
      'MainTurnCompleted',
      'Entry:text',
      'SpawnUpserted',
      'Settled',
    ]);
    assert.deepEqual(outputs[5], {
      _tag: 'Entry',
      entry: { _tag: 'text', parentToolUseId: 'call-spawn', text: 'Found it.' },
    });
    assert.equal(outputs[6]?._tag === 'SpawnUpserted' && outputs[6].spawn.status, 'completed');
  });

  it('treats a started subAgentActivity as the spawn: busy, and nesting under it', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(subagentStarted('call-start', 'thread-child')),
      itemCompleted(subagentStarted('call-start', 'thread-child')),
      status('idle'),
      turnCompleted(),
      turnStarted('thread-child'),
      itemCompleted(agentMessage('pong', 'item-child'), 'thread-child'),
      itemCompleted({
        type: 'subAgentActivity',
        id: 'done',
        kind: 'completed',
        agentThreadId: 'thread-child',
        agentPath: '/root/explorer',
      }),
      turnCompleted('thread-child'),
    ]);
    assert.deepEqual(tags(outputs), [
      'Entry:toolCall',
      'SpawnUpserted',
      'Entry:toolResult',
      'Entry:turnEnd',
      'MainTurnCompleted',
      'Entry:text',
      'SpawnUpserted',
      'Settled',
    ]);
    assert.deepEqual(outputs[5], {
      _tag: 'Entry',
      entry: { _tag: 'text', parentToolUseId: 'call-start', text: 'pong' },
    });
  });

  it('does not mark a subagent busy at its spawn when its turn already completed', () => {
    const { outputs, state } = run([
      turnStarted(),
      turnStarted('thread-child'),
      turnCompleted('thread-child'),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      status('idle'),
      turnCompleted(),
    ]);
    assert.equal(state.subagents.get('thread-child'), false);
    assert.equal(tags(outputs).at(-1), 'Settled');
  });

  it('marks a spawned subagent busy until its turn frames say otherwise', () => {
    const { outputs } = run([
      turnStarted(),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      status('idle'),
      turnCompleted(),
    ]);
    assert.ok(!tags(outputs).includes('Settled'));
  });

  it("nests a subagent's entries under its own thread ID until its spawn call is known", () => {
    const { outputs } = run([
      turnStarted(),
      turnStarted('thread-child'),
      itemCompleted(agentMessage('Early.', 'item-early'), 'thread-child'),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      itemCompleted(agentMessage('Later.', 'item-later'), 'thread-child'),
    ]);
    const texts = outputs.flatMap((output) =>
      output._tag === 'Entry' && output.entry._tag === 'text' ? [output.entry] : [],
    );
    assert.deepEqual(texts, [
      { _tag: 'text', parentToolUseId: 'thread-child', text: 'Early.' },
      { _tag: 'text', parentToolUseId: 'call-spawn', text: 'Later.' },
    ]);
  });

  it('settles again after a late entry arrives once settled', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(command('cmd-bg', { status: 'inProgress' })),
      status('idle'),
      turnCompleted(),
      itemCompleted(command('cmd-bg', { output: 'done' })),
      status('idle'),
    ]);
    assert.deepEqual(tags(outputs), [
      'Entry:toolCall',
      'SpawnUpserted',
      'Entry:turnEnd',
      'MainTurnCompleted',
      'BackgroundTasks',
      'Settled',
      'SpawnUpserted',
      'Entry:toolResult',
      'BackgroundTasks',
      'Settled',
    ]);
  });

  it('starts over on the next main turn', () => {
    const { outputs } = run([
      turnStarted(),
      status('idle'),
      turnCompleted(),
      turnStarted(),
      status('active'),
      status('idle'),
    ]);
    assert.deepEqual(tags(outputs), ['Entry:turnEnd', 'MainTurnCompleted', 'Settled']);
  });

  it('records outcomes uninterpreted, with resetsAt only on a usage limit with a full window', () => {
    const outcome = (notifications: ReadonlyArray<Notification>) =>
      run(notifications).outputs.find(
        (output) => output._tag === 'Entry' && output.entry._tag === 'turnEnd',
      );
    assert.deepEqual(outcome([turnStarted(), turnCompleted(main, 'interrupted')]), {
      _tag: 'Entry',
      entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
    });
    assert.deepEqual(
      outcome([
        turnStarted(),
        rateLimits(100, 100),
        turnCompleted(main, 'failed', 'usageLimitExceeded'),
      ]),
      {
        _tag: 'Entry',
        entry: {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'usage_limit',
          resetsAt: 1_900_000_000,
        },
      },
    );
    assert.deepEqual(
      outcome([
        turnStarted(),
        rateLimits(100, 40),
        turnCompleted(main, 'failed', 'usageLimitExceeded'),
      ]),
      {
        _tag: 'Entry',
        entry: {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'usage_limit',
          resetsAt: 1_800_000_000,
        },
      },
    );
    assert.deepEqual(
      outcome([
        turnStarted(),
        rateLimits(90, 40),
        turnCompleted(main, 'failed', 'usageLimitExceeded'),
      ]),
      {
        _tag: 'Entry',
        entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'usage_limit' },
      },
    );
    assert.deepEqual(
      outcome([
        turnStarted(),
        rateLimits(100, 100),
        turnCompleted(main, 'failed', 'serverOverloaded'),
      ]),
      {
        _tag: 'Entry',
        entry: {
          _tag: 'turnEnd',
          parentToolUseId: null,
          outcome: 'error',
          message: 'serverOverloaded',
        },
      },
    );
    assert.deepEqual(outcome([turnStarted(), turnCompleted(main, 'failed', null)]), {
      _tag: 'Entry',
      entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'error' },
    });
  });

  it('gives a subagent turn no turnEnd, and ignores unknown or malformed notifications', () => {
    const { outputs } = run([
      turnStarted('thread-child'),
      turnCompleted('thread-child', 'failed', 'other'),
      { method: 'thread/tokenUsage/updated', params: { threadId: main } },
      { method: 'item/completed', params: { threadId: main } },
    ]);
    assert.deepEqual(outputs, []);
  });

  it('produces identical per-(threadId, turnId) subagent spawn keys live and in historyWithSpawns across multiple turns and nested threads', () => {
    const s1 = spawn('call-1', ['thread-child-1']);
    const s2 = spawn('call-2', ['thread-child-2']);
    const sNested = spawn('call-nested', ['thread-grandchild']);
    const s3 = spawn('call-3', ['thread-child-3']);

    // Run live frames across turn-0 (two main spawns + one nested spawn) and a fresh reconnect for turn-1
    const liveTurn0 = run([
      {
        method: 'turn/started',
        params: { threadId: main, turn: { id: 'turn-0', status: 'inProgress', error: null } },
      },
      {
        method: 'item/started',
        params: { threadId: main, turnId: 'turn-0', item: { ...s1, status: 'inProgress' } },
      },
      { method: 'item/completed', params: { threadId: main, turnId: 'turn-0', item: s1 } },
      {
        method: 'turn/started',
        params: {
          threadId: 'thread-child-1',
          turn: { id: 'child-turn-0', status: 'inProgress', error: null },
        },
      },
      {
        method: 'item/started',
        params: {
          threadId: 'thread-child-1',
          turnId: 'child-turn-0',
          item: { ...sNested, status: 'inProgress' },
        },
      },
      {
        method: 'item/completed',
        params: { threadId: 'thread-child-1', turnId: 'child-turn-0', item: sNested },
      },
      {
        method: 'item/started',
        params: { threadId: main, turnId: 'turn-0', item: { ...s2, status: 'inProgress' } },
      },
      { method: 'item/completed', params: { threadId: main, turnId: 'turn-0', item: s2 } },
    ]);
    // Simulate a reconnect (fresh initialTurnState) before turn-1
    const liveTurn1 = run([
      {
        method: 'turn/started',
        params: { threadId: main, turn: { id: 'turn-1', status: 'inProgress', error: null } },
      },
      {
        method: 'item/started',
        params: { threadId: main, turnId: 'turn-1', item: { ...s3, status: 'inProgress' } },
      },
      { method: 'item/completed', params: { threadId: main, turnId: 'turn-1', item: s3 } },
    ]);

    const liveKeys = new Set<string>();
    for (const out of [...liveTurn0.outputs, ...liveTurn1.outputs]) {
      if (out._tag === 'SpawnUpserted') {
        liveKeys.add(out.spawn.id);
      }
    }

    const toItem = (raw: unknown): Item => {
      const decoded = itemOf(raw);
      assert.ok(decoded !== undefined);
      return decoded;
    };
    const threads = new Map<string, ReadonlyArray<Item>>([
      [main, [toItem(s1), toItem(s2), toItem(s3)]],
      ['thread-child-1', [toItem(sNested)]],
      ['thread-child-2', []],
      ['thread-child-3', []],
      ['thread-grandchild', []],
    ]);
    const turnIdsByItemId = new Map<string, string>([
      ['call-1', 'turn-0'],
      ['call-2', 'turn-0'],
      ['call-nested', 'child-turn-0'],
      ['call-3', 'turn-1'],
    ]);
    const { spawns: historySpawns } = historyWithSpawns(main, threads, turnIdsByItemId);
    const historyKeys = new Set(historySpawns.map((s) => s.id));

    assert.deepEqual([...liveKeys].sort(), [...historyKeys].sort());
    assert.deepEqual([...historyKeys].sort(), [
      'codex:thread-child-1:child-turn-0:0',
      `codex:${main}:turn-0:0`,
      `codex:${main}:turn-0:1`,
      `codex:${main}:turn-1:0`,
    ]);
  });

  it('keeps multi-child collabAgentToolCall running until the last child finishes and propagates child failure', () => {
    const multi = spawn('call-multi', ['thread-c1', 'thread-c2'], 'inProgress');
    const mid = run([
      turnStarted(),
      itemStarted(multi),
      itemCompleted({ ...multi, status: 'completed' }),
      turnStarted('thread-c1'),
      turnStarted('thread-c2'),
      turnCompleted('thread-c1', 'failed'),
    ]);
    const midSpawns = mid.outputs.filter((o) => o._tag === 'SpawnUpserted').map((o) => o.spawn);
    assert.equal(midSpawns.length, 1);
    assert.equal(midSpawns[0]?.status, 'running');
    assert.equal(mid.state.subagents.get('thread-c2'), true);

    const [, afterSecond] = step(mid.state, turnCompleted('thread-c2', 'completed'));
    const finalSpawn = afterSecond.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(finalSpawn?._tag, 'SpawnUpserted');
    assert.equal(finalSpawn?._tag === 'SpawnUpserted' && finalSpawn.spawn.status, 'failed');
  });

  it('binds late receiverThreadIds and re-emits SpawnUpserted on metadata update at item/completed', () => {
    const started = {
      type: 'collabAgentToolCall',
      id: 'call-late',
      tool: 'spawnAgent',
      status: 'inProgress',
      senderThreadId: main,
      receiverThreadIds: [],
      prompt: null,
      model: null,
      reasoningEffort: null,
      agentsStates: {},
    };
    const completed = {
      ...started,
      status: 'completed',
      receiverThreadIds: ['thread-late-1', 'thread-late-2'],
      prompt: 'Audit auth.',
      model: 'gpt-5-codex',
      reasoningEffort: 'high',
    };
    const { state, outputs } = run([
      turnStarted(),
      itemStarted(started),
      itemCompleted(completed),
      turnStarted('thread-late-1'),
      itemCompleted(agentMessage('From child 1.', 'm-c1'), 'thread-late-1'),
    ]);
    const spawns = outputs.filter((o) => o._tag === 'SpawnUpserted').map((o) => o.spawn);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[0]?.status, 'running');
    assert.equal(spawns[1]?.status, 'running');
    assert.equal(spawns[1]?.model, 'gpt-5-codex');
    assert.equal(spawns[1]?.effort, 'high');
    assert.equal(spawns[1]?.prompt, 'Audit auth.');
    assert.equal(state.spawnedBy.get('thread-late-1'), 'call-late');
    assert.equal(state.spawnedBy.get('thread-late-2'), 'call-late');
    const childMsg = outputs.find((o) => o._tag === 'Entry' && o.entry._tag === 'text');
    assert.equal(childMsg?._tag === 'Entry' && childMsg.entry.parentToolUseId, 'call-late');
  });

  it('handles subAgentActivity interrupted and preserves model/effort metadata', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted({
        type: 'subAgentActivity',
        id: 'call-sa',
        kind: 'started',
        agentThreadId: 'thread-sa',
        agentPath: '/root/reviewer',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
      }),
      itemCompleted({
        type: 'subAgentActivity',
        id: 'call-sa-stop',
        kind: 'interrupted',
        agentThreadId: 'thread-sa',
        agentPath: '/root/reviewer',
      }),
    ]);
    const spawns = outputs.filter((o) => o._tag === 'SpawnUpserted').map((o) => o.spawn);
    assert.equal(spawns.length, 2);
    assert.equal(spawns[0]?.title, 'reviewer');
    assert.equal(spawns[0]?.model, 'gpt-5-codex');
    assert.equal(spawns[0]?.effort, 'high');
    assert.equal(spawns[0]?.status, 'running');
    assert.equal(spawns[1]?.status, 'failed');
  });

  it('deduplicates initial child prompt against spawn.prompt while preserving follow-up prompts', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(spawn('call-prompt', ['thread-child'], 'inProgress')),
      itemCompleted(spawn('call-prompt', ['thread-child'], 'completed')),
      turnStarted('thread-child'),
      itemCompleted(userMessage(null, 'Explore.', 'u-initial'), 'thread-child'),
      itemCompleted(userMessage(null, 'Now check edge cases.', 'u-followup'), 'thread-child'),
    ]);
    const prompts = outputs.flatMap((o) =>
      o._tag === 'Entry' && o.entry._tag === 'prompt' ? [o.entry] : [],
    );
    assert.deepEqual(prompts, [
      {
        _tag: 'prompt',
        parentToolUseId: 'call-prompt',
        text: 'Now check edge cases.',
        isMeta: false,
      },
    ]);
  });

  it('emits reasoning summary from item/completed when item/started had an empty summary', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted({ type: 'reasoning', id: 'r-late', summary: [], content: [] }),
      itemCompleted({
        type: 'reasoning',
        id: 'r-late',
        summary: ['Checking auth handlers.'],
        content: [],
      }),
    ]);
    const thinking = outputs.flatMap((o) =>
      o._tag === 'Entry' && o.entry._tag === 'thinking' ? [o.entry] : [],
    );
    assert.deepEqual(thinking, [
      { _tag: 'thinking', parentToolUseId: null, summary: '' },
      { _tag: 'thinking', parentToolUseId: null, summary: 'Checking auth handlers.' },
    ]);
  });

  it('does not overwrite a failed child status when spawnAgent item/completed arrives after child turn/completed', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(spawn('call-late', ['thread-child'], 'inProgress')),
      turnStarted('thread-child'),
      turnCompleted('thread-child', 'failed'),
      itemCompleted(spawn('call-late', ['thread-child'], 'completed')),
    ]);
    const statuses = outputs.flatMap((o) => (o._tag === 'SpawnUpserted' ? [o.spawn.status] : []));
    assert.deepEqual(statuses, ['running', 'failed']);
  });

  it('does not promote foreground or parallel foreground commands as background shells', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(command('cmd-1', { command: "/bin/zsh -lc 'ls'", status: 'inProgress' })),
      itemStarted(command('cmd-2', { command: "/bin/zsh -lc 'pwd'", status: 'inProgress' })),
      itemCompleted(command('cmd-1', { command: "/bin/zsh -lc 'ls'", output: 'a\n' })),
      itemCompleted(command('cmd-2', { command: "/bin/zsh -lc 'pwd'", output: '/tmp\n' })),
      itemCompleted(agentMessage('Done.')),
      status('idle'),
      turnCompleted(),
    ]);
    assert.equal(
      outputs.some((o) => o._tag === 'SpawnUpserted' || o._tag === 'BackgroundTasks'),
      false,
    );
  });

  it('promotes open commands on agent progression, streams SpawnOutputDelta, and settles on completion', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(command('cmd-bg', { command: "/bin/zsh -lc 'pnpm test'", status: 'inProgress' })),
      {
        method: 'item/commandExecution/outputDelta',
        params: { threadId: main, itemId: 'cmd-bg', delta: 'building...\n' },
      },
      {
        method: 'item/agentMessage/delta',
        params: { threadId: main, delta: 'Running in background.' },
      },
      itemCompleted(agentMessage('Running in background.')),
      status('idle'),
      turnCompleted(),
      {
        method: 'item/commandExecution/outputDelta',
        params: { threadId: main, itemId: 'cmd-bg', delta: 'FAIL test\n' },
      },
      itemCompleted(
        command('cmd-bg', {
          command: "/bin/zsh -lc 'pnpm test'",
          status: 'failed',
          exitCode: 1,
          output: 'building...\nFAIL test\n',
        }),
      ),
    ]);
    const spawns = outputs.flatMap((o) => (o._tag === 'SpawnUpserted' ? [o.spawn] : []));
    assert.equal(spawns.length, 2);
    assert.equal(spawns[0]?.id, 'cmd-bg');
    assert.equal(spawns[0]?.toolUseId, 'cmd-bg');
    assert.equal(spawns[0]?.kind, 'shell');
    assert.equal(spawns[0]?.status, 'running');
    assert.equal(spawns[0]?.command, 'pnpm test');
    assert.equal(spawns[0]?.outputTail, 'building...\n');
    assert.equal(spawns[1]?.status, 'failed');
    assert.equal(spawns[1]?.stretches.at(-1)?.state, 'ended');
    assert.equal(spawns[1]?.outputTail, 'building...\nFAIL test\n');

    const spawnDeltas = outputs.flatMap((o) => (o._tag === 'SpawnOutputDelta' ? [o] : []));
    assert.deepEqual(spawnDeltas, [
      { _tag: 'SpawnOutputDelta', spawnId: 'cmd-bg', delta: 'FAIL test\n' },
    ]);

    const bgEvents = outputs.flatMap((o) => (o._tag === 'BackgroundTasks' ? [o] : []));
    assert.deepEqual(bgEvents, [
      { _tag: 'BackgroundTasks', count: 1, byKind: { shell: 1 } },
      { _tag: 'BackgroundTasks', count: 0 },
    ]);
  });

  it('promotes an open command immediately on terminalInteraction before agentMessage', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(
        command('cmd-poll', { command: "/bin/zsh -lc 'pnpm dev'", status: 'inProgress' }),
      ),
      {
        method: 'item/commandExecution/terminalInteraction',
        params: { threadId: main, itemId: 'cmd-poll', processId: '85287', stdin: '' },
      },
    ]);
    const spawns = outputs.flatMap((o) => (o._tag === 'SpawnUpserted' ? [o.spawn] : []));
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]?.id, 'cmd-poll');
    assert.equal(spawns[0]?.kind, 'shell');
    assert.equal(spawns[0]?.status, 'running');
  });

  it('scopes promotion by threadId so subagent messages do not promote main-thread foreground commands', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(spawn('call-sub', ['thread-child'], 'inProgress')),
      itemCompleted(spawn('call-sub', ['thread-child'])),
      itemStarted(
        command('cmd-main', { command: "/bin/zsh -lc 'git status'", status: 'inProgress' }),
      ),
      turnStarted('thread-child'),
      itemCompleted(agentMessage('Child speaking.', 'msg-child'), 'thread-child'),
      turnCompleted('thread-child'),
      itemCompleted(command('cmd-main', { command: "/bin/zsh -lc 'git status'", output: 'clean' })),
      itemCompleted(agentMessage('All done.')),
      status('idle'),
      turnCompleted(),
    ]);
    const shellSpawns = outputs.flatMap((o) =>
      o._tag === 'SpawnUpserted' && o.spawn.kind === 'shell' ? [o.spawn] : [],
    );
    assert.equal(shellSpawns.length, 0);
  });

  it('does not promote an open foreground command when a turn is interrupted, while keeping already-promoted shells', () => {
    const { outputs } = run([
      turnStarted(),
      itemStarted(command('cmd-bg', { command: "/bin/zsh -lc 'pnpm test'", status: 'inProgress' })),
      itemCompleted(agentMessage('Backgrounded.')),
      status('idle'),
      turnCompleted(),
      // Next turn starts a foreground command and gets interrupted
      turnStarted(),
      itemStarted(
        command('cmd-abort', { command: "/bin/zsh -lc 'sleep 60'", status: 'inProgress' }),
      ),
      status('idle'),
      turnCompleted(main, 'interrupted'),
      // Original background shell completes later
      itemCompleted(command('cmd-bg', { command: "/bin/zsh -lc 'pnpm test'", output: 'ok' })),
    ]);
    const shellSpawns = outputs.flatMap((o) =>
      o._tag === 'SpawnUpserted' && o.spawn.kind === 'shell' ? [o.spawn] : [],
    );
    assert.deepEqual(
      shellSpawns.map((s) => `${s.id}:${s.status}`),
      ['cmd-bg:running', 'cmd-bg:completed'],
    );
  });

  it('revives a completed subagent on a subsequent TurnStarted and settles on both completed and failed', () => {
    const turn1 = run([
      turnStarted(),
      itemStarted(spawn('call-spawn', ['thread-child'], 'inProgress')),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      turnStarted('thread-child'),
      itemCompleted(agentMessage('Turn 1 reply.', 'msg-1'), 'thread-child'),
      turnCompleted('thread-child', 'completed'),
      status('idle'),
      turnCompleted(),
    ]);
    const turn1Spawns = turn1.outputs.flatMap((o) => (o._tag === 'SpawnUpserted' ? [o.spawn] : []));
    assert.deepEqual(
      turn1Spawns.map((s) => s.status),
      ['running', 'completed'],
    );
    const spawnId = turn1Spawns[0]!.id;
    assert.equal(turn1Spawns[1]!.stretches.at(-1)?.state, 'ended');

    // Turn 2: revive and complete
    const [afterRevive2, revive2Out] = step(turn1.state, turnStarted('thread-child'));
    const revived2 = revive2Out.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(revived2?._tag, 'SpawnUpserted');
    if (revived2?._tag === 'SpawnUpserted') {
      assert.equal(revived2.spawn.id, spawnId);
      assert.equal(revived2.spawn.status, 'running');
      assert.equal(revived2.spawn.stretches.at(-1)?.state, 'running');
    }
    assert.equal(afterRevive2.spawnByChildThread.get('thread-child')?.status, 'running');
    assert.equal(afterRevive2.spawnByItemId.get('call-spawn')?.status, 'running');

    const [afterMsg2, msg2Out] = step(
      afterRevive2,
      itemCompleted(agentMessage('Turn 2 reply.', 'msg-2'), 'thread-child'),
    );
    assert.deepEqual(msg2Out, [
      {
        _tag: 'Entry',
        entry: { _tag: 'text', parentToolUseId: 'call-spawn', text: 'Turn 2 reply.' },
      },
    ]);

    const [afterComplete2, complete2Out] = step(
      afterMsg2,
      turnCompleted('thread-child', 'completed'),
    );
    const settled2 = complete2Out.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(settled2?._tag, 'SpawnUpserted');
    if (settled2?._tag === 'SpawnUpserted') {
      assert.equal(settled2.spawn.id, spawnId);
      assert.equal(settled2.spawn.status, 'completed');
      assert.equal(settled2.spawn.stretches.at(-1)?.state, 'ended');
    }

    // Turn 3: revive and fail
    const [afterRevive3, revive3Out] = step(afterComplete2, turnStarted('thread-child'));
    assert.equal(
      revive3Out.some((o) => o._tag === 'SpawnUpserted' && o.spawn.status === 'running'),
      true,
    );
    const [afterFail3, fail3Out] = step(afterRevive3, turnCompleted('thread-child', 'failed'));
    const settled3 = fail3Out.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(settled3?._tag, 'SpawnUpserted');
    if (settled3?._tag === 'SpawnUpserted') {
      assert.equal(settled3.spawn.id, spawnId);
      assert.equal(settled3.spawn.status, 'failed');
      assert.equal(settled3.spawn.stretches.at(-1)?.state, 'ended');
    }

    // Turn 4: revive after failure and complete cleanly (no stale failure leak)
    const [afterRevive4] = step(afterFail3, turnStarted('thread-child'));
    const [, complete4Out] = step(afterRevive4, turnCompleted('thread-child', 'completed'));
    const settled4 = complete4Out.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(settled4?._tag, 'SpawnUpserted');
    if (settled4?._tag === 'SpawnUpserted') {
      assert.equal(settled4.spawn.status, 'completed');
    }
  });

  it('retains child mappings when collabAgentToolCall completes with no busy child so later turns revive it', () => {
    const first = run([
      turnStarted(),
      turnStarted('thread-child'),
      turnCompleted('thread-child', 'completed'),
      itemCompleted(spawn('call-spawn', ['thread-child'])),
      status('idle'),
      turnCompleted(),
    ]);
    assert.equal(first.state.spawnByChildThread.get('thread-child')?.status, 'completed');

    const [revivedState, reviveOut] = step(first.state, turnStarted('thread-child'));
    const revived = reviveOut.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(revived?._tag, 'SpawnUpserted');
    if (revived?._tag === 'SpawnUpserted') {
      assert.equal(revived.spawn.status, 'running');
      assert.equal(revived.spawn.stretches.at(-1)?.state, 'running');
    }

    const [, doneOut] = step(revivedState, turnCompleted('thread-child', 'completed'));
    const settled = doneOut.find((o) => o._tag === 'SpawnUpserted');
    assert.equal(settled?._tag, 'SpawnUpserted');
    if (settled?._tag === 'SpawnUpserted') {
      assert.equal(settled.spawn.status, 'completed');
    }
  });

  it('hydrates initialTurnState from historyWithSpawns to revive pre-existing subagents and preserve parentToolUseId', () => {
    const toItem = (raw: unknown): Item => {
      const decoded = itemOf(raw);
      assert.ok(decoded !== undefined);
      return decoded;
    };
    const threads = new Map<string, ReadonlyArray<Item>>([
      [main, [toItem(spawn('call-spawn', ['thread-child']))]],
      ['thread-child', [toItem(agentMessage('From before resume.', 'm-old'))]],
    ]);
    const turnIdsByItemId = new Map<string, string>([['call-spawn', 'turn-0']]);
    const { spawns, hydration } = historyWithSpawns(main, threads, turnIdsByItemId);
    assert.equal(spawns.length, 1);
    const expectedSpawnId = spawns[0]!.id;

    let state = initialTurnState(main, hydration);
    const outputs: Array<TrackerOutput> = [];
    for (const notification of [
      turnStarted('thread-child'),
      itemCompleted(agentMessage('After resume.', 'm-new'), 'thread-child'),
      turnCompleted('thread-child', 'completed'),
    ]) {
      const [next, out] = step(state, notification);
      state = next;
      outputs.push(...out);
    }

    const upserts = outputs.flatMap((o) => (o._tag === 'SpawnUpserted' ? [o.spawn] : []));
    assert.equal(upserts.length, 2);
    assert.equal(upserts[0]?.id, expectedSpawnId);
    assert.equal(upserts[0]?.status, 'running');
    assert.equal(upserts[0]?.stretches.at(-1)?.state, 'running');
    assert.equal(upserts[1]?.id, expectedSpawnId);
    assert.equal(upserts[1]?.status, 'completed');
    assert.equal(upserts[1]?.stretches.at(-1)?.state, 'ended');

    const entries = outputs.flatMap((o) => (o._tag === 'Entry' ? [o.entry] : []));
    assert.deepEqual(entries, [
      { _tag: 'text', parentToolUseId: 'call-spawn', text: 'After resume.' },
    ]);
  });

  it('hydrated child whose launch prompt was already in history does not drop a repeated follow-up prompt', () => {
    const spawnItem: Item = {
      type: 'collabAgentToolCall',
      id: 'call-spawn',
      tool: 'spawnAgent',
      status: 'completed',
      prompt: 'Explore.',
      receiverThreadIds: ['thread-child'],
    };
    const threads = new Map<string, ReadonlyArray<Item>>([
      [main, [spawnItem]],
      [
        'thread-child',
        [
          { type: 'userMessage', id: 'u-1', content: [{ type: 'text', text: 'Explore.' }] },
          agentMessage('Initial findings.', 'm-1'),
        ],
      ],
    ]);
    const turnIdsByItemId = new Map<string, string>([['call-spawn', 'turn-0']]);
    const { hydration } = historyWithSpawns(main, threads, turnIdsByItemId);
    assert.equal(hydration.initialPromptSkipped.has('thread-child'), true);

    let state = initialTurnState(main, hydration);
    const outputs: Array<TrackerOutput> = [];
    for (const notification of [
      turnStarted('thread-child'),
      itemCompleted(
        { type: 'userMessage', id: 'u-2', content: [{ type: 'text', text: 'Explore.' }] },
        'thread-child',
      ),
      itemCompleted(agentMessage('Second pass.', 'm-2'), 'thread-child'),
      turnCompleted('thread-child', 'completed'),
    ]) {
      const [next, out] = step(state, notification);
      state = next;
      outputs.push(...out);
    }

    const entries = outputs.flatMap((o) => (o._tag === 'Entry' ? [o.entry] : []));
    assert.deepEqual(entries, [
      { _tag: 'prompt', parentToolUseId: 'call-spawn', text: 'Explore.', isMeta: false },
      { _tag: 'text', parentToolUseId: 'call-spawn', text: 'Second pass.' },
    ]);
  });
});
