import type { SlashCommand } from '@anthropic-ai/claude-agent-sdk';
import type { Skill } from '@yourtechbudstudio/fluidcast-tool-agent/schema';

export const claudeSkillOf = (command: SlashCommand): Skill => ({
  name: command.name,
  description: command.description,
  ...(command.argumentHint === '' ? {} : { argumentHint: command.argumentHint }),
});
