import { commandHookSource, shellQuote } from '../ledger.common.js';

/** Claude's hook script: it only appends the native payload. Identity is decided by the Claude identity tracker. */
export function claudeHookSource() {
  return commandHookSource('claude');
}

/**
 * Claude's hook settings: identity, reset and reply anchors only. No hook starts or ends a turn; `SessionStart`
 * records `/clear` resets.
 */
export function claudeSettings(input: { readonly hookPath: string }) {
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
