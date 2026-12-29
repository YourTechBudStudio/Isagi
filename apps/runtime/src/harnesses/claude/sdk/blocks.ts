/** Shared Claude SDK content-block and task-status helpers. Pure. */

export type UnknownRecord = Readonly<Record<string, unknown>>;

export const isRecord = (value: unknown): value is UnknownRecord =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Non-empty string field, or `undefined`. */
export const asString = (value: unknown): string | undefined =>
  typeof value === 'string' && value.length > 0 ? value : undefined;

/** Non-empty string field, or `null`. */
export const stringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null;

/** Any string field (including empty string), or `undefined`. */
export const stringField = (block: UnknownRecord, key: string): string | undefined => {
  const value = block[key];
  return typeof value === 'string' ? value : undefined;
};

export const blocksOf = (content: unknown): ReadonlyArray<UnknownRecord> =>
  Array.isArray(content) ? content.filter(isRecord) : [];

/** A `tool_result` block's text: a string, or its text blocks joined. Uncapped. */
export const blockText = (block: UnknownRecord): string => {
  const content = block['content'];
  if (typeof content === 'string') return content;
  return blocksOf(content)
    .flatMap((part) => {
      const text = part['type'] === 'text' ? stringField(part, 'text') : undefined;
      return text === undefined ? [] : [text];
    })
    .join('\n');
};

const notifiedExitCode = /exit code (-?\d+)/i;
const trailerExitCode = /\[exited with code (-?\d+)\]\s*$/;

/** True when an `Agent` tool_result text reports an async/background launch rather than completion. */
export const isAsyncAgentLaunchText = (text: string): boolean =>
  text.trimStart().startsWith('Async agent launched successfully');

const bashBackgroundResultPattern =
  /^Command (?:running in background with ID: ([\w-]+)|was manually backgrounded by user with ID: ([\w-]+)|did not complete within [^\n]+ and was moved to the background \(ID: ([\w-]+)\)|was moved to the background \(ID: ([\w-]+)\)[^\n]*)[\s\S]*?Output is being written to: \S+/;

/**
 * Extracts the background task ID from a `Bash` `tool_result` when Claude Code launched or
 * promoted the command into the background. Prefers structured `backgroundTaskId`, otherwise
 * matches the anchored SDK launch/promotion sentences including `Output is being written to:`.
 */
export function bashBackgroundTaskIdFromResult(
  resultText: string,
  structured?: UnknownRecord,
): string | undefined {
  const structuredId = asString(structured?.['backgroundTaskId']);
  if (structuredId !== undefined) return structuredId;
  const match = bashBackgroundResultPattern.exec(resultText);
  return match?.[1] ?? match?.[2] ?? match?.[3] ?? match?.[4];
}

/** Maps a Claude `task_notification` status plus optional summary/output tail to a terminal spawn status. */
export function settledTaskStatus(
  rawStatus: unknown,
  summary?: string,
  tail?: string,
): 'completed' | 'failed' | 'stopped' {
  if (rawStatus === 'failed' || rawStatus === 'error') return 'failed';
  if (rawStatus === 'completed' || rawStatus === 'done') {
    const code =
      (summary === undefined ? undefined : notifiedExitCode.exec(summary)?.[1]) ??
      (tail === undefined ? undefined : trailerExitCode.exec(tail)?.[1]);
    return code !== undefined && Number(code) !== 0 ? 'failed' : 'completed';
  }
  return 'stopped';
}
