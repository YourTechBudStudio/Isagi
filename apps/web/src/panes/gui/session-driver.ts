/**
 * One Chat UI pane's connection to its hosted SDK session, without React. The lifecycle decisions
 * are the pure machine in `lib/chat/lifecycle.ts`; the driver performs its effects (open the session,
 * read the observation stream into the chat reducer, schedule retries) and drives the pane's outbox:
 * it settles what the runtime recorded, holds what was in flight when the pane left `live`, and posts
 * what is due once it is live again. `useGuiSession` is a thin subscription over it, so every effect
 * path here runs under `tsx --test` against a fake `RuntimeApi`.
 */
import { Effect, Stream } from 'effect';
import type { AtomRegistry } from 'effect/reactivity';

import type { AgentSessionInteractionOrigin } from '@isagi/shared/contracts';

import {
  initialLifecycle,
  stepLifecycle,
  type GuiLifecycle,
  type GuiLifecycleEffect,
  type GuiLifecycleEvent,
  type GuiProjection,
  type ResetFailure,
  type StreamEnd,
} from '../../lib/chat/lifecycle.js';
import {
  chatOutboxAtom,
  dueForSend,
  enqueue,
  isTransientSendFailure,
  markAttempt,
  markFailed,
  markUnsent,
  reconcile,
  sendRequest,
  updateOutbox,
  type OutboxItem,
} from '../../lib/chat/outbox.js';
import {
  chatReducer,
  initialChatState,
  recordedPromptIds,
  type ChatAction,
  type ChatState,
} from '../../lib/chat/reducer.js';
import type { ChatSnapshot } from '../../lib/chat/snapshots.js';
import {
  apiErrorCode,
  classifyStreamEnd,
  guiObservations,
  openGui,
  resetGui,
  resumeGui,
  sendGuiPrompt,
} from '../../lib/chat/transport.js';
import { connectionLostAtom } from '../../lib/state/connection.js';
import { revalidationSignalAtom } from '../../lib/state/policy.js';
import { runApp } from '../../lib/state/runtime.js';
import { formatRuntimeError } from '../../lib/workspace/runtime-data.js';

/** How long a send that failed in transport waits before it goes again. */
export const transportResendMs = 2_000;
/** Posts of one message that may fail in transport before it is shown as not sent. */
export const maxTransportAttempts = 3;

export type ResumeActionResult<T = void> =
  | { readonly ok: true; readonly data: T }
  | { readonly ok: false; readonly code: string | null; readonly diagnostic: string };

export interface GuiSessionView {
  readonly lifecycle: GuiLifecycle;
  readonly chat: ChatState;
  /** The last refused `/new` or `/clear` reset error, shown inline until the next reset or success. */
  readonly resetError: string | null;
}

export interface GuiSessionDriver {
  readonly getView: () => GuiSessionView;
  readonly subscribe: (listener: () => void) => () => void;
  /** Starts from what the runtime reports now. */
  readonly start: (projection: GuiProjection) => void;
  readonly projection: (projection: GuiProjection) => void;
  readonly reconnect: () => void;
  readonly retryNow: () => void;
  readonly reset: () => void;
  /** Enqueues a prompt unless a reset is in flight; returns `false` when blocked by `resetting`. */
  readonly enqueue: (item: Parameters<typeof enqueue>[1]) => boolean;
  readonly keepSnapshot: (snapshot: ChatSnapshot) => void;
  /** Switches the pane to an explicitly resumed session through the `resetting` lifecycle phase. */
  readonly resume: (
    token: string,
    from: AgentSessionInteractionOrigin,
  ) => Promise<ResumeActionResult>;
  readonly dispose: () => void;
}

export interface GuiSessionDriverOptions {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly agentSessionId: number;
  readonly now?: () => number;
  readonly setTimer?: (run: () => void, ms: number) => () => void;
}

const defaultTimer = (run: () => void, ms: number) => {
  const handle = setTimeout(run, ms);
  return () => clearTimeout(handle);
};

export function makeGuiSessionDriver(options: GuiSessionDriverOptions): GuiSessionDriver {
  const { registry, agentSessionId } = options;
  const now = options.now ?? Date.now;
  const setTimer = options.setTimer ?? defaultTimer;

  let view: GuiSessionView = {
    lifecycle: { phase: 'connecting', executionId: null },
    chat: initialChatState,
    resetError: null,
  };
  let disposed = false;
  let stream: {
    readonly controller: AbortController;
    readonly openedAt: number;
    readonly end: (end: StreamEnd) => void;
  } | null = null;
  let streamEndedDuringReset: StreamEnd | null = null;
  let pendingResumeResolve: ((result: ResumeActionResult) => void) | null = null;
  const resolvePendingResume = (result: ResumeActionResult) => {
    const resolve = pendingResumeResolve;
    pendingResumeResolve = null;
    resolve?.(result);
  };
  let requestSeq = 0;
  let sendEpoch = 0;
  let cancelRetry: (() => void) | null = null;
  const resendTimers = new Set<() => void>();
  const listeners = new Set<() => void>();
  let unsubscribeOutbox: (() => void) | null = null;
  const unsubscribeConnection: Array<() => void> = [];

  const emit = () => {
    for (const listener of listeners) listener();
  };
  const setView = (next: GuiSessionView) => {
    if (next === view) return;
    view = next;
    emit();
  };
  const dispatchChat = (action: ChatAction) => {
    const previousSession = view.chat.session;
    const chat = chatReducer(view.chat, action);
    if (chat === view.chat) return;
    setView({ ...view, chat });
    // The runtime records a prompt under the outbox id, which settles it.
    if (action.type === 'observation' && chat.session !== previousSession) {
      const recorded = recordedPromptIds(chat.session);
      if (recorded.size > 0)
        updateOutbox(registry, agentSessionId, (items) => reconcile(items, recorded));
    }
  };

  const step = (event: GuiLifecycleEvent) => {
    if (disposed) return;
    const wasLive = view.lifecycle.phase === 'live';
    const next = stepLifecycle(view.lifecycle, event, now());
    setView({ ...view, lifecycle: next.state });
    for (const effect of next.effects) perform(effect);
    const isLive = next.state.phase === 'live';
    if (wasLive && !isLive) updateOutbox(registry, agentSessionId, markUnsent);
    if (isLive) flushOutbox();
  };

  const classifyResetFailure = (error: unknown): ResetFailure => {
    const code = apiErrorCode(error);
    if (code === 'gui_mode_required' || code === 'agent_in_voice_mode') {
      return { kind: 'mode_changed' };
    }
    if (code === 'gui_session_start_failed' || code === 'gui_session_unreadable') {
      return { kind: 'start_failed', code, diagnostic: formatRuntimeError(error) };
    }
    return { kind: 'refused' };
  };

  const perform = (effect: GuiLifecycleEffect) => {
    switch (effect.type) {
      case 'open': {
        const seq = ++requestSeq;
        runApp(registry, openGui(agentSessionId, effect.relaunchFaulted)).then(
          (output) => {
            if (seq !== requestSeq) return;
            step({ type: 'openSucceeded', executionId: output.executionId });
          },
          (error: unknown) => {
            if (seq !== requestSeq) return;
            step({ type: 'openFailed', end: classifyStreamEnd(error) });
          },
        );
        return;
      }
      case 'reset': {
        const seq = ++requestSeq;
        streamEndedDuringReset = null;
        runApp(registry, resetGui(agentSessionId, effect.executionId)).then(
          (output) => {
            if (seq !== requestSeq) return;
            step({ type: 'resetSucceeded', executionId: output.executionId });
          },
          (error: unknown) => {
            if (seq !== requestSeq) return;
            const failure = classifyResetFailure(error);
            if (failure.kind === 'refused') {
              setView({ ...view, resetError: formatRuntimeError(error) });
            }
            const lateEnd = streamEndedDuringReset;
            streamEndedDuringReset = null;
            step({ type: 'resetFailed', failure });
            if (failure.kind === 'refused' && lateEnd !== null) {
              step({ type: 'streamEnded', end: lateEnd });
            }
          },
        );
        return;
      }
      case 'resume': {
        const seq = ++requestSeq;
        streamEndedDuringReset = null;
        runApp(
          registry,
          resumeGui(agentSessionId, {
            token: effect.token,
            from: effect.from,
            executionId: effect.executionId,
          }),
        ).then(
          (output) => {
            if (seq !== requestSeq) {
              resolvePendingResume({
                ok: false,
                code: 'agent_interaction_changed',
                diagnostic: 'Session changed while resuming.',
              });
              return;
            }
            step({ type: 'resetSucceeded', executionId: output.executionId });
            resolvePendingResume({ ok: true, data: undefined });
          },
          (error: unknown) => {
            const code = apiErrorCode(error);
            const diagnostic = formatRuntimeError(error);
            if (seq !== requestSeq) {
              resolvePendingResume({ ok: false, code, diagnostic });
              return;
            }
            const failure = classifyResetFailure(error);
            const lateEnd = streamEndedDuringReset;
            streamEndedDuringReset = null;
            step({ type: 'resetFailed', failure });
            if (failure.kind === 'refused' && lateEnd !== null) {
              step({ type: 'streamEnded', end: lateEnd });
            }
            resolvePendingResume({ ok: false, code, diagnostic });
          },
        );
        return;
      }
      case 'clearForReset': {
        sendEpoch += 1;
        for (const cancel of resendTimers) cancel();
        resendTimers.clear();
        updateOutbox(registry, agentSessionId, () => []);
        if (view.resetError !== null) setView({ ...view, resetError: null });
        dispatchChat({ type: 'reset' });
        return;
      }
      case 'connect': {
        stream?.controller.abort();
        const controller = new AbortController();
        const current = () => !disposed && !controller.signal.aborted;
        const read = Stream.runForEach(guiObservations(agentSessionId), (observation) =>
          Effect.sync(() => {
            if (!current()) return;
            dispatchChat({ type: 'observation', observation });
            if (observation._tag === 'Snapshot') step({ type: 'snapshot' });
            else if (observation._tag === 'SessionFaulted') {
              const end = {
                kind: 'faulted' as const,
                code: observation.code,
                diagnostic: observation.diagnostic,
              };
              if (view.lifecycle.phase === 'resetting') streamEndedDuringReset = end;
              else step({ type: 'streamEnded', end });
            }
          }),
        );
        const onStreamEnd = (end: StreamEnd) => {
          if (!current()) return;
          if (view.lifecycle.phase === 'resetting') {
            streamEndedDuringReset = end;
            return;
          }
          step({ type: 'streamEnded', end });
        };
        stream = { controller, openedAt: now(), end: onStreamEnd };
        runApp(registry, read, { signal: controller.signal }).then(
          () => onStreamEnd({ kind: 'transport' }),
          (error: unknown) => onStreamEnd(classifyStreamEnd(error)),
        );
        return;
      }
      case 'disconnect':
        stream?.controller.abort();
        stream = null;
        return;
      case 'scheduleRetry':
        cancelRetry?.();
        cancelRetry = setTimer(() => {
          cancelRetry = null;
          step({ type: 'retryDue' });
        }, effect.delayMs);
        return;
      case 'cancelRetry':
        cancelRetry?.();
        cancelRetry = null;
        return;
      case 'restartMarker':
        dispatchChat({ type: 'restartMarker', at: now() });
        return;
    }
  };

  /** A retry that is only waiting goes now; an attempt already under way is never restarted. */
  const skipRetryWait = () => {
    if (view.lifecycle.phase === 'reconnecting' && view.lifecycle.retryAt !== null)
      step({ type: 'retryNow' });
  };

  /** The page came back and this stream's connection is known to be dead: end it as its close would. */
  const loseConnection = (openedBefore: number) => {
    const lost = stream;
    if (disposed || lost === null || lost.openedAt >= openedBefore) return;
    lost.end({ kind: 'transport' });
    lost.controller.abort();
    if (stream === lost) stream = null;
    skipRetryWait();
  };

  const readOutbox = (): readonly OutboxItem[] => registry.get(chatOutboxAtom(agentSessionId));

  /** Posts every due item once. A refusal that says the session is not live is a lifecycle fact. */
  let flushing = false;
  const flushOutbox = () => {
    // Marking an attempt notifies the outbox subscription synchronously; the guard keeps that
    // nested call from posting an item this loop is about to post. Each pass rereads the outbox.
    if (flushing) return;
    flushing = true;
    try {
      for (;;) {
        if (disposed || view.lifecycle.phase !== 'live') return;
        const item = dueForSend(readOutbox(), true)[0];
        if (item === undefined) return;
        post(item);
      }
    } finally {
      flushing = false;
    }
  };

  const post = (item: OutboxItem) => {
    {
      const epoch = sendEpoch;
      const request = sendRequest(item, view.chat.session?.busy ?? false);
      updateOutbox(registry, agentSessionId, (items) => markAttempt(items, item.id));
      runApp(registry, sendGuiPrompt(agentSessionId, request)).catch((error: unknown) => {
        if (disposed || epoch !== sendEpoch || view.lifecycle.phase === 'resetting') return;
        const code = apiErrorCode(error);
        if (code !== null && isTransientSendFailure(code)) {
          // The session is not live after all. The machine hears it like a stream end; leaving
          // `live` holds the item as unsent until the pane is live again. (A mode change leaves the
          // item as it is: this pane is about to unmount, and the next mount resends it.)
          step({ type: 'streamEnded', end: classifyStreamEnd(error) });
          return;
        }
        if (code === null && item.attempts + 1 < maxTransportAttempts) {
          const cancel = setTimer(() => {
            resendTimers.delete(cancel);
            updateOutbox(registry, agentSessionId, (items) =>
              items.map((candidate) =>
                candidate.id === item.id && candidate.status === 'sending'
                  ? { ...candidate, status: 'unsent' }
                  : candidate,
              ),
            );
          }, transportResendMs);
          resendTimers.add(cancel);
          return;
        }
        updateOutbox(registry, agentSessionId, (items) =>
          markFailed(items, item.id, formatRuntimeError(error)),
        );
      });
    }
  };

  return {
    getView: () => view,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: (projection) => {
      // One driver is one connection: a disposed driver never comes back (see `makeGuiSessionHost`).
      if (disposed) throw new Error('A disposed GUI session driver cannot start again.');
      const first = initialLifecycle(projection);
      setView({ ...view, lifecycle: first.state });
      unsubscribeOutbox = registry.subscribe(chatOutboxAtom(agentSessionId), () => flushOutbox());
      unsubscribeConnection.push(
        registry
          .get(connectionLostAtom)
          .subscribe(({ openedBefore }) => loseConnection(openedBefore)),
        registry.subscribe(revalidationSignalAtom, skipRetryWait),
      );
      if (first.state.phase !== 'live') updateOutbox(registry, agentSessionId, markUnsent);
      for (const effect of first.effects) perform(effect);
    },
    projection: (projection) => step({ type: 'projection', projection }),
    reconnect: () => step({ type: 'reconnect' }),
    retryNow: () => step({ type: 'retryNow' }),
    reset: () => {
      if (view.resetError !== null) setView({ ...view, resetError: null });
      step({ type: 'reset' });
    },
    enqueue: (item) => {
      if (disposed || view.lifecycle.phase === 'resetting') return false;
      if (view.resetError !== null) setView({ ...view, resetError: null });
      updateOutbox(registry, agentSessionId, (items) => enqueue(items, item));
      return true;
    },
    keepSnapshot: (snapshot) => dispatchChat({ type: 'keepSnapshot', snapshot }),
    resume: (token, from) => {
      if (disposed || view.lifecycle.phase !== 'live') {
        return Promise.resolve({
          ok: false,
          code: 'agent_interaction_changed',
          diagnostic: 'Session is not ready to resume.',
        });
      }
      if (view.resetError !== null) setView({ ...view, resetError: null });
      return new Promise<ResumeActionResult>((resolve) => {
        pendingResumeResolve = resolve;
        step({ type: 'resume', token, from });
      });
    },
    dispose: () => {
      disposed = true;
      resolvePendingResume({
        ok: false,
        code: 'agent_interaction_changed',
        diagnostic: 'Session disposed while resuming.',
      });
      stream?.controller.abort();
      stream = null;
      cancelRetry?.();
      cancelRetry = null;
      for (const cancel of resendTimers) cancel();
      resendTimers.clear();
      unsubscribeOutbox?.();
      for (const unsubscribe of unsubscribeConnection) unsubscribe();
      listeners.clear();
    },
  };
}

/** The view a host shows while no driver is mounted (before the first effect, between StrictMode's runs). */
const idleView: GuiSessionView = {
  lifecycle: { phase: 'connecting', executionId: null },
  chat: initialChatState,
  resetError: null,
};

export interface GuiSessionHost {
  readonly getView: () => GuiSessionView;
  readonly subscribe: (listener: () => void) => () => void;
  /** Starts a fresh driver; the returned function disposes it. Each effect setup gets its own. */
  readonly mount: (projection: GuiProjection) => () => void;
  readonly projection: (projection: GuiProjection) => void;
  readonly reconnect: () => void;
  readonly retryNow: () => void;
  readonly reset: () => void;
  readonly enqueue: (item: Parameters<typeof enqueue>[1]) => boolean;
  readonly keepSnapshot: (snapshot: ChatSnapshot) => void;
  readonly resume: (
    token: string,
    from: AgentSessionInteractionOrigin,
  ) => Promise<ResumeActionResult>;
}

/**
 * A stable handle over whichever driver is mounted now. React's StrictMode runs an effect's setup,
 * cleanup and setup again while keeping memoized values, so the hook cannot own one driver for its
 * lifetime: each `mount` builds a new driver, and the host forwards reads and actions to it.
 */
export function makeGuiSessionHost(options: GuiSessionDriverOptions): GuiSessionHost {
  let current: GuiSessionDriver | null = null;
  const listeners = new Set<() => void>();
  const emit = () => {
    for (const listener of listeners) listener();
  };
  return {
    getView: () => current?.getView() ?? idleView,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    mount: (projection) => {
      const driver = makeGuiSessionDriver(options);
      current = driver;
      driver.subscribe(emit);
      driver.start(projection);
      emit();
      return () => {
        driver.dispose();
        if (current === driver) {
          current = null;
          emit();
        }
      };
    },
    projection: (projection) => current?.projection(projection),
    reconnect: () => current?.reconnect(),
    retryNow: () => current?.retryNow(),
    reset: () => current?.reset(),
    enqueue: (item) => current?.enqueue(item) ?? false,
    keepSnapshot: (snapshot) => current?.keepSnapshot(snapshot),
    resume: (token, from) =>
      current?.resume(token, from) ??
      Promise.resolve({
        ok: false,
        code: 'agent_interaction_changed',
        diagnostic: 'Session is not mounted.',
      }),
  };
}
