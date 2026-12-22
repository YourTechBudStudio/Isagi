/**
 * The SDK recorder: records bounded observation envelopes from `LiveSdkSession`'s `onEvent` sink
 * into the session's `sdk-events.jsonl`.
 *
 * Writes ONLY the 5 Fluidcast event tags (projected via `projectEntryForFluidcast` with `capped(4000)`,
 * stripping heavy `detail` and `attachments`) plus sanitized `InteractionRequested` (`{ requestId, kind }`)
 * and `InteractionResolved` (`{ requestId, kind, outcome }`, never raw answers or secrets).
 * Streaming deltas, spawns, workflows, context, settings, notices, and faults are never recorded.
 */
import { appendFileSync } from 'node:fs';

import { Data, Effect } from 'effect';

import {
  describeOperationalCause,
  describeSafely,
  type SafeDiagnostic,
} from '../../platform/diagnostics/index.js';
import type { InternalEvent } from '../../platform/events/index.js';
import { projectEntryForFluidcast, type LiveSdkEvent } from '../drivers/sdk/index.js';

export interface SdkRecorderInput {
  readonly agentSessionId: number;
  readonly sdkExecutionId: string;
  readonly recordPath: string;
  /** Clock-based ISO time. */
  readonly now: Effect.Effect<string>;
  readonly publish: (event: InternalEvent) => Effect.Effect<void>;
  /** Test seam; default `appendFileSync` with mode `0o600`. */
  readonly append?: (path: string, line: string) => void;
}

const defaultAppend = (path: string, line: string) =>
  appendFileSync(path, line, { encoding: 'utf8', mode: 0o600 });

/** Projects a `LiveSdkEvent` into the bounded, secret-free record written to `sdk-events.jsonl`, or `null` to skip. */
export function sanitizeEventForRecording(event: LiveSdkEvent): unknown | null {
  switch (event._tag) {
    case 'Entry':
      return { _tag: 'Entry', entry: projectEntryForFluidcast(event.entry) };
    case 'Consumed':
      return { _tag: 'Consumed', ids: event.ids };
    case 'Settled':
      return { _tag: 'Settled' };
    case 'BackgroundTasks':
      return { _tag: 'BackgroundTasks', count: event.count };
    case 'CompactionState':
      return { _tag: 'CompactionState', compacting: event.compacting };
    case 'SessionStarted':
      return { _tag: 'SessionStarted', sessionId: event.sessionId };
    case 'InteractionRequested':
      return {
        _tag: 'InteractionRequested',
        requestId: event.interaction.requestId,
        kind: event.interaction.kind,
      };
    case 'InteractionResolved':
      return {
        _tag: 'InteractionResolved',
        requestId: event.requestId,
        kind: event.kind,
        outcome: event.outcome,
      };
    default:
      return null;
  }
}

export interface SdkEventRecorder {
  readonly record: (event: LiveSdkEvent) => Effect.Effect<void>;
  readonly recordResumedSession: (sessionId: string) => Effect.Effect<void>;
  readonly flushPendingGap: Effect.Effect<void>;
}

export function createSdkEventRecorder(input: SdkRecorderInput): SdkEventRecorder {
  const append = input.append ?? defaultAppend;
  const line = (fields: object) =>
    `${JSON.stringify({ schemaVersion: 1, ...fields, sdkExecutionId: input.sdkExecutionId })}\n`;
  let pending: { lost: number; firstAt: string } | null = null;

  const writeGap = () => {
    if (pending === null) return;
    append(
      input.recordPath,
      line({ receivedAt: pending.firstAt, gap: { lost: pending.lost, reason: 'append_failed' } }),
    );
    pending = null;
  };

  const recordRaw = (event: unknown) =>
    Effect.gen(function* () {
      const receivedAt = yield* input.now;
      const recorded = yield* Effect.sync(() => {
        try {
          writeGap();
          append(input.recordPath, line({ receivedAt, event }));
          return true;
        } catch {
          pending = pending
            ? { lost: pending.lost + 1, firstAt: pending.firstAt }
            : { lost: 1, firstAt: receivedAt };
          return false;
        }
      });
      yield* input.publish(
        recorded
          ? { type: 'agent_session_sdk_event_recorded', agentSessionId: input.agentSessionId }
          : {
              type: 'agent_session_sdk_capture_failed',
              agentSessionId: input.agentSessionId,
              sdkExecutionId: input.sdkExecutionId,
              at: receivedAt,
            },
      );
    });

  const record = (rawEvent: LiveSdkEvent) => {
    const event = sanitizeEventForRecording(rawEvent);
    if (event === null) return Effect.void;
    return recordRaw(event);
  };

  const recordResumedSession = (sessionId: string) =>
    recordRaw({ _tag: 'SessionResumed', sessionId });

  const flushPendingGap = Effect.gen(function* () {
    const written = yield* Effect.sync(() => {
      if (pending === null) return false;
      try {
        writeGap();
        return true;
      } catch {
        return false;
      }
    });
    if (written) {
      yield* input.publish({
        type: 'agent_session_sdk_event_recorded',
        agentSessionId: input.agentSessionId,
      });
    }
  });

  return { record, recordResumedSession, flushPendingGap };
}

export class AgentConversationResetError
  extends Data.TaggedError('AgentConversationResetError')<{
    readonly agentSessionId: number;
    readonly message: string;
    readonly cause: unknown;
  }>
  implements SafeDiagnostic
{
  [describeSafely]() {
    return {
      label: `Conversation reset record failed for agent session ${this.agentSessionId}`,
      cause: this.cause,
    };
  }
}

export class AgentSessionReplacedError
  extends Data.TaggedError('AgentSessionReplacedError')<{
    readonly agentSessionId: number;
    readonly message: string;
    readonly cause: unknown;
  }>
  implements SafeDiagnostic
{
  [describeSafely]() {
    return {
      label: `Forked session identity record failed for agent session ${this.agentSessionId}`,
      cause: this.cause,
    };
  }
}

function appendSdkIdentityEvent<E>(
  input: SdkRecorderInput,
  event:
    | { readonly _tag: 'ConversationReset' }
    | { readonly _tag: 'SessionResumed'; readonly sessionId: string },
  mapError: (cause: unknown) => E,
): Effect.Effect<void, E> {
  const append = input.append ?? defaultAppend;
  return Effect.gen(function* () {
    const receivedAt = yield* input.now;
    const line = `${JSON.stringify({
      schemaVersion: 1,
      receivedAt,
      event,
      sdkExecutionId: input.sdkExecutionId,
    })}\n`;
    yield* Effect.try({
      try: () => append(input.recordPath, line),
      catch: mapError,
    });
    yield* input.publish({
      type: 'agent_session_sdk_event_recorded',
      agentSessionId: input.agentSessionId,
    });
  });
}

/**
 * Appends an explicit GUI conversation reset (`/new`, `/clear`) to `sdk-events.jsonl` and notifies
 * observation so `decideResumePlan` immediately resolves to `Fresh` and attention returns to `idle`.
 */
export function recordSdkConversationReset(
  input: SdkRecorderInput,
): Effect.Effect<void, AgentConversationResetError> {
  return appendSdkIdentityEvent(
    input,
    { _tag: 'ConversationReset' },
    (cause) =>
      new AgentConversationResetError({
        agentSessionId: input.agentSessionId,
        message: `Could not record GUI conversation reset: ${describeOperationalCause(cause)}`,
        cause,
      }),
  );
}

/**
 * Appends a `SessionResumed` identity event to `sdk-events.jsonl` after a fork-based rewind
 * replaces the active native session ID, so a subsequent relaunch or restart resumes the forked
 * conversation even before the user sends a new prompt.
 */
export function recordSdkSessionReplaced(
  input: SdkRecorderInput & { readonly sessionId: string },
): Effect.Effect<void, AgentSessionReplacedError> {
  return appendSdkIdentityEvent(
    input,
    { _tag: 'SessionResumed', sessionId: input.sessionId },
    (cause) =>
      new AgentSessionReplacedError({
        agentSessionId: input.agentSessionId,
        message: `Could not record forked session identity: ${describeOperationalCause(cause)}`,
        cause,
      }),
  );
}
