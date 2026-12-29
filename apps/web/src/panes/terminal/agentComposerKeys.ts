/**
 * Shift+Enter in an agent harness means "newline in my composer", not "submit". The bytes for
 * that newline belong to the harness (ADR 0007), which the runtime's agent-session projection
 * carries as `newline`, so the web never chooses harness bytes. `null` (an unavailable harness)
 * leaves the key to the terminal.
 *
 * Returns whether the key was consumed, matching the controller's custom-key contract.
 */
export function sendAgentComposerNewline(
  event: KeyboardEvent,
  sendInput: (data: string) => void,
  newline: string | null,
): boolean {
  if (newline === null || event.key !== 'Enter' || !event.shiftKey) return false;
  event.preventDefault();
  event.stopPropagation();
  sendInput(newline);
  return true;
}
