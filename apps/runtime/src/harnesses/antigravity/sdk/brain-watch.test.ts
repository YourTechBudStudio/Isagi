/**
 * The `brain/` reader and live watcher over a temporary home laid out as agy 1.5.24 writes it (record shapes taken
 * from real files; contents are synthetic). Nothing here reads the real `~/.gemini`.
 */
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect, Fiber, Stream } from 'effect';

import { makeFiberProbe, makeLogCapture } from '../../../../test/test-support.js';
import { agyBrainPaths, agyTranscriptPaths } from '../paths.js';
import { parseAgyTranscript } from '../transcript.js';
import { classifyUpstreamError, endsOnPendingWake, goDurationMs } from './brain-records.js';
import { message, spawned, steps, subagent, withHome, writeJson } from './brain-testing.js';
import {
  currentParentStepIndex,
  hasPendingHighPriorityWake,
  readAntigravitySubagents,
  readAntigravitySubagentStates,
  readBackgroundTaskRecords,
  readParentErrorAfterStep,
  subagentStepCursor,
  watchAntigravityBrain,
  type AgyBrainEvent,
} from './brain-watch.js';

const root = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';
const childA = '21827784-720f-4149-8bc7-7a40f18ba9ce';
const childB = '033557b9-a12b-4779-a4ce-65ebaa9fe8ea';
const grandchild = 'cb1db909-0000-4000-8000-000000000001';
const killed = 'fe5185c2-0000-4000-8000-000000000002';

test('subagents: linked to the spawning call, status on report-back or kill, nested, cycles and junk skipped', () =>
  withHome(async (home) => {
    spawned(home, root, childA, 'call_A');
    spawned(home, root, childB, 'call_B');
    spawned(home, childA, grandchild, 'call_G');
    subagent(home, root, killed, 'SUBAGENT_STATE_KILLED');
    // childA reported back to the root; childB did not.
    message(home, {
      inbox: root,
      sender: childA,
      toolCall: { id: 'call_send', name: 'send_message' },
    });
    // A cycle: the grandchild lists the root as its own subagent.
    subagent(home, grandchild, root);
    // Junk that must be ignored.
    const subagents = agyBrainPaths(root, home).subagents;
    writeFileSync(join(subagents, 'broken.json'), '{"conversationId":');
    writeJson(join(subagents, 'escape.json'), { conversationId: '../../etc' });
    writeJson(agyBrainPaths(root, home).readMarkers, {});
    mkdirSync(join(agyBrainPaths(root, home).messages, 'undelivered'), { recursive: true });
    steps(home, childA, [
      { step_index: 0, type: 'USER_INPUT', content: 'go', truncated_fields: [] },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'ping', tool_calls: [] },
    ]);

    const found = await Effect.runPromise(readAntigravitySubagents(root, { home }));
    const summary = found.map((entry) => ({
      id: entry.conversationId,
      parent: entry.parentConversationId,
      call: entry.parentToolCallId,
      status: entry.status,
      steps: entry.steps.length,
    }));
    assert.deepEqual(
      summary.sort((left, right) => left.id.localeCompare(right.id)),
      [
        { id: childB, parent: root, call: 'call_B', status: 'running', steps: 0 },
        { id: childA, parent: root, call: 'call_A', status: 'completed', steps: 2 },
        { id: grandchild, parent: childA, call: 'call_G', status: 'running', steps: 0 },
        { id: killed, parent: root, call: null, status: 'stopped', steps: 0 },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    assert.equal(found.find((entry) => entry.conversationId === childA)?.role, 'Role 2182');
    // The states alone: the same subagents, without their transcripts.
    const states = await Effect.runPromise(readAntigravitySubagentStates(root, { home }));
    assert.deepEqual(
      states.map((entry) => [entry.conversationId, entry.status]),
      found.map((entry) => [entry.conversationId, entry.status]),
    );
    assert.ok(states.every((entry) => !('steps' in entry)));
  }));

test('subagents: a missing brain folder or a non-ID root reads as none', () =>
  withHome(async (home) => {
    assert.deepEqual(await Effect.runPromise(readAntigravitySubagents(root, { home })), []);
    assert.deepEqual(await Effect.runPromise(readAntigravitySubagents('..', { home })), []);
  }));

test('pending wake: an unread high-priority inbox message, or a trailing non-low SYSTEM_MESSAGE', () =>
  withHome(async (home) => {
    const pending = () => Effect.runPromise(hasPendingHighPriorityWake(root, { home }));
    assert.equal(await pending(), false);
    message(home, { inbox: root, sender: childA, priority: 'MESSAGE_PRIORITY_LOW' });
    assert.equal(await pending(), false, 'a low-priority message wakes nothing');
    const high = message(home, { inbox: root, sender: childA });
    assert.equal(await pending(), true);
    writeJson(agyBrainPaths(root, home).readMarkers, { [high]: true });
    assert.equal(await pending(), false, 'delivered');
    const system = (priority: string) => ({
      step_index: 5,
      type: 'SYSTEM_MESSAGE',
      content: `The following is a <SYSTEM_MESSAGE> ... [Message] timestamp=2026-12-04T17:34:32Z sender=${childA} priority=${priority} content=done`,
    });
    steps(home, root, [system('MESSAGE_PRIORITY_HIGH')]);
    assert.equal(await pending(), true, 'delivered but not yet answered');
    steps(home, root, [{ step_index: 6, type: 'PLANNER_RESPONSE', content: 'ok' }]);
    assert.equal(await pending(), false, 'answered');
  }));

test('endsOnPendingWake: low-priority or unmarked trailing system messages are not wakes', () => {
  const tail = (content: string) =>
    parseAgyTranscript(JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', content }));
  assert.equal(endsOnPendingWake(tail('[Message] priority=MESSAGE_PRIORITY_LOW content=x')), false);
  assert.equal(endsOnPendingWake(tail('a notice with no priority')), false);
  assert.equal(
    endsOnPendingWake(
      tail('[Message] priority=MESSAGE_PRIORITY_LOW a [Message] priority=MESSAGE_PRIORITY_HIGH b'),
    ),
    true,
  );
  assert.equal(endsOnPendingWake([]), false);
});

test('parent step index and upstream errors: a retried error is not the outcome; an unrecovered one is', () =>
  withHome(async (home) => {
    const index = () => Effect.runPromise(currentParentStepIndex(root, { home }));
    const error = (after: number) =>
      Effect.runPromise(readParentErrorAfterStep(root, after, { home }));
    assert.equal(await index(), -1);
    assert.equal(await error(-1), null);
    steps(home, root, [
      { step_index: 0, type: 'USER_INPUT', content: 'q' },
      {
        step_index: 1,
        type: 'ERROR_MESSAGE',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-11-26T19:11:50Z',
        error:
          'API error (attempt 1): transport error (Unavailable, HTTP 503): No capacity available for model m on the server: UNAVAILABLE (code 503)',
      },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'recovered' },
    ]);
    assert.equal(await index(), 2);
    assert.equal(await error(0), null, 'agy retried and answered');
    steps(home, root, [
      { step_index: 3, type: 'USER_INPUT', content: 'q2' },
      {
        step_index: 4,
        type: 'ERROR_MESSAGE',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: '2026-11-26T19:11:50Z',
        error: 'API error (attempt 3): transport error (Unavailable, HTTP 503): no capacity',
      },
    ]);
    assert.deepEqual(await error(3), {
      stepIndex: 4,
      kind: 'api_error',
      httpStatus: 503,
      resetsAt: null,
      message: 'API error (attempt 3): transport error (Unavailable, HTTP 503): no capacity',
    });
    assert.equal(await error(4), null, 'errors at or before the start step are not this turn');
  }));

test('classifyUpstreamError: quota errors are usage limits with a reset time from any of its spellings', () => {
  const base = Date.parse('2026-12-04T00:00:00Z');
  const at = (seconds: number) => Math.floor(base / 1000) + seconds;
  assert.deepEqual(
    classifyUpstreamError(
      'HTTP 429: RESOURCE_EXHAUSTED quotaResetTimeStamp: "2026-12-04T01:00:00Z"',
      base,
    ),
    {
      kind: 'usage_limit',
      httpStatus: 429,
      resetsAt: Math.floor(Date.parse('2026-12-04T01:00:00Z') / 1000),
      message: 'HTTP 429: RESOURCE_EXHAUSTED quotaResetTimeStamp: "2026-12-04T01:00:00Z"',
    },
  );
  assert.equal(classifyUpstreamError('QUOTA_EXHAUSTED. Resets in 1h2m3s', base).resetsAt, at(3723));
  assert.equal(classifyUpstreamError('quota: {"quotaResetDelay":"90s"}', base).resetsAt, at(90));
  assert.equal(classifyUpstreamError('code 429 {"retryDelay": "1.5s"}', base).resetsAt, at(1));
  assert.equal(classifyUpstreamError('code 429', base).kind, 'usage_limit');
  assert.deepEqual(classifyUpstreamError('model output error: empty', base), {
    kind: 'api_error',
    httpStatus: null,
    resetsAt: null,
    message: 'model output error: empty',
  });
});

test('goDurationMs parses Go durations and rejects anything else', () => {
  assert.equal(goDurationMs('1h2m3.5s'), 3_723_500);
  assert.equal(goDurationMs('250ms'), 250);
  assert.equal(goDurationMs('5m'), 300_000);
  assert.equal(goDurationMs('5 minutes'), null);
  assert.equal(goDurationMs(''), null);
});

/** Runs the watcher until `until` holds over the events so far (or 3 s pass), then interrupts it. */
const watchUntil = (
  stream: Stream.Stream<AgyBrainEvent>,
  stages: readonly ((events: readonly AgyBrainEvent[]) => boolean | void)[],
) =>
  Effect.gen(function* () {
    const events: AgyBrainEvent[] = [];
    const fiber = yield* Effect.forkChild(
      Stream.runForEach(stream, (event) => Effect.sync(() => events.push(event))),
    );
    for (const stage of stages) {
      const deadline = Date.now() + 3000;
      while (stage(events) !== true) {
        if (Date.now() > deadline)
          assert.fail(
            `watcher did not reach a stage; saw ${JSON.stringify(events.map((e) => e._tag))}`,
          );
        yield* Effect.sleep(5);
      }
    }
    yield* Fiber.interrupt(fiber);
    return events;
  });

test('watch: subagents appear, their steps stream incrementally, and completion lowers the active count', () =>
  withHome(async (home) => {
    const probe = makeFiberProbe();
    let appended = false;
    let reported = false;
    const events = await Effect.runPromise(
      watchUntil(watchAntigravityBrain(root, { home, pollIntervalMs: 10 }), [
        (seen) => seen.length === 1,
        (seen) => {
          if (!appended) {
            appended = true;
            spawned(home, root, childA, 'call_A');
            steps(home, childA, [{ step_index: 0, type: 'USER_INPUT', content: 'go' }]);
          }
          return seen.some((event) => event._tag === 'SubagentSteps');
        },
        (seen) => {
          if (!reported) {
            reported = true;
            steps(home, childA, [{ step_index: 1, type: 'PLANNER_RESPONSE', content: 'ping' }]);
            message(home, { inbox: root, sender: childA });
          }
          return seen.some(
            (event) =>
              event._tag === 'Subagents' && event.active === 0 && event.subagents.length === 1,
          );
        },
      ]).pipe(Effect.provide(probe.layer)),
    );
    assert.deepEqual(events[0], { _tag: 'Subagents', subagents: [], active: 0 });
    const counts = events.flatMap((event) => (event._tag === 'Subagents' ? [event.active] : []));
    assert.deepEqual(counts, [0, 1, 0]);
    const streamed = events.flatMap((event) =>
      event._tag === 'SubagentSteps'
        ? event.steps.map((step) => [event.subagent.parentToolCallId, step.stepIndex])
        : [],
    );
    assert.deepEqual(streamed, [
      ['call_A', 0],
      ['call_A', 1],
    ]);
    assert.equal(probe.counts.active, 0, 'no fiber outlives the interrupted watcher');
  }));

test('watch: resumeAfter is lossless across a gap between the history read and the first poll', () =>
  withHome(async (home) => {
    spawned(home, root, childA, 'call_A');
    steps(home, childA, [{ step_index: 0, type: 'USER_INPUT', content: 'old' }]);
    const history = await Effect.runPromise(readAntigravitySubagents(root, { home }));
    const resumeAfter = subagentStepCursor(history);
    assert.deepEqual([...resumeAfter], [[childA, 0]]);
    // The gap: childA keeps working and childB appears before the watcher starts.
    steps(home, childA, [{ step_index: 1, type: 'PLANNER_RESPONSE', content: 'during gap' }]);
    spawned(home, root, childB, 'call_B');
    steps(home, childB, [
      { step_index: 0, type: 'USER_INPUT', content: 'b0' },
      { step_index: 1, type: 'PLANNER_RESPONSE', content: 'b1' },
    ]);
    let appended = false;
    const streamed = (seen: readonly AgyBrainEvent[]) =>
      seen.flatMap((event) =>
        event._tag === 'SubagentSteps'
          ? event.steps.map((step) => `${event.subagent.parentToolCallId}:${step.stepIndex}`)
          : [],
      );
    const events = await Effect.runPromise(
      watchUntil(watchAntigravityBrain(root, { home, pollIntervalMs: 10, resumeAfter }), [
        (seen) => streamed(seen).length >= 3,
        (seen) => {
          if (!appended) {
            appended = true;
            steps(home, childA, [{ step_index: 2, type: 'PLANNER_RESPONSE', content: 'live' }]);
          }
          return streamed(seen).length >= 4;
        },
      ]),
    );
    assert.deepEqual(streamed(events).sort(), ['call_A:1', 'call_A:2', 'call_B:0', 'call_B:1']);
  }));

test('subagentStepCursor: a subagent with no steps has no cursor', () => {
  const base = {
    conversationId: childA,
    typeName: null,
    role: null,
    state: null,
    spawnStepIndex: null,
    parentConversationId: root,
    parentToolCallId: null,
    status: 'running' as const,
    stretches: [{ state: 'running' as const, startedAt: null }],
  };
  assert.deepEqual(
    [
      ...subagentStepCursor([
        { ...base, steps: [] },
        {
          ...base,
          conversationId: childB,
          steps: parseAgyTranscript(
            '{"step_index":4,"type":"GENERIC"}\n{"step_index":2,"type":"GENERIC"}',
          ),
        },
      ]),
    ],
    [[childB, 4]],
  );
});

test('watch: an unreadable source is warned about once and the watcher keeps going', () =>
  withHome(async (home) => {
    const logs = makeLogCapture();
    spawned(home, root, childA, 'call_A');
    const full = agyTranscriptPaths(childA, home).full;
    mkdirSync(dirname(full), { recursive: true });
    symlinkSync('/dev/null', full);
    let polls = 0;
    await Effect.runPromise(
      watchUntil(watchAntigravityBrain(root, { home, pollIntervalMs: 5 }), [
        () => ++polls > 20,
      ]).pipe(Effect.provide(logs.layer)),
    );
    const warnings = logs.lines.filter(
      (line) => line.message === 'Antigravity brain source could not be read',
    );
    assert.equal(warnings.length, 1);
    assert.equal(warnings[0]?.annotations.conversation, root);
    assert.equal(warnings[0]?.annotations.reason, 'not_regular_file');
  }));

test('subagents: follow-up send_message wakes a finished child back to finished=false until it replies again', () =>
  withHome(async (home) => {
    const readChild = async () =>
      (await Effect.runPromise(readAntigravitySubagentStates(root, { home }))).find(
        (entry) => entry.conversationId === childA,
      );

    subagent(home, root, childA);
    message(home, {
      inbox: childA,
      sender: root,
      timestamp: '2026-12-04T05:36:46.000Z',
      toolCall: { id: 'call_A', name: 'invoke_subagent' },
    });
    assert.equal((await readChild())?.status, 'running', 'just spawned');

    // Child sends two replies in turn 1 -> completed.
    message(home, { inbox: root, sender: childA, timestamp: '2026-12-04T05:36:50.000Z' });
    message(home, { inbox: root, sender: childA, timestamp: '2026-12-04T05:36:52.000Z' });
    assert.equal((await readChild())?.status, 'completed', 'replied in turn 1');

    // Parent wakes child with a follow-up send_message -> running again even though total replies >= total dispatches.
    message(home, {
      inbox: childA,
      sender: root,
      timestamp: '2026-12-04T05:37:00.000Z',
      toolCall: { id: 'call_wake', name: 'send_message' },
    });
    assert.equal((await readChild())?.status, 'running', 'woken by follow-up send_message');

    // Child replies to the follow-up -> completed again.
    message(home, { inbox: root, sender: childA, timestamp: '2026-12-04T05:37:05.000Z' });
    assert.equal((await readChild())?.status, 'completed', 'replied to follow-up');
  }));

test('watch: root SYSTEM_MESSAGE background task completions emit BackgroundTasksCompleted', () =>
  withHome(async (home) => {
    const taskOk = `${root}/task-193`;
    const taskFail = `${root}/task-203`;
    const rootFull = agyTranscriptPaths(root, home).full;
    mkdirSync(dirname(rootFull), { recursive: true });
    writeFileSync(
      rootFull,
      `${JSON.stringify({
        step_index: 10,
        type: 'SYSTEM_MESSAGE',
        content: [
          '<SYSTEM_MESSAGE>',
          `[Message] timestamp=2026-12-16T02:31:26Z sender=${taskOk} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskOk}" finished with result:`,
          'Command exited with code 0.',
          'All checks passed.',
          `[Message] timestamp=2026-12-16T02:31:27Z sender=${taskFail} priority=MESSAGE_PRIORITY_HIGH content=Task id "${taskFail}" finished with result:`,
          'Command exited with code 1.',
          'Test failed.',
          '</SYSTEM_MESSAGE>',
        ].join('\n'),
      })}\n`,
    );
    const seen = await Effect.runPromise(
      watchUntil(watchAntigravityBrain(root, { home, pollIntervalMs: 5 }), [
        (events) => events.some((event) => event._tag === 'BackgroundTasksCompleted'),
      ]),
    );
    const completed = seen.find((event) => event._tag === 'BackgroundTasksCompleted');
    assert.ok(completed && completed._tag === 'BackgroundTasksCompleted');
    assert.deepEqual(completed.tasks, [
      {
        taskId: taskOk,
        status: 'completed',
        output: 'Command exited with code 0.\nAll checks passed.',
        finishedAt: Date.parse('2026-12-16T02:31:26Z'),
      },
      {
        taskId: taskFail,
        status: 'failed',
        output: 'Command exited with code 1.\nTest failed.',
        finishedAt: Date.parse('2026-12-16T02:31:27Z'),
      },
    ]);
  }));

test('watchAntigravityBrain: emits BackgroundTasksStarted from root GENERIC handoff and honors rootResumeAfter', () =>
  withHome(async (home) => {
    const taskOld = `${root}/task-12`;
    const taskNew = `${root}/task-33`;
    const rootFull = agyTranscriptPaths(root, home).full;
    mkdirSync(dirname(rootFull), { recursive: true });
    writeFileSync(
      rootFull,
      [
        JSON.stringify({
          step_index: 12,
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: '2026-12-16T16:40:00Z',
          content: [
            'Created At: 2026-12-16T09:40:00-07:00',
            `Tool is running as a background task with task id: ${taskOld}`,
            'Task Description: pnpm build',
            `Task logs are available at: file:///tmp/task-12.log`,
          ].join('\n'),
        }),
        JSON.stringify({
          step_index: 33,
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: '2026-12-16T16:49:29Z',
          content: [
            'Created At: 2026-12-16T09:49:29-07:00',
            `Tool is running as a background task with task id: ${taskNew}`,
            'Task Description: pnpm check',
            `Task logs are available at: file:///tmp/task-33.log`,
            'Log output:',
            'apps/web build$ vite build',
          ].join('\n'),
        }),
      ].join('\n') + '\n',
    );
    const seen = await Effect.runPromise(
      watchUntil(watchAntigravityBrain(root, { home, pollIntervalMs: 5, rootResumeAfter: 20 }), [
        (events) => events.some((event) => event._tag === 'BackgroundTasksStarted'),
      ]),
    );
    const started = seen.find((event) => event._tag === 'BackgroundTasksStarted');
    assert.ok(started && started._tag === 'BackgroundTasksStarted');
    assert.deepEqual(started.tasks, [
      {
        taskId: taskNew,
        createdAt: Date.parse('2026-12-16T16:49:29Z'),
        description: 'pnpm check',
        outputTail: 'apps/web build$ vite build',
        commandIndex: null,
      },
    ]);
  }));

test('readBackgroundTaskRecords: pairs GENERIC handoff with its run_command ordinal and returns highestStepIndex', () =>
  withHome(async (home) => {
    const taskBg = `${root}/task-5`;
    const rootTranscript = agyTranscriptPaths(root, home).transcript;
    mkdirSync(dirname(rootTranscript), { recursive: true });
    writeFileSync(
      rootTranscript,
      [
        JSON.stringify({
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm check"' } }],
        }),
        JSON.stringify({
          step_index: 2,
          type: 'GENERIC',
          status: 'DONE',
          content: 'Command exited with code 0.',
        }),
        JSON.stringify({
          step_index: 4,
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'run_command', args: { CommandLine: '"pnpm check"' } }],
        }),
        JSON.stringify({
          step_index: 5,
          type: 'GENERIC',
          status: 'RUNNING',
          created_at: '2026-12-16T16:49:29Z',
          content: [
            `Tool is running as a background task with task id: ${taskBg}`,
            'Task Description: pnpm check',
            'Log output:',
            'building...',
          ].join('\n'),
        }),
      ].join('\n') + '\n',
    );
    const records = await Effect.runPromise(readBackgroundTaskRecords(root, { home }));
    assert.equal(records.highestStepIndex, 5);
    assert.deepEqual(records.started, [
      {
        taskId: taskBg,
        createdAt: Date.parse('2026-12-16T16:49:29Z'),
        description: 'pnpm check',
        outputTail: 'building...',
        commandIndex: 1,
      },
    ]);
  }));

test('captured native system stop notices mark unfinished subagents stopped, allow post-notice revival, and emit BackgroundTasksStopped in step order', () =>
  withHome(async (home) => {
    // Captured native agy brain shapes (sanitized conversation IDs):
    // 1. messages/<id>.json with sender="system", priority="MESSAGE_PRIORITY_LOW", hideFromUser=true
    // 2. logs/transcript_full.jsonl SYSTEM_MESSAGE wrapping [Message] ... content=[Notice] All your subagents...
    writeJson(join(agyBrainPaths(root, home).subagents, `${childA}.json`), {
      conversationId: childA,
      subagentDescriptor: { typeName: 'research', role: 'Investigator' },
      state: 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: 1,
    });
    writeJson(join(agyBrainPaths(childA, home).messages, 'm-dispatch-1.json'), {
      id: 'm-dispatch-1',
      sender: root,
      recipient: childA,
      timestamp: '2026-12-17T17:00:00.000000Z',
      sourceMetadata: { tool: { toolCall: { id: 'call_A', name: 'invoke_subagent' } } },
    });
    writeJson(join(agyBrainPaths(root, home).messages, 'm-stop-restart.json'), {
      id: 'm-stop-restart',
      recipient: root,
      sender: 'system',
      priority: 'MESSAGE_PRIORITY_LOW',
      timestamp: '2026-12-17T17:07:35.302437Z',
      hideFromUser: true,
      content:
        '[Notice] All your subagents and background tasks have been stopped due to server restart. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.',
    });

    const stopped = await Effect.runPromise(readAntigravitySubagents(root, { home }));
    assert.equal(stopped.length, 1);
    assert.equal(stopped[0]?.status, 'stopped');

    // A later parent dispatch after the stop notice revives the subagent.
    writeJson(join(agyBrainPaths(childA, home).messages, 'm-dispatch-2.json'), {
      id: 'm-dispatch-2',
      sender: root,
      recipient: childA,
      timestamp: '2026-12-17T17:10:00.000000Z',
      sourceMetadata: { tool: { toolCall: { id: 'call_A2', name: 'send_message' } } },
    });
    const revived = await Effect.runPromise(readAntigravitySubagents(root, { home }));
    assert.equal(revived[0]?.status, 'running');

    // A live root SYSTEM_MESSAGE stop notice at step 5 followed by a new background task at step 7
    // in the same poll emits BackgroundTasksStopped BEFORE BackgroundTasksStarted.
    const taskAfter = `${root}/task-after-stop`;
    steps(home, root, [
      {
        step_index: 5,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-17T17:14:17Z',
        content:
          'The following is a <SYSTEM_MESSAGE> not actually sent by the user. It is provided by the system as important information to pay attention to.\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-17T17:13:22Z sender=system priority=MESSAGE_PRIORITY_LOW content=[Notice] All your subagents and background tasks have been stopped due to user force cancellation. If you want a subagent to continue working, it needs to be revived by sending it a new message. If resuming work, please check on status and restart as needed.\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 7,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: '2026-12-17T17:14:20Z',
        content: [
          `Tool is running as a background task with task id: ${taskAfter}`,
          'Task Description: pnpm check',
          'Log output:',
          'running...',
        ].join('\n'),
      },
    ]);
    const events = await Effect.runPromise(
      watchAntigravityBrain(root, { home, pollIntervalMs: 10 }).pipe(
        Stream.takeUntil((ev) => ev._tag === 'BackgroundTasksStarted'),
        Stream.runCollect,
      ),
    );
    const bgTags = events
      .filter((ev) => ev._tag === 'BackgroundTasksStopped' || ev._tag === 'BackgroundTasksStarted')
      .map((ev) => ev._tag);
    assert.deepEqual(bgTags, ['BackgroundTasksStopped', 'BackgroundTasksStarted']);
  }));
