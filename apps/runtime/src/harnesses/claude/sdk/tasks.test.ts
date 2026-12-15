import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SessionMessage } from '@anthropic-ai/claude-agent-sdk';

import { makeClaudeTaskTracker } from './tasks.js';
import { historyWithSpawns } from './transcript.js';

describe('makeClaudeTaskTracker', () => {
  test('projects TodoWrite into typed checklist entries and suppresses its result', () => {
    const tracker = makeClaudeTaskTracker();
    const emitted = tracker.onToolUse(
      'tu-1',
      'TodoWrite',
      {
        todos: [
          { content: 'Audit harnesses', status: 'completed' },
          { content: 'Build docked strip', status: 'in_progress' },
          { content: 'Run checks', status: 'pending' },
        ],
      },
      null,
    );
    assert.deepEqual(emitted, [
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [
          { state: 'done', title: 'Audit harnesses' },
          { state: 'in_progress', title: 'Build docked strip' },
          { state: 'pending', title: 'Run checks' },
        ],
      },
    ]);
    assert.equal(tracker.onToolResult('tu-1', 'Todos updated'), true);
    assert.equal(tracker.onToolResult('other-call', 'ok'), false);
  });

  test('tracks TaskCreate and TaskUpdate across ID alignment and deletion', () => {
    const tracker = makeClaudeTaskTracker();
    assert.deepEqual(
      tracker.onToolUse('tc-1', 'TaskCreate', { subject: 'Wire Claude tasks' }, null),
      [
        {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [{ state: 'pending', title: 'Wire Claude tasks' }],
        },
      ],
    );
    assert.equal(
      tracker.onToolResult('tc-1', 'Task #5 created successfully: Wire Claude tasks'),
      true,
    );

    assert.deepEqual(tracker.onToolUse('tc-2', 'TaskCreate', { subject: 'Add tests' }, null), [
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [
          { state: 'pending', title: 'Wire Claude tasks' },
          { state: 'pending', title: 'Add tests' },
        ],
      },
    ]);

    assert.deepEqual(
      tracker.onToolUse('tu-1', 'TaskUpdate', { taskId: '#5', status: 'in_progress' }, null),
      [
        {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [
            { state: 'in_progress', title: 'Wire Claude tasks' },
            { state: 'pending', title: 'Add tests' },
          ],
        },
      ],
    );

    assert.deepEqual(
      tracker.onToolUse('tu-2', 'TaskUpdate', { taskId: '5', status: 'deleted' }, null),
      [
        {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [{ state: 'pending', title: 'Add tests' }],
        },
      ],
    );
  });

  test('leaves subagent task tools and non-task tools untouched', () => {
    const tracker = makeClaudeTaskTracker();
    assert.equal(
      tracker.onToolUse(
        'tu-sub',
        'TodoWrite',
        { todos: [{ content: 'Sub', status: 'pending' }] },
        'parent-1',
      ),
      null,
    );
    assert.equal(tracker.onToolUse('tu-bash', 'Bash', { command: 'ls' }, null), null);
  });

  test('historyWithSpawns seeds the live task tracker on resume without losing tasks or colliding IDs', () => {
    const stored = [
      {
        type: 'assistant',
        uuid: 'a1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'tc-1', name: 'TaskCreate', input: { subject: 'First task' } },
          ],
        },
      },
      {
        type: 'user',
        uuid: 'u1',
        session_id: 's1',
        parent_tool_use_id: null,
        message: {
          role: 'user',
          content: [
            { type: 'tool_result', tool_use_id: 'tc-1', content: 'Task #1 created successfully' },
          ],
        },
      },
    ] as unknown as SessionMessage[];

    const { tasks } = historyWithSpawns(stored, []);

    // Live TaskUpdate after resume updates the restored #1 task instead of returning [].
    assert.deepEqual(
      tasks.onToolUse('tu-resume', 'TaskUpdate', { taskId: '#1', status: 'completed' }, null),
      [
        {
          _tag: 'checklist',
          parentToolUseId: null,
          steps: [{ state: 'done', title: 'First task' }],
        },
      ],
    );

    // Live TaskCreate after resume appends without colliding with #1.
    assert.deepEqual(tasks.onToolUse('tc-resume', 'TaskCreate', { subject: 'Second task' }, null), [
      {
        _tag: 'checklist',
        parentToolUseId: null,
        steps: [
          { state: 'done', title: 'First task' },
          { state: 'pending', title: 'Second task' },
        ],
      },
    ]);
  });
});
