/**
 * The Chat UI pane's connection lifecycle, as a pure state machine. `GuiController` is a thin hook
 * over it: it feeds in what happened (the pane's projection, the open and stream results, timers,
 * the user's Reconnect) and performs the effects that come back (open the session, connect the
 * event stream, schedule a retry, drop a restart marker).
 *
 * The rules, parallel to the terminal's attach decision:
 *
 * - The runtime reports `live`: connect straight to `GET .../gui/events`, a pure read.
 * - It reports `inactive`: `POST .../gui/open { relaunchFaulted: false }`, then connect.
 * - It reports `faulted`, or the stream ends with `SessionFaulted`: show the faulted screen and
 *   wait. Only an explicit Reconnect opens again (`relaunchFaulted: true`).
 * - The stream drops without `SessionFaulted`: the agent keeps working, so retry the pure read with
 *   backoff `min(8s, 2^attempt s)` behind the reconnecting screen; Retry now skips the wait.
 * - A retry that finds the session not live (the runtime restarted, or its execution changed while
 *   the stream was down) is a relaunch: show Relaunching while it opens, and leave the restart
 *   divider in the transcript when it is live again. Only a pane that had an execution relaunches;
 *   a first open that never landed starts again as a plain start.
 */

import type { AgentSessionInteractionOrigin } from '@isagi/shared/contracts';

export type GuiExecutionState = 'live' | 'inactive' | 'faulted';

export interface GuiProjection {
  readonly executionState: GuiExecutionState;
  readonly executionId: string | null;
  readonly fault: { readonly code: string; readonly detail: string } | null;
}

export type GuiLifecycle =
  /** `open` in flight, or waiting for the first `Snapshot` after it. */
  | {
      readonly phase: 'starting';
      readonly relaunching: boolean;
      readonly executionId: string | null;
    }
  /** Connecting to a session the runtime reports live; nothing to show until its `Snapshot`. */
  | { readonly phase: 'connecting'; readonly executionId: string | null }
  | { readonly phase: 'live'; readonly executionId: string | null }
  /** `POST .../gui/reset` or `.../gui/resume` in flight; current transcript and composer stay intact until confirmed. */
  | {
      readonly phase: 'resetting';
      readonly intent: 'reset' | 'resume';
      readonly executionId: string | null;
    }
  | {
      readonly phase: 'reconnecting';
      readonly attempt: number;
      /** When the next try runs; `null` while a try is in flight. */
      readonly retryAt: number | null;
      readonly executionId: string | null;
    }
  | {
      readonly phase: 'faulted';
      readonly code: string;
      readonly diagnostic: string;
      readonly executionId: string | null;
    };

export type GuiLifecycleEffect =
  | { readonly type: 'open'; readonly relaunchFaulted: boolean }
  | { readonly type: 'reset'; readonly executionId: string | null }
  | {
      readonly type: 'resume';
      readonly token: string;
      readonly from: AgentSessionInteractionOrigin;
      readonly executionId: string | null;
    }
  | { readonly type: 'clearForReset' }
  | { readonly type: 'connect' }
  | { readonly type: 'disconnect' }
  | { readonly type: 'scheduleRetry'; readonly delayMs: number }
  | { readonly type: 'cancelRetry' }
  | { readonly type: 'restartMarker' };

/** Why a `POST .../gui/reset` failed, in lifecycle terms. */
export type ResetFailure =
  /** Refused before the conversation was reset, or transport failed; existing chat stays intact. */
  | { readonly kind: 'refused' }
  /** Reset was recorded on the runtime, but starting the fresh execution failed. */
  | { readonly kind: 'start_failed'; readonly code: string; readonly diagnostic: string }
  /** The pane is no longer in the Chat UI; the controller is about to unmount. */
  | { readonly kind: 'mode_changed' };

/** Why a stream (or an attempt to open one) ended. */
export type StreamEnd =
  /** The network or the runtime went away; nothing says the agent stopped. */
  | { readonly kind: 'transport' }
  /** The runtime answered that the session is not live (it has no execution to read). */
  | { readonly kind: 'not_live' }
  | { readonly kind: 'faulted'; readonly code: string; readonly diagnostic: string }
  /** The pane is no longer in the Chat UI; the controller is about to unmount. */
  | { readonly kind: 'mode_changed' };

export type GuiLifecycleEvent =
  | { readonly type: 'projection'; readonly projection: GuiProjection }
  | { readonly type: 'openSucceeded'; readonly executionId: string }
  | { readonly type: 'openFailed'; readonly end: StreamEnd }
  | { readonly type: 'snapshot' }
  | { readonly type: 'streamEnded'; readonly end: StreamEnd }
  | { readonly type: 'retryDue' }
  | { readonly type: 'retryNow' }
  | { readonly type: 'reconnect' }
  | { readonly type: 'reset' }
  | {
      readonly type: 'resume';
      readonly token: string;
      readonly from: AgentSessionInteractionOrigin;
    }
  | { readonly type: 'resetSucceeded'; readonly executionId: string }
  | { readonly type: 'resetFailed'; readonly failure: ResetFailure };

export interface GuiLifecycleStep {
  readonly state: GuiLifecycle;
  readonly effects: readonly GuiLifecycleEffect[];
}

export const maxRetryDelayMs = 8_000;

/** `min(8s, 2^attempt s)`: 2s, 4s, 8s, 8s… */
export function retryDelayMs(attempt: number): number {
  return Math.min(maxRetryDelayMs, 2 ** Math.max(1, attempt) * 1000);
}

const faultedFrom = (projection: GuiProjection): GuiLifecycle => ({
  phase: 'faulted',
  code: projection.fault?.code ?? 'sdk_session_faulted',
  diagnostic: projection.fault?.detail ?? '',
  executionId: projection.executionId,
});

/** Where a freshly mounted pane starts, and what it does first. */
export function initialLifecycle(projection: GuiProjection): GuiLifecycleStep {
  switch (projection.executionState) {
    case 'live':
      return {
        state: { phase: 'connecting', executionId: projection.executionId },
        effects: [{ type: 'connect' }],
      };
    case 'inactive':
      return {
        state: { phase: 'starting', relaunching: false, executionId: projection.executionId },
        effects: [{ type: 'open', relaunchFaulted: false }],
      };
    case 'faulted':
      return { state: faultedFrom(projection), effects: [] };
  }
}

const stay = (state: GuiLifecycle): GuiLifecycleStep => ({ state, effects: [] });

function ended(state: GuiLifecycle, end: StreamEnd, now: number): GuiLifecycleStep {
  switch (end.kind) {
    case 'faulted':
      return {
        state: {
          phase: 'faulted',
          code: end.code,
          diagnostic: end.diagnostic,
          executionId: state.executionId,
        },
        effects: [{ type: 'disconnect' }, { type: 'cancelRetry' }],
      };
    case 'mode_changed':
      return { state, effects: [{ type: 'disconnect' }, { type: 'cancelRetry' }] };
    case 'not_live':
      // Nothing to read: the runtime lost the execution (a restart), so start it again. It is a
      // relaunch only if this pane ever had an execution; a first open that never landed is a start.
      return {
        state: {
          phase: 'starting',
          relaunching: state.executionId !== null,
          executionId: state.executionId,
        },
        // `disconnect` too: a send can report not-live while the old stream is still open, and a
        // late Snapshot from that execution must not make the pane live before the reopen lands.
        effects: [
          { type: 'cancelRetry' },
          { type: 'disconnect' },
          { type: 'open', relaunchFaulted: false },
        ],
      };
    case 'transport': {
      const attempt = state.phase === 'reconnecting' ? state.attempt + 1 : 1;
      const delayMs = retryDelayMs(attempt);
      return {
        state: {
          phase: 'reconnecting',
          attempt,
          retryAt: now + delayMs,
          executionId: state.executionId,
        },
        effects: [{ type: 'scheduleRetry', delayMs }],
      };
    }
  }
}

export function stepLifecycle(
  state: GuiLifecycle,
  event: GuiLifecycleEvent,
  now: number,
): GuiLifecycleStep {
  switch (event.type) {
    case 'projection': {
      if (state.phase === 'resetting') return stay(state);
      const { projection } = event;
      if (projection.executionState === 'faulted' && state.phase !== 'faulted') {
        // The runtime says the agent stopped; the stream's own `SessionFaulted` may follow.
        return {
          state: faultedFrom(projection),
          effects: [{ type: 'disconnect' }, { type: 'cancelRetry' }],
        };
      }
      if (
        state.phase === 'reconnecting' &&
        projection.executionId !== null &&
        state.executionId !== null &&
        projection.executionId !== state.executionId
      ) {
        // The execution changed while the stream was down: the runtime relaunched it.
        return {
          state: { phase: 'starting', relaunching: true, executionId: projection.executionId },
          effects: [{ type: 'cancelRetry' }, { type: 'connect' }],
        };
      }
      if (state.phase === 'faulted' && projection.executionState === 'live') {
        if (state.code === 'gui_stream_malformed' && projection.executionId === state.executionId) {
          // The same live execution already failed stream decode: wait for an explicit retry or
          // a different executionId (e.g. after a runtime restart).
          return stay(state);
        }
        // Reconnected from elsewhere (another window, the CLI): pick the session up.
        return {
          state: { phase: 'connecting', executionId: projection.executionId },
          effects: [{ type: 'connect' }],
        };
      }
      return stay(state);
    }
    case 'openSucceeded':
      if (state.phase !== 'starting') return stay(state);
      return {
        state: { ...state, executionId: event.executionId },
        effects: [{ type: 'connect' }],
      };
    case 'openFailed':
      if (state.phase !== 'starting') return stay(state);
      if (event.end.kind === 'transport') {
        // The runtime is unreachable; keep trying the open behind the reconnecting screen.
        return ended(state, event.end, now);
      }
      if (event.end.kind === 'not_live') {
        return {
          state: {
            phase: 'faulted',
            code: 'gui_session_start_failed',
            diagnostic: '',
            executionId: state.executionId,
          },
          effects: [],
        };
      }
      return ended(state, event.end, now);
    case 'snapshot': {
      if (state.phase === 'live' || state.phase === 'resetting') return stay(state);
      const relaunched = state.phase === 'starting' && state.relaunching;
      return {
        state: { phase: 'live', executionId: state.executionId },
        effects: [
          { type: 'cancelRetry' },
          ...(relaunched ? [{ type: 'restartMarker' } as const] : []),
        ],
      };
    }
    case 'streamEnded':
      if (state.phase === 'faulted' || state.phase === 'resetting') return stay(state);
      return ended(state, event.end, now);
    case 'retryDue':
    case 'retryNow':
      if (state.phase !== 'reconnecting') return stay(state);
      return {
        state: { ...state, retryAt: null },
        effects: [{ type: 'cancelRetry' }, { type: 'connect' }],
      };
    case 'reconnect':
      if (state.phase !== 'faulted') return stay(state);
      return {
        state: { phase: 'starting', relaunching: false, executionId: state.executionId },
        effects: [{ type: 'open', relaunchFaulted: true }],
      };
    case 'reset':
      if (state.phase !== 'live') return stay(state);
      return {
        state: { phase: 'resetting', intent: 'reset', executionId: state.executionId },
        effects: [{ type: 'cancelRetry' }, { type: 'reset', executionId: state.executionId }],
      };
    case 'resume':
      if (state.phase !== 'live') return stay(state);
      return {
        state: { phase: 'resetting', intent: 'resume', executionId: state.executionId },
        effects: [
          { type: 'cancelRetry' },
          {
            type: 'resume',
            token: event.token,
            from: event.from,
            executionId: state.executionId,
          },
        ],
      };
    case 'resetSucceeded':
      if (state.phase !== 'resetting') return stay(state);
      return {
        state: { phase: 'starting', relaunching: false, executionId: event.executionId },
        effects: [{ type: 'clearForReset' }, { type: 'disconnect' }, { type: 'connect' }],
      };
    case 'resetFailed':
      if (state.phase !== 'resetting') return stay(state);
      switch (event.failure.kind) {
        case 'refused':
          return stay({ phase: 'live', executionId: state.executionId });
        case 'mode_changed':
          return { state, effects: [{ type: 'disconnect' }, { type: 'cancelRetry' }] };
        case 'start_failed':
          return {
            state: {
              phase: 'faulted',
              code: event.failure.code,
              diagnostic: event.failure.diagnostic,
              executionId: null,
            },
            effects: [{ type: 'clearForReset' }, { type: 'disconnect' }, { type: 'cancelRetry' }],
          };
      }
  }
}

/** The pane screen a lifecycle shows, or `null` when the chat itself shows. */
export type GuiPaneScreenKind = 'starting' | 'relaunching' | 'reconnecting' | 'faulted' | 'voice';

export function paneScreenFor(state: GuiLifecycle): GuiPaneScreenKind | 'blank' | null {
  switch (state.phase) {
    case 'starting':
      return state.relaunching ? 'relaunching' : 'starting';
    case 'connecting':
      return 'blank';
    case 'live':
    case 'resetting':
      return null;
    case 'reconnecting':
      return 'reconnecting';
    case 'faulted':
      return 'faulted';
  }
}

/**
 * A failed switch to Fluidcast: back to the Chat UI it came from shows the voice pane screen (the
 * SDK session is still hosted); from a terminal it is the terminal's failure panel.
 */
export function fluidcastFailedScreen(returnInterface: 'terminal' | 'gui'): 'voice' | 'terminal' {
  return returnInterface === 'gui' ? 'voice' : 'terminal';
}

/** The pane header while a screen shows: its attention dot and status label. */
export function paneScreenAttention(screen: GuiPaneScreenKind): 'working' | 'waiting' | 'error' {
  switch (screen) {
    case 'starting':
    case 'relaunching':
      return 'working';
    case 'reconnecting':
      return 'waiting';
    case 'faulted':
    case 'voice':
      return 'error';
  }
}
