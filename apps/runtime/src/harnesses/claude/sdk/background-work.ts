/**
 * Background sub-agents and shells after their launching tool call returns. Pure, apart from the output reader the
 * caller passes in.
 *
 * A backgrounded `Agent` or `Bash` call answers at once ("Async agent launched", "Command running in background"), so
 * its tool result says nothing about the work. The work's own lifecycle arrives as `task_*` frames:
 *
 * - A background agent's `task_notification` fires each time it stops with nothing of its own left to wait on, and
 *   also when it stops while its own background children (a shell, a monitor) are still live: that interim
 *   notification says `completed` too. The spawn stays `running` while any live background task descends from it.
 * - A background shell writes to an output file that Claude reads with `Read`, and its notification names that file
 *   and the exit code. Those reads and the final file content become the spawn's `outputTail` (bounded by
 *   `LiveSdkSession`).
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  beginWork,
  isWorking,
  resumeWork,
  type JobStretches,
  type LiveSdkEvent,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import {
  asString,
  blocksOf,
  blockText,
  isAsyncAgentLaunchText,
  isRecord,
  settledTaskStatus,
  type UnknownRecord,
} from './blocks.js';
import { endClaudeTask, endNotifiedClaudeTask, updatedClaudeTaskEnd } from './task-end.js';

/** Maps Claude Code's `task_type` onto Isagi's background task kind, or `null` when unrecognized. */
export function claudeTaskKind(
  taskType: string | undefined,
): 'shell' | 'subagent' | 'workflow' | null {
  if (taskType === 'local_bash' || taskType === 'shell') return 'shell';
  if (
    taskType === 'local_agent' ||
    taskType === 'remote_agent' ||
    taskType === 'in_process_teammate'
  ) {
    return 'subagent';
  }
  if (taskType === 'local_workflow' || taskType === 'workflow') return 'workflow';
  return null;
}

/** Reads the bounded tail of a background task's output file; `null` when it cannot be read. */
export type ReadOutputTail = (path: string) => string | null;

const outputPathInText = /Output is being written to: (\S+\.output)/;

/** `Read`'s rendered text without its `N\t` line-number gutter. */
const withoutLineNumbers = (text: string) => text.replace(/^\s*\d+\t/gm, '');

export class ClaudeBackgroundWork {
  /** Each tool call's parent tool call (`null`: the main agent). */
  private readonly parentOf = new Map<string, string | null>();
  /** Each background task's launching tool call. */
  private readonly toolUseOfTask = new Map<string, string>();
  /** Each tracked non-workflow spawn's background task ID (for stop requests). */
  private readonly taskIdBySpawnId = new Map<string, string>();
  /** The live background tasks, replaced by each `background_tasks_changed`. */
  private live: ReadonlySet<string> = new Set();
  /** The latest record of each sub-agent and background-shell spawn. */
  private readonly spawns = new Map<string, SpawnRecord>();
  /** Each background task's end as Claude recorded it, which comes before the notification of it. */
  private readonly endTimeByTask = new Map<string, number>();
  /** When each paused sub-agent was last known to be working: its newest interim notification. */
  private readonly lastSeenAtBySpawn = new Map<string, number>();
  /** A background shell's output file, to its spawn. */
  private readonly shellByOutputPath = new Map<string, string>();
  /** A `Read` of a background shell's output file, to that shell's spawn. */
  private readonly shellByRead = new Map<string, string>();

  /** Records the latest state of a sub-agent or background-shell spawn the session emitted, merging safely with any prior `task_started` state. */
  register(spawn: SpawnRecord): void {
    if (spawn.kind !== 'subagent' && spawn.kind !== 'shell') return;
    const existing = this.spawns.get(spawn.id);
    if (existing === undefined) {
      this.spawns.set(spawn.id, spawn);
      return;
    }
    const defaultTitle = spawn.kind === 'shell' ? 'Background shell' : 'Sub-agent';
    const title =
      spawn.title && spawn.title !== defaultTitle ? spawn.title : existing.title || spawn.title;
    const subtitle = spawn.subtitle ?? existing.subtitle;
    const model = spawn.model ?? existing.model;
    const effort = spawn.effort ?? existing.effort;
    const prompt = spawn.prompt ?? existing.prompt;
    const command = spawn.command ?? existing.command;
    const outputTail = spawn.outputTail ?? existing.outputTail;
    const entries = spawn.entries ?? existing.entries;
    const merged: SpawnRecord = {
      ...existing,
      ...spawn,
      title,
      subtitle,
      parentToolUseId: spawn.parentToolUseId ?? existing.parentToolUseId,
      status: existing.status !== 'running' ? existing.status : spawn.status,
      stretches: existing.stretches,
      ...(model !== undefined && model !== null ? { model } : {}),
      ...(effort !== undefined && effort !== null ? { effort } : {}),
      ...(prompt !== undefined && prompt !== null ? { prompt } : {}),
      ...(command !== undefined && command !== null ? { command } : {}),
      ...(outputTail !== undefined ? { outputTail } : {}),
      ...(entries !== undefined ? { entries } : {}),
    };
    this.spawns.set(spawn.id, merged);
  }

  /** Seeds `taskId <-> spawnId` bindings from stored history (on attach or rewind). */
  hydrateTaskBindings(spawnIdByTaskId: ReadonlyMap<string, string>): void {
    for (const [taskId, spawnId] of spawnIdByTaskId) {
      if (!this.toolUseOfTask.has(taskId)) {
        this.toolUseOfTask.set(taskId, spawnId);
      }
      if (!this.taskIdBySpawnId.has(spawnId)) {
        this.taskIdBySpawnId.set(spawnId, taskId);
      }
    }
  }

  /** Returns the Claude task ID for a tracked sub-agent or background-shell spawn, if known. */
  taskIdForSpawn(spawnId: string): string | null {
    return this.taskIdBySpawnId.get(spawnId) ?? null;
  }

  /** The non-workflow spawn events to emit for `frame`. */
  onFrame(
    frame: SDKMessage,
    readOutputTail: ReadOutputTail,
    nowMs = Date.now(),
  ): ReadonlyArray<LiveSdkEvent> {
    const raw = frame as unknown as UnknownRecord;
    if (frame.type === 'assistant') {
      const parentToolUseId = frame.parent_tool_use_id ?? null;
      this.observeToolCalls(frame.message.content, parentToolUseId);
      return this.observeSubagentModel(parentToolUseId, frame.message);
    }
    if (frame.type === 'user') {
      return this.observeToolResults(raw, nowMs);
    }
    if (frame.type !== 'system') return [];

    if (frame.subtype === 'task_started') {
      const taskId = asString(raw['task_id']);
      const toolUseId = asString(raw['tool_use_id']);
      const canonicalSpawnId =
        (taskId === undefined ? undefined : this.toolUseOfTask.get(taskId)) ?? toolUseId;
      if (
        taskId !== undefined &&
        canonicalSpawnId !== undefined &&
        !this.toolUseOfTask.has(taskId)
      ) {
        this.toolUseOfTask.set(taskId, canonicalSpawnId);
      }
      const taskKind = claudeTaskKind(asString(raw['task_type']));
      const isTracked = taskKind === 'shell' || taskKind === 'subagent';
      if (!isTracked || taskId === undefined || canonicalSpawnId === undefined) return [];
      this.taskIdBySpawnId.set(canonicalSpawnId, taskId);
      this.endTimeByTask.delete(taskId);
      const existing = this.spawns.get(canonicalSpawnId);
      if (existing !== undefined) {
        const taskSubtitle =
          existing.kind === 'subagent' ? asString(raw['subagent_type']) : undefined;
        const taskPrompt = asString(raw['prompt']);
        const nextSubtitle = existing.subtitle ?? taskSubtitle ?? null;
        const nextPrompt =
          existing.prompt !== undefined && existing.prompt !== null ? existing.prompt : taskPrompt;
        const needsRevival = existing.status !== 'running' || !isWorking(existing.stretches);
        const changed =
          needsRevival || nextSubtitle !== existing.subtitle || nextPrompt !== existing.prompt;
        if (!changed) return [];
        const updated: SpawnRecord = {
          ...existing,
          status: 'running',
          stretches: resumeWork(existing.stretches, nowMs),
          subtitle: nextSubtitle,
          ...(nextPrompt !== undefined ? { prompt: nextPrompt } : {}),
        };
        this.spawns.set(canonicalSpawnId, updated);
        return [{ _tag: 'SpawnUpserted', spawn: updated }];
      }
      const kind = taskKind;
      const subtitle = kind === 'subagent' ? (asString(raw['subagent_type']) ?? null) : null;
      const prompt = asString(raw['prompt']);
      const spawn: SpawnRecord = {
        id: canonicalSpawnId,
        kind,
        title:
          asString(raw['description']) ?? (kind === 'shell' ? 'Background shell' : 'Sub-agent'),
        subtitle,
        status: 'running',
        parentToolUseId: null,
        stretches: beginWork(nowMs),
        canReply: false,
        canStop: true,
        ...(prompt !== undefined ? { prompt } : {}),
      };
      this.spawns.set(canonicalSpawnId, spawn);
      return [{ _tag: 'SpawnUpserted', spawn }];
    }

    if (frame.subtype === 'background_tasks_changed') {
      this.live = new Set(frame.tasks.map((task) => task.task_id));
      return [];
    }

    if (frame.subtype === 'task_updated') {
      const endTime = updatedClaudeTaskEnd(raw);
      if (endTime === null) this.endTimeByTask.delete(frame.task_id);
      else if (endTime !== undefined) this.endTimeByTask.set(frame.task_id, endTime);
      return [];
    }

    if (frame.subtype === 'task_notification') {
      const taskId = asString(raw['task_id']);
      const toolUseId =
        (taskId === undefined ? undefined : this.toolUseOfTask.get(taskId)) ??
        asString(raw['tool_use_id']);
      const existing = toolUseId === undefined ? undefined : this.spawns.get(toolUseId);
      if (existing === undefined) return [];
      const endTime = taskId === undefined ? undefined : this.endTimeByTask.get(taskId);
      if (taskId !== undefined) this.endTimeByTask.delete(taskId);
      const stretches = endNotifiedClaudeTask(existing.stretches, raw, {
        endTime,
        lastSeenAt: this.lastSeenAtBySpawn.get(existing.id),
        heardAt: nowMs,
      });

      const summary = asString(raw['summary']);
      if (existing.kind === 'shell') {
        return [
          {
            _tag: 'SpawnUpserted',
            spawn: this.finishedShell(existing, raw, readOutputTail, stretches),
          },
        ];
      }
      const status = settledTaskStatus(raw['status'], summary);
      if (status === 'completed' && this.hasLiveDescendant(existing.id)) {
        // An interim stop: the agent waits on its own background work and resumes when that reports.
        this.lastSeenAtBySpawn.set(existing.id, nowMs);
        return [];
      }
      const updated: SpawnRecord = {
        ...existing,
        status,
        stretches,
      };
      this.lastSeenAtBySpawn.delete(existing.id);
      this.spawns.set(existing.id, updated);
      return [{ _tag: 'SpawnUpserted', spawn: updated }];
    }

    return [];
  }

  private observeToolCalls(content: unknown, parentToolUseId: string | null) {
    for (const block of blocksOf(content)) {
      const id = asString(block['id']);
      if (block['type'] !== 'tool_use' || id === undefined) continue;
      this.parentOf.set(id, parentToolUseId);
      const input = isRecord(block['input']) ? block['input'] : {};
      const path = asString(input['file_path']);
      const shell = path === undefined ? undefined : this.shellByOutputPath.get(path);
      if (block['name'] === 'Read' && shell !== undefined) this.shellByRead.set(id, shell);
    }
  }

  private observeSubagentModel(
    parentToolUseId: string | null,
    message: unknown,
  ): ReadonlyArray<LiveSdkEvent> {
    if (parentToolUseId === null || !isRecord(message)) return [];
    const existing = this.spawns.get(parentToolUseId);
    if (existing === undefined || existing.kind !== 'subagent') return [];
    const model = asString(message['model']);
    if (model === undefined || existing.model === model) return [];
    const updated: SpawnRecord = { ...existing, model };
    this.spawns.set(parentToolUseId, updated);
    return [{ _tag: 'SpawnUpserted', spawn: updated }];
  }

  private observeToolResults(raw: UnknownRecord, nowMs: number): ReadonlyArray<LiveSdkEvent> {
    const message = isRecord(raw['message']) ? raw['message'] : {};
    const results = blocksOf(message['content']).filter((block) => block['type'] === 'tool_result');
    // `tool_use_result` describes the frame's result only when the frame carries exactly one.
    const structured =
      results.length === 1 && isRecord(raw['tool_use_result']) ? raw['tool_use_result'] : undefined;
    const events: LiveSdkEvent[] = [];
    for (const block of results) {
      const toolUseId = asString(block['tool_use_id']);
      if (toolUseId === undefined) continue;
      const tracked = this.spawns.get(toolUseId);
      if (tracked?.kind === 'shell') {
        const path =
          asString(structured?.['backgroundOutputPath']) ??
          outputPathInText.exec(blockText(block))?.[1];
        if (path !== undefined) this.shellByOutputPath.set(path, toolUseId);
        continue;
      }
      if (tracked?.kind === 'subagent') {
        const text = blockText(block);
        const agentId = asString(structured?.['agentId']);
        if (agentId !== undefined && !this.toolUseOfTask.has(agentId)) {
          this.toolUseOfTask.set(agentId, toolUseId);
          this.taskIdBySpawnId.set(toolUseId, agentId);
        }
        const resolvedModel = asString(structured?.['resolvedModel']);
        const resultPrompt = asString(structured?.['prompt']);
        const isAsyncLaunch =
          structured?.['status'] === 'async_launched' ||
          structured?.['isAsync'] === true ||
          structured?.['resumedAgentId'] !== undefined ||
          structured?.['revivedAgentId'] !== undefined ||
          isAsyncAgentLaunchText(text);

        let updated = tracked;
        if (resolvedModel !== undefined && updated.model !== resolvedModel) {
          updated = { ...updated, model: resolvedModel };
        }
        if (
          resultPrompt !== undefined &&
          (updated.prompt === undefined || updated.prompt === null)
        ) {
          updated = { ...updated, prompt: resultPrompt };
        }
        if (!isAsyncLaunch && updated.status === 'running') {
          const isError =
            block['is_error'] === true ||
            structured?.['status'] === 'error' ||
            structured?.['status'] === 'failed';
          updated = {
            ...updated,
            status: isError ? 'failed' : 'completed',
            stretches: endClaudeTask(updated.stretches, {
              endTime: this.endTimeByTask.get(this.taskIdBySpawnId.get(toolUseId) ?? ''),
              durationMs: null,
              heardAt: nowMs,
              lastSeenAt: this.lastSeenAtBySpawn.get(toolUseId),
            }),
          };
        }
        if (updated !== tracked) {
          this.spawns.set(toolUseId, updated);
          events.push({ _tag: 'SpawnUpserted', spawn: updated });
        }
        continue;
      }
      const shellId = this.shellByRead.get(toolUseId);
      if (shellId === undefined) continue;
      this.shellByRead.delete(toolUseId);
      const shell = this.spawns.get(shellId);
      if (shell === undefined || block['is_error'] === true) continue;
      const file = isRecord(structured?.['file']) ? structured['file'] : undefined;
      const content = asString(file?.['content']) ?? withoutLineNumbers(blockText(block));
      const spawn: SpawnRecord = { ...shell, outputTail: content };
      this.spawns.set(shellId, spawn);
      events.push({ _tag: 'SpawnUpserted', spawn });
    }
    return events;
  }

  /** True when a live background task was launched, at any depth, from inside `spawnId`. */
  private hasLiveDescendant(spawnId: string): boolean {
    for (const taskId of this.live) {
      const seen = new Set<string>();
      let call = this.toolUseOfTask.get(taskId);
      let ancestor = call === undefined ? undefined : this.parentOf.get(call);
      while (ancestor !== undefined && ancestor !== null && !seen.has(ancestor)) {
        if (ancestor === spawnId) return true;
        seen.add(ancestor);
        call = ancestor;
        ancestor = this.parentOf.get(call);
      }
    }
    return false;
  }

  private finishedShell(
    existing: SpawnRecord,
    raw: UnknownRecord,
    readOutputTail: ReadOutputTail,
    stretches: JobStretches,
  ): SpawnRecord {
    const outputFile = asString(raw['output_file']);
    const tail =
      (outputFile === undefined ? null : readOutputTail(outputFile)) ?? existing.outputTail ?? '';
    const status = settledTaskStatus(raw['status'], asString(raw['summary']), tail);
    const spawn: SpawnRecord = {
      ...existing,
      status,
      stretches,
      outputTail: tail,
    };
    this.spawns.set(existing.id, spawn);
    return spawn;
  }
}
