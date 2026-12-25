/**
 * Read-only observation and pure state derivation for Antigravity (`agy`) native swarms.
 *
 * All knowledge of agy's swarm file layout (`swarm/members.json`, `swarm/board.jsonl`,
 * `swarm/plan.json`, `messages/undelivered/`) lives here, sharing the polling loop in
 * `brain-watch.ts`.
 */
import type {
  JobStretch,
  Swarm,
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmStatus,
  SwarmSummary,
} from '../../drivers/sdk/index.js';
import { isAgyConversationId } from '../paths.js';
import { stepLastSeenAt, unwrapAgyToolArgs, type AgyTranscriptStep } from '../transcript.js';
import type { AgyAgentMessage } from './brain-records.js';

/** Default hysteresis hold before publishing a `working -> waiting` transition. */
export const defaultSwarmWaitingHoldMs = 1500;
/** Errors older than this without a newer step treat the agent as waiting. */
export const swarmErrorStaleMs = 15_000;

const monitorRolePattern = /^monitor(?:-\d+)?$/;
const narratorRolePattern = /^narrator(?:-\d+)?$/;
const donePostPattern =
  /^(@[A-Za-z0-9_-]+[\s,:–—-]*)*(?:\*\*|\*|_)?\[done\](?:\*\*|\*|_)?(?=\s|$)/i;
const stoppedNoticePattern =
  /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const messageStepPattern =
  /\[Message\] (?:timestamp=\S+ )?sender=(\S+) (?:priority=\S+ )?content=([\s\S]*)/;
const swarmBoardNoticePattern = /\[swarm\] new board message #\d+/;

export interface AgySwarmRosterMember {
  readonly name: string;
  readonly conversationId: string;
  readonly killed: boolean;
  readonly model: string | null;
  readonly desiredModel: string | null;
  readonly addedBy: string;
}

export interface AgySwarmRoster {
  readonly title: string | null;
  readonly members: readonly AgySwarmRosterMember[];
}

export interface AgySwarmBoardPost {
  readonly seq: number;
  readonly author: string;
  readonly rawText: string;
  readonly text: string;
  readonly at: number;
  readonly kind: string | null;
  readonly channel: string;
}

export interface AgySwarmPlan {
  readonly tasks: Readonly<Record<string, string>>;
}

export interface AgySwarmMemberRawState {
  readonly state: SwarmMemberState;
  /** True when the transition to `waiting` is definite and skips the 1.5s hold (cancel, restart, dead). */
  readonly immediate: boolean;
}

/**
 * Snapshot produced by the swarm reader for one poll or initial attach:
 * includes both the provider-neutral `Swarm` (for wire publication) and the coordinator's
 * own transcript state (for turn settling and wake-reply completion).
 */
export interface AgySwarmObservation {
  readonly summary: SwarmSummary;
  readonly messages: readonly SwarmMessage[];
  /** Member conversation IDs including the coordinator. */
  readonly memberConversationIds: ReadonlySet<string>;
  /** Roster member name by conversation ID (for approval `agentName` lookup). */
  readonly memberNameByConversationId: ReadonlyMap<string, string>;
  /** Coordinator's held state (`working` or `waiting`). */
  readonly coordinatorState: SwarmMemberState;
  /** Coordinator's raw `turnEnded` (unheld), used to advance the accounted turn-end step baseline. */
  readonly coordinatorTurnEnded: boolean;
  /** Coordinator's highest transcript step index, or -1 if none. */
  readonly coordinatorLatestStepIndex: number;
  /** Latest force-cancellation timestamp (epoch ms) observed in root inbox, or null. */
  readonly latestForceCancelMs: number | null;
}

export function isSwarmBoardNotice(content: string | null | undefined): boolean {
  return typeof content === 'string' && swarmBoardNoticePattern.test(content);
}

export function swarmMemberRole(name: string): SwarmMemberRole {
  if (monitorRolePattern.test(name)) return 'monitor';
  if (narratorRolePattern.test(name)) return 'narrator';
  return 'agent';
}

export function isSwarmHelperRole(role: SwarmMemberRole): boolean {
  return role === 'monitor' || role === 'narrator';
}

export function isDonePost(text: string): boolean {
  return donePostPattern.test(text.trim());
}

/**
 * Removes `[done]` markers (and optional surrounding emphasis like `**[done]**`) from board
 * message text outside fenced code blocks and inline backtick code spans.
 */
export function stripDoneMarker(text: string): string {
  const lines = text.split('\n');
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;

  const stripOutsideInlineCode = (line: string): string => {
    let result = '';
    let i = 0;
    let plainStart = 0;
    const flushPlain = (end: number) => {
      if (end <= plainStart) return;
      const segment = line.slice(plainStart, end);
      result += segment.replace(/(?:\*\*|\*|_)?\[done\](?:\*\*|\*|_)?/gi, '');
    };
    while (i < line.length) {
      if (line[i] === '`') {
        let tickEnd = i;
        while (tickEnd < line.length && line[tickEnd] === '`') tickEnd += 1;
        const ticks = line.slice(i, tickEnd);
        const closeIdx = line.indexOf(ticks, tickEnd);
        if (closeIdx >= 0) {
          flushPlain(i);
          result += line.slice(i, closeIdx + ticks.length);
          i = closeIdx + ticks.length;
          plainStart = i;
          continue;
        }
        i = tickEnd;
        continue;
      }
      i += 1;
    }
    flushPlain(line.length);
    return result.replace(/[ \t]{2,}/g, ' ').replace(/^[ \t]+|[ \t]+$/g, '');
  };

  const out: string[] = [];
  for (const line of lines) {
    const trimmed = line.trimStart();
    const fenceMatch = /^(`{3,}|~{3,})/.exec(trimmed);
    if (fenceMatch) {
      const marker = fenceMatch[1]!;
      if (!inFence) {
        inFence = true;
        fenceChar = marker[0]!;
        fenceLen = marker.length;
      } else if (
        marker[0] === fenceChar &&
        marker.length >= fenceLen &&
        trimmed.slice(marker.length).trim() === ''
      ) {
        inFence = false;
      }
      out.push(line);
      continue;
    }
    if (inFence) {
      out.push(line);
      continue;
    }
    out.push(stripOutsideInlineCode(line));
  }
  return out.join('\n').trim();
}

/**
 * Converts agy's board post `time` (host local time in whole seconds with no timezone, e.g.
 * `"2026-12-22 14:08:12"`) into an epoch millisecond instant.
 */
export function parseSwarmBoardTime(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value !== 'string') return 0;
  const trimmed = value.trim();
  if (trimmed === '') return 0;
  const normalized = trimmed.includes('T') ? trimmed : trimmed.replace(' ', 'T');
  const parsed = Date.parse(normalized);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/** Parses `swarm/members.json`. Returns `null` if malformed, missing `members`, or missing a usable `coordinator`. */
export function parseSwarmMembers(raw: string): AgySwarmRoster | null {
  const record = parseJsonObject(raw);
  if (record === null) return null;
  if (!isPlainObject(record.members)) return null;
  const title =
    typeof record.title === 'string' && record.title.trim() !== '' ? record.title.trim() : null;
  const members: AgySwarmRosterMember[] = [];
  for (const [name, entry] of Object.entries(record.members)) {
    if (!isPlainObject(entry)) continue;
    const convId = entry.conversation_id;
    if (typeof convId !== 'string' || !isAgyConversationId(convId)) continue;
    members.push({
      name,
      conversationId: convId,
      killed: entry.killed === true,
      model: nonEmptyStringOrNull(entry.model),
      desiredModel: nonEmptyStringOrNull(entry.desired_model),
      addedBy: nonEmptyStringOrNull(entry.added_by) ?? 'coordinator',
    });
  }
  if (!members.some((member) => member.name === 'coordinator')) return null;
  return { title, members };
}

/** Parses `swarm/board.jsonl`, tolerating torn lines and skipping `control` entries. */
export function parseSwarmBoard(raw: string): readonly AgySwarmBoardPost[] {
  const posts: AgySwarmBoardPost[] = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const record = parseJsonObject(line);
    if (record === null) continue;
    if (record.control !== undefined && record.control !== null && record.control !== false) {
      continue;
    }
    if (
      typeof record.seq !== 'number' ||
      !Number.isInteger(record.seq) ||
      record.seq < 0 ||
      typeof record.agent !== 'string' ||
      typeof record.text !== 'string'
    ) {
      continue;
    }
    posts.push({
      seq: record.seq,
      author: record.agent,
      rawText: record.text,
      text: stripDoneMarker(record.text),
      at: parseSwarmBoardTime(record.time),
      kind: nonEmptyStringOrNull(record.kind),
      channel: nonEmptyStringOrNull(record.channel) ?? 'main',
    });
  }
  return posts;
}

/** Parses `swarm/plan.json`, extracting only `tasks[name]` strings. */
export function parseSwarmPlan(raw: string): AgySwarmPlan | null {
  const record = parseJsonObject(raw);
  if (record === null) return null;
  const rawTasks = objectOf(record.tasks);
  const tasks: Record<string, string> = {};
  for (const [name, value] of Object.entries(rawTasks)) {
    if (typeof value === 'string' && value.trim() !== '') {
      tasks[name] = value.trim();
    }
  }
  return { tasks };
}

/** The task a call's result was handed to, when the command went on in the background. */
export const backgroundTaskId = (step: AgyTranscriptStep) =>
  step.status === 'RUNNING'
    ? /background task with task id: (\S+)/.exec(step.content ?? '')?.[1]
    : undefined;

/** Whether this message says the background task was cancelled, by itself or with all others. */
export function isTaskCancelledMessage(step: AgyTranscriptStep, taskId: string): boolean {
  if (step.type !== 'SYSTEM_MESSAGE') return false;
  const content = messageStepPattern.exec(step.content ?? '')?.[2] ?? '';
  return (
    stoppedNoticePattern.test(content) || content.startsWith(`Task id "${taskId}" was canceled`)
  );
}

/** A step agy writes for its own UI; it is no part of a turn. */
export const isUiOnlyStep = (step: AgyTranscriptStep): boolean =>
  step.type === 'SYSTEM_MESSAGE' &&
  step.source === 'SYSTEM_SDK' &&
  step.status === 'DONE' &&
  !step.error &&
  !step.content;

/**
 * Port of agy's `turnEnded()`: the newest non-UI-only step is a `PLANNER_RESPONSE` with no
 * tool calls, or a complete tool batch whose `swarm_wait` result has status `DONE`.
 */
export function isSwarmTurnEnded(steps: readonly AgyTranscriptStep[]): boolean {
  const results: AgyTranscriptStep[] = [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const step = steps[i]!;
    if (isUiOnlyStep(step)) continue;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return false;
    if (step.toolCalls.length === 0) return results.length === 0;
    const waitIdx = step.toolCalls.findIndex((call) => call.name === 'swarm_wait');
    return (
      waitIdx >= 0 && results.length >= step.toolCalls.length && results[waitIdx]?.status === 'DONE'
    );
  }
  return false;
}

/**
 * When the newest stretch of work began: the first timed step of the newest turn, ended or not. A
 * turn cut off by a cancellation or an agy restart never ends in the transcript, so a step after
 * `stopMs` opens a new stretch as well. `null` when that stretch has no timed step after `stopMs`.
 *
 * One forward pass; its turn boundaries match `isSwarmTurnEnded`.
 */
export function latestSwarmStretchStart(
  steps: readonly AgyTranscriptStep[],
  stopMs: number,
): number | null {
  let start: number | null = null;
  let ended = false;
  let calls: AgyTranscriptStep['toolCalls'] | null = null;
  let results: AgyTranscriptStep[] = [];
  for (const step of steps) {
    if (isUiOnlyStep(step)) continue;
    const isResult = step.type === 'GENERIC';
    // A result still belongs to the turn that made the call, even past its end.
    if (ended && !isResult) start = null;
    if (step.createdAt !== null && step.createdAt > stopMs) start ??= step.createdAt;

    if (isResult) {
      results.push(step);
    } else {
      calls = step.type === 'PLANNER_RESPONSE' ? step.toolCalls : null;
      results = [];
    }
    if (calls === null) ended = false;
    else if (calls.length === 0) ended = results.length === 0;
    else {
      const waitIdx = calls.findIndex((call) => call.name === 'swarm_wait');
      ended = waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === 'DONE';
    }
  }
  return start;
}

/**
 * Port of agy's `backgroundCommands()`: non-daemon `run_command` tasks handed to the background
 * whose completion or cancellation has not been reported yet.
 */
export function runningSwarmBackgroundCommands(
  steps: readonly AgyTranscriptStep[],
  undelivered: readonly AgyAgentMessage[],
): readonly string[] {
  const running = new Map<string, string>();
  let calls: AgyTranscriptStep['toolCalls'] = [];
  let plannerStepIndex = Number.NaN;

  const stop = (sender: string | null, content: string) => {
    if (stoppedNoticePattern.test(content)) running.clear();
    if (sender && content.startsWith(`Task id "${sender}" `)) running.delete(sender);
  };

  for (const step of steps) {
    const content = step.content ?? '';
    if (step.type === 'PLANNER_RESPONSE') {
      calls = step.toolCalls;
      plannerStepIndex = step.stepIndex ?? Number.NaN;
    } else if (step.type === 'GENERIC') {
      const callIdx =
        step.stepIndex !== null && !Number.isNaN(plannerStepIndex)
          ? step.stepIndex - plannerStepIndex - 1
          : -1;
      const call = callIdx >= 0 ? calls[callIdx] : undefined;
      if (call?.name === 'manage_task' && step.status === 'DONE') {
        const args = unwrapAgyToolArgs(call.args);
        if (args.Action === 'kill' && typeof args.TaskId === 'string') {
          const targetId = args.TaskId;
          for (const id of running.keys()) {
            if (id.endsWith(targetId)) running.delete(id);
          }
        }
      }
      const bgId = backgroundTaskId(step);
      if (bgId && call?.name === 'run_command') {
        const args = unwrapAgyToolArgs(call.args);
        if (args.IsDaemon !== true && args.IsDaemon !== 'true') {
          const label =
            (typeof args.toolSummary === 'string' && args.toolSummary) ||
            (typeof args.CommandLine === 'string' && args.CommandLine) ||
            bgId;
          running.set(bgId, label);
        }
      }
    } else if (step.type === 'SYSTEM_MESSAGE') {
      const match = messageStepPattern.exec(content);
      if (match) stop(match[1] ?? null, match[2] ?? '');
    }
  }

  for (const msg of undelivered) {
    stop(msg.sender, msg.content ?? '');
  }
  return [...running.values()];
}

export function latestForceCancelTimestamp(messages: readonly AgyAgentMessage[]): number | null {
  let latest: number | null = null;
  for (const message of messages) {
    if (!message.isForceCancelNotice || message.timestamp === null) continue;
    if (latest === null || message.timestamp > latest) latest = message.timestamp;
  }
  return latest;
}

/**
 * Derives one member's raw working/waiting/removed state in the exact rule order from
 * `phase-02-swarm-runtime.md` / `reader.mjs`.
 */
export function deriveSwarmMemberRawState(input: {
  readonly killed: boolean;
  readonly steps: readonly AgyTranscriptStep[] | null;
  readonly undelivered: readonly AgyAgentMessage[];
  readonly forceCancelMs: number | null;
  readonly processStartedAtMs: number | null;
  readonly alive: boolean;
  readonly nowMs: number;
}): AgySwarmMemberRawState {
  // 1. killed in the roster: removed (immediate).
  if (input.killed) return { state: 'removed', immediate: true };
  // 2. No transcript yet: working because it is starting (unless agy is not running).
  if (input.steps === null || input.steps.length === 0) {
    return input.alive
      ? { state: 'working', immediate: false }
      : { state: 'waiting', immediate: true };
  }
  // 3. agy not running: waiting (immediate).
  if (!input.alive) return { state: 'waiting', immediate: true };
  // 4. Turn ended -> waiting unless a non-daemon background command is still running.
  const ended = isSwarmTurnEnded(input.steps);
  if (ended && runningSwarmBackgroundCommands(input.steps, input.undelivered).length === 0) {
    return { state: 'waiting', immediate: false };
  }
  // 5. Turn not ended (or background command still open): check stale error, force cancellation, or restart.
  let last: AgyTranscriptStep | undefined;
  for (let i = input.steps.length - 1; i >= 0; i -= 1) {
    const step = input.steps[i]!;
    if (!isUiOnlyStep(step)) {
      last = step;
      break;
    }
  }
  if (last === undefined) return { state: 'working', immediate: false };
  if (
    last.type === 'ERROR_MESSAGE' &&
    last.createdAt !== null &&
    input.nowMs - last.createdAt > swarmErrorStaleMs
  ) {
    return { state: 'waiting', immediate: false };
  }
  const stopMs = Math.max(input.processStartedAtMs ?? 0, input.forceCancelMs ?? 0);
  if (stopMs > 0 && last.createdAt !== null && last.createdAt <= stopMs) {
    return { state: 'waiting', immediate: true };
  }
  return { state: 'working', immediate: false };
}

/** Tracks per-agent `working -> waiting` hold timers so agents do not flicker between steps. */
export class SwarmWaitingHold {
  private readonly published = new Map<string, SwarmMemberState>();
  private readonly waitingSince = new Map<string, number>();

  constructor(private readonly holdMs: number = defaultSwarmWaitingHoldMs) {}

  resolve(key: string, raw: AgySwarmMemberRawState, nowMs: number): SwarmMemberState {
    if (raw.state === 'removed') {
      this.waitingSince.delete(key);
      this.published.set(key, 'removed');
      return 'removed';
    }
    if (raw.state === 'working') {
      this.waitingSince.delete(key);
      this.published.set(key, 'working');
      return 'working';
    }
    // raw.state === 'waiting'
    const prev = this.published.get(key);
    if (raw.immediate || prev === undefined || prev !== 'working' || this.holdMs <= 0) {
      this.waitingSince.delete(key);
      this.published.set(key, 'waiting');
      return 'waiting';
    }
    const since = this.waitingSince.get(key);
    if (since === undefined) {
      this.waitingSince.set(key, nowMs);
      return 'working';
    }
    if (nowMs - since < this.holdMs) {
      return 'working';
    }
    this.waitingSince.delete(key);
    this.published.set(key, 'waiting');
    return 'waiting';
  }

  reset(): void {
    this.published.clear();
    this.waitingSince.clear();
  }
}

/** The first brief that names this member or its group; also its place in the join order. */
function findBriefSeq(name: string, posts: readonly AgySwarmBoardPost[]): number | null {
  const group = name.replace(/-\d+$/, '');
  const exact = new RegExp(`^@${escapeRegExp(name)}(?![\\w-])`);
  const grouped = new RegExp(`^@${escapeRegExp(group)}(?![\\w-])`);
  const post = posts.find(
    (p) => p.kind === 'brief' && (exact.test(p.rawText) || grouped.test(p.rawText)),
  );
  return post?.seq ?? null;
}

function latestStepModel(steps: readonly AgyTranscriptStep[] | null): string | null {
  if (steps === null) return null;
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const model = steps[i]!.model;
    if (typeof model === 'string' && model.trim() !== '') return model.trim();
  }
  return null;
}

function firstStepTimestamp(steps: readonly AgyTranscriptStep[] | null): number | null {
  if (steps === null) return null;
  for (const step of steps) {
    if (step.createdAt !== null) return step.createdAt;
  }
  return null;
}

function latestStepTimestamp(steps: readonly AgyTranscriptStep[] | null): number | null {
  if (steps === null) return null;
  let latest: number | null = null;
  for (const step of steps) {
    const at = stepLastSeenAt(step);
    if (at !== null && (latest === null || at > latest)) latest = at;
  }
  return latest;
}

/** Whether an agent stopped mid-turn, by neither finishing nor failing. */
function isCutOffMidTurn(steps: readonly AgyTranscriptStep[] | null): boolean {
  const last = steps?.findLast((step) => !isUiOnlyStep(step));
  return (
    steps !== null &&
    last !== undefined &&
    last.type !== 'ERROR_MESSAGE' &&
    !isSwarmTurnEnded(steps)
  );
}

/**
 * When an agent that stopped with work unfinished was stopped: its first stop after its last step, if that was a force
 * cancellation. `null` when a restart came first, or nothing says.
 */
function cutOffAt(
  steps: readonly AgyTranscriptStep[] | null,
  inboxes: readonly AgyAgentMessage[],
  processStartedAtMs: number | null,
): number | null {
  const lastAt = steps?.findLast((step) => !isUiOnlyStep(step))?.createdAt ?? null;
  if (lastAt === null) return null;
  let first: { readonly at: number; readonly cancelled: boolean } | null = null;
  for (const message of inboxes) {
    const at = message.timestamp;
    if (!message.isSystemStopNotice || at === null || at < lastAt) continue;
    if (first === null || at < first.at) first = { at, cancelled: message.isForceCancelNotice };
  }
  if (first === null || !first.cancelled) return null;
  const restarted =
    processStartedAtMs !== null && processStartedAtMs > lastAt && processStartedAtMs < first.at;
  return restarted ? null : first.at;
}

function highestStepIndex(steps: readonly AgyTranscriptStep[] | null): number {
  if (steps === null) return -1;
  let highest = -1;
  for (const step of steps) {
    if (step.stepIndex !== null && step.stepIndex > highest) highest = step.stepIndex;
  }
  return highest;
}

/**
 * Builds the complete provider-neutral swarm observation from parsed files, transcripts and
 * inboxes. Pure given `hold` (pass a fresh `SwarmWaitingHold(0)` for initial attach/restart).
 */
export function buildSwarmObservation(input: {
  readonly roster: AgySwarmRoster;
  readonly posts: readonly AgySwarmBoardPost[];
  readonly plan: AgySwarmPlan | null;
  readonly transcripts: ReadonlyMap<string, readonly AgyTranscriptStep[] | null>;
  readonly rootInbox: readonly AgyAgentMessage[];
  readonly memberInboxes: ReadonlyMap<string, readonly AgyAgentMessage[]>;
  readonly undeliveredByConversation: ReadonlyMap<string, readonly AgyAgentMessage[]>;
  readonly anchorToolUseId: string | null;
  readonly alive: boolean;
  readonly processStartedAtMs: number | null;
  readonly nowMs: number;
  readonly hold: SwarmWaitingHold;
  readonly skipHold?: boolean | undefined;
}): AgySwarmObservation {
  const rootCancelMs = latestForceCancelTimestamp(input.rootInbox);
  const memberConversationIds = new Set<string>();
  const memberNameByConversationId = new Map<string, string>();

  let coordinatorRoster: AgySwarmRosterMember | undefined;
  const workerRosters: AgySwarmRosterMember[] = [];
  for (const member of input.roster.members) {
    memberConversationIds.add(member.conversationId);
    memberNameByConversationId.set(member.conversationId, member.name);
    if (member.name === 'coordinator') {
      coordinatorRoster = member;
    } else {
      workerRosters.push(member);
    }
  }

  const briefSeqs = new Map(
    workerRosters.map((member) => [member.name, findBriefSeq(member.name, input.posts)]),
  );
  const joinSeq = (name: string) => briefSeqs.get(name) ?? Number.MAX_SAFE_INTEGER;
  workerRosters.sort(
    (a, b) =>
      joinSeq(a.name) - joinSeq(b.name) ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );

  // Coordinator state (an absent coordinator never counts as starting/working)
  const coordSteps =
    coordinatorRoster !== undefined
      ? (input.transcripts.get(coordinatorRoster.conversationId) ?? null)
      : null;
  const coordUndelivered =
    coordinatorRoster !== undefined
      ? (input.undeliveredByConversation.get(coordinatorRoster.conversationId) ?? [])
      : [];
  const coordRaw: AgySwarmMemberRawState =
    coordinatorRoster === undefined
      ? { state: 'waiting', immediate: true }
      : deriveSwarmMemberRawState({
          killed: false,
          steps: coordSteps,
          undelivered: coordUndelivered,
          forceCancelMs: rootCancelMs,
          processStartedAtMs: input.processStartedAtMs,
          alive: input.alive,
          nowMs: input.nowMs,
        });
  const coordinatorState = input.hold.resolve(
    'coordinator',
    input.skipHold ? { ...coordRaw, immediate: true } : coordRaw,
    input.nowMs,
  );
  const coordinatorTurnEnded = coordSteps !== null && isSwarmTurnEnded(coordSteps);
  const coordinatorLatestStepIndex = highestStepIndex(coordSteps);

  // Worker members
  let latestForceCancelMs = rootCancelMs;
  let newestCountedActivityMs = latestStepTimestamp(coordSteps) ?? 0;
  /** The agents' own work, its cancellation and the board; the chat, and any Stop in it, goes on after the swarm. */
  let newestSwarmActivityMs: number | null = null;
  /** The end is known only when every agent stopped with work unfinished was cancelled at a recorded time. */
  let endUnrecorded = false;

  const members: SwarmMember[] = workerRosters.map((rosterMember) => {
    const role = swarmMemberRole(rosterMember.name);
    const steps = input.transcripts.get(rosterMember.conversationId) ?? null;
    const memberInbox = input.memberInboxes.get(rosterMember.conversationId) ?? [];
    const memberCancelMs = latestForceCancelTimestamp(memberInbox);
    const effectiveCancelMs =
      rootCancelMs !== null && memberCancelMs !== null
        ? Math.max(rootCancelMs, memberCancelMs)
        : (rootCancelMs ?? memberCancelMs);
    if (
      effectiveCancelMs !== null &&
      (latestForceCancelMs === null || effectiveCancelMs > latestForceCancelMs)
    ) {
      latestForceCancelMs = effectiveCancelMs;
    }
    const raw = deriveSwarmMemberRawState({
      killed: rosterMember.killed,
      steps,
      undelivered: input.undeliveredByConversation.get(rosterMember.conversationId) ?? [],
      forceCancelMs: effectiveCancelMs,
      processStartedAtMs: input.processStartedAtMs,
      alive: input.alive,
      nowMs: input.nowMs,
    });
    const state = input.hold.resolve(
      rosterMember.conversationId,
      input.skipHold ? { ...raw, immediate: true } : raw,
      input.nowMs,
    );
    if (!isSwarmHelperRole(role)) {
      const stepTs = latestStepTimestamp(steps);
      if (stepTs !== null && stepTs > newestCountedActivityMs) {
        newestCountedActivityMs = stepTs;
      }
      if (stepTs !== null) newestSwarmActivityMs = Math.max(newestSwarmActivityMs ?? 0, stepTs);
      const undelivered = input.undeliveredByConversation.get(rosterMember.conversationId) ?? [];
      if (
        state === 'waiting' &&
        steps !== null &&
        (isCutOffMidTurn(steps) ||
          // The stop itself is not a command finishing.
          runningSwarmBackgroundCommands(
            steps,
            undelivered.filter((message) => !message.isSystemStopNotice),
          ).length > 0)
      ) {
        const at = cutOffAt(steps, [...input.rootInbox, ...memberInbox], input.processStartedAtMs);
        if (at === null) endUnrecorded = true;
        else newestSwarmActivityMs = Math.max(newestSwarmActivityMs ?? 0, at);
      }
    }
    const job = input.plan?.tasks[rosterMember.name] ?? null;
    const model = latestStepModel(steps) ?? rosterMember.model ?? rosterMember.desiredModel ?? null;
    return {
      name: rosterMember.name,
      conversationId: rosterMember.conversationId,
      role,
      job,
      model,
      state,
      startedAt: firstStepTimestamp(steps),
      briefSeq: briefSeqs.get(rosterMember.name) ?? null,
      workingSince:
        state === 'working' && steps !== null
          ? latestSwarmStretchStart(
              steps,
              Math.max(input.processStartedAtMs ?? 0, effectiveCancelMs ?? 0),
            )
          : null,
    };
  });

  // Board messages & newest non-helper post
  let startedAt: number | null = null;
  let newestNonHelperPost: AgySwarmBoardPost | null = null;
  const messages: SwarmMessage[] = [];
  for (const post of input.posts) {
    if (post.at > 0 && (startedAt === null || post.at < startedAt)) {
      startedAt = post.at;
    }
    if (!isSwarmHelperRole(swarmMemberRole(post.author))) {
      newestNonHelperPost = post;
      if (post.at > newestCountedActivityMs) {
        newestCountedActivityMs = post.at;
      }
      if (post.at > 0) newestSwarmActivityMs = Math.max(newestSwarmActivityMs ?? 0, post.at);
    }
    messages.push({
      seq: post.seq,
      author: post.author,
      text: post.text,
      at: post.at,
    });
  }

  const anyCountedAgentWorking = members.some(
    (member) => !isSwarmHelperRole(member.role) && member.state === 'working',
  );
  const working = coordinatorState === 'working' || anyCountedAgentWorking;

  const closingPost =
    newestNonHelperPost !== null &&
    newestNonHelperPost.author === 'coordinator' &&
    isDonePost(newestNonHelperPost.rawText)
      ? newestNonHelperPost
      : null;

  let status: SwarmStatus;
  if (working) {
    status = 'live';
  } else if (latestForceCancelMs !== null && latestForceCancelMs >= newestCountedActivityMs) {
    status = 'stopped';
  } else if (closingPost !== null) {
    status = 'finished';
  } else {
    status = 'idle';
  }

  let span: JobStretch;
  if (anyCountedAgentWorking) {
    span = { state: 'running', startedAt };
  } else if (closingPost !== null && closingPost.at > 0) {
    span = { state: 'ended', startedAt, endedAt: closingPost.at };
  } else if (newestSwarmActivityMs === null || endUnrecorded) {
    span = { state: 'endUnknown', startedAt, lastSeenAt: newestSwarmActivityMs };
  } else {
    span = { state: 'ended', startedAt, endedAt: newestSwarmActivityMs };
  }

  return {
    summary: {
      title: input.roster.title,
      anchorToolUseId: input.anchorToolUseId,
      status,
      working,
      span,
      members,
    },
    messages,
    memberConversationIds,
    memberNameByConversationId,
    coordinatorState,
    coordinatorTurnEnded,
    coordinatorLatestStepIndex,
    latestForceCancelMs,
  };
}

export function swarmObservationToWire(observation: AgySwarmObservation): Swarm {
  return {
    ...observation.summary,
    messages: observation.messages,
  };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseJsonObject(raw: string): Readonly<Record<string, unknown>> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

const emptyRecord: Readonly<Record<string, unknown>> = Object.freeze({});
const objectOf = (value: unknown): Readonly<Record<string, unknown>> =>
  isPlainObject(value) ? value : emptyRecord;

const nonEmptyStringOrNull = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
