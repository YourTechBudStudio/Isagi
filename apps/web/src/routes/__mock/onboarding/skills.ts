// THROWAWAY MOCK — Screen 3 state for issue #110: the isagi-docs choice plus a simulated
// PATCH /config commit, its docs reconciliation outcome, Retry, and save errors.
import { useCallback, useEffect, useRef, useState } from 'react';

import type { AgentHarness } from '@isagi/shared/contracts';

export type LaunchResult = 'ok' | 'partial' | 'superseded' | 'failed' | 'save_error' | 'conflict';
export type RetryResult = 'ok' | 'still_failing';
export type ExitStyle = 'fade' | 'card';

export const LAUNCH_LABEL: Record<LaunchResult, string> = {
  ok: 'succeeds',
  partial: 'docs fail for one',
  superseded: 'docs fail + superseded',
  failed: 'docs fail for all',
  save_error: 'save fails',
  conflict: 'config changed',
};

export type RowAction = 'installed' | 'replaced' | 'unchanged' | 'untouched' | 'failed';

export interface ResultRow {
  readonly harness: AgentHarness;
  readonly action: RowAction;
  readonly reason: string | null;
}

export interface Attention {
  readonly outcome: 'partially_failed' | 'failed';
  readonly rows: readonly ResultRow[];
  readonly superseded: boolean;
}

/** Same strings as the app's `docsResultCopy` (copy/startup.ts). */
export const ACTION_TEXT: Record<RowAction, string> = {
  installed: 'installed',
  replaced: 'replaced',
  unchanged: 'up to date',
  untouched: 'not installed',
  failed: 'failed',
};

const SAVE_ERROR = "Couldn't save your setup — the runtime didn't answer. Try again.";
/** Program design's new `harness_policy_conflict` copy. */
const CONFLICT = 'Your harness configuration changed before this save could apply. Try again.';

function rowsFor(result: 'partial' | 'failed', harnesses: readonly AgentHarness[]): ResultRow[] {
  return harnesses.map((harness, index) => {
    if (result === 'failed') {
      return { harness, action: 'failed', reason: "isagi couldn't read your shell environment." };
    }
    // Partial: the last enabled harness fails, the rest install (one was already current).
    if (index === harnesses.length - 1) {
      return {
        harness,
        action: 'failed',
        reason: "isagi couldn't resolve where this agent keeps skills.",
      };
    }
    return { harness, action: index === 0 ? 'unchanged' : 'installed', reason: null };
  });
}

export function useSkills(k: number) {
  const [docs, setDocs] = useState(true);
  const [launchResult, setLaunchResult] = useState<LaunchResult>('ok');
  const [retryResult, setRetryResult] = useState<RetryResult>('ok');
  const [exitStyle, setExitStyle] = useState<ExitStyle>('fade');
  const [attention, setAttention] = useState<Attention | null>(null);
  const [commitError, setCommitError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  const clear = useCallback(() => {
    setAttention(null);
    setCommitError(null);
  }, []);

  const toggleDocs = useCallback(() => {
    setDocs((d) => !d);
    clear();
  }, [clear]);

  /** Applies the configured launch result once the save "returns"; true means boot on. */
  const resolveLaunch = useCallback(
    (enabled: readonly AgentHarness[]): boolean => {
      setCommitError(null);
      if (launchResult === 'save_error') {
        setCommitError(SAVE_ERROR);
        return false;
      }
      if (launchResult === 'conflict') {
        setCommitError(CONFLICT);
        return false;
      }
      // Without isagi-docs there is nothing to reconcile, so the save just succeeds.
      if (launchResult === 'ok' || !docs) return true;
      setAttention({
        outcome: launchResult === 'failed' ? 'failed' : 'partially_failed',
        rows: rowsFor(launchResult === 'failed' ? 'failed' : 'partial', enabled),
        superseded: launchResult === 'superseded',
      });
      return false;
    },
    [docs, launchResult],
  );

  const retry = useCallback(
    (onSucceeded: () => void) => {
      if (retrying || attention === null) return;
      setRetrying(true);
      setCommitError(null);
      timer.current = setTimeout(() => {
        setRetrying(false);
        if (retryResult === 'ok') {
          setAttention(null);
          onSucceeded();
        } else {
          setAttention((a) => (a ? { ...a, superseded: false } : a));
        }
      }, 1100 * k);
    },
    [attention, k, retrying, retryResult],
  );

  const reset = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    setRetrying(false);
    clear();
  }, [clear]);

  return {
    docs,
    toggleDocs,
    launchResult,
    setLaunchResult,
    retryResult,
    setRetryResult,
    exitStyle,
    setExitStyle,
    attention,
    commitError,
    retrying,
    clear,
    reset,
    resolveLaunch,
    retry,
  };
}

export type Skills = ReturnType<typeof useSkills>;
