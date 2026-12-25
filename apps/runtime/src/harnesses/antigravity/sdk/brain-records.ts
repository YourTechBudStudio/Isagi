/**
 * Pure parsing and classification of agy's `brain/` records: subagent records, inbox messages, `read.json`, wake
 * markers in `SYSTEM_MESSAGE` steps and upstream `ERROR_MESSAGE` text. The filesystem reads and the live watcher
 * built on these live in `brain-watch.ts`.
 */
import {
  beginWork,
  cutOffWork,
  endWork,
  isWorking,
  resumeWork,
  type JobStretches,
} from '../../drivers/sdk/index.js';
import { isAgyConversationId } from '../paths.js';
import { stepLastSeenAt, unwrapAgyToolArgs, type AgyTranscriptStep } from '../transcript.js';

export const subagentKilledState = 'SUBAGENT_STATE_KILLED';
export type AgySubagentNativeStatus = 'running' | 'completed' | 'stopped';
const systemStopNoticePattern = /All your subagents and background tasks have been stopped\b/i;
const forceCancelPattern = /force cancellation/i;
export const highMessagePriority = 'MESSAGE_PRIORITY_HIGH';
const lowMessagePriority = 'MESSAGE_PRIORITY_LOW';
/** The tools whose call spawns a subagent; the child's first inbox message names the call. */
const spawningTools = new Set(['invoke_subagent']);

export interface AgySubagentRecord {
  readonly conversationId: string;
  readonly typeName: string | null;
  readonly role: string | null;
  readonly state: string | null;
  readonly spawnStepIndex: number | null;
}

/** A `subagents/<childId>.json` record, or null when malformed or its ID is not a conversation ID. */
export function parseSubagentRecord(raw: string): AgySubagentRecord | null {
  const record = parseJsonObject(raw);
  if (record === null) return null;
  const id = record.conversationId;
  if (typeof id !== 'string' || !isAgyConversationId(id)) return null;
  const descriptor = objectOf(record.subagentDescriptor);
  return {
    conversationId: id,
    typeName: stringOrNull(descriptor.typeName),
    role: stringOrNull(descriptor.role),
    state: stringOrNull(record.state),
    spawnStepIndex: typeof record.spawnStepIndex === 'number' ? record.spawnStepIndex : null,
  };
}

export interface AgyAgentMessage {
  readonly id: string;
  readonly sender: string | null;
  readonly recipient: string | null;
  readonly priority: string | null;
  /** Epoch ms of the message's `timestamp`, or null when absent or unparseable. */
  readonly timestamp: number | null;
  /** Message content when present. */
  readonly content: string | null;
  /** The tool call that sent the message, when a tool did. */
  readonly toolCall: { readonly id: string; readonly name: string | null } | null;
  /** True when agy's system notice reports that all subagents and background tasks were stopped. */
  readonly isSystemStopNotice: boolean;
  /** True when agy's system stop notice was caused by a user force cancellation. */
  readonly isForceCancelNotice: boolean;
}

/** A `messages/<messageId>.json` record, or null when malformed. */
export function parseAgentMessage(raw: string): AgyAgentMessage | null {
  const record = parseJsonObject(raw);
  if (record === null || typeof record.id !== 'string') return null;
  const call = objectOf(objectOf(objectOf(record.sourceMetadata).tool).toolCall);
  const parsedTimestamp =
    typeof record.timestamp === 'string' ? Date.parse(record.timestamp) : Number.NaN;
  const sender = stringOrNull(record.sender);
  const content = stringOrNull(record.content);
  const isSystemStopNotice =
    sender === 'system' && content !== null && systemStopNoticePattern.test(content);
  return {
    id: record.id,
    sender,
    recipient: stringOrNull(record.recipient),
    priority: stringOrNull(record.priority),
    timestamp: Number.isNaN(parsedTimestamp) ? null : parsedTimestamp,
    content,
    toolCall: typeof call.id === 'string' ? { id: call.id, name: stringOrNull(call.name) } : null,
    isSystemStopNotice,
    isForceCancelNotice: isSystemStopNotice && forceCancelPattern.test(content),
  };
}

/** `read.json`: the IDs of delivered messages. */
export function parseReadMarkers(raw: string): ReadonlySet<string> {
  const record = parseJsonObject(raw);
  if (record === null) return new Set();
  return new Set(Object.entries(record).flatMap(([id, read]) => (read === true ? [id] : [])));
}

/** The call ID of the parent's spawning tool call, from the child's inbox: its earliest-named spawn message. */
export function spawningToolCallId(
  childInbox: readonly AgyAgentMessage[],
  parentConversationId: string,
): string | null {
  const fromParent = childInbox.filter(
    (message) => message.sender === parentConversationId && message.toolCall !== null,
  );
  const spawn =
    fromParent.find((message) => spawningTools.has(message.toolCall?.name ?? '')) ?? fromParent[0];
  return spawn?.toolCall?.id ?? null;
}

function latestMessageTimestamp(messages: readonly AgyAgentMessage[]): number | null {
  let latest: number | null = null;
  for (const message of messages) {
    if (message.timestamp !== null && (latest === null || message.timestamp > latest)) {
      latest = message.timestamp;
    }
  }
  return latest;
}

/**
 * Whether `childConversationId` has answered its parent's latest message.
 * - Never reported back (`replies.length === 0`): unfinished (`false`).
 * - Reported back, and a newer parent dispatch arrived (`latestDispatch > latestReply`):
 *   unfinished (`false`) UNLESS the child already produced a terminal step (`latestChildTerminalStepAt >= latestDispatch`,
 *   e.g. after a closing ack that needs no reply).
 * - Otherwise (including when timestamps are absent after at least one reply): finished (`true`).
 */
export function hasSubagentReportedBack(
  parentInbox: readonly AgyAgentMessage[],
  childInbox: readonly AgyAgentMessage[],
  parentConversationId: string,
  childConversationId: string,
  latestChildTerminalStepAt: number | null = null,
): boolean {
  const replies = parentInbox.filter((message) => message.sender === childConversationId);
  if (replies.length === 0) return false;
  const dispatches = childInbox.filter((message) => message.sender === parentConversationId);
  if (dispatches.length === 0) return true;
  const latestReply = latestMessageTimestamp(replies);
  const latestDispatch = latestMessageTimestamp(dispatches);
  if (latestReply !== null && latestDispatch !== null && latestDispatch > latestReply) {
    if (latestChildTerminalStepAt !== null && latestChildTerminalStepAt >= latestDispatch) {
      return true;
    }
    return false;
  }
  return true;
}

/**
 * Derives a subagent's native lifecycle status from `brain/` records:
 * - `'stopped'` when `state === SUBAGENT_STATE_KILLED`.
 * - `'completed'` when the child reported back (or finished a terminal step) for its latest dispatch.
 * - `'stopped'` when a system stop notice (server restart or user force cancellation) in the parent
 *   or root inbox occurred at or after the latest dispatch (or when timestamps are absent).
 * - `'running'` otherwise (including when a newer parent dispatch arrived after a stop notice).
 */
export function subagentNativeStatus(input: {
  readonly state: string | null;
  readonly parentInbox: readonly AgyAgentMessage[];
  readonly rootInbox?: readonly AgyAgentMessage[] | undefined;
  readonly childInbox: readonly AgyAgentMessage[];
  readonly parentConversationId: string;
  readonly childConversationId: string;
  readonly latestChildTerminalStepAt?: number | null | undefined;
}): AgySubagentNativeStatus {
  if (input.state === subagentKilledState) return 'stopped';
  if (
    hasSubagentReportedBack(
      input.parentInbox,
      input.childInbox,
      input.parentConversationId,
      input.childConversationId,
      input.latestChildTerminalStepAt ?? null,
    )
  ) {
    return 'completed';
  }
  const notices = [...input.parentInbox, ...(input.rootInbox ?? [])].filter(
    (message) => message.isSystemStopNotice,
  );
  if (notices.length > 0) {
    const latestStop = latestMessageTimestamp(notices);
    const dispatches = input.childInbox.filter(
      (message) => message.sender === input.parentConversationId,
    );
    const latestDispatch = latestMessageTimestamp(dispatches);
    if (latestStop === null || latestDispatch === null || latestStop >= latestDispatch) {
      return 'stopped';
    }
  }
  return 'running';
}

/** What one transcript step says about when its agent worked. */
export interface AgyStepTime {
  readonly at: number;
  /** The step ended the agent's turn: a reply without calls, or an error. */
  readonly terminal: boolean;
}

export const agyStepTimes = (steps: readonly AgyTranscriptStep[]): readonly AgyStepTime[] =>
  steps.flatMap((step) => {
    const at = stepLastSeenAt(step);
    const terminal =
      (step.type === 'PLANNER_RESPONSE' && step.status === 'DONE' && step.toolCalls.length === 0) ||
      step.type === 'ERROR_MESSAGE';
    return at === null ? [] : [{ at, terminal }];
  });

export const latestTerminalStepAt = (steps: readonly AgyStepTime[]): number | null =>
  steps.reduce<number | null>(
    (latest, step) => (step.terminal && step.at > (latest ?? -Infinity) ? step.at : latest),
    null,
  );

/**
 * When a subagent worked. Each parent dispatch puts it to work unless it still is; a reply or a turn's last step
 * finishes that stretch, at the newest sign of work in it. A force cancellation is a real end. A restart notice is
 * not: agy writes it when it comes back, so a stretch it cut off is only known to have lasted until its last step.
 */
export function subagentStretches(input: {
  readonly status: AgySubagentNativeStatus;
  readonly parentInbox: readonly AgyAgentMessage[];
  readonly rootInbox?: readonly AgyAgentMessage[] | undefined;
  readonly childInbox: readonly AgyAgentMessage[];
  readonly parentConversationId: string;
  readonly childConversationId: string;
  readonly steps: readonly AgyStepTime[];
}): JobStretches {
  type Kind = 'dispatch' | 'step' | 'finish' | 'cancel' | 'restart';
  const events: { readonly at: number; readonly kind: Kind }[] = [];
  const add = (at: number | null, kind: Kind) => {
    if (at !== null) events.push({ at, kind });
  };
  for (const message of input.childInbox) {
    if (message.sender === input.parentConversationId) add(message.timestamp, 'dispatch');
  }
  const dispatched = events.length > 0;
  for (const step of input.steps) add(step.at, step.terminal ? 'finish' : 'step');
  for (const message of input.parentInbox) {
    if (message.sender === input.childConversationId) add(message.timestamp, 'finish');
  }
  for (const message of [...input.parentInbox, ...(input.rootInbox ?? [])]) {
    if (message.isSystemStopNotice) {
      add(message.timestamp, message.isForceCancelNotice ? 'cancel' : 'restart');
    }
  }
  // Stable, so at the same moment a dispatch comes first and a stop last, as `subagentNativeStatus` reads them.
  events.sort((a, b) => a.at - b.at);

  let stretches: JobStretches = [];
  let lastSeenAt: number | null = null;
  let finished = false;
  const close = () => {
    stretches = finished ? endWork(stretches, lastSeenAt) : cutOffWork(stretches, lastSeenAt);
  };
  const open = (at: number) => {
    stretches = resumeWork(stretches, at);
    lastSeenAt = null;
    finished = false;
  };
  for (const { at, kind } of events) {
    const working = isWorking(stretches);
    if (kind === 'dispatch') {
      if (working && !finished) continue;
      close();
      open(at);
    } else if (kind === 'cancel' || kind === 'restart') {
      if (kind === 'cancel' && working && !finished) stretches = endWork(stretches, at);
      else close();
    } else {
      // Without a timed dispatch, the first step is the earliest sign of work.
      if (!working && dispatched) continue;
      if (!working) open(at);
      lastSeenAt = at;
      finished ||= kind === 'finish';
    }
  }
  if (input.status === 'running') {
    return isWorking(stretches) ? stretches : resumeWork(stretches, null);
  }
  if (stretches.length === 0) return cutOffWork(beginWork(null), null);
  close();
  return stretches;
}

/** A background command task whose mid-turn handoff agy wrote as a root `GENERIC` step. */
export interface AgyStartedBackgroundTask {
  readonly taskId: string;
  readonly createdAt: number | null;
  /** `Task Description:` line from agy's handoff (typically the command line), or null when absent. */
  readonly description: string | null;
  /** Initial `Log output:` preview from the handoff step, or `''` when absent. */
  readonly outputTail: string;
  /**
   * 0-based ordinal of this non-daemon `run_command` call in the root transcript (paired from
   * preceding `PLANNER_RESPONSE.toolCalls` in FIFO order), or null when unavailable (e.g. tailed
   * incrementally without prior planner steps).
   */
  readonly commandIndex: number | null;
}

/** A background command task whose completion wake agy wrote into the root `SYSTEM_MESSAGE`. */
export interface AgyCompletedBackgroundTask {
  readonly taskId: string;
  readonly status: 'completed' | 'failed';
  readonly output: string;
  /** When agy recorded the end, however much later the record was read. */
  readonly finishedAt: number | null;
}

/** Snapshot of background command handoffs, completions, and highest step index from the root transcript. */
export interface AgyBackgroundTaskRecords {
  readonly started: readonly AgyStartedBackgroundTask[];
  readonly completed: ReadonlyMap<string, AgyCompletedBackgroundTask>;
  /** When each task a stop notice ended was cancelled; `null` when a restart cut it off at an unrecorded time. */
  readonly stopped: ReadonlyMap<string, number | null>;
  readonly highestStepIndex: number;
}

const taskStartedHeader =
  /^(?:Created At:[^\n]*\n)?Tool is running as a background task with task id:\s*(\S+)/;
const taskDescriptionLine = /^Task Description:\s*(.+)$/m;
const taskLogOutputHeader = /^Log output:\r?\n([\s\S]*)$/m;

/**
 * Extracts mid-turn background command handoffs from root `GENERIC` steps in agy's transcript.
 * `agy acp` does not emit a `tool_call_update` when `WaitMsBeforeAsync` elapses; it writes the
 * handoff header (`Tool is running as a background task with task id: <id>`) only to `brain/`.
 * When full transcript steps including `PLANNER_RESPONSE`s are supplied, each handoff is also
 * tagged with its 0-based non-daemon `run_command` ordinal (`commandIndex`) for exact restore pairing.
 */
export function startedBackgroundTasks(
  steps: readonly AgyTranscriptStep[],
): readonly AgyStartedBackgroundTask[] {
  const found: AgyStartedBackgroundTask[] = [];
  const waiting: Array<number | null> = [];
  let commandOrdinal = 0;
  for (const step of steps) {
    if (step.type === 'PLANNER_RESPONSE') {
      for (const call of step.toolCalls) {
        const raw = unwrapAgyToolArgs(call.args);
        const isNonDaemonCmd = call.name === 'run_command' && raw.IsDaemon !== true;
        waiting.push(isNonDaemonCmd ? commandOrdinal++ : null);
      }
      continue;
    }
    if (step.type !== 'GENERIC') continue;
    const commandIndex = waiting.length > 0 ? (waiting.shift() ?? null) : null;
    if (step.content === null) continue;
    const match = taskStartedHeader.exec(step.content);
    if (match === null) continue;
    const taskId = match[1]!;
    const description = taskDescriptionLine.exec(step.content)?.[1]?.trim() ?? null;
    const outputTail = taskLogOutputHeader.exec(step.content)?.[1]?.trim() ?? '';
    found.push({
      taskId,
      createdAt: step.createdAt,
      description: description !== null && description !== '' ? description : null,
      outputTail,
      commandIndex,
    });
  }
  return found;
}

const taskFinishedHeader = /Task id "([^"]+)" finished with result:\s*([\s\S]*)$/;
const messageTimestamp = /\[Message\] timestamp=(\S+)/;

const messageBlockTime = (block: string): number | null => {
  const at = Date.parse(messageTimestamp.exec(block)?.[1] ?? '');
  return Number.isNaN(at) ? null : at;
};
const commandExitCodeLine = /^Command exited with code (\d+)\./m;

/**
 * Extracts background command completions from `SYSTEM_MESSAGE` steps in agy's root transcript.
 * Each `[Message]` block whose `content` carries `Task id "<id>" finished with result:` produces
 * one completion record; non-zero `Command exited with code N.` maps to `'failed'`.
 */
export function completedBackgroundTasks(
  steps: readonly AgyTranscriptStep[],
): readonly AgyCompletedBackgroundTask[] {
  const found: AgyCompletedBackgroundTask[] = [];
  for (const step of steps) {
    if (step.type !== 'SYSTEM_MESSAGE' || step.content === null) continue;
    const blocks = step.content.split(/(?=\[Message\]\s)/);
    for (const block of blocks) {
      const match = taskFinishedHeader.exec(block);
      if (match === null) continue;
      const taskId = match[1]!;
      const body = match[2]!.replace(/\s*<\/SYSTEM_MESSAGE>\s*$/, '').trim();
      const exitMatch = commandExitCodeLine.exec(body);
      const status: 'completed' | 'failed' =
        exitMatch !== null && Number(exitMatch[1]) !== 0 ? 'failed' : 'completed';
      found.push({
        taskId,
        status,
        output: body,
        finishedAt: messageBlockTime(block) ?? step.createdAt,
      });
    }
  }
  return found;
}

/**
 * agy's notice that all subagents and background tasks were stopped, when a root step carries it. `cancelledAt` is
 * when they ended, known only for a force cancellation: a restart is reported once agy is back, long after its
 * process and the tasks with it were gone.
 */
export function backgroundTasksStoppedNotice(
  step: AgyTranscriptStep,
): { readonly cancelledAt: number | null } | null {
  const content = step.type === 'SYSTEM_MESSAGE' ? (step.content ?? '') : '';
  const block = content
    .split(/(?=\[Message\]\s)/)
    .find((candidate) => systemStopNoticePattern.test(candidate));
  if (block === undefined) return null;
  return {
    cancelledAt: forceCancelPattern.test(block)
      ? (messageBlockTime(block) ?? step.createdAt)
      : null,
  };
}

/** Extracts started/completed background command records and highest step index from one root transcript pass. */
export function backgroundTaskRecords(
  steps: readonly AgyTranscriptStep[],
): AgyBackgroundTaskRecords {
  const completed = new Map<string, AgyCompletedBackgroundTask>();
  for (const task of completedBackgroundTasks(steps)) {
    completed.set(task.taskId, task);
  }
  // Tasks handed over and not yet over, as of each step.
  const open = new Set<string>();
  const stopped = new Map<string, number | null>();
  for (const step of steps) {
    for (const task of startedBackgroundTasks([step])) open.add(task.taskId);
    for (const task of completedBackgroundTasks([step])) open.delete(task.taskId);
    const notice = backgroundTasksStoppedNotice(step);
    if (notice === null) continue;
    for (const taskId of open) stopped.set(taskId, notice.cancelledAt);
    open.clear();
  }
  const highestStepIndex = steps.reduce(
    (highest, step) => Math.max(highest, step.stepIndex ?? -1),
    -1,
  );
  return {
    started: startedBackgroundTasks(steps),
    completed,
    stopped,
    highestStepIndex,
  };
}

/** `priority=MESSAGE_PRIORITY_*` markers in a `SYSTEM_MESSAGE` step's `[Message]` headers. */
const priorityMarker = /priority=(MESSAGE_PRIORITY_[A-Z_]+)/g;

/**
 * Whether the transcript ends on a delivered wake the agent has not answered yet: a trailing `SYSTEM_MESSAGE` step
 * whose `[Message]` headers carry a priority other than low. A step with no priority marker is not a wake.
 */
export function endsOnPendingWake(steps: readonly AgyTranscriptStep[]): boolean {
  const last = steps.at(-1);
  if (last === undefined || last.type !== 'SYSTEM_MESSAGE' || last.content === null) return false;
  if (/\[swarm\] new board message #\d+/.test(last.content)) return false;
  return [...last.content.matchAll(priorityMarker)].some(
    (match) => match[1] !== lowMessagePriority,
  );
}

/** An upstream failure agy logged as an `ERROR_MESSAGE` step and did not recover from. */
export interface AgyUpstreamError {
  readonly stepIndex: number | null;
  /** `usage_limit` for quota and rate-limit failures (HTTP 429, `RESOURCE_EXHAUSTED`, `QUOTA_EXHAUSTED`). */
  readonly kind: 'usage_limit' | 'api_error';
  readonly httpStatus: number | null;
  /** Epoch seconds when the quota resets, when the error says. */
  readonly resetsAt: number | null;
  /** agy's error text: protocol and upstream service text, never prompt or agent output. */
  readonly message: string;
}

/**
 * The last `ERROR_MESSAGE` after `afterStepIndex` that no `PLANNER_RESPONSE` (other than a failed one) follows. agy
 * retries transient upstream errors itself ("API error (attempt 1)") and a retried turn goes on to a planner
 * response, so an error with a response after it is not the turn's outcome.
 */
export function unrecoveredUpstreamError(
  steps: readonly AgyTranscriptStep[],
  afterStepIndex: number,
  now: number,
): AgyUpstreamError | null {
  let latest: AgyTranscriptStep | null = null;
  for (const step of steps) {
    if (step.stepIndex === null || step.stepIndex <= afterStepIndex) continue;
    if (step.type === 'ERROR_MESSAGE') latest = step;
    else if (step.type === 'PLANNER_RESPONSE' && step.status !== 'ERROR') latest = null;
  }
  if (latest === null) return null;
  const message = latest.error ?? latest.content ?? '';
  return {
    stepIndex: latest.stepIndex,
    ...classifyUpstreamError(message, latest.createdAt ?? now),
  };
}

/**
 * Classifies agy's error text. The status comes from `HTTP nnn` or `code nnn`; the reset time from an ISO
 * `quotaResetTimeStamp`, else a Go duration (`Resets in 1h2m3s`, `quotaResetDelay`, `retryDelay`) counted from
 * `baseMs` (the error step's time).
 */
export function classifyUpstreamError(
  message: string,
  baseMs: number,
): Omit<AgyUpstreamError, 'stepIndex'> {
  const status = /\bHTTP (\d{3})\b/.exec(message)?.[1] ?? /\bcode (\d{3})\b/.exec(message)?.[1];
  const httpStatus = status === undefined ? null : Number(status);
  const quota =
    httpStatus === 429 || /RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|quota|rate limit/i.test(message);
  return {
    kind: quota ? 'usage_limit' : 'api_error',
    httpStatus,
    resetsAt: resetTime(message, baseMs),
    message,
  };
}

function resetTime(message: string, baseMs: number): number | null {
  const stamp = /quotaResetTimeStamp\W+(\d{4}-\d{2}-\d{2}T[0-9:.]+(?:Z|[+-]\d{2}:?\d{2})?)/.exec(
    message,
  )?.[1];
  if (stamp !== undefined) {
    const at = Date.parse(stamp);
    if (!Number.isNaN(at)) return Math.floor(at / 1000);
  }
  const delay =
    /(?:Resets in|quotaResetDelay\W+|retryDelay\W+)\s*((?:\d+(?:\.\d+)?(?:ms|h|m|s))+)/i.exec(
      message,
    )?.[1];
  const ms = delay === undefined ? null : goDurationMs(delay);
  return ms === null ? null : Math.floor((baseMs + ms) / 1000);
}

const unitMs: Readonly<Record<string, number>> = { h: 3_600_000, m: 60_000, s: 1000, ms: 1 };

/** A Go duration such as `1h2m3.5s` or `250ms`, in milliseconds; null when malformed. */
export function goDurationMs(text: string): number | null {
  const parts = [...text.matchAll(/(\d+(?:\.\d+)?)(ms|h|m|s)/g)];
  if (parts.length === 0 || parts.map((part) => part[0]).join('') !== text) return null;
  return parts.reduce((total, part) => total + Number(part[1]) * (unitMs[part[2]!] ?? 0), 0);
}

function parseJsonObject(raw: string): Readonly<Record<string, unknown>> | null {
  try {
    const value: unknown = JSON.parse(raw);
    return typeof value === 'object' && value !== null && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const emptyObject: Readonly<Record<string, unknown>> = Object.freeze({});
const objectOf = (value: unknown): Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : emptyObject;
const stringOrNull = (value: unknown) => (typeof value === 'string' ? value : null);
