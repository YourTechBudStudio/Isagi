import { commandHookSource } from '../ledger.common.js';

/** Codex's `SessionStart` hook script: it records the native event; the Codex identity tracker decides identity. */
export function codexHookSource() {
  return commandHookSource('codex');
}
