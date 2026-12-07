/**
 * The SDK recorder (program design §11.2): wraps a worker source's `connect` function so every
 * `WorkerEvent` its connection emits is appended raw to the session's `sdk-events.jsonl` before it
 * continues. It never writes at `connect`, never records snapshot history or send-time prompts,
 * never fails the stream, and follows the gap-line rule: losses are written as one gap line before
 * the next successful append, or when the connection ends.
 */
import { appendFileSync } from 'node:fs';

import { Effect, Stream } from 'effect';

import type { InternalEvent } from '../../platform/events/index.js';
import type { SdkWorkerSource } from '../contract.js';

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

export function recordSdkEvents(
  connect: SdkWorkerSource['connect'],
  input: SdkRecorderInput,
): SdkWorkerSource['connect'] {
  const append = input.append ?? defaultAppend;
  const line = (fields: object) =>
    `${JSON.stringify({ schemaVersion: 1, ...fields, sdkExecutionId: input.sdkExecutionId })}\n`;
  // Shared across connections of this execution: a loss is owed until a gap line is written.
  let pending: { lost: number; firstAt: string } | null = null;

  const writeGap = () => {
    if (pending === null) return;
    append(
      input.recordPath,
      line({ receivedAt: pending.firstAt, gap: { lost: pending.lost, reason: 'append_failed' } }),
    );
    pending = null;
  };

  const recordEvent = (event: unknown) =>
    Effect.gen(function* () {
      const receivedAt = yield* input.now;
      const recorded = yield* Effect.sync(() => {
        try {
          // A gap is written before the line it precedes; if it cannot be, the line is lost too.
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

  return (messages) =>
    connect(messages).pipe(Stream.tap(recordEvent), Stream.ensuring(flushPendingGap));
}
