/**
 * Removed from every Claude launch: with it set (a runtime started from inside Claude Code), Claude stops writing its
 * transcript, which breaks reply reading.
 */
export const claudeEnvRemove = ['CLAUDE_CODE_CHILD_SESSION'] as const;
