import assert from 'node:assert/strict';
import test from 'node:test';

import type { WorkflowRunSummary } from '@isagi/shared/contracts';

import { makeTestRegistry } from '../../state/testing.js';
import {
  aggregateAttention,
  applyAttentionToProjects,
  attentionSourcesAtom,
  isWaitingElsewhere,
  replaceAttentionSources,
} from '../attention.js';
import type { Project } from '../types.js';
import { workflowPresentationStatus, workflowRunAttention } from '../workflow/derive.js';
import { workflowSummaryFixture } from '../workflow/test-support.js';

test('attention aggregation prioritizes error, then working, then waiting, then idle', () => {
  assert.equal(aggregateAttention(['waiting', 'idle']), 'waiting');
  assert.equal(aggregateAttention(['waiting', 'working']), 'working');
  assert.equal(aggregateAttention(['working', 'error']), 'error');
});

test('attention snapshots replace source state without rolling terminal-only surfaces into worktrees', (t) => {
  const registry = makeTestRegistry();
  t.after(() => registry.dispose());
  replaceAttentionSources(registry, [
    {
      worktreeId: 10,
      surfaceId: 101,
      paneId: 1001,
      source: { kind: 'agent_session', id: 1 },
      attention: 'waiting',
    },
  ]);
  replaceAttentionSources(registry, [
    {
      worktreeId: 10,
      surfaceId: 102,
      paneId: 1002,
      source: { kind: 'terminal_session', id: 2 },
      attention: 'working',
    },
  ]);

  const [project] = applyAttentionToProjects(
    [projectFixture()],
    registry.get(attentionSourcesAtom),
  );
  const worktree = project?.worktrees[0];

  assert.equal(worktree?.attention, 'idle');
  assert.equal(worktree?.surfaces[0]?.attention, 'idle');
  assert.equal(worktree?.surfaces[1]?.attention, 'working');
});

test('terminal-only surface errors stay visible on the surface without updating worktree attention', () => {
  const [project] = applyAttentionToProjects([projectFixture()], {
    'terminal_session:2': {
      worktreeId: 10,
      surfaceId: 102,
      paneId: 1002,
      source: { kind: 'terminal_session', id: 2 },
      attention: 'error',
    },
  });

  const worktree = project?.worktrees[0];
  assert.equal(worktree?.attention, 'idle');
  assert.equal(worktree?.surfaces[1]?.attention, 'error');
});

test('a working pane wins over a waiting pane within the same surface', () => {
  const [project] = applyAttentionToProjects([projectFixture()], {
    'agent_session:1': {
      worktreeId: 10,
      surfaceId: 101,
      paneId: 1001,
      source: { kind: 'agent_session', id: 1 },
      attention: 'waiting',
    },
    'agent_session:2': {
      worktreeId: 10,
      surfaceId: 101,
      paneId: 1002,
      source: { kind: 'agent_session', id: 2 },
      attention: 'working',
    },
  });

  assert.equal(project?.worktrees[0]?.attention, 'working');
  assert.equal(project?.worktrees[0]?.surfaces[0]?.attention, 'working');
});

test('a mixed agent and terminal surface still contributes to worktree attention', () => {
  const fixture = projectFixture();
  const [project] = applyAttentionToProjects(
    [
      {
        ...fixture,
        worktrees: fixture.worktrees.map((worktree) => ({
          ...worktree,
          surfaces: worktree.surfaces.map((surface) =>
            surface.id === 101
              ? {
                  ...surface,
                  panes: [
                    { id: 1011, kind: 'agent_session', harness: 'pi' },
                    { id: 1012, kind: 'terminal_session' },
                  ],
                }
              : surface,
          ),
        })),
      },
    ],
    {
      'terminal_session:2': {
        worktreeId: 10,
        surfaceId: 101,
        paneId: 1002,
        source: { kind: 'terminal_session', id: 2 },
        attention: 'error',
      },
    },
  );

  assert.equal(project?.worktrees[0]?.attention, 'error');
  assert.equal(project?.worktrees[0]?.surfaces[0]?.attention, 'error');
});

test('surface attention aggregates workflow and pane signals through the shared hierarchy', () => {
  const [project] = applyAttentionToProjects(
    [projectFixture()],
    {
      'agent_session:1': {
        worktreeId: 10,
        surfaceId: 101,
        paneId: 1001,
        source: { kind: 'agent_session', id: 1 },
        attention: 'working',
      },
    },
    [
      workflowSummaryFixture({
        runId: 77,
        status: 'waiting',
        current: parkedOn('user_input'),
      }),
    ],
  );

  assert.equal(project?.worktrees[0]?.surfaces[0]?.attention, 'working');
});

test('workflow errors remain higher priority than working panes', () => {
  const [project] = applyAttentionToProjects(
    [projectFixture()],
    {
      'agent_session:1': {
        worktreeId: 10,
        surfaceId: 101,
        paneId: 1001,
        source: { kind: 'agent_session', id: 1 },
        attention: 'working',
      },
    },
    [workflowSummaryFixture({ runId: 77, status: 'failed' })],
  );

  assert.equal(project?.worktrees[0]?.surfaces[0]?.attention, 'error');
});

test('a workflow on a terminal-only surface still reaches worktree attention', () => {
  for (const [summary, expected] of [
    [
      workflowSummaryFixture({
        runId: 78,
        status: 'waiting',
        current: parkedOn('user_input'),
        surfaceId: 102,
      }),
      'waiting',
    ],
    [
      workflowSummaryFixture({
        runId: 78,
        status: 'failed',
        surfaceId: 102,
      }),
      'error',
    ],
    [
      workflowSummaryFixture({
        runId: 78,
        status: 'running',
        surfaceId: 102,
      }),
      'working',
    ],
  ] as const) {
    const [project] = applyAttentionToProjects(
      [projectFixture()],
      {
        'terminal_session:2': {
          worktreeId: 10,
          surfaceId: 102,
          paneId: 1002,
          source: { kind: 'terminal_session', id: 2 },
          attention: 'working',
        },
      },
      [summary],
    );

    assert.equal(project?.worktrees[0]?.attention, expected);
    assert.equal(
      project?.worktrees[0]?.surfaces[1]?.attention,
      expected === 'waiting' ? 'working' : expected,
    );
  }
});

test('a finished workflow on a terminal-only surface leaves the worktree idle', () => {
  const [project] = applyAttentionToProjects(
    [projectFixture()],
    {
      'terminal_session:2': {
        worktreeId: 10,
        surfaceId: 102,
        paneId: 1002,
        source: { kind: 'terminal_session', id: 2 },
        attention: 'error',
      },
    },
    [
      workflowSummaryFixture({
        runId: 78,
        status: 'completed',
        surfaceId: 102,
      }),
    ],
  );

  assert.equal(project?.worktrees[0]?.attention, 'idle');
  assert.equal(project?.worktrees[0]?.surfaces[1]?.attention, 'error');
});

const agentSource = (
  id: number,
  place: { worktreeId: number; surfaceId: number; paneId: number },
  attention: 'waiting' | 'working',
) => ({
  [`agent_session:${id}`]: { ...place, source: { kind: 'agent_session' as const, id }, attention },
});

test('an agent waiting elsewhere is noticed although one beside it is working', () => {
  const waiting = { worktreeId: 10, surfaceId: 101, paneId: 1001 };
  const sources = {
    ...agentSource(1, waiting, 'waiting'),
    ...agentSource(2, { ...waiting, paneId: 1003 }, 'working'),
  };
  // Another surface of this worktree, then a surface of some other worktree.
  assert.equal(isWaitingElsewhere([projectFixture()], sources, [], 102), true);
  assert.equal(isWaitingElsewhere([projectFixture()], sources, [], 999), true);
  // The surface on screen shows its own.
  assert.equal(isWaitingElsewhere([projectFixture()], sources, [], 101), false);
  assert.equal(
    isWaitingElsewhere([projectFixture()], agentSource(1, waiting, 'working'), [], 102),
    false,
  );
});

test('a terminal never counts as waiting elsewhere, but a workflow on its surface does', () => {
  const terminal = {
    'terminal_session:2': {
      worktreeId: 10,
      surfaceId: 102,
      paneId: 1002,
      source: { kind: 'terminal_session' as const, id: 2 },
      attention: 'error' as const,
    },
  };
  assert.equal(isWaitingElsewhere([projectFixture()], terminal, [], 101), false);
  const run = workflowSummaryFixture({
    runId: 78,
    status: 'waiting',
    current: parkedOn('user_input'),
    surfaceId: 102,
  });
  assert.equal(isWaitingElsewhere([projectFixture()], {}, [run], 101), true);
  assert.equal(isWaitingElsewhere([projectFixture()], {}, [run], 102), false);
});

test('workflow derivations map status to attention signals', () => {
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'running' })), 'working');
  assert.equal(
    workflowRunAttention(
      workflowSummaryFixture({ status: 'waiting', current: parkedOn('user_input') }),
    ),
    'waiting',
  );
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'paused' })), 'idle');
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'failed' })), 'error');
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'completed' })), null);
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'preparing' })), 'working');
  // Cancelled is terminal and deliberate: it draws no attention, exactly like a finished run.
  assert.equal(workflowRunAttention(workflowSummaryFixture({ status: 'cancelled' })), null);
});

test('workflow presentation derives user waits and paused state from summary fields', () => {
  // An agent turn is the workflow waiting on a machine, not on a person.
  assert.equal(
    workflowPresentationStatus(
      workflowSummaryFixture({
        status: 'waiting',
        current: parkedOn('agent_turn'),
      }),
    ),
    'driving',
  );
  assert.equal(
    workflowPresentationStatus(
      workflowSummaryFixture({
        status: 'waiting',
        current: parkedOn('user_continue'),
      }),
    ),
    'waiting_user',
  );
  assert.equal(
    workflowPresentationStatus(
      workflowSummaryFixture({ status: 'paused', current: parkedOn('user_input') }),
    ),
    'paused',
  );
  assert.equal(
    workflowPresentationStatus(workflowSummaryFixture({ status: 'cancelled' })),
    'cancelled',
  );
});

function parkedOn(
  kind: 'user_input' | 'user_continue' | 'agent_turn',
): NonNullable<WorkflowRunSummary['current']> {
  const wait: NonNullable<WorkflowRunSummary['current']>['wait'] =
    kind === 'user_input'
      ? { kind, questions: [] }
      : kind === 'user_continue'
        ? { kind }
        : { kind, target: { agentSessionId: 1, sentAt: '2026-09-15T10:00:00.000Z' } };
  return {
    executionId: 1,
    invocationId: 1,
    graphKey: 'root',
    nodeId: 'ask',
    nodeKind: 'operation',
    label: null,
    wait,
  };
}

function projectFixture(): Project {
  return {
    id: 1,
    name: 'isagi',
    rootPath: '/repo/isagi',
    kind: 'git',
    status: 'present',
    glyph: 'I',
    accent: 'blue',
    worktrees: [
      {
        id: 10,
        projectId: 1,
        title: 'main',
        path: '/repo/isagi',
        branch: 'main',
        head: 'abcdef0',
        isRoot: true,
        parked: false,
        attention: 'idle',
        surfaces: [
          {
            id: 101,
            title: 'Pi',
            activePaneId: null,
            panes: [{ id: 1011, kind: 'agent_session', harness: 'pi' }],
            attention: 'idle',
          },
          {
            id: 102,
            title: 'Terminal',
            activePaneId: null,
            panes: [{ id: 1021, kind: 'terminal_session' }],
            attention: 'idle',
          },
        ],
        activeSurfaceId: null,
      },
    ],
  };
}
