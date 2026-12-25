/**
 * What the Overview, the right sidebar and the workflow visualizer derive from the session's spawns:
 * the Overview's groups, a workflow's phases and agents, and the Timeline's bar geometry; plus
 * whether the approved-plan strip's build is the turn running now. Pure, so the rules are tested
 * without a DOM.
 */
import type {
  JobStretchWire,
  LiveSdkEntryWire,
  SpawnKindWire,
  SpawnRecordWire,
} from '@isagi/shared/contracts';

import { activityCopy } from '../../copy/index.js';
import type { ChatSession } from './reducer.js';
import { formatWholeSeconds } from './transcript.js';

type DynamicWorkflow = NonNullable<SpawnRecordWire['workflow']>;
export type WorkflowAgent = DynamicWorkflow['agents'][number];

/** The Overview's sections, in order. */
const spawnGroupOrder: readonly SpawnKindWire[] = ['subagent', 'workflow', 'shell'];

/** Maximum items a section shows in one flat list before finished items tuck into `Finished`. */
const OVERVIEW_FLAT_LIMIT = 5;

export interface SpawnGroup {
  readonly kind: SpawnKindWire;
  /** Running spawns, most recently started first. */
  readonly running: readonly SpawnRecordWire[];
  /** Finished spawns (completed, failed, stopped), most recently active first. */
  readonly finished: readonly SpawnRecordWire[];
  /** True when the section exceeds `OVERVIEW_FLAT_LIMIT` and has finished items to tuck away. */
  readonly splitFinished: boolean;
}

/**
 * The non-empty Overview sections. Within each section, running spawns lead (most recently started
 * first) followed by finished spawns (most recently active first). Once a section exceeds
 * `OVERVIEW_FLAT_LIMIT`, finished items split into a collapsible `Finished` sub-group while all
 * running items remain visible.
 */
export function spawnGroups(spawns: readonly SpawnRecordWire[]): readonly SpawnGroup[] {
  return spawnGroupOrder.flatMap((kind) => {
    const list = spawns.filter((spawn) => spawn.kind === kind);
    if (list.length === 0) return [];
    const running = list
      .filter((spawn) => spawn.status === 'running')
      .sort((left, right) => (workingSince(right) ?? 0) - (workingSince(left) ?? 0));
    const finished = list
      .filter((spawn) => spawn.status !== 'running')
      .sort((left, right) => (spawnLastActivityAt(right) ?? 0) - (spawnLastActivityAt(left) ?? 0));
    return [
      {
        kind,
        running,
        finished,
        splitFinished: list.length > OVERVIEW_FLAT_LIMIT && finished.length > 0,
      },
    ];
  });
}

export const runningCount = (spawns: readonly SpawnRecordWire[]) =>
  spawns.filter((spawn) => spawn.status === 'running').length;

/** What stands in the way of an action that replaces the conversation; `swarm` when only that does. */
export type ReplacementBlock = 'busy' | 'swarm';

/**
 * Why rewind and `/resume` are refused right now, matching the runtime's own guard; `null` when they
 * are allowed. Not for sending: a chat whose swarm still works takes messages as usual.
 */
export function replacementBlock(
  session: Pick<ChatSession, 'busy' | 'activeInteraction' | 'backgroundTasks' | 'spawns' | 'swarm'>,
): ReplacementBlock | null {
  if (
    session.busy ||
    session.activeInteraction !== null ||
    session.backgroundTasks > 0 ||
    runningCount(session.spawns) > 0
  ) {
    return 'busy';
  }
  return session.swarm?.working === true ? 'swarm' : null;
}

/** When a spawn's newest stretch of work began, or `null` when that is not known. */
export const workingSince = (spawn: SpawnRecordWire): number | null =>
  spawn.stretches.at(-1)?.startedAt ?? null;

/** The newest known moment of a spawn's work: its end, the last sign of it, or its start. */
export function spawnLastActivityAt(spawn: SpawnRecordWire): number | null {
  const times = spawn.stretches.flatMap((stretch) => [
    stretch.startedAt,
    stretch.state === 'ended' ? stretch.endedAt : null,
    stretch.state === 'endUnknown' ? stretch.lastSeenAt : null,
  ]);
  return times.findLast((at) => at !== null) ?? null;
}

export interface JobElapsed {
  readonly ms: number;
  /** Part of the work is not timed, so `ms` is a minimum. */
  readonly atLeast: boolean;
}

/**
 * How long a job has worked: its stretches added up, without the gaps between them. `null` when none
 * of it is timed.
 */
export function jobElapsed(stretches: readonly JobStretchWire[], now: number): JobElapsed | null {
  let ms: number | null = null;
  let atLeast = false;
  for (const stretch of stretches) {
    const until =
      stretch.state === 'running'
        ? now
        : stretch.state === 'ended'
          ? stretch.endedAt
          : stretch.lastSeenAt;
    if (stretch.state === 'endUnknown' || stretch.startedAt === null) atLeast = true;
    if (stretch.startedAt === null || until === null) continue;
    ms = (ms ?? 0) + Math.max(0, until - stretch.startedAt);
  }
  return ms === null ? null : { ms, atLeast };
}

/** `9m 04s`, `<1s`, or `at least 1m 00s` when that is all that is known. */
export function jobTimeText(elapsed: JobElapsed): string {
  const text = formatWholeSeconds(elapsed.ms) ?? '<1s';
  return elapsed.atLeast ? activityCopy.time.atLeast(text) : text;
}

/**
 * Whether a workflow reports per-agent progress (a Ledger or Timeline). A script-only workflow
 * (Antigravity's) never lists agents, so an agent count there says nothing.
 */
export const workflowTracksAgents = (workflow: DynamicWorkflow) =>
  workflow.tabs.includes('ledger') || workflow.tabs.includes('timeline');

interface SpawnRunView {
  readonly status: SpawnRecordWire['status'];
  readonly running: boolean;
  /** How long it worked (until `now` while running); `null` when that is not known. */
  readonly elapsedMs: number | null;
  /** Part of the work is not timed, so `elapsedMs` is a minimum. */
  readonly atLeast: boolean;
}

/**
 * A spawn's state and elapsed time, from the spawn record itself. The row, the Overview and the
 * sidebar all read this one record, so they cannot disagree.
 */
export function spawnRunView(spawn: SpawnRecordWire, now: number): SpawnRunView {
  const elapsed = jobElapsed(spawn.stretches, now);
  return {
    status: spawn.status,
    running: spawn.status === 'running',
    elapsedMs: elapsed?.ms ?? null,
    atLeast: elapsed?.atLeast ?? false,
  };
}

/**
 * Whether the approved plan's build is the turn running now, so the strip may say `building`. The
 * build is the turn the plan was approved in (Claude continues it) or the one the harness starts
 * right after approval (Codex and Antigravity send their own follow-up, which is not a prompt
 * Isagi stamps). So the latest prompt the user sent through Isagi (stamped with `createdAt`)
 * decides: sent before the approval, its turn is the build; sent after, a later turn is running.
 * Steers join the running turn rather than open one. Without a stamped prompt (history restored
 * from the harness after a restart) there is no evidence of a build in progress.
 */
export function approvedPlanBuilding(
  session: Pick<ChatSession, 'busy' | 'approvedPlan' | 'history'>,
): boolean {
  const plan = session.approvedPlan;
  if (!session.busy || plan === null) return false;
  for (let index = session.history.length - 1; index >= 0; index -= 1) {
    const entry = session.history[index];
    if (
      entry === undefined ||
      entry._tag !== 'prompt' ||
      entry.parentToolUseId !== null ||
      entry.isMeta ||
      entry.delivery === 'steer' ||
      entry.createdAt === undefined
    ) {
      continue;
    }
    return entry.createdAt <= plan.approvedAt;
  }
  return false;
}

/**
 * The tool use a spawn's thread hangs from: a sub-agent's entries carry the spawning call's
 * `toolUseId` as their parent. A sub-agent spawn's id is that call's id; any other spawn is found
 * through the call that names it.
 */
export function spawnThreadParent(
  history: readonly LiveSdkEntryWire[],
  spawn: SpawnRecordWire,
): string {
  for (const entry of history) {
    if (entry._tag === 'toolCall' && entry.spawnId === spawn.id) return entry.toolUseId;
  }
  return spawn.id;
}

export interface WorkflowPhaseView {
  readonly index: number;
  readonly title: string;
  readonly kind: string | null;
  readonly agents: readonly WorkflowAgent[];
  readonly state: 'queued' | 'running' | 'completed' | 'failed';
  readonly durationMs: number | null;
}

/** Phases with their agents, in phase order; agents with no listed phase get one of their own. */
export function workflowPhases(
  workflow: DynamicWorkflow,
  now: number,
): readonly WorkflowPhaseView[] {
  const byIndex = new Map<
    number,
    { title: string; kind: string | null; agents: WorkflowAgent[] }
  >();
  for (const phase of workflow.phases) {
    byIndex.set(phase.index, { title: phase.title, kind: phase.kind, agents: [] });
  }
  for (const agent of workflow.agents) {
    const phase = byIndex.get(agent.phaseIndex) ?? {
      title: agent.phaseTitle,
      kind: null,
      agents: [],
    };
    phase.agents.push(agent);
    byIndex.set(agent.phaseIndex, phase);
  }
  return [...byIndex.entries()]
    .sort(([left], [right]) => left - right)
    .map(([index, phase]) => {
      const agents = [...phase.agents].sort((left, right) => left.index - right.index);
      const states = agents.map((agent) => agent.state);
      const state = states.includes('failed')
        ? 'failed'
        : states.includes('running')
          ? 'running'
          : states.length > 0 && states.every((value) => value === 'completed')
            ? 'completed'
            : states.includes('completed')
              ? 'running'
              : 'queued';
      const starts = agents.flatMap((agent) => (agent.startedAt === null ? [] : [agent.startedAt]));
      const ends = agents.map((agent) => agentEnd(agent, now));
      const durationMs = starts.length === 0 ? null : Math.max(...ends) - Math.min(...starts);
      return { index, title: phase.title, kind: phase.kind, agents, state, durationMs };
    });
}

const agentEnd = (agent: WorkflowAgent, now: number, fallback: number = now) =>
  agent.endedAt ??
  (agent.state === 'running' ? now : (agent.lastProgressAt ?? agent.startedAt ?? fallback));

/** How long an agent has run (or ran), or `null` before it started. */
export function agentDurationMs(agent: WorkflowAgent, now: number): number | null {
  if (agent.durationMs !== null) return agent.durationMs;
  if (agent.startedAt === null) return null;
  return Math.max(0, agentEnd(agent, now) - agent.startedAt);
}

interface TimelineBar {
  readonly agent: WorkflowAgent;
  readonly leftPct: number;
  readonly widthPct: number;
}

/**
 * The Timeline's bars. `t0` is the earliest queue (or start) time and `tEnd` the latest bar end;
 * each bar spans its agent's start to end on that scale, at least 2% wide. One end function serves
 * both, so a running agent (which ends at `now`) never overflows the scale.
 */
export function timelineBars(
  { stretches, workflow }: Pick<SpawnRecordWire, 'stretches'> & { workflow: DynamicWorkflow },
  now: number,
): readonly TimelineBar[] {
  const agents = [...workflow.agents].sort((left, right) => left.index - right.index);
  const starts = [stretches[0]?.startedAt ?? null]
    .concat(agents.map((agent) => agent.queuedAt ?? agent.startedAt))
    .filter((at) => at !== null);
  const t0 = starts.length === 0 ? now : Math.min(...starts);
  const startOf = (agent: WorkflowAgent) => agent.startedAt ?? agent.queuedAt ?? t0;
  const endOf = (agent: WorkflowAgent) => agentEnd(agent, now, startOf(agent));
  const last = stretches.at(-1);
  const runEnd = last?.state === 'ended' ? last.endedAt : t0;
  const tEnd = Math.max(t0, ...agents.map(endOf), runEnd);
  const span = Math.max(1, tEnd - t0);
  return agents.map((agent) => {
    const start = startOf(agent);
    const end = endOf(agent);
    const leftPct = Math.min(100, Math.max(0, ((start - t0) / span) * 100));
    const widthPct = Math.min(100 - leftPct, Math.max(2, ((end - start) / span) * 100));
    return { agent, leftPct, widthPct };
  });
}

/**
 * Character offset in `log` where output written after `cleared` begins. Works even after the
 * runtime trims `log` from the front at its tail cap by running KMP in O(min(|cleared|, |log|))
 * time to find the longest suffix of `cleared` that still prefixes `log` (requiring at least 16
 * chars or the full cleared text so a rolled-over buffer does not match on a short coincidence).
 */
export function clearedOutputStart(log: string, cleared: string | null): number {
  if (cleared === null || cleared.length === 0) return 0;
  if (log.startsWith(cleared)) return cleared.length;
  const maxOverlap = Math.min(cleared.length, log.length);
  const minOverlap = Math.min(cleared.length, 16);
  if (maxOverlap < minOverlap) return 0;

  // Build KMP prefix table over `log[0 .. maxOverlap - 1]`.
  const pi = new Int32Array(maxOverlap);
  for (let i = 1, k = 0; i < maxOverlap; i += 1) {
    const ch = log.charCodeAt(i);
    while (k > 0 && log.charCodeAt(k) !== ch) k = pi[k - 1]!;
    if (log.charCodeAt(k) === ch) k += 1;
    pi[i] = k;
  }

  // Stream the last `maxOverlap` chars of `cleared` through `pi` to get the longest suffix/prefix overlap.
  let matched = 0;
  for (let i = cleared.length - maxOverlap; i < cleared.length; i += 1) {
    const ch = cleared.charCodeAt(i);
    while (matched > 0 && log.charCodeAt(matched) !== ch) matched = pi[matched - 1]!;
    if (log.charCodeAt(matched) === ch) matched += 1;
  }
  return matched >= minOverlap ? matched : 0;
}
