/**
 * Read-only observation of agy's `brain/<conversation>/.system_generated/` JSON and JSONL files: subagents, their
 * transcripts, unread wake messages and upstream API errors that `agy acp` reports only as `end_turn`. Never the
 * `conversations/<id>.db` SQLite store (opaque protobuf blobs). Only conversation IDs that pass `isAgyConversationId`
 * are ever joined into a path.
 *
 * What agy 1.5.24 writes, as relied on here:
 * - `subagents/<childId>.json`: `{ conversationId, subagentDescriptor: { typeName, role }, state, spawnStepIndex }`.
 *   `state` stays `SUBAGENT_STATE_ALIVE` after the child finishes, so it is not a completion signal.
 * - `messages/<messageId>.json`: one agent message in that conversation's inbox (`sender`, `recipient`, `priority`,
 *   `sourceMetadata.tool.toolCall.{id,name}`); `read.json` maps delivered message IDs to `true`.
 *   A child's first inbox message, sent by its parent's `invoke_subagent` call, carries the call ID that ACP reports
 *   as `toolCallId`; a message from the child in the parent's inbox means it reported back. If the parent later sends
 *   a timestamped follow-up message newer than the child's latest reply, the child is treated as active again until
 *   it replies again or finishes a terminal step at/after that dispatch.
 * - `logs/transcript.jsonl` and `logs/transcript_full.jsonl`: the same steps, the latter never trimmed.
 *
 * Reads are synchronous and bounded, like the shared JSONL tailer they build on: small JSON files and appended byte
 * ranges, repeated every poll.
 */
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Stream } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
import type { SwarmMessage } from '../../drivers/sdk/index.js';
import { HarnessSourceUnreadable, jsonlTail, type JsonlTail } from '../../jsonl-tailer.js';
import { agyBrainPaths, agyTranscriptPaths, isAgyConversationId } from '../paths.js';
import {
  isMissing,
  parseAgyTranscriptLine,
  readAgyTranscript,
  type AgyTranscriptStep,
} from '../transcript.js';
import {
  type AgyAgentMessage,
  type AgyBackgroundTaskRecords,
  type AgyCompletedBackgroundTask,
  type AgyStartedBackgroundTask,
  type AgySubagentNativeStatus,
  type AgySubagentRecord,
  type AgyUpstreamError,
  backgroundTaskRecords,
  completedBackgroundTasks,
  endsOnPendingWake,
  hasBackgroundTasksStoppedNotice,
  highMessagePriority,
  parseAgentMessage,
  parseReadMarkers,
  parseSubagentRecord,
  spawningToolCallId,
  startedBackgroundTasks,
  subagentNativeStatus,
  unrecoveredUpstreamError,
} from './brain-records.js';
import {
  buildSwarmObservation,
  defaultSwarmWaitingHoldMs,
  isSwarmBoardNotice,
  parseSwarmBoard,
  parseSwarmMembers,
  parseSwarmPlan,
  SwarmWaitingHold,
  type AgySwarmBoardPost,
  type AgySwarmObservation,
  type AgySwarmPlan,
  type AgySwarmRoster,
} from './swarm.js';

export interface BrainReadOptions {
  /** Test seam; defaults to the runtime host's home directory. */
  readonly home?: string | undefined;
}

/** A subagent anywhere under a root conversation, with the parent it belongs to. */
export interface AgySubagent extends AgySubagentRecord {
  readonly parentConversationId: string;
  /** The parent's spawning tool call (ACP `toolCallId`); null when the child's inbox does not name it. */
  readonly parentToolCallId: string | null;
  /** Native lifecycle status derived from `state`, parent/child inboxes, and system stop notices. */
  readonly status: AgySubagentNativeStatus;
}

export interface AgySubagentWithSteps extends AgySubagent {
  readonly steps: readonly AgyTranscriptStep[];
}

export interface AgySwarmMemberWithSteps {
  readonly conversationId: string;
  readonly steps: readonly AgyTranscriptStep[];
}

export interface AgySwarmReadResult {
  readonly observation: AgySwarmObservation;
  readonly membersWithSteps: readonly AgySwarmMemberWithSteps[];
}

function latestTerminalStepTimestamp(steps: readonly AgyTranscriptStep[]): number | null {
  let latest: number | null = null;
  for (const step of steps) {
    const isTerminal =
      (step.type === 'PLANNER_RESPONSE' && step.status === 'DONE' && step.toolCalls.length === 0) ||
      step.type === 'ERROR_MESSAGE';
    if (!isTerminal || step.createdAt === null) continue;
    if (latest === null || step.createdAt > latest) latest = step.createdAt;
  }
  return latest;
}

/** Subagents read past this many are ignored: a guard against a runaway tree, not an expected limit. */
const subagentCap = 256;

/**
 * Reads the brain folders with a per-reader cache of inbox messages (they are written once) and reports each
 * unreadable source once, so a poll loop does not repeat its warning.
 */
function makeBrainReader(root: string, options: BrainReadOptions) {
  const messageCache = new Map<string, AgyAgentMessage | null>();
  const reported = new Set<string>();

  const degrade =
    <A>(fallback: A) =>
    <B>(effect: Effect.Effect<B, HarnessSourceUnreadable>): Effect.Effect<A | B> =>
      effect.pipe(
        Effect.catch((error) => {
          const key = `${error.path}:${error.reason}`;
          if (reported.has(key)) return Effect.succeed(fallback);
          reported.add(key);
          return Effect.logWarning('Antigravity brain source could not be read').pipe(
            Effect.annotateLogs({
              conversation: root,
              path: error.path,
              reason: error.reason,
              cause: describeOperationalCause(error.cause),
            }),
            Effect.as(fallback),
          );
        }),
      );

  const jsonNames = (directory: string) =>
    Effect.try({
      try: () => {
        try {
          return readdirSync(directory, { withFileTypes: true })
            .filter(
              (entry) =>
                entry.isFile() && entry.name.endsWith('.json') && entry.name !== 'read.json',
            )
            .map((entry) => entry.name)
            .sort();
        } catch (error) {
          if (isMissing(error)) return [];
          throw error;
        }
      },
      catch: (cause) => new HarnessSourceUnreadable({ path: directory, reason: 'io', cause }),
    }).pipe(degrade<readonly string[]>([]));

  const text = (path: string) =>
    Effect.try({
      try: () => {
        try {
          return readFileSync(path, 'utf8');
        } catch (error) {
          if (isMissing(error)) return null;
          throw error;
        }
      },
      catch: (cause) => new HarnessSourceUnreadable({ path, reason: 'io', cause }),
    }).pipe(degrade<string | null>(null));

  const inbox = (conversation: string) =>
    Effect.gen(function* () {
      const directory = agyBrainPaths(conversation, options.home).messages;
      const messages: AgyAgentMessage[] = [];
      for (const name of yield* jsonNames(directory)) {
        const path = join(directory, name);
        let message = messageCache.get(path);
        if (message === undefined) {
          const raw = yield* text(path);
          // A file still being written reads as malformed: leave it uncached and try again next time.
          message = raw === null ? null : parseAgentMessage(raw);
          if (message !== null) messageCache.set(path, message);
        }
        if (message) messages.push(message);
      }
      return messages;
    });

  const readMarkers = (conversation: string) =>
    text(agyBrainPaths(conversation, options.home).readMarkers).pipe(
      Effect.map((raw) => (raw === null ? new Set<string>() : parseReadMarkers(raw))),
    );

  const subagentRecords = (conversation: string) =>
    Effect.gen(function* () {
      const directory = agyBrainPaths(conversation, options.home).subagents;
      const records: AgySubagentRecord[] = [];
      for (const name of yield* jsonNames(directory)) {
        const raw = yield* text(join(directory, name));
        const record = raw === null ? null : parseSubagentRecord(raw);
        if (record !== null) records.push(record);
      }
      return records;
    });

  const fileNames = (directory: string) =>
    Effect.try({
      try: () => {
        try {
          return readdirSync(directory, { withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => entry.name)
            .sort();
        } catch (error) {
          if (isMissing(error)) return [];
          throw error;
        }
      },
      catch: (cause) => new HarnessSourceUnreadable({ path: directory, reason: 'io', cause }),
    }).pipe(degrade<readonly string[]>([]));

  const undeliveredMessages = (conversation: string, messages: readonly AgyAgentMessage[]) =>
    Effect.gen(function* () {
      const directory = agyBrainPaths(conversation, options.home).undelivered;
      const names = yield* fileNames(directory);
      if (names.length === 0) return [] as readonly AgyAgentMessage[];
      const ids = new Set(names);
      return messages.filter((message) => ids.has(message.id));
    });

  const warnOnce = (key: string, message: string, annotations: Readonly<Record<string, unknown>>) =>
    Effect.gen(function* () {
      if (reported.has(key)) return;
      reported.add(key);
      yield* Effect.logWarning(message).pipe(
        Effect.annotateLogs({ conversation: root, ...annotations }),
      );
    });

  const swarmRoster = () =>
    Effect.gen(function* () {
      if (!isAgyConversationId(root)) return null;
      const path = agyBrainPaths(root, options.home).swarmMembers;
      const raw = yield* text(path);
      if (raw === null) return null;
      const parsed = parseSwarmMembers(raw);
      if (parsed === null) {
        yield* warnOnce(`${path}:malformed`, 'Antigravity swarm members.json could not be parsed', {
          path,
        });
      }
      return parsed;
    });

  const swarmBoard = () =>
    Effect.gen(function* () {
      if (!isAgyConversationId(root)) return null;
      const path = agyBrainPaths(root, options.home).swarmBoard;
      const raw = yield* text(path);
      if (raw === null) return null;
      return parseSwarmBoard(raw);
    });

  const swarmPlan = () =>
    Effect.gen(function* () {
      if (!isAgyConversationId(root)) return null;
      const path = agyBrainPaths(root, options.home).swarmPlan;
      const raw = yield* text(path);
      if (raw === null) return null;
      const parsed = parseSwarmPlan(raw);
      if (parsed === null) {
        yield* warnOnce(`${path}:malformed`, 'Antigravity swarm plan.json could not be parsed', {
          path,
        });
      }
      return parsed;
    });

  /** Every subagent under the root, breadth first; swarm members and their descendants are excluded. */
  const subagents = (
    latestTerminalStepByChild?: ReadonlyMap<string, number>,
    excludedConversationIds?: ReadonlySet<string>,
  ) =>
    Effect.gen(function* () {
      const found: AgySubagent[] = [];
      if (!isAgyConversationId(root)) return found;
      const excluded =
        excludedConversationIds ??
        new Set((yield* swarmRoster())?.members.map((member) => member.conversationId) ?? []);
      const seen = new Set([root]);
      const parents = [root];
      const rootInbox = yield* inbox(root);
      while (parents.length > 0 && found.length < subagentCap) {
        const parent = parents.shift()!;
        const records = yield* subagentRecords(parent);
        if (records.length === 0) continue;
        const parentInbox = parent === root ? rootInbox : yield* inbox(parent);
        for (const record of records) {
          if (
            seen.has(record.conversationId) ||
            excluded.has(record.conversationId) ||
            found.length >= subagentCap
          ) {
            continue;
          }
          seen.add(record.conversationId);
          const childInbox = yield* inbox(record.conversationId);
          let latestChildTerminalStepAt =
            latestTerminalStepByChild?.get(record.conversationId) ?? null;
          let status = subagentNativeStatus({
            state: record.state,
            parentInbox,
            rootInbox: parent === root ? undefined : rootInbox,
            childInbox,
            parentConversationId: parent,
            childConversationId: record.conversationId,
            latestChildTerminalStepAt,
          });
          // When caller did not supply transcript terminal timestamps (e.g. `readAntigravitySubagentStates`
          // during grace checks) and a child previously replied before a follow-up dispatch, check its
          // transcript so a finished ordinary subagent is never re-added as running.
          if (
            status === 'running' &&
            latestTerminalStepByChild === undefined &&
            parentInbox.some((message) => message.sender === record.conversationId)
          ) {
            const childSteps = yield* readAgyTranscript({
              conversation: record.conversationId,
              home: options.home,
            });
            latestChildTerminalStepAt = latestTerminalStepTimestamp(childSteps);
            if (latestChildTerminalStepAt !== null) {
              status = subagentNativeStatus({
                state: record.state,
                parentInbox,
                rootInbox: parent === root ? undefined : rootInbox,
                childInbox,
                parentConversationId: parent,
                childConversationId: record.conversationId,
                latestChildTerminalStepAt,
              });
            }
          }
          found.push({
            ...record,
            parentConversationId: parent,
            parentToolCallId: spawningToolCallId(childInbox, parent),
            status,
          });
          parents.push(record.conversationId);
        }
      }
      return found;
    });

  return {
    subagents,
    inbox,
    undeliveredMessages,
    readMarkers,
    swarmRoster,
    swarmBoard,
    swarmPlan,
    degrade,
  };
}

/**
 * Every subagent under `rootSessionId` (children, their children, …) with its parent's spawning tool call, whether
 * it finished, and its transcript steps (hydrated from `transcript_full.jsonl`).
 */
export function readAntigravitySubagents(
  rootSessionId: string,
  options: BrainReadOptions = {},
): Effect.Effect<readonly AgySubagentWithSteps[]> {
  return Effect.gen(function* () {
    const subagents = yield* readAntigravitySubagentStates(rootSessionId, options);
    return yield* Effect.forEach(subagents, (subagent) =>
      readAgyTranscript({ conversation: subagent.conversationId, home: options.home }).pipe(
        Effect.map((steps) => ({ ...subagent, steps })),
      ),
    );
  });
}

/**
 * Every subagent under `rootSessionId` with its link and whether it finished, without its transcript: a cheap read of
 * the records and inboxes, for a caller that must know the current state before the watcher's next poll.
 */
export function readAntigravitySubagentStates(
  rootSessionId: string,
  options: BrainReadOptions = {},
): Effect.Effect<readonly AgySubagent[]> {
  return makeBrainReader(rootSessionId, options).subagents();
}

/**
 * Reads a conversation's native swarm (if any) plus each non-coordinator member's hydrated
 * transcript steps, for session open / restart. Publishes waiting states immediately (`skipHold`).
 */
export function readAntigravitySwarm(
  rootSessionId: string,
  options: BrainReadOptions & {
    readonly anchorToolUseId?: string | null | undefined;
    readonly alive?: boolean | undefined;
    readonly processStartedAtMs?: number | null | undefined;
    readonly nowMs?: number | undefined;
  } = {},
): Effect.Effect<AgySwarmReadResult | null> {
  return Effect.gen(function* () {
    if (!isAgyConversationId(rootSessionId)) return null;
    const reader = makeBrainReader(rootSessionId, options);
    const roster = yield* reader.swarmRoster();
    if (roster === null) return null;
    const posts = (yield* reader.swarmBoard()) ?? [];
    const plan = yield* reader.swarmPlan();
    const rootInbox = yield* reader.inbox(rootSessionId);
    const transcripts = new Map<string, readonly AgyTranscriptStep[] | null>();
    const memberInboxes = new Map<string, readonly AgyAgentMessage[]>();
    const undeliveredByConversation = new Map<string, readonly AgyAgentMessage[]>();
    const membersWithSteps: AgySwarmMemberWithSteps[] = [];

    for (const member of roster.members) {
      const steps = yield* readAgyTranscript({
        conversation: member.conversationId,
        home: options.home,
      });
      const paths = agyTranscriptPaths(member.conversationId, options.home);
      const hasTranscript = existsSync(paths.transcript) || existsSync(paths.full);
      transcripts.set(member.conversationId, hasTranscript ? steps : null);
      const msgList =
        member.conversationId === rootSessionId
          ? rootInbox
          : yield* reader.inbox(member.conversationId);
      memberInboxes.set(member.conversationId, msgList);
      undeliveredByConversation.set(
        member.conversationId,
        yield* reader.undeliveredMessages(member.conversationId, msgList),
      );
      if (member.name !== 'coordinator') {
        membersWithSteps.push({ conversationId: member.conversationId, steps });
      }
    }

    const observation = buildSwarmObservation({
      roster,
      posts,
      plan,
      transcripts,
      rootInbox,
      memberInboxes,
      undeliveredByConversation,
      anchorToolUseId: options.anchorToolUseId ?? null,
      alive: options.alive ?? false,
      processStartedAtMs: options.processStartedAtMs ?? null,
      nowMs: options.nowMs ?? Date.now(),
      hold: new SwarmWaitingHold(0),
      skipHold: true,
    });
    return { observation, membersWithSteps };
  });
}

/**
 * Whether agy will wake the root conversation on its own: an undelivered high-priority message in its inbox, or a
 * delivered wake at the end of its transcript that no planner response has answered yet.
 */
export function hasPendingHighPriorityWake(
  rootSessionId: string,
  options: BrainReadOptions = {},
): Effect.Effect<boolean> {
  return Effect.gen(function* () {
    if (!isAgyConversationId(rootSessionId)) return false;
    const reader = makeBrainReader(rootSessionId, options);
    const read = yield* reader.readMarkers(rootSessionId);
    const unread = (yield* reader.inbox(rootSessionId)).some(
      (message) =>
        message.priority === highMessagePriority &&
        !isSwarmBoardNotice(message.content) &&
        (message.recipient === null || message.recipient === rootSessionId) &&
        !read.has(message.id),
    );
    if (unread) return true;
    return endsOnPendingWake(yield* readAgyTranscript({ conversation: rootSessionId, ...options }));
  });
}

/** The root transcript's highest step index, or -1 when it has none (or does not exist yet). */
export function currentParentStepIndex(
  rootSessionId: string,
  options: BrainReadOptions = {},
): Effect.Effect<number> {
  return readAgyTranscript({ conversation: rootSessionId, ...options }).pipe(
    Effect.map((steps) =>
      steps.reduce((highest, step) => Math.max(highest, step.stepIndex ?? -1), -1),
    ),
  );
}

/** Background command handoffs, completions, and highest step index from a single read of `transcript_full.jsonl`. */
export function readBackgroundTaskRecords(
  rootSessionId: string,
  options: BrainReadOptions = {},
): Effect.Effect<AgyBackgroundTaskRecords> {
  if (!isAgyConversationId(rootSessionId)) {
    return Effect.succeed({ started: [], completed: new Map(), highestStepIndex: -1 });
  }
  return readAgyTranscript({ conversation: rootSessionId, ...options }).pipe(
    Effect.map((steps) => backgroundTaskRecords(steps)),
  );
}

/** The upstream error the root conversation ended on after `afterStepIndex`, or null (see `unrecoveredUpstreamError`). */
export function readParentErrorAfterStep(
  rootSessionId: string,
  afterStepIndex: number,
  options: BrainReadOptions = {},
): Effect.Effect<AgyUpstreamError | null> {
  return readAgyTranscript({ conversation: rootSessionId, ...options }).pipe(
    Effect.map((steps) => unrecoveredUpstreamError(steps, afterStepIndex, Date.now())),
  );
}

// ---------------------------------------------------------------------------------------------------------------
// Live watching
// ---------------------------------------------------------------------------------------------------------------

export type AgyBrainEvent =
  /** The subagent set or a subagent's link or completion changed; `active` counts the unfinished ones. */
  | {
      readonly _tag: 'Subagents';
      readonly subagents: readonly AgySubagent[];
      readonly active: number;
    }
  /**
   * Steps a subagent appended since the last event for it. `rebased` means agy replaced its transcript: `steps` is
   * then the whole new file, and earlier steps for this subagent are void.
   */
  | {
      readonly _tag: 'SubagentSteps';
      readonly subagent: AgySubagent;
      readonly steps: readonly AgyTranscriptStep[];
      readonly rebased: boolean;
    }
  /** Mid-turn background command handoffs parsed from newly appended root `GENERIC` steps. */
  | {
      readonly _tag: 'BackgroundTasksStarted';
      readonly tasks: readonly AgyStartedBackgroundTask[];
    }
  /** Background command completions parsed from newly appended root `SYSTEM_MESSAGE` wake steps. */
  | {
      readonly _tag: 'BackgroundTasksCompleted';
      readonly tasks: readonly AgyCompletedBackgroundTask[];
    }
  /** A root `SYSTEM_MESSAGE` notice reported that all subagents and background tasks were stopped. */
  | {
      readonly _tag: 'BackgroundTasksStopped';
    }
  /** The swarm's metadata, status, members or coordinator state changed (emitted before member steps). */
  | {
      readonly _tag: 'SwarmSnapshot';
      readonly observation: AgySwarmObservation | null;
    }
  /** New swarm board messages appended since the last poll. */
  | {
      readonly _tag: 'SwarmMessages';
      readonly messages: readonly SwarmMessage[];
    }
  /** Newly appended transcript steps for one non-coordinator swarm member. */
  | {
      readonly _tag: 'SwarmMemberSteps';
      readonly conversationId: string;
      readonly steps: readonly AgyTranscriptStep[];
      readonly rebased: boolean;
    };

export interface WatchBrainOptions extends BrainReadOptions {
  /** Default 500 ms. */
  readonly pollIntervalMs?: number | undefined;
  /**
   * What the caller already holds, by subagent conversation ID: the highest step index it has read (see
   * `subagentStepCursor`). A subagent's steps at or below its cursor are not emitted again; a subagent without one
   * streams in full, however long after the caller's read the watcher starts. A replaced transcript (`rebased`)
   * voids that subagent's cursor.
   */
  readonly resumeAfter?: ReadonlyMap<string, number> | undefined;
  /**
   * Highest root transcript step index already attached on resume. Root background-task events at or below this
   * cursor are not emitted again unless the root transcript is replaced (`rebased`).
   */
  readonly rootResumeAfter?: number | undefined;
  /** Highest step index already attached for each swarm member on resume. */
  readonly swarmResumeAfter?: ReadonlyMap<string, number> | undefined;
  /** Highest board message `seq` already attached on resume. */
  readonly swarmLastBoardSeq?: number | undefined;
  /** Start time of the current agy process (epoch ms) for stale-turn detection. */
  readonly processStartedAtMs?: number | undefined;
  /** Dynamic reader for the current agy process start time (overrides `processStartedAtMs` across relaunches). */
  readonly getProcessStartedAtMs?: (() => number) | undefined;
  /** Hysteresis hold before publishing `working -> waiting` (default 1500 ms). */
  readonly swarmWaitingHoldMs?: number | undefined;
  /** Test seam for wall clock. */
  readonly now?: (() => number) | undefined;
}

/** The resume cursor for `watchAntigravityBrain`: each swarm member's highest step index in what was read. */
export function swarmMemberStepCursor(
  members: readonly AgySwarmMemberWithSteps[],
): ReadonlyMap<string, number> {
  const cursor = new Map<string, number>();
  for (const member of members) {
    const highest = member.steps.reduce((max, step) => Math.max(max, step.stepIndex ?? -1), -1);
    if (highest >= 0) cursor.set(member.conversationId, highest);
  }
  return cursor;
}

/** The resume cursor for `watchAntigravityBrain`: each subagent's highest step index in what was read. */
export function subagentStepCursor(
  subagents: readonly AgySubagentWithSteps[],
): ReadonlyMap<string, number> {
  const cursor = new Map<string, number>();
  for (const subagent of subagents) {
    const highest = subagent.steps.reduce((max, step) => Math.max(max, step.stepIndex ?? -1), -1);
    if (highest >= 0) cursor.set(subagent.conversationId, highest);
  }
  return cursor;
}

export const defaultBrainPollMs = 500;

/**
 * A live view of the subagents under `rootSessionId`: one `Subagents` event at the first poll and whenever the set
 * changes, and `SubagentSteps` as their transcripts grow. Polls on the consuming fiber, so it holds no watcher,
 * timer or fiber beyond the stream's own consumption; nothing exists to leak once the consumer's scope closes.
 * Missing folders and files read as empty until agy creates them. Child steps are tailed from
 * `transcript_full.jsonl`, which holds the same steps as `transcript.jsonl` untrimmed.
 */
export function watchAntigravityBrain(
  rootSessionId: string,
  options: WatchBrainOptions = {},
): Stream.Stream<AgyBrainEvent> {
  return Stream.suspend(() => {
    const reader = makeBrainReader(rootSessionId, options);
    const tails = new Map<string, JsonlTail>();
    const rootTail = isAgyConversationId(rootSessionId)
      ? jsonlTail(agyTranscriptPaths(rootSessionId, options.home).full)
      : null;
    let lastSignature: string | null = null;
    const cursors = new Map(options.resumeAfter ?? []);
    let rootCursor = options.rootResumeAfter;
    const latestTerminalStepByChild = new Map<string, number>();

    // Swarm state shared in this single poll loop
    const swarmTails = new Map<string, { path: string; tail: JsonlTail }>();
    const swarmStepsByConv = new Map<string, AgyTranscriptStep[]>();
    const swarmMemberCursors = new Map(options.swarmResumeAfter ?? []);
    const swarmHold = new SwarmWaitingHold(options.swarmWaitingHoldMs ?? defaultSwarmWaitingHoldMs);
    let lastGoodRoster: AgySwarmRoster | null = null;
    let lastGoodPosts: readonly AgySwarmBoardPost[] = [];
    let lastGoodPlan: AgySwarmPlan | null = null;
    let lastSwarmSignature: string | null = null;
    let lastBoardSeq = options.swarmLastBoardSeq ?? -1;

    const tailSwarmTranscript = (conversationId: string) =>
      Effect.gen(function* () {
        const paths = agyTranscriptPaths(conversationId, options.home);
        const preferredPath = existsSync(paths.full)
          ? paths.full
          : existsSync(paths.transcript)
            ? paths.transcript
            : null;
        if (preferredPath === null) {
          return {
            steps: null as readonly AgyTranscriptStep[] | null,
            added: [] as AgyTranscriptStep[],
            rebased: false,
          };
        }
        let entry = swarmTails.get(conversationId);
        if (entry === undefined || entry.path !== preferredPath) {
          entry = { path: preferredPath, tail: jsonlTail(preferredPath) };
          swarmTails.set(conversationId, entry);
          swarmStepsByConv.delete(conversationId);
        }
        const read = yield* entry.tail.read.pipe(
          reader.degrade({ lines: [], rebased: false, size: 0 }),
        );
        if (read.rebased) {
          swarmStepsByConv.delete(conversationId);
          swarmMemberCursors.delete(conversationId);
        }
        const parsed = read.lines.flatMap((line) => {
          const step = parseAgyTranscriptLine(line.text);
          return step === null ? [] : [step];
        });
        let all = swarmStepsByConv.get(conversationId);
        if (all === undefined) {
          all = [...parsed];
          swarmStepsByConv.set(conversationId, all);
        } else if (parsed.length > 0) {
          all.push(...parsed);
        }
        return { steps: all as readonly AgyTranscriptStep[], added: parsed, rebased: read.rebased };
      });

    const recordTerminalSteps = (conversationId: string, steps: readonly AgyTranscriptStep[]) => {
      for (const step of steps) {
        const isTerminal =
          (step.type === 'PLANNER_RESPONSE' &&
            step.status === 'DONE' &&
            step.toolCalls.length === 0) ||
          step.type === 'ERROR_MESSAGE';
        if (!isTerminal || step.createdAt === null) continue;
        const ts = step.createdAt;
        const prev = latestTerminalStepByChild.get(conversationId);
        if (prev === undefined || ts > prev) {
          latestTerminalStepByChild.set(conversationId, ts);
        }
      }
    };

    const tailSteps = (subagent: AgySubagent) =>
      Effect.gen(function* () {
        let tail = tails.get(subagent.conversationId);
        if (tail === undefined) {
          tail = jsonlTail(agyTranscriptPaths(subagent.conversationId, options.home).full);
          tails.set(subagent.conversationId, tail);
        }
        const read = yield* tail.read.pipe(reader.degrade({ lines: [], rebased: false, size: 0 }));
        if (read.rebased) {
          cursors.delete(subagent.conversationId);
          latestTerminalStepByChild.delete(subagent.conversationId);
        }
        const after = cursors.get(subagent.conversationId);
        const allSteps = read.lines.flatMap((line) => {
          const step = parseAgyTranscriptLine(line.text);
          return step === null ? [] : [step];
        });
        recordTerminalSteps(subagent.conversationId, allSteps);
        const steps = allSteps.filter(
          (step) => after === undefined || step.stepIndex === null || step.stepIndex > after,
        );
        if (steps.length === 0 && !read.rebased) return [];
        return [{ _tag: 'SubagentSteps', subagent, steps, rebased: read.rebased } as const];
      });

    const poll = Effect.gen(function* () {
      const events: AgyBrainEvent[] = [];

      // 1. Poll swarm files first so swarm members are known and excluded from ordinary subagents,
      //    and `SwarmSnapshot` always precedes any `SwarmMemberSteps` entries.
      const rosterRead = yield* reader.swarmRoster();
      const membersFileExists =
        isAgyConversationId(rootSessionId) &&
        existsSync(agyBrainPaths(rootSessionId, options.home).swarmMembers);
      if (rosterRead !== null) {
        lastGoodRoster = rosterRead;
      } else if (!membersFileExists) {
        lastGoodRoster = null;
      }

      const excludedForSubagents = new Set<string>();
      if (lastGoodRoster !== null) {
        for (const member of lastGoodRoster.members) {
          excludedForSubagents.add(member.conversationId);
        }
        const boardRead = yield* reader.swarmBoard();
        if (boardRead !== null) lastGoodPosts = boardRead;
        const planRead = yield* reader.swarmPlan();
        if (planRead !== null) lastGoodPlan = planRead;
        else if (
          isAgyConversationId(rootSessionId) &&
          !existsSync(agyBrainPaths(rootSessionId, options.home).swarmPlan)
        ) {
          lastGoodPlan = null;
        }

        const rootInbox = yield* reader.inbox(rootSessionId);
        const transcripts = new Map<string, readonly AgyTranscriptStep[] | null>();
        const memberInboxes = new Map<string, readonly AgyAgentMessage[]>();
        const undeliveredByConversation = new Map<string, readonly AgyAgentMessage[]>();
        const memberStepEvents: AgyBrainEvent[] = [];

        for (const member of lastGoodRoster.members) {
          const tailed = yield* tailSwarmTranscript(member.conversationId);
          transcripts.set(member.conversationId, tailed.steps);
          const msgList =
            member.conversationId === rootSessionId
              ? rootInbox
              : yield* reader.inbox(member.conversationId);
          memberInboxes.set(member.conversationId, msgList);
          undeliveredByConversation.set(
            member.conversationId,
            yield* reader.undeliveredMessages(member.conversationId, msgList),
          );
          if (member.name !== 'coordinator' && tailed.steps !== null) {
            const after = swarmMemberCursors.get(member.conversationId);
            const delta = tailed.added.filter(
              (step) => after === undefined || step.stepIndex === null || step.stepIndex > after,
            );
            const highestAdded = delta.reduce(
              (max, step) => Math.max(max, step.stepIndex ?? -1),
              after ?? -1,
            );
            if (highestAdded >= 0) swarmMemberCursors.set(member.conversationId, highestAdded);
            if (delta.length > 0 || tailed.rebased) {
              memberStepEvents.push({
                _tag: 'SwarmMemberSteps',
                conversationId: member.conversationId,
                steps: delta,
                rebased: tailed.rebased,
              });
            }
          }
        }

        const observation = buildSwarmObservation({
          roster: lastGoodRoster,
          posts: lastGoodPosts,
          plan: lastGoodPlan,
          transcripts,
          rootInbox,
          memberInboxes,
          undeliveredByConversation,
          anchorToolUseId: null,
          alive: true,
          processStartedAtMs:
            options.getProcessStartedAtMs !== undefined
              ? options.getProcessStartedAtMs()
              : (options.processStartedAtMs ?? null),
          nowMs: options.now ? options.now() : Date.now(),
          hold: swarmHold,
        });

        const swarmSignature = JSON.stringify({
          summary: observation.summary,
          coordinatorState: observation.coordinatorState,
          coordinatorTurnEnded: observation.coordinatorTurnEnded,
          coordinatorLatestStepIndex: observation.coordinatorLatestStepIndex,
          latestForceCancelMs: observation.latestForceCancelMs,
        });
        if (swarmSignature !== lastSwarmSignature) {
          lastSwarmSignature = swarmSignature;
          events.push({ _tag: 'SwarmSnapshot', observation });
        }

        const newMessages = observation.messages.filter((message) => message.seq > lastBoardSeq);
        if (newMessages.length > 0) {
          lastBoardSeq = newMessages[newMessages.length - 1]!.seq;
          events.push({ _tag: 'SwarmMessages', messages: newMessages });
        }

        events.push(...memberStepEvents);
      } else if (lastSwarmSignature !== null) {
        lastSwarmSignature = null;
        lastBoardSeq = -1;
        swarmHold.reset();
        events.push({ _tag: 'SwarmSnapshot', observation: null });
      }

      // 2. Poll ordinary subagents (excluding swarm members and their descendants).
      const subagents = yield* reader.subagents(latestTerminalStepByChild, excludedForSubagents);
      const stepEvents: AgyBrainEvent[] = [];
      for (const subagent of subagents) stepEvents.push(...(yield* tailSteps(subagent)));
      const refreshed =
        stepEvents.length > 0
          ? yield* reader.subagents(latestTerminalStepByChild, excludedForSubagents)
          : subagents;
      const signature = JSON.stringify(refreshed);
      if (signature !== lastSignature) {
        lastSignature = signature;
        events.push({
          _tag: 'Subagents',
          subagents: refreshed,
          active: refreshed.filter((subagent) => subagent.status === 'running').length,
        });
      }
      events.push(...stepEvents);
      if (rootTail !== null) {
        const read = yield* rootTail.read.pipe(
          reader.degrade({ lines: [], rebased: false, size: 0 }),
        );
        if (read.rebased) rootCursor = undefined;
        if (read.lines.length > 0) {
          const rootSteps = read.lines
            .flatMap((line) => {
              const step = parseAgyTranscriptLine(line.text);
              return step === null ? [] : [step];
            })
            .filter(
              (step) =>
                rootCursor === undefined || step.stepIndex === null || step.stepIndex > rootCursor,
            );
          for (const step of rootSteps) {
            const started = startedBackgroundTasks([step]).map((task) => ({
              ...task,
              commandIndex: null,
            }));
            if (started.length > 0) {
              events.push({ _tag: 'BackgroundTasksStarted', tasks: started });
              continue;
            }
            const completed = completedBackgroundTasks([step]);
            if (completed.length > 0) {
              events.push({ _tag: 'BackgroundTasksCompleted', tasks: completed });
            }
            if (hasBackgroundTasksStoppedNotice([step])) {
              events.push({ _tag: 'BackgroundTasksStopped' });
            }
          }
        }
      }
      return events;
    });

    return Stream.tick(options.pollIntervalMs ?? defaultBrainPollMs).pipe(
      Stream.mapEffect(() => poll),
      Stream.flattenIterable,
    );
  });
}
