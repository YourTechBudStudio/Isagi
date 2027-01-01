/**
 * Runs the attempts to get one terminal back to its process: one claim at a time, the waits between
 * them, and when to stop. It knows nothing of React or the cache. `rejoin.ts` holds the rules.
 */
import {
  beginRejoinRun,
  nextRejoinDelay,
  REJOIN_CLAIM_TIMEOUT_MS,
  type RejoinRun,
} from './rejoin.js';

export interface RejoinerInput {
  readonly incarnation: string;
  /** The pane's last run, which a connection that drops again at once continues. */
  readonly previous: RejoinRun | null;
  /** Whether the pane still waits for this rejoin: Reconnect or a new process takes it over. */
  readonly owns: () => boolean;
  /** Claims the process and resolves its socket URL. */
  readonly claim: () => Promise<string>;
  readonly attach: (url: string) => void;
  /** Handles a failed claim, and says whether the process is gone and there is nothing to retry. */
  readonly onRefused: (error: unknown) => { readonly gone: boolean };
  /** `true` while attempts continue, `false` once Reconnect is all that is left. */
  readonly onTrying: (trying: boolean) => void;
}

export interface Rejoiner {
  /** The current run, kept by the pane for the next time its connection drops. */
  readonly run: () => RejoinRun;
  /** The page returned or the runtime is reachable again: try now, with a full window. */
  readonly wake: () => void;
  readonly stop: () => void;
}

export function startRejoiner(input: RejoinerInput): Rejoiner {
  let run = beginRejoinRun(input.previous, input.incarnation, Date.now());
  let state: 'idle' | 'claiming' | 'stopped' = 'idle';
  let timer: ReturnType<typeof setTimeout> | null = null;
  // A claim sent before the page slept may never be answered, and by then its window is over.
  let wokenWhileClaiming = false;

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const schedule = () => {
    const delay = nextRejoinDelay(run, Date.now());
    if (delay === null) input.onTrying(false);
    else timer = setTimeout(attempt, delay);
  };
  const restart = () => {
    clearTimer();
    run = { incarnation: input.incarnation, startedAt: Date.now(), attempts: 0, rejoinedAt: null };
    input.onTrying(true);
    schedule();
  };
  const attempt = () => {
    timer = null;
    if (!input.owns()) return;
    run.attempts += 1;
    state = 'claiming';
    wokenWhileClaiming = false;
    input.onTrying(true);
    withTimeout(input.claim(), REJOIN_CLAIM_TIMEOUT_MS).then(
      (url) => {
        if (state === 'stopped') return;
        state = 'idle';
        if (input.owns()) input.attach(url);
      },
      (error: unknown) => {
        if (state === 'stopped') return;
        state = 'idle';
        if (!input.owns()) return;
        // Most refusals may pass: a holder may be this page's own old socket, which the runtime has
        // yet to let go. A process that is gone will not come back.
        if (input.onRefused(error).gone) input.onTrying(false);
        else if (wokenWhileClaiming) restart();
        else schedule();
      },
    );
  };

  schedule();
  return {
    run: () => run,
    wake: () => {
      if (state === 'claiming') wokenWhileClaiming = true;
      else if (state === 'idle') restart();
    },
    stop: () => {
      state = 'stopped';
      clearTimer();
    },
  };
}

/** Rejects after `ms`. The work itself is not stopped: a claim that reached the runtime stands. */
function withTimeout<A>(work: Promise<A>, ms: number): Promise<A> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The runtime did not answer in time.')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}
