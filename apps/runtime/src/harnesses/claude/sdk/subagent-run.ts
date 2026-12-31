/**
 * What a sub-agent runs on: the model and effort of its latest reply, as Claude Code recorded them in
 * the sub-agent's own transcript.
 *
 * The SDK leaves effort out of both its live frames and its stored messages, and a sub-agent's can
 * differ from its parent's, so the transcript is the one source, for live and restored sessions alike.
 * The row format is Claude's own and undocumented: anything unreadable gives `null`, never a guess.
 */
import { join } from 'node:path';

import { readFileTailUtf8 } from '../../drivers/sdk/index.js';
import { isRecord, stringOrNull } from './blocks.js';
import { isSafePathSegment, resolveClaudeSessionProjectDir } from './session-files.js';

export interface ClaudeSubagentRun {
  readonly model: string;
  /** `null` when the reply was recorded without one, as for a model that has no effort levels. */
  readonly effort: string | null;
}

/** The latest run recorded for a sub-agent, or `null` when none can be read (yet). */
export type ReadSubagentRun = (agentId: string) => ClaudeSubagentRun | null;

/** The model that wrote `message`, or `null` for the `<synthetic>` replies Claude Code writes itself. */
export function replyModel(message: unknown): string | null {
  const model = isRecord(message) ? stringOrNull(message['model']) : null;
  return model === '<synthetic>' ? null : model;
}

/** The latest reply usually lies in the first; large tool results after it can push it into the second. */
const tailSizes = [64 * 1024, 512 * 1024];

export function readClaudeSubagentRun(input: {
  readonly sessionId: string;
  readonly agentId: string;
  readonly cwd: string;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): ClaudeSubagentRun | null {
  if (!isSafePathSegment(input.agentId)) return null;
  const { projectDir } = resolveClaudeSessionProjectDir(
    input.sessionId,
    input.cwd,
    input.environment,
  );
  const path = join(projectDir, input.sessionId, 'subagents', `agent-${input.agentId}.jsonl`);
  try {
    for (const size of tailSizes) {
      const run = latestRun(readFileTailUtf8(path, size));
      if (run !== null) return run;
    }
  } catch {
    // Not written yet, or not where this version of Claude Code keeps it.
  }
  return null;
}

function latestRun(jsonl: string): ClaudeSubagentRun | null {
  const lines = jsonl.split('\n');
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const row = parsedRow(lines[index]!);
    if (row?.['type'] !== 'assistant') continue;
    const model = replyModel(row['message']);
    if (model === null) continue;
    return { model, effort: stringOrNull(row['perTurnEffort']) ?? stringOrNull(row['effort']) };
  }
  return null;
}

/** `null` for a line that is not a whole JSON record, such as one still being written. */
function parsedRow(line: string) {
  try {
    const row: unknown = JSON.parse(line);
    return isRecord(row) ? row : null;
  } catch {
    return null;
  }
}
