import { resolve } from 'node:path';

/** The generated Codex `SessionStart` hook script, written at startup. */
export const codexHookPath = (dataRoot: string) =>
  resolve(dataRoot, 'harness-integrations/codex/isagi-codex-hook.mjs');
