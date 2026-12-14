/**
 * The runtime roster (program design §5.2): one entry per `AgentHarness`, or `null` for a harness that is not
 * available in this version. An unavailable harness's ID, config and data stay decodable while every launch path
 * refuses it, and an ID this runtime does not know at all is refused the same way.
 */

import type { WorkflowAgentHarness } from '@yourtechbudstudio/isagi-workflow-sdk';
import type { Result } from 'effect';

import { agentHarnesses, type AgentHarness } from '@isagi/shared/contracts';

import { antigravityHarness } from './antigravity/harness.js';
import { claudeHarness } from './claude/harness.js';
import { codexHarness } from './codex/harness.js';
import type { Harness, HeadlessParse } from './contract.js';
import {
  normalizeHarnessPrompt,
  type HarnessInput,
  type HarnessPrompt,
  type PromptInputError,
  type RawPromptInput,
} from './input.js';
import { openCodeHarness } from './opencode/harness.js';
import { piHarness } from './pi/harness.js';

export const harnesses = {
  pi: piHarness,
  opencode: openCodeHarness,
  claude: claudeHarness,
  codex: codexHarness,
  antigravity: antigravityHarness,
} satisfies Record<AgentHarness, Harness | null>;

export type ImplementedHarness = {
  [H in AgentHarness]: (typeof harnesses)[H] extends null ? never : H;
}[AgentHarness];

export const implementedHarnesses: readonly ImplementedHarness[] = agentHarnesses.filter(
  (harness): harness is ImplementedHarness => harnesses[harness] !== null,
);

/** The whole harness. Private to `harnesses/`: other modules get the narrow answers below. */
export function implementation(harness: AgentHarness): Harness | null {
  // A harness ID from a newer client or workflow is not a key here; it reads as unavailable, not as a defect.
  return Object.hasOwn(harnesses, harness) ? harnesses[harness] : null;
}

export function isImplemented(harness: AgentHarness): harness is ImplementedHarness {
  return implementation(harness) !== null;
}

export function hasSdkDriver(harness: AgentHarness): boolean {
  return implementation(harness)?.drivers.sdk !== undefined;
}

export function sdkProtocolLabel(harness: AgentHarness): string | null {
  return implementation(harness)?.drivers.sdk?.protocolLabel ?? null;
}

export function hasQuotaReader(harness: AgentHarness): boolean {
  return implementation(harness)?.readQuota !== undefined;
}

export function harnessInput(harness: AgentHarness): HarnessInput | null {
  return implementation(harness)?.input ?? null;
}

export function normalizePromptForHarness(
  harness: AgentHarness,
  promptInput: RawPromptInput,
): Result.Result<HarnessPrompt, PromptInputError> {
  return normalizeHarnessPrompt({ promptInput, harnessAvailable: harnessInput(harness) !== null });
}

/**
 * The prompt as one string, where only a string fits (a headless argument, the operation log). A harness that
 * is unavailable has no modifier tokens, so its prompt is its text alone.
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
