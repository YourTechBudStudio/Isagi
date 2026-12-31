/**
 * Background sub-agents and shells after their launching tool call returns. Pure, apart from the readers the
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
 *
 * A sub-agent's latest reply frame names its model; its own transcript supplies the effort, and the model until a
 * reply arrives. The transcript is read again whenever a frame concerns the sub-agent, since Claude may write a reply
 * there after sending its frame, and a resumed agent can run on something else.
 */
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';

import {
  beginWork,
  buildShellSpawn,
  isWorking,
  resumeWork,
  type JobStretches,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type SpawnRecord,
} from '../../drivers/sdk/index.js';
import {
  asString,
  bashBackgroundTaskIdFromResult,
  blocksOf,
  blockText,
  isAsyncAgentLaunchText,
  isRecord,
  settledTaskStatus,
  type UnknownRecord,
} from './blocks.js';
import { replyModel, type ReadSubagentRun } from './subagent-run.js';
import { endClaudeTask, endNotifiedClaudeTask, updatedClaudeTaskEnd } from './task-end.js';
import type { TrackedToolCallMeta } from './transcript.js';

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

interface PendingForegroundShell {
  readonly taskId: string;
  readonly startedAt: number;
  readonly description: string | undefined;
}

export class ClaudeBackgroundWork {
  /** Shared live/restored tool-call metadata map from the worker, when available. */
  private readonly toolMeta: ReadonlyMap<string, TrackedToolCallMeta> | undefined;
  /** Each tool call's parent tool call (`null`: the main agent). */
  private readonly parentOf = new Map<string, string | null>();
  /** Fallback `Bash` `tool_use` metadata when no external `toolMeta` map is provided. */
  private readonly bashCallMeta = new Map<
    string,
    { readonly command: string | null; readonly description: string | null }
  >();
  /** Foreground `local_bash` tasks (`is_backgrounded: false`) awaiting either completion or promotion. */
  private readonly pendingShellBySpawn = new Map<string, PendingForegroundShell>();

  private readonly readSubagentRun: ReadSubagentRun;

  constructor(
    toolMeta?: ReadonlyMap<string, TrackedToolCallMeta>,
    readSubagentRun: ReadSubagentRun = () => null,
  ) {
    this.toolMeta = toolMeta;
    this.readSubagentRun = readSubagentRun;
  }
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
  /** The model of each sub-agent's latest reply frame since it last started work. */
  private readonly liveModelBySpawn = new Map<string, string>();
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
    const toolUseId = spawn.toolUseId ?? existing.toolUseId;
    const merged: SpawnRecord = {
      ...existing,
      ...spawn,
      title,
      subtitle,
      parentToolUseId: spawn.parentToolUseId ?? existing.parentToolUseId,
      status: existing.status !== 'running' ? existing.status : spawn.status,
      stretches: existing.stretches,
      ...(toolUseId !== undefined ? { toolUseId } : {}),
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

  /** Seeds `parentOf` from stored history (on attach or rewind). */
  hydrateParents(entries: ReadonlyArray<LiveSdkEntry>): void {
    for (const entry of entries) {
      if (entry._tag !== 'toolCall') continue;
      if (!this.parentOf.has(entry.toolUseId)) {
        this.parentOf.set(entry.toolUseId, entry.parentToolUseId);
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
    // Partial messages arrive per token and settle nothing, so they must not cost a transcript read.
    if (frame.type !== 'assistant' && frame.type !== 'user' && frame.type !== 'system') return [];
    const events = this.observeFrame(frame, readOutputTail, nowMs);
    const runs = this.observeSubagentRuns(frame as unknown as UnknownRecord);
    // A run's record already holds the frame's other changes to that spawn, so it stands for both.
    const settled = new Set(runs.map((event) => event._tag === 'SpawnUpserted' && event.spawn.id));
    return [
      ...events.filter((event) => event._tag !== 'SpawnUpserted' || !settled.has(event.spawn.id)),
      ...runs,
    ];
  }

  private observeFrame(
    frame: SDKMessage,
    readOutputTail: ReadOutputTail,
    nowMs: number,
  ): ReadonlyArray<LiveSdkEvent> {
    const raw = frame as unknown as UnknownRecord;
    if (frame.type === 'assistant') {
      const parentToolUseId = frame.parent_tool_use_id ?? null;
      this.observeToolCalls(frame.message.content, parentToolUseId);
      return [];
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
        // What it ran on before says nothing about the replies to come.
        if (needsRevival) this.liveModelBySpawn.delete(canonicalSpawnId);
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
      const parentToolUseId = this.parentOf.get(canonicalSpawnId) ?? null;
      if (kind === 'shell') {
        if (raw['is_backgrounded'] === false) {
          this.pendingShellBySpawn.set(canonicalSpawnId, {
            taskId,
            startedAt: nowMs,
            description: asString(raw['description']),
          });
          return [];
        }
        const spawn = this.promoteShellSpawn(canonicalSpawnId, taskId, {
          startedAt: nowMs,
          description: asString(raw['description']),
        });
        return [{ _tag: 'SpawnUpserted', spawn }];
      }
      const subtitle = asString(raw['subagent_type']) ?? null;
      const prompt = asString(raw['prompt']);
      const spawn: SpawnRecord = {
        id: canonicalSpawnId,
        kind,
        title: asString(raw['description']) ?? 'Sub-agent',
        subtitle,
        status: 'running',
        parentToolUseId,
        toolUseId: canonicalSpawnId,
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
      const patch = isRecord(raw['patch']) ? raw['patch'] : undefined;
      if (patch?.['is_backgrounded'] === true) {
        const spawnId = this.toolUseOfTask.get(frame.task_id);
        if (spawnId !== undefined && !this.spawns.has(spawnId)) {
          const pending = this.pendingShellBySpawn.get(spawnId);
          if (pending !== undefined) {
            const spawn = this.promoteShellSpawn(spawnId, frame.task_id, {
              startedAt: pending.startedAt,
              description: asString(patch['description']) ?? pending.description,
            });
            return [{ _tag: 'SpawnUpserted', spawn }];
          }
        }
      }
      return [];
    }

    if (frame.subtype === 'task_notification') {
      const taskId = asString(raw['task_id']);
      const toolUseId =
        (taskId === undefined ? undefined : this.toolUseOfTask.get(taskId)) ??
        asString(raw['tool_use_id']);
      const existing = toolUseId === undefined ? undefined : this.spawns.get(toolUseId);
      if (existing === undefined) {
        if (toolUseId !== undefined) this.pendingShellBySpawn.delete(toolUseId);
        return [];
      }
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
      if (this.toolMeta === undefined && block['name'] === 'Bash') {
        this.bashCallMeta.set(id, {
          command: asString(input['command']) ?? null,
          description: asString(input['description']) ?? null,
        });
      }
      const path = asString(input['file_path']);
      const shell = path === undefined ? undefined : this.shellByOutputPath.get(path);
      if (block['name'] === 'Read' && shell !== undefined) this.shellByRead.set(id, shell);
    }
  }

  /**
   * Settles the model and effort of each sub-agent `raw` concerns. The transcript may lag the frames, so a reply's
   * frame names the model and the transcript supplies the effort only once it agrees; until then an effort
   * belonging to another model is dropped.
   */
  private observeSubagentRuns(raw: UnknownRecord): ReadonlyArray<LiveSdkEvent> {
    const message = isRecord(raw['message']) ? raw['message'] : {};
    const parentToolUseId = asString(raw['parent_tool_use_id']);
    if (raw['type'] === 'assistant' && parentToolUseId !== undefined) {
      const model = replyModel(message);
      if (model !== null) this.liveModelBySpawn.set(parentToolUseId, model);
    }
    const spawnIds = new Set([
      parentToolUseId,
      this.toolUseOfTask.get(asString(raw['task_id']) ?? ''),
      ...blocksOf(message['content']).map((block) => asString(block['tool_use_id'])),
    ]);
    return [...spawnIds].flatMap((spawnId): ReadonlyArray<LiveSdkEvent> => {
      const existing = spawnId === undefined ? undefined : this.spawns.get(spawnId);
      if (existing?.kind !== 'subagent') return [];
      const agentId = this.taskIdBySpawnId.get(existing.id);
      const run = agentId === undefined ? null : this.readSubagentRun(agentId);
      const model = this.liveModelBySpawn.get(existing.id) ?? run?.model ?? existing.model;
      const known = existing.model === model ? (existing.effort ?? null) : null;
      const effort = run !== null && run.model === model ? run.effort : known;
      if (existing.model === model && (existing.effort ?? null) === effort) return [];
      const updated: SpawnRecord = { ...existing, model, effort: effort ?? undefined };
      this.spawns.set(existing.id, updated);
      return [{ _tag: 'SpawnUpserted', spawn: updated }];
    });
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
        this.recordShellOutputPath(toolUseId, block, structured);
        continue;
      }
      if (tracked === undefined) {
        const isPendingShell = this.pendingShellBySpawn.has(toolUseId);
        if (isPendingShell || this.isBashToolCall(toolUseId)) {
          const bgTaskId = bashBackgroundTaskIdFromResult(blockText(block), structured);
          if (bgTaskId !== undefined) {
            const spawn = this.promoteShellSpawn(toolUseId, bgTaskId, { startedAt: nowMs });
            this.recordShellOutputPath(toolUseId, block, structured);
            events.push({ _tag: 'SpawnUpserted', spawn });
            continue;
          }
          if (isPendingShell) {
            this.pendingShellBySpawn.delete(toolUseId);
            continue;
          }
        }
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
        if (
          resolvedModel !== undefined &&
          !this.liveModelBySpawn.has(toolUseId) &&
          updated.model !== resolvedModel
        ) {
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

  private isBashToolCall(toolUseId: string): boolean {
    const shared = this.toolMeta?.get(toolUseId);
    if (shared !== undefined) return shared.name === 'Bash';
    return this.bashCallMeta.has(toolUseId);
  }

  private resolveBashMeta(
    toolUseId: string,
  ): { readonly command: string | null; readonly description: string | null } | undefined {
    const shared = this.toolMeta?.get(toolUseId);
    if (shared?.name === 'Bash') {
      return {
        command: asString(shared.rawInput['command']) ?? null,
        description: asString(shared.rawInput['description']) ?? null,
      };
    }
    return this.bashCallMeta.get(toolUseId);
  }

  private promoteShellSpawn(
    spawnId: string,
    taskId: string | undefined,
    opts: { readonly startedAt: number; readonly description?: string | undefined },
  ): SpawnRecord {
    if (taskId !== undefined) {
      if (!this.toolUseOfTask.has(taskId)) this.toolUseOfTask.set(taskId, spawnId);
      this.taskIdBySpawnId.set(spawnId, taskId);
      this.endTimeByTask.delete(taskId);
    }
    const pending = this.pendingShellBySpawn.get(spawnId);
    this.pendingShellBySpawn.delete(spawnId);
    const bashMeta = this.resolveBashMeta(spawnId);
    const spawn = buildShellSpawn({
      id: spawnId,
      command: bashMeta?.command ?? null,
      title: bashMeta?.description ?? opts.description ?? pending?.description,
      parentToolUseId: this.parentOf.get(spawnId) ?? null,
      toolUseId: spawnId,
      status: 'running',
      stretches: beginWork(pending?.startedAt ?? opts.startedAt),
      canStop: true,
    });
    this.spawns.set(spawnId, spawn);
    return spawn;
  }

  private recordShellOutputPath(
    toolUseId: string,
    block: UnknownRecord,
    structured: UnknownRecord | undefined,
  ): void {
    const path =
      asString(structured?.['backgroundOutputPath']) ??
      outputPathInText.exec(blockText(block))?.[1];
    if (path !== undefined) this.shellByOutputPath.set(path, toolUseId);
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
