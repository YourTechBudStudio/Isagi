import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { maxContentLength } from '../../drivers/sdk/index.js';
import { agentMessage, command, main, reasoning, spawn, userMessage } from './frames-testing.js';
import { itemOf } from './protocol.js';
import {
  completedEntries,
  historyEntries,
  historyWithSpawns,
  toolCall,
  toolResult,
} from './transcript.js';

const item = (value: unknown) => {
  const decoded = itemOf(value);
  assert.ok(decoded !== undefined);
  return decoded;
};

describe('tool items', () => {
  it('maps a command to its call and output, an error on a non-zero exit or failed status', () => {
    const ok = item(command('cmd'));
    const mappedCall = toolCall(ok, null, 1000).entry;
    assert.deepEqual(mappedCall, {
      _tag: 'toolCall',
      parentToolUseId: null,
      toolUseId: 'cmd',
      name: 'Shell',
      input: '{"command":"ls","cwd":"/work"}',
      truncated: false,
      category: 'cmd',
      summary: 'ls',
      startedAt: 1000,
    });
    const mappedResult = toolResult(ok, null, 2000, null);
    assert.equal(mappedResult._tag, 'toolResult');
    assert.equal(mappedResult.content, 'a.txt');
    assert.equal(mappedResult.isError, false);
    assert.equal(mappedResult.truncated, false);
    assert.equal(mappedResult.detail?.kind, 'command');
    const exit = (value: unknown) => {
      const entry = toolResult(item(value), null, null, null);
      return entry._tag === 'toolResult' && entry.isError;
    };
    assert.equal(exit(command('cmd', { exitCode: 2 })), true);
    assert.equal(exit(command('cmd', { status: 'declined', exitCode: null })), true);
    assert.equal(exit(command('cmd', { status: 'failed', exitCode: null })), true);
  });

  it('maps file changes, MCP, dynamic tool, web search, image and subagent calls', () => {
    const cases: ReadonlyArray<readonly [unknown, string, string, string, boolean]> = [
      [
        {
          type: 'fileChange',
          id: 'f',
          status: 'completed',
          changes: [{ path: 'a.ts', kind: { type: 'update', move_path: null }, diff: '+x' }],
        },
        'Edit',
        '{"changes":[{"path":"a.ts","kind":"update"}]}',
        '+x',
        false,
      ],
      [
        {
          type: 'mcpToolCall',
          id: 'm',
          server: 'docs',
          tool: 'search',
          status: 'completed',
          arguments: { q: 'x' },
          result: { content: [{ type: 'text', text: 'hit' }], structuredContent: null },
          error: null,
        },
        'mcp:docs/search',
        '{"q":"x"}',
        'hit',
        false,
      ],
      [
        {
          type: 'mcpToolCall',
          id: 'm',
          server: 'docs',
          tool: 'search',
          status: 'failed',
          arguments: {},
          result: null,
          error: { message: 'no server' },
        },
        'mcp:docs/search',
        '{}',
        'no server',
        true,
      ],
      [
        {
          type: 'dynamicToolCall',
          id: 'd',
          namespace: null,
          tool: 'lookup',
          arguments: { id: 1 },
          status: 'completed',
          contentItems: [{ type: 'inputText', text: 'found' }],
          success: true,
        },
        'lookup',
        '{"namespace":null,"tool":"lookup","arguments":{"id":1}}',
        'found',
        false,
      ],
      [
        { type: 'webSearch', id: 'w', query: 'effect', action: null, results: null },
        'WebSearch',
        '{"query":"effect","action":null}',
        '',
        false,
      ],
      [
        { type: 'imageView', id: 'i', path: '/work/a.png' },
        'ViewImage',
        '{"path":"/work/a.png"}',
        '',
        false,
      ],
      [
        {
          ...spawn('s', ['thread-child']),
          agentsStates: { 'thread-child': { status: 'completed', message: 'All good.' } },
        },
        'collabAgentToolCall',
        '{"tool":"spawnAgent","receiverThreadIds":["thread-child"],"prompt":"Explore.","model":"invented-model","reasoningEffort":"medium"}',
        'thread-child: completed\nAll good.',
        false,
      ],
    ];
    for (const [value, name, input, content, isError] of cases) {
      const decoded = item(value);
      const call = toolCall(decoded, 'parent', null).entry;
      const result = toolResult(decoded, 'parent', null, null);
      assert.deepEqual(call._tag === 'toolCall' && [call.name, call.input], [name, input], name);
      assert.deepEqual(
        result._tag === 'toolResult' && [result.content, result.isError, result.parentToolUseId],
        [content, isError, 'parent'],
        name,
      );
    }
  });

  it('names tool rows like the other harnesses and shows a command without its login-shell wrapper', () => {
    const row = (value: unknown) => {
      const entry = toolCall(item(value), null, null).entry;
      assert.equal(entry._tag, 'toolCall');
      return entry._tag === 'toolCall' ? [entry.name, entry.category, entry.summary] : [];
    };
    assert.deepEqual(row({ ...command('c1'), command: "/bin/zsh -lc 'ls -la && cat math.js'" }), [
      'Shell',
      'cmd',
      'ls -la && cat math.js',
    ]);
    assert.deepEqual(row({ ...command('c2'), command: `/bin/bash -lc "echo \\"hi\\""` }), [
      'Shell',
      'cmd',
      'echo "hi"',
    ]);
    assert.deepEqual(row({ ...command('c3'), command: "bash -lc 'echo '\\''x'\\'''" }), [
      'Shell',
      'cmd',
      "echo 'x'",
    ]);
    assert.deepEqual(row({ ...command('c4'), command: 'git status' }), [
      'Shell',
      'cmd',
      'git status',
    ]);
    assert.deepEqual(
      row({
        type: 'fileChange',
        id: 'f',
        status: 'completed',
        changes: [
          { path: '/work/src/a.ts', kind: { type: 'update' }, diff: '' },
          { path: '/work/b.ts', kind: { type: 'add' }, diff: '' },
        ],
      }),
      ['Edit', 'write', 'a.ts, b.ts'],
    );
    assert.deepEqual(row({ type: 'webSearch', id: 'w', query: 'effect v4', action: null }), [
      'WebSearch',
      'explore',
      'effect v4',
    ]);
    assert.deepEqual(row({ type: 'imageView', id: 'i', path: '/work/a.png' }), [
      'ViewImage',
      'explore',
      '/work/a.png',
    ]);
  });

  it('classifies commandExecution via commandActions and mcpToolCall via readOnlyHint', () => {
    const categoryOf = (value: unknown) => {
      const mapped = toolCall(item(value), null, null).entry;
      assert.equal(mapped._tag, 'toolCall');
      return mapped._tag === 'toolCall' ? mapped.category : undefined;
    };
    assert.equal(
      categoryOf({
        ...command('c-search'),
        command: "/bin/zsh -lc 'rg -n foo src/'",
        commandActions: [{ type: 'search', query: 'foo', path: 'src/' }],
      }),
      'explore',
    );
    assert.equal(
      categoryOf({
        ...command('c-read-list'),
        command: "/bin/zsh -lc 'ls src && cat src/a.ts'",
        commandActions: [
          { type: 'listFiles', path: 'src' },
          { type: 'read', path: 'src/a.ts', name: 'a.ts' },
        ],
      }),
      'explore',
    );
    assert.equal(
      categoryOf({
        ...command('c-mixed'),
        command: "/bin/zsh -lc 'cat src/a.ts && npm test'",
        commandActions: [
          { type: 'read', path: 'src/a.ts' },
          { type: 'unknown', command: 'npm test' },
        ],
      }),
      'cmd',
    );
    assert.equal(
      categoryOf({
        ...command('c-empty'),
        command: 'echo hi',
        commandActions: [],
      }),
      'cmd',
    );
    assert.equal(
      categoryOf({
        ...command('c-skill'),
        command: "/bin/zsh -lc 'cat .agents/skills/foo/SKILL.md'",
        commandActions: [{ type: 'read', path: '.agents/skills/foo/SKILL.md' }],
      }),
      'skill',
    );
    assert.equal(
      categoryOf({
        type: 'mcpToolCall',
        id: 'm-ro',
        server: 'custom',
        tool: 'doThing',
        readOnlyHint: true,
        arguments: {},
      }),
      'explore',
    );
    assert.equal(
      categoryOf({
        type: 'mcpToolCall',
        id: 'm-rw',
        server: 'custom',
        tool: 'doThing',
        readOnlyHint: false,
        arguments: {},
      }),
      'cmd',
    );
  });

  it('extracts rich SpawnRecord metadata for collabAgentToolCall and subAgentActivity', () => {
    const collab = toolCall(item(spawn('s-1', ['thread-child'])), null, 5000, 'codex:main:turn:0');
    assert.ok(collab.spawn);
    assert.equal(collab.spawn.id, 'codex:main:turn:0');
    assert.equal(collab.spawn.subtitle, 'invented-model');
    assert.equal(collab.spawn.model, 'invented-model');
    assert.equal(collab.spawn.effort, 'medium');
    assert.equal(collab.spawn.prompt, 'Explore.');

    const activity = toolCall(
      item({
        type: 'subAgentActivity',
        id: 'sa-1',
        kind: 'started',
        agentThreadId: 'thread-sa',
        agentPath: '/root/explorer',
        model: 'gpt-5-codex',
        reasoningEffort: 'high',
      }),
      null,
      6000,
      'codex:main:turn:1',
    );
    assert.ok(activity.spawn);
    assert.equal(activity.spawn.id, 'codex:main:turn:1');
    assert.equal(activity.spawn.title, 'explorer');
    assert.equal(activity.spawn.subtitle, '/root/explorer');
    assert.equal(activity.spawn.model, 'gpt-5-codex');
    assert.equal(activity.spawn.effort, 'high');
  });

  it('passes long inputs and results through without 4000-char capping', () => {
    const long = item(command('cmd', { output: 'x'.repeat(maxContentLength + 5) }));
    const result = toolResult(long, null, null, null);
    assert.equal(result._tag === 'toolResult' && result.content.length, maxContentLength + 5);
    assert.equal(result._tag === 'toolResult' && result.truncated, false);
  });
});

describe('itemOf', () => {
  it('decodes reasoning with string content, and keeps the identity of an item it cannot read', () => {
    assert.equal(itemOf(reasoning())?.type, 'reasoning');
    assert.deepEqual(completedEntries(item(reasoning()), null, false), []);
    assert.deepEqual(completedEntries(item(reasoning()), 'spawn-1', true), [
      { _tag: 'thinking', parentToolUseId: 'spawn-1', summary: 'Invented summary.' },
    ]);
    assert.deepEqual(completedEntries(item(reasoning()), 'spawn-1', true, 1234), [
      {
        _tag: 'thinking',
        parentToolUseId: 'spawn-1',
        summary: 'Invented summary.',
        startedAt: 1234,
      },
    ]);
    assert.deepEqual(
      completedEntries(
        item({ type: 'reasoning', id: 'r-fallback', summary: [], content: ['Fallback thought.'] }),
        null,
        true,
      ),
      [{ _tag: 'thinking', parentToolUseId: null, summary: 'Fallback thought.' }],
    );
    assert.deepEqual(itemOf({ type: 'commandExecution', id: 'cmd', exitCode: 'not a number' }), {
      type: 'commandExecution',
      id: 'cmd',
    });
    assert.equal(itemOf({ id: 'no type' }), undefined);
  });
});

describe('completedEntries', () => {
  it('maps text, plans and compaction; prompts and reasoning only from stored history', () => {
    assert.deepEqual(completedEntries(item(agentMessage('Hi.')), null, false), [
      { _tag: 'text', parentToolUseId: null, text: 'Hi.' },
    ]);
    assert.deepEqual(
      completedEntries(item({ type: 'plan', id: 'p', text: '1. Read' }), null, false),
      [{ _tag: 'status', parentToolUseId: null, text: '1. Read' }],
    );
    assert.deepEqual(completedEntries(item({ type: 'contextCompaction', id: 'c' }), null, false), [
      {
        _tag: 'compaction',
        parentToolUseId: null,
        id: 'c',
        trigger: null,
        before: null,
        after: null,
        durationMs: null,
        instructions: null,
        completedAt: null,
      },
    ]);
    assert.deepEqual(
      completedEntries(
        item({ type: 'reasoning', id: 'r', summary: ['x'], content: [] }),
        null,
        false,
      ),
      [],
    );
    assert.deepEqual(completedEntries(item(userMessage('m1', 'Go.')), null, false), []);
    assert.deepEqual(completedEntries(item(userMessage(null, 'Go.')), null, true), [
      { _tag: 'prompt', parentToolUseId: null, text: 'Go.', isMeta: false },
    ]);
  });
});

describe('historyEntries', () => {
  it('nests each subagent thread, recursively, between its spawn call and result', () => {
    const threads = new Map([
      [
        main,
        [userMessage(null, 'Start.'), spawn('call-a', ['thread-a']), agentMessage('Done.')].map(
          item,
        ),
      ],
      ['thread-a', [userMessage(null, 'Explore.'), spawn('call-b', ['thread-b'])].map(item)],
      ['thread-b', [agentMessage('Deep.')].map(item)],
    ]);
    const entries = historyEntries(main, threads).map((entry) => [
      entry._tag,
      entry.parentToolUseId,
    ]);
    assert.deepEqual(entries, [
      ['prompt', null],
      ['toolCall', null],
      ['toolCall', 'call-a'],
      ['text', 'call-b'],
      ['toolResult', 'call-a'],
      ['toolResult', null],
      ['text', null],
    ]);
  });

  it('deduplicates the initial child prompt matching spawn.prompt while keeping follow-up prompts', () => {
    const threads = new Map([
      [main, [spawn('call-a', ['thread-a'])].map(item)],
      [
        'thread-a',
        [
          userMessage(null, '  Explore.  '),
          { type: 'reasoning', id: 'r-1', summary: [], content: [] },
          { type: 'reasoning', id: 'r-2', summary: ['Real summary.'], content: [] },
          agentMessage('First reply.'),
          userMessage(null, 'Follow up on auth.'),
          agentMessage('Second reply.'),
        ].map(item),
      ],
    ]);
    const { history, spawns } = historyWithSpawns(main, threads);
    assert.equal(spawns[0]?.prompt, 'Explore.');
    const childPrompts = history.filter(
      (entry) => entry._tag === 'prompt' && entry.parentToolUseId === 'call-a',
    );
    assert.deepEqual(childPrompts, [
      { _tag: 'prompt', parentToolUseId: 'call-a', text: 'Follow up on auth.', isMeta: false },
    ]);
    const childThinking = history.filter(
      (entry) => entry._tag === 'thinking' && entry.parentToolUseId === 'call-a',
    );
    assert.deepEqual(childThinking, [
      { _tag: 'thinking', parentToolUseId: 'call-a', summary: 'Real summary.' },
    ]);
  });

  it('records no turnEnd and shows a thread named twice once', () => {
    const threads = new Map([
      [main, [spawn('call-a', ['thread-a']), spawn('call-again', ['thread-a'])].map(item)],
      ['thread-a', [agentMessage('Once.')].map(item)],
    ]);
    const texts = historyEntries(main, threads).filter((entry) => entry._tag === 'text');
    assert.deepEqual(texts, [{ _tag: 'text', parentToolUseId: 'call-a', text: 'Once.' }]);
    assert.ok(!historyEntries(main, threads).some((entry) => entry._tag === 'turnEnd'));
  });

  it('restores an inProgress commandExecution as a stopped shell spawn without fabricating a toolResult', () => {
    const threads = new Map([
      [
        main,
        [
          {
            type: 'commandExecution',
            id: 'exec-bg',
            command: "/bin/zsh -lc 'pnpm test'",
            cwd: '/repo',
            status: 'inProgress',
            aggregatedOutput: 'running...',
          },
        ].map(item),
      ],
    ]);
    const { history, spawns } = historyWithSpawns(main, threads);
    assert.equal(history.length, 1);
    assert.equal(history[0]?._tag, 'toolCall');
    assert.equal(spawns.length, 1);
    assert.equal(spawns[0]?.id, 'exec-bg');
    assert.equal(spawns[0]?.toolUseId, 'exec-bg');
    assert.equal(spawns[0]?.kind, 'shell');
    assert.equal(spawns[0]?.status, 'stopped');
    assert.deepEqual(spawns[0]?.stretches, [
      { state: 'endUnknown', startedAt: null, lastSeenAt: null },
    ]);
    assert.equal(spawns[0]?.command, 'pnpm test');
    assert.equal(spawns[0]?.outputTail, 'running...');
  });

  it('returns subagent hydration maps for single, multi-child, and nested spawns', () => {
    const threads = new Map([
      [main, [spawn('call-multi', ['thread-a', 'thread-b'])].map(item)],
      ['thread-a', [spawn('call-nested', ['thread-c'])].map(item)],
      ['thread-b', [agentMessage('B.')].map(item)],
      ['thread-c', [agentMessage('C.')].map(item)],
    ]);
    const turnIds = new Map([
      ['call-multi', 'turn-0'],
      ['call-nested', 'turn-a-0'],
    ]);
    const { spawns, hydration } = historyWithSpawns(main, threads, turnIds);
    assert.equal(spawns.length, 2);
    const multiSpawn = spawns[0]!;
    const nestedSpawn = spawns[1]!;

    assert.equal(hydration.spawnedBy.get('thread-a'), 'call-multi');
    assert.equal(hydration.spawnedBy.get('thread-b'), 'call-multi');
    assert.equal(hydration.spawnedBy.get('thread-c'), 'call-nested');
    assert.equal(hydration.spawnByItemId.get('call-multi')?.id, multiSpawn.id);
    assert.equal(hydration.spawnByItemId.get('call-nested')?.id, nestedSpawn.id);
    assert.equal(hydration.spawnByChildThread.get('thread-a')?.id, multiSpawn.id);
    assert.equal(hydration.spawnByChildThread.get('thread-b')?.id, multiSpawn.id);
    assert.equal(hydration.spawnByChildThread.get('thread-c')?.id, nestedSpawn.id);
    assert.deepEqual(
      [...(hydration.childrenBySpawn.get(multiSpawn.id) ?? [])],
      ['thread-a', 'thread-b'],
    );
    assert.deepEqual([...(hydration.childrenBySpawn.get(nestedSpawn.id) ?? [])], ['thread-c']);
  });
});
