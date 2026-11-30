/**
 * The runtime roster (program design §5.2): one entry per `AgentHarness`, `null` for a harness that is temporarily
 * unavailable. OpenCode's ID, config and data stay decodable; every launch path refuses it.
 */
import type { WorkflowAgentHarness } from '@yourtechbudstudio/isagi-workflow-sdk';

import { agentHarnesses, type AgentHarness } from '@isagi/shared/contracts';

import { claudeHarness } from './claude/harness.js';
import { codexHarness } from './codex/harness.js';
import type { Harness, HeadlessParse } from './contract.js';
import type { HarnessInput, HarnessPrompt } from './input.js';
import { piHarness } from './pi/harness.js';

export const harnesses = {
  pi: piHarness,
  opencode: null,
  claude: claudeHarness,
  codex: codexHarness,
} satisfies Record<AgentHarness, Harness | null>;

export type ImplementedHarness = {
  [H in AgentHarness]: (typeof harnesses)[H] extends null ? never : H;
}[AgentHarness];

export const implementedHarnesses: readonly ImplementedHarness[] = agentHarnesses.filter(
  (harness): harness is ImplementedHarness => harnesses[harness] !== null,
);

/** The whole harness. Private to `harnesses/`: other modules get the narrow answers below. */
export function implementation(harness: AgentHarness): Harness | null {
  return harnesses[harness];
}

export function isImplemented(harness: AgentHarness): harness is ImplementedHarness {
  return harnesses[harness] !== null;
}

export function hasSdkDriver(harness: AgentHarness): boolean {
  return implementation(harness)?.drivers.sdk !== undefined;
}

export function harnessInput(harness: AgentHarness): HarnessInput | null {
  return implementation(harness)?.input ?? null;
}

/**
 * The prompt as one string, where only a string fits (a headless argument, the operation log). A harness that
 * is unavailable has no invocation tokens, so its prompt is its text alone.
 */
export function harnessPromptText(harness: AgentHarness, prompt: HarnessPrompt): string {
  return harnessInput(harness)?.promptText(prompt) ?? prompt.text ?? '';
}

export function parseHeadless(harness: AgentHarness, raw: string): HeadlessParse | null {
  return implementation(harness)?.headless.parse(raw) ?? null;
}

// The workflow SDK spells the roster separately (it has no runtime dependency on shared contracts). This fails
// typecheck, and so `pnpm check`, when the two lists drift in either direction.
type Equal<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const workflowSdkRosterMatches: Equal<WorkflowAgentHarness, AgentHarness> = true;
void workflowSdkRosterMatches;
