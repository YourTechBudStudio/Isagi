import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { LiveSdkObservationWire } from '@isagi/shared/contracts';

import { foldObservation, initialChatState, type ChatState } from './reducer.js';
import { prompt, snapshot, text, toolCall, toolResult } from './test-support.js';
import {
  conveyorWindow,
  entryItems,
  formatDuration,
  presentCategories,
  threadItems,
  transcriptItems,
  type ToolRunGroupItem,
} from './transcript.js';

const fold = (...observations: readonly LiveSdkObservationWire[]): ChatState =>
  observations.reduce(foldObservation, initialChatState);

const groups = (state: ChatState) =>
  transcriptItems(state).filter((item): item is ToolRunGroupItem => item.kind === 'tools');

describe('transcriptItems', () => {
  test('groups consecutive tool calls between a prompt and a reply', () => {
    const state = fold(
      snapshot({
        history: [
          prompt('go', 'p1'),
          toolCall('a', 'write'),
          toolResult('a'),
          toolCall('b', 'explore'),
          toolResult('b', true),
          text('Done.'),
        ],
      }),
    );
    const items = transcriptItems(state);
    assert.deepEqual(
      items.map((item) => item.kind),
      ['user', 'tools', 'reply'],
    );
    const [group] = groups(state);
    assert.equal(group?.settled, true);
    assert.equal(group?.errorCount, 1);
    // Odometer categories follow workflow order, not arrival order.
    assert.deepEqual(presentCategories(group!), ['explore', 'write']);
  });

  test("Codex's plan item keeps its lines and folds into a plan card; other statuses stay notes", () => {
    const plan =
      '# Tiny Bash Greeting Script\n\n## Summary\nCreate a small `greet.sh`.\n\n## Implementation Changes\n- Add `greet.sh`.';
    const state = fold(
      snapshot({
        history: [
          prompt('plan it', 'p1'),
          { _tag: 'status', parentToolUseId: null, text: plan },
          { _tag: 'status', parentToolUseId: null, text: '[pending] Add greet.sh\n[pending] Test' },
        ],
      }),
    );
    const [, card, note] = transcriptItems(state);
    assert.deepEqual(card, {
      kind: 'plan',
      key: 'h1',
      title: 'Tiny Bash Greeting Script',
      markdown:
        '## Summary\nCreate a small `greet.sh`.\n\n## Implementation Changes\n- Add `greet.sh`.',
    });
    assert.equal(note?.kind, 'status');
  });

  test('the last group runs while the turn is busy, until a reply streams', () => {
    const running = fold(snapshot({ busy: true, history: [prompt('go'), toolCall('a', 'cmd')] }));
    const [group] = groups(running);
    assert.equal(group?.settled, false);
    assert.equal(group?.activeCategory, 'cmd');
    assert.equal(group?.rows[0]?.status, 'running');
    const streaming = foldObservation(running, {
      _tag: 'TextDelta',
      parentToolUseId: null,
      delta: 'Here',
    });
    assert.equal(groups(streaming)[0]?.settled, true);
    assert.deepEqual(transcriptItems(streaming).at(-1), {
      kind: 'reply',
      key: 'streaming',
      text: 'Here',
      streaming: true,
    });
  });

  test('a sub-agent entry stays off the main transcript', () => {
    const state = fold(snapshot({ history: [prompt('go'), text('inner', 'task-1')] }));
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['user'],
    );
  });

  test('a tool call that spawned a sub-agent renders as a spawn row', () => {
    const state = fold(
      snapshot({ history: [{ ...toolCall('task'), spawnId: 'spawn-1' } as never] }),
    );
    assert.deepEqual(transcriptItems(state)[0], {
      kind: 'spawn',
      key: 'h0',
      spawnId: 'spawn-1',
      toolUseId: 'task',
    });
  });

  test("a sub-agent's thread is its own entries and streaming text", () => {
    const state = fold(
      snapshot({ history: [prompt('go'), text('inner', 'task-1'), text('other', 'task-2')] }),
      { _tag: 'TextDelta', parentToolUseId: 'task-1', delta: 'more' },
    );
    assert.deepEqual(
      threadItems(state, 'task-1', true).map((item) => (item.kind === 'reply' ? item.text : '')),
      ['inner', 'more'],
    );
  });

  test('a read transcript draws every entry whatever its parent', () => {
    assert.deepEqual(
      entryItems([text('a', 'agent-1'), text('b')], false).map((item) => item.kind),
      ['reply', 'reply'],
    );
  });

  test('only unsuccessful turn ends leave a note', () => {
    const state = fold(
      snapshot({
        history: [
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'success' },
          { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
        ],
      }),
    );
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['turnEnd'],
    );
  });

  test('extras render after the entries they were anchored to and split a group', () => {
    const state = fold(
      snapshot({ busy: true, history: [toolCall('a')] }),
      { _tag: 'Notice', tone: 'info', code: 'x', text: 'Note', at: 1 },
      { _tag: 'Entry', entry: toolCall('b') },
    );
    assert.deepEqual(
      transcriptItems(state).map((item) => item.kind),
      ['tools', 'extra', 'tools'],
    );
  });

  test('meta prompts are hidden and skills read as slash commands', () => {
    const state = fold(
      snapshot({
        history: [
          { ...prompt('internal'), isMeta: true } as never,
          { ...prompt('go'), modifiers: [{ name: 'review' }] } as never,
        ],
      }),
    );
    const [user] = transcriptItems(state);
    assert.equal(user?.kind === 'user' && user.skills[0], '/review');
  });
});

test('the conveyor shows the newest three rows', () => {
  const state = fold(
    snapshot({ busy: true, history: ['a', 'b', 'c', 'd'].map((id) => toolCall(id)) }),
  );
  assert.deepEqual(
    conveyorWindow(groups(state)[0]!).map((row) => row.toolUseId),
    ['b', 'c', 'd'],
  );
});

test('formatDuration', () => {
  assert.equal(formatDuration(3_140), '3.1s');
  assert.equal(formatDuration(42_000), '42s');
  assert.equal(formatDuration(125_000), '2m 05s');
});
