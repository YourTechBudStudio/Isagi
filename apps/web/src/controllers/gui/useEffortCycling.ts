import { useCallback, useEffect, useRef } from 'react';

import { cycleEffort } from './composer-logic.js';

export interface EffortCycler {
  /** Updates the confirmed effort and supported scale reported by the runtime. */
  readonly sync: (input: {
    readonly efforts: readonly string[];
    readonly effort: string | null;
  }) => void;
  /** Steps higher (`1`) or lower (`-1`) from the pending target (or confirmed effort). */
  readonly cycle: (delta: 1 | -1) => void;
  /** Drops any pending target and invalidates in-flight drain work (e.g. model/session/manual change). */
  readonly reset: () => void;
}

/**
 * Single-flight effort-cycling state machine. Rapid presses step from the pending target rather
 * than a stale confirmed effort, coalesce intermediate targets while a PATCH is in flight, and
 * send updates one at a time in order. Once idle, any `SettingsChanged` update reconciles the base
 * even if the runtime settled on a different effort than requested.
 */
export function createEffortCycler(sendEffort: (effort: string) => Promise<boolean>): EffortCycler {
  let efforts: readonly string[] = [];
  let confirmedEffort: string | null = null;
  let pendingEffort: string | null = null;
  let inFlight = false;
  let epoch = 0;

  const sync: EffortCycler['sync'] = (next) => {
    const effortChanged = !Object.is(confirmedEffort, next.effort);
    efforts = next.efforts;
    confirmedEffort = next.effort;
    if (
      !inFlight &&
      pendingEffort !== null &&
      (effortChanged || confirmedEffort === pendingEffort)
    ) {
      pendingEffort = null;
    }
  };

  const reset: EffortCycler['reset'] = () => {
    epoch += 1;
    pendingEffort = null;
    inFlight = false;
  };

  const cycle: EffortCycler['cycle'] = (delta) => {
    const base = pendingEffort ?? confirmedEffort;
    const next = cycleEffort(base, efforts, delta);
    if (next === null) return;
    pendingEffort = next;
    if (inFlight) return;

    const runEpoch = epoch;
    inFlight = true;
    void (async () => {
      let target: string | null = next;
      while (target !== null) {
        const ok = await sendEffort(target);
        if (epoch !== runEpoch) return;
        if (pendingEffort !== null && pendingEffort !== target) {
          target = pendingEffort;
        } else {
          if (!ok || confirmedEffort === target) {
            pendingEffort = null;
          }
          target = null;
        }
      }
      if (epoch === runEpoch) {
        inFlight = false;
      }
    })();
  };

  return { sync, cycle, reset };
}

/**
 * Pane-local hook wrapping `createEffortCycler`: keeps the cycler synced with the runtime's
 * confirmed effort scale and resets it whenever `resetKey` changes or the pane unmounts.
 */
export function useEffortCycling(input: {
  readonly efforts: readonly string[];
  readonly effort: string | null;
  readonly resetKey: string;
  readonly onEffort: (effort: string) => Promise<boolean>;
}): {
  readonly cycle: (delta: 1 | -1) => void;
  readonly reset: () => void;
} {
  const onEffortRef = useRef(input.onEffort);
  onEffortRef.current = input.onEffort;

  const cyclerRef = useRef<EffortCycler | null>(null);
  if (cyclerRef.current === null) {
    cyclerRef.current = createEffortCycler((effort) => onEffortRef.current(effort));
  }
  const cycler = cyclerRef.current;

  useEffect(() => {
    cycler.sync({ efforts: input.efforts, effort: input.effort });
  }, [cycler, input.efforts, input.effort]);

  useEffect(() => {
    cycler.reset();
  }, [cycler, input.resetKey]);

  useEffect(() => () => cycler.reset(), [cycler]);

  const cycle = useCallback((delta: 1 | -1) => cycler.cycle(delta), [cycler]);
  const reset = useCallback(() => cycler.reset(), [cycler]);
  return { cycle, reset };
}
