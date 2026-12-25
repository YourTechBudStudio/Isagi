import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ApprovedPlanWire, LiveSdkEntryWire, SpawnRecordWire } from '@isagi/shared/contracts';

import { formatRelativeAge } from '../../copy/index.js';
import {
  agentDurationMs,
  approvedPlanBuilding,
  clearedOutputStart,
  jobElapsed,
  jobTimeText,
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
  stretches: [{ state: 'running', startedAt: 0 }],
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
  tabs: ['ledger', 'timeline', 'script'],
  script: null,
  scriptLanguage: 'javascript',
  phases: [
    { index: 0, title: 'Context', kind: null },
    { index: 1, title: 'Audit', kind: 'parallel' },
  ],
  agents,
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
      {
        ...spawn('done-old', 'shell', 'completed'),
        stretches: [{ state: 'ended', startedAt: 100, endedAt: 200 }],
      },
      {
        ...spawn('run-old', 'shell', 'running'),
        stretches: [{ state: 'running', startedAt: 300 }],
      },
      {
        ...spawn('done-new', 'shell', 'failed'),
        stretches: [{ state: 'ended', startedAt: 150, endedAt: 500 }],
      },
      {
        ...spawn('run-new', 'shell', 'running'),
        stretches: [{ state: 'running', startedAt: 400 }],
      },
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
      { ...spawn('r1', 'subagent', 'running'), stretches: [{ state: 'running', startedAt: 500 }] },
      {
        ...spawn('d1', 'subagent', 'completed'),
        stretches: [{ state: 'ended', startedAt: 100, endedAt: 150 }],
      },
      {
        ...spawn('d2', 'subagent', 'completed'),
        stretches: [{ state: 'ended', startedAt: 200, endedAt: 250 }],
      },
      {
        ...spawn('d3', 'subagent', 'failed'),
        stretches: [{ state: 'ended', startedAt: 300, endedAt: 350 }],
      },
      {
        ...spawn('d4', 'subagent', 'stopped'),
        stretches: [{ state: 'ended', startedAt: 400, endedAt: 450 }],
      },
    ]);
    assert.equal(fiveMixed[0]?.splitFinished, false);

    const sixAllRunning = spawnGroups(
      Array.from({ length: 6 }, (_, index) => ({
        ...spawn(`r${index}`, 'subagent', 'running'),
        stretches: [{ state: 'running' as const, startedAt: index * 100 }],
      })),
    );
    assert.equal(sixAllRunning[0]?.splitFinished, false);
    assert.equal(sixAllRunning[0]?.running.length, 6);

    const sixMixed = spawnGroups([
      { ...spawn('r1', 'subagent', 'running'), stretches: [{ state: 'running', startedAt: 600 }] },
      ...Array.from({ length: 5 }, (_, index) => ({
        ...spawn(`d${index}`, 'subagent', 'completed'),
        stretches: [{ state: 'ended' as const, startedAt: index * 100, endedAt: index * 100 + 50 }],
      })),
    ]);
    assert.equal(sixMixed[0]?.splitFinished, true);
    assert.equal(sixMixed[0]?.running.length, 1);
    assert.equal(sixMixed[0]?.finished.length, 5);
  });
});

describe('spawnLastActivityAt and formatRelativeAge', () => {
  test('takes the newest known time and formats compact relative ages', () => {
    const running = {
      ...spawn('s1', 'shell', 'running'),
      stretches: [{ state: 'running' as const, startedAt: 1_000 }],
    };
    const finished = {
      ...spawn('s2', 'subagent', 'completed'),
      stretches: [{ state: 'ended' as const, startedAt: 1_000, endedAt: 5_000 }],
    };
    assert.equal(spawnLastActivityAt(running), 1_000);
    assert.equal(spawnLastActivityAt(finished), 5_000);
    const cutOff = (startedAt: number | null, lastSeenAt: number | null) => ({
      ...spawn('s3', 'subagent', 'stopped'),
      stretches: [{ state: 'endUnknown' as const, startedAt, lastSeenAt }],
    });
    assert.equal(spawnLastActivityAt(cutOff(1_000, 3_000)), 3_000);
    assert.equal(spawnLastActivityAt(cutOff(null, null)), null);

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
  const run = (agents: readonly WorkflowAgent[]) => ({
    stretches: [{ state: 'running' as const, startedAt: 1_000 }],
    workflow: workflow(agents),
  });
  test('scales bars from the first queue time to the latest end', () => {
    const bars = timelineBars(
      run([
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
      run([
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
    const [bar] = timelineBars(run([agent({ index: 0, state: 'queued', queuedAt: 1_000 })]), 1_000);
    assert.deepEqual([bar?.leftPct, bar?.widthPct], [0, 2]);
  });
});

test('agentDurationMs prefers the reported duration, then runs to now', () => {
  assert.equal(agentDurationMs(agent({ index: 0, durationMs: 42 }), 0), 42);
  assert.equal(agentDurationMs(agent({ index: 0, state: 'running', startedAt: 10 }), 50), 40);
  assert.equal(agentDurationMs(agent({ index: 0, state: 'queued' }), 50), null);
});

describe('job times', () => {
  const finished = (startedAt: number, endedAt: number) =>
    ({ state: 'ended', startedAt, endedAt }) as const;

  test('add up the stretches a job worked, without the gaps between them', () => {
    const revived = [finished(1_000, 61_000), { state: 'running', startedAt: 9_000_000 }] as const;
    assert.deepEqual(jobElapsed(revived, 9_040_000), { ms: 100_000, atLeast: false });
  });

  test('are a minimum where a stretch was cut off or has no start, and absent when nothing is timed', () => {
    const cutOff = { state: 'endUnknown', startedAt: 1_000, lastSeenAt: 61_000 } as const;
    assert.deepEqual(jobElapsed([cutOff], 9_000_000), { ms: 60_000, atLeast: true });
    const untimed = { state: 'endUnknown', startedAt: 1_000, lastSeenAt: null } as const;
    assert.equal(jobElapsed([untimed], 9_000_000), null);
    assert.deepEqual(jobElapsed([untimed, finished(5_000, 7_000)], 9_000_000), {
      ms: 2_000,
      atLeast: true,
    });
    assert.equal(jobElapsed([{ state: 'running', startedAt: null }], 9_000_000), null);
  });

  test('read as whole seconds, minutes or hours', () => {
    const text = (ms: number, atLeast = false) => jobTimeText({ ms, atLeast });
    assert.equal(text(400), '<1s');
    assert.equal(text(59_900), '59s');
    assert.equal(text(192_000), '3m 12s');
    assert.equal(text(11_100_000), '3h 05m');
    assert.equal(text(60_000, true), 'at least 1m 00s');
  });

  test('a clock behind the runtime never shows a negative time', () => {
    assert.deepEqual(jobElapsed([{ state: 'running', startedAt: 5_000 }], 4_000), {
      ms: 0,
      atLeast: false,
    });
  });
});

test("spawnRunView reads the spawn's status and stretches", () => {
  const done = {
    ...spawn('wf', 'workflow', 'completed'),
    stretches: [{ state: 'ended' as const, startedAt: 1_000, endedAt: 9_000 }],
  };
  assert.deepEqual(spawnRunView(done, 60_000), {
    status: 'completed',
    running: false,
    elapsedMs: 8_000,
    atLeast: false,
  });
  assert.equal(spawnRunView(spawn('s', 'shell'), 4_000).elapsedMs, 4_000);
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
    span: { state: 'running' as const, startedAt: null },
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
