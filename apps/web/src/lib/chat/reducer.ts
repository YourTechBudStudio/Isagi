/**
 * The Chat UI's view of one hosted SDK session, folded from its observation stream.
 *
 * `GET .../gui/events` sends one `Snapshot` (the whole session, atomically) and then every live
 * event, gap-free. `foldObservation` mirrors the runtime's own fold in `makeLiveSdkSession`, so the
 * pane shows what the runtime holds: a `Snapshot` replaces everything the session owns, and each
 * event changes only what it names. The snapshot's `markers` (resolved interactions, approved
 * plans) become extras the runtime owns: a live `InteractionResolved` or `PlanApproved` adds its
 * own until the next snapshot replaces them. What only the client adds (streaming text, notices,
 * "Keep in chat" snapshots) is kept here too, anchored to the history position it
 * arrived at, so a reconnect's fresh `Snapshot` keeps it in place.
 */
import type {
  ApprovedPlanWire,
  ArtifactDescriptorWire,
  BackgroundTaskBreakdownWire,
  HarnessCapabilitiesWire,
  InteractionKindWire,
  InteractionOutcomeWire,
  LiveSdkEntryWire,
  LiveSdkEventWire,
  LiveSdkObservationWire,
  LiveSdkSnapshotWire,
  LiveSdkTurnOutcomeWire,
  PendingInteractionWire,
  QueuedPromptWire,
  SessionContextUsageWire,
  SessionSettingsWire,
  SessionTokensWire,
  SpawnRecordWire,
  SwarmWire,
  ToolCategoryWire,
  TranscriptMarkerWire,
} from '@isagi/shared/contracts';

import { foldCompactionRun, restoredCompactionRun, type CompactionRun } from './compaction-run.js';
import type { ChatSnapshot } from './snapshots.js';

/** Bound on buffered streaming text per parent; a reply that streams past it keeps its tail. */
export const maxStreamingChars = 128 * 1024;
/** Bound on buffered live tool output per call; the finished result replaces it. */
export const maxToolOutputChars = 64 * 1024;

/** Something the client shows in the transcript that is not a history entry. */
export type TranscriptExtra =
  | {
      readonly kind: 'notice';
      readonly id: string;
      readonly tone: 'info' | 'warn';
      readonly code: string;
      readonly text: string;
      readonly at: number;
      /** Set when a compaction Isagi asked for failed: what `Try again` runs. */
      readonly retryCompact?: { readonly instructions: string | null } | undefined;
    }
  /** Numbers the user kept with "Keep in chat": copied values, gone on reload. */
  | { readonly kind: 'snapshot'; readonly id: string; readonly snapshot: ChatSnapshot }
  | {
      readonly kind: 'resolved';
      readonly id: string;
      readonly interaction: InteractionKindWire;
      readonly outcome: InteractionOutcomeWire;
      readonly summary: string | null;
    }
  | { readonly kind: 'planApproved'; readonly id: string; readonly plan: ApprovedPlanWire }
  | { readonly kind: 'restart'; readonly id: string; readonly at: number };

/** An extra and the history length it arrived at: it renders after that many entries. */
export interface AnchoredExtra {
  readonly anchor: number;
  readonly extra: TranscriptExtra;
}

export interface ChatSession {
  readonly sessionId: string | null;
  readonly busy: boolean;
  readonly backgroundTasks: number;
  readonly backgroundTasksByKind: BackgroundTaskBreakdownWire | null;
  readonly backgroundTasksStartedAt: number | null;
  readonly history: readonly LiveSdkEntryWire[];
  readonly queuedPrompts: readonly QueuedPromptWire[];
  readonly capabilities: HarnessCapabilitiesWire;
  readonly settings: SessionSettingsWire;
  readonly context: SessionContextUsageWire | null;
  readonly spawns: readonly SpawnRecordWire[];
  readonly activeInteraction: PendingInteractionWire | null;
  readonly waitingInteractions: number;
  readonly swarm: SwarmWire | null;
  readonly lastOutcome: LiveSdkTurnOutcomeWire | null;
  readonly usageLimitResetsAt: number | null;
  readonly sessionCostUsd: number | null;
  readonly sessionTokens: SessionTokensWire | null;
  readonly cacheHitRate: number | null;
  readonly thinkingStartedAt: number | null;
  readonly compactingStartedAt: number | null;
  readonly threadThinkingStartedAt: Readonly<Record<string, number>>;
  readonly approvedPlan: ApprovedPlanWire | null;
  readonly openedArtifacts: readonly ArtifactDescriptorWire[];
}

/** An in-flight tool call whose arguments are still streaming in before execution begins. */
export interface StreamingToolCall {
  readonly toolUseId: string;
  readonly name: string;
  readonly category: ToolCategoryWire;
  readonly summary: string;
  readonly input: string;
  readonly startedAt: number | null;
}

export interface ChatState {
  /** `null` until the first `Snapshot` lands. */
  readonly session: ChatSession | null;
  /**
   * Text streaming in before its finalized `text` entry, keyed by parent tool use (`''` for the
   * main thread). Cleared for a parent when its `text` entry arrives, on settle, and on a snapshot.
   */
  readonly streaming: Readonly<Record<string, string>>;
  /**
   * Tool calls streaming in before their finalized `toolCall` entry, keyed by parent tool use
   * (`''` for the main thread). Cleared per call when its `toolCall`/`toolResult` arrives, and
   * cleared entirely on settle, fault, or snapshot.
   */
  readonly streamingTools: Readonly<Record<string, readonly StreamingToolCall[]>>;
  /** Live stdout/stderr per running tool call, until its `toolResult` arrives. */
  readonly toolOutput: Readonly<Record<string, string>>;
  readonly extras: readonly AnchoredExtra[];
  /** The compaction the peek is showing, or could show; `null` once there is nothing left to say. */
  readonly compactionRun: CompactionRun | null;
  /** Compactions that finished on this stream, as opposed to ones a snapshot restored. */
  readonly liveCompactionIds: readonly string[];
  /** Bumps on every applied observation; the composer's glow sweep keys off it. */
  readonly revision: number;
  /** Bumps per local extra, so local ids never collide. */
  readonly nextLocalId: number;
}

export const initialChatState: ChatState = {
  session: null,
  streaming: {},
  streamingTools: {},
  toolOutput: {},
  extras: [],
  compactionRun: null,
  liveCompactionIds: [],
  revision: 0,
  nextLocalId: 1,
};

const streamKey = (parentToolUseId: string | null) => parentToolUseId ?? '';

const boundTail = (text: string, max: number) =>
  text.length <= max ? text : text.slice(text.length - max);

const omit = <V>(record: Readonly<Record<string, V>>, key: string): Readonly<Record<string, V>> => {
  if (!(key in record)) return record;
  const { [key]: _removed, ...rest } = record;
  return rest;
};

function removeStreamingTool(
  streamingTools: ChatState['streamingTools'],
  key: string,
  toolUseId: string,
): ChatState['streamingTools'] {
  const list = streamingTools[key];
  if (list === undefined) return streamingTools;
  const filtered = list.filter((item) => item.toolUseId !== toolUseId);
  if (filtered.length === list.length) return streamingTools;
  if (filtered.length === 0) return omit(streamingTools, key);
  return { ...streamingTools, [key]: filtered };
}

function upsertStreamingTool(
  streamingTools: ChatState['streamingTools'],
  key: string,
  event: Extract<LiveSdkEventWire, { readonly _tag: 'ToolCallDelta' }>,
): ChatState['streamingTools'] {
  const list = streamingTools[key] ?? [];
  const index = list.findIndex((item) => item.toolUseId === event.toolUseId);
  if (index < 0) {
    const initialInput = boundTail(event.input ?? event.inputDelta ?? '', maxToolOutputChars);
    const created: StreamingToolCall = {
      toolUseId: event.toolUseId,
      name: event.name,
      category: event.category ?? 'explore',
      summary: event.summary ?? event.name,
      input: initialInput,
      startedAt: event.startedAt ?? null,
    };
    return { ...streamingTools, [key]: [...list, created] };
  }
  const existing = list[index]!;
  const nextInput =
    event.input !== undefined
      ? boundTail(event.input, maxToolOutputChars)
      : event.inputDelta !== undefined
        ? boundTail(`${existing.input}${event.inputDelta}`, maxToolOutputChars)
        : existing.input;
  const updated: StreamingToolCall = {
    toolUseId: existing.toolUseId,
    name: event.name,
    category: event.category ?? existing.category,
    summary: event.summary ?? existing.summary,
    input: nextInput,
    startedAt: existing.startedAt ?? event.startedAt ?? null,
  };
  return {
    ...streamingTools,
    [key]: [...list.slice(0, index), updated, ...list.slice(index + 1)],
  };
}

function fromSnapshot(snapshot: LiveSdkSnapshotWire): ChatSession {
  return {
    sessionId: snapshot.sessionId,
    busy: snapshot.busy,
    backgroundTasks: snapshot.backgroundTasks,
    backgroundTasksByKind: snapshot.backgroundTasksByKind ?? null,
    backgroundTasksStartedAt: snapshot.backgroundTasksStartedAt ?? null,
    history: snapshot.history,
    queuedPrompts: snapshot.queuedPrompts ?? [],
    capabilities: snapshot.capabilities,
    settings: snapshot.settings,
    context: snapshot.context,
    spawns: snapshot.spawns,
    activeInteraction: snapshot.activeInteraction,
    waitingInteractions: snapshot.waitingInteractions ?? 0,
    swarm: snapshot.swarm ?? null,
    lastOutcome: snapshot.lastOutcome,
    usageLimitResetsAt: snapshot.usageLimitResetsAt,
    sessionCostUsd: snapshot.sessionCostUsd,
    sessionTokens: snapshot.sessionTokens ?? null,
    cacheHitRate: snapshot.cacheHitRate,
    thinkingStartedAt: snapshot.thinkingStartedAt,
    compactingStartedAt: snapshot.compactingStartedAt ?? null,
    threadThinkingStartedAt: snapshot.threadThinkingStartedAt ?? {},
    approvedPlan: snapshot.approvedPlan,
    openedArtifacts: snapshot.openedArtifacts ?? [],
  };
}

/** The extras the runtime keeps as snapshot markers, which a snapshot replaces. */
const isMarkerExtra = (extra: TranscriptExtra) =>
  extra.kind === 'resolved' || extra.kind === 'planApproved';

function markerExtra(marker: TranscriptMarkerWire): AnchoredExtra {
  const id = `marker-${marker.id}`;
  return {
    anchor: marker.anchor,
    extra:
      marker.kind === 'planApproved'
        ? { kind: 'planApproved', id, plan: marker.plan }
        : {
            kind: 'resolved',
            id,
            interaction: marker.interaction,
            outcome: marker.outcome,
            summary: marker.summary,
          },
  };
}

function upsertSpawn(
  spawns: readonly SpawnRecordWire[],
  spawnId: string,
  update: (current: SpawnRecordWire | undefined) => SpawnRecordWire | undefined,
): readonly SpawnRecordWire[] {
  const index = spawns.findIndex((spawn) => spawn.id === spawnId);
  const next = update(index >= 0 ? spawns[index] : undefined);
  if (next === undefined) return spawns;
  if (index < 0) return [...spawns, next];
  return [...spawns.slice(0, index), next, ...spawns.slice(index + 1)];
}

function addExtra(state: ChatState, extra: (id: string) => TranscriptExtra): ChatState {
  const id = `local-${state.nextLocalId}`;
  return {
    ...state,
    extras: [...state.extras, { anchor: state.session?.history.length ?? 0, extra: extra(id) }],
    nextLocalId: state.nextLocalId + 1,
  };
}

function foldEntry(state: ChatState, session: ChatSession, entry: LiveSdkEntryWire): ChatState {
  const main = entry.parentToolUseId === null;
  let thinkingStartedAt = session.thinkingStartedAt;
  let threadThinkingStartedAt = session.threadThinkingStartedAt;
  if (entry._tag === 'thinking') {
    if (entry.startedAt !== undefined) {
      if (main) {
        thinkingStartedAt ??= entry.startedAt;
      } else if (threadThinkingStartedAt[entry.parentToolUseId] === undefined) {
        threadThinkingStartedAt = {
          ...threadThinkingStartedAt,
          [entry.parentToolUseId]: entry.startedAt,
        };
      }
    }
  } else if (
    entry._tag === 'text' ||
    entry._tag === 'toolCall' ||
    entry._tag === 'toolResult' ||
    entry._tag === 'checklist' ||
    entry._tag === 'turnEnd'
  ) {
    if (main) {
      thinkingStartedAt = null;
    } else if (threadThinkingStartedAt[entry.parentToolUseId] !== undefined) {
      threadThinkingStartedAt = omit(threadThinkingStartedAt, entry.parentToolUseId);
    }
  }
  const turnEnd = entry._tag === 'turnEnd' && main;
  const isSwarmMemberEntry =
    entry.parentToolUseId !== null &&
    session.swarm !== null &&
    session.swarm.members.some((member) => member.conversationId === entry.parentToolUseId);
  const nextSession: ChatSession = {
    ...session,
    busy: isSwarmMemberEntry ? session.busy : true,
    thinkingStartedAt,
    threadThinkingStartedAt,
    lastOutcome: turnEnd ? entry.outcome : session.lastOutcome,
    usageLimitResetsAt:
      turnEnd && entry.resetsAt !== undefined ? entry.resetsAt : session.usageLimitResetsAt,
    history: [...session.history, entry],
  };
  const key = streamKey(entry.parentToolUseId);
  const streamingTools =
    entry._tag === 'toolCall' || entry._tag === 'toolResult'
      ? removeStreamingTool(state.streamingTools, key, entry.toolUseId)
      : entry._tag === 'turnEnd'
        ? omit(state.streamingTools, key)
        : state.streamingTools;
  return {
    ...state,
    session: nextSession,
    // The finalized text replaces what streamed in for the same parent.
    streaming: entry._tag === 'text' ? omit(state.streaming, key) : state.streaming,
    streamingTools,
    toolOutput:
      entry._tag === 'toolResult' ? omit(state.toolOutput, entry.toolUseId) : state.toolOutput,
  };
}

function foldEvent(state: ChatState, session: ChatSession, event: LiveSdkEventWire): ChatState {
  const withSession = (next: Partial<ChatSession>): ChatState => ({
    ...state,
    session: { ...session, ...next },
  });
  switch (event._tag) {
    case 'Entry':
      return foldEntry(state, session, event.entry);
    case 'TextDelta': {
      const key = streamKey(event.parentToolUseId);
      const nextSession =
        event.parentToolUseId === null
          ? { ...session, thinkingStartedAt: null }
          : session.threadThinkingStartedAt[event.parentToolUseId] !== undefined
            ? {
                ...session,
                threadThinkingStartedAt: omit(
                  session.threadThinkingStartedAt,
                  event.parentToolUseId,
                ),
              }
            : session;
      return {
        ...state,
        session: nextSession,
        streaming: {
          ...state.streaming,
          [key]: boundTail(`${state.streaming[key] ?? ''}${event.delta}`, maxStreamingChars),
        },
      };
    }
    case 'ToolCallDelta': {
      const key = streamKey(event.parentToolUseId);
      const nextSession =
        event.parentToolUseId === null
          ? { ...session, thinkingStartedAt: null }
          : session.threadThinkingStartedAt[event.parentToolUseId] !== undefined
            ? {
                ...session,
                threadThinkingStartedAt: omit(
                  session.threadThinkingStartedAt,
                  event.parentToolUseId,
                ),
              }
            : session;
      return {
        ...state,
        session: nextSession,
        streamingTools: upsertStreamingTool(state.streamingTools, key, event),
      };
    }
    case 'ToolOutputDelta':
      return {
        ...state,
        toolOutput: {
          ...state.toolOutput,
          [event.toolUseId]: boundTail(
            `${state.toolOutput[event.toolUseId] ?? ''}${event.delta}`,
            maxToolOutputChars,
          ),
        },
      };
    case 'Consumed':
      return state;
    case 'Settled':
      // The turn is over: nothing still streams, and whatever streamed without a finalized entry
      // (an interrupted reply) goes with it, as the runtime's history has no entry for it.
      return {
        ...state,
        session: {
          ...session,
          busy: false,
          thinkingStartedAt: null,
          compactingStartedAt: null,
        },
        streaming: {},
        streamingTools: {},
        toolOutput: {},
      };
    case 'BackgroundTasks':
      return withSession({
        backgroundTasks: event.count,
        backgroundTasksByKind: event.byKind ?? null,
        backgroundTasksStartedAt: event.count === 1 ? (event.startedAt ?? null) : null,
      });
    case 'SessionStarted':
      return withSession({
        sessionId: event.sessionId,
        approvedPlan:
          session.approvedPlan !== null && session.approvedPlan.nativeSessionId !== event.sessionId
            ? null
            : session.approvedPlan,
      });
    case 'SpawnUpserted': {
      let threadThinkingStartedAt = session.threadThinkingStartedAt;
      if (event.spawn.status !== 'running') {
        const keysToClear = new Set<string>([event.spawn.id]);
        if (event.spawn.toolUseId !== undefined) keysToClear.add(event.spawn.toolUseId);
        for (const entry of session.history) {
          if (entry._tag === 'toolCall' && entry.spawnId === event.spawn.id) {
            keysToClear.add(entry.toolUseId);
          }
        }
        for (const key of keysToClear) {
          if (threadThinkingStartedAt[key] !== undefined) {
            threadThinkingStartedAt = omit(threadThinkingStartedAt, key);
          }
        }
      }
      return withSession({
        spawns: upsertSpawn(session.spawns, event.spawn.id, () => event.spawn),
        threadThinkingStartedAt,
      });
    }
    case 'SpawnOutputDelta':
      return withSession({
        spawns: upsertSpawn(session.spawns, event.spawnId, (current) =>
          current === undefined
            ? undefined
            : {
                ...current,
                outputTail: boundTail(
                  `${current.outputTail ?? ''}${event.delta}`,
                  maxToolOutputChars,
                ),
              },
        ),
      });
    case 'WorkflowUpdated':
      return withSession({
        spawns: upsertSpawn(session.spawns, event.spawnId, (current) =>
          current === undefined
            ? undefined
            : {
                ...current,
                // A spawn that already ended stays ended: a late progress frame that still says
                // `running` must not flip a finished row back.
                status:
                  current.status !== 'running' && event.workflow.status === 'running'
                    ? current.status
                    : event.workflow.status,
                workflow: event.workflow,
              },
        ),
      });
    case 'InteractionRequested':
      return withSession({ activeInteraction: event.interaction, thinkingStartedAt: null });
    case 'InteractionResolved': {
      const next = withSession({
        activeInteraction:
          session.activeInteraction?.requestId === event.requestId
            ? null
            : session.activeInteraction,
      });
      return addExtra(next, (id) => ({
        kind: 'resolved',
        id,
        interaction: event.kind,
        outcome: event.outcome,
        summary: event.summary ?? null,
      }));
    }
    case 'InteractionQueueChanged':
      return withSession({ waitingInteractions: event.waiting });
    case 'SwarmUpdated':
      return withSession({
        swarm:
          event.swarm === null ? null : { ...event.swarm, messages: session.swarm?.messages ?? [] },
      });
    case 'SwarmMessages': {
      if (session.swarm === null || event.messages.length === 0) return state;
      const seen = new Set(session.swarm.messages.map((message) => message.seq));
      const added = event.messages.filter((message) => !seen.has(message.seq));
      if (added.length === 0) return state;
      return withSession({
        swarm: {
          ...session.swarm,
          messages: [...session.swarm.messages, ...added],
        },
      });
    }
    case 'ContextUpdated':
      return withSession({
        context: event.context,
        sessionCostUsd: event.sessionCostUsd,
        sessionTokens: event.sessionTokens ?? null,
        cacheHitRate: event.cacheHitRate,
      });
    case 'SettingsChanged':
      return withSession({
        settings: event.settings,
        ...(event.capabilities === undefined ? {} : { capabilities: event.capabilities }),
      });
    case 'PlanApproved':
      return addExtra(withSession({ approvedPlan: event.plan }), (id) => ({
        kind: 'planApproved',
        id,
        plan: event.plan,
      }));
    case 'Notice':
      return addExtra(state, (id) => ({
        kind: 'notice',
        id,
        tone: event.tone,
        code: event.code,
        text: event.text,
        at: event.at,
        ...(event.code === 'compaction_failed' && state.compactionRun?.trigger === 'manual'
          ? { retryCompact: { instructions: state.compactionRun.instructions } }
          : {}),
      }));
    case 'CompactionState':
      return withSession({
        busy: event.compacting ? true : session.busy,
        compactingStartedAt: event.compacting
          ? (event.startedAt ?? session.compactingStartedAt ?? Date.now())
          : null,
      });
    case 'CompactionUpdated': {
      const idx = session.history.findIndex(
        (entry) => entry._tag === 'compaction' && entry.id === event.compaction.id,
      );
      if (idx < 0) return state;
      return withSession({
        history: [
          ...session.history.slice(0, idx),
          event.compaction,
          ...session.history.slice(idx + 1),
        ],
      });
    }
    case 'QueuedPromptsChanged':
      return withSession({ queuedPrompts: event.queuedPrompts });
    case 'OpenedArtifactsChanged':
      return withSession({ openedArtifacts: event.artifacts });
    case 'SessionFaulted':
      // The stream ends here; the lifecycle shows the faulted screen. The session is kept as it
      // was so the screen can still read its capabilities and the transcript returns intact.
      return {
        ...state,
        session: {
          ...session,
          busy: false,
          backgroundTasks: 0,
          backgroundTasksByKind: null,
          thinkingStartedAt: null,
          compactingStartedAt: null,
          threadThinkingStartedAt: {},
        },
        streamingTools: {},
      };
  }
}

/**
 * Apply one observation. A `Snapshot` replaces the session atomically and drops what only made
 * sense against the old stream (streaming text, live tool output); events before the first
 * snapshot cannot be placed and are ignored.
 */
export function foldObservation(state: ChatState, observation: LiveSdkObservationWire): ChatState {
  if (observation._tag === 'Snapshot') {
    const session = fromSnapshot(observation);
    return {
      ...state,
      session,
      streaming: {},
      streamingTools: {},
      toolOutput: {},
      compactionRun: restoredCompactionRun(state.compactionRun, observation),
      liveCompactionIds: [],
      // History is the runtime's: an extra past the new end moves to the end instead of vanishing.
      // Markers are the runtime's too, so the snapshot's replace the ones live events added.
      extras: [
        ...state.extras.filter((item) => !isMarkerExtra(item.extra)),
        ...observation.markers.map(markerExtra),
      ].map((item) =>
        item.anchor > session.history.length ? { ...item, anchor: session.history.length } : item,
      ),
      revision: state.revision + 1,
    };
  }
  if (state.session === null) return state;
  const next = foldEvent(state, state.session, observation);
  // From the state before the event, so a run freezes the context it started from.
  const compactionRun = foldCompactionRun(state.compactionRun, observation, state.session.context);
  const liveCompactionIds =
    observation._tag === 'Entry' && observation.entry._tag === 'compaction'
      ? [...state.liveCompactionIds, observation.entry.id]
      : state.liveCompactionIds;
  if (next === state && compactionRun === state.compactionRun) return state;
  return { ...next, compactionRun, liveCompactionIds, revision: state.revision + 1 };
}

export type ChatAction =
  | { readonly type: 'observation'; readonly observation: LiveSdkObservationWire }
  /** "Keep in chat": client-side only, never sent to the agent. */
  | { readonly type: 'keepSnapshot'; readonly snapshot: ChatSnapshot }
  /** The divider a relaunch after an Isagi restart leaves in the transcript. */
  | { readonly type: 'restartMarker'; readonly at: number }
  | { readonly type: 'reset' };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'observation':
      return foldObservation(state, action.observation);
    case 'keepSnapshot':
      return addExtra(state, (id) => ({ kind: 'snapshot', id, snapshot: action.snapshot }));
    case 'restartMarker':
      return addExtra(state, (id) => ({ kind: 'restart', id, at: action.at }));
    case 'reset':
      return initialChatState;
  }
}

/** The top-level streaming reply, if any. Sub-agent streams stay in state for the sidebar. */
export function mainStreamingText(state: ChatState): string | null {
  const text = state.streaming[''];
  return text === undefined || text.length === 0 ? null : text;
}

/** The prompt ids the runtime has recorded, which settle the matching outbox items. */
export function recordedPromptIds(session: ChatSession | null): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const entry of session?.history ?? []) {
    if (entry._tag === 'prompt' && entry.id !== undefined) ids.add(entry.id);
  }
  for (const queued of session?.queuedPrompts ?? []) {
    ids.add(queued.id);
  }
  return ids;
}
