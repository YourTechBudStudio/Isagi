import { Data } from 'effect';

export type ConversationRole = 'system' | 'user' | 'assistant';
export type PartState = 'streaming' | 'done';

export type ConversationPart = {
  readonly type: 'text';
  readonly text: string;
  readonly state?: PartState;
};
// Reserved for later without changing the top-level message shape:
// | { type: 'reasoning'; text: string; state?: PartState }
// | { type: `tool-${string}`; toolCallId: string; state: 'input-available' | 'output-available' | 'output-error'; input?: unknown; output?: unknown; errorText?: string }
// | { type: 'file'; mediaType: string; url: string; filename?: string }
// | { type: 'step-start' }

export interface ConversationMessage {
  readonly role: ConversationRole;
  readonly parts: readonly ConversationPart[];
}

export interface OpenCodeLaunchOptions {
  /** The agent's ID. The workflow layer resolves the `build` default, so a launch never carries an empty one. */
  readonly agent: string;
}

export interface HarnessLaunchOptions {
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  /** Read only by the OpenCode harness; the workflow layer refuses it for every other harness. */
  readonly opencode?: OpenCodeLaunchOptions | undefined;
}

/**
 * Why a harness launch could not be prepared. `invalid_launch_options`: the launch was refused before any process
 * started because its options cannot run; its `message` is complete, author-facing text.
 */
export type HarnessAdapterErrorCode =
  | 'unsupported_harness'
  | 'artifact_write_failed'
  | 'invalid_launch_options'
  | 'sdk_start_timeout';

/**
 * A harness launch could not be prepared. `code` is the reason the agent-session and surface API
 * boundaries map to a contract error.
 *
 * The constructor stays positional (`code`, `message`, `cause`) so callers read as they always have.
 */
export class HarnessAdapterError extends Data.TaggedError('HarnessAdapterError')<{
  readonly code: HarnessAdapterErrorCode;
  readonly message: string;
  readonly cause?: unknown;
}> {
  constructor(code: HarnessAdapterErrorCode, message: string, cause?: unknown) {
    super({ code, message, cause });
  }
}
