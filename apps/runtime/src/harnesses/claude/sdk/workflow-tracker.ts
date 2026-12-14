/**
 * Claude dynamic workflow state machine (`program-design.md` §4.3).
 *
 * Indexes active workflow runs strictly by `taskId` (`task_started.task_id` === `tool_use_result.taskId`)
 * and `toolUseId` (`task_started.tool_use_id` === `Workflow` `tool_use.id`), never by `task_*.run_id`.
 * Defensively parses untyped `workflow_progress` / `workflow_agent_tool_calls` frames, supports
 * post-completion `<claudeProjectDir>/<sessionId>/workflows/<runId>.json` + `journal.jsonl` restoration,
 * and provides path-traversal-validated 1-click `agent-<agentId>.jsonl` drill-down with flush-lag retry.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect } from 'effect';

import type {
  DynamicWorkflowState,
  LiveSdkEntry,
  SpawnRecord,
  SpawnStatus,
  WorkflowAgentRecord,
  WorkflowPhaseRecord,
  WorkflowViewTab,
} from '../../drivers/sdk/index.js';
import { nativeClaudeTranscriptPath } from '../conversation.js';
import { storedMessageEntries } from './transcript.js';

function resolveClaudeSessionProjectDir(
  sessionId: string,
  cwd: string,
  environment?: NodeJS.ProcessEnv,
): { readonly projectDir: string; readonly sessionJsonlPath: string } {
  const home = environment?.HOME || homedir();
  const claudeDirectory = environment?.CLAUDE_CONFIG_DIR || join(home, '.claude');
  const directJsonl = nativeClaudeTranscriptPath({
    claudeDirectory,
    cwd,
    harnessSessionId: sessionId,
  });
  if (existsSync(directJsonl)) {
    return { projectDir: dirname(directJsonl), sessionJsonlPath: directJsonl };
  }
  const directProjectDir = dirname(directJsonl);
  if (existsSync(join(directProjectDir, sessionId, 'workflows'))) {
    return { projectDir: directProjectDir, sessionJsonlPath: directJsonl };
  }
  // Fallback scan across `<claudeDirectory>/projects/*` (matches `discoverNativeTranscriptPaths` in conversation.ts)
  const projectsRoot = join(claudeDirectory, 'projects');
  if (existsSync(projectsRoot)) {
    try {
      for (const entry of readdirSync(projectsRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const candidateDir = join(projectsRoot, entry.name);
        const candidateJsonl = join(candidateDir, `${sessionId}.jsonl`);
        if (existsSync(candidateJsonl) || existsSync(join(candidateDir, sessionId, 'workflows'))) {
          return { projectDir: candidateDir, sessionJsonlPath: candidateJsonl };
        }
      }
    } catch {
      // ignore unreadable projects directory
    }
  }
  return { projectDir: directProjectDir, sessionJsonlPath: directJsonl };
}

function isSafePathSegment(value: string): boolean {
  return VALID_AGENT_ID.test(value);
}

function sanitizeTranscriptDir(value: string | null): string | null {
  if (!value) return null;
  if (value.split(/[\\/]/).includes('..')) return null;
  return value;
}

type UnknownRecord = Readonly<Record<string, unknown>>;

const VALID_AGENT_ID = /^[A-Za-z0-9_-]+$/;
const FLUSH_LAG_WINDOW_MS = 500;
const FLUSH_LAG_RETRY_MS = 200;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function mapAgentState(
  rawState: unknown,
  startedAt: number | null,
): 'queued' | 'running' | 'completed' | 'failed' {
  switch (rawState) {
    case 'done':
    case 'completed':
      return 'completed';
    case 'error':
    case 'failed':
      return 'failed';
    case 'start':
    case 'progress':
    case 'running':
      return startedAt !== null ? 'running' : 'queued';
    case 'queued':
    case 'pending':
      return 'queued';
    default:
      return startedAt !== null ? 'running' : 'queued';
  }
}

function mapWorkflowStatus(raw: unknown): SpawnStatus {
  switch (raw) {
    case 'completed':
    case 'done':
      return 'completed';
    case 'stopped':
    case 'cancelled':
      return 'stopped';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

function parsePhases(raw: unknown): readonly WorkflowPhaseRecord[] {
  if (!Array.isArray(raw)) return [];
  const phases: WorkflowPhaseRecord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) continue;
    const index = asNumber(item['index']) ?? i;
    const title = asString(item['title']) ?? asString(item['name']) ?? `Phase ${index + 1}`;
    const kind = asString(item['kind']);
    phases.push({ index, title, kind });
  }
  return phases;
}

function parseAgents(
  raw: unknown,
  transcriptDir: string | null,
  existingAgents: readonly WorkflowAgentRecord[] = [],
): readonly WorkflowAgentRecord[] {
  if (!Array.isArray(raw)) return existingAgents;
  const existingByIndex = new Map(existingAgents.map((a) => [a.index, a]));
  const agents: WorkflowAgentRecord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) continue;
    const index = asNumber(item['index']) ?? i;
    const prev = existingByIndex.get(index);
    const agentId = asString(item['agentId']) ?? asString(item['agent_id']) ?? prev?.agentId ?? null;
    const label = asString(item['label']) ?? asString(item['name']) ?? prev?.label ?? `Agent ${index + 1}`;
    const phaseIndex = asNumber(item['phaseIndex']) ?? asNumber(item['phase_index']) ?? prev?.phaseIndex ?? 0;
    const phaseTitle =
      asString(item['phaseTitle']) ?? asString(item['phase_title']) ?? prev?.phaseTitle ?? `Phase ${phaseIndex + 1}`;
    const model = asString(item['model']) ?? prev?.model ?? null;
    const queuedAt = asNumber(item['queuedAt']) ?? asNumber(item['queued_at']) ?? prev?.queuedAt ?? null;
    const startedAt = asNumber(item['startedAt']) ?? asNumber(item['started_at']) ?? prev?.startedAt ?? null;
    const lastProgressAt =
      asNumber(item['lastProgressAt']) ?? asNumber(item['last_progress_at']) ?? prev?.lastProgressAt ?? null;
    const durationMs =
      asNumber(item['durationMs']) ?? asNumber(item['duration_ms']) ?? prev?.durationMs ?? null;
    const explicitEndedAt = asNumber(item['endedAt']) ?? asNumber(item['ended_at']) ?? null;
    const endedAt =
      explicitEndedAt ??
      (startedAt !== null && durationMs !== null ? startedAt + durationMs : (prev?.endedAt ?? null));
    const state = mapAgentState(item['state'] ?? item['status'], startedAt);
    const tokens = asNumber(item['tokens']) ?? asNumber(item['totalTokens']) ?? prev?.tokens ?? null;
    const toolCalls =
      asNumber(item['toolCalls']) ?? asNumber(item['tool_calls']) ?? prev?.toolCalls ?? null;
    const promptPreview =
      asString(item['promptPreview']) ?? asString(item['prompt_preview']) ?? prev?.promptPreview ?? null;
    const resultPreview =
      asString(item['resultPreview']) ?? asString(item['result_preview']) ?? prev?.resultPreview ?? null;
    const error = asString(item['error']) ?? prev?.error ?? null;
    const canDrillDown = Boolean(transcriptDir && agentId && VALID_AGENT_ID.test(agentId));

    agents.push({
      index,
      agentId,
      label,
      phaseIndex,
      phaseTitle,
      model,
      state,
      queuedAt,
      startedAt,
      lastProgressAt,
      endedAt,
      durationMs,
      tokens,
      toolCalls,
      promptPreview,
      resultPreview,
      error,
      canDrillDown,
    });
  }
  return agents;
}

function readSafeTextFile(path: string | null): string | null {
  if (!path) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

interface TrackedWorkflowRun {
  spawnId: string;
  taskId: string | null;
  toolUseId: string | null;
  transcriptDir: string | null;
  scriptPath: string | null;
  state: DynamicWorkflowState;
}

export interface RestoredWorkflowMeta {
  readonly spawnId: string;
  readonly transcriptDir: string | null;
  readonly scriptPath: string | null;
}

export class ClaudeWorkflowTracker {
  private readonly bySpawnId = new Map<string, TrackedWorkflowRun>();
  private readonly byTaskId = new Map<string, TrackedWorkflowRun>();
  private readonly byToolUseId = new Map<string, TrackedWorkflowRun>();
  private readonly nonWorkflowTaskBySpawnId = new Map<string, string>();
  private readonly nonWorkflowSpawnByTaskId = new Map<string, SpawnRecord>();
  private readonly knownNonWorkflowSpawns = new Map<string, SpawnRecord>();

  constructor(
    initialSpawns: readonly SpawnRecord[] = [],
    restoredMeta: readonly RestoredWorkflowMeta[] = [],
  ) {
    const metaBySpawnId = new Map(restoredMeta.map((m) => [m.spawnId, m]));
    for (const spawn of initialSpawns) {
      if (spawn.kind !== 'workflow' || !spawn.workflow) continue;
      const meta = metaBySpawnId.get(spawn.id);
      const run: TrackedWorkflowRun = {
        spawnId: spawn.id,
        taskId: spawn.workflow.taskId,
        toolUseId: spawn.parentToolUseId ?? spawn.id,
        transcriptDir: meta?.transcriptDir ?? null,
        scriptPath: meta?.scriptPath ?? null,
        state: spawn.workflow,
      };
      this.register(run);
    }
  }

  private register(run: TrackedWorkflowRun): void {
    this.bySpawnId.set(run.spawnId, run);
    if (run.taskId) this.byTaskId.set(run.taskId, run);
    if (run.toolUseId) this.byToolUseId.set(run.toolUseId, run);
  }

  private find(taskId: string | null, toolUseId: string | null): TrackedWorkflowRun | undefined {
    if (taskId && this.byTaskId.has(taskId)) return this.byTaskId.get(taskId);
    if (toolUseId && this.byToolUseId.has(toolUseId)) return this.byToolUseId.get(toolUseId);
    return undefined;
  }

  taskIdForSpawn(spawnId: string): string | null {
    return (
      this.bySpawnId.get(spawnId)?.taskId ??
      this.nonWorkflowTaskBySpawnId.get(spawnId) ??
      null
    );
  }

  registerNonWorkflowSpawn(spawn: SpawnRecord): void {
    if (spawn.kind === 'subagent' || spawn.kind === 'shell') {
      this.knownNonWorkflowSpawns.set(spawn.id, spawn);
      const existingTaskId = this.nonWorkflowTaskBySpawnId.get(spawn.id);
      if (existingTaskId) {
        this.nonWorkflowSpawnByTaskId.set(existingTaskId, spawn);
      }
    }
  }

  /**
   * Handles a live Claude `SDKMessage`. Returns a `SpawnRecord` upsert or `DynamicWorkflowState`
   * update when the frame affects a tracked workflow.
   */
  onFrame(
    frame: SDKMessage,
    nowMs = Date.now(),
  ):
    | { readonly _tag: 'SpawnUpserted'; readonly spawn: SpawnRecord }
    | {
        readonly _tag: 'WorkflowUpdated';
        readonly spawnId: string;
        readonly workflow: DynamicWorkflowState;
      }
    | null {
    const raw = frame as unknown as UnknownRecord;

    if (frame.type === 'user') {
      const toolUseResult = raw['tool_use_result'];
      if (isRecord(toolUseResult)) {
        const taskId = asString(toolUseResult['taskId']) ?? asString(toolUseResult['task_id']);
        const toolUseId = this.extractToolUseIdFromUserFrame(raw);
        const run = this.find(taskId, toolUseId);
        if (run) {
          const runId = asString(toolUseResult['runId']) ?? asString(toolUseResult['run_id']);
          const transcriptDir =
            asString(toolUseResult['transcriptDir']) ?? asString(toolUseResult['transcript_dir']);
          const scriptPath =
            asString(toolUseResult['scriptPath']) ?? asString(toolUseResult['script_path']);
          if (taskId && !run.taskId) {
            run.taskId = taskId;
            this.byTaskId.set(taskId, run);
          }
          if (transcriptDir) run.transcriptDir = transcriptDir;
          if (scriptPath) run.scriptPath = scriptPath;
          const script = run.state.script ?? readSafeTextFile(run.scriptPath);
          const updatedAgents = run.transcriptDir
            ? run.state.agents.map((agent) => ({
                ...agent,
                canDrillDown: Boolean(
                  run.transcriptDir && agent.agentId && VALID_AGENT_ID.test(agent.agentId),
                ),
              }))
            : run.state.agents;
          run.state = {
            ...run.state,
            ...(runId ? { runId } : {}),
            ...(taskId ? { taskId } : {}),
            script,
            agents: updatedAgents,
          };
          return { _tag: 'WorkflowUpdated', spawnId: run.spawnId, workflow: run.state };
        }
      }
      return null;
    }

    if (frame.type !== 'system') return null;

    if (frame.subtype === 'task_started') {
      const taskType = asString(raw['task_type']);
      const taskId = asString(raw['task_id']);
      const toolUseId = asString(raw['tool_use_id']);
      if (taskType !== 'local_workflow') {
        // Track only interactive subagent & background shell tasks (ignore mcp_task / ambient watchers)
        const isTrackedNonWorkflow =
          taskType === 'local_agent' || taskType === 'local_bash' || taskType === 'shell';
        if (isTrackedNonWorkflow && taskId && toolUseId) {
          this.nonWorkflowTaskBySpawnId.set(toolUseId, taskId);
          const existing = this.knownNonWorkflowSpawns.get(toolUseId);
          if (existing) {
            this.nonWorkflowSpawnByTaskId.set(taskId, existing);
            return null;
          }
          const kind = taskType === 'local_bash' || taskType === 'shell' ? 'shell' : 'subagent';
          const spawn: SpawnRecord = {
            id: toolUseId,
            kind,
            title: asString(raw['description']) ?? (kind === 'shell' ? 'Background shell' : 'Sub-agent'),
            subtitle: null,
            status: 'running',
            parentToolUseId: null,
            startedAt: nowMs,
            endedAt: null,
            canReply: false,
            canStop: true,
          };
          this.knownNonWorkflowSpawns.set(toolUseId, spawn);
          this.nonWorkflowSpawnByTaskId.set(taskId, spawn);
          return { _tag: 'SpawnUpserted', spawn };
        }
        return null;
      }
      const spawnId = toolUseId ?? taskId ?? `workflow-${nowMs}`;
      const workflowName = asString(raw['description']) ?? asString(raw['workflow_name']) ?? 'Workflow';
      const script = asString(raw['prompt']);
      const existing = this.find(taskId, toolUseId);
      const workflow: DynamicWorkflowState = {
        runId: existing?.state.runId ?? taskId ?? spawnId,
        taskId: taskId ?? existing?.taskId ?? null,
        workflowName,
        status: 'running',
        tabs: ['ledger', 'timeline', 'script'],
        script: script ?? existing?.state.script ?? null,
        scriptLanguage: 'javascript',
        phases: existing?.state.phases ?? [],
        agents: existing?.state.agents ?? [],
        startedAt: existing?.state.startedAt ?? nowMs,
        endedAt: null,
        totalTokens: existing?.state.totalTokens ?? null,
        totalToolCalls: existing?.state.totalToolCalls ?? null,
        summary: existing?.state.summary ?? null,
      };
      const run: TrackedWorkflowRun = existing ?? {
        spawnId,
        taskId,
        toolUseId,
        transcriptDir: null,
        scriptPath: null,
        state: workflow,
      };
      run.taskId = taskId ?? run.taskId;
      run.toolUseId = toolUseId ?? run.toolUseId;
      run.state = workflow;
      this.register(run);
      return {
        _tag: 'SpawnUpserted',
        spawn: {
          id: run.spawnId,
          kind: 'workflow',
          title: workflow.workflowName,
          subtitle: null,
          status: workflow.status,
          parentToolUseId: run.toolUseId,
          startedAt: workflow.startedAt,
          endedAt: workflow.endedAt,
          canReply: false,
          canStop: true,
          workflow,
        },
      };
    }

    if (frame.subtype === 'task_progress') {
      const taskId = asString(raw['task_id']);
      const toolUseId = asString(raw['tool_use_id']);
      const run = this.find(taskId, toolUseId);
      if (!run) return null;

      const workflowProgress = raw['workflow_progress'];
      const toolCallDeltas = raw['workflow_agent_tool_calls'];

      if (isRecord(workflowProgress)) {
        const phases =
          workflowProgress['phases'] !== undefined
            ? parsePhases(workflowProgress['phases'])
            : run.state.phases;
        const agents =
          workflowProgress['agents'] !== undefined
            ? parseAgents(workflowProgress['agents'], run.transcriptDir, run.state.agents)
            : run.state.agents;
        const totalTokens =
          asNumber(workflowProgress['totalTokens']) ??
          asNumber(workflowProgress['total_tokens']) ??
          run.state.totalTokens;
        const totalToolCalls =
          asNumber(workflowProgress['totalToolCalls']) ??
          asNumber(workflowProgress['total_tool_calls']) ??
          run.state.totalToolCalls;
        const summary = asString(raw['summary']) ?? run.state.summary;
        run.state = {
          ...run.state,
          phases,
          agents,
          totalTokens,
          totalToolCalls,
          summary,
        };
        return { _tag: 'WorkflowUpdated', spawnId: run.spawnId, workflow: run.state };
      }

      if (Array.isArray(toolCallDeltas)) {
        const patchByIndex = new Map<number, number>();
        for (const item of toolCallDeltas) {
          if (!isRecord(item)) continue;
          const idx = asNumber(item['index']);
          const tc = asNumber(item['toolCalls']) ?? asNumber(item['tool_calls']);
          if (idx !== null && tc !== null) patchByIndex.set(idx, tc);
        }
        if (patchByIndex.size === 0) return null;
        const agents = run.state.agents.map((agent) => {
          const nextToolCalls = patchByIndex.get(agent.index);
          return nextToolCalls !== undefined ? { ...agent, toolCalls: nextToolCalls } : agent;
        });
        const totalToolCalls = agents.reduce((acc, a) => acc + (a.toolCalls ?? 0), 0);
        run.state = { ...run.state, agents, totalToolCalls };
        return { _tag: 'WorkflowUpdated', spawnId: run.spawnId, workflow: run.state };
      }
      return null;
    }

    if (frame.subtype === 'task_notification') {
      const taskId = asString(raw['task_id']);
      const toolUseId = asString(raw['tool_use_id']);
      const run = this.find(taskId, toolUseId);
      if (!run) {
        // Transition non-workflow subagent / background-shell spawns out of `running`
        const nonWf = taskId ? this.nonWorkflowSpawnByTaskId.get(taskId) : undefined;
        if (nonWf) {
          const updated: SpawnRecord = {
            ...nonWf,
            status: mapWorkflowStatus(raw['status']),
            endedAt: nowMs,
          };
          this.nonWorkflowSpawnByTaskId.set(taskId!, updated);
          return { _tag: 'SpawnUpserted', spawn: updated };
        }
        return null;
      }

      const workflowProgress = raw['workflow_progress'];
      const phases =
        isRecord(workflowProgress) && workflowProgress['phases'] !== undefined
          ? parsePhases(workflowProgress['phases'])
          : run.state.phases;
      const agents =
        isRecord(workflowProgress) && workflowProgress['agents'] !== undefined
          ? parseAgents(workflowProgress['agents'], run.transcriptDir, run.state.agents)
          : run.state.agents;
      const totalTokens = isRecord(workflowProgress)
        ? (asNumber(workflowProgress['totalTokens']) ??
          asNumber(workflowProgress['total_tokens']) ??
          run.state.totalTokens)
        : run.state.totalTokens;
      const totalToolCalls = isRecord(workflowProgress)
        ? (asNumber(workflowProgress['totalToolCalls']) ??
          asNumber(workflowProgress['total_tool_calls']) ??
          run.state.totalToolCalls)
        : run.state.totalToolCalls;
      const status = mapWorkflowStatus(raw['status']);
      const summary = asString(raw['summary']) ?? run.state.summary;
      run.state = {
        ...run.state,
        status,
        phases,
        agents,
        endedAt: nowMs,
        totalTokens,
        totalToolCalls,
        summary,
      };
      return { _tag: 'WorkflowUpdated', spawnId: run.spawnId, workflow: run.state };
    }

    return null;
  }

  private extractToolUseIdFromUserFrame(raw: UnknownRecord): string | null {
    const message = raw['message'];
    if (!isRecord(message) || !Array.isArray(message['content'])) return null;
    for (const block of message['content']) {
      if (isRecord(block) && block['type'] === 'tool_result') {
        const id = asString(block['tool_use_id']);
        if (id) return id;
      }
    }
    return null;
  }

  /**
   * 1-click drill-down into `<transcriptDir>/agent-<agentId>.jsonl`, with path-traversal guard
   * and a 200 ms retry when the agent finished within the last 500 ms.
   */
  readAgentTranscript(
    spawnId: string,
    agentId: string,
    nowMs = Date.now(),
  ): Effect.Effect<readonly LiveSdkEntry[], ToolFault> {
    const self = this;
    return Effect.gen(function* () {
      if (!VALID_AGENT_ID.test(agentId)) {
        return yield* new ToolFault({ reason: 'InvalidWorkflowAgentId' });
      }
      const run = self.bySpawnId.get(spawnId);
      if (!run || !run.transcriptDir) {
        return yield* new ToolFault({ reason: 'WorkflowTranscriptUnavailable' });
      }
      const agentPath = join(run.transcriptDir, `agent-${agentId}.jsonl`);
      const agent = run.state.agents.find((a) => a.agentId === agentId);
      const recentlyFinished =
        agent?.endedAt !== null &&
        agent?.endedAt !== undefined &&
        nowMs - agent.endedAt <= FLUSH_LAG_WINDOW_MS;

      const tryRead = (): readonly LiveSdkEntry[] | null => {
        if (!existsSync(agentPath)) return null;
        const content = readSafeTextFile(agentPath);
        if (!content || content.trim().length === 0) return null;
        return parseAgentJsonlEntries(content);
      };

      const first = tryRead();
      if (first !== null) return first;

      if (recentlyFinished) {
        yield* Effect.sleep(`${FLUSH_LAG_RETRY_MS} millis`);
        const second = tryRead();
        if (second !== null) return second;
      }

      return yield* new ToolFault({ reason: 'WorkflowTranscriptUnavailable' });
    });
  }
}

function parseAgentJsonlEntries(content: string): readonly LiveSdkEntry[] {
  const messages: SessionMessage[] = [];
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (isRecord(parsed) && (parsed['type'] === 'assistant' || parsed['type'] === 'user')) {
        messages.push(parsed as unknown as SessionMessage);
      }
    } catch {
      // Ignore malformed trailing line
    }
  }
  return storedMessageEntries(messages, null);
}

/**
 * Restores completed or interrupted Claude dynamic workflows from attached session messages
 * and on-disk workflow artifacts (`<claudeProjectDir>/<sessionId>/workflows/<runId>.json` or
 * `<transcriptDir>/journal.jsonl`).
 */
export function restoreClaudeWorkflowSpawnsWithMeta(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mainMessages: readonly SessionMessage[];
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): {
  readonly spawns: readonly SpawnRecord[];
  readonly meta: readonly RestoredWorkflowMeta[];
} {
  const { projectDir, sessionJsonlPath } = resolveClaudeSessionProjectDir(
    input.sessionId,
    input.cwd,
    input.environment,
  );
  const workflowToolCalls = new Map<
    string,
    { readonly toolUseId: string; readonly title: string; readonly script: string | null }
  >();
  const toolResults = new Map<string, UnknownRecord>();

  // 1. Read the real on-disk session JSONL (`<projectDir>/<sessionId>.jsonl`) for `toolUseResult`
  //    metadata (`runId`, `taskId`, `transcriptDir`, `scriptPath`), because the SDK `SessionMessage`
  //    type returned by `getSessionMessages` omits `toolUseResult`.
  if (existsSync(sessionJsonlPath)) {
    try {
      const lines = readFileSync(sessionJsonlPath, 'utf8').split('\n');
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          continue;
        }
        if (!isRecord(parsed)) continue;
        const tr = isRecord(parsed['toolUseResult'])
          ? parsed['toolUseResult']
          : isRecord(parsed['tool_use_result'])
            ? parsed['tool_use_result']
            : null;
        if (!tr) continue;
        const message = parsed['message'];
        if (!isRecord(message) || !Array.isArray(message['content'])) continue;
        for (const block of message['content']) {
          if (!isRecord(block) || block['type'] !== 'tool_result') continue;
          const id = asString(block['tool_use_id']);
          if (id) toolResults.set(id, tr);
        }
      }
    } catch {
      // Unreadable JSONL falls through to directory scan / script-only fallback below
    }
  }

  for (const msg of input.mainMessages) {
    const raw = msg as unknown as UnknownRecord;
    const message = raw['message'];
    if (!isRecord(message) || !Array.isArray(message['content'])) continue;
    for (const block of message['content']) {
      if (!isRecord(block)) continue;
      if (block['type'] === 'tool_use' && block['name'] === 'Workflow') {
        const id = asString(block['id']);
        if (!id) continue;
        const toolInput = isRecord(block['input']) ? block['input'] : {};
        workflowToolCalls.set(id, {
          toolUseId: id,
          title: asString(toolInput['name']) ?? asString(toolInput['description']) ?? 'Workflow',
          script: asString(toolInput['script']) ?? asString(toolInput['prompt']),
        });
      }
      if (block['type'] === 'tool_result') {
        const id = asString(block['tool_use_id']);
        const tr = isRecord(raw['toolUseResult'])
          ? raw['toolUseResult']
          : isRecord(raw['tool_use_result'])
            ? raw['tool_use_result']
            : null;
        if (id && tr && !toolResults.has(id)) {
          toolResults.set(id, tr);
        }
      }
    }
  }

  // 2. Also scan `<projectDir>/<sessionId>/workflows/*.json` as a fallback when JSONL lacks `toolUseResult`
  const workflowsDir = join(projectDir, input.sessionId, 'workflows');
  const scannedWorkflowFiles: Array<{
    readonly runId: string;
    readonly filePath: string;
    readonly workflowName: string | null;
    readonly transcriptDir: string | null;
    readonly scriptPath: string | null;
    used: boolean;
  }> = [];
  if (existsSync(workflowsDir)) {
    try {
      for (const entry of readdirSync(workflowsDir)) {
        if (!entry.endsWith('.json')) continue;
        const filePath = join(workflowsDir, entry);
        let parsed: unknown;
        try {
          parsed = JSON.parse(readFileSync(filePath, 'utf8'));
        } catch {
          continue;
        }
        if (!isRecord(parsed)) continue;
        const runId = asString(parsed['runId']) ?? entry.slice(0, -'.json'.length);
        scannedWorkflowFiles.push({
          runId,
          filePath,
          workflowName: asString(parsed['workflowName']) ?? asString(parsed['name']),
          transcriptDir: asString(parsed['transcriptDir']) ?? asString(parsed['transcript_dir']),
          scriptPath: asString(parsed['scriptPath']) ?? asString(parsed['script_path']),
          used: false,
        });
      }
    } catch {
      // ignore unreadable workflows directory
    }
  }

  const spawns: SpawnRecord[] = [];
  const meta: RestoredWorkflowMeta[] = [];
  for (const [toolUseId, call] of workflowToolCalls) {
    const tr = toolResults.get(toolUseId);
    let runId = (tr && (asString(tr['runId']) ?? asString(tr['run_id']))) ?? null;
    const taskId = (tr && (asString(tr['taskId']) ?? asString(tr['task_id']))) ?? null;
    let transcriptDir = sanitizeTranscriptDir(
      (tr && (asString(tr['transcriptDir']) ?? asString(tr['transcript_dir']))) ?? null,
    );
    let scriptPath = sanitizeTranscriptDir(
      (tr && (asString(tr['scriptPath']) ?? asString(tr['script_path']))) ?? null,
    );
    let matchedFilePath: string | null = null;

    if (runId) {
      const existingScan = scannedWorkflowFiles.find((f) => f.runId === runId);
      if (existingScan) {
        existingScan.used = true;
        matchedFilePath = existingScan.filePath;
      }
    } else {
      const matched = scannedWorkflowFiles.find(
        (f) => !f.used && (f.runId === toolUseId || (f.workflowName !== null && f.workflowName === call.title)),
      );
      if (matched) {
        matched.used = true;
        runId = matched.runId;
        matchedFilePath = matched.filePath;
        transcriptDir = transcriptDir ?? sanitizeTranscriptDir(matched.transcriptDir);
        scriptPath = scriptPath ?? sanitizeTranscriptDir(matched.scriptPath);
      } else {
        runId = toolUseId;
      }
    }

    const finalJsonPath =
      matchedFilePath ?? (isSafePathSegment(runId) ? join(workflowsDir, `${runId}.json`) : '');
    const restored =
      (finalJsonPath
        ? restoreFromFinalJson(
            finalJsonPath,
            runId,
            taskId,
            call.title,
            call.script,
            scriptPath,
            transcriptDir,
          )
        : null) ??
      restoreFromJournal(runId, taskId, call.title, call.script, scriptPath, transcriptDir);

    spawns.push({
      id: toolUseId,
      kind: 'workflow',
      title: restored.workflowName,
      subtitle: null,
      status: restored.status,
      parentToolUseId: toolUseId,
      startedAt: restored.startedAt,
      endedAt: restored.endedAt,
      canReply: false,
      canStop: false,
      workflow: restored,
    });
    meta.push({ spawnId: toolUseId, transcriptDir, scriptPath });
  }

  return { spawns, meta };
}

export function restoreClaudeWorkflowSpawns(input: {
  readonly sessionId: string;
  readonly cwd: string;
  readonly mainMessages: readonly SessionMessage[];
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): readonly SpawnRecord[] {
  return restoreClaudeWorkflowSpawnsWithMeta(input).spawns;
}

function restoreFromFinalJson(
  finalJsonPath: string,
  runId: string,
  taskId: string | null,
  fallbackTitle: string,
  inlineScript: string | null,
  scriptPath: string | null,
  transcriptDir: string | null,
): DynamicWorkflowState | null {
  const rawText = readSafeTextFile(finalJsonPath);
  if (!rawText) return null;
  try {
    const parsed = JSON.parse(rawText) as unknown;
    if (!isRecord(parsed)) return null;
    const wp = isRecord(parsed['workflowProgress'])
      ? parsed['workflowProgress']
      : isRecord(parsed['workflow_progress'])
        ? parsed['workflow_progress']
        : parsed;
    const phases = parsePhases(wp['phases']);
    const agents = parseAgents(wp['agents'], transcriptDir);
    const startedAt = asNumber(parsed['startedAt']) ?? asNumber(parsed['started_at']) ?? 0;
    const durationMs = asNumber(parsed['durationMs']) ?? asNumber(parsed['duration_ms']);
    const endedAt =
      asNumber(parsed['endedAt']) ??
      asNumber(parsed['ended_at']) ??
      (durationMs !== null ? startedAt + durationMs : null);
    return {
      runId,
      taskId,
      workflowName: asString(parsed['workflowName']) ?? asString(parsed['name']) ?? fallbackTitle,
      status: mapWorkflowStatus(parsed['status'] ?? 'completed'),
      tabs: ['ledger', 'timeline', 'script'],
      script: asString(parsed['script']) ?? inlineScript ?? readSafeTextFile(scriptPath),
      scriptLanguage: 'javascript',
      phases,
      agents,
      startedAt,
      endedAt,
      totalTokens: asNumber(parsed['totalTokens']) ?? asNumber(wp['totalTokens']),
      totalToolCalls: asNumber(parsed['totalToolCalls']) ?? asNumber(wp['totalToolCalls']),
      summary: asString(parsed['summary']),
    };
  } catch {
    return null;
  }
}

function restoreFromJournal(
  runId: string,
  taskId: string | null,
  fallbackTitle: string,
  inlineScript: string | null,
  scriptPath: string | null,
  transcriptDir: string | null,
): DynamicWorkflowState {
  const script = inlineScript ?? readSafeTextFile(scriptPath);
  const agents: WorkflowAgentRecord[] = [];
  if (transcriptDir) {
    const journalText = readSafeTextFile(join(transcriptDir, 'journal.jsonl'));
    if (journalText) {
      let index = 0;
      for (const line of journalText.split('\n')) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const entry = JSON.parse(trimmed) as unknown;
          if (!isRecord(entry)) continue;
          const agentId = asString(entry['agentId']) ?? asString(entry['agent_id']);
          if (!agentId) continue;
          const metaPath = join(transcriptDir, `agent-${agentId}.meta.json`);
          const metaText = readSafeTextFile(metaPath);
          const meta = metaText ? (JSON.parse(metaText) as unknown) : null;
          const metaRec = isRecord(meta) ? meta : {};
          const startedAt = asNumber(entry['startedAt']) ?? asNumber(metaRec['startedAt']);
          const endedAt = asNumber(entry['endedAt']) ?? asNumber(metaRec['endedAt']);
          agents.push({
            index,
            agentId,
            label: asString(entry['label']) ?? asString(metaRec['label']) ?? `Agent ${index + 1}`,
            phaseIndex: asNumber(entry['phaseIndex']) ?? 0,
            phaseTitle: asString(entry['phaseTitle']) ?? 'Phase 1',
            model: asString(entry['model']) ?? asString(metaRec['model']),
            state: mapAgentState(entry['state'] ?? entry['status'], startedAt),
            queuedAt: asNumber(entry['queuedAt']),
            startedAt,
            lastProgressAt: null,
            endedAt,
            durationMs: startedAt !== null && endedAt !== null ? endedAt - startedAt : null,
            tokens: asNumber(entry['tokens']),
            toolCalls: asNumber(entry['toolCalls']),
            promptPreview: asString(entry['promptPreview']),
            resultPreview: asString(entry['resultPreview']),
            error: asString(entry['error']),
            canDrillDown: VALID_AGENT_ID.test(agentId),
          });
          index += 1;
        } catch {
          // Skip malformed journal line
        }
      }
    }
  }
  const tabs: readonly WorkflowViewTab[] = agents.length > 0 ? ['ledger', 'script'] : ['script'];
  return {
    runId,
    taskId,
    workflowName: fallbackTitle,
    status: 'stopped',
    tabs,
    script,
    scriptLanguage: 'javascript',
    phases: [],
    agents,
    startedAt: 0,
    endedAt: null,
    totalTokens: null,
    totalToolCalls: null,
    summary: null,
  };
}
