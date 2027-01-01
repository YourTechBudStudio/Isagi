import { Effect } from 'effect';

import { PtyServiceError, type BackendAttachment } from '../types.js';

export type PtyAttachmentMode = 'interactive' | 'read_only';

export interface ActiveAttachment {
  readonly ptyProcessId: number;
  readonly attachmentId: symbol;
  readonly attachment: BackendAttachment;
  /** A `read_only` attachment only watches, so a termination leaves it in place to show the shutdown output. */
  readonly mode: PtyAttachmentMode;
  /** Stops accepting output and waits until everything already produced has been forwarded. */
  readonly drain: Effect.Effect<void>;
  /**
   * Closes the attachment's own scope: the backend stops routing output to it and its output forwarder stops.
   * Idempotent; the attaching caller's scope runs it too when it closes.
   */
  readonly release: Effect.Effect<void>;
  readonly displace?: Effect.Effect<void, never> | undefined;
}

export function requireActiveAttachment(
  activeAttachments: Map<number, ActiveAttachment>,
  ptyProcessId: number,
  attachmentId: symbol | null,
) {
  const active = activeAttachments.get(ptyProcessId);
  if (!active || active.attachmentId !== attachmentId) {
    return Effect.fail(
      new PtyServiceError({
        code: 'session_not_running',
        message: `PTY process ${ptyProcessId} is not running.`,
        ptyProcessId,
      }),
    );
  }
  return Effect.succeed(active);
}

/** Detaches the active attachment of `ptyProcessId` (only `attachmentId`'s, when given) ahead of its caller's scope. */
export function detachActiveAttachment(
  activeAttachments: Map<number, ActiveAttachment>,
  ptyProcessId: number,
  attachmentId?: symbol,
) {
  return Effect.suspend(() => {
    const active = activeAttachments.get(ptyProcessId);
    if (!active) return Effect.void;
    if (attachmentId && active.attachmentId !== attachmentId) return Effect.void;
    return active.release;
  });
}

/** Detaches whatever is attached to a process that has ended, after forwarding the output it left behind. */
export function drainAndDetachActiveAttachment(
  activeAttachments: Map<number, ActiveAttachment>,
  ptyProcessId: number,
) {
  return Effect.suspend(() => {
    const active = activeAttachments.get(ptyProcessId);
    return active ? active.drain.pipe(Effect.andThen(active.release)) : Effect.void;
  });
}
