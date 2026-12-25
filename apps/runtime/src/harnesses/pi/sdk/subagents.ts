/**
 * Passive optional `pi-subagents` detection, `AsyncStatusSnapshot` + foreground workflow
 * projection, and `/subagents-inspect-rpc` widget parser (`program-design.md` §3.6, D-6, D-7).
 *
 * Pure plain TypeScript (ADR 0011). Never installs or requires `pi-subagents`; activates strictly
 * on unambiguous `pi-subagents` markers (never `/subagents` alone or `task`).
 */
import type {
  DynamicWorkflowState,
  JobStretch,
  SpawnRecord,
  SpawnStatus,
  WorkflowAgentRecord,
  WorkflowPhaseRecord,
} from '../../drivers/sdk/contract.js';
import {
  beginWork,
  endWork,
  resumeWork,
  type JobStretches,
} from '../../drivers/sdk/job-stretches.js';
import type { PiCommandInfo } from './capabilities.js';
import { asFiniteNumber, asNonEmptyString, asRecord } from './json.js';

export const PI_SUBAGENTS_INSPECT_COMMAND = 'subagents-inspect-rpc';
export const PI_SUBAGENT_ASYNC_WIDGET_KEY = 'subagent-async';
export const PI_SUBAGENT_INSPECT_WIDGET_KEY = 'subagent-inspect';
export const PI_SUBAGENT_ASYNC_PREFIX = 'PI_SUBAGENT_ASYNC_JSON:';
export const PI_SUBAGENT_INSPECT_PREFIX = 'PI_SUBAGENT_INSPECT_JSON:';
export const PI_SUBAGENTS_SETTLE_GRACE_MS = 3_500;
export const PI_SUBAGENTS_INSPECT_TIMEOUT_MS = 5_000;
export const PI_SUBAGENTS_ID_PATTERN = /^[A-Za-z0-9_.:-]+$/;

export interface PiSubagentNodeActivity {
  readonly currentTool?: string | undefined;
  readonly lastActivityAt?: number | undefined;
  readonly turnCount?: number | undefined;
  readonly toolCount?: number | undefined;
}

export interface PiAsyncStatusNode {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly label?: string | undefined;
  readonly state: string;
  readonly startedAt?: number | undefined;
  readonly updatedAt?: number | undefined;
  readonly endedAt?: number | undefined;
  readonly activity?: PiSubagentNodeActivity | undefined;
  readonly progressText?: string | undefined;
  readonly agent?: string | undefined;
  readonly model?: string | undefined;
  readonly thinking?: string | undefined;
  readonly children?: readonly PiAsyncStatusNode[] | undefined;
}

export interface PiAsyncStatusSnapshot {
  readonly kind: 'pi-subagents.async-status-snapshot';
  readonly version: number;
  readonly generatedAt: number;
  readonly runs: readonly PiAsyncStatusNode[];
}

export interface PiSubagentInspectReply {
  readonly kind: 'pi-subagents.inspect-reply';
  readonly version: number;
  readonly requestId: string;
  readonly asyncId: string;
  readonly childId?: string | undefined;
  readonly messages?: readonly unknown[] | undefined;
  readonly finalOutput?: string | undefined;
  readonly error?: { readonly code: string; readonly message: string } | undefined;
}

function asString(value: unknown): string | undefined {
  return asNonEmptyString(value) ?? undefined;
}

function asNumber(value: unknown): number | undefined {
  return asFiniteNumber(value) ?? undefined;
}

/** Passive marker 1: `get_commands` contains `name === 'subagents-inspect-rpc'`. */
export function commandsIndicatePiSubagents(commands: readonly PiCommandInfo[]): boolean {
  return commands.some((cmd) => cmd.name === PI_SUBAGENTS_INSPECT_COMMAND);
}

/** Passive marker 2: `setWidget('subagent-async', ['PI_SUBAGENT_ASYNC_JSON:...'])`. */
export function widgetIndicatesPiSubagents(widgetKey: unknown, widgetLines: unknown): boolean {
  if (widgetKey !== PI_SUBAGENT_ASYNC_WIDGET_KEY) return false;
  if (!Array.isArray(widgetLines) || widgetLines.length === 0) return false;
  const first = widgetLines[0];
  return typeof first === 'string' && first.startsWith(PI_SUBAGENT_ASYNC_PREFIX);
}

/**
 * Passive marker 3: `tool_execution_end` for `toolName === 'subagent'` with `details.mode` plus
 * `asyncId` / `missionId` / `workflowChildren`. Never matches `task`.
 */
export function toolEndIndicatesPiSubagents(toolName: unknown, details: unknown): boolean {
  if (toolName !== 'subagent') return false;
  const rec = asRecord(details);
  if (!rec) return false;
  if (typeof rec.mode !== 'string' || rec.mode.length === 0) return false;
  return (
    typeof rec.asyncId === 'string' ||
    typeof rec.missionId === 'string' ||
    Array.isArray(rec.workflowChildren)
  );
}

function parseNode(raw: unknown): PiAsyncStatusNode | null {
  const rec = asRecord(raw);
  if (!rec) return null;
  const id = asString(rec.id);
  const state = asString(rec.state);
  if (!id || !state) return null;

  const actRec = asRecord(rec.activity);
  const activity: PiSubagentNodeActivity | undefined = actRec
    ? {
        currentTool: asString(actRec.currentTool),
        lastActivityAt: asNumber(actRec.lastActivityAt),
        turnCount: asNumber(actRec.turnCount),
        toolCount: asNumber(actRec.toolCount),
      }
    : undefined;

  const children = Array.isArray(rec.children)
    ? rec.children.map(parseNode).filter((child): child is PiAsyncStatusNode => child !== null)
    : undefined;

  return {
    id,
    kind: asString(rec.kind),
    label: asString(rec.label),
    state,
    startedAt: asNumber(rec.startedAt),
    updatedAt: asNumber(rec.updatedAt),
    endedAt: asNumber(rec.endedAt),
    activity,
    progressText: asString(rec.progressText),
    agent: asString(rec.agent),
    model: asString(rec.model),
    thinking: asString(rec.thinking),
    children,
  };
}

/** Parses `PI_SUBAGENT_ASYNC_JSON:...` from `setWidget('subagent-async', widgetLines)`. */
export function parseAsyncStatusSnapshot(widgetLines: unknown): PiAsyncStatusSnapshot | null {
  if (!Array.isArray(widgetLines) || widgetLines.length === 0) return null;
  const first = widgetLines[0];
  if (typeof first !== 'string' || !first.startsWith(PI_SUBAGENT_ASYNC_PREFIX)) return null;
  try {
    const parsed = JSON.parse(first.slice(PI_SUBAGENT_ASYNC_PREFIX.length)) as unknown;
    const rec = asRecord(parsed);
    if (!rec || rec.kind !== 'pi-subagents.async-status-snapshot') return null;
    const runs = Array.isArray(rec.runs)
      ? rec.runs.map(parseNode).filter((run): run is PiAsyncStatusNode => run !== null)
      : [];
    return {
      kind: 'pi-subagents.async-status-snapshot',
      version: asNumber(rec.version) ?? 1,
      generatedAt: asNumber(rec.generatedAt) ?? Date.now(),
      runs,
    };
  } catch {
    return null;
  }
}

/** Parses `PI_SUBAGENT_INSPECT_JSON:...` from `setWidget('subagent-inspect', widgetLines)`. */
export function parseSubagentInspectReply(widgetLines: unknown): PiSubagentInspectReply | null {
  if (!Array.isArray(widgetLines) || widgetLines.length === 0) return null;
  const first = widgetLines[0];
  if (typeof first !== 'string' || !first.startsWith(PI_SUBAGENT_INSPECT_PREFIX)) return null;
  try {
    const parsed = JSON.parse(first.slice(PI_SUBAGENT_INSPECT_PREFIX.length)) as unknown;
    const rec = asRecord(parsed);
    if (!rec || rec.kind !== 'pi-subagents.inspect-reply') return null;
    const requestId = asString(rec.requestId);
    const asyncId = asString(rec.asyncId);
    if (!requestId || !asyncId) return null;
    const errRec = asRecord(rec.error);
    return {
      kind: 'pi-subagents.inspect-reply',
      version: asNumber(rec.version) ?? 1,
      requestId,
      asyncId,
      childId: asString(rec.childId),
      messages: Array.isArray(rec.messages) ? rec.messages : undefined,
      finalOutput: asString(rec.finalOutput),
      error: errRec
        ? {
            code: asString(errRec.code) ?? 'unknown',
            message: asString(errRec.message) ?? 'Inspect failed',
          }
        : undefined,
    };
  } catch {
    return null;
  }
}

export function isPiAsyncRunActiveState(state: string): boolean {
  return state === 'queued' || state === 'running' || state === 'paused';
}

export function mapPiRunStateToSpawnStatus(state: string): SpawnStatus {
  switch (state) {
    case 'queued':
    case 'running':
    case 'paused':
      return 'running';
    case 'complete':
    case 'completed':
      return 'completed';
    case 'failed':
    case 'error':
      return 'failed';
    case 'stopped':
    case 'cancelled':
      return 'stopped';
    default:
      return 'running';
  }
}

function mapNodeStateToAgentState(state: string): WorkflowAgentRecord['state'] {
  switch (state) {
    case 'queued':
      return 'queued';
    case 'running':
    case 'paused':
      return 'running';
    case 'complete':
    case 'completed':
      return 'completed';
    case 'failed':
    case 'stopped':
    case 'cancelled':
    case 'error':
      return 'failed';
    default:
      return 'running';
  }
}

function toAgentRecord(
  node: PiAsyncStatusNode,
  meta: {
    readonly index: number;
    readonly phaseIndex: number;
    readonly phaseTitle: string;
    readonly agentId: string;
    readonly generatedAt: number;
    readonly previous: SpawnRecord | undefined;
  },
): WorkflowAgentRecord {
  const agentState = mapNodeStateToAgentState(node.state);
  const isTerminal = agentState === 'completed' || agentState === 'failed';
  const seenEndedAt = meta.previous?.workflow?.agents.find(
    (agent) => agent.agentId === meta.agentId,
  )?.endedAt;
  return {
    index: meta.index,
    agentId: meta.agentId,
    label: node.label || node.agent || node.id,
    phaseIndex: meta.phaseIndex,
    phaseTitle: meta.phaseTitle,
    model: node.model ?? null,
    state: agentState,
    queuedAt: node.startedAt ?? null,
    startedAt: node.state === 'queued' ? null : (node.startedAt ?? null),
    lastProgressAt: node.activity?.lastActivityAt ?? node.updatedAt ?? null,
    endedAt: node.endedAt ?? (isTerminal ? (seenEndedAt ?? meta.generatedAt) : null),
    durationMs: null,
    tokens: null,
    toolCalls: node.activity?.toolCount ?? null,
    promptPreview: null,
    resultPreview: node.progressText ?? null,
    error:
      node.state === 'failed' || node.state === 'stopped'
        ? (node.progressText ?? node.state)
        : null,
    canDrillDown: true,
  };
}

function collectLeafDescendants(node: PiAsyncStatusNode): readonly PiAsyncStatusNode[] {
  if (!node.children || node.children.length === 0) return [node];
  const leaves: PiAsyncStatusNode[] = [];
  for (const child of node.children) {
    leaves.push(...collectLeafDescendants(child));
  }
  return leaves;
}

function sumNonNull(values: readonly (number | null)[]): number | null {
  let sum = 0;
  let sawAny = false;
  for (const value of values) {
    if (value !== null) {
      sum += value;
      sawAny = true;
    }
  }
  return sawAny ? sum : null;
}

/**
 * The run's own start, if it can be that of a stretch after `earlier`. A run that went back to work can still report
 * its first start, which is already counted.
 */
function startAfter(earlier: JobStretch | undefined, startedAt: number | undefined) {
  if (startedAt === undefined || earlier === undefined) return startedAt;
  const workedUntil =
    earlier.state === 'ended'
      ? earlier.endedAt
      : earlier.state === 'endUnknown'
        ? earlier.lastSeenAt
        : null;
  return workedUntil !== null && startedAt >= workedUntil ? startedAt : undefined;
}

function asyncRunStretches(
  run: PiAsyncStatusNode,
  running: boolean,
  generatedAt: number,
  previous: JobStretches | undefined,
): JobStretches {
  const last = previous?.at(-1);
  // An end nothing dates only says that a stored session did not record one. The run's own report replaces it.
  const undated = last?.state === 'endUnknown' && last.lastSeenAt === null;
  if (previous === undefined || last === undefined || last.state === 'running' || undated) {
    // A run first shown already over ended before this snapshot, by who knows how long.
    const sawItRun = running || last?.state === 'running';
    const startedAt =
      startAfter(previous?.at(-2), run.startedAt) ??
      (last !== undefined ? last.startedAt : running ? generatedAt : null);
    const begun = [...(previous?.slice(0, -1) ?? []), ...beginWork(startedAt)];
    return running ? begun : endWork(begun, run.endedAt ?? (sawItRun ? generatedAt : null));
  }
  return running ? resumeWork(previous, startAfter(last, run.startedAt) ?? generatedAt) : previous;
}

/**
 * Projects one top-level `AsyncStatusSnapshot` run into a `SpawnRecord(kind: 'workflow')` with
 * `DynamicWorkflowState` (`tabs: ['ledger', 'timeline']`, `script: null`) using the deterministic
 * 3-case `phases[]`/`agents[]` flattening rule (`program-design.md` §3.6). `previous` is the run as last projected: an
 * end the run does not date is when a snapshot first showed it, not when the latest one did, and unknown when Isagi never
 * saw it run.
 */
export function projectAsyncRunToSpawn(
  run: PiAsyncStatusNode,
  generatedAt: number,
  toolUseId?: string | undefined,
  previous?: SpawnRecord | undefined,
): SpawnRecord {
  const status = mapPiRunStateToSpawnStatus(run.state);
  const stretches = asyncRunStretches(run, status === 'running', generatedAt, previous?.stretches);

  const phases: WorkflowPhaseRecord[] = [];
  const agents: WorkflowAgentRecord[] = [];
  const directChildren = run.children ?? [];

  if (directChildren.length === 0) {
    // Case 1: No children
    phases.push({ index: 0, title: 'Agents', kind: null });
    agents.push(
      toAgentRecord(run, {
        index: 0,
        phaseIndex: 0,
        phaseTitle: 'Agents',
        agentId: run.id,
        generatedAt,
        previous,
      }),
    );
  } else if (!directChildren.some((child) => (child.children?.length ?? 0) > 0)) {
    // Case 2: Flat children
    phases.push({ index: 0, title: 'Agents', kind: run.kind ?? null });
    directChildren.forEach((child, index) => {
      agents.push(
        toAgentRecord(child, {
          index,
          phaseIndex: 0,
          phaseTitle: 'Agents',
          agentId: child.id,
          generatedAt,
          previous,
        }),
      );
    });
  } else {
    // Case 3: Nested children
    let globalIndex = 0;
    directChildren.forEach((step, phaseIndex) => {
      const phaseTitle = step.label || `Phase ${phaseIndex + 1}`;
      phases.push({ index: phaseIndex, title: phaseTitle, kind: step.kind ?? null });
      const leaves = collectLeafDescendants(step);
      for (const leaf of leaves) {
        agents.push(
          toAgentRecord(leaf, {
            index: globalIndex,
            phaseIndex,
            phaseTitle,
            agentId: leaf.id,
            generatedAt,
            previous,
          }),
        );
        globalIndex += 1;
      }
    });
  }

  const workflow: DynamicWorkflowState = {
    runId: run.id,
    taskId: null,
    workflowName: run.label || run.agent || 'Workflow',
    tabs: ['ledger', 'timeline'],
    script: null,
    scriptLanguage: 'text',
    phases,
    agents,
    totalTokens: null,
    totalToolCalls: sumNonNull(agents.map((a) => a.toolCalls)),
    summary: run.progressText ?? null,
  };

  return {
    id: run.id,
    kind: 'workflow',
    title: run.label || run.agent || 'Sub-agent',
    subtitle: run.agent ?? null,
    status,
    parentToolUseId: null,
    ...(toolUseId ? { toolUseId } : {}),
    stretches,
    canReply: false,
    canStop: status === 'running',
    workflow,
  };
}

export interface ForegroundSubagentProjection {
  readonly spawn: SpawnRecord;
  readonly transcripts: ReadonlyMap<
    string,
    {
      readonly messages?: readonly unknown[] | undefined;
      readonly fallbackText?: string | undefined;
    }
  >;
}

/**
 * Projects a foreground `pi-subagents` `subagent` tool result (`details.results[]` non-empty, no
 * `asyncId`) into a completed/failed `SpawnRecord(kind: 'workflow')` plus cached per-agent
 * transcript payloads for `readWorkflowAgentTranscript`.
 */
export function projectForegroundSubagentResult(input: {
  readonly toolUseId: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly startedAt: number | null;
  readonly endedAt: number | null;
}): ForegroundSubagentProjection | null {
  if (typeof input.details.asyncId === 'string' && input.details.asyncId.length > 0) {
    return null;
  }
  const results = Array.isArray(input.details.results) ? input.details.results : [];
  if (results.length === 0) return null;

  const agents: WorkflowAgentRecord[] = [];
  const transcripts = new Map<
    string,
    {
      readonly messages?: readonly unknown[] | undefined;
      readonly fallbackText?: string | undefined;
    }
  >();
  let anyFailed = false;

  results.forEach((rawResult, index) => {
    const rec = asRecord(rawResult) ?? {};
    const agentId = `fg:${index}`;
    const exitCode = asNumber(rec.exitCode);
    const failed =
      rec.isError === true ||
      rec.status === 'failed' ||
      rec.state === 'failed' ||
      (exitCode !== undefined && exitCode !== 0);
    if (failed) anyFailed = true;

    const label = asString(rec.label) || asString(rec.agent) || `Agent ${index + 1}`;
    const fallbackText = asString(rec.finalOutput) ?? asString(rec.output) ?? asString(rec.text);
    const messages = Array.isArray(rec.messages) ? rec.messages : undefined;

    agents.push({
      index,
      agentId,
      label,
      phaseIndex: 0,
      phaseTitle: 'Agents',
      model: asString(rec.model) ?? null,
      state: failed ? 'failed' : 'completed',
      queuedAt: input.startedAt,
      startedAt: input.startedAt,
      lastProgressAt: input.endedAt,
      endedAt: input.endedAt,
      durationMs:
        input.startedAt !== null && input.endedAt !== null
          ? Math.max(0, input.endedAt - input.startedAt)
          : null,
      tokens: null,
      toolCalls: null,
      promptPreview: asString(rec.task) ?? null,
      resultPreview: fallbackText ?? null,
      error: failed ? (asString(rec.error) ?? fallbackText ?? 'failed') : null,
      canDrillDown: Boolean((messages && messages.length > 0) || fallbackText),
    });

    transcripts.set(agentId, { messages, fallbackText });
  });

  const status: SpawnStatus = anyFailed ? 'failed' : 'completed';
  const title =
    asString(input.details.label) ||
    asString(input.details.mode) ||
    (agents.length === 1 ? agents[0]!.label : 'Sub-agents');

  const workflow: DynamicWorkflowState = {
    runId: input.toolUseId,
    taskId: null,
    workflowName: title,
    tabs: ['ledger', 'timeline'],
    script: null,
    scriptLanguage: 'text',
    phases: [{ index: 0, title: 'Agents', kind: asString(input.details.mode) ?? null }],
    agents,
    totalTokens: null,
    totalToolCalls: null,
    summary: null,
  };

  return {
    spawn: {
      id: input.toolUseId,
      kind: 'workflow',
      title,
      subtitle: asString(input.details.mode) ?? null,
      status,
      parentToolUseId: null,
      toolUseId: input.toolUseId,
      stretches: endWork(beginWork(input.startedAt), input.endedAt),
      canReply: false,
      canStop: false,
      workflow,
    },
    transcripts,
  };
}

/** Validates an identifier passed to `/subagents-inspect-rpc` or `/subagents-stop`. */
export function isValidPiSubagentId(id: string): boolean {
  return id.length > 0 && PI_SUBAGENTS_ID_PATTERN.test(id);
}
