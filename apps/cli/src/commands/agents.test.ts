import assert from 'node:assert/strict';
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, test } from 'node:test';

import { Duration, Effect } from 'effect';

import type {
  AgentLatestTurn,
  AgentSessionStatusOutput,
  AgentSessionTurn,
} from '@isagi/shared/contracts';
import { RuntimeApiError, RuntimeTransportError } from '@isagi/shared/runtime-client';

import {
  fail,
  fakeRuntime,
  makeWarpClock,
  onlyJsonDocument,
  runIsagi,
} from '../testing/cli-harness.js';
import { agentWaitPollIntervalMs, classifyAgentWait } from './agents.js';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeTurn(overrides: Partial<AgentSessionTurn> = {}): AgentSessionTurn {
  return {
    seq: 1,
    startedAt: '2026-12-05T20:00:01.000Z',
    end: null,
    interrupted: false,
    ...overrides,
  };
}

function makeStatus(overrides: Partial<AgentSessionStatusOutput> = {}): AgentSessionStatusOutput {
  return {
    agentSessionId: 7,
    harness: 'claude',
    harnessSessionId: 'native-7',
    cwd: '/repo',
    mode: 'terminal',
    worktreeId: 3,
    surfaceId: 9,
    paneId: 12,
    live: true,
    activity: 'working',
    attention: 'working',
    blockedKind: null,
    turns: [],
    latestTurn: { status: 'none' },
    ...overrides,
  };
}

test('agents status, reply, history, and interrupt call their routes with exact params and queries', async () => {
  const statusOutput = makeStatus({ activity: 'idle', attention: 'idle' });
  const latestReply = {
    agentSessionId: 7,
    scope: 'latest',
    reply: 'All checks pass.',
    turn: makeTurn({ end: { at: '2026-12-05T20:00:05.000Z', outcome: 'ended' } }),
  };
  const allHistory = {
    agentSessionId: 7,
    scope: 'all',
    messages: [
      { role: 'user', text: 'Run checks' },
      { role: 'assistant', text: 'All checks pass.' },
    ],
  };

  const runtime = fakeRuntime({
    'agent-sessions.get-status': () => statusOutput,
    'agent-sessions.get-conversation': (_params, query) =>
      (query as { scope: string }).scope === 'all' ? allHistory : latestReply,
    'agent-sessions.interrupt': () => ({ agentSessionId: 7, interrupted: true }),
  });

  const statusRun = await runIsagi(['agents', 'status', '7', '--json'], { runtime });
  assert.equal(statusRun.code, 0, statusRun.stdout);
  assert.deepEqual(onlyJsonDocument(statusRun.stdout), statusOutput);

  const replyNoSince = await runIsagi(['agents', 'reply', '7', '--json'], { runtime });
  assert.equal(replyNoSince.code, 0, replyNoSince.stdout);
  assert.deepEqual(onlyJsonDocument(replyNoSince.stdout), latestReply);

  const replyWithSince = await runIsagi(
    ['agents', 'reply', '7', '--since', '2026-12-05T20:00:00.000Z', '--json'],
    { runtime },
  );
  assert.equal(replyWithSince.code, 0, replyWithSince.stdout);
  assert.deepEqual(onlyJsonDocument(replyWithSince.stdout), latestReply);

  const historyRun = await runIsagi(['agents', 'history', '7', '--json'], { runtime });
  assert.equal(historyRun.code, 0, historyRun.stdout);
  assert.deepEqual(onlyJsonDocument(historyRun.stdout), allHistory);

  const interruptRun = await runIsagi(['agents', 'interrupt', '7', '--json'], { runtime });
  assert.equal(interruptRun.code, 0, interruptRun.stdout);
  assert.deepEqual(onlyJsonDocument(interruptRun.stdout), { agentSessionId: 7, interrupted: true });

  assert.deepEqual(runtime.calls, [
    { endpointId: 'agent-sessions.get-status', args: [{ agentSessionId: 7 }, {}] },
    {
      endpointId: 'agent-sessions.get-conversation',
      args: [{ agentSessionId: 7 }, { scope: 'latest' }],
    },
    {
      endpointId: 'agent-sessions.get-conversation',
      args: [{ agentSessionId: 7 }, { scope: 'latest', since: '2026-12-05T20:00:00.000Z' }],
    },
    {
      endpointId: 'agent-sessions.get-conversation',
      args: [{ agentSessionId: 7 }, { scope: 'all' }],
    },
    { endpointId: 'agent-sessions.interrupt', args: [{ agentSessionId: 7 }] },
  ]);
});

test('agents send resolves inline, @file, explicit `-` stdin, `--` dash-prefixed text, and never touches unclosed stdin when omitted', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-cli-agents-')));
  roots.push(root);
  writeFileSync(join(root, 'prompt.md'), 'Review the diff\nline 2');

  const runtime = fakeRuntime({
    'agent-sessions.send-prompt': () => ({
      agentSessionId: 7,
      sentAt: '2026-12-05T20:00:00.000Z',
    }),
  });

  // 1. Inline prompt + repeatable --skill
  const inline = await runIsagi(
    ['agents', 'send', '7', 'hello world', '--skill', 'review', '--skill', 'plan', '--json'],
    { runtime, cwd: root },
  );
  assert.equal(inline.code, 0, inline.stdout);
  assert.deepEqual(onlyJsonDocument(inline.stdout), {
    agentSessionId: 7,
    sentAt: '2026-12-05T20:00:00.000Z',
  });

  // 2. @file + single --command
  const fromFile = await runIsagi(
    ['agents', 'send', '7', '@prompt.md', '--command', 'check', '--json'],
    { runtime, cwd: root },
  );
  assert.equal(fromFile.code, 0, fromFile.stdout);

  // 3. Explicit `-` reads CliIo.stdin verbatim
  const fromStdin = await runIsagi(['agents', 'send', '7', '-', '--json'], {
    runtime,
    cwd: root,
    stdin: Readable.from(['from pipe']),
  });
  assert.equal(fromStdin.code, 0, fromStdin.stdout);

  // 4. Omitted positional with unclosed never-ending stdin completes immediately without reading stdin
  let stdinReadCalled = false;
  const neverEndingStream = new Readable({
    read() {
      stdinReadCalled = true;
    },
  });
  const modifiersOnly = await runIsagi(['agents', 'send', '7', '--skill', 'review', '--json'], {
    runtime,
    cwd: root,
    stdin: neverEndingStream,
  });
  assert.equal(modifiersOnly.code, 0, modifiersOnly.stdout);
  assert.equal(stdinReadCalled, false);

  // 5. `--` before dash-prefixed inline prompt delivers it verbatim
  const dashPrefixed = await runIsagi(['agents', 'send', '7', '--json', '--', '-item'], {
    runtime,
    cwd: root,
  });
  assert.equal(dashPrefixed.code, 0, dashPrefixed.stdout);

  assert.deepEqual(runtime.calls, [
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [
        { agentSessionId: 7 },
        {
          prompt: 'hello world',
          modifiers: [
            { kind: 'skill', name: 'review' },
            { kind: 'skill', name: 'plan' },
          ],
        },
      ],
    },
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [
        { agentSessionId: 7 },
        {
          prompt: 'Review the diff\nline 2',
          modifiers: [{ kind: 'command', name: 'check' }],
        },
      ],
    },
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [{ agentSessionId: 7 }, { prompt: 'from pipe' }],
    },
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [{ agentSessionId: 7 }, { modifiers: [{ kind: 'skill', name: 'review' }] }],
    },
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [{ agentSessionId: 7 }, { prompt: '-item' }],
    },
  ]);
});

test('agents send and wait refuse invalid local files, bare `@`, stdin errors, and grammar violations with exit 2', async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-cli-agents-err-')));
  roots.push(root);
  const runtime = fakeRuntime({});

  // Missing @file
  const missingFile = await runIsagi(['agents', 'send', '7', '@missing.md', '--json'], {
    runtime,
    cwd: root,
  });
  assert.equal(missingFile.code, 2);
  const missingErr = (
    onlyJsonDocument(missingFile.stdout) as {
      error: { code: string; context: Record<string, unknown> };
    }
  ).error;
  assert.equal(missingErr.code, 'cli_usage_invalid');
  assert.equal(missingErr.context.argument, '<prompt>');
  assert.equal(missingErr.context.path, join(root, 'missing.md'));

  // Bare `@`
  const bareAt = await runIsagi(['agents', 'send', '7', '@', '--json'], { runtime, cwd: root });
  assert.equal(bareAt.code, 2);
  const bareAtErr = (
    onlyJsonDocument(bareAt.stdout) as { error: { code: string; context: Record<string, unknown> } }
  ).error;
  assert.equal(bareAtErr.code, 'cli_usage_invalid');
  assert.equal(bareAtErr.context.argument, '<prompt>');

  // Stdin stream error
  const brokenStdin = new Readable({
    read() {
      this.destroy(new Error('EIO: input/output error'));
    },
  });
  const stdinErrRun = await runIsagi(['agents', 'send', '7', '-', '--json'], {
    runtime,
    cwd: root,
    stdin: brokenStdin,
  });
  assert.equal(stdinErrRun.code, 2);
  const stdinErr = (
    onlyJsonDocument(stdinErrRun.stdout) as {
      error: { code: string; context: Record<string, unknown> };
    }
  ).error;
  assert.equal(stdinErr.code, 'cli_usage_invalid');
  assert.equal(stdinErr.context.argument, '<prompt>');
  assert.equal(stdinErr.context.source, 'stdin');

  // Repeated --command
  const repeatedCmd = await runIsagi(
    ['agents', 'send', '7', '--command', 'a', '--command', 'b', '--json'],
    { runtime },
  );
  assert.equal(repeatedCmd.code, 2);
  const repeatedCmdErr = (
    onlyJsonDocument(repeatedCmd.stdout) as {
      error: { code: string; message: string; context: Record<string, unknown> };
    }
  ).error;
  assert.equal(repeatedCmdErr.code, 'cli_usage_invalid');
  assert.equal(repeatedCmdErr.message, '--command at most 1 value, got "2 occurrences".');
  assert.equal(repeatedCmdErr.context.flag, '--command');

  // --skill + --command mutually exclusive
  const conflict = await runIsagi(
    ['agents', 'send', '7', '--skill', 'a', '--command', 'b', '--json'],
    { runtime },
  );
  assert.equal(conflict.code, 2);
  const conflictErr = (
    onlyJsonDocument(conflict.stdout) as {
      error: { code: string; message: string; context: Record<string, unknown> };
    }
  ).error;
  assert.equal(conflictErr.code, 'cli_usage_invalid');
  assert.equal(conflictErr.message, 'Pass at most one of --skill, --command.');
  assert.deepEqual(conflictErr.context.flags, ['--skill', '--command']);

  // --timeout without --wait
  const timeoutNoWait = await runIsagi(['agents', 'send', '7', '--timeout', '30', '--json'], {
    runtime,
  });
  assert.equal(timeoutNoWait.code, 2);
  const timeoutErr = (
    onlyJsonDocument(timeoutNoWait.stdout) as { error: { code: string; message: string } }
  ).error;
  assert.equal(timeoutErr.code, 'cli_usage_invalid');
  assert.equal(timeoutErr.message, '--timeout requires --wait.');

  // Invalid --since
  const badSince = await runIsagi(['agents', 'wait', '7', '--since', 'not-a-date', '--json'], {
    runtime,
  });
  assert.equal(badSince.code, 2);
  assert.equal(
    (onlyJsonDocument(badSince.stdout) as { error: { code: string } }).error.code,
    'cli_usage_invalid',
  );

  assert.equal(runtime.calls.length, 0);
});

test('classifyAgentWait prioritizes settled/interrupted latestTurn over blocked and ignores session-wide activity interrupted', () => {
  const endedTurn = makeTurn({ end: { at: '2026-12-05T20:00:05.000Z', outcome: 'ended' } });
  const endedWhileBlocked = makeStatus({
    live: true,
    activity: 'blocked',
    blockedKind: 'permission',
    latestTurn: { status: 'ended', turn: endedTurn },
  });
  assert.deepEqual(classifyAgentWait(endedWhileBlocked, null), {
    kind: 'ended',
    turn: endedTurn,
  });

  // Session-wide activity 'interrupted' with latestTurn 'none' must NOT settle as interrupted.
  const priorInterruptOnly = makeStatus({
    live: true,
    activity: 'interrupted',
    attention: 'waiting',
    blockedKind: null,
    latestTurn: { status: 'none' },
  });
  assert.equal(classifyAgentWait(priorInterruptOnly, '2026-12-05T20:01:00.000Z'), null);

  // Blocked without live=true must NOT settle as blocked.
  const deadBlocked = makeStatus({
    live: false,
    activity: 'blocked',
    blockedKind: 'question',
    latestTurn: { status: 'none' },
  });
  assert.equal(classifyAgentWait(deadBlocked, null), null);
});

test('agents wait polls at 500 ms and handles ended (reply + degraded + hard error), failed, interrupted, and blocked outcomes', async () => {
  const endedTurn = makeTurn({ end: { at: '2026-12-05T20:00:05.000Z', outcome: 'ended' } });
  const endedStatus = makeStatus({
    activity: 'idle',
    attention: 'idle',
    latestTurn: { status: 'ended', turn: endedTurn },
  });

  // 1. ended with reply
  {
    const statuses = [
      makeStatus({ latestTurn: { status: 'none' } }),
      makeStatus({ latestTurn: { status: 'open', turn: makeTurn() } }),
      endedStatus,
    ];
    let i = 0;
    const runtime = fakeRuntime({
      'agent-sessions.get-status': () => statuses[i++]!,
      'agent-sessions.get-conversation': () => ({
        agentSessionId: 7,
        scope: 'latest',
        reply: 'Done.',
        turn: endedTurn,
      }),
    });
    const warp = makeWarpClock(1_000);
    const run = await runIsagi(
      ['agents', 'wait', '7', '--since', '2026-12-05T20:00:00.000Z', '--json'],
      { runtime, clock: warp.clock },
    );
    assert.equal(run.code, 0, run.stdout);
    assert.deepEqual(onlyJsonDocument(run.stdout), {
      outcome: 'ended',
      agentSessionId: 7,
      since: '2026-12-05T20:00:00.000Z',
      turn: endedTurn,
      reply: 'Done.',
      status: endedStatus,
    });
    assert.deepEqual(warp.sleeps, [agentWaitPollIntervalMs, agentWaitPollIntervalMs]);
    assert.equal(runtime.calls.length, 4);
  }

  // 2. ended with conversation_unavailable degrades to exit 0 with reply: null and replyUnavailable
  {
    const runtime = fakeRuntime({
      'agent-sessions.get-status': () => endedStatus,
      'agent-sessions.get-conversation': () =>
        fail(
          new RuntimeApiError({
            endpointId: 'agent-sessions.get-conversation',
            apiError: {
              code: 'conversation_unavailable',
              status: 409,
              message: 'Native source unreadable.',
              requestId: 'req-1',
              data: { reason: 'native_source_unreadable' },
            },
          }),
        ),
    });
    const run = await runIsagi(['agents', 'wait', '7', '--json'], { runtime });
    assert.equal(run.code, 0, run.stdout);
    assert.deepEqual(onlyJsonDocument(run.stdout), {
      outcome: 'ended',
      agentSessionId: 7,
      since: null,
      turn: endedTurn,
      reply: null,
      replyUnavailable: 'native_source_unreadable',
      status: endedStatus,
    });
  }

  // 3. ended exits 1 on transport error or 404 during post-ended conversation fetch
  for (const error of [
    new RuntimeTransportError({
      endpointId: 'agent-sessions.get-conversation',
      cause: new TypeError('fetch failed'),
    }),
    new RuntimeApiError({
      endpointId: 'agent-sessions.get-conversation',
      apiError: {
        code: 'agent_session_not_found',
        status: 404,
        message: 'Agent session 7 not found.',
        requestId: 'req-404',
      },
    }),
  ]) {
    const runtime = fakeRuntime({
      'agent-sessions.get-status': () => endedStatus,
      'agent-sessions.get-conversation': () => fail(error),
    });
    const run = await runIsagi(['agents', 'wait', '7', '--json'], { runtime });
    assert.equal(run.code, 1, error._tag);
  }

  // 4. Non-ended settled outcomes (zero conversation requests)
  const settledCases: ReadonlyArray<{
    readonly name: string;
    readonly status: AgentSessionStatusOutput;
    readonly expected: Record<string, unknown>;
  }> = [
    {
      name: 'failed (harness_error)',
      status: makeStatus({
        activity: 'error',
        attention: 'error',
        latestTurn: {
          status: 'failed',
          reason: 'harness_error',
          turn: makeTurn({
            end: { at: '2026-12-05T20:00:05.000Z', outcome: 'failed', reason: 'harness_error' },
          }),
        },
      }),
      expected: {
        outcome: 'failed',
        reason: 'harness_error',
      },
    },
    {
      name: 'failed (new_start_supersedes)',
      status: makeStatus({
        latestTurn: {
          status: 'failed',
          reason: 'new_start_supersedes',
          turn: makeTurn({
            end: {
              at: '2026-12-05T20:00:05.000Z',
              outcome: 'failed',
              reason: 'new_start_supersedes',
            },
          }),
        },
      }),
      expected: {
        outcome: 'failed',
        reason: 'new_start_supersedes',
      },
    },
    {
      name: 'interrupted (user_interrupt)',
      status: makeStatus({
        activity: 'interrupted',
        attention: 'waiting',
        latestTurn: { status: 'open', turn: makeTurn({ interrupted: true }) },
      }),
      expected: {
        outcome: 'interrupted',
        reason: 'user_interrupt',
      },
    },
    {
      name: 'interrupted (session_died from turn)',
      status: makeStatus({
        live: false,
        activity: 'idle',
        attention: 'idle',
        latestTurn: {
          status: 'failed',
          reason: 'session_died',
          turn: makeTurn({
            end: { at: '2026-12-05T20:00:05.000Z', outcome: 'failed', reason: 'session_died' },
          }),
        },
      }),
      expected: {
        outcome: 'interrupted',
        reason: 'session_died',
      },
    },
    {
      name: 'interrupted (session_died from died_before_start)',
      status: makeStatus({
        live: false,
        activity: 'idle',
        attention: 'idle',
        latestTurn: { status: 'died_before_start', recordedAt: '2026-12-05T20:00:02.000Z' },
      }),
      expected: {
        outcome: 'interrupted',
        reason: 'session_died',
        turn: null,
      },
    },
    {
      name: 'blocked (permission)',
      status: makeStatus({
        live: true,
        activity: 'blocked',
        attention: 'waiting',
        blockedKind: 'permission',
        latestTurn: { status: 'open', turn: makeTurn() },
      }),
      expected: {
        outcome: 'blocked',
        blockedKind: 'permission',
      },
    },
  ];

  for (const item of settledCases) {
    const runtime = fakeRuntime({
      'agent-sessions.get-status': () => item.status,
    });
    const run = await runIsagi(['agents', 'wait', '7', '--json'], { runtime });
    assert.equal(run.code, 0, item.name);
    const doc = onlyJsonDocument(run.stdout) as Record<string, unknown>;
    assert.equal(doc.agentSessionId, 7, item.name);
    assert.equal(doc.since, null, item.name);
    for (const [key, value] of Object.entries(item.expected)) {
      assert.deepEqual(doc[key], value, `${item.name}: ${key}`);
    }
    assert.equal(runtime.calls.length, 1, item.name);
  }
});

test('agents wait clamps final sleep to remainingMs and returns outcome "timeout" with exit 0', async () => {
  const openTurn = makeTurn();
  const workingStatus = makeStatus({
    latestTurn: { status: 'open', turn: openTurn },
  });

  // First verify exact 500 ms ticks for --timeout 2 -> [500, 500, 500, 500].
  let pollCount = 0;
  const warp = makeWarpClock(10_000);
  const runtime = fakeRuntime({
    'agent-sessions.get-status': () => {
      pollCount += 1;
      return workingStatus;
    },
  });

  const exactRun = await runIsagi(['agents', 'wait', '7', '--timeout', '2', '--json'], {
    runtime,
    clock: warp.clock,
  });
  assert.equal(exactRun.code, 0, exactRun.stdout);
  assert.deepEqual(onlyJsonDocument(exactRun.stdout), {
    outcome: 'timeout',
    agentSessionId: 7,
    since: null,
    turn: openTurn,
    status: workingStatus,
  });
  assert.deepEqual(warp.sleeps, [500, 500, 500, 500]);
  assert.equal(pollCount, 5);
  assert.equal(warp.nowMs(), 12_000);

  // Now verify clamped final sleep when wall time advances mid-poll (e.g. 200 ms HTTP latency).
  let now = 5_000;
  const recordedSleeps: number[] = [];
  const latencyClock = {
    currentTimeMillisUnsafe: () => now,
    currentTimeMillis: Effect.sync(() => now),
    currentTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    currentTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    monotonicTimeNanosUnsafe: () => BigInt(now) * 1_000_000n,
    monotonicTimeNanos: Effect.sync(() => BigInt(now) * 1_000_000n),
    sleep: (duration: Duration.Duration) =>
      Effect.sync(() => {
        const ms = Duration.toMillis(duration);
        recordedSleeps.push(ms);
        now += ms;
      }),
  };
  let latencyPolls = 0;
  const latencyRuntime = fakeRuntime({
    'agent-sessions.get-status': () => {
      latencyPolls += 1;
      if (latencyPolls === 1) now += 200;
      return workingStatus;
    },
  });
  const clampedRun = await runIsagi(['agents', 'wait', '7', '--timeout', '1', '--json'], {
    runtime: latencyRuntime,
    clock: latencyClock,
  });
  assert.equal(clampedRun.code, 0, clampedRun.stdout);
  assert.equal((onlyJsonDocument(clampedRun.stdout) as { outcome: string }).outcome, 'timeout');
  assert.deepEqual(recordedSleeps, [500, 300]);
  assert.equal(now, 6_000);
});

test('agents send --wait uses sentAt as since and does not inherit a prior turn interrupt', async () => {
  const sentAt = '2026-12-05T20:05:00.000Z';
  const newTurn = makeTurn({
    seq: 2,
    startedAt: '2026-12-05T20:05:01.000Z',
    end: { at: '2026-12-05T20:05:04.000Z', outcome: 'ended' },
    interrupted: false,
  });
  const statuses: AgentSessionStatusOutput[] = [
    // Poll 1: session still shows activity 'interrupted' from prior turn, but latestTurn since sentAt is 'none'.
    makeStatus({
      activity: 'interrupted',
      attention: 'waiting',
      latestTurn: { status: 'none' },
    }),
    // Poll 2: new turn started and is open (not interrupted).
    makeStatus({
      activity: 'working',
      attention: 'working',
      latestTurn: {
        status: 'open',
        turn: makeTurn({ seq: 2, startedAt: '2026-12-05T20:05:01.000Z' }),
      },
    }),
    // Poll 3: new turn ended cleanly.
    makeStatus({
      activity: 'idle',
      attention: 'idle',
      latestTurn: { status: 'ended', turn: newTurn } satisfies AgentLatestTurn,
    }),
  ];
  let pollIndex = 0;
  const runtime = fakeRuntime({
    'agent-sessions.send-prompt': () => ({ agentSessionId: 7, sentAt }),
    'agent-sessions.get-status': () => statuses[pollIndex++]!,
    'agent-sessions.get-conversation': () => ({
      agentSessionId: 7,
      scope: 'latest',
      reply: 'Followed up cleanly.',
      turn: newTurn,
    }),
  });
  const warp = makeWarpClock(20_000);

  const run = await runIsagi(
    ['agents', 'send', '7', 'Try another approach', '--wait', '--timeout', '30', '--json'],
    { runtime, clock: warp.clock },
  );
  assert.equal(run.code, 0, run.stdout);
  assert.deepEqual(onlyJsonDocument(run.stdout), {
    outcome: 'ended',
    agentSessionId: 7,
    since: sentAt,
    turn: newTurn,
    reply: 'Followed up cleanly.',
    status: statuses[2],
  });
  assert.deepEqual(warp.sleeps, [500, 500]);
  assert.deepEqual(runtime.calls, [
    {
      endpointId: 'agent-sessions.send-prompt',
      args: [{ agentSessionId: 7 }, { prompt: 'Try another approach' }],
    },
    { endpointId: 'agent-sessions.get-status', args: [{ agentSessionId: 7 }, { since: sentAt }] },
    { endpointId: 'agent-sessions.get-status', args: [{ agentSessionId: 7 }, { since: sentAt }] },
    { endpointId: 'agent-sessions.get-status', args: [{ agentSessionId: 7 }, { since: sentAt }] },
    {
      endpointId: 'agent-sessions.get-conversation',
      args: [{ agentSessionId: 7 }, { scope: 'latest', since: sentAt }],
    },
  ]);
});

test('agents list sends only the filters given and refuses an unknown attention state', async () => {
  const listed = { agentSessions: [] };
  const runtime = fakeRuntime({ 'agent-sessions.list': () => listed });

  const all = await runIsagi(['agents', 'list', '--json'], { runtime });
  assert.equal(all.code, 0, all.stdout);
  assert.deepEqual(onlyJsonDocument(all.stdout), listed);

  const filtered = await runIsagi(
    ['agents', 'list', '--worktree', '3', '--surface', '7', '--attention', 'waiting', '--json'],
    { runtime },
  );
  assert.equal(filtered.code, 0, filtered.stdout);

  const invalid = await runIsagi(['agents', 'list', '--attention', 'sleeping', '--json'], {
    runtime,
  });
  assert.notEqual(invalid.code, 0);
  assert.equal(
    (onlyJsonDocument(invalid.stdout) as { error: { code: string } }).error.code,
    'cli_usage_invalid',
  );

  assert.deepEqual(runtime.calls, [
    { endpointId: 'agent-sessions.list', args: [{}] },
    {
      endpointId: 'agent-sessions.list',
      args: [{ worktreeId: 3, surfaceId: 7, attention: 'waiting' }],
    },
  ]);
});

test('agents mode switches from the controller the pane shows now', async () => {
  const runtime = fakeRuntime({
    'agent-sessions.get-status': () => makeStatus({ surfaceId: 9, paneId: 12 }),
    'surfaces.get': () => ({
      id: 9,
      panes: [
        { id: 11, session: { kind: 'terminal_session', terminalSession: { id: 4 } } },
        {
          id: 12,
          session: {
            kind: 'agent_session',
            agentSession: {
              id: 7,
              interaction: { mode: 'terminal', generation: 2, fluidcast: 'available' },
              processIncarnation: 'pty:5',
            },
          },
        },
      ],
    }),
    'agent-sessions.set-interaction-mode': () => ({
      mode: 'fluidcast',
      fluidcastSessionId: 'fc-1',
    }),
  });

  const switched = await runIsagi(['agents', 'mode', '7', 'fluidcast', '--json'], { runtime });
  assert.equal(switched.code, 0, switched.stdout);
  assert.deepEqual(onlyJsonDocument(switched.stdout), {
    agentSessionId: 7,
    mode: 'fluidcast',
    fluidcastSessionId: 'fc-1',
  });
  assert.deepEqual(runtime.calls, [
    { endpointId: 'agent-sessions.get-status', args: [{ agentSessionId: 7 }, {}] },
    { endpointId: 'surfaces.get', args: [{ surfaceId: 9 }] },
    {
      endpointId: 'agent-sessions.set-interaction-mode',
      args: [
        { agentSessionId: 7 },
        {
          mode: 'fluidcast',
          from: { generation: 2, fluidcastSessionId: null, processIncarnation: 'pty:5' },
        },
      ],
    },
  ]);
});

test('agents mode refuses an agent no pane holds without asking the runtime to switch', async () => {
  const runtime = fakeRuntime({
    'agent-sessions.get-status': () => makeStatus({ surfaceId: null, paneId: null }),
  });

  const refused = await runIsagi(['agents', 'mode', '7', 'terminal', '--json'], { runtime });
  assert.notEqual(refused.code, 0);
  assert.equal(
    (onlyJsonDocument(refused.stdout) as { error: { code: string } }).error.code,
    'agent_session_not_found',
  );
  assert.deepEqual(
    runtime.calls.map((call) => call.endpointId),
    ['agent-sessions.get-status'],
  );
});

test('agents mode supports gui with --default persisting harness interface', async () => {
  const runtime = fakeRuntime({
    'agent-sessions.get-status': () => makeStatus({ surfaceId: 9, paneId: 12 }),
    'surfaces.get': () => ({
      id: 9,
      panes: [
        {
          id: 12,
          session: {
            kind: 'agent_session',
            agentSession: {
              id: 7,
              interaction: {
                mode: 'terminal',
                generation: 2,
                fluidcast: 'available',
                guiSupported: true,
              },
              processIncarnation: 'pty:5',
            },
          },
        },
      ],
    }),
    'agent-sessions.set-interaction-mode': () => ({
      mode: 'gui',
      generation: 3,
      fluidcastSessionId: null,
      executionId: 'sdk-exec-1',
    }),
  });

  const switched = await runIsagi(['agents', 'mode', '7', 'gui', '--default', '--json'], {
    runtime,
  });
  assert.equal(switched.code, 0, switched.stdout);
  assert.deepEqual(onlyJsonDocument(switched.stdout), {
    agentSessionId: 7,
    mode: 'gui',
    generation: 3,
    fluidcastSessionId: null,
    executionId: 'sdk-exec-1',
  });
  assert.deepEqual(runtime.calls[2], {
    endpointId: 'agent-sessions.set-interaction-mode',
    args: [
      { agentSessionId: 7 },
      {
        mode: 'gui',
        from: { generation: 2, fluidcastSessionId: null, processIncarnation: 'pty:5' },
        persistDefault: true,
      },
    ],
  });
});

test('agents send maps agent_in_voice_mode to gui/terminal return guidance', async () => {
  const runtime = fakeRuntime({
    'agent-sessions.send-prompt': () =>
      fail(
        new RuntimeApiError({
          endpointId: 'agent-sessions.send-prompt',
          apiError: {
            status: 409,
            code: 'agent_in_voice_mode',
            message: 'Agent session 7 is in fluidcast voice mode.',
            requestId: 'req-voice-1',
            data: { agentSessionId: 7, mode: 'fluidcast' },
          },
        }),
      ),
  });

  const refused = await runIsagi(['agents', 'send', '7', 'hello', '--json'], { runtime });
  assert.notEqual(refused.code, 0);
  const doc = onlyJsonDocument(refused.stdout) as {
    error: { code: string; recovery: string };
  };
  assert.equal(doc.error.code, 'agent_in_voice_mode');
  assert.match(doc.error.recovery, /isagi agents mode <agentSessionId> gui/);
  assert.match(doc.error.recovery, /terminal/);
});

test('agents mode refuses --default with fluidcast before calling the runtime', async () => {
  const runtime = fakeRuntime({});
  const refused = await runIsagi(['agents', 'mode', '7', 'fluidcast', '--default', '--json'], {
    runtime,
  });
  assert.equal(refused.code, 2);
  assert.equal(runtime.calls.length, 0);
});
