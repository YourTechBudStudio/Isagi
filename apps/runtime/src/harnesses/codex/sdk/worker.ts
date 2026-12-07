/**
 * Isagi's Codex SDK worker source, over the user's installed `codex app-server`
 * (JSON-RPC over stdio), found on `PATH`. No version is pinned or checked.
 */
import process from 'node:process';

import { type Modifier, modifierName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect } from 'effect';

import type { CodexWorkerOptions } from '../../contract.js';
import type { SdkWorkerSource, WorkerSetupError } from '../../sdk/index.js';
import { attachWith } from './attach.js';
import { connectWith } from './connect.js';
import { openAppServer } from './process.js';
import { listSkillsWith } from './skills.js';

export type { CodexWorkerOptions } from '../../contract.js';
export type { AttachedCodexThread } from './attach.js';

/** One skill per message, for now: chaining several is not supported. */
const maxModifiers = 1;

/** Codex invokes a skill named in the text as `$name`; the skill receives the whole prompt. */
export const composeCodexMessage = (prompt: string, modifiers: ReadonlyArray<Modifier>): string => {
  const [modifier] = modifiers;
  if (modifier === undefined) return prompt;
  if (modifiers.length > maxModifiers) {
    throw new Error(`Codex takes at most ${maxModifiers} modifier, got ${modifiers.length}`);
  }
  if (!modifierName.test(modifier.name)) throw new Error('Invalid Codex modifier name');
  // No space before an empty prompt or one that starts on a new line.
  const separator = /^(\s|$)/.test(prompt) ? '' : ' ';
  return `$${modifier.name}${separator}${prompt}`;
};

/**
 * Builds a Codex `SdkWorkerSource`. When `options.sessionId` is set, reads the stored thread's
 * directory, recorded effort, and history in one short-lived app-server up front (failing with
 * `WorkerSetupError` if unreadable), and resumes with the thread's recorded effort.
 */
export const codexWorkerSource = (
  options: CodexWorkerOptions,
): Effect.Effect<SdkWorkerSource, WorkerSetupError> =>
  Effect.gen(function* () {
    const open = openAppServer(options.environment ?? process.env, options.executable);
    const attached =
      options.sessionId === undefined
        ? { cwd: options.cwd, effort: undefined, history: [] }
        : yield* attachWith(open)(options.sessionId);
    return {
      sessionId: options.sessionId ?? null,
      history: attached.history,
      composeMessage: composeCodexMessage,
      connect: (input) =>
        connectWith(open, { effort: attached.effort })(
          { cwd: attached.cwd, resume: options.sessionId },
          input,
        ),
      skills: listSkillsWith(open)(attached.cwd),
    };
  });
