import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { Effect, Fiber, Stream } from 'effect';

import type { SpawnRecord, SwarmMemberState, SwarmSummary } from '../../drivers/sdk/index.js';
import { decodeSessionUpdate } from './acp-updates.js';
import { withHome } from './brain-testing.js';
import {
  hasPendingHighPriorityWake,
  readAntigravitySubagentStates,
  watchAntigravityBrain,
  type AgyBrainEvent,
} from './brain-watch.js';
import { initialTurnState, step, type TurnInput, type TurnOutput } from './fluidcast-turn.js';

interface RecordedFileEvent {
  readonly t: number;
  readonly f: string;
  readonly set?: string;
  readonly add?: string;
  readonly gone?: boolean;
}

interface RecordedAcpEvent {
  readonly t: string;
  readonly dir: 'in' | 'out';
  readonly msg: {
    readonly id?: number;
    readonly method?: string;
    readonly params?: Readonly<Record<string, unknown>>;
    readonly result?: Readonly<Record<string, unknown>>;
  };
}

interface ScrubbedCapture {
  readonly root: string;
  readonly files: readonly RecordedFileEvent[];
  readonly acp: readonly RecordedAcpEvent[];
}

const fixturesDir = join(dirname(fileURLToPath(import.meta.url)), 'fixtures');

function loadFixture(name: string): ScrubbedCapture {
  return JSON.parse(readFileSync(join(fixturesDir, `${name}.json`), 'utf8')) as ScrubbedCapture;
}

/**
 * Replays recorded file changes and ACP traffic in time order through the real
 * `watchAntigravityBrain` (including its 1.5s waiting hold and change detection) and
 * `fluidcast-turn` reducer.
 */
async function replayFixture(fixture: ScrubbedCapture) {
  let settledCount = 0;
  let promptCount = 0;
  const spawns: SpawnRecord[] = [];
  const summaries: SwarmSummary[] = [];
  const memberStatesSeen = new Map<string, Set<SwarmMemberState>>();
  let swarmSnapshotCount = 0;
  let memberStepCount = 0;
  let lastWakePendingAtEnd = false;
  let finalState = initialTurnState({ rootSessionId: fixture.root });

  await withHome(async (home) => {
    const brainDir = join(home, '.gemini', 'antigravity-cli', 'brain');
    const applyFile = (ev: RecordedFileEvent) => {
      const target = join(brainDir, ev.f);
      if (ev.gone) {
        rmSync(target, { force: true });
        return;
      }
      mkdirSync(dirname(target), { recursive: true });
      if (ev.set !== undefined) writeFileSync(target, ev.set, 'utf8');
      else if (ev.add !== undefined) appendFileSync(target, ev.add, 'utf8');
    };

    type TimelineItem =
      | { readonly at: number; readonly kind: 'file'; readonly ev: RecordedFileEvent }
      | { readonly at: number; readonly kind: 'acp'; readonly ev: RecordedAcpEvent };

    const timeline: TimelineItem[] = [
      ...fixture.files.map((ev) => ({ at: ev.t, kind: 'file' as const, ev })),
      ...fixture.acp.map((ev) => ({ at: Date.parse(ev.t), kind: 'acp' as const, ev })),
    ].sort((a, b) => a.at - b.at);

    let virtualNow = timeline[0]?.at ?? Date.now();
    const brainEvents: AgyBrainEvent[] = [];

    const pendingPromptIds = new Set<number>();

    const dispatch = async (input: TurnInput, nowMs: number) => {
      const [next, outputs] = step(finalState, input, nowMs);
      finalState = next;
      await handleOutputs(outputs, nowMs);
    };

    const handleOutputs = async (outputs: readonly TurnOutput[], nowMs: number) => {
      for (const out of outputs) {
        if (out._tag === 'SpawnUpserted') {
          spawns.push(out.spawn);
        } else if (out._tag === 'SwarmUpdated' && out.swarm !== null) {
          summaries.push(out.swarm);
          for (const member of out.swarm.members) {
            let states = memberStatesSeen.get(member.name);
            if (states === undefined) {
              states = new Set();
              memberStatesSeen.set(member.name, states);
            }
            states.add(member.state);
          }
        } else if (out._tag === 'Settled') {
          settledCount += 1;
        } else if (out._tag === 'CheckUpstream') {
          await dispatch(
            { _tag: 'UpstreamChecked', check: out.check, attempt: out.attempt, error: null },
            nowMs,
          );
        } else if (out._tag === 'StartGrace') {
          const [wakePending, unfinished] = await Effect.runPromise(
            Effect.all([
              hasPendingHighPriorityWake(fixture.root, { home }),
              readAntigravitySubagentStates(fixture.root, { home }).pipe(
                Effect.map((list) =>
                  list.filter((s) => s.status === 'running').map((s) => s.conversationId),
                ),
              ),
            ]),
          );
          await dispatch(
            {
              _tag: 'GraceElapsed',
              grace: out.grace,
              wakePending,
              unfinishedSubagents: unfinished,
            },
            nowMs + out.delayMs,
          );
        } else if (out._tag === 'StartWakeGrace') {
          await dispatch(
            { _tag: 'WakeGraceElapsed', wakeGrace: out.wakeGrace },
            nowMs + out.delayMs,
          );
        }
      }
    };

    const drainBrain = async (nowMs: number) => {
      while (brainEvents.length > 0) {
        const event = brainEvents.shift()!;
        if (event._tag === 'SwarmSnapshot') swarmSnapshotCount += 1;
        if (event._tag === 'SwarmMemberSteps') memberStepCount += 1;
        await dispatch({ _tag: 'Brain', sessionId: fixture.root, event }, nowMs);
      }
    };

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const watchFiber = yield* watchAntigravityBrain(fixture.root, {
            home,
            pollIntervalMs: 5,
            swarmWaitingHoldMs: 1500,
            now: () => virtualNow,
          }).pipe(
            Stream.runForEach((ev) => Effect.sync(() => void brainEvents.push(ev))),
            Effect.forkScoped,
          );

          // Group events into 500ms buckets (matching real watcher poll cadence) so the watcher
          // exercises real polling, change detection, and the 1.5s waiting hold.
          let lastPollAt = virtualNow;
          for (const item of timeline) {
            virtualNow = item.at;
            if (item.kind === 'file') {
              applyFile(item.ev);
            } else {
              const { dir, msg } = item.ev;
              if (dir === 'out' && msg.method === 'session/prompt' && typeof msg.id === 'number') {
                pendingPromptIds.add(msg.id);
                promptCount += 1;
                yield* Effect.promise(() =>
                  dispatch({ _tag: 'PromptSent', id: `p-${msg.id}`, parentStep: -1 }, item.at),
                );
              } else if (
                dir === 'in' &&
                typeof msg.id === 'number' &&
                pendingPromptIds.delete(msg.id)
              ) {
                const stopReason =
                  typeof msg.result?.stopReason === 'string' ? msg.result.stopReason : 'end_turn';
                yield* Effect.promise(() =>
                  dispatch({ _tag: 'PromptAnswered', stopReason }, item.at),
                );
              } else if (dir === 'in' && msg.method === 'session/update' && msg.params) {
                const decoded = decodeSessionUpdate(msg.params.update);
                if (decoded !== null) {
                  yield* Effect.promise(() =>
                    dispatch({ _tag: 'Update', update: decoded }, item.at),
                  );
                }
              }
            }
            if (item.at - lastPollAt >= 500) {
              lastPollAt = item.at;
              yield* Effect.sleep('12 millis');
              yield* Effect.promise(() => drainBrain(virtualNow));
            }
          }

          // Final polls past the 1.5s hold window
          virtualNow += 2000;
          yield* Effect.sleep('25 millis');
          yield* Effect.promise(() => drainBrain(virtualNow));
          yield* Fiber.interrupt(watchFiber);
        }),
      ),
    );

    lastWakePendingAtEnd = await Effect.runPromise(
      hasPendingHighPriorityWake(fixture.root, { home }),
    );
  });

  return {
    promptCount,
    settledCount,
    spawns,
    summaries,
    memberStatesSeen,
    swarmSnapshotCount,
    memberStepCount,
    finalState,
    lastWakePendingAtEnd,
  };
}

test('replay normal swarm recording through watchAntigravityBrain: chat settles, zero ghost subagents, board notices do not stall grace, and member states match recording', async () => {
  const result = await replayFixture(loadFixture('swarm-replay-normal'));
  assert.ok(result.promptCount >= 1);
  assert.ok(result.settledCount >= result.promptCount, 'chat must settle after prompts finish');
  assert.equal(result.finalState.settled, true);
  assert.equal(result.finalState.activeSubagents, 0);
  assert.equal(result.lastWakePendingAtEnd, false, 'leftover board notices must not stall grace');
  assert.ok(result.swarmSnapshotCount >= 2);
  assert.ok(result.memberStepCount >= 1);
  assert.equal(
    result.spawns.filter((s) => s.kind === 'subagent').length,
    0,
    'swarm calls must not create ghost or merged subagent spawns',
  );
  const lastSummary = result.summaries.at(-1);
  assert.ok(lastSummary, 'swarm summary should be published');
  assert.ok(lastSummary.anchorToolUseId !== null, 'first swarm call should be anchored');
  assert.equal(lastSummary.status, 'stopped');
  assert.equal(lastSummary.working, false);

  // Verify specific member states from the recording
  const byName = new Map(lastSummary.members.map((m) => [m.name, m]));
  assert.equal(byName.get('docs-check')?.state, 'removed');
  assert.equal(byName.get('blue')?.state, 'waiting');
  assert.equal(byName.get('red')?.state, 'waiting');
  assert.equal(byName.get('monitor')?.role, 'monitor');
  assert.equal(result.memberStatesSeen.get('blue')?.has('working'), true);
  assert.equal(result.memberStatesSeen.get('blue')?.has('waiting'), true);

  assert.equal(typeof byName.get('blue')?.briefSeq, 'number');
  for (const summary of result.summaries) {
    for (const member of summary.members) {
      if (member.state !== 'working') assert.equal(member.workingSince, null);
    }
  }
  assert.ok(
    result.summaries.some((summary) =>
      summary.members.some((member) => member.name === 'blue' && member.workingSince !== null),
    ),
  );
});

test('replay stopped swarm recording through watchAntigravityBrain: chat settles, zero ghost subagents, and killed/waiting member states match recording', async () => {
  const result = await replayFixture(loadFixture('swarm-replay-stop'));
  assert.ok(result.promptCount >= 1);
  assert.ok(result.settledCount >= 1);
  assert.equal(result.finalState.settled, true);
  assert.equal(result.finalState.activeSubagents, 0);
  assert.equal(result.lastWakePendingAtEnd, false);
  assert.equal(result.spawns.filter((s) => s.kind === 'subagent').length, 0);
  const lastSummary = result.summaries.at(-1);
  assert.ok(lastSummary);
  assert.equal(lastSummary.status, 'stopped');
  assert.equal(lastSummary.working, false);

  const byName = new Map(lastSummary.members.map((m) => [m.name, m]));
  assert.equal(byName.get('docs-check')?.state, 'removed');
  assert.equal(byName.get('greet-1')?.state, 'removed');
  assert.equal(byName.get('greet-2')?.state, 'waiting');
  assert.equal(byName.get('red')?.state, 'waiting');
});
