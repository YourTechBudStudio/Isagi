import { commandHookSource, shellQuote } from '../ledger.common.js';

export function claudeHookSource() {
  return commandHookSource('claude');
}

export function claudeSettings(input: { readonly hookPath: string }) {
  const hook = {
    type: 'command',
    command: `node ${shellQuote(input.hookPath)}`,
    timeout: 2,
  } as const;
  const hookEntry = { hooks: [hook] } as const;
  const askUserQuestionEntry = { matcher: 'AskUserQuestion', hooks: [hook] } as const;
  return {
    hooks: {
      UserPromptSubmit: [hookEntry],
      PreToolUse: [askUserQuestionEntry],
      PostToolUse: [askUserQuestionEntry],
      PostToolUseFailure: [askUserQuestionEntry],
      Stop: [hookEntry],
      StopFailure: [hookEntry],
    },
  };
}

/**
 * The hook script for the new harness contract: it only appends the native payload. Identity is decided by the Claude
 * identity tracker, so there is no `harness.json` writer.
 */
export function claudeIdentityHookSource() {
  return commandHookSource('claude', { metadataWriter: false });
}

/**
 * Hook settings for the new harness contract: identity, reset and reply anchors only. No hook starts or ends a turn,
 * so the `AskUserQuestion` tool hooks are gone; `SessionStart` records `/clear` resets.
 */
export function claudeIdentitySettings(input: { readonly hookPath: string }) {
  const hook = {
    type: 'command',
    command: `node ${shellQuote(input.hookPath)}`,
    timeout: 2,
  } as const;
  const hookEntry = { hooks: [hook] } as const;
  return {
    hooks: {
      UserPromptSubmit: [hookEntry],
      Stop: [hookEntry],
      StopFailure: [hookEntry],
      SessionStart: [hookEntry],
    },
  };
}
