import type {
  WorkflowAgentHarness,
  WorkflowPromptInput,
} from '@yourtechbudstudio/isagi-workflow-sdk';
import { Data, Effect, Result } from 'effect';

import {
  normalizePromptForHarness,
  type HarnessPrompt,
  type PromptInputErrorReason,
} from '../harnesses/index.js';

export type WorkflowPromptOperation =
  | 'spawn_agent_session'
  | 'send_agent_prompt'
  | 'run_headless_agent';

export class WorkflowPromptInputError extends Data.TaggedError('WorkflowPromptInputError')<{
  readonly reason: PromptInputErrorReason;
  readonly message: string;
  readonly harness: WorkflowAgentHarness;
  readonly operation?: WorkflowPromptOperation | undefined;
  readonly modifierIndex?: number | undefined;
  readonly modifierKind?: string | undefined;
  readonly modifierName?: string | undefined;
}> {}

/**
 * Validates a workflow's prompt input and hands it on as a `HarnessPrompt`, modifiers apart from text. The
 * harness, not this module, decides how they reach its composer or flatten to one string (ADR 0007).
 */
export function renderWorkflowPrompt(input: {
  readonly harness: WorkflowAgentHarness;
  readonly promptInput: WorkflowPromptInput;
  readonly operation?: WorkflowPromptOperation | undefined;
}): HarnessPrompt {
  const normalized = normalizePromptForHarness(input.harness, input.promptInput);
  if (Result.isSuccess(normalized)) return normalized.success;

  const { reason, message, modifierIndex, modifierKind, modifierName } = normalized.failure;
  throw new WorkflowPromptInputError({
    reason,
    message,
    harness: input.harness,
    ...(input.operation === undefined ? {} : { operation: input.operation }),
    ...(modifierIndex === undefined ? {} : { modifierIndex }),
    ...(modifierKind === undefined ? {} : { modifierKind }),
    ...(modifierName === undefined ? {} : { modifierName }),
  });
}

export function renderWorkflowPromptEffect(
  input: Parameters<typeof renderWorkflowPrompt>[0],
): Effect.Effect<HarnessPrompt, WorkflowPromptInputError> {
  return Effect.try({
    try: () => renderWorkflowPrompt(input),
    catch: (cause) => {
      if (cause instanceof WorkflowPromptInputError) return cause;
      throw cause;
    },
  });
}
