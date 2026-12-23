import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ApprovedPlanWire, LiveSdkEntryWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { formatRelativeAge } from '../../copy/index.js';
import {
  agentDurationMs,
  approvedPlanBuilding,
  clearedOutputStart,
  formatElapsed,
  replacementBlock,
  spawnGroups,
  spawnLastActivityAt,
  spawnRunView,
  spawnThreadParent,
  timelineBars,
  workflowPhases,
  workflowTracksAgents,
  type WorkflowAgent,
} from './activity.js';
import { foldObservation, initialChatState } from './reducer.js';
import { prompt, snapshot } from './test-support.js';
import { composerStatus } from './transcript.js';

const spawn = (
  id: string,
  kind: SpawnRecordWire['kind'],
  status: SpawnRecordWire['status'] = 'running',
): SpawnRecordWire => ({
  id,
  kind,
  title: id,
  subtitle: null,
  status,
  parentToolUseId: null,
  startedAt: 0,
  endedAt: null,
  canReply: false,
  canStop: false,
});

const agent = (
  overrides: Partial<WorkflowAgent> & Pick<WorkflowAgent, 'index'>,
): WorkflowAgent => ({
  agentId: `a${overrides.index}`,
  label: `Agent ${overrides.index}`,
  phaseIndex: 0,
  phaseTitle: 'Phase',
  model: null,
  state: 'completed',
  queuedAt: null,
  startedAt: null,
  lastProgressAt: null,
  endedAt: null,
  durationMs: null,
  tokens: null,
  toolCalls: null,
  promptPreview: null,
  resultPreview: null,
  error: null,
  canDrillDown: true,
  ...overrides,
});

const workflow = (agents: readonly WorkflowAgent[]): NonNullable<SpawnRecordWire['workflow']> => ({
  runId: 'run',
  taskId: null,
  workflowName: 'Audit',
  status: 'running',
  tabs: ['ledger', 'timeline', 'script'],
  script: null,
  scriptLanguage: 'javascript',
  phases: [
    { index: 0, title: 'Context', kind: null },
    { index: 1, title: 'Audit', kind: 'parallel' },
  ],
  agents,
  startedAt: 1_000,
  endedAt: null,
  totalTokens: null,
  totalToolCalls: null,
  summary: null,
});

describe('spawnGroups', () => {
  test('keeps the three sections in order and drops empty ones', () => {
    const groups = spawnGroups([spawn('s', 'shell'), spawn('a', 'subagent')]);
    assert.deepEqual(
      groups.map((group) => group.kind),
      ['subagent', 'shell'],
    );
  });

  test('orders running spawns newest-started first, then finished spawns most-recently-active first', () => {
    const [group] = spawnGroups([
      { ...spawn('done-old', 'shell', 'completed'), startedAt: 100, endedAt: 200 },
      { ...spawn('run-old', 'shell', 'running'), startedAt: 300, endedAt: null },
      { ...spawn('done-new', 'shell', 'failed'), startedAt: 150, endedAt: 500 },
      { ...spawn('run-new', 'shell', 'running'), startedAt: 400, endedAt: null },
    ]);
    assert.ok(group);
    assert.deepEqual(
      group.running.map((item) => item.id),
      ['run-new', 'run-old'],
    );
    assert.deepEqual(
      group.finished.map((item) => item.id),
      ['done-new', 'done-old'],
    );
    assert.equal(group.splitFinished, false);
  });

  test('splits finished items into Finished only past five items when finished items exist', () => {
    const fiveMixed = spawnGroups([
      { ...spawn('r1', 'subagent', 'running'), startedAt: 500 },
      { ...spawn('d1', 'subagent', 'completed'), startedAt: 100, endedAt: 150 },
      { ...spawn('d2', 'subagent', 'completed'), startedAt: 200, endedAt: 250 },
      { ...spawn('d3', 'subagent', 'failed'), startedAt: 300, endedAt: 350 },
      { ...spawn('d4', 'subagent', 'stopped'), startedAt: 400, endedAt: 450 },
    ]);
    assert.equal(fiveMixed[0]?.splitFinished, false);

    const sixAllRunning = spawnGroups(
      Array.from({ length: 6 }, (_, index) => ({
        ...spawn(`r${index}`, 'subagent', 'running'),
        startedAt: index * 100,
      })),
    );
    assert.equal(sixAllRunning[0]?.splitFinished, false);
    assert.equal(sixAllRunning[0]?.running.length, 6);

    const sixMixed = spawnGroups([
      { ...spawn('r1', 'subagent', 'running'), startedAt: 600 },
      ...Array.from({ length: 5 }, (_, index) => ({
        ...spawn(`d${index}`, 'subagent', 'completed'),
        startedAt: index * 100,
        endedAt: index * 100 + 50,
      })),
    ]);
    assert.equal(sixMixed[0]?.splitFinished, true);
    assert.equal(sixMixed[0]?.running.length, 1);
    assert.equal(sixMixed[0]?.finished.length, 5);
  });
});

describe('spawnLastActivityAt and formatRelativeAge', () => {
  test('prefers endedAt over startedAt and formats compact relative ages', () => {
    const running = { ...spawn('s1', 'shell', 'running'), startedAt: 1_000, endedAt: null };
    const finished = { ...spawn('s2', 'subagent', 'completed'), startedAt: 1_000, endedAt: 5_000 };
    assert.equal(spawnLastActivityAt(running), 1_000);
    assert.equal(spawnLastActivityAt(finished), 5_000);

    const now = Date.UTC(2026, 11, 15, 12, 0, 0);
    assert.equal(formatRelativeAge(now - 20_000, now), 'just now');
    assert.equal(formatRelativeAge(now - 3 * 60_000, now), '3m ago');
    assert.equal(formatRelativeAge(now - 2 * 60 * 60_000, now), '2h ago');
    assert.equal(formatRelativeAge(now - 26 * 60 * 60_000, now), 'yesterday');
    assert.equal(formatRelativeAge(now - 4 * 24 * 60 * 60_000, now), '4d ago');
  });
});

describe('spawnThreadParent', () => {
  test("finds the call that names the spawn, else uses the spawn's id", () => {
    const history = [
      {
        _tag: 'toolCall' as const,
        parentToolUseId: null,
        toolUseId: 'call-1',
        name: 'Task',
        input: '{}',
        truncated: false,
        spawnId: 'spawn-1',
      },
    ];
    assert.equal(spawnThreadParent(history, spawn('spawn-1', 'subagent')), 'call-1');
    assert.equal(spawnThreadParent(history, spawn('call-9', 'subagent')), 'call-9');
  });
});

describe('workflowPhases', () => {
  test('groups agents by phase and derives each phase state', () => {
    const phases = workflowPhases(
      workflow([
        agent({ index: 0, phaseIndex: 0, startedAt: 1_000, endedAt: 3_000 }),
        agent({ index: 1, phaseIndex: 1, state: 'running', startedAt: 3_000 }),
        agent({ index: 2, phaseIndex: 1, state: 'queued' }),
      ]),
      5_000,
    );
    assert.deepEqual(
      phases.map((phase) => [phase.title, phase.state, phase.agents.length, phase.durationMs]),
      [
        ['Context', 'completed', 1, 2_000],
        ['Audit', 'running', 2, 2_000],
      ],
    );
  });
});

describe('timelineBars', () => {
  test('scales bars from the first queue time to the latest end', () => {
    const bars = timelineBars(
      workflow([
        agent({ index: 0, queuedAt: 1_000, startedAt: 1_000, endedAt: 3_000 }),
        agent({ index: 1, state: 'running', queuedAt: 2_000, startedAt: 3_000 }),
      ]),
      5_000,
    );
    assert.deepEqual(
      bars.map((bar) => [bar.leftPct, bar.widthPct]),
      [
        [0, 50],
        [50, 50],
      ],
    );
  });

  test('a running agent past its last progress stretches the scale, not past it', () => {
    const bars = timelineBars(
      workflow([
        agent({ index: 0, queuedAt: 0, startedAt: 0, endedAt: 2_000 }),
        agent({ index: 1, state: 'running', startedAt: 2_000, lastProgressAt: 3_000 }),
      ]),
      10_000,
    );
    // The scale runs to `now` (10s); the finished agent keeps its true share of it.
    assert.deepEqual(
      bars.map((bar) => [bar.leftPct, bar.widthPct]),
      [
        [0, 20],
        [20, 80],
      ],
    );
  });

  test('a queued agent gets a minimum-width bar where it was queued', () => {
    const [bar] = timelineBars(
      workflow([agent({ index: 0, state: 'queued', queuedAt: 1_000 })]),
      1_000,
    );
    assert.deepEqual([bar?.leftPct, bar?.widthPct], [0, 2]);
  });
});

test('agentDurationMs prefers the reported duration, then runs to now', () => {
  assert.equal(agentDurationMs(agent({ index: 0, durationMs: 42 }), 0), 42);
  assert.equal(agentDurationMs(agent({ index: 0, state: 'running', startedAt: 10 }), 50), 40);
  assert.equal(agentDurationMs(agent({ index: 0, state: 'queued' }), 50), null);
});

test('formatElapsed', () => {
  assert.equal(formatElapsed(192_000), '3m 12s');
});

describe('spawnRunView', () => {
  test("a finished spawn reads finished even while its workflow's own status lags", () => {
    // Antigravity's run_workflow: the spawn completed; the workflow state never got a final update.
    const done = {
      ...spawn('wf', 'workflow', 'completed'),
      startedAt: 1_000,
      endedAt: 9_000,
      workflow: { ...workflow([]), tabs: ['script' as const], status: 'running' as const },
    };
    assert.deepEqual(spawnRunView(done, 60_000), {
      status: 'completed',
      running: false,
      elapsedMs: 8_000,
    });
  });

  test('a running spawn runs to now; a finished one without an end has no elapsed time', () => {
    assert.equal(
      spawnRunView({ ...spawn('s', 'shell'), startedAt: 1_000 }, 4_000).elapsedMs,
      3_000,
    );
    assert.equal(spawnRunView(spawn('s', 'shell', 'stopped'), 4_000).elapsedMs, null);
  });
});

test('workflowTracksAgents: only a Ledger or Timeline reports agents', () => {
  assert.equal(workflowTracksAgents(workflow([])), true);
  assert.equal(workflowTracksAgents({ ...workflow([]), tabs: ['script'] }), false);
});

describe('approvedPlanBuilding', () => {
  const plan: ApprovedPlanWire = {
    title: 'Swap controllers',
    markdown: '',
    version: 1,
    nativeSessionId: 'native-1',
    buildMode: 'auto-edit',
    approvedAt: 5_000,
  };
  const sent = (text: string, createdAt: number, delivery?: 'send' | 'steer' | 'queue') =>
    ({
      ...prompt(text),
      createdAt,
      ...(delivery === undefined ? {} : { delivery }),
    }) as LiveSdkEntryWire;
  const building = (history: readonly LiveSdkEntryWire[], busy = true) =>
    approvedPlanBuilding({ busy, approvedPlan: plan, history });

  test('the turn the plan was approved in is the build', () => {
    assert.equal(building([sent('Plan the swap', 1_000)]), true);
    // A steer joins the running build rather than open a new turn.
    assert.equal(
      building([sent('Plan the swap', 1_000), sent('also tests', 6_000, 'steer')]),
      true,
    );
    // Codex and Antigravity start the build themselves; their follow-up is not an Isagi prompt.
    assert.equal(building([sent('Plan the swap', 1_000), prompt('Proceed with the plan.')]), true);
  });

  test('a later turn is not the build, busy or not', () => {
    const later = [sent('Plan the swap', 1_000), sent('Now update the README', 9_000)];
    assert.equal(building(later), false);
    assert.equal(building(later, false), false);
    assert.equal(building([sent('Plan the swap', 1_000)], false), false);
  });

  test('history restored without stamps after a restart is no evidence of a build', () => {
    assert.equal(building([prompt('Plan the swap'), prompt('Now update the README')]), false);
  });

  test('without an approved plan nothing builds', () => {
    assert.equal(
      approvedPlanBuilding({ busy: true, approvedPlan: null, history: [sent('x', 1)] }),
      false,
    );
  });
});

describe('clearedOutputStart', () => {
  test('returns 0 before clear and hides cleared prefix when log only grows', () => {
    assert.equal(clearedOutputStart('line 1\nline 2\n', null), 0);
    const cleared = 'line 1\nline 2\n';
    assert.equal(clearedOutputStart(cleared, cleared), cleared.length);
    assert.equal(clearedOutputStart(`${cleared}line 3\n`, cleared), cleared.length);
  });

  test('reveals new lines even after the runtime trims the front at its tail cap', () => {
    const cleared = 'line 0001\nline 0002\nline 0003\nline 0004\n';
    // Front trimmed by "line 0001\n" and "line 0005\n" appended at the end (same total length).
    const trimmed = 'line 0002\nline 0003\nline 0004\nline 0005\n';
    const start = clearedOutputStart(trimmed, cleared);
    assert.equal(trimmed.slice(start), 'line 0005\n');
  });

  test('shows full log when the buffer completely rolls over past cleared text', () => {
    const cleared = 'old line 0001\nold line 0002\n';
    const rolled = 'brand new output 0001\nbrand new output 0002\n';
    assert.equal(clearedOutputStart(rolled, cleared), 0);
  });

  test('handles periodic 128 KB logs at the tail cap in linear time', () => {
    const line = 'polling...\n';
    const cap = 128 * 1024;
    const count = Math.floor(cap / line.length);
    const cleared = line.repeat(count);
    // Half the periodic buffer is trimmed from the front and a distinct tail is appended.
    const half = Math.floor(count / 2);
    const tail = 'done: 12345\n';
    const log = `${line.repeat(count - half)}${tail}`;
    const t0 = performance.now();
    const start = clearedOutputStart(log, cleared);
    const elapsedMs = performance.now() - t0;
    assert.equal(log.slice(start), tail);
    assert.ok(elapsedMs < 200, `expected linear time, took ${elapsedMs.toFixed(1)}ms`);
  });
});

describe('a working swarm', () => {
  const workingSwarm = {
    title: null,
    anchorToolUseId: null,
    status: 'live' as const,
    working: true,
    startedAt: null,
    members: [
      {
        name: 'api',
        conversationId: 'conv-api',
        role: 'agent' as const,
        job: null,
        model: null,
        state: 'working' as const,
        startedAt: null,
        briefSeq: null,
        workingSince: null,
      },
    ],
    messages: [],
  };
  const session = (overrides: Parameters<typeof snapshot>[0]) =>
    foldObservation(initialChatState, snapshot(overrides)).session!;

  test('blocks replacing the conversation, and says so only when nothing else does', () => {
    assert.equal(replacementBlock(session({})), null);
    assert.equal(replacementBlock(session({ swarm: workingSwarm })), 'swarm');
    assert.equal(replacementBlock(session({ swarm: { ...workingSwarm, working: false } })), null);
    assert.equal(replacementBlock(session({ swarm: workingSwarm, busy: true })), 'busy');
    assert.equal(replacementBlock(session({ backgroundTasks: 1 })), 'busy');
    assert.equal(replacementBlock(session({ spawns: [spawn('s', 'subagent')] })), 'busy');
  });

  test('its agents are not in "Waiting on N agents" or the Sub-agents section', () => {
    assert.equal(composerStatus(session({ swarm: workingSwarm }), []), null);
    const mixed = session({
      swarm: workingSwarm,
      busy: true,
      backgroundTasks: 1,
      spawns: [spawn('task-1', 'subagent')],
    });
    const status = composerStatus(mixed, []);
    assert.ok(status?.kind === 'background');
    assert.equal(status.byKind.subagent, 1);
    assert.deepEqual(
      spawnGroups(mixed.spawns).map((group) => [group.kind, group.running.length]),
      [['subagent', 1]],
    );
  });
});
