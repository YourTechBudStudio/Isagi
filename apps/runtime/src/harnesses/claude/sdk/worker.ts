/**
 * Isagi's Claude Code SDK worker source, over `@anthropic-ai/claude-agent-sdk`.
 */
import process from 'node:process';

import {
  getSessionInfo,
  getSessionMessages,
  getSubagentMessages,
  listSubagents,
  query,
} from '@anthropic-ai/claude-agent-sdk';
import { type Modifier, modifierName } from '@yourtechbudstudio/fluidcast-tool-agent/schema';
import { Effect } from 'effect';

import type { ClaudeWorkerOptions } from '../../contract.js';
import type { SdkWorkerSource, WorkerSetupError } from '../../sdk/index.js';
import { attachWith, type SessionStore } from './attach.js';
import { type ConnectOptions, connectWith } from './connect.js';
import { listSkillsWith } from './skills.js';

export type { ClaudeWorkerOptions } from '../../contract.js';

/** One skill or command per message, for now: chaining several is not supported. */
const maxModifiers = 1;

/**
 * Claude Code recognises a command or skill only at the start of a message, as `/name <prompt>`:
 * the modifier receives the whole prompt as its arguments.
 */
export const composeClaudeMessage = (
  prompt: string,
  modifiers: ReadonlyArray<Modifier>,
): string => {
  const [modifier] = modifiers;
  if (modifier === undefined) return prompt;
  if (modifiers.length > maxModifiers) {
    throw new Error(`Claude Code takes at most ${maxModifiers} modifier, got ${modifiers.length}`);
  }
  if (!modifierName.test(modifier.name)) throw new Error('Invalid Claude Code modifier name');
  // No space before an empty prompt or one that starts on a new line.
  const separator = /^(\s|$)/.test(prompt) ? '' : ' ';
  return `/${modifier.name}${separator}${prompt}`;
};

const defaultStore: SessionStore = {
  getSessionInfo,
  getSessionMessages,
  listSubagents,
  getSubagentMessages,
};

/**
 * Builds a Claude Code `SdkWorkerSource`. When `options.sessionId` is set, reads the stored
 * session's recorded directory and history up front (failing with `WorkerSetupError` if missing or
 * unreadable). `HarnessLaunchers` wraps `connect` with the SDK recorder and turns the source into
 * a live Fluidcast `Worker`.
 */
export const claudeWorkerSource = (
  options: ClaudeWorkerOptions,
): Effect.Effect<SdkWorkerSource, WorkerSetupError> =>
  Effect.gen(function* () {
    const connectOptions: ConnectOptions = {
      executable: options.executable,
      permissionMode: options.permissionMode,
      environment: options.environment ?? process.env,
    };
    const attached =
      options.sessionId === undefined
        ? { cwd: options.cwd, history: [] }
        : yield* attachWith(defaultStore, options.cwd)(options.sessionId);
    return {
      sessionId: options.sessionId ?? null,
      history: attached.history,
      composeMessage: composeClaudeMessage,
      connect: (input) =>
        connectWith(query, connectOptions)({ cwd: attached.cwd, resume: options.sessionId }, input),
      skills: listSkillsWith(query, connectOptions)(attached.cwd),
    };
  });
