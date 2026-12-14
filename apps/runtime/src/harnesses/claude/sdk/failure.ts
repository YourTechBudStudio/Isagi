/**
 * Failure classification for Claude Code frames: which frames are faults (the conversation halts)
 * and what outcome a turn's result records.
 */
import type { SDKMessage, SDKResultMessage } from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';

import type { LiveSdkTurnOutcome } from '../../drivers/sdk/index.js';

/** Assistant errors that no retry fixes: the account or its credentials need attention. */
const authErrors: ReadonlySet<string> = new Set([
  'authentication_failed',
  'oauth_org_not_allowed',
  'account_on_hold',
  'verification_required',
  'billing_error',
  'cloud_credential_error',
]);

/**
 * The fault a frame reports, if any. A known startup failure (`startup_failure_reason`, written on
 * an `error_during_execution` result) is a fault, never a turn error; so is an account or
 * credential error. Every other assistant error (`rate_limit`, `overloaded`, …) is left to the
 * turn's result.
 */
export const faultOf = (frame: SDKMessage): ToolFault | undefined => {
  if (frame.type === 'result' && frame.subtype !== 'success') {
    return frame.startup_failure_reason === undefined
      ? undefined
      : new ToolFault({ reason: 'ClaudeStartup' });
  }
  if (frame.type === 'assistant' && frame.error !== undefined && authErrors.has(frame.error)) {
    return new ToolFault({ reason: 'ClaudeAuth' });
  }
  return undefined;
};

/** A rejected rate-limit event seen in the current turn, with its reset time when known. */
export interface RateLimit {
  readonly resetsAt: number | undefined;
}

/** How a turn ended, as its `turnEnd` entry records it. */
export interface TurnOutcome {
  readonly outcome: LiveSdkTurnOutcome;
  readonly message?: string;
  readonly resetsAt?: number;
}

/**
 * `success`; `usage_limit` for a failed turn that saw a rejected rate-limit event; `api_error` for
 * a `success` result flagged `is_error`; `interrupted` for interrupted runs; else `error`.
 */
export const turnOutcome = (
  result: SDKResultMessage,
  rateLimit: RateLimit | undefined,
  wasInterrupted = false,
): TurnOutcome => {
  if (wasInterrupted) return { outcome: 'interrupted' };
  if (result.subtype === 'success' && !result.is_error) return { outcome: 'success' };
  if (rateLimit !== undefined) {
    return rateLimit.resetsAt === undefined
      ? { outcome: 'usage_limit' }
      : { outcome: 'usage_limit', resetsAt: rateLimit.resetsAt };
  }
  if (result.subtype === 'success') return { outcome: 'api_error' };
  if (String(result.subtype).toLowerCase().includes('interrupt')) {
    return { outcome: 'interrupted' };
  }
  return { outcome: 'error', message: String(result.subtype) };
};
