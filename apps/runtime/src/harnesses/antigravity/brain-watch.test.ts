/**
 * The `brain/` reader and live watcher over a temporary home laid out as agy 1.5.24 writes it (record shapes taken
 * from real files; contents are synthetic). Nothing here reads the real `~/.gemini`.
 */
import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

import { Effect, Fiber, Stream } from 'effect';

import { makeFiberProbe, makeLogCapture } from '../../../test/test-support.js';
import { classifyUpstreamError, endsOnPendingWake, goDurationMs } from './brain-records.js';
import {
  currentParentStepIndex,
  hasPendingHighPriorityWake,
  readAntigravitySubagents,
  readParentErrorAfterStep,
  subagentStepCursor,
  watchAntigravityBrain,
  type AgyBrainEvent,
} from './brain-watch.js';
import { agyBrainPaths, agyTranscriptPaths } from './paths.js';
import { parseAgyTranscript } from './transcript.js';

const root = 'd5241f2a-19da-4647-b8a9-f8ee6006eb3d';
const childA = '21827784-720f-4149-8bc7-7a40f18ba9ce';
const childB = '033557b9-a12b-4779-a4ce-65ebaa9fe8ea';
const grandchild = 'cb1db909-0000-4000-8000-000000000001';
const killed = 'fe5185c2-0000-4000-8000-000000000002';

const withHome = async (run: (home: string) => Promise<void>) => {
  const home = mkdtempSync(join(tmpdir(), 'isagi-agy-brain-'));
  try {
    await run(home);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
};

const writeJson = (path: string, value: unknown) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value));
};

const subagent = (home: string, parent: string, child: string, state = 'SUBAGENT_STATE_ALIVE') =>
  writeJson(join(agyBrainPaths(parent, home).subagents, `${child}.json`), {
    conversationId: child,
    subagentDescriptor: { typeName: 'research', role: `Role ${child.slice(0, 4)}` },
    state,
    spawnStepIndex: 2,
    workspaceUris: ['file:///work'],
  });

let messageCounter = 0;
const message = (
  home: string,
  input: {
    readonly inbox: string;
    readonly sender: string;
    readonly priority?: string;
    readonly toolCall?: { readonly id: string; readonly name: string };
    readonly id?: string;
  },
) => {
  const id = input.id ?? `00000000-0000-4000-8000-${String(++messageCounter).padStart(12, '0')}`;
  writeJson(join(agyBrainPaths(input.inbox, home).messages, `${id}.json`), {
    id,
    recipient: input.inbox,
    sender: input.sender,
    priority: input.priority ?? 'MESSAGE_PRIORITY_HIGH',
    timestamp: '2026-12-04T05:36:46.426490Z',
    content: 'synthetic',
    sourceMetadata:
      input.toolCall === undefined
        ? {}
        : { tool: { conversationId: input.sender, stepIndex: 2, toolCall: input.toolCall } },
  });
  return id;
};

const steps = (home: string, conversation: string, records: readonly Record<string, unknown>[]) => {
  const paths = agyTranscriptPaths(conversation, home);
  mkdirSync(dirname(paths.transcript), { recursive: true });
  const text = records.map((record) => `${JSON.stringify(record)}\n`).join('');
  appendFileSync(paths.transcript, text);
  appendFileSync(paths.full, text);
};

const spawned = (home: string, parent: string, child: string, callId: string) => {
  subagent(home, parent, child);
  message(home, {
    inbox: child,
    sender: parent,
    toolCall: { id: callId, name: 'invoke_subagent' },
  });
};

test('subagents: linked to the spawning call, finished on report-back or kill, nested, cycles and junk skipped', () =>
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
      finished: entry.finished,
      steps: entry.steps.length,
    }));
    assert.deepEqual(
      summary.sort((left, right) => left.id.localeCompare(right.id)),
      [
        { id: childB, parent: root, call: 'call_B', finished: false, steps: 0 },
        { id: childA, parent: root, call: 'call_A', finished: true, steps: 2 },
        { id: grandchild, parent: childA, call: 'call_G', finished: false, steps: 0 },
        { id: killed, parent: root, call: null, finished: true, steps: 0 },
      ].sort((left, right) => left.id.localeCompare(right.id)),
    );
    assert.equal(found.find((entry) => entry.conversationId === childA)?.role, 'Role 2182');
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
    finished: false,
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
