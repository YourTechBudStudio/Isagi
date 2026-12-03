import type { AgentHarness } from '@isagi/shared/contracts';

const displayNames = {
  pi: 'Pi',
  opencode: 'OpenCode',
  claude: 'Claude',
  codex: 'Codex',
  antigravity: 'Antigravity',
} satisfies Record<AgentHarness, string>;

/** Every harness's name, including one that is not available in this version. */
export function displayNameForHarness(harness: AgentHarness) {
  return displayNames[harness];
}
