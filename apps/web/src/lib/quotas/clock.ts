import { useSyncExternalStore } from 'react';

const MINUTE = 60_000;

const listeners = new Set<() => void>();
let timer: ReturnType<typeof setTimeout> | null = null;

function schedule() {
  timer = setTimeout(
    () => {
      for (const listener of listeners) listener();
      schedule();
    },
    MINUTE - (Date.now() % MINUTE),
  );
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (timer === null) schedule();
  return () => {
    listeners.delete(listener);
    if (listeners.size > 0 || timer === null) return;
    clearTimeout(timer);
    timer = null;
  };
}

const currentMinute = () => Math.floor(Date.now() / MINUTE) * MINUTE;

/**
 * The current minute, shared by every quota view, so projections, reset times and the "now" marker
 * move on without fetching again and the rail and `/usage` always agree.
 */
export function useQuotaClock(): number {
  return useSyncExternalStore(subscribe, currentMinute, currentMinute);
}
