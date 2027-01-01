import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { Effect, Queue, Stream } from 'effect';

import type {
  OpenGuiSessionInput,
  ResetGuiSessionInput,
  ResumeGuiSessionInput,
  SendGuiMessageInput,
} from '@isagi/shared/contracts';
import { RuntimeApiError, RuntimeTransportError } from '@isagi/shared/runtime-client';

import { chatDraftAtom, updateDraft } from '../../lib/chat/draft-store.js';
import { chatOutboxAtom, enqueue } from '../../lib/chat/outbox.js';
import { keptStorageAtom } from '../../lib/chat/persisted.js';
import type { ChatSnapshot } from '../../lib/chat/snapshots.js';
import { memoryStorage, prompt, snapshot } from '../../lib/chat/test-support.js';
import { connectionLostAtom } from '../../lib/state/connection.js';
import { revalidationSignalAtom } from '../../lib/state/policy.js';
import { flush, makeTestRegistry } from '../../lib/state/testing.js';
import { makeGuiSessionDriver, makeGuiSessionHost } from './session-driver.js';

const sessionId = 7;

const notLive = () =>
  new RuntimeApiError({
    endpointId: 'gui.events',
    apiError: {
      code: 'gui_session_not_live',
      status: 409,
      message: 'not live',
      requestId: 'req-1',
    } as never,
  });

/**
 * A fake runtime: each `guiEvents` read is a queue the test feeds and ends; `openGuiSession` and
 * `sendGuiMessage` record their calls and answer as told.
 */
function harness(
  options: {
    send?: (input: SendGuiMessageInput) => Effect.Effect<never, unknown>;
    reset?: (
      input: ResetGuiSessionInput,
    ) => Effect.Effect<{ executionId: string; generation: number }, unknown>;
    resume?: (
      input: ResumeGuiSessionInput,
    ) => Effect.Effect<{ executionId: string; generation: number }, unknown>;
    /** `true` leaves every open pending, so the window before a reopen lands stays observable. */
    hangOpen?: boolean;
  } = {},
) {
  const streams: Array<Queue.Queue<unknown, unknown>> = [];
  const opens: OpenGuiSessionInput[] = [];
  const resetInputs: ResetGuiSessionInput[] = [];
  const resumeInputs: ResumeGuiSessionInput[] = [];
  const sends: SendGuiMessageInput[] = [];
  const timers: Array<{ run: () => void; ms: number; cancelled: boolean }> = [];
  let clock = 1_000;
  const registry = makeTestRegistry({
    initialValues: [[keptStorageAtom, memoryStorage()]],
    api: {
      openGuiSession: (_id, input) =>
        Effect.suspend(() => {
          opens.push(input);
          return options.hangOpen === true
            ? Effect.never
            : Effect.succeed({ executionId: `exec-${opens.length}` } as never);
        }),
      resetGuiSession: (_id, input) =>
        Effect.suspend(() => {
          resetInputs.push(input);
          return options.reset === undefined
            ? Effect.succeed({ executionId: `reset-${resetInputs.length}`, generation: 1 } as never)
            : (options.reset(input) as never);
        }),
      resumeGuiSession: (_id, input) =>
        Effect.suspend(() => {
          resumeInputs.push(input);
          return options.resume === undefined
            ? Effect.succeed({
                executionId: `resumed-${resumeInputs.length}`,
                generation: 2,
              } as never)
            : (options.resume(input) as never);
        }),
      guiEvents: () =>
        Stream.unwrap(
          Effect.gen(function* () {
            const queue = yield* Queue.unbounded<unknown, unknown>();
            streams.push(queue);
            return Stream.fromQueue(queue);
          }),
        ) as never,
      sendGuiMessage: (_id, input) =>
        Effect.suspend(() => {
          sends.push(input);
          return options.send === undefined
            ? Effect.succeed({ id: input.id } as never)
            : (options.send(input) as never);
        }),
    },
  });
  const driverOptions = {
    registry,
    agentSessionId: sessionId,
    now: () => clock,
    setTimer: (run: () => void, ms: number) => {
      const timer = { run, ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
  const driver = makeGuiSessionDriver(driverOptions);
  const latest = () => streams.at(-1)!;
  return {
    registry,
    driver,
    driverOptions,
    streams,
    opens,
    resets: () => resetInputs.length,
    resetInputs,
    sends,
    timers,
    tick: (ms: number) => {
      clock += ms;
    },
    feed: async (frame: unknown) => {
      Queue.offerUnsafe(latest(), frame);
      await flush();
    },
    endWith: async (error: unknown) => {
      await Effect.runPromise(Queue.fail(latest(), error));
      await flush();
    },
    fireTimers: async () => {
      for (const timer of timers.splice(0)) if (!timer.cancelled) timer.run();
      await flush();
    },
    outbox: () => registry.get(chatOutboxAtom(sessionId)),
    phase: () => driver.getView().lifecycle.phase,
  };
}

const kept: ChatSnapshot = {
  kind: 'context',
  at: 1,
  asOf: '14:32',
  usedTokens: 100,
  maxTokens: 200,
  groups: null,
  headline: '100 left',
  detail: '/context · 100 of 200 used',
};

const live = { executionState: 'live' as const, executionId: 'exec-0', fault: null };

describe('GUI session driver over a fake event stream', () => {
  test('live → transport drop → reconnecting → live again on the next Snapshot', async (t) => {
    const h = harness();
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    assert.deepEqual(h.opens, [], 'a live session is read, not opened');
    await h.feed(snapshot());
    assert.equal(h.phase(), 'live');

    await h.endWith(
      new RuntimeTransportError({ endpointId: 'gui.events', cause: 'reset' } as never),
    );
    assert.equal(h.phase(), 'reconnecting');
    assert.equal(h.timers.length, 1, 'a retry is scheduled');

    await h.fireTimers();
    assert.equal(
      h.phase(),
      'reconnecting',
      'the retry reads again; the screen stays until a Snapshot',
    );
    await h.feed(snapshot({ history: [prompt('hi')] }));
    assert.equal(h.phase(), 'live');
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
  });

  test('SessionFaulted is terminal until Reconnect, which reopens with relaunchFaulted', async (t) => {
    const h = harness();
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    await h.feed({ _tag: 'SessionFaulted', code: 'sdk_crashed', diagnostic: 'exit 1' });
    const lifecycle = h.driver.getView().lifecycle;
    assert.equal(lifecycle.phase, 'faulted');
    assert.equal(h.timers.length, 0, 'a fault never retries on its own');

    h.driver.reconnect();
    await flush();
    assert.deepEqual(h.opens, [{ relaunchFaulted: true }]);
    await h.feed(snapshot());
    assert.equal(h.phase(), 'live');
  });

  test('a message in flight when the pane leaves live is held, then resent with the same id', async (t) => {
    let refuse = true;
    const h = harness({
      send: () => (refuse ? Effect.fail(notLive()) : Effect.succeed({} as never)),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());

    h.registry.set(
      chatOutboxAtom(sessionId),
      enqueue([], {
        id: 'gui-1',
        text: 'hello',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      } as never),
    );
    await flush();
    assert.equal(h.sends.length, 1);
    // The runtime says it isn't live: the machine hears it, leaves live, and holds the message.
    assert.notEqual(h.phase(), 'live');
    assert.equal(h.outbox()[0]?.status, 'unsent');

    refuse = false;
    // The open the machine asked for lands; the next Snapshot makes the pane live and resends.
    await h.feed(snapshot());
    assert.equal(h.phase(), 'live');
    assert.equal(h.sends.length, 2);
    assert.equal(h.sends[1]?.id, 'gui-1', 'the resend keeps its id, so the runtime deduplicates');

    // The runtime records it under that id, which settles it.
    await h.feed({ _tag: 'Entry', entry: prompt('hello', 'gui-1') });
    assert.deepEqual(h.outbox(), []);
  });

  const inFlight = (h: ReturnType<typeof harness>) => {
    h.registry.set(
      chatOutboxAtom(sessionId),
      enqueue([], {
        id: 'gui-1',
        text: 'hello',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      } as never),
    );
    updateDraft(h.registry, sessionId, (draft) => ({ ...draft, text: 'half a thought' }));
  };
  const lose = async (h: ReturnType<typeof harness>) => {
    h.tick(60_000);
    h.registry.get(connectionLostAtom).publish({ openedBefore: 61_000 });
    await flush();
  };

  test('a lost connection: a message the runtime accepted but never confirmed is not sent again', async (t) => {
    // The request reached the runtime, and its answer died with the connection.
    const h = harness({ send: () => Effect.never });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    inFlight(h);
    await flush();
    assert.equal(h.sends.length, 1);

    await lose(h);
    assert.equal(h.streams.length, 2, 'the events are read again without waiting out the backoff');
    assert.equal(h.outbox()[0]?.status, 'unsent', 'the message is held, not lost');
    assert.equal(h.sends.length, 1, 'and nothing goes out before the runtime has reported');

    await h.feed(snapshot({ history: [prompt('hello', 'gui-1')] }));
    assert.equal(h.phase(), 'live');
    assert.deepEqual(h.outbox(), [], 'the snapshot already holds it');
    assert.equal(h.sends.length, 1);
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, 'half a thought');
  });

  test('a lost connection: a message that never arrived is sent once more, under the same id', async (t) => {
    const h = harness({ send: () => Effect.never });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    inFlight(h);
    await flush();
    await lose(h);
    await h.feed(snapshot());
    assert.deepEqual(
      h.sends.map((send) => send.id),
      ['gui-1', 'gui-1'],
    );
  });

  test('a stream opened after the page returned is left alone', async (t) => {
    const h = harness();
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    h.registry.get(connectionLostAtom).publish({ openedBefore: 1_000 });
    await flush();
    assert.equal(h.phase(), 'live');
    assert.equal(h.streams.length, 1);
  });

  test('the page returning skips a waiting retry, and never restarts one under way', async (t) => {
    const h = harness();
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    await h.endWith(
      new RuntimeTransportError({ endpointId: 'gui.events', cause: 'gone' } as never),
    );
    assert.equal(h.streams.length, 1, 'the retry is waiting');
    h.registry.update(revalidationSignalAtom, (n) => n + 1);
    await flush();
    assert.equal(h.streams.length, 2);
    h.registry.update(revalidationSignalAtom, (n) => n + 1);
    await flush();
    assert.equal(h.streams.length, 2);
  });

  test('a send that fails in transport goes again a bounded number of times, then shows as not sent', async (t) => {
    const h = harness({
      send: () =>
        Effect.fail(new RuntimeTransportError({ endpointId: 'gui.send', cause: 'x' } as never)),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    h.registry.set(
      chatOutboxAtom(sessionId),
      enqueue([], {
        id: 'gui-2',
        text: 'hi',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      } as never),
    );
    await flush();
    for (let i = 0; i < 5; i++) await h.fireTimers();
    assert.equal(h.sends.length, 3);
    assert.equal(h.outbox()[0]?.status, 'failed');
    assert.ok(h.sends.every((send) => send.id === 'gui-2'));
  });

  test('a stream that ends after dispose changes nothing', async () => {
    const h = harness();
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    h.driver.dispose();
    await h.feed({ _tag: 'SessionFaulted', code: 'late', diagnostic: '' });
    assert.equal(h.phase(), 'live');
  });

  test("StrictMode's setup → cleanup → setup on one host leaves a live connection", async (t) => {
    const h = harness();
    const host = makeGuiSessionHost(h.driverOptions);
    const views: string[] = [];
    host.subscribe(() => views.push(host.getView().lifecycle.phase));
    const first = host.mount(live);
    first();
    const second = host.mount(live);
    t.after(second);
    await flush();
    assert.equal(h.streams.length, 2, 'each setup reads with its own driver');
    await h.feed(snapshot());
    assert.equal(host.getView().lifecycle.phase, 'live');
    // The first driver's stream is gone: a frame on it changes nothing.
    Queue.offerUnsafe(h.streams[0]!, { _tag: 'SessionFaulted', code: 'late', diagnostic: '' });
    await flush();
    assert.equal(host.getView().lifecycle.phase, 'live');
    host.keepSnapshot(kept);
    assert.equal(host.getView().chat.extras.length, 1, 'actions reach the mounted driver');
  });

  test('reset keeps transcript and outbox until confirmed, preserves the draft, and reconnects without a restart marker', async (t) => {
    let resolveReset!: (value: { executionId: string; generation: number }) => void;
    const h = harness({
      reset: () =>
        Effect.promise(
          () =>
            new Promise<{ executionId: string; generation: number }>((resolve) => {
              resolveReset = resolve;
            }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('before', 'gui-before')] }));
    h.driver.keepSnapshot(kept);
    updateDraft(h.registry, sessionId, () => ({
      text: 'keep my prompt',
      skills: [],
      attachments: [],
    }));
    h.registry.set(
      chatOutboxAtom(sessionId),
      enqueue([], {
        id: 'gui-pending',
        text: 'unsent',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      } as never),
    );
    await flush();
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
    assert.equal(h.driver.getView().chat.extras.length, 1);
    assert.equal(h.outbox().length, 1);

    h.driver.reset();
    assert.equal(h.phase(), 'resetting');
    // Nothing is wiped before the runtime confirms.
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
    assert.equal(h.driver.getView().chat.extras.length, 1);
    assert.equal(h.outbox().length, 1);
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, 'keep my prompt');
    assert.deepEqual(h.resetInputs, [{ executionId: 'exec-0' }]);

    resolveReset({ executionId: 'reset-1', generation: 2 });
    await flush();
    assert.equal(h.resets(), 1);
    assert.equal(h.driver.getView().chat.session, null);
    assert.deepEqual(h.driver.getView().chat.extras, []);
    assert.deepEqual(h.outbox(), []);
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, 'keep my prompt');
    assert.equal(h.streams.length, 2);

    await h.feed(snapshot({ history: [] }));
    assert.equal(h.phase(), 'live');
    assert.equal(h.driver.getView().lifecycle.executionId, 'reset-1');
    assert.deepEqual(h.driver.getView().chat.session?.history, []);
    assert.deepEqual(
      h.driver.getView().chat.extras,
      [],
      'an intentional /new or /clear never drops a restart marker',
    );
  });

  test('a refused reset preserves chat, draft and outbox and surfaces resetError inline', async (t) => {
    const h = harness({
      reset: () =>
        Effect.fail(
          new RuntimeApiError({
            endpointId: 'gui.reset',
            apiError: {
              code: 'agent_interaction_changed',
              status: 409,
              message: 'stale controller',
              requestId: 'req-reset',
            } as never,
          }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('keep me', 'gui-keep')] }));
    updateDraft(h.registry, sessionId, () => ({ text: '/clear', skills: [], attachments: [] }));

    h.driver.reset();
    await flush();
    assert.equal(h.phase(), 'live');
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, '/clear');
    assert.ok(h.driver.getView().resetError !== null);
  });

  test('a post-reset gui_session_start_failed clears old state and moves to faulted', async (t) => {
    const h = harness({
      reset: () =>
        Effect.fail(
          new RuntimeApiError({
            endpointId: 'gui.reset',
            apiError: {
              code: 'gui_session_start_failed',
              status: 500,
              message: 'start failed',
              requestId: 'req-reset-2',
            } as never,
          }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('gone', 'gui-gone')] }));

    h.driver.reset();
    await flush();
    assert.equal(h.phase(), 'faulted');
    assert.equal(h.driver.getView().chat.session, null);
    assert.deepEqual(h.outbox(), []);
  });

  test('sending a message while resetting is blocked so it is never silently lost', async (t) => {
    let resolveReset!: (value: { executionId: string; generation: number }) => void;
    const h = harness({
      reset: () =>
        Effect.promise(
          () =>
            new Promise<{ executionId: string; generation: number }>((resolve) => {
              resolveReset = resolve;
            }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());

    h.driver.reset();
    assert.equal(h.phase(), 'resetting');
    const accepted = h.driver.enqueue({
      id: 'gui-during-reset',
      text: 'should not be dropped',
      modifiers: [],
      attachments: [],
      delivery: 'send',
      skipActivePrompt: false,
      createdAt: 1_000,
    } as never);
    assert.equal(accepted, false);
    assert.deepEqual(h.outbox(), []);
    assert.equal(h.sends.length, 0);

    resolveReset({ executionId: 'reset-1', generation: 2 });
    await flush();
    await h.feed(snapshot({ history: [] }));
    assert.equal(h.phase(), 'live');
    assert.equal(h.sends.length, 0);
  });

  test('a stale in-flight send error after reset does not trigger a competing open', async (t) => {
    let failSend!: (error: unknown) => void;
    let resolveReset!: (value: { executionId: string; generation: number }) => void;
    const h = harness({
      send: () =>
        Effect.promise(
          () =>
            new Promise<never>((_resolve, reject) => {
              failSend = reject;
            }),
        ),
      reset: () =>
        Effect.promise(
          () =>
            new Promise<{ executionId: string; generation: number }>((resolve) => {
              resolveReset = resolve;
            }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    h.driver.enqueue({
      id: 'gui-inflight',
      text: 'in flight',
      modifiers: [],
      attachments: [],
      delivery: 'send',
      skipActivePrompt: false,
      createdAt: 1_000,
    } as never);
    await flush();
    assert.equal(h.sends.length, 1);

    h.driver.reset();
    assert.equal(h.phase(), 'resetting');
    failSend(notLive());
    await flush();
    assert.equal(h.opens.length, 0, 'stale send error during resetting must not open');

    resolveReset({ executionId: 'reset-1', generation: 2 });
    await flush();
    await h.feed(snapshot({ history: [] }));
    assert.equal(h.phase(), 'live');
    assert.equal(h.opens.length, 0);
    assert.equal(h.driver.getView().lifecycle.executionId, 'reset-1');
  });

  test('a disposed driver refuses to start again', () => {
    const h = harness();
    h.driver.dispose();
    assert.throws(() => h.driver.start(live), /cannot start again/);
  });

  test('a not-live refusal on a send drops the old stream before reopening', async (t) => {
    const h = harness({ send: () => Effect.fail(notLive()), hangOpen: true });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot());
    const old = h.streams[0]!;
    h.registry.set(
      chatOutboxAtom(sessionId),
      enqueue([], {
        id: 'gui-3',
        text: 'hi',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      }),
    );
    await flush();
    // A late Snapshot on the old execution's stream must not make the pane live early.
    Queue.offerUnsafe(old, snapshot());
    await flush();
    assert.equal(h.opens.length, 1, 'the reopen is in flight');
    assert.equal(
      h.phase(),
      'starting',
      'not live off the old execution while the reopen is pending',
    );
  });

  test('driver.resume succeeds through resetting(resume), preserves draft, clears outbox, and reconnects to the new executionId', async (t) => {
    const h = harness();
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('old turn', 'gui-old')] }));
    updateDraft(h.registry, sessionId, () => ({ text: 'half-typed', skills: [], attachments: [] }));

    const from = { generation: 1, fluidcastSessionId: null, processIncarnation: null };
    const resultPromise = h.driver.resume('tok-1', from);
    assert.deepEqual(h.driver.getView().lifecycle, {
      phase: 'resetting',
      intent: 'resume',
      executionId: 'exec-0',
    });
    // Sends are blocked while resuming
    assert.equal(
      h.driver.enqueue({
        id: 'gui-blocked',
        text: 'blocked',
        modifiers: [],
        attachments: [],
        delivery: 'send',
        skipActivePrompt: false,
        createdAt: 1_000,
      } as never),
      false,
    );

    const result = await resultPromise;
    assert.deepEqual(result, { ok: true, data: undefined });
    assert.equal(h.driver.getView().lifecycle.executionId, 'resumed-1');
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, 'half-typed');
    assert.deepEqual(h.outbox(), []);
    assert.equal(h.streams.length, 2);

    await h.feed(snapshot({ history: [prompt('resumed turn', 'gui-resumed')] }));
    assert.equal(h.phase(), 'live');
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
  });

  test('driver.resume refusal keeps chat, draft and outbox intact and returns the error code', async (t) => {
    const h = harness({
      resume: () =>
        Effect.fail(
          new RuntimeApiError({
            endpointId: 'gui.resume',
            apiError: {
              code: 'gui_resume_session_in_use',
              status: 409,
              message: 'in use elsewhere',
              requestId: 'req-resume-refused',
            } as never,
          }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('keep me', 'gui-keep')] }));
    updateDraft(h.registry, sessionId, () => ({ text: 'keep draft', skills: [], attachments: [] }));

    const from = { generation: 1, fluidcastSessionId: null, processIncarnation: null };
    const result = await h.driver.resume('tok-busy', from);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'gui_resume_session_in_use');
    }
    assert.equal(h.phase(), 'live');
    assert.equal(h.driver.getView().chat.session?.history.length, 1);
    assert.equal(h.registry.get(chatDraftAtom(sessionId)).text, 'keep draft');
  });

  test('driver.resume start_failed clears old state and moves the pane to faulted', async (t) => {
    const h = harness({
      resume: () =>
        Effect.fail(
          new RuntimeApiError({
            endpointId: 'gui.resume',
            apiError: {
              code: 'gui_session_start_failed',
              status: 500,
              message: 'start failed',
              requestId: 'req-resume-fault',
            } as never,
          }),
        ),
    });
    t.after(() => h.driver.dispose());
    h.driver.start(live);
    await flush();
    await h.feed(snapshot({ history: [prompt('gone', 'gui-gone')] }));

    const from = { generation: 1, fluidcastSessionId: null, processIncarnation: null };
    const result = await h.driver.resume('tok-fail', from);
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.code, 'gui_session_start_failed');
    }
    assert.equal(h.phase(), 'faulted');
    assert.equal(h.driver.getView().chat.session, null);
    assert.deepEqual(h.outbox(), []);
  });
});
