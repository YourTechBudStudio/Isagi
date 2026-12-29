import { useCallback, useRef, useState } from 'react';

import type { InteractionResponseWire } from '@isagi/shared/contracts';

/** One pending interaction's answer: whether it is in flight, why it was refused, and the send. */
export interface InteractionAnswer {
  /** The request this state belongs to; `null` when nothing is pending. */
  readonly requestId: string | null;
  readonly pending: boolean;
  readonly error: string | null;
  /** Sends at most one answer at a time; a second call while one is in flight does nothing. */
  readonly respond: (response: InteractionResponseWire) => void;
}

type AnswerState = {
  readonly requestId: string;
  readonly pending: boolean;
  readonly error: string | null;
};

/**
 * The single answer state for the pane's active interaction, shared by every surface that can
 * answer it (the shelf, and the plan reader for a plan). A success stays pending until the
 * runtime's `InteractionResolved` replaces the request; a refusal clears pending and keeps its
 * message until the next attempt. State for an older request id reads as idle.
 */
export function useInteractionAnswer(
  requestId: string | null,
  send: (requestId: string, response: InteractionResponseWire) => Promise<void>,
): InteractionAnswer {
  const [state, setState] = useState<AnswerState | null>(null);
  const current = state !== null && state.requestId === requestId ? state : null;
  const pending = current?.pending ?? false;
  // The request whose answer is in flight; a ref so two keys in one tick still send once.
  const inFlight = useRef<string | null>(null);

  const respond = useCallback(
    (response: InteractionResponseWire) => {
      if (requestId === null || inFlight.current === requestId) return;
      inFlight.current = requestId;
      setState({ requestId, pending: true, error: null });
      send(requestId, response).catch((cause: unknown) => {
        if (inFlight.current === requestId) inFlight.current = null;
        setState((latest) =>
          latest?.requestId === requestId
            ? {
                requestId,
                pending: false,
                error: cause instanceof Error ? cause.message : String(cause),
              }
            : latest,
        );
      });
    },
    [requestId, send],
  );

  return { requestId, pending, error: current?.error ?? null, respond };
}
