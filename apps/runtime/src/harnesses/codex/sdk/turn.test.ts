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
      { _tag: 'Entry', entry: { _tag: 'thinking', parentToolUseId: null, summary: '' } },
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
      'Entry:turnEnd',
      'MainTurnCompleted',
      'Settled',
      'Entry:toolResult',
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
});
