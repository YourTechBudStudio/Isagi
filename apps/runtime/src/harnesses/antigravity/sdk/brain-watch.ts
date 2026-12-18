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
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Stream } from 'effect';

import { describeOperationalCause } from '../../../platform/diagnostics/index.js';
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

  /** Every subagent under the root, breadth first; a conversation seen twice (a cycle) is skipped. */
  const subagents = (latestTerminalStepByChild?: ReadonlyMap<string, number>) =>
    Effect.gen(function* () {
      const found: AgySubagent[] = [];
      if (!isAgyConversationId(root)) return found;
      const seen = new Set([root]);
      const parents = [root];
      const rootInbox = yield* inbox(root);
      while (parents.length > 0 && found.length < subagentCap) {
        const parent = parents.shift()!;
        const records = yield* subagentRecords(parent);
        if (records.length === 0) continue;
        const parentInbox = parent === root ? rootInbox : yield* inbox(parent);
        for (const record of records) {
          if (seen.has(record.conversationId) || found.length >= subagentCap) continue;
          seen.add(record.conversationId);
          const childInbox = yield* inbox(record.conversationId);
          const status = subagentNativeStatus({
            state: record.state,
            parentInbox,
            rootInbox: parent === root ? undefined : rootInbox,
            childInbox,
            parentConversationId: parent,
            childConversationId: record.conversationId,
            latestChildTerminalStepAt:
              latestTerminalStepByChild?.get(record.conversationId) ?? null,
          });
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

  return { subagents, inbox, readMarkers, degrade };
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
      const subagents = yield* reader.subagents(latestTerminalStepByChild);
      const events: AgyBrainEvent[] = [];
      const stepEvents: AgyBrainEvent[] = [];
      for (const subagent of subagents) stepEvents.push(...(yield* tailSteps(subagent)));
      const refreshed =
        stepEvents.length > 0 ? yield* reader.subagents(latestTerminalStepByChild) : subagents;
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
