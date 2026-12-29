import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Effect, Queue, Stream } from 'effect';

import { sdkObservations } from '../../observation/sdk-events.js';
import { sanitizeEventForRecording } from '../../observation/sdk-recorder.js';
import {
  COMPACTION_NOTICE_CODES,
  makeLiveSdkSession,
  type LiveSdkEvent,
  type LiveSdkSession,
  type LiveSdkSessionSource,
  type LiveSdkSourceCommand,
  type LiveSdkSourceEvent,
} from './index.js';

function waitUntil(
  predicate: () => boolean,
  label: string,
  timeoutMs = 2_000,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
      if (Date.now() >= deadline) {
        assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
      }
      yield* Effect.sleep('10 millis');
    }
  });
}

function waitForSnapshot(
  session: LiveSdkSession,
  predicate: (snap: Effect.Success<LiveSdkSession['snapshot']>) => boolean,
  label: string,
  timeoutMs = 2_000,
) {
  return Effect.gen(function* () {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const snap = yield* session.snapshot;
      if (predicate(snap)) return snap;
      if (Date.now() >= deadline) {
        assert.fail(`Timed out after ${timeoutMs}ms waiting for: ${label}`);
      }
      yield* Effect.sleep('10 millis');
    }
  });
}

function makeTestSource(
  onConnect: (
    commands: Stream.Stream<LiveSdkSourceCommand>,
    emit: (ev: LiveSdkSourceEvent) => Effect.Effect<void>,
  ) => Effect.Effect<void>,
  opts?: {
    readonly initialSessionId?: string | null;
    readonly initialHistory?: LiveSdkSessionSource['initialHistory'];
  },
): LiveSdkSessionSource {
  const settings = {
    model: 'test-model',
    effort: null,
    options: {},
    effectiveOptions: {},
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  };
  return {
    initialSessionId: opts?.initialSessionId ?? 'ses-1',
    initialHistory: opts?.initialHistory ?? [
      { _tag: 'prompt', parentToolUseId: null, text: 'hello', isMeta: false, id: 'p1' },
      { _tag: 'text', parentToolUseId: null, text: 'world' },
    ],
    initialSpawns: [],
    handshake: Effect.succeed({
      capabilities: {
        harness: 'claude',
        protocolLabel: 'Test',
        models: [],
        optionGroups: [],
        plan: { supported: false, applies: 'now' },
        rewind: { conversation: false, files: false },
        compact: { supported: true, supportsInstructions: true },
        supportsSteer: false,
        supportsInterrupt: true,
        supportsImages: false,
        updatedAt: '2026-12-23T00:00:00.000Z',
      },
      settings,
      context: {
        usedTokens: 50_000,
        estimated: false,
        maxTokens: 200_000,
        percentage: 25,
        groups: {
          estimated: true,
          items: [
            { kind: 'system', tokens: 10_000 },
            { kind: 'conversation', tokens: 40_000 },
          ],
        },
        autoCompactAtTokens: 160_000,
        mayCompactSooner: false,
        inputTokens: 40_000,
        cachedTokens: 10_000,
        outputTokens: 500,
      },
    }),
    skillRefresh: 'push',
    discoverSkills: Effect.succeed([]),
    connect: (input) =>
      Stream.callback<LiveSdkSourceEvent>((queue) =>
        Effect.gen(function* () {
          yield* onConnect(input, (ev) => Queue.offer(queue, ev).pipe(Effect.asVoid)).pipe(
            Effect.forkScoped,
          );
        }),
      ),
    interrupt: Effect.void,
    ready: Effect.void,
    respondToPrompt: () => Effect.void,
    revisePlan: () => Effect.succeed('opened_turn'),
    cancelActivePrompt: () => Effect.void,
    setModel: () => Effect.void,
    setEffort: () => Effect.void,
    setOption: () => Effect.void,
    setPlan: () => Effect.void,
    messageSubagent: () => Effect.void,
    stopSpawn: () => Effect.void,
    stopSwarm: Effect.void,
    readWorkflowAgentTranscript: () => Effect.succeed([]),
  };
}

describe('LiveSdkSession compaction metadata, queue hold, empty check, and prompted turns', () => {
  test('refuses /compact on empty session even when sessionId !== null', async () => {
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource(() => Effect.void, {
            initialSessionId: 'ses-empty',
            initialHistory: [],
          });
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-empty',
            harness: 'antigravity',
            source,
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'empty session idle',
          );
          return yield* session.compact().pipe(Effect.result);
        }),
      ),
    );
    assert.equal(result._tag, 'Failure');
    if (result._tag === 'Failure') {
      assert.equal(result.failure._tag, 'CompactRefused');
      if (result.failure._tag === 'CompactRefused') {
        assert.equal(result.failure.reason, 'empty_session');
      }
    }
  });

  test('fills missing manual facts, guarantees CompactionState false, holds queue on interrupt without creating a turn', async () => {
    const recorded: LiveSdkEvent[] = [];
    const dispatched: LiveSdkSourceCommand[] = [];
    const result = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            commands.pipe(
              Stream.runForEach((cmd) =>
                Effect.gen(function* () {
                  dispatched.push(cmd);
                  if (cmd.kind === 'compact' && cmd.id === 'cmp-manual') {
                    yield* emit({
                      _tag: 'Entry',
                      entry: {
                        _tag: 'compaction',
                        parentToolUseId: null,
                        id: 'native-1',
                        trigger: null,
                        before: null,
                        after: null,
                        durationMs: null,
                        instructions: null,
                        completedAt: null,
                      },
                    });
                    // Deliberately omit CompactionState false to verify live-session emits it before Settled
                    yield* emit({ _tag: 'Settled' });
                  } else if (cmd.kind === 'compact' && cmd.id === 'cmp-merge-groups') {
                    yield* emit({
                      _tag: 'Entry',
                      entry: {
                        _tag: 'compaction',
                        parentToolUseId: null,
                        id: 'native-merge',
                        trigger: 'manual',
                        before: { tokens: 80_000, estimated: false, groups: null },
                        after: null,
                        durationMs: 1_500,
                        instructions: null,
                        completedAt: Date.now(),
                      },
                    });
                    yield* emit({ _tag: 'CompactionState', compacting: false });
                    yield* emit({ _tag: 'Settled' });
                  } else if (cmd.kind === 'compact' && cmd.id === 'cmp-int') {
                    yield* Effect.sleep('20 millis');
                    yield* emit({
                      _tag: 'Notice',
                      tone: 'info',
                      code: COMPACTION_NOTICE_CODES.interrupted,
                      text: '',
                      at: Date.now(),
                    });
                    yield* emit({ _tag: 'Settled' });
                  }
                }),
              ),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-1',
            harness: 'claude',
            source,
            onEvent: (ev) =>
              Effect.sync(() => {
                recorded.push(ev);
              }),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'session idle',
          );

          // 1. Ordinary manual compact -> fills trigger, before, instructions, durationMs, emits CompactionState false
          yield* session.compact({ id: 'cmp-manual', instructions: 'keep auth' });
          yield* waitForSnapshot(
            session,
            (s) => !s.busy && s.history.some((e) => e._tag === 'compaction' && e.id === 'native-1'),
            'manual compact settled',
          );

          // 1b. Manual compact where harness supplies before.tokens with groups: null -> rescales & preserves saved groups
          yield* session.compact({ id: 'cmp-merge-groups' });
          yield* waitForSnapshot(
            session,
            (s) =>
              !s.busy && s.history.some((e) => e._tag === 'compaction' && e.id === 'native-merge'),
            'merge-groups compact settled',
          );

          // 2. Ordinary interrupted compact with a queued follow-up prompt -> queue must NOT drain!
          yield* session.compact({ id: 'cmp-int' });
          yield* session.send({
            id: 'q-after-int',
            prompt: 'should stay queued',
            modifiers: [],
            delivery: 'queue',
          });
          return yield* waitForSnapshot(
            session,
            (s) =>
              !s.busy &&
              recorded.some(
                (e) => e._tag === 'Notice' && e.code === COMPACTION_NOTICE_CODES.interrupted,
              ),
            'interrupted compact settled',
          );
        }),
      ),
    );

    const cmpEntry = result.history.find((e) => e._tag === 'compaction' && e.id === 'native-1');
    assert.ok(cmpEntry && cmpEntry._tag === 'compaction');
    assert.equal(cmpEntry.trigger, 'manual');
    assert.equal(cmpEntry.instructions, 'keep auth');
    assert.equal(cmpEntry.before?.tokens, 50_000);
    assert.equal(cmpEntry.before?.groups?.length, 2);
    assert.ok(cmpEntry.durationMs !== null);

    const mergedEntry = result.history.find(
      (e) => e._tag === 'compaction' && e.id === 'native-merge',
    );
    assert.ok(mergedEntry && mergedEntry._tag === 'compaction');
    assert.equal(mergedEntry.before?.tokens, 80_000);
    assert.equal(mergedEntry.before?.estimated, false);
    assert.ok(mergedEntry.before?.groups !== null);
    assert.equal(
      mergedEntry.before.groups.reduce((sum, g) => sum + g.tokens, 0),
      80_000,
    );
    assert.equal(
      recorded.filter((e) => e._tag === 'CompactionState' && e.compacting === false).length >= 2,
      true,
    );
    // Queued prompt stayed queued after interrupted compaction
    assert.equal(result.queuedPrompts?.length, 1);
    assert.equal(result.queuedPrompts?.[0]?.id, 'q-after-int');
    assert.equal(
      dispatched.some((c) => c.kind !== 'compact' && c.id === 'q-after-int'),
      false,
    );

    // Ordinary compactions must NOT open any eligible turn in sdkObservations!
    const lines = recorded
      .map((ev, idx) => ({
        receivedAt: new Date(1_700_000_000_000 + idx * 100).toISOString(),
        event: sanitizeEventForRecording(ev),
      }))
      .filter(
        (x): x is { receivedAt: string; event: NonNullable<typeof x.event> } => x.event !== null,
      )
      .map(({ receivedAt, event }) => ({ receivedAt, line: { _tag: 'Event' as const, event } }));
    const { observations } = sdkObservations(lines);
    assert.equal(
      observations.some(
        (o) => o._tag === 'Activity' && o.state === 'working' && o.turnStart === 'eligible',
      ),
      false,
    );
  });

  test('prompted compaction (asPromptTurn: true) opens and closes a turn for completed, nothing-to-compact, and failed without adding a user message', async () => {
    const runPrompted = async (mode: 'completed' | 'nothing' | 'failed') => {
      const recorded: LiveSdkEvent[] = [];
      const snap = await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const source = makeTestSource((commands, emit) =>
              commands.pipe(
                Stream.runForEach((cmd) =>
                  Effect.gen(function* () {
                    if (cmd.kind !== 'compact') return;
                    if (mode === 'completed') {
                      yield* emit({
                        _tag: 'Entry',
                        entry: {
                          _tag: 'compaction',
                          parentToolUseId: null,
                          id: 'cmp-ok',
                          trigger: 'manual',
                          before: null,
                          after: null,
                          durationMs: 10,
                          instructions: null,
                          completedAt: Date.now(),
                        },
                      });
                    } else if (mode === 'nothing') {
                      yield* emit({
                        _tag: 'Notice',
                        tone: 'info',
                        code: COMPACTION_NOTICE_CODES.nothingToCompact,
                        text: '',
                        at: Date.now(),
                      });
                    } else {
                      yield* emit({
                        _tag: 'Notice',
                        tone: 'warn',
                        code: COMPACTION_NOTICE_CODES.failed,
                        text: '',
                        at: Date.now(),
                      });
                    }
                    yield* emit({ _tag: 'Settled' });
                  }),
                ),
              ),
            );
            const session = yield* makeLiveSdkSession({
              executionId: `exec-${mode}`,
              harness: 'claude',
              source,
              onEvent: (ev) =>
                Effect.sync(() => {
                  recorded.push(ev);
                }),
            });
            yield* waitForSnapshot(
              session,
              (s) => s.capabilities.compact?.supported === true,
              `${mode} session idle`,
            );
            yield* session.compact({ id: `prompted-${mode}`, asPromptTurn: true });
            return yield* waitForSnapshot(
              session,
              (s) =>
                !s.busy && recorded.some((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd'),
              `${mode} prompted compact settled`,
            );
          }),
        ),
      );
      const lines = recorded
        .map((ev, idx) => ({
          receivedAt: new Date(1_700_000_000_000 + idx * 100).toISOString(),
          event: sanitizeEventForRecording(ev),
        }))
        .filter(
          (x): x is { receivedAt: string; event: NonNullable<typeof x.event> } => x.event !== null,
        )
        .map(({ receivedAt, event }) => ({ receivedAt, line: { _tag: 'Event' as const, event } }));
      return { snap, observations: sdkObservations(lines).observations };
    };

    const ok = await runPrompted('completed');
    assert.equal(ok.snap.history.filter((e) => e._tag === 'prompt').length, 1); // no extra user message
    assert.ok(
      ok.observations.some(
        (o) => o._tag === 'Activity' && o.state === 'working' && o.turnStart === 'eligible',
      ),
    );
    assert.ok(ok.observations.some((o) => o._tag === 'Activity' && o.state === 'done'));

    const nothing = await runPrompted('nothing');
    assert.ok(nothing.observations.some((o) => o._tag === 'Activity' && o.state === 'done'));

    const failed = await runPrompted('failed');
    assert.ok(failed.observations.some((o) => o._tag === 'Activity' && o.state === 'error'));
  });

  test('prompted compaction settling without an entry or notice reports error (never silent success)', async () => {
    const recorded: LiveSdkEvent[] = [];
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            commands.pipe(
              Stream.runForEach((cmd) =>
                cmd.kind === 'compact' ? emit({ _tag: 'Settled' }) : Effect.void,
              ),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-unknown',
            harness: 'claude',
            source,
            onEvent: (ev) =>
              Effect.sync(() => {
                recorded.push(ev);
              }),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'unknown session idle',
          );
          yield* session.compact({ id: 'prompted-unknown', asPromptTurn: true });
          yield* waitUntil(
            () => recorded.some((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd'),
            'unknown prompted compact turnEnd',
          );
        }),
      ),
    );
    const turnEnd = recorded.find(
      (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
        e._tag === 'Entry' && e.entry._tag === 'turnEnd',
    );
    assert.ok(turnEnd && turnEnd.entry._tag === 'turnEnd');
    assert.equal(turnEnd.entry.outcome, 'error');
  });

  test('all five real adapter event sequences into LiveSdkSession emit one notice, CompactionState false, right prompted turnEnd, and hold queued prompts on interrupt', async () => {
    const { step: claudeStep, initialTurnState: claudeInit } =
      await import('../../claude/sdk/turn.js');
    const { step: codexStep, initialTurnState: codexInit } =
      await import('../../codex/sdk/turn.js');
    const { createInitialOpenCodeTurnState, stepOpenCodeTurn } =
      await import('../../opencode/sdk/turn.js');
    const { createInitialPiTurnState, stepPiTurn } = await import('../../pi/sdk/turn.js');
    const { step: agyStep, initialTurnState: agyInit } =
      await import('../../antigravity/sdk/fluidcast-turn.js');

    const adapterEvents = (
      harness: 'claude' | 'codex' | 'opencode' | 'pi' | 'antigravity',
      mode: 'interrupted' | 'failed',
    ): readonly LiveSdkSourceEvent[] => {
      if (harness === 'claude') {
        let s = claudeInit(false);
        const out: LiveSdkSourceEvent[] = [];
        const push = (frame: unknown, wasInterrupted: boolean) => {
          const [next, evs] = claudeStep(
            s,
            { _tag: 'Frame', frame: frame as never },
            {
              isManualCompactRun: true,
              wasInterrupted,
              nowMs: 1000,
            },
          );
          s = next;
          for (const e of evs) {
            if (e._tag !== 'StartGrace' && e._tag !== 'CancelGrace' && e._tag !== 'Fault') {
              out.push(e);
            }
          }
        };
        const isInt = mode === 'interrupted';
        push({ type: 'system', subtype: 'session_state_changed', state: 'running' }, isInt);
        push({ type: 'system', subtype: 'status', status: 'compacting' }, isInt);
        push(
          {
            type: 'system',
            subtype: 'status',
            status: null,
            compact_result: 'failed',
            compact_error: isInt ? 'API Error: Request was aborted.' : 'Provider error',
          },
          isInt,
        );
        push(
          {
            type: 'result',
            subtype: 'success',
            is_error: false,
            num_turns: 0,
            total_cost_usd: 0,
            result: '',
          },
          isInt,
        );
        push({ type: 'system', subtype: 'session_state_changed', state: 'idle' }, isInt);
        return out;
      }
      if (harness === 'codex') {
        let s = codexInit('t1');
        const out: LiveSdkSourceEvent[] = [];
        const push = (method: string, params: unknown) => {
          const [next, evs] = codexStep(s, { method, params });
          s = next;
          for (const e of evs) {
            if (e._tag !== 'MainTurnCompleted') out.push(e);
          }
        };
        push('turn/started', { threadId: 't1', turn: { id: 'turn-1', status: 'inProgress' } });
        push('item/started', {
          threadId: 't1',
          turnId: 'turn-1',
          item: { type: 'contextCompaction', id: 'c1', startedAtMs: 1000 },
        });
        push('turn/completed', {
          threadId: 't1',
          turn: {
            id: 'turn-1',
            status: mode === 'interrupted' ? 'interrupted' : 'failed',
            error: mode === 'failed' ? { message: 'boom' } : null,
          },
        });
        push('thread/status/changed', { threadId: 't1', status: { type: 'idle' } });
        return out;
      }
      if (harness === 'opencode') {
        const s0 = createInitialOpenCodeTurnState({
          rootSessionId: 'ses_1',
          settings: {
            model: null,
            effort: null,
            options: {},
            effectiveOptions: {},
            pendingOptions: {},
            plan: false,
            pendingPlan: null,
          },
        });
        const r1 = stepOpenCodeTurn(s0, {
          _tag: 'SseEvent',
          event: {
            type: 'session.compaction.started',
            created: 1000,
            data: { sessionID: 'ses_1', reason: 'manual', inputID: 'm1' },
          },
          nowMs: 1000,
        });
        const r2 = stepOpenCodeTurn(r1.state, {
          _tag: 'SseEvent',
          event: {
            type: 'session.compaction.failed',
            created: 1200,
            data: {
              sessionID: 'ses_1',
              error: {
                type: mode === 'interrupted' ? 'aborted' : 'provider_error',
                message: 'raw',
              },
            },
          },
          nowMs: 1200,
        });
        return [...r1.events, ...r2.events, { _tag: 'Settled' }];
      }
      if (harness === 'pi') {
        const s0 = createInitialPiTurnState({ sessionId: 'ses_pi', isResume: false });
        const r1 = stepPiTurn(s0, { _tag: 'ManualCompactionStarted', nowMs: 1000 });
        const r2 = stepPiTurn(r1.state, {
          _tag: 'RpcEvent',
          event:
            mode === 'interrupted'
              ? { type: 'compaction_end', aborted: true }
              : { type: 'compaction_end', aborted: false, errorMessage: 'Summarization failed' },
          nowMs: 1200,
        });
        const r3 = stepPiTurn(r2.state, {
          _tag: 'ManualCompactionFinished',
          ok: false,
          errorMessage: mode === 'interrupted' ? 'Compaction cancelled' : 'Summarization failed',
          nowMs: 1210,
        });
        return [...r1.events, ...r2.events, ...r3.events];
      }
      // Antigravity: worker emits CompactionState false + Notice + PromptAnswered -> fluidcast-turn emits turnEnd + Settled
      let s = agyInit({ rootSessionId: 'ses_agy' });
      const out: LiveSdkSourceEvent[] = [];
      const push = (input: Parameters<typeof agyStep>[1]) => {
        const [next, evs] = agyStep(s, input);
        s = next;
        for (const e of evs) {
          if (
            e._tag !== 'CheckUpstream' &&
            e._tag !== 'StartGrace' &&
            e._tag !== 'CancelGrace' &&
            e._tag !== 'StartSilence' &&
            e._tag !== 'CancelSilence' &&
            e._tag !== 'StartWakeGrace' &&
            e._tag !== 'CancelWakeGrace'
          ) {
            out.push(e);
          }
        }
      };
      push({ _tag: 'PromptSent', id: 'cmp-agy', parentStep: 1 });
      out.push({ _tag: 'CompactionState', compacting: false });
      out.push({
        _tag: 'Notice',
        tone: mode === 'interrupted' ? 'info' : 'warn',
        code:
          mode === 'interrupted'
            ? COMPACTION_NOTICE_CODES.interrupted
            : COMPACTION_NOTICE_CODES.failed,
        text: '',
        at: 1200,
      });
      push({
        _tag: 'PromptAnswered',
        stopReason: mode === 'interrupted' ? 'cancelled' : 'AntigravityCompactionFailed',
      });
      if (s.activeGrace !== 0) {
        push({
          _tag: 'GraceElapsed',
          grace: s.activeGrace,
          wakePending: false,
          unfinishedSubagents: [],
        });
      }
      return out;
    };

    for (const harness of ['claude', 'codex', 'opencode', 'pi', 'antigravity'] as const) {
      for (const mode of ['interrupted', 'failed'] as const) {
        // 1. Prompted run: right turnEnd outcome + single notice + CompactionState false
        const promptedEvents: LiveSdkEvent[] = [];
        await Effect.runPromise(
          Effect.scoped(
            Effect.gen(function* () {
              const source = makeTestSource((commands, emit) =>
                commands.pipe(
                  Stream.runForEach((cmd) =>
                    Effect.gen(function* () {
                      if (cmd.kind !== 'compact') return;
                      for (const ev of adapterEvents(harness, mode)) {
                        yield* emit(ev);
                      }
                    }),
                  ),
                ),
              );
              const session = yield* makeLiveSdkSession({
                executionId: `exec-${harness}-${mode}-prompted`,
                harness,
                source,
                onEvent: (ev) =>
                  Effect.sync(() => {
                    promptedEvents.push(ev);
                  }),
              });
              yield* waitForSnapshot(
                session,
                (s) => s.capabilities.compact?.supported === true,
                `${harness}/${mode} prompted session idle`,
              );
              yield* session.compact({ id: `cmp-${harness}-${mode}`, asPromptTurn: true });
              yield* waitForSnapshot(
                session,
                (s) =>
                  !s.busy &&
                  promptedEvents.some((e) => e._tag === 'Entry' && e.entry._tag === 'turnEnd'),
                `${harness}/${mode} prompted compact settled`,
              );
            }),
          ),
        );
        const notices = promptedEvents.filter((e) => e._tag === 'Notice');
        assert.equal(notices.length, 1, `${harness}/${mode} should emit exactly one notice`);
        assert.equal(
          notices[0]?._tag === 'Notice' && notices[0].code,
          mode === 'interrupted'
            ? COMPACTION_NOTICE_CODES.interrupted
            : COMPACTION_NOTICE_CODES.failed,
        );
        assert.ok(
          promptedEvents.some((e) => e._tag === 'CompactionState' && e.compacting === false),
          `${harness}/${mode} should emit CompactionState false`,
        );
        const turnEnds = promptedEvents.filter(
          (e): e is Extract<LiveSdkEvent, { _tag: 'Entry' }> =>
            e._tag === 'Entry' && e.entry._tag === 'turnEnd',
        );
        assert.equal(turnEnds.length, 1, `${harness}/${mode} should emit one turnEnd`);
        assert.equal(
          turnEnds[0]?.entry._tag === 'turnEnd' && turnEnds[0].entry.outcome,
          mode === 'interrupted' ? 'interrupted' : 'error',
          `${harness}/${mode} turnEnd outcome mismatch`,
        );

        // 2. Ordinary interrupted run: queued prompt stays queued!
        if (mode === 'interrupted') {
          const dispatched: LiveSdkSourceCommand[] = [];
          const snap = await Effect.runPromise(
            Effect.scoped(
              Effect.gen(function* () {
                const source = makeTestSource((commands, emit) =>
                  commands.pipe(
                    Stream.runForEach((cmd) =>
                      Effect.gen(function* () {
                        dispatched.push(cmd);
                        if (cmd.kind !== 'compact') return;
                        yield* Effect.sleep('15 millis');
                        for (const ev of adapterEvents(harness, 'interrupted')) {
                          yield* emit(ev);
                        }
                      }),
                    ),
                  ),
                );
                const session = yield* makeLiveSdkSession({
                  executionId: `exec-${harness}-ord-int`,
                  harness,
                  source,
                });
                yield* waitForSnapshot(
                  session,
                  (s) => s.capabilities.compact?.supported === true,
                  `${harness} ord-int session idle`,
                );
                yield* session.compact({ id: `ord-${harness}` });
                yield* session.send({
                  id: `queued-${harness}`,
                  prompt: 'wait behind interrupted compact',
                  modifiers: [],
                  delivery: 'queue',
                });
                return yield* waitForSnapshot(
                  session,
                  (s) => !s.busy && s.lastOutcome === 'interrupted',
                  `${harness} ord-int settled`,
                );
              }),
            ),
          );
          assert.equal(
            snap.queuedPrompts?.length,
            1,
            `${harness}: queued prompt must stay queued after interrupted compaction`,
          );
          assert.equal(
            dispatched.some((c) => c.kind !== 'compact' && c.id === `queued-${harness}`),
            false,
          );
        }
      }
    }
  });

  test('says who asked for a running compaction, on the event and to a reconnecting client', async () => {
    const recorded: LiveSdkEvent[] = [];
    const [manual, unasked] = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            commands.pipe(
              Stream.runForEach((cmd) =>
                cmd.kind === 'compact'
                  ? Effect.void
                  : // The harness compacts on its own while it works on a prompt.
                    emit({ _tag: 'CompactionState', compacting: true }),
              ),
            ),
          );
          const open = (executionId: string) =>
            makeLiveSdkSession({
              executionId,
              harness: 'claude',
              source,
              onEvent: (ev) => Effect.sync(() => void recorded.push(ev)),
            });
          const asked = yield* open('exec-asked');
          yield* waitForSnapshot(
            asked,
            (s) => s.capabilities.compact?.supported === true,
            'asked session idle',
          );
          yield* asked.compact({ id: 'cmp-1', instructions: 'keep auth' });
          const manualSnap = yield* waitForSnapshot(
            asked,
            (s) => s.compactingTrigger === 'manual',
            'asked compactingTrigger manual',
          );
          const auto = yield* open('exec-auto');
          yield* waitForSnapshot(
            auto,
            (s) => s.capabilities.compact?.supported === true,
            'auto session idle',
          );
          yield* auto.send({ id: 'p-2', prompt: 'go on', modifiers: [], delivery: 'send' });
          const unaskedSnap = yield* waitForSnapshot(
            auto,
            (s) => (s.compactingStartedAt ?? null) !== null,
            'auto compactingStartedAt set',
          );
          return [manualSnap, unaskedSnap] as const;
        }),
      ),
    );
    assert.equal(manual.compactingTrigger, 'manual');
    assert.equal(manual.compactingInstructions, 'keep auth');
    assert.notEqual(unasked.compactingStartedAt ?? null, null);
    // No request of ours is not proof that the harness decided on its own.
    assert.equal(unasked.compactingTrigger, null);
    assert.equal(unasked.compactingInstructions, null);
    assert.deepEqual(
      recorded.flatMap((ev) =>
        ev._tag === 'CompactionState' && ev.compacting ? [[ev.trigger, ev.instructions]] : [],
      ),
      [
        ['manual', 'keep auth'],
        [null, null],
      ],
    );
  });

  test('ordinary compaction suppresses main-thread turnEnd from history while keeping lastOutcome and pausing queued prompts', async () => {
    const emitted: LiveSdkEvent[] = [];
    const sentCommands: LiveSdkSourceCommand[] = [];
    const snapshot = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            Stream.runForEach(commands, (cmd) =>
              Effect.gen(function* () {
                sentCommands.push(cmd);
                if (cmd.kind === 'compact') {
                  yield* emit({ _tag: 'CompactionState', compacting: true });
                  yield* Effect.sleep('15 millis');
                  yield* emit({
                    _tag: 'Notice',
                    tone: 'info',
                    code: COMPACTION_NOTICE_CODES.interrupted,
                    text: '',
                    at: Date.now(),
                  });
                  yield* emit({ _tag: 'CompactionState', compacting: false });
                  yield* emit({
                    _tag: 'Entry',
                    entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
                  });
                  yield* emit({ _tag: 'Settled' });
                }
              }),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-ord-turnend',
            harness: 'claude',
            source,
            onEvent: (ev) => Effect.sync(() => void emitted.push(ev)),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'ord-turnend session idle',
          );
          yield* session.compact({ id: 'cmp-ord' });
          yield* session.send({
            id: 'p-queued',
            prompt: 'wait for me',
            modifiers: [],
            delivery: 'queue',
          });
          return yield* waitForSnapshot(
            session,
            (s) => !s.busy && s.lastOutcome === 'interrupted',
            'ord-turnend settled',
          );
        }),
      ),
    );

    assert.equal(snapshot.lastOutcome, 'interrupted');
    assert.equal(
      snapshot.history.some((e) => e._tag === 'turnEnd'),
      false,
    );
    assert.equal(
      emitted.some((ev) => ev._tag === 'Entry' && ev.entry._tag === 'turnEnd'),
      false,
    );
    assert.equal(snapshot.queuedPrompts?.length, 1);
    assert.equal(
      sentCommands.some((c) => c.kind !== 'compact' && c.id === 'p-queued'),
      false,
    );
  });

  test('automatic compaction inside a user turn preserves the turnEnd in history', async () => {
    const emitted: LiveSdkEvent[] = [];
    const snapshot = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            Stream.runForEach(commands, (cmd) =>
              Effect.gen(function* () {
                if (cmd.kind !== 'compact') {
                  yield* emit({ _tag: 'CompactionState', compacting: true });
                  yield* emit({
                    _tag: 'Entry',
                    entry: {
                      _tag: 'compaction',
                      parentToolUseId: null,
                      id: 'auto-1',
                      trigger: 'auto',
                      before: { tokens: 100_000, estimated: false, groups: null },
                      after: { tokens: 20_000, estimated: false, groups: null },
                      durationMs: 1200,
                      instructions: null,
                      completedAt: Date.now(),
                    },
                  });
                  yield* emit({ _tag: 'CompactionState', compacting: false });
                  yield* emit({
                    _tag: 'Entry',
                    entry: { _tag: 'text', parentToolUseId: null, text: 'reply after auto' },
                  });
                  yield* emit({
                    _tag: 'Entry',
                    entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
                  });
                  yield* emit({ _tag: 'Settled' });
                }
              }),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-auto-turnend',
            harness: 'claude',
            source,
            onEvent: (ev) => Effect.sync(() => void emitted.push(ev)),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'auto-turnend session idle',
          );
          yield* session.send({
            id: 'p-auto',
            prompt: 'continue',
            modifiers: [],
            delivery: 'send',
          });
          return yield* waitForSnapshot(
            session,
            (s) => !s.busy && s.lastOutcome === 'interrupted',
            'auto-turnend settled',
          );
        }),
      ),
    );

    assert.equal(snapshot.lastOutcome, 'interrupted');
    assert.equal(
      snapshot.history.some((e) => e._tag === 'turnEnd' && e.outcome === 'interrupted'),
      true,
    );
    assert.equal(
      emitted.some((ev) => ev._tag === 'Entry' && ev.entry._tag === 'turnEnd'),
      true,
    );
  });

  test('ordinary compaction preserves turnEnd when it carries usage_limit + resetsAt or an error message, and emits a notice when interrupted with no prior notice', async () => {
    // 1. usage_limit with resetsAt is preserved so the user sees the limit and reset time
    const limitEmitted: LiveSdkEvent[] = [];
    const limitSnap = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            Stream.runForEach(commands, (cmd) =>
              Effect.gen(function* () {
                if (cmd.kind === 'compact') {
                  yield* emit({ _tag: 'CompactionState', compacting: true });
                  yield* emit({
                    _tag: 'Notice',
                    tone: 'warn',
                    code: COMPACTION_NOTICE_CODES.failed,
                    text: '',
                    at: Date.now(),
                  });
                  yield* emit({ _tag: 'CompactionState', compacting: false });
                  yield* emit({
                    _tag: 'Entry',
                    entry: {
                      _tag: 'turnEnd',
                      parentToolUseId: null,
                      outcome: 'usage_limit',
                      resetsAt: 1_798_088_400_000,
                    },
                  });
                  yield* emit({ _tag: 'Settled' });
                }
              }),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-ord-limit',
            harness: 'codex',
            source,
            onEvent: (ev) => Effect.sync(() => void limitEmitted.push(ev)),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'ord-limit session idle',
          );
          yield* session.compact({ id: 'cmp-limit' });
          return yield* waitForSnapshot(
            session,
            (s) =>
              !s.busy && s.history.some((e) => e._tag === 'turnEnd' && e.outcome === 'usage_limit'),
            'ord-limit settled',
          );
        }),
      ),
    );
    assert.equal(
      limitSnap.history.some(
        (e) =>
          e._tag === 'turnEnd' && e.outcome === 'usage_limit' && e.resetsAt === 1_798_088_400_000,
      ),
      true,
    );
    assert.equal(
      limitEmitted.some((ev) => ev._tag === 'Entry' && ev.entry._tag === 'turnEnd'),
      true,
    );

    // 2. error turnEnd with a diagnostic message is preserved
    const errEmitted: LiveSdkEvent[] = [];
    const errSnap = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            Stream.runForEach(commands, (cmd) =>
              Effect.gen(function* () {
                if (cmd.kind === 'compact') {
                  yield* emit({ _tag: 'CompactionState', compacting: true });
                  yield* emit({ _tag: 'CompactionState', compacting: false });
                  yield* emit({
                    _tag: 'Entry',
                    entry: {
                      _tag: 'turnEnd',
                      parentToolUseId: null,
                      outcome: 'error',
                      message: 'Upstream 503',
                    },
                  });
                  yield* emit({ _tag: 'Settled' });
                }
              }),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-ord-err',
            harness: 'codex',
            source,
            onEvent: (ev) => Effect.sync(() => void errEmitted.push(ev)),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'ord-err session idle',
          );
          yield* session.compact({ id: 'cmp-err' });
          return yield* waitForSnapshot(
            session,
            (s) =>
              !s.busy &&
              s.history.some((e) => e._tag === 'turnEnd' && e.message === 'Upstream 503'),
            'ord-err settled',
          );
        }),
      ),
    );
    assert.equal(
      errSnap.history.some((e) => e._tag === 'turnEnd' && e.message === 'Upstream 503'),
      true,
    );

    // 3. Early Esc interrupt with NO prior compaction notice suppresses turnEnd and emits compaction_interrupted notice
    const earlyEmitted: LiveSdkEvent[] = [];
    const earlySnap = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const source = makeTestSource((commands, emit) =>
            Stream.runForEach(commands, (cmd) =>
              Effect.gen(function* () {
                if (cmd.kind === 'compact') {
                  yield* emit({ _tag: 'CompactionState', compacting: true });
                  yield* Effect.sleep('15 millis');
                  yield* emit({ _tag: 'CompactionState', compacting: false });
                  yield* emit({
                    _tag: 'Entry',
                    entry: { _tag: 'turnEnd', parentToolUseId: null, outcome: 'interrupted' },
                  });
                  yield* emit({ _tag: 'Settled' });
                }
              }),
            ),
          );
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-ord-early-esc',
            harness: 'codex',
            source,
            onEvent: (ev) => Effect.sync(() => void earlyEmitted.push(ev)),
          });
          yield* waitForSnapshot(
            session,
            (s) => s.capabilities.compact?.supported === true,
            'ord-early-esc session idle',
          );
          yield* session.compact({ id: 'cmp-early' });
          yield* session.send({
            id: 'p-early-q',
            prompt: 'stay paused',
            modifiers: [],
            delivery: 'queue',
          });
          return yield* waitForSnapshot(
            session,
            (s) => !s.busy && s.lastOutcome === 'interrupted',
            'ord-early-esc settled',
          );
        }),
      ),
    );
    assert.equal(earlySnap.lastOutcome, 'interrupted');
    assert.equal(
      earlySnap.history.some((e) => e._tag === 'turnEnd'),
      false,
    );
    assert.equal(
      earlyEmitted.some(
        (ev) => ev._tag === 'Notice' && ev.code === COMPACTION_NOTICE_CODES.interrupted,
      ),
      true,
    );
    assert.equal(earlySnap.queuedPrompts?.length, 1);
  });
});
