/**
 * Claude dynamic workflow state machine (`program-design.md` §4.3).
 *
 * Indexes active workflow runs strictly by `taskId` (`task_started.task_id` === `tool_use_result.taskId`)
 * and `toolUseId` (`task_started.tool_use_id` === `Workflow` `tool_use.id`), never by `task_*.run_id`.
 *
 * On-disk layout Claude Code writes for one run (observed with Claude Code 2.1.346; see
 * `fixtures/workflow-count-lines/`), all under `<claudeProjectDir>/<sessionId>/`:
 * - `workflows/<runId>.json`: final record, written when the run settles. Its `workflowProgress` is a
 *   flat array of `{type:'workflow_phase'|'workflow_agent', index, ...}` events (1-based indexes) and
 *   its `startTime` is the run start.
 * - `workflows/scripts/<name>-<runId>.js`: the script (`tool_use_result.scriptPath`).
 * - `subagents/workflows/<runId>/` (`tool_use_result.transcriptDir`): `journal.jsonl`
 *   (`{type:'started'|'result', agentId, label, phase, ...}` lines, appended while the run is live),
 *   `agent-<agentId>.jsonl` transcripts and `agent-<agentId>.meta.json`.
 *
 * Live frames: the SDK types `task_progress` without any workflow payload, so agents are read from
 * `journal.jsonl` whenever a progress frame carries no parseable `workflow_progress` (array of the
 * same events, or a `{phases, agents}` record), and from the final record on `task_notification`.
 * 1-click `agent-<agentId>.jsonl` drill-down is path-traversal validated with flush-lag retry.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import type { SDKMessage, SessionMessage } from '@anthropic-ai/claude-agent-sdk';
import { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Effect } from 'effect';

import {
  beginWork,
  cutOffWork,
  endWork,
  resumeWork,
  type DynamicWorkflowState,
  type JobStretches,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type SpawnRecord,
  type SpawnStatus,
  type WorkflowAgentRecord,
  type WorkflowPhaseRecord,
  type WorkflowViewTab,
} from '../../drivers/sdk/index.js';
import { nativeClaudeTranscriptPath } from '../conversation.js';
import { isRecord, stringOrNull, type UnknownRecord } from './blocks.js';
import { endNotifiedClaudeTask, updatedClaudeTaskEnd } from './task-end.js';
import { storedMessageEntries } from './transcript.js';

export function resolveClaudeSessionProjectDir(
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

const VALID_AGENT_ID = /^[A-Za-z0-9_-]+$/;
const FLUSH_LAG_WINDOW_MS = 500;
const FLUSH_LAG_RETRY_MS = 200;

function asNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

type AgentState = WorkflowAgentRecord['state'];

function mapAgentState(rawState: unknown, startedAt: number | null): AgentState {
  switch (rawState) {
    case 'done':
    case 'completed':
      return 'completed';
    case 'error':
    case 'failed':
    case 'cancelled':
    case 'killed':
    case 'stopped':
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

function isTerminalAgentState(state: AgentState): boolean {
  return state === 'completed' || state === 'failed';
}

function mapWorkflowStatus(raw: unknown): SpawnStatus {
  switch (raw) {
    case 'completed':
    case 'done':
      return 'completed';
    case 'stopped':
    case 'cancelled':
    case 'killed':
      return 'stopped';
    case 'failed':
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

/** Phases from a `{index?, title|name, kind?}` list; a missing index becomes `position + baseIndex`. */
function parsePhases(raw: unknown, baseIndex = 0): readonly WorkflowPhaseRecord[] {
  if (!Array.isArray(raw)) return [];
  const phases: WorkflowPhaseRecord[] = [];
  for (let i = 0; i < raw.length; i += 1) {
    const item = raw[i];
    if (!isRecord(item)) continue;
    const index = asNumber(item['index']) ?? i + baseIndex;
    const title = stringOrNull(item['title']) ?? stringOrNull(item['name']) ?? `Phase ${index + 1}`;
    const kind = stringOrNull(item['kind']);
    phases.push({ index, title, kind });
  }
  return phases;
}

function parseAgentItem(
  item: UnknownRecord,
  fallbackIndex: number,
  prev: WorkflowAgentRecord | undefined,
  transcriptDir: string | null,
): WorkflowAgentRecord {
  const index = asNumber(item['index']) ?? fallbackIndex;
  const agentId =
    stringOrNull(item['agentId']) ?? stringOrNull(item['agent_id']) ?? prev?.agentId ?? null;
  const label =
    stringOrNull(item['label']) ??
    stringOrNull(item['name']) ??
    prev?.label ??
    `Agent ${index + 1}`;
  const phaseIndex =
    asNumber(item['phaseIndex']) ?? asNumber(item['phase_index']) ?? prev?.phaseIndex ?? 0;
  const phaseTitle =
    stringOrNull(item['phaseTitle']) ??
    stringOrNull(item['phase_title']) ??
    prev?.phaseTitle ??
    `Phase ${phaseIndex + 1}`;
  const model = stringOrNull(item['model']) ?? prev?.model ?? null;
  const queuedAt =
    asNumber(item['queuedAt']) ?? asNumber(item['queued_at']) ?? prev?.queuedAt ?? null;
  const startedAt =
    asNumber(item['startedAt']) ?? asNumber(item['started_at']) ?? prev?.startedAt ?? null;
  const lastProgressAt =
    asNumber(item['lastProgressAt']) ??
    asNumber(item['last_progress_at']) ??
    prev?.lastProgressAt ??
    null;
  const durationMs =
    asNumber(item['durationMs']) ?? asNumber(item['duration_ms']) ?? prev?.durationMs ?? null;
  const explicitEndedAt = asNumber(item['endedAt']) ?? asNumber(item['ended_at']) ?? null;
  const endedAt =
    explicitEndedAt ??
    (startedAt !== null && durationMs !== null ? startedAt + durationMs : (prev?.endedAt ?? null));
  const rawState = item['state'] ?? item['status'];
  const state = rawState === undefined && prev ? prev.state : mapAgentState(rawState, startedAt);
  return {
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
    tokens: asNumber(item['tokens']) ?? asNumber(item['totalTokens']) ?? prev?.tokens ?? null,
    toolCalls:
      asNumber(item['toolCalls']) ?? asNumber(item['tool_calls']) ?? prev?.toolCalls ?? null,
    promptPreview:
      stringOrNull(item['promptPreview']) ??
      stringOrNull(item['prompt_preview']) ??
      prev?.promptPreview ??
      null,
    resultPreview:
      stringOrNull(item['resultPreview']) ??
      stringOrNull(item['result_preview']) ??
      prev?.resultPreview ??
      null,
    error: stringOrNull(item['error']) ?? prev?.error ?? null,
    canDrillDown: canDrillDown(transcriptDir, agentId),
  };
}

function canDrillDown(transcriptDir: string | null, agentId: string | null): boolean {
  return Boolean(transcriptDir && agentId && VALID_AGENT_ID.test(agentId));
}

/** A full agent list (record-form `workflow_progress.agents`): replaces the list, merging by index. */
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
    agents.push(parseAgentItem(item, i, existingByIndex.get(index), transcriptDir));
  }
  return agents;
}

interface ParsedProgress {
  readonly phases: readonly WorkflowPhaseRecord[];
  readonly agents: readonly WorkflowAgentRecord[];
  readonly totalTokens: number | null;
  readonly totalToolCalls: number | null;
}

function byIndex<T extends { readonly index: number }>(items: Iterable<T>): T[] {
  return [...items].sort((left, right) => left.index - right.index);
}

/**
 * Applies a workflow progress payload: Claude Code's flat event array
 * (`{type:'workflow_phase'|'workflow_agent', index, ...}`, upserted by index into the current state)
 * or a `{phases, agents, totalTokens, totalToolCalls}` record. `null` when nothing is parseable.
 */
function applyWorkflowProgress(
  payload: unknown,
  current: Pick<DynamicWorkflowState, 'phases' | 'agents' | 'totalTokens' | 'totalToolCalls'>,
  transcriptDir: string | null,
): ParsedProgress | null {
  if (Array.isArray(payload)) {
    const phases = new Map(current.phases.map((phase) => [phase.index, phase]));
    const agents = new Map(current.agents.map((agent) => [agent.index, agent]));
    let applied = false;
    for (const event of payload) {
      if (!isRecord(event)) continue;
      const index = asNumber(event['index']);
      if (index === null) continue;
      if (event['type'] === 'workflow_phase') {
        const prev = phases.get(index);
        phases.set(index, {
          index,
          title: stringOrNull(event['title']) ?? prev?.title ?? `Phase ${index}`,
          kind: stringOrNull(event['kind']) ?? prev?.kind ?? null,
        });
        applied = true;
      } else if (event['type'] === 'workflow_agent') {
        agents.set(index, parseAgentItem(event, index, agents.get(index), transcriptDir));
        applied = true;
      }
    }
    if (!applied) return null;
    return {
      phases: byIndex(phases.values()),
      agents: byIndex(agents.values()),
      totalTokens: current.totalTokens,
      totalToolCalls: current.totalToolCalls,
    };
  }
  if (isRecord(payload)) {
    if (payload['phases'] === undefined && payload['agents'] === undefined) return null;
    return {
      phases: payload['phases'] !== undefined ? parsePhases(payload['phases']) : current.phases,
      agents:
        payload['agents'] !== undefined
          ? parseAgents(payload['agents'], transcriptDir, current.agents)
          : current.agents,
      totalTokens:
        asNumber(payload['totalTokens']) ??
        asNumber(payload['total_tokens']) ??
        current.totalTokens,
      totalToolCalls:
        asNumber(payload['totalToolCalls']) ??
        asNumber(payload['total_tool_calls']) ??
        current.totalToolCalls,
    };
  }
  return null;
}

function readSafeTextFile(path: string | null): string | null {
  if (!path) return null;
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function statTimes(path: string): { readonly bornAt: number; readonly modifiedAt: number } | null {
  try {
    const stats = statSync(path);
    // `birthtimeMs` is 0 where the filesystem does not record it
    return { bornAt: stats.birthtimeMs || stats.mtimeMs, modifiedAt: stats.mtimeMs };
  } catch {
    return null;
  }
}

const RESULT_PREVIEW_CHARS = 240;

interface JournalAgent {
  readonly agentId: string;
  readonly label: string | null;
  readonly phaseTitle: string | null;
  readonly model: string | null;
  readonly outcome: 'started' | 'completed' | 'failed';
  readonly resultPreview: string | null;
  readonly error: string | null;
  /** `agent-<id>.meta.json` creation time: written as the agent starts. */
  readonly startedAt: number | null;
  /** `agent-<id>.jsonl` last write: the agent's final transcript line. */
  readonly endedAt: number | null;
}

function previewOf(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  return text.length > RESULT_PREVIEW_CHARS ? `${text.slice(0, RESULT_PREVIEW_CHARS - 1)}…` : text;
}

/**
 * Agents recorded in `<transcriptDir>/journal.jsonl` (one `started` and, once settled, one `result`
 * line per agent), enriched from each agent's `meta.json` and file times. `null` without a journal.
 */
function readJournalAgents(transcriptDir: string): readonly JournalAgent[] | null {
  const journalText = readSafeTextFile(join(transcriptDir, 'journal.jsonl'));
  if (journalText === null) return null;
  const order: string[] = [];
  const entries = new Map<
    string,
    {
      label: string | null;
      phase: string | null;
      outcome: JournalAgent['outcome'];
      result: unknown;
      error: string | null;
    }
  >();
  for (const line of journalText.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue; // a trailing line may still be mid-write
    }
    if (!isRecord(entry)) continue;
    const agentId = stringOrNull(entry['agentId']) ?? stringOrNull(entry['agent_id']);
    if (!agentId || !VALID_AGENT_ID.test(agentId)) continue;
    let known = entries.get(agentId);
    if (!known) {
      known = { label: null, phase: null, outcome: 'started', result: undefined, error: null };
      entries.set(agentId, known);
      order.push(agentId);
    }
    known.label = stringOrNull(entry['label']) ?? known.label;
    known.phase = stringOrNull(entry['phase']) ?? stringOrNull(entry['phaseTitle']) ?? known.phase;
    const error = stringOrNull(entry['error']);
    if (error || entry['type'] === 'error' || entry['type'] === 'failed') {
      known.outcome = 'failed';
      known.error = error ?? known.error ?? 'Agent failed';
    } else if (entry['type'] === 'result') {
      known.outcome = 'completed';
      known.result = entry['result'];
    }
  }
  return order.map((agentId) => {
    const known = entries.get(agentId)!;
    const metaText = readSafeTextFile(join(transcriptDir, `agent-${agentId}.meta.json`));
    let meta: UnknownRecord = {};
    try {
      const parsed = metaText ? (JSON.parse(metaText) as unknown) : null;
      if (isRecord(parsed)) meta = parsed;
    } catch {
      // unreadable meta leaves journal fields only
    }
    const metaTimes = statTimes(join(transcriptDir, `agent-${agentId}.meta.json`));
    const transcriptTimes =
      known.outcome === 'started' ? null : statTimes(join(transcriptDir, `agent-${agentId}.jsonl`));
    return {
      agentId,
      label: known.label ?? stringOrNull(meta['description']),
      phaseTitle: known.phase ?? stringOrNull(meta['workflowPhase']),
      model: stringOrNull(meta['model']),
      outcome: known.outcome,
      resultPreview: previewOf(known.result),
      error: known.error,
      startedAt: metaTimes?.bornAt ?? null,
      endedAt: transcriptTimes?.modifiedAt ?? null,
    };
  });
}

/**
 * Folds journal agents into the current phases/agents, matching by `agentId`. New agents and phases
 * take the next 1-based index (Claude Code's own numbering). `nowMs` stands in for times the files do
 * not give; `null` (restore) leaves them unknown.
 */
function mergeJournalAgents(
  current: Pick<DynamicWorkflowState, 'phases' | 'agents'>,
  journal: readonly JournalAgent[],
  transcriptDir: string,
  nowMs: number | null,
): Pick<DynamicWorkflowState, 'phases' | 'agents'> {
  const phases = [...current.phases];
  const agents = [...current.agents];
  const phaseFor = (title: string | null): WorkflowPhaseRecord => {
    const existing = title ? phases.find((phase) => phase.title === title) : phases[0];
    if (existing) return existing;
    const index = phases.reduce((max, phase) => Math.max(max, phase.index), 0) + 1;
    const created = { index, title: title ?? `Phase ${index}`, kind: null };
    phases.push(created);
    return created;
  };
  for (const entry of journal) {
    const position = agents.findIndex((agent) => agent.agentId === entry.agentId);
    const prev = position >= 0 ? agents[position] : undefined;
    const settled = entry.outcome !== 'started';
    const state: AgentState =
      prev && isTerminalAgentState(prev.state)
        ? prev.state
        : settled
          ? entry.outcome === 'completed'
            ? 'completed'
            : 'failed'
          : 'running';
    const startedAt = prev?.startedAt ?? entry.startedAt ?? nowMs;
    const endedAt = isTerminalAgentState(state) ? (prev?.endedAt ?? entry.endedAt ?? nowMs) : null;
    const phase = prev ? null : phaseFor(entry.phaseTitle);
    const next: WorkflowAgentRecord = {
      index: prev?.index ?? agents.reduce((max, agent) => Math.max(max, agent.index), 0) + 1,
      agentId: entry.agentId,
      label: prev?.label ?? entry.label ?? entry.agentId,
      phaseIndex: prev?.phaseIndex ?? phase!.index,
      phaseTitle: prev?.phaseTitle ?? phase!.title,
      model: prev?.model ?? entry.model,
      state,
      queuedAt: prev?.queuedAt ?? null,
      startedAt,
      lastProgressAt: prev?.lastProgressAt ?? null,
      endedAt,
      durationMs:
        prev?.durationMs ??
        (startedAt !== null && endedAt !== null ? Math.max(0, endedAt - startedAt) : null),
      tokens: prev?.tokens ?? null,
      toolCalls: prev?.toolCalls ?? null,
      promptPreview: prev?.promptPreview ?? null,
      resultPreview: prev?.resultPreview ?? entry.resultPreview,
      error: prev?.error ?? entry.error,
      canDrillDown: canDrillDown(transcriptDir, entry.agentId),
    };
    if (position >= 0) agents[position] = next;
    else agents.push(next);
  }
  return { phases: byIndex(phases), agents: byIndex(agents) };
}

/** Once a run has settled no agent is still running: unfinished ones are marked failed, honestly. */
function settleUnfinishedAgents(
  agents: readonly WorkflowAgentRecord[],
  status: SpawnStatus,
  endedAt: number | null,
): readonly WorkflowAgentRecord[] {
  if (status === 'running') return agents;
  return agents.map((agent) =>
    isTerminalAgentState(agent.state)
      ? agent
      : {
          ...agent,
          state: 'failed',
          endedAt: agent.endedAt ?? (agent.startedAt !== null ? endedAt : null),
          error:
            agent.error ??
            `The workflow ${status === 'completed' ? 'ended' : status} before this agent reported a result`,
        },
  );
}

/** `<sessionDir>/workflows/<runId>.json`, located from `<sessionDir>/workflows/scripts/<script>.js`. */
function finalRecordPathFromScript(scriptPath: string | null, runId: string): string | null {
  if (!scriptPath || !isSafePathSegment(runId)) return null;
  const scriptsDir = dirname(scriptPath);
  if (basename(scriptsDir) !== 'scripts') return null;
  return join(dirname(scriptsDir), `${runId}.json`);
}

interface FinalWorkflowRecord {
  readonly workflowName: string | null;
  readonly status: SpawnStatus;
  readonly script: string | null;
  readonly phases: readonly WorkflowPhaseRecord[];
  readonly agents: readonly WorkflowAgentRecord[];
  readonly startedAt: number | null;
  readonly endedAt: number | null;
  readonly totalTokens: number | null;
  readonly totalToolCalls: number | null;
  readonly summary: string | null;
}

/** Parses `workflows/<runId>.json`; `null` when missing or not JSON. */
function readFinalWorkflowRecord(
  path: string,
  transcriptDir: string | null,
): FinalWorkflowRecord | null {
  const rawText = readSafeTextFile(path);
  if (!rawText) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  const payload = parsed['workflowProgress'] ?? parsed['workflow_progress'] ?? parsed;
  const progress = applyWorkflowProgress(
    payload,
    { phases: [], agents: [], totalTokens: null, totalToolCalls: null },
    transcriptDir,
  );
  // The script's `meta.phases` (top level) lists titles only; the CLI numbers phases from 1
  const phases =
    progress && progress.phases.length > 0 ? progress.phases : parsePhases(parsed['phases'], 1);
  const startedAt =
    asNumber(parsed['startTime']) ??
    asNumber(parsed['startedAt']) ??
    asNumber(parsed['started_at']);
  const durationMs = asNumber(parsed['durationMs']) ?? asNumber(parsed['duration_ms']);
  return {
    workflowName: stringOrNull(parsed['workflowName']) ?? stringOrNull(parsed['name']),
    status: mapWorkflowStatus(parsed['status'] ?? 'completed'),
    script: stringOrNull(parsed['script']),
    phases,
    agents: progress?.agents ?? [],
    startedAt,
    endedAt:
      asNumber(parsed['endedAt']) ??
      asNumber(parsed['ended_at']) ??
      (startedAt !== null && durationMs !== null ? startedAt + durationMs : null),
    totalTokens: asNumber(parsed['totalTokens']) ?? progress?.totalTokens ?? null,
    totalToolCalls: asNumber(parsed['totalToolCalls']) ?? progress?.totalToolCalls ?? null,
    summary: stringOrNull(parsed['summary']),
  };
}

interface TrackedWorkflowRun {
  spawnId: string;
  taskId: string | null;
  toolUseId: string | null;
  transcriptDir: string | null;
  scriptPath: string | null;
  /** `journal.jsonl` size and mtime at the last read, so unchanged journals are not re-parsed. */
  journalStamp: string | null;
  status: SpawnStatus;
  stretches: JobStretches;
  /** The end Claude recorded, which comes before the notification of it. */
  endTime: number | null;
  state: DynamicWorkflowState;
}

export interface RestoredWorkflowMeta {
  readonly spawnId: string;
  readonly transcriptDir: string | null;
  readonly scriptPath: string | null;
}

type WorkflowUpdate = Extract<LiveSdkEvent, { readonly _tag: 'WorkflowUpdated' }>;

const workflowUpdate = (run: TrackedWorkflowRun): WorkflowUpdate => ({
  _tag: 'WorkflowUpdated',
  spawnId: run.spawnId,
  status: run.status,
  stretches: run.stretches,
  workflow: run.state,
});

export class ClaudeWorkflowTracker {
  private readonly bySpawnId = new Map<string, TrackedWorkflowRun>();
  private readonly byTaskId = new Map<string, TrackedWorkflowRun>();
  private readonly byToolUseId = new Map<string, TrackedWorkflowRun>();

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
        journalStamp: null,
        endTime: null,
        status: spawn.status,
        stretches: spawn.stretches,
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
    return this.bySpawnId.get(spawnId)?.taskId ?? null;
  }

  /**
   * Handles a live Claude `SDKMessage`. Returns a `SpawnRecord` upsert or `DynamicWorkflowState`
   * update when the frame affects a tracked workflow.
   */
  onFrame(
    frame: SDKMessage,
    nowMs = Date.now(),
  ): { readonly _tag: 'SpawnUpserted'; readonly spawn: SpawnRecord } | WorkflowUpdate | null {
    const raw = frame as unknown as UnknownRecord;

    if (frame.type === 'user') {
      const toolUseResult = raw['tool_use_result'];
      if (isRecord(toolUseResult)) {
        const taskId =
          stringOrNull(toolUseResult['taskId']) ?? stringOrNull(toolUseResult['task_id']);
        const toolUseId = this.extractToolUseIdFromUserFrame(raw);
        const run = this.find(taskId, toolUseId);
        if (run) {
          const runId =
            stringOrNull(toolUseResult['runId']) ?? stringOrNull(toolUseResult['run_id']);
          const transcriptDir = sanitizeTranscriptDir(
            stringOrNull(toolUseResult['transcriptDir']) ??
              stringOrNull(toolUseResult['transcript_dir']),
          );
          const scriptPath = sanitizeTranscriptDir(
            stringOrNull(toolUseResult['scriptPath']) ?? stringOrNull(toolUseResult['script_path']),
          );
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
                canDrillDown: canDrillDown(run.transcriptDir, agent.agentId),
              }))
            : run.state.agents;
          run.state = {
            ...run.state,
            ...(runId ? { runId } : {}),
            ...(taskId ? { taskId } : {}),
            script,
            agents: updatedAgents,
          };
          return workflowUpdate(run);
        }
      }
      return null;
    }

    if (frame.type !== 'system') return null;

    if (frame.subtype === 'task_started') {
      const taskType = stringOrNull(raw['task_type']);
      const taskId = stringOrNull(raw['task_id']);
      const toolUseId = stringOrNull(raw['tool_use_id']);
      if (taskType !== 'local_workflow') return null;
      const spawnId = toolUseId ?? taskId ?? `workflow-${nowMs}`;
      const workflowName =
        stringOrNull(raw['description']) ?? stringOrNull(raw['workflow_name']) ?? 'Workflow';
      const script = stringOrNull(raw['prompt']);
      const existing = this.find(taskId, toolUseId);
      const workflow: DynamicWorkflowState = {
        runId: existing?.state.runId ?? taskId ?? spawnId,
        taskId: taskId ?? existing?.taskId ?? null,
        workflowName,
        tabs: ['ledger', 'timeline', 'script'],
        script: script ?? existing?.state.script ?? null,
        scriptLanguage: 'javascript',
        phases: existing?.state.phases ?? [],
        agents: existing?.state.agents ?? [],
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
        journalStamp: null,
        status: 'running',
        stretches: [],
        endTime: null,
        state: workflow,
      };
      run.taskId = taskId ?? run.taskId;
      run.toolUseId = toolUseId ?? run.toolUseId;
      run.status = 'running';
      run.stretches = resumeWork(run.stretches, nowMs);
      run.endTime = null;
      run.state = workflow;
      this.register(run);
      return {
        _tag: 'SpawnUpserted',
        spawn: {
          id: run.spawnId,
          kind: 'workflow',
          title: workflow.workflowName,
          subtitle: null,
          status: run.status,
          parentToolUseId: run.toolUseId,
          stretches: run.stretches,
          canReply: false,
          canStop: true,
          workflow,
        },
      };
    }

    if (frame.subtype === 'task_progress') {
      const taskId = stringOrNull(raw['task_id']);
      const toolUseId = stringOrNull(raw['tool_use_id']);
      const run = this.find(taskId, toolUseId);
      if (!run) return null;

      const before = run.state;
      const progress = applyWorkflowProgress(
        raw['workflow_progress'],
        run.state,
        run.transcriptDir,
      );
      if (progress) {
        run.state = { ...run.state, ...progress };
      } else {
        // The SDK's typed `task_progress` carries no workflow payload: the journal is the live source
        this.refreshFromJournal(run, nowMs);
      }

      const toolCallDeltas = raw['workflow_agent_tool_calls'];
      if (Array.isArray(toolCallDeltas)) {
        const patchByIndex = new Map<number, number>();
        for (const item of toolCallDeltas) {
          if (!isRecord(item)) continue;
          const idx = asNumber(item['index']);
          const tc = asNumber(item['toolCalls']) ?? asNumber(item['tool_calls']);
          if (idx !== null && tc !== null) patchByIndex.set(idx, tc);
        }
        if (patchByIndex.size > 0) {
          const agents = run.state.agents.map((agent) => {
            const nextToolCalls = patchByIndex.get(agent.index);
            return nextToolCalls !== undefined ? { ...agent, toolCalls: nextToolCalls } : agent;
          });
          const totalToolCalls = agents.reduce((acc, a) => acc + (a.toolCalls ?? 0), 0);
          run.state = { ...run.state, agents, totalToolCalls };
        }
      }

      // `usage` is the run's aggregate so far (typed on every `task_progress`)
      const usage = isRecord(raw['usage']) ? raw['usage'] : null;
      const totalTokens = (usage && asNumber(usage['total_tokens'])) ?? run.state.totalTokens;
      const totalToolCalls = (usage && asNumber(usage['tool_uses'])) ?? run.state.totalToolCalls;
      const summary = stringOrNull(raw['summary']) ?? run.state.summary;
      if (
        totalTokens !== run.state.totalTokens ||
        totalToolCalls !== run.state.totalToolCalls ||
        summary !== run.state.summary
      ) {
        run.state = { ...run.state, totalTokens, totalToolCalls, summary };
      }

      if (run.state === before) return null;
      return workflowUpdate(run);
    }

    if (frame.subtype === 'task_updated') {
      const run = this.find(frame.task_id, null);
      const endTime = updatedClaudeTaskEnd(raw);
      if (run && endTime !== undefined) run.endTime = endTime;
      return null;
    }

    if (frame.subtype === 'task_notification') {
      const taskId = stringOrNull(raw['task_id']);
      const toolUseId = stringOrNull(raw['tool_use_id']);
      const run = this.find(taskId, toolUseId);
      if (!run) return null;

      const status = mapWorkflowStatus(raw['status']);
      const summary = stringOrNull(raw['summary']) ?? run.state.summary;
      const progress = applyWorkflowProgress(
        raw['workflow_progress'],
        run.state,
        run.transcriptDir,
      );
      if (progress) run.state = { ...run.state, ...progress };

      // The final record is written as the run settles; it holds exact per-agent times and totals
      const finalPath = finalRecordPathFromScript(run.scriptPath, run.state.runId);
      const final = finalPath ? readFinalWorkflowRecord(finalPath, run.transcriptDir) : null;
      if (final && final.agents.length > 0) {
        run.state = {
          ...run.state,
          phases: final.phases,
          agents: final.agents,
          totalTokens: final.totalTokens ?? run.state.totalTokens,
          totalToolCalls: final.totalToolCalls ?? run.state.totalToolCalls,
        };
      } else {
        this.refreshFromJournal(run, nowMs);
      }

      run.status = status;
      // The record's start is the run's own; Isagi only saw the launch reported.
      const [first, ...later] = run.stretches;
      const begun =
        first !== undefined && later.length === 0 && final !== null && final.startedAt !== null
          ? [{ ...first, startedAt: final.startedAt }]
          : run.stretches;
      run.stretches =
        final?.endedAt != null
          ? endWork(begun, final.endedAt)
          : endNotifiedClaudeTask(begun, raw, { endTime: run.endTime, heardAt: nowMs });
      const last = run.stretches.at(-1);
      const endedAt = last?.state === 'ended' ? last.endedAt : null;
      run.state = {
        ...run.state,
        agents: settleUnfinishedAgents(run.state.agents, status, endedAt),
        summary,
      };
      return workflowUpdate(run);
    }

    return null;
  }

  /** Folds `journal.jsonl` into the run when it changed since the last read. */
  private refreshFromJournal(run: TrackedWorkflowRun, nowMs: number): void {
    if (!run.transcriptDir) return;
    let stamp: string;
    try {
      const stats = statSync(join(run.transcriptDir, 'journal.jsonl'));
      stamp = `${stats.size}:${stats.mtimeMs}`;
    } catch {
      return; // no journal yet
    }
    if (stamp === run.journalStamp) return;
    const journal = readJournalAgents(run.transcriptDir);
    if (!journal) return;
    run.journalStamp = stamp;
    const merged = mergeJournalAgents(run.state, journal, run.transcriptDir, nowMs);
    run.state = { ...run.state, ...merged };
  }

  private extractToolUseIdFromUserFrame(raw: UnknownRecord): string | null {
    const message = raw['message'];
    if (!isRecord(message) || !Array.isArray(message['content'])) return null;
    for (const block of message['content']) {
      if (isRecord(block) && block['type'] === 'tool_result') {
        const id = stringOrNull(block['tool_use_id']);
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
    const bySpawnId = this.bySpawnId;
    return Effect.gen(function* () {
      if (!VALID_AGENT_ID.test(agentId)) {
        return yield* new ToolFault({ reason: 'InvalidWorkflowAgentId' });
      }
      const run = bySpawnId.get(spawnId);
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
    {
      readonly toolUseId: string;
      readonly title: string;
      /** The row's label: the call's description first, as the live classifier names it. */
      readonly label: string;
      readonly script: string | null;
    }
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
          const id = stringOrNull(block['tool_use_id']);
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
        const id = stringOrNull(block['id']);
        if (!id) continue;
        const toolInput = isRecord(block['input']) ? block['input'] : {};
        workflowToolCalls.set(id, {
          toolUseId: id,
          title:
            stringOrNull(toolInput['name']) ?? stringOrNull(toolInput['description']) ?? 'Workflow',
          label:
            stringOrNull(toolInput['description']) ??
            stringOrNull(toolInput['name']) ??
            'Dynamic workflow',
          script: stringOrNull(toolInput['script']) ?? stringOrNull(toolInput['prompt']),
        });
      }
      if (block['type'] === 'tool_result') {
        const id = stringOrNull(block['tool_use_id']);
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
        const runId = stringOrNull(parsed['runId']) ?? entry.slice(0, -'.json'.length);
        scannedWorkflowFiles.push({
          runId,
          filePath,
          workflowName: stringOrNull(parsed['workflowName']) ?? stringOrNull(parsed['name']),
          transcriptDir:
            stringOrNull(parsed['transcriptDir']) ?? stringOrNull(parsed['transcript_dir']),
          scriptPath: stringOrNull(parsed['scriptPath']) ?? stringOrNull(parsed['script_path']),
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
    let runId = (tr && (stringOrNull(tr['runId']) ?? stringOrNull(tr['run_id']))) ?? null;
    const taskId = (tr && (stringOrNull(tr['taskId']) ?? stringOrNull(tr['task_id']))) ?? null;
    let transcriptDir = sanitizeTranscriptDir(
      (tr && (stringOrNull(tr['transcriptDir']) ?? stringOrNull(tr['transcript_dir']))) ?? null,
    );
    let scriptPath = sanitizeTranscriptDir(
      (tr && (stringOrNull(tr['scriptPath']) ?? stringOrNull(tr['script_path']))) ?? null,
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
        (f) =>
          !f.used &&
          (f.runId === toolUseId || (f.workflowName !== null && f.workflowName === call.title)),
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
      title: call.label,
      subtitle: null,
      status: restored.status,
      parentToolUseId: toolUseId,
      stretches: restored.stretches,
      canReply: false,
      canStop: false,
      workflow: restored.state,
    });
    meta.push({ spawnId: toolUseId, transcriptDir, scriptPath });
  }

  return { spawns, meta };
}

interface RestoredWorkflow {
  readonly status: SpawnStatus;
  readonly stretches: JobStretches;
  readonly state: DynamicWorkflowState;
}

const knownTimes = (times: readonly (number | null)[]): readonly number[] =>
  times.filter((time): time is number => time !== null);

const earliest = (times: readonly (number | null)[]): number | null =>
  knownTimes(times).reduce<number | null>((min, at) => Math.min(min ?? at, at), null);

const latest = (times: readonly (number | null)[]): number | null =>
  knownTimes(times).reduce<number | null>((max, at) => Math.max(max ?? at, at), null);

function restoreFromFinalJson(
  finalJsonPath: string,
  runId: string,
  taskId: string | null,
  fallbackTitle: string,
  inlineScript: string | null,
  scriptPath: string | null,
  transcriptDir: string | null,
): RestoredWorkflow | null {
  const final = readFinalWorkflowRecord(finalJsonPath, transcriptDir);
  if (!final) return null;
  // A record without agent events still has the journal to list them
  const journal =
    final.agents.length === 0 && transcriptDir ? readJournalAgents(transcriptDir) : null;
  const { phases, agents } = journal
    ? mergeJournalAgents({ phases: final.phases, agents: [] }, journal, transcriptDir!, null)
    : final;
  const begun = beginWork(final.startedAt ?? earliest(agents.map((agent) => agent.startedAt)));
  return {
    status: final.status,
    stretches:
      final.status === 'running'
        ? begun
        : final.endedAt !== null
          ? endWork(begun, final.endedAt)
          : cutOffWork(begun, latest(agents.map((agent) => agent.endedAt))),
    state: {
      runId,
      taskId,
      workflowName: final.workflowName ?? fallbackTitle,
      tabs: ['ledger', 'timeline', 'script'],
      script: final.script ?? inlineScript ?? readSafeTextFile(scriptPath),
      scriptLanguage: 'javascript',
      phases,
      agents: settleUnfinishedAgents(agents, final.status, final.endedAt),
      totalTokens: final.totalTokens,
      totalToolCalls: final.totalToolCalls,
      summary: final.summary,
    },
  };
}

/** A run with no final record (interrupted with its session): agents from the journal alone. */
function restoreFromJournal(
  runId: string,
  taskId: string | null,
  fallbackTitle: string,
  inlineScript: string | null,
  scriptPath: string | null,
  transcriptDir: string | null,
): RestoredWorkflow {
  const script = inlineScript ?? readSafeTextFile(scriptPath);
  const journal = transcriptDir ? readJournalAgents(transcriptDir) : null;
  const { phases, agents } =
    journal && transcriptDir
      ? mergeJournalAgents({ phases: [], agents: [] }, journal, transcriptDir, null)
      : { phases: [], agents: [] };
  const startedAt = earliest(agents.map((agent) => agent.startedAt));
  const tabs: readonly WorkflowViewTab[] =
    agents.length === 0
      ? ['script']
      : startedAt !== null
        ? ['ledger', 'timeline', 'script']
        : ['ledger', 'script'];
  return {
    status: 'stopped',
    stretches: cutOffWork(beginWork(startedAt), latest(agents.map((agent) => agent.endedAt))),
    state: {
      runId,
      taskId,
      workflowName: fallbackTitle,
      tabs,
      script,
      scriptLanguage: 'javascript',
      phases,
      agents: settleUnfinishedAgents(agents, 'stopped', null),
      totalTokens: null,
      totalToolCalls: null,
      summary: null,
    },
  };
}
