/**
 * Claude Code's task-list tools (`TodoWrite`, `TaskCreate`, `TaskUpdate`) projected into typed
 * `checklist` entries so the Chat UI docks one uniform checklist above the composer for every
 * harness without cluttering the tool odometer.
 */
import {
  normalizeChecklistStepState,
  type ChecklistStep,
  type ChecklistStepState,
  type LiveSdkEntry,
} from '../../drivers/sdk/index.js';
import { isRecord, stringField } from './blocks.js';

interface TrackedTask {
  id: string;
  title: string;
  status: ChecklistStepState;
}

const normalizeTaskId = (raw: unknown): string | null => {
  if (typeof raw === 'number' && Number.isFinite(raw)) return String(raw);
  if (typeof raw === 'string') {
    const cleaned = raw.trim().replace(/^#/, '');
    return cleaned.length > 0 ? cleaned : null;
  }
  return null;
};

const titleOf = (record: Readonly<Record<string, unknown>>): string | null => {
  const value =
    stringField(record, 'subject') ??
    stringField(record, 'title') ??
    stringField(record, 'content');
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
};

const toChecklistEntry = (
  tasks: readonly TrackedTask[],
): Extract<LiveSdkEntry, { readonly _tag: 'checklist' }> => ({
  _tag: 'checklist',
  parentToolUseId: null,
  steps: tasks.map((task): ChecklistStep => ({ state: task.status, title: task.title })),
});

export const isClaudeTaskTool = (name: string): boolean =>
  name === 'TodoWrite' || name === 'TaskCreate' || name === 'TaskUpdate';

export interface ClaudeTaskTracker {
  /**
   * Intercepts main-thread `TodoWrite` / `TaskCreate` / `TaskUpdate` calls. Returns `null` when
   * the tool is not a main-thread task tool; returns an array of emitted `checklist` entries
   * (possibly empty) when intercepted and suppressed from `toolCall`.
   */
  readonly onToolUse: (
    toolUseId: string,
    name: string,
    rawInput: Readonly<Record<string, unknown>>,
    parentToolUseId: string | null,
  ) => ReadonlyArray<Extract<LiveSdkEntry, { readonly _tag: 'checklist' }>> | null;
  /** Returns `true` if the matching `tool_result` belongs to an intercepted task tool call. */
  readonly onToolResult: (toolUseId: string, resultText: string) => boolean;
}

/** Per-session tracker shared across live frames (or one stored-history replay). */
export function makeClaudeTaskTracker(): ClaudeTaskTracker {
  const tasks: TrackedTask[] = [];
  const suppressed = new Set<string>();
  const createdByToolUse = new Map<string, TrackedTask>();
  let nextId = 1;

  return {
    onToolUse(toolUseId, name, rawInput, parentToolUseId) {
      if (parentToolUseId !== null || !isClaudeTaskTool(name)) return null;
      suppressed.add(toolUseId);

      if (name === 'TodoWrite') {
        const list = rawInput['todos'];
        if (!Array.isArray(list)) return [];
        tasks.length = 0;
        for (const item of list) {
          if (!isRecord(item)) continue;
          const title = titleOf(item);
          if (title === null) continue;
          const id = normalizeTaskId(item['id']) ?? String(nextId++);
          tasks.push({
            id,
            title,
            status: normalizeChecklistStepState(stringField(item, 'status')),
          });
        }
        return tasks.length === 0 ? [] : [toChecklistEntry(tasks)];
      }

      if (name === 'TaskCreate') {
        const title = titleOf(rawInput);
        if (title === null) return [];
        const created: TrackedTask = {
          id: String(nextId++),
          title,
          status: normalizeChecklistStepState(stringField(rawInput, 'status')),
        };
        tasks.push(created);
        createdByToolUse.set(toolUseId, created);
        return [toChecklistEntry(tasks)];
      }

      // TaskUpdate
      const id = normalizeTaskId(rawInput['taskId'] ?? rawInput['id']);
      if (id === null) return [];
      const index = tasks.findIndex((task) => task.id === id);
      const rawStatus = stringField(rawInput, 'status')?.trim().toLowerCase();
      if (rawStatus === 'deleted') {
        if (index >= 0) tasks.splice(index, 1);
      } else if (index >= 0) {
        const current = tasks[index]!;
        const nextTitle = titleOf(rawInput);
        if (nextTitle !== null) current.title = nextTitle;
        if (rawStatus !== undefined) current.status = normalizeChecklistStepState(rawStatus);
      } else {
        const nextTitle = titleOf(rawInput);
        if (nextTitle !== null) {
          tasks.push({ id, title: nextTitle, status: normalizeChecklistStepState(rawStatus) });
        }
      }
      return tasks.length === 0 ? [] : [toChecklistEntry(tasks)];
    },

    onToolResult(toolUseId, resultText) {
      if (!suppressed.has(toolUseId)) return false;
      const created = createdByToolUse.get(toolUseId);
      if (created !== undefined) {
        createdByToolUse.delete(toolUseId);
        // Claude's TaskCreate returns e.g. `Task #3 created successfully: ...`; align our local id.
        const match = /Task\s+#(\w+)/i.exec(resultText);
        if (match?.[1] !== undefined) {
          created.id = match[1];
          const numeric = Number(match[1]);
          if (Number.isInteger(numeric) && numeric >= nextId) nextId = numeric + 1;
        }
      }
      return true;
    },
  };
}
