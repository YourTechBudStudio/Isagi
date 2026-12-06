import assert from 'node:assert/strict';
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Layer } from 'effect';

import type { AgentHarness } from '@isagi/shared/contracts';

import { InternalEvents, type InternalEvent } from '../../platform/events/index.js';
import { recordingInternalEventBusLayer } from '../../platform/events/testing.js';
import { DataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { PtyService, type ProgramStatusSnapshot } from '../../pty-processes/index.js';
import { appendHookRecord } from '../capture-fixtures.js';
import { AgentSessionArtifacts, encodeMarkerV2, sessionFolder } from '../ledger.js';
import {
  HarnessObservationTargets,
  type HarnessObservationTarget,
} from '../observation-targets.js';
import {
  AgentObservationsWithInternalsLayerNoDeps,
  AgentObservationsWithoutPollLayerNoDeps,
  programStatusOnlyPtyService,
} from '../testing.js';
import { AgentObservations, AgentObservationsInternals } from './service.js';

const base = Date.UTC(2026, 10, 29, 21);
const at = (seconds: number) => new Date(base + seconds * 1000).toISOString();

/** A test world: one data root, a mutable target list, snapshots per PTY, and every published event. */
function world(options: { readonly harness?: AgentHarness; readonly poll?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'isagi-observations-')));
  const folder = sessionFolder(join(root, 'sessions', 'agent-sessions', '10'));
  mkdirSync(folder.directory, { recursive: true, mode: 0o700 });
  writeFileSync(folder.markerPath, encodeMarkerV2(at(0)), { mode: 0o600 });
  const targets = new Map<number, HarnessObservationTarget>();
  // What the poll's `live` list answers, when a test needs it to be out of date.
  let liveList: (() => readonly HarnessObservationTarget[]) | null = null;
  const snapshots = new Map<number, ProgramStatusSnapshot | null>();
  const events: InternalEvent[] = [];
  const harness = options.harness ?? 'claude';

  const setTarget = (active: HarnessObservationTarget['activeExecution']) =>
    targets.set(10, { agentSessionId: 10, harness, cwd: '/repo', activeExecution: active });
  const pty = (ptyProcessId: number, status: 'running' | 'exited' = 'running') =>
    ({
      kind: 'pty',
      incarnation: `pty:${ptyProcessId}`,
      ptyProcessId,
      status,
      statusReason: null,
      since: at(0),
    }) as const;

  const reportAt = (ptyProcessId: number, receivedAt: string, payload: string) =>
    appendFileSync(
      folder.programStatusPath,
      `${JSON.stringify({ schemaVersion: 1, receivedAt, ptyProcessId, report: payload })}\n`,
    );
  const report = (ptyProcessId: number, seconds: number, payload: string) =>
    reportAt(ptyProcessId, at(seconds), payload);
  const gap = (ptyProcessId: number, seconds: number) =>
    appendFileSync(
      folder.programStatusPath,
      `${JSON.stringify({
        schemaVersion: 1,
        receivedAt: at(seconds),
        ptyProcessId,
        gap: { lost: 1, reason: 'append_failed' },
      })}\n`,
    );

  const directory = Layer.succeed(DataDirectory, makeTestDataDirectory(root));
  // Without the periodic poll, every refresh comes from a trigger, a `wake` or the test.
  const layer = (
    options.poll === false
      ? AgentObservationsWithoutPollLayerNoDeps
      : AgentObservationsWithInternalsLayerNoDeps
  ).pipe(
    Layer.provide(
      Layer.succeed(HarnessObservationTargets, {
        list: (input) =>
          Effect.sync(() =>
            input.mode === 'one'
              ? [...targets.values()].filter((target) => target.agentSessionId === input.id)
              : input.mode === 'live' && liveList !== null
                ? liveList()
                : [...targets.values()],
          ),
      }),
    ),
    Layer.provide(AgentSessionArtifacts.layer.pipe(Layer.provide(directory))),
    Layer.provide(
      Layer.succeed(
        PtyService,
        programStatusOnlyPtyService((id) => snapshots.get(id) ?? null),
      ),
    ),
    // Merged, so a test publishes on the very bus observation subscribed to.
    Layer.provideMerge(recordingInternalEventBusLayer(events)),
  );

  const run = <A>(
    body: Effect.Effect<
      A,
      unknown,
      AgentObservations | AgentObservationsInternals | InternalEvents
    >,
  ) =>
    Effect.runPromise(Effect.scoped(Effect.provide(body, layer))).finally(() =>
      rmSync(root, { recursive: true, force: true }),
    );

  const removeTarget = () => targets.delete(10);
  const staleLiveList = (rows: readonly HarnessObservationTarget[]) => {
    liveList = () => rows;
  };
  return {
    root,
    folder,
    events,
    setTarget,
    removeTarget,
    staleLiveList,
    pty,
    report,
    reportAt,
    gap,
    snapshots,
    run,
  };
}

const session = { id: 10, harness: 'claude', cwd: '/repo' } as const;
const poll = Effect.flatMap(AgentObservationsInternals, (internals) => internals.pollSession(10));
const view = Effect.flatMap(AgentObservations, (observations) => observations.view(10));
const edges = (events: readonly InternalEvent[]) =>
  events.flatMap((event) =>
    event.type === 'turn_started' || event.type === 'turn_ended' || event.type === 'turn_failed'
      ? [[event.type, event.seq, 'reason' in event ? event.reason : null] as const]
      : [],
  );
const changes = (events: readonly InternalEvent[]) =>
  events.filter((event) => event.type === 'agent_session_changed').length;

test('baseline marks recovered edges published, except a newly detected session_died', async () => {
  const w = world();
  // An ended turn of an earlier process, and a turn its successor left open when it exited.
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.report(1, 3, 'state=done:app=claude-code');
  w.report(2, 4, 'state=idle:app=claude-code');
  w.report(2, 5, 'state=working:app=claude-code');
  w.setTarget(w.pty(2, 'exited'));
  const result = await w.run(view);
  assert.deepEqual(edges(w.events), [['turn_failed', 2, 'session_died']]);
  assert.deepEqual(
    result.turns.map((turn) => [turn.ref.seq, turn.end?.outcome ?? 'open']),
    [
      [1, 'ended'],
      [2, 'failed'],
    ],
  );
});

test('a live refresh publishes new edges once, and a blocked report or an Esc publishes only agent_session_changed', async () => {
  const w = world();
  w.report(1, 1, 'state=idle:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      yield* view;
      const before = w.events.length;
      w.report(1, 2, 'state=working:app=claude-code');
      yield* poll;
      yield* poll;
      assert.deepEqual(edges(w.events.slice(before)), [['turn_started', 1, null]]);

      const beforeBlocked = w.events.length;
      w.report(1, 3, 'state=blocked:app=claude-code:kind=permission');
      yield* poll;
      assert.deepEqual(edges(w.events.slice(beforeBlocked)), []);
      assert.equal(changes(w.events.slice(beforeBlocked)), 1);

      const beforeEsc = w.events.length;
      w.report(1, 4, 'state=idle:app=claude-code');
      yield* poll;
      assert.deepEqual(edges(w.events.slice(beforeEsc)), [], 'an interrupt ends no turn');
      assert.equal(changes(w.events.slice(beforeEsc)), 1);
      const current = yield* view;
      assert.equal(current.turns[0]?.interrupted, true);
      assert.equal(current.attention, 'waiting');
    }),
  );
});

test('a turn a gap made ambiguous publishes no end', async () => {
  const w = world();
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      yield* view;
      const before = w.events.length;
      w.gap(1, 3);
      w.report(1, 4, 'state=done:app=claude-code');
      yield* poll;
      assert.deepEqual(edges(w.events.slice(before)), []);
      const current = yield* view;
      assert.equal(current.turns[0]?.end?.outcome, 'ambiguous');
      assert.deepEqual(current.gaps, [at(3)]);
    }),
  );
});

test('refresh fails while a runtime file is unreadable, holds only readable evidence, and recovers', async () => {
  const w = world();
  w.setTarget(w.pty(1));
  // A directory where the record file should be: it cannot be read as one.
  mkdirSync(w.folder.programStatusPath);
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      const failed = yield* Effect.flip(observations.refresh(10));
      assert.equal(failed._tag, 'AgentObservationRefreshError');
      assert.deepEqual(failed.unreadable, [w.folder.programStatusPath]);
      assert.match(failed.message, /program-status\.jsonl/);
      const cached = yield* observations.view(10);
      assert.deepEqual(cached.turns, []);
      assert.deepEqual(cached.unreadable, [w.folder.programStatusPath]);

      rmSync(w.folder.programStatusPath, { recursive: true });
      w.report(1, 1, 'state=idle:app=claude-code');
      w.report(1, 2, 'state=working:app=claude-code');
      const recovered = yield* observations.refresh(10);
      assert.deepEqual(recovered.unreadable, []);
      assert.equal(recovered.turns.length, 1);
    }),
  );
});

test('program-status and execution events refresh the session without waiting for the poll', async () => {
  const w = world();
  w.report(1, 1, 'state=idle:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      yield* view;
      w.report(1, 2, 'state=working:app=claude-code');
      yield* publish({ type: 'pty_program_status_recorded', ptyProcessId: 1 });
      yield* until(view, (current) => current.activity === 'working');

      // A new process, announced only by the execution change.
      w.report(2, 3, 'state=idle:app=claude-code');
      w.setTarget(w.pty(2));
      yield* publish({
        type: 'agent_session_execution_changed',
        agentSessionId: 10,
        change: { _tag: 'switched', interval: { incarnation: 'pty:2', since: at(3) } },
      });
      // The first process's open turn died with it; the new one is idle.
      const current = yield* until(view, (state) => state.turns[0]?.end?.outcome === 'failed');
      assert.equal(current.activity, 'idle');
    }),
  );
});

test('a live refresh re-observes only the live incarnation and the ones with new lines', async () => {
  const w = world();
  for (let pty = 1; pty <= 20; pty += 1) {
    w.report(pty, pty, 'state=idle:app=claude-code');
    w.report(pty, pty + 0.5, 'state=working:app=claude-code');
    w.report(pty, pty + 0.6, 'state=done:app=claude-code');
  }
  w.report(21, 30, 'state=idle:app=claude-code');
  w.setTarget(w.pty(21));
  await w.run(
    Effect.gen(function* () {
      const internals = yield* AgentObservationsInternals;
      yield* view;
      const afterBaseline = internals.observeRuns(10);
      yield* poll;
      yield* poll;
      // Nothing changed: no incarnation was observed again.
      assert.deepEqual(internals.observeRuns(10), afterBaseline);
      w.report(21, 31, 'state=working:app=claude-code');
      yield* poll;
      const afterReport = internals.observeRuns(10);
      for (let pty = 1; pty <= 20; pty += 1) {
        assert.equal(afterReport[`pty:${pty}`], afterBaseline[`pty:${pty}`], `pty:${pty}`);
      }
      assert.equal(afterReport['pty:21'], (afterBaseline['pty:21'] ?? 0) + 1);
    }),
  );
});

test('terminalAdmission reads only the receiving PTY, and lines it filed are published by the next refresh', async () => {
  const w = world();
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(2, 2, 'state=idle:app=claude-code');
  w.setTarget(w.pty(2));
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      yield* observations.view(10);
      // The old process ends busy; the receiving one is idle.
      w.report(1, 3, 'state=working:app=claude-code');
      w.report(2, 4, 'state=working:app=claude-code');
      w.report(2, 5, 'state=done:app=claude-code');
      w.snapshots.set(2, {
        version: 3,
        durableBytes: statSync(w.folder.programStatusPath).size,
        pendingLoss: 0,
        at: at(6),
      });
      const before = w.events.length;
      const admission = yield* observations.terminalAdmission(session, 2);
      assert.deepEqual(admission.live, { ready: true, activity: 'idle' });
      assert.deepEqual(edges(w.events.slice(before)), [], 'admission publishes nothing');

      yield* poll;
      // The old process's turn died with it; the receiving process's turn started and ended.
      assert.deepEqual(edges(w.events.slice(before)), [
        ['turn_started', 1, null],
        ['turn_failed', 1, 'session_died'],
        ['turn_started', 2, null],
        ['turn_ended', 2, null],
      ]);
    }),
  );
});

test('resumePlan reads no program status: an unreadable record file does not stop a resume', async () => {
  const w = world();
  w.setTarget(w.pty(1, 'exited'));
  mkdirSync(w.folder.programStatusPath);
  appendHookRecord(w.folder, {
    harness: 'claude',
    harnessSessionId: 'claude-a',
    nativeEvent: 'UserPromptSubmit',
    recordedAt: at(1),
  });
  const plan = await w.run(
    Effect.flatMap(AgentObservations, (observations) => observations.resumePlan(session)),
  );
  assert.equal(plan._tag, 'Resume');
});

test('a Codex seed sent right after readiness reads its own reply, not a manual turn ended before readiness', async () => {
  const w = world({ harness: 'codex' });
  const rollout = join(w.root, 'rollout-thread-1.jsonl');
  const entry = (seconds: number, payload: Record<string, unknown>) =>
    `${JSON.stringify({ timestamp: at(seconds), type: 'event_msg', payload })}\n`;
  const message = (seconds: number, text: string) =>
    entry(seconds, {
      type: 'item_completed',
      item: { type: 'AgentMessage', content: [{ type: 'Text', text }] },
    });
  writeFileSync(
    rollout,
    [
      entry(0.32, { type: 'task_started', turn_id: 'manual' }),
      message(0.4, 'manual reply'),
      entry(0.5, { type: 'task_complete', turn_id: 'manual' }),
      entry(1.62, { type: 'task_started', turn_id: 'seed' }),
      message(1.9, 'seed reply'),
      entry(1.98, { type: 'task_complete', turn_id: 'seed' }),
    ].join(''),
  );
  // Synthetic `SessionStart`, announcing the rollout.
  appendHookRecord(w.folder, {
    harness: 'codex',
    harnessSessionId: 'thread-1',
    nativeEvent: 'SessionStart',
    recordedAt: at(0),
    event: { source: 'startup', transcript_path: rollout },
  });
  // A manual turn before readiness (no turn: Codex records none before `Ready` at 1.5 s), then the seed's turn.
  w.report(1, 0, 'state=idle:app=codex');
  w.report(1, 0.3, 'state=working:app=codex');
  w.report(1, 0.5, 'state=done:app=codex');
  w.report(1, 1.6, 'state=working:app=codex');
  w.report(1, 2, 'state=done:app=codex');
  w.setTarget(w.pty(1, 'exited'));
  const reply = await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      const current = yield* observations.refresh(10);
      assert.equal(current.turns.length, 1);
      return yield* observations.readConversation(
        { id: 10, harness: 'codex', cwd: '/repo' },
        current.turns[0]!.ref,
      );
    }),
  );
  assert.deepEqual(reply, [{ role: 'assistant', parts: [{ type: 'text', text: 'seed reply' }] }]);
});

const publish = (event: InternalEvent) =>
  Effect.flatMap(InternalEvents, (bus) => bus.publish(event));

/** Re-reads `read` every 10 ms until `done` holds, or dies after `ms` (two seconds by default). */
function until<A, E, R>(read: Effect.Effect<A, E, R>, done: (value: A) => boolean, ms = 2_000) {
  return Effect.gen(function* () {
    for (let attempt = 0; attempt < ms / 10; attempt += 1) {
      const value = yield* read;
      if (done(value)) return value;
      yield* Effect.sleep('10 millis');
    }
    return yield* Effect.die(new Error('the view never reached the expected state'));
  });
}

test('a deleted session drops its entry: view serves the absent view, uncached', async () => {
  const w = world();
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      assert.equal((yield* view).turns.length, 1);
      w.removeTarget();
      yield* publish({
        type: 'durable_session_deleted',
        identity: { kind: 'agent_session', sessionId: 10, worktreeId: 1 },
      });
      const absent = yield* until(view, (current) => current.turns.length === 0);
      assert.equal(absent.attention, 'idle');
      assert.equal(absent.description.nativeSessionId, null);
      // Not cached: a session that comes back under the same id is built afresh from its records.
      w.setTarget(w.pty(1));
      assert.equal((yield* view).turns.length, 1);
    }),
  );
});

test('a Codex terminal is admitted only after a full second of quiet idle, by a later line or the snapshot time', async () => {
  const w = world({ harness: 'codex' });
  const codex = { id: 10, harness: 'codex', cwd: '/repo' } as const;
  w.report(1, 0, 'state=idle:app=codex');
  w.setTarget(w.pty(1));
  const capture = (seconds: number, pendingLoss = 0) =>
    w.snapshots.set(1, {
      version: 1,
      durableBytes: statSync(w.folder.programStatusPath).size,
      pendingLoss,
      at: at(seconds),
    });
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      const admit = observations.terminalAdmission(codex, 1);
      capture(0.5);
      assert.deepEqual((yield* admit).live, { ready: false, activity: 'idle' });
      // A pending loss: the quiet second cannot be trusted.
      capture(1.2, 1);
      assert.equal((yield* admit).live.ready, false);
      capture(1.2);
      assert.deepEqual((yield* admit).live, { ready: true, activity: 'idle' });
    }),
  );

  // The startup blip breaks the first candidate; a later line after the quiet second settles the next.
  const blip = world({ harness: 'codex' });
  blip.report(1, 0, 'state=idle:app=codex');
  blip.report(1, 0.1, 'state=working:app=codex');
  blip.report(1, 0.2, 'state=idle:app=codex');
  blip.setTarget(blip.pty(1));
  await blip.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      const admit = observations.terminalAdmission(codex, 1);
      blip.snapshots.set(1, { version: 3, durableBytes: 0, pendingLoss: 0, at: at(0.9) });
      assert.equal((yield* admit).live.ready, false, 'within a second of the last startup report');
      blip.report(1, 1.5, 'state=working:app=codex');
      blip.snapshots.set(1, {
        version: 4,
        durableBytes: statSync(blip.folder.programStatusPath).size,
        pendingLoss: 0,
        at: at(1.6),
      });
      // Ready (the later line came after 0.2 + 1 s), but working: admission refuses it as busy.
      assert.deepEqual((yield* admit).live, { ready: true, activity: 'working' });
    }),
  );
});

/** Times relative to the real clock, for cases where `recheckAt` or a watch meets the runtime's own `now`. */
const since = (origin: number, seconds: number) => new Date(origin + seconds * 1000).toISOString();
const liveCapture = (path: string): ProgramStatusSnapshot => ({
  version: 1,
  durableBytes: statSync(path).size,
  pendingLoss: 0,
  at: new Date().toISOString(),
});

test('recheckAt flips Codex readiness on a live refresh with no new bytes, and publishes it', async () => {
  const w = world({ harness: 'codex', poll: false });
  const origin = Date.now();
  w.reportAt(1, since(origin, 0), 'state=idle:app=codex');
  w.setTarget(w.pty(1));
  w.snapshots.set(1, liveCapture(w.folder.programStatusPath));
  await w.run(
    Effect.gen(function* () {
      yield* poll;
      assert.equal((yield* view).ready, false, 'before the quiet second');
      yield* Effect.sleep('1200 millis');
      // Nothing refreshed it meanwhile: the periodic poll is off.
      assert.equal((yield* view).ready, false);
      const before = w.events.length;
      w.snapshots.set(1, liveCapture(w.folder.programStatusPath));
      yield* poll;
      assert.equal((yield* view).ready, true, 'the same bytes, after the quiet second');
      assert.equal(changes(w.events.slice(before)), 1);
    }),
  );
});

test('lines admission filed while refusing agent_not_ready reach the view at the next refresh, and are published', async () => {
  const w = world({ harness: 'codex', poll: false });
  const origin = Date.now();
  const codex = { id: 10, harness: 'codex', cwd: '/repo' } as const;
  w.reportAt(1, since(origin, 0), 'state=idle:app=codex');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      assert.equal((yield* view).activity, 'idle');
      // Codex starts working before it is ready: admission would refuse `agent_not_ready`.
      w.reportAt(1, since(origin, 0.3), 'state=working:app=codex');
      w.snapshots.set(1, liveCapture(w.folder.programStatusPath));
      const before = w.events.length;
      const admission = yield* observations.terminalAdmission(codex, 1);
      assert.deepEqual(admission.live, { ready: false, activity: 'working' });
      assert.equal(
        (yield* view).activity,
        'idle',
        'admission publishes nothing: the view changes at the next refresh',
      );
      assert.deepEqual(w.events.slice(before), []);
      yield* poll;
      const current = yield* view;
      assert.deepEqual(
        [current.activity, current.attention, current.ready],
        ['working', 'working', false],
      );
      assert.equal(changes(w.events.slice(before)), 1);
    }),
  );
});

test('a Codex rollout write wakes the live incarnation: its sticky interrupt shows with no poll and no new report', async () => {
  const w = world({ harness: 'codex', poll: false });
  const origin = Date.now();
  const rollout = join(w.root, 'rollout-thread-1.jsonl');
  writeFileSync(
    rollout,
    `${JSON.stringify({ timestamp: since(origin, 0), type: 'session_meta', payload: { id: 'thread-1' } })}\n`,
  );
  // Synthetic `SessionStart` from this PTY, announcing the rollout.
  appendHookRecord(w.folder, {
    harness: 'codex',
    harnessSessionId: 'thread-1',
    nativeEvent: 'SessionStart',
    recordedAt: since(origin, 0),
    event: { source: 'startup', transcript_path: rollout },
    ptyProcessId: 1,
  });
  w.reportAt(1, since(origin, 0.1), 'state=idle:app=codex');
  w.setTarget(w.pty(1));
  const aborted = `${JSON.stringify({ timestamp: since(origin, 0.5), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'manual' } })}\n`;
  await w.run(
    Effect.gen(function* () {
      assert.equal((yield* view).attention, 'idle');
      // Let the forked watch start, and its one catch-up wake run, so what follows can only be an fs event.
      yield* Effect.sleep('200 millis');
      const before = w.events.length;
      // Esc before readiness: Codex writes `turn_aborted` to its rollout and reports nothing new.
      appendFileSync(rollout, aborted);
      const current = yield* until(view, (state) => state.attention === 'waiting', 3_000);
      assert.equal(current.activity, 'interrupted');
      assert.equal(changes(w.events.slice(before)) >= 1, true);
    }),
  );
});

test("a rollout write that lands before the watch starts is still read by the watch's catch-up wake", async () => {
  const w = world({ harness: 'codex', poll: false });
  const origin = Date.now();
  const rollout = join(w.root, 'rollout-thread-1.jsonl');
  writeFileSync(
    rollout,
    `${JSON.stringify({ timestamp: since(origin, 0), type: 'session_meta', payload: { id: 'thread-1' } })}\n`,
  );
  appendHookRecord(w.folder, {
    harness: 'codex',
    harnessSessionId: 'thread-1',
    nativeEvent: 'SessionStart',
    recordedAt: since(origin, 0),
    event: { source: 'startup', transcript_path: rollout },
    ptyProcessId: 1,
  });
  w.reportAt(1, since(origin, 0.1), 'state=idle:app=codex');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      assert.equal((yield* view).attention, 'idle');
      // Straight after the refresh that read the rollout, before its forked watch is in place.
      appendFileSync(
        rollout,
        `${JSON.stringify({ timestamp: since(origin, 0.5), type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 'manual' } })}\n`,
      );
      const current = yield* until(view, (state) => state.attention === 'waiting', 3_000);
      assert.equal(current.activity, 'interrupted');
    }),
  );
});

test('a poll pass re-reads its target under the lock: a stale live row never reopens a turn that died', async () => {
  const w = world({ poll: false });
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.setTarget(w.pty(1));
  const running = {
    agentSessionId: 10,
    harness: 'claude',
    cwd: '/repo',
    activeExecution: w.pty(1),
  } as const;
  await w.run(
    Effect.gen(function* () {
      const internals = yield* AgentObservationsInternals;
      assert.equal((yield* view).turns[0]?.end, null);
      // The poll read the PTY as running, then it exited, and the exit's own pass ran first.
      w.staleLiveList([running]);
      w.setTarget(w.pty(1, 'exited'));
      yield* poll;
      assert.equal((yield* view).turns[0]?.end?.outcome, 'failed');
      // The poll's pass now runs with the row it listed before the exit.
      yield* internals.pollOnce;
      const current = yield* view;
      assert.equal(current.turns[0]?.end?.outcome, 'failed', 'the dead turn stays dead');
      assert.equal(current.activity, 'idle');
      assert.deepEqual(
        edges(w.events).filter(([type]) => type === 'turn_failed'),
        [['turn_failed', 1, 'session_died']],
      );
    }),
  );
});

test('an admission that lands after its PTY died never leaves a live result cached for the dead incarnation', async () => {
  const w = world({ poll: false });
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      assert.equal((yield* view).turns[0]?.end, null);
      // The caller saw the PTY running; it exited, and the exit's pass ran before admission took the lock.
      w.setTarget(w.pty(1, 'exited'));
      yield* poll;
      assert.equal((yield* view).turns[0]?.end?.outcome, 'failed');
      // Admission observes the incarnation as live, as it must for a PTY it is about to write to.
      yield* observations.terminalAdmission(session, 1);
      // The next pass observes it as dead again, rather than keeping admission's live result.
      yield* poll;
      const current = yield* view;
      assert.equal(current.turns[0]?.end?.outcome, 'failed', 'the dead turn stays dead');
      assert.notEqual(current.activity, 'working');
      assert.deepEqual(
        edges(w.events).filter(([type]) => type === 'turn_failed'),
        [['turn_failed', 1, 'session_died']],
      );
    }),
  );
});

test('a PTY capture loss is applied at once as a gap, and published', async () => {
  const w = world({ poll: false });
  w.report(1, 1, 'state=idle:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      yield* view;
      const before = w.events.length;
      yield* publish({ type: 'pty_program_status_capture_failed', ptyProcessId: 1, at: at(3) });
      const current = yield* until(view, (state) => state.gaps.includes(at(3)));
      assert.equal(current.attention, 'error');
      assert.equal(changes(w.events.slice(before)) >= 1, true);
    }),
  );
});

test('an SDK capture loss is applied at once as a gap, and published', async () => {
  const w = world({ poll: false });
  w.setTarget({
    kind: 'sdk',
    incarnation: 'sdk:fc-1',
    executionId: 'fc-1',
    live: true,
    since: at(0),
  });
  await w.run(
    Effect.gen(function* () {
      yield* view;
      const before = w.events.length;
      yield* publish({
        type: 'agent_session_sdk_capture_failed',
        agentSessionId: 10,
        sdkExecutionId: 'fc-1',
        at: at(3),
      });
      yield* until(view, (state) => state.gaps.includes(at(3)));
      assert.equal(changes(w.events.slice(before)) >= 1, true);
    }),
  );
});

test('pollOnce sweeps cached live entries after a missed exit, tailing final done atomically and never re-observing settled dead incarnations', async () => {
  const w = world({ poll: false });
  w.report(1, 1, 'state=idle:app=claude-code');
  w.report(1, 2, 'state=working:app=claude-code');
  w.setTarget(w.pty(1));
  await w.run(
    Effect.gen(function* () {
      const internals = yield* AgentObservationsInternals;
      const initial = yield* view;
      assert.equal(initial.live, true);
      assert.equal(initial.observed, true);
      assert.equal(initial.turns[0]?.end, null);
      const runsBeforeExit = internals.observeRuns(10)['pty:1'] ?? 0;

      // The PTY writes a final `done` report and exits, but no exit event reaches the subscriber.
      w.report(1, 3, 'state=done:app=claude-code');
      w.setTarget(w.pty(1, 'exited'));

      // pollOnce sweeps the cached live entry even though targets.list({ mode: 'live' }) is empty.
      yield* internals.pollOnce;
      const afterExit = yield* view;
      assert.equal(afterExit.live, false);
      assert.equal(afterExit.observed, true);
      assert.equal(afterExit.turns[0]?.end?.outcome, 'ended');
      const runsAfterExit = internals.observeRuns(10)['pty:1'] ?? 0;
      assert.equal(runsAfterExit, runsBeforeExit + 1);

      // Subsequent pollOnce passes drop the settled dead session and do not re-observe it.
      yield* internals.pollOnce;
      yield* internals.pollOnce;
      assert.equal(internals.observeRuns(10)['pty:1'], runsAfterExit);
    }),
  );
});

test('absent view reports observed: false, live: false, and blockedKind: null', async () => {
  const w = world({ poll: false });
  await w.run(
    Effect.gen(function* () {
      const observations = yield* AgentObservations;
      const missing = yield* observations.view(999);
      assert.equal(missing.live, false);
      assert.equal(missing.observed, false);
      assert.equal(missing.blockedKind, null);
    }),
  );
});
