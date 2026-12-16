/**
 * The Chat UI's view of one hosted SDK session, folded from its observation stream.
 *
 * `GET .../gui/events` sends one `Snapshot` (the whole session, atomically) and then every live
 * event, gap-free. `foldObservation` mirrors the runtime's own fold in `makeLiveSdkSession`, so the
 * pane shows what the runtime holds: a `Snapshot` replaces everything the session owns, and each
 * event changes only what it names. The snapshot's `markers` (resolved interactions, approved
 * plans) become extras the runtime owns: a live `InteractionResolved` or `PlanApproved` adds its
 * own until the next snapshot replaces them. What only the client adds (streaming text, notices,
 * local `/usage` and `/context` cards) is kept here too, anchored to the history position it
 * arrived at, so a reconnect's fresh `Snapshot` keeps it in place.
 */
import type {
  ApprovedPlanWire,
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
  SessionContextUsageWire,
  SessionSettingsWire,
  SpawnRecordWire,
  TranscriptMarkerWire,
} from '@isagi/shared/contracts';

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
    }
  | { readonly kind: 'usage'; readonly id: string; readonly at: number }
  | { readonly kind: 'context'; readonly id: string; readonly at: number }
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
  readonly history: readonly LiveSdkEntryWire[];
  readonly capabilities: HarnessCapabilitiesWire;
  readonly settings: SessionSettingsWire;
  readonly context: SessionContextUsageWire | null;
  readonly spawns: readonly SpawnRecordWire[];
  readonly activeInteraction: PendingInteractionWire | null;
  readonly lastOutcome: LiveSdkTurnOutcomeWire | null;
  readonly usageLimitResetsAt: number | null;
  readonly sessionCostUsd: number | null;
  readonly cacheHitRate: number | null;
  readonly thinkingStartedAt: number | null;
  readonly threadThinkingStartedAt: Readonly<Record<string, number>>;
  readonly approvedPlan: ApprovedPlanWire | null;
}

export interface ChatState {
  /** `null` until the first `Snapshot` lands. */
  readonly session: ChatSession | null;
  /**
   * Text streaming in before its finalized `text` entry, keyed by parent tool use (`''` for the
   * main thread). Cleared for a parent when its `text` entry arrives, on settle, and on a snapshot.
   */
  readonly streaming: Readonly<Record<string, string>>;
  /** Live stdout/stderr per running tool call, until its `toolResult` arrives. */
  readonly toolOutput: Readonly<Record<string, string>>;
  readonly extras: readonly AnchoredExtra[];
  /** Bumps on every applied observation; the composer's glow sweep keys off it. */
  readonly revision: number;
  /** Bumps per local extra, so local ids never collide. */
  readonly nextLocalId: number;
}

export const initialChatState: ChatState = {
  session: null,
  streaming: {},
  toolOutput: {},
  extras: [],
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

function fromSnapshot(snapshot: LiveSdkSnapshotWire): ChatSession {
  return {
    sessionId: snapshot.sessionId,
    busy: snapshot.busy,
    backgroundTasks: snapshot.backgroundTasks,
    backgroundTasksByKind: snapshot.backgroundTasksByKind ?? null,
    history: snapshot.history,
    capabilities: snapshot.capabilities,
    settings: snapshot.settings,
    context: snapshot.context,
    spawns: snapshot.spawns,
    activeInteraction: snapshot.activeInteraction,
    lastOutcome: snapshot.lastOutcome,
    usageLimitResetsAt: snapshot.usageLimitResetsAt,
    sessionCostUsd: snapshot.sessionCostUsd,
    cacheHitRate: snapshot.cacheHitRate,
    thinkingStartedAt: snapshot.thinkingStartedAt,
    threadThinkingStartedAt: snapshot.threadThinkingStartedAt ?? {},
    approvedPlan: snapshot.approvedPlan,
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
    if (main) {
      thinkingStartedAt ??= entry.startedAt ?? Date.now();
    } else if (threadThinkingStartedAt[entry.parentToolUseId] === undefined) {
      threadThinkingStartedAt = {
        ...threadThinkingStartedAt,
        [entry.parentToolUseId]: entry.startedAt ?? Date.now(),
      };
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
  const nextSession: ChatSession = {
    ...session,
    busy: true,
    thinkingStartedAt,
    threadThinkingStartedAt,
    lastOutcome: turnEnd ? entry.outcome : session.lastOutcome,
    usageLimitResetsAt:
      turnEnd && entry.resetsAt !== undefined ? entry.resetsAt : session.usageLimitResetsAt,
    history: [...session.history, entry],
  };
  return {
    ...state,
    session: nextSession,
    // The finalized text replaces what streamed in for the same parent.
    streaming:
      entry._tag === 'text'
        ? omit(state.streaming, streamKey(entry.parentToolUseId))
        : state.streaming,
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
        session: { ...session, busy: false, thinkingStartedAt: null },
        streaming: {},
        toolOutput: {},
      };
    case 'BackgroundTasks':
      return withSession({
        backgroundTasks: event.count,
        backgroundTasksByKind: event.byKind ?? null,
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
    case 'ContextUpdated':
      return withSession({
        context: event.context,
        sessionCostUsd: event.sessionCostUsd,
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
      }));
    case 'SessionFaulted':
      // The stream ends here; the lifecycle shows the faulted screen. The session is kept as it
      // was so the screen can still read its capabilities and the transcript returns intact.
      return withSession({
        busy: false,
        backgroundTasks: 0,
        backgroundTasksByKind: null,
        thinkingStartedAt: null,
        threadThinkingStartedAt: {},
      });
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
      toolOutput: {},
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
  return next === state ? state : { ...next, revision: state.revision + 1 };
}

export type ChatAction =
  | { readonly type: 'observation'; readonly observation: LiveSdkObservationWire }
  /** A local `/usage` or `/context` card: client-side only, never sent to the agent. */
  | { readonly type: 'localCard'; readonly card: 'usage' | 'context'; readonly at: number }
  /** The divider a relaunch after an Isagi restart leaves in the transcript. */
  | { readonly type: 'restartMarker'; readonly at: number }
  | { readonly type: 'reset' };

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'observation':
      return foldObservation(state, action.observation);
    case 'localCard':
      return addExtra(state, (id) => ({ kind: action.card, id, at: action.at }));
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
  return ids;
}
