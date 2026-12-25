/**
 * The Antigravity worker's turn tracker: one pure step per input, linearised by the worker's single queue. Inputs are
 * the session's ACP updates, prompt dispatches and answers, `brain/` watcher events, and the results of the effectful
 * reads and timers the tracker asks for. Outputs are Fluidcast `WorkerEvent`s plus commands for the worker's loop.
 *
 * - Text: streamed `agent_message_chunk`s are buffered into one complete `text` per message, flushed at every boundary
 *   (a thought, a tool call, `usage_update`, the turn's end), since every top-level `text` is one forward message.
 * - Thinking: one empty marker per stretch per `parentToolUseId`.
 * - Steering: each prompt is `Consumed` when sent; a superseded prompt's answer (agy answers it at once with
 *   `end_turn` when a newer one steers the turn) yields no `turnEnd`. The turn ends with the last prompt in flight.
 * - Turn end: `end_turn` and `refusal` check the root transcript for an unrecovered upstream `ERROR_MESSAGE` (agy
 *   reports quota and API failures as an ordinary end); `refusal` is agy's quota stop and reads as `usage_limit`.
 * - Background work: unfinished subagents, plus non-daemon commands and schedules still running when the last
 *   prompt is answered (agy backgrounds them and wakes the agent when they finish). Other open calls are dropped then,
 *   so a lost update can never hold the worker. Command-only waits end after a long silence.
 * - Settling: a seen result, no prompt in flight, no background work, no reply under way and no pending wake. After
 *   background work ends or a wake reply ends, a short grace lets agy start its reply first.
 */
import {
  backgroundBreakdownEqual,
  beginWork,
  buildBackgroundBreakdown,
  cutOffWork,
  endWork,
  isWorking,
  resumeWork,
  sameStretches,
  type BackgroundTaskBreakdown,
  type JobStretches,
  type LiveSdkEntry,
  type LiveSdkEvent,
  type LiveSdkTurnOutcome,
  type SpawnRecord,
  type SwarmSummary,
} from '../../drivers/sdk/index.js';
import { splitAgyModelEffort } from '../transcript.js';
import type { AcpSessionUpdate, AcpToolCallFields } from './acp-updates.js';
import type {
  AgyCompletedBackgroundTask,
  AgyStartedBackgroundTask,
  AgyUpstreamError,
} from './brain-records.js';
import type { AgyBrainEvent, AgySubagent } from './brain-watch.js';
import {
  backgroundCallSpawn,
  childStepsToEntries,
  commandOutcome,
  initialChildSteps,
  isCommandCall,
  isStepsCall,
  isSubagentSpawnCall,
  isSwarmToolCall,
  isTerminalStatus,
  isWorkflowCall,
  latestTranscriptModel,
  matchBackgroundTaskCall,
  mergeToolCall,
  resolveSubagentModelEffort,
  settledSpawn,
  stepsStatus,
  subagentAnchor,
  subagentSpawnStatus,
  thinkingMarker,
  toolCallEntry,
  toolCallSpawn,
  toolResultEntry,
  unplacedStatusParent,
  unplacedSubagent,
  type ChildStepsState,
  type ParentModelSettings,
} from './fluidcast-transcript.js';
import type { AgySwarmObservation } from './swarm.js';

/** How long the tracker waits after background work or a wake reply ends before it settles. */
export const graceMs = 1000;
/** How long a swarm coordinator wake with no new transcript step waits before closing. */
export const defaultWakeGraceMs = 2000;
/** Extra reads of the root transcript for a hidden upstream error, when a turn ended without any output. */
export const upstreamRetries = 3;
export const upstreamRetryMs = 250;
/** How long a wait on background commands alone lasts with nothing at all reported. */
export const defaultCommandSilenceMs = 30 * 60 * 1000;

export type TurnInput =
  | { readonly _tag: 'Update'; readonly update: AcpSessionUpdate }
  /** A prompt is about to be written; `parentStep` is the root transcript's highest step index now. */
  | { readonly _tag: 'PromptSent'; readonly id: string; readonly parentStep: number }
  | { readonly _tag: 'PromptAnswered'; readonly stopReason: string | null }
  | {
      readonly _tag: 'Brain';
      readonly event: AgyBrainEvent;
      readonly sessionId?: string | undefined;
    }
  | {
      readonly _tag: 'UpstreamChecked';
      readonly check: number;
      readonly attempt: number;
      readonly error: AgyUpstreamError | null;
    }
  /**
   * A grace ran out: whether a wake is pending, and which subagents are unfinished on disk now (the watcher may not
   * have polled a subagent spawned just before the turn ended).
   */
  | {
      readonly _tag: 'GraceElapsed';
      readonly grace: number;
      readonly wakePending: boolean;
      readonly unfinishedSubagents: readonly string[];
    }
  | { readonly _tag: 'SilenceElapsed'; readonly silence: number }
  | { readonly _tag: 'WakeGraceElapsed'; readonly wakeGrace: number };

export type TurnCommand =
  /** Read the root transcript's unrecovered upstream error after `afterStep`, `delayMs` from now. */
  | {
      readonly _tag: 'CheckUpstream';
      readonly check: number;
      readonly attempt: number;
      readonly afterStep: number;
      readonly delayMs: number;
    }
  /** After `delayMs`, read pending wakes and unfinished subagents and report `GraceElapsed`. Replaces any earlier grace. */
  | { readonly _tag: 'StartGrace'; readonly grace: number; readonly delayMs: number }
  | { readonly _tag: 'CancelGrace' }
  | { readonly _tag: 'StartSilence'; readonly silence: number; readonly delayMs: number }
  | { readonly _tag: 'CancelSilence' }
  | { readonly _tag: 'StartWakeGrace'; readonly wakeGrace: number; readonly delayMs: number }
  | { readonly _tag: 'CancelWakeGrace' };

export type TurnOutput = LiveSdkEvent | TurnCommand;

interface PendingCheck {
  readonly check: number;
  /** `end_turn`, `refusal`, or `wake` for a reply agy started on its own. */
  readonly reason: 'end_turn' | 'refusal' | 'wake';
  readonly retry: boolean;
}

/** The tracker's delays; tests shorten them. */
export interface TurnTiming {
  readonly graceMs: number;
  readonly wakeGraceMs: number;
  readonly upstreamRetryMs: number;
  readonly commandSilenceMs: number;
}

export const defaultTurnTiming: TurnTiming = {
  graceMs,
  wakeGraceMs: defaultWakeGraceMs,
  upstreamRetryMs,
  commandSilenceMs: defaultCommandSilenceMs,
};

export interface TurnState {
  readonly rootSessionId: string;
  readonly timing: TurnTiming;
  readonly inFlight: number;
  /** The root transcript's highest step index when the current busy stretch began. */
  readonly parentStep: number;
  /** The main agent's text not yet flushed. */
  readonly text: string;
  /** The tag of the last entry emitted per `parentToolUseId`, for one thinking marker per stretch. */
  readonly lastTag: ReadonlyMap<string | null, LiveSdkEntry['_tag']>;
  /** The main agent's calls without a shown result, fields merged; a call leaves once its result is shown. */
  readonly calls: ReadonlyMap<string, AcpToolCallFields>;
  /**
   * Calls shown, for good, with when each was first seen: a dropped call's late result is shown without showing the
   * call again, and a call's job started then, however late agy hands it to the background.
   */
  readonly shown: ReadonlyMap<string, number>;
  /** Shown calls without a result, still part of the running turn. */
  readonly open: ReadonlySet<string>;
  /** Calls whose result (or `update_steps` status) was shown. */
  readonly done: ReadonlySet<string>;
  /** Commands, workflows and schedules still running in the background, mapped to start time. */
  readonly backgroundCalls: ReadonlyMap<string, number>;
  /** agy background task IDs (from mid-turn handoffs) mapped to their originating `toolCallId`. */
  readonly backgroundTaskIds: ReadonlyMap<string, string>;
  /** Unfinished subagents, as last read from `brain/`. */
  readonly unfinishedSubagents: ReadonlySet<string>;
  /**
   * Subagents already unfinished when this connection began, with their highest step index then. Their process may be
   * gone (the TUI was stopped mid-run), so they never report back: they count as background work only once they write
   * a newer step.
   */
  readonly dormantSubagents: ReadonlyMap<string, number>;
  /** Unfinished subagents that are not dormant: what holds the worker. */
  readonly activeSubagents: number;
  readonly reportedBackground: number;
  readonly reportedBackgroundByKind: BackgroundTaskBreakdown | undefined;
  readonly anchors: ReadonlyMap<string, string>;
  readonly announced: ReadonlySet<string>;
  readonly childSteps: ReadonlyMap<string, ChildStepsState>;
  /** Active and settled subagent spawn records, keyed by spawning `toolCallId`. */
  readonly subagentSpawns: ReadonlyMap<string, SpawnRecord>;
  /** Latest `PLANNER_RESPONSE.model` observed per subagent `conversationId`. */
  readonly subagentModels: ReadonlyMap<string, string>;
  /** Parent session's current model & effort for resolving `'inherit'` / omitted subagent models. */
  readonly parentSettings: ParentModelSettings;
  /** The main agent wrote text or made a call since the busy stretch began. */
  readonly mainOutput: boolean;
  /** agy is replying on its own (a wake), with no prompt in flight. */
  readonly wakeReply: boolean;
  /** A wake was already pending when this connection began: ignored until it is seen cleared. */
  readonly staleWake: boolean;
  readonly pendingCheck: PendingCheck | null;
  /** The last upstream check issued; `pendingCheck` names the live one. */
  readonly lastCheck: number;
  /** A turn's result was seen and not settled yet. */
  readonly resultSeen: boolean;
  readonly settled: boolean;
  /** The running grace's ID, or 0; `lastGrace` is the last one issued. */
  readonly activeGrace: number;
  readonly lastGrace: number;
  /** The running command-silence timer's ID, or 0; `lastSilence` is the last one issued. */
  readonly activeSilence: number;
  readonly lastSilence: number;
  /** Bounded grace timer for a swarm coordinator wake that produced no newer transcript step. */
  readonly activeWakeGrace: number;
  readonly lastWakeGrace: number;
  /** First `swarm` tool call ID on the main chat (anchor for the chat row), or null. */
  readonly swarmAnchorToolUseId: string | null;
  /** Known swarm member conversation IDs (including coordinator). */
  readonly swarmMemberIds: ReadonlySet<string>;
  /** Latest swarm observation from `brain/`, or null when no swarm exists. */
  readonly swarmObservation: AgySwarmObservation | null;
  /** JSON signature of the last published `SwarmUpdated` summary, to suppress no-op updates. */
  readonly publishedSwarmSignature: string | null;
  /** Highest coordinator transcript step index already accounted for as a completed turn. */
  readonly lastCoordinatorEndStep: number;
  /** Epoch ms when the current coordinator `wakeReply` started, or null. */
  readonly wakeReplyStartedAtMs: number | null;
  /** Per-swarm-member pending tool-call state for `childStepsToEntries`. */
  readonly swarmChildSteps: ReadonlyMap<string, ChildStepsState>;
}

export const initialTurnState = (input: {
  readonly rootSessionId: string;
  readonly timing?: Partial<TurnTiming> | undefined;
  /** Subagents unfinished at connect, with their highest step index then (see `dormantSubagents`). */
  readonly dormantSubagents?: ReadonlyMap<string, number> | undefined;
  /** Subagents already included in the initial attached history (never re-announced as live status). */
  readonly announced?: ReadonlySet<string> | undefined;
  /** Per-subagent pending tool-call state folded from attached history, so late results pair cleanly. */
  readonly childSteps?: ReadonlyMap<string, ChildStepsState> | undefined;
  /** Restored spawns from attached history; subagent spawns are seeded for live reconciliation. */
  readonly initialSpawns?: readonly SpawnRecord[] | undefined;
  /** Latest `PLANNER_RESPONSE.model` per subagent from attached history. */
  readonly subagentModels?: ReadonlyMap<string, string> | undefined;
  /** Parent session's current model & effort. */
  readonly parentSettings?: ParentModelSettings | undefined;
  /** A wake was pending at connect (see `staleWake`). */
  readonly staleWake?: boolean | undefined;
  /** Resumed sessions start settled so any late subagent entry settles cleanly instead of sticking busy. */
  readonly settled?: boolean | undefined;
  /** Anchor `swarm` call ID restored on attach, if any. */
  readonly swarmAnchorToolUseId?: string | null | undefined;
  /** Swarm observation restored on attach, if any. */
  readonly initialSwarmObservation?: AgySwarmObservation | null | undefined;
  /** Per-swarm-member pending tool-call state folded from attached history. */
  readonly swarmChildSteps?: ReadonlyMap<string, ChildStepsState> | undefined;
}): TurnState => ({
  rootSessionId: input.rootSessionId,
  timing: { ...defaultTurnTiming, ...input.timing },
  inFlight: 0,
  parentStep: -1,
  text: '',
  lastTag: new Map(),
  calls: new Map(),
  shown: new Map(),
  open: new Set(),
  done: new Set(),
  backgroundCalls: new Map(),
  backgroundTaskIds: new Map(),
  unfinishedSubagents: new Set(),
  dormantSubagents: input.dormantSubagents ?? new Map(),
  activeSubagents: 0,
  reportedBackground: 0,
  reportedBackgroundByKind: undefined,
  anchors: new Map(),
  announced: input.announced ?? new Set(),
  childSteps: input.childSteps ?? new Map(),
  subagentSpawns: new Map(
    (input.initialSpawns ?? [])
      .filter((spawn) => spawn.kind === 'subagent')
      .map((spawn) => [spawn.id, spawn] as const),
  ),
  subagentModels: input.subagentModels ?? new Map(),
  parentSettings: input.parentSettings ?? { model: null, effort: null },
  mainOutput: false,
  wakeReply: false,
  staleWake: input.staleWake ?? false,
  pendingCheck: null,
  lastCheck: 0,
  resultSeen: false,
  settled: input.settled ?? false,
  activeGrace: 0,
  lastGrace: 0,
  activeSilence: 0,
  lastSilence: 0,
  activeWakeGrace: 0,
  lastWakeGrace: 0,
  swarmAnchorToolUseId: input.swarmAnchorToolUseId ?? null,
  swarmMemberIds: input.initialSwarmObservation?.memberConversationIds ?? new Set(),
  swarmObservation: input.initialSwarmObservation ?? null,
  publishedSwarmSignature: input.initialSwarmObservation
    ? JSON.stringify(input.initialSwarmObservation.summary)
    : null,
  lastCoordinatorEndStep: input.initialSwarmObservation?.coordinatorTurnEnded
    ? input.initialSwarmObservation.coordinatorLatestStepIndex
    : -1,
  wakeReplyStartedAtMs: null,
  swarmChildSteps: input.swarmChildSteps ?? new Map(),
});

/** A non-daemon command, a workflow or a schedule: agy backgrounds these and wakes the agent when they finish. */
export const isBackgroundable = (call: AcpToolCallFields) => {
  if (call.title === 'Run schedule' || call.title === 'Running schedule') return true;
  return isCommandCall(call) || isWorkflowCall(call);
};

/** One step's working copy: the next state and the outputs, built in order. */
class Step {
  state: TurnState;
  readonly outputs: TurnOutput[] = [];
  entries = 0;

  constructor(state: TurnState) {
    this.state = state;
  }

  set(patch: Partial<TurnState>) {
    this.state = { ...this.state, ...patch };
  }

  emit(entry: LiveSdkEntry, options?: { readonly countForSettle?: boolean }) {
    if (entry.parentToolUseId === null && entry._tag !== 'text') this.flush();
    const last = this.state.lastTag.get(entry.parentToolUseId);
    if (entry._tag === 'thinking' && last === 'thinking') return;
    this.set({ lastTag: new Map(this.state.lastTag).set(entry.parentToolUseId, entry._tag) });
    this.outputs.push({ _tag: 'Entry', entry });
    if (options?.countForSettle !== false) {
      this.entries++;
    }
  }

  flush() {
    const text = this.state.text;
    if (text === '') return;
    this.set({ text: '' });
    if (text.trim() !== '') this.emit({ _tag: 'text', parentToolUseId: null, text });
  }

  cancelGrace() {
    if (this.state.activeGrace === 0) return;
    this.set({ activeGrace: 0 });
    this.outputs.push({ _tag: 'CancelGrace' });
  }

  startGrace(delayMs: number) {
    const grace = this.state.lastGrace + 1;
    this.set({ activeGrace: grace, lastGrace: grace });
    this.outputs.push({ _tag: 'StartGrace', grace, delayMs });
  }

  cancelWakeGrace() {
    if (this.state.activeWakeGrace === 0) return;
    this.set({ activeWakeGrace: 0 });
    this.outputs.push({ _tag: 'CancelWakeGrace' });
  }

  startWakeGrace(delayMs: number) {
    const wakeGrace = this.state.lastWakeGrace + 1;
    this.set({ activeWakeGrace: wakeGrace, lastWakeGrace: wakeGrace });
    this.outputs.push({ _tag: 'StartWakeGrace', wakeGrace, delayMs });
  }

  /** Recounts the subagents that hold the worker from the unfinished and dormant sets. */
  recountSubagents() {
    const { unfinishedSubagents, dormantSubagents } = this.state;
    const active = [...unfinishedSubagents].filter((id) => !dormantSubagents.has(id)).length;
    this.set({ activeSubagents: active });
  }

  backgroundCount() {
    return this.state.activeSubagents + this.state.backgroundCalls.size;
  }

  backgroundByKind(): BackgroundTaskBreakdown | undefined {
    let shell = 0;
    let workflow = 0;
    for (const id of this.state.backgroundCalls.keys()) {
      const call = this.state.calls.get(id);
      if (call !== undefined && isCommandCall(call)) shell += 1;
      else if (call !== undefined && isWorkflowCall(call)) workflow += 1;
    }
    return buildBackgroundBreakdown({ shell, workflow, subagent: this.state.activeSubagents });
  }

  reportBackground() {
    const count = this.backgroundCount();
    const byKind = this.backgroundByKind();
    if (
      count === this.state.reportedBackground &&
      backgroundBreakdownEqual(byKind, this.state.reportedBackgroundByKind)
    ) {
      return;
    }
    this.set({ reportedBackground: count, reportedBackgroundByKind: byKind });
    this.outputs.push({
      _tag: 'BackgroundTasks',
      count,
      ...(byKind !== undefined ? { byKind } : {}),
    });
  }

  /** Busy: anything that keeps the worker from settling. */
  busy() {
    const s = this.state;
    return s.inFlight > 0 || s.pendingCheck !== null || s.wakeReply || this.backgroundCount() > 0;
  }

  /** Starts a grace (immediately, or after `graceMs`) when a seen result can settle; else cancels one. */
  evaluate(delayed: boolean) {
    if (!this.state.resultSeen || this.busy()) {
      this.cancelGrace();
      return;
    }
    if (this.state.activeGrace !== 0 && !delayed) return;
    this.startGrace(delayed ? this.state.timing.graceMs : 0);
  }
}

function spawnChanged(a: SpawnRecord, b: SpawnRecord): boolean {
  return (
    a.status !== b.status ||
    !sameStretches(a.stretches, b.stretches) ||
    a.title !== b.title ||
    a.subtitle !== b.subtitle ||
    (a.command ?? null) !== (b.command ?? null) ||
    (a.model ?? null) !== (b.model ?? null) ||
    (a.effort ?? null) !== (b.effort ?? null) ||
    (a.prompt ?? null) !== (b.prompt ?? null)
  );
}

function hasExplicitSubagentModel(call: { readonly rawInput?: unknown }): boolean {
  if (!call.rawInput || typeof call.rawInput !== 'object' || Array.isArray(call.rawInput)) {
    return false;
  }
  const raw = call.rawInput as Record<string, unknown>;
  const model =
    typeof raw['Model'] === 'string'
      ? raw['Model'].trim()
      : typeof raw['model'] === 'string'
        ? raw['model'].trim()
        : '';
  return model.length > 0 && model !== 'inherit';
}

function mergeSubagentSpawn(
  existing: SpawnRecord | undefined,
  incoming: SpawnRecord,
  options?: { readonly incomingExplicitModel?: boolean },
): SpawnRecord {
  if (existing === undefined) return incoming;
  const title = incoming.title !== 'Sub-agent' ? incoming.title : existing.title;
  const subtitle = incoming.subtitle ?? existing.subtitle;
  const preferIncomingModel = options?.incomingExplicitModel === true;
  const model = preferIncomingModel
    ? (incoming.model ?? existing.model)
    : (existing.model ?? incoming.model);
  const effort = preferIncomingModel
    ? (incoming.effort ?? existing.effort)
    : (existing.effort ?? incoming.effort);
  const prompt = incoming.prompt ?? existing.prompt;
  return {
    ...existing,
    title,
    subtitle,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(prompt !== undefined ? { prompt } : {}),
  };
}

/**
 * Promotes any still-open non-daemon command, workflow or schedule into `backgroundCalls` when agy moves on
 * to a new planner response (thought or reply text) without completing the tool call over ACP.
 */
const promoteOpenBackgroundCalls = (s: Step, nowMs: number) => {
  if (s.state.open.size === 0) return;
  let open: Set<string> | null = null;
  let backgroundCalls: Map<string, number> | null = null;
  for (const id of s.state.open) {
    const call = s.state.calls.get(id);
    if (call === undefined || !isBackgroundable(call) || isTerminalStatus(call.status)) continue;
    open ??= new Set(s.state.open);
    open.delete(id);
    backgroundCalls ??= new Map(s.state.backgroundCalls);
    if (!backgroundCalls.has(id)) {
      const startedAt = s.state.shown.get(id) ?? nowMs;
      backgroundCalls.set(id, startedAt);
      const spawn = backgroundCallSpawn(call, 'running', beginWork(startedAt));
      if (spawn !== null) s.outputs.push({ _tag: 'SpawnUpserted', spawn });
    }
  }
  if (open === null || backgroundCalls === null) return;
  s.set({ open, backgroundCalls });
  s.reportBackground();
};

const isSwarmWorkerCallId = (state: TurnState, toolCallId: string): boolean => {
  const colonIdx = toolCallId.indexOf(':');
  if (colonIdx <= 0) return false;
  const prefix = toolCallId.slice(0, colonIdx);
  return prefix !== state.rootSessionId && state.swarmMemberIds.has(prefix);
};

const publishSwarmSummary = (s: Step, observation: AgySwarmObservation | null): void => {
  if (observation === null) {
    if (s.state.publishedSwarmSignature !== null) {
      s.set({ publishedSwarmSignature: null });
      s.outputs.push({ _tag: 'SwarmUpdated', swarm: null });
    }
    return;
  }
  const coordinatorTurnOpen = s.state.inFlight > 0 || s.state.wakeReply;
  const summary: SwarmSummary = {
    ...observation.summary,
    anchorToolUseId: s.state.swarmAnchorToolUseId,
    status: coordinatorTurnOpen ? 'live' : observation.summary.status,
  };
  const signature = JSON.stringify(summary);
  if (signature !== s.state.publishedSwarmSignature) {
    s.set({ publishedSwarmSignature: signature });
    s.outputs.push({ _tag: 'SwarmUpdated', swarm: summary });
  }
};

const updateStep = (s: Step, update: AcpSessionUpdate, nowMs: number) => {
  const idle = s.state.inFlight === 0 && s.state.pendingCheck === null;
  const startsReply = () => {
    if (!idle || s.state.wakeReply) return;
    // agy replies on its own (a finished background command, timer or subagent woke it).
    s.set({ wakeReply: true, wakeReplyStartedAtMs: nowMs, settled: false, mainOutput: false });
    s.cancelGrace();
    if (s.state.swarmObservation !== null) {
      publishSwarmSummary(s, s.state.swarmObservation);
    }
  };
  const armWakeGrace = () => {
    if (
      s.state.wakeReply &&
      s.state.inFlight === 0 &&
      s.state.swarmObservation !== null &&
      s.state.swarmObservation.coordinatorState === 'waiting'
    ) {
      s.startWakeGrace(s.state.timing.wakeGraceMs);
    }
  };
  switch (update.kind) {
    case 'agent_message_chunk':
      if (update.text === null || update.text === '') return;
      promoteOpenBackgroundCalls(s, nowMs);
      startsReply();
      armWakeGrace();
      s.outputs.push({ _tag: 'TextDelta', parentToolUseId: null, delta: update.text });
      s.set({ text: s.state.text + update.text, mainOutput: true });
      return;
    case 'agent_thought_chunk':
      promoteOpenBackgroundCalls(s, nowMs);
      startsReply();
      armWakeGrace();
      s.emit(thinkingMarker(null));
      return;
    case 'tool_call':
    case 'tool_call_update': {
      const id = update.toolCall.toolCallId;
      if (isSwarmWorkerCallId(s.state, id)) return;
      if (s.state.done.has(id)) return;
      const call = mergeToolCall(s.state.calls.get(id), update.toolCall);
      s.set({ calls: new Map(s.state.calls).set(id, call) });
      if (s.state.swarmAnchorToolUseId === null && isSwarmToolCall(call)) {
        s.set({ swarmAnchorToolUseId: id });
        if (s.state.swarmObservation !== null) {
          publishSwarmSummary(s, s.state.swarmObservation);
        }
      }
      const known = s.state.shown.has(id);
      const firstSeenAt = s.state.shown.get(id) ?? nowMs;
      if (!known) startsReply();
      armWakeGrace();
      if (isStepsCall(call)) {
        const status = stepsStatus(call, null);
        if (status === null) return;
        s.emit(status);
        const calls = new Map(s.state.calls);
        calls.delete(id);
        s.set({ calls, done: new Set(s.state.done).add(id) });
        return;
      }
      if (!known) {
        s.emit(toolCallEntry(call, null, nowMs));
        const spawn = toolCallSpawn(call, null, nowMs, s.state.parentSettings);
        if (spawn) {
          if (spawn.kind === 'subagent') {
            s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(spawn.id, spawn) });
          }
          s.outputs.push({ _tag: 'SpawnUpserted', spawn });
        }
        s.set({
          shown: new Map(s.state.shown).set(id, nowMs),
          open: new Set(s.state.open).add(id),
          mainOutput: true,
        });
      }
      if (!isTerminalStatus(call.status)) {
        if (known && isSubagentSpawnCall(call)) {
          const existing = s.state.subagentSpawns.get(id);
          const refreshed = toolCallSpawn(call, null, firstSeenAt, s.state.parentSettings);
          if (refreshed) {
            const hasObservedChildModel = [...s.state.anchors.entries()].some(
              ([childId, anchor]) => anchor === id && s.state.subagentModels.has(childId),
            );
            const merged = mergeSubagentSpawn(existing, refreshed, {
              incomingExplicitModel: !hasObservedChildModel && hasExplicitSubagentModel(call),
            });
            if (!existing || spawnChanged(existing, merged)) {
              s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(id, merged) });
              s.outputs.push({ _tag: 'SpawnUpserted', spawn: merged });
            }
          }
        }
        const startedAt = s.state.backgroundCalls.get(id);
        if (startedAt !== undefined) {
          const updated = backgroundCallSpawn(call, 'running', beginWork(startedAt));
          if (updated) s.outputs.push({ _tag: 'SpawnUpserted', spawn: updated });
        }
        return;
      }
      s.emit(toolResultEntry(call, null, nowMs));
      const open = new Set(s.state.open);
      open.delete(id);
      const backgroundCalls = new Map(s.state.backgroundCalls);
      const wasBackground = backgroundCalls.delete(id);
      if (isSubagentSpawnCall(call)) {
        if (call.status === 'failed') {
          const existing = s.state.subagentSpawns.get(id);
          const failedSpawn = existing
            ? {
                ...existing,
                status: 'failed' as const,
                stretches: endWork(existing.stretches, nowMs),
              }
            : settledSpawn(
                call,
                'failed',
                endWork(beginWork(firstSeenAt), nowMs),
                s.state.parentSettings,
              );
          if (failedSpawn) {
            s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(id, failedSpawn) });
            s.outputs.push({ _tag: 'SpawnUpserted', spawn: failedSpawn });
          }
        } else {
          // Async invoke_subagent / swarm completes its ACP tool call immediately after launching
          // the background subagent; keep the spawn running until brain-watch reports completion.
          const existing = s.state.subagentSpawns.get(id);
          const refreshed = toolCallSpawn(call, null, firstSeenAt, s.state.parentSettings);
          if (refreshed) {
            const hasObservedChildModel = [...s.state.anchors.entries()].some(
              ([childId, anchor]) => anchor === id && s.state.subagentModels.has(childId),
            );
            const merged = mergeSubagentSpawn(existing, refreshed, {
              incomingExplicitModel: !hasObservedChildModel && hasExplicitSubagentModel(call),
            });
            if (!existing || spawnChanged(existing, merged)) {
              s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(id, merged) });
              s.outputs.push({ _tag: 'SpawnUpserted', spawn: merged });
            }
          }
        }
      } else {
        const finalStatus = commandOutcome(call);
        const stretches = endWork(beginWork(firstSeenAt), nowMs);
        const doneSpawn =
          settledSpawn(call, finalStatus, stretches) ??
          (wasBackground ? backgroundCallSpawn(call, finalStatus, stretches) : null);
        if (doneSpawn) s.outputs.push({ _tag: 'SpawnUpserted', spawn: doneSpawn });
      }
      const calls = new Map(s.state.calls);
      calls.delete(id);
      const backgroundTaskIds = new Map(s.state.backgroundTaskIds);
      for (const [taskId, callId] of backgroundTaskIds) {
        if (callId === id) backgroundTaskIds.delete(taskId);
      }
      s.set({
        open,
        backgroundCalls,
        backgroundTaskIds,
        calls,
        done: new Set(s.state.done).add(id),
      });
      if (wasBackground) {
        s.reportBackground();
        s.evaluate(true);
      }
      return;
    }
    case 'usage_update':
      s.flush();
      if (update.size !== null && update.size > 0) {
        const usedTokens = update.used !== null && update.used > 0 ? update.used : null;
        s.outputs.push({
          _tag: 'ContextUpdated',
          context: {
            usedTokens,
            estimated: false,
            maxTokens: update.size,
            percentage:
              usedTokens !== null && update.size > 0
                ? Math.min(100, Math.round((usedTokens / update.size) * 1000) / 10)
                : null,
            groups: null,
            autoCompactAtTokens: null,
            mayCompactSooner: true,
            inputTokens: null,
            cachedTokens: null,
            outputTokens: null,
          },
          sessionCostUsd: null,
          cacheHitRate: null,
        });
      }
      if (s.state.wakeReply && s.state.inFlight === 0) {
        if (s.state.swarmObservation === null) {
          endWakeReply(s);
        } else {
          armWakeGrace();
        }
      }
      return;
    case 'user_message_chunk':
      // agy may echo a prompt; Fluidcast records what it sends itself.
      s.flush();
      return;
    default:
      return;
  }
};

/** A reply agy started on its own ended: its `turnEnd` waits for one read of the root transcript. */
const endWakeReply = (s: Step) => {
  s.cancelWakeGrace();
  const check = s.state.lastCheck + 1;
  s.set({
    wakeReply: false,
    wakeReplyStartedAtMs: null,
    lastCheck: check,
    pendingCheck: { check, reason: 'wake', retry: false },
  });
  if (s.state.swarmObservation !== null) {
    publishSwarmSummary(s, s.state.swarmObservation);
  }
  s.outputs.push({
    _tag: 'CheckUpstream',
    check,
    attempt: 0,
    afterStep: s.state.parentStep,
    delayMs: 0,
  });
};

const promptSent = (s: Step, id: string, parentStep: number) => {
  // A new busy stretch starts a new message. A steering prompt does not: agy's answer to the superseded one marks
  // where its text ends.
  if (s.state.inFlight === 0) {
    s.flush();
    s.set({ parentStep, mainOutput: false });
  }
  s.set({
    inFlight: s.state.inFlight + 1,
    // A newer prompt supersedes any result or reply still being finished.
    pendingCheck: null,
    wakeReply: false,
    wakeReplyStartedAtMs: null,
    resultSeen: false,
    settled: false,
  });
  if (s.state.swarmObservation !== null) {
    publishSwarmSummary(s, s.state.swarmObservation);
  }
  s.cancelGrace();
  s.cancelWakeGrace();
  s.outputs.push({ _tag: 'Consumed', ids: [id] });
};

const promptAnswered = (s: Step, stopReason: string | null, nowMs: number) => {
  const inFlight = Math.max(0, s.state.inFlight - 1);
  s.set({ inFlight });
  // agy answers a superseded prompt when the steer takes effect: what it wrote before is one message.
  s.flush();
  // Superseded: a newer prompt steers the turn and its answer ends it.
  if (inFlight > 0) return;
  if (s.state.swarmObservation !== null) {
    publishSwarmSummary(s, s.state.swarmObservation);
  }
  // Calls still open now are dropped, except commands and schedules agy carries on in the background.
  promoteOpenBackgroundCalls(s, nowMs);
  if (s.state.open.size > 0) {
    const calls = new Map(s.state.calls);
    for (const id of s.state.open) {
      // A dropped call's fields go; a late result is built from its own update.
      calls.delete(id);
    }
    s.set({ open: new Set(), calls });
  }
  s.reportBackground();
  const reason = stopReason ?? 'end_turn';
  if (reason === 'end_turn' || reason === 'refusal') {
    const check = s.state.lastCheck + 1;
    s.set({
      lastCheck: check,
      pendingCheck: {
        check,
        reason,
        retry: reason === 'end_turn' && !s.state.mainOutput,
      },
    });
    s.outputs.push({
      _tag: 'CheckUpstream',
      check,
      attempt: 0,
      afterStep: s.state.parentStep,
      delayMs: 0,
    });
    return;
  }
  endTurn(s, { outcome: reason });
};

function normalizeAgyOutcome(raw: string): {
  readonly outcome: LiveSdkTurnOutcome;
  readonly message?: string;
} {
  if (raw === 'success') return { outcome: 'success' };
  if (raw === 'usage_limit') return { outcome: 'usage_limit' };
  if (raw === 'api_error') return { outcome: 'api_error' };
  if (raw === 'cancelled' || raw === 'interrupted') return { outcome: 'interrupted' };
  return { outcome: 'error', message: raw };
}

const endTurn = (
  s: Step,
  end: { readonly outcome: string; readonly resetsAt?: number | null | undefined },
) => {
  s.flush();
  const normalized = normalizeAgyOutcome(end.outcome);
  s.emit({
    _tag: 'turnEnd',
    parentToolUseId: null,
    outcome: normalized.outcome,
    ...(normalized.message ? { message: normalized.message } : {}),
    ...(end.resetsAt === undefined || end.resetsAt === null ? {} : { resetsAt: end.resetsAt }),
  });
  s.set({ pendingCheck: null, resultSeen: true });
  s.evaluate(false);
};

const upstreamChecked = (s: Step, input: Extract<TurnInput, { _tag: 'UpstreamChecked' }>) => {
  const pending = s.state.pendingCheck;
  if (pending === null || pending.check !== input.check) return;
  const { error } = input;
  if (pending.reason === 'refusal') {
    endTurn(s, { outcome: 'usage_limit', resetsAt: error?.resetsAt });
    return;
  }
  if (error !== null) {
    endTurn(s, { outcome: error.kind, resetsAt: error.resetsAt });
    return;
  }
  if (pending.retry && input.attempt < upstreamRetries) {
    s.outputs.push({
      _tag: 'CheckUpstream',
      check: pending.check,
      attempt: input.attempt + 1,
      afterStep: s.state.parentStep,
      delayMs: s.state.timing.upstreamRetryMs,
    });
    return;
  }
  endTurn(s, { outcome: 'success' });
};

/**
 * A subagent's stretches as this session knows them. `brain/` times each stretch itself, so its record wins, unless it
 * could not see one Isagi did: a start it has no time for, or a process that died without agy noting it.
 */
const liveSubagentStretches = (
  existing: JobStretches,
  status: SpawnRecord['status'],
  subagent: AgySubagent,
  nowMs: number,
): JobStretches => {
  const native = subagent.stretches;
  // Dormant: unfinished on disk, but its process may be gone. What the attach read of it stands.
  if (status !== 'running' && isWorking(native)) return cutOffWork(existing, null);
  if (native[0]?.startedAt !== null && native.length >= existing.length) return native;
  if (status === 'running') return resumeWork(existing, nowMs);
  const last = native.at(-1);
  if (last?.state === 'ended') return endWork(existing, last.endedAt);
  return status === 'completed'
    ? endWork(existing, nowMs)
    : cutOffWork(existing, last?.state === 'endUnknown' ? last.lastSeenAt : null);
};

const subagentsChanged = (s: Step, subagents: readonly AgySubagent[], nowMs: number) => {
  const anchors = new Map(s.state.anchors);
  for (const subagent of subagents) {
    anchors.set(
      subagent.conversationId,
      subagentAnchor(subagent, s.state.rootSessionId).parentToolUseId,
    );
  }
  s.set({ anchors });
  const subagentSpawns = new Map(s.state.subagentSpawns);
  let spawnsDirty = false;
  for (const subagent of subagents) {
    const anchor = subagentAnchor(subagent, s.state.rootSessionId);
    if (!s.state.announced.has(subagent.conversationId)) {
      s.set({ announced: new Set(s.state.announced).add(subagent.conversationId) });
      if (!anchor.placed) {
        s.emit({
          _tag: 'status',
          parentToolUseId: unplacedStatusParent(subagent, (id) =>
            id === s.state.rootSessionId ? undefined : anchors.get(id),
          ),
          text: unplacedSubagent,
        });
      }
    }
    if (!anchor.placed) continue;
    const existing = subagentSpawns.get(anchor.parentToolUseId);
    if (existing === undefined || existing.status === 'failed') continue;
    const targetStatus: SpawnRecord['status'] = subagentSpawnStatus(subagent.status, {
      dormant: s.state.dormantSubagents.has(subagent.conversationId),
    });
    const transcriptModel = s.state.subagentModels.get(subagent.conversationId);
    let model = existing.model;
    let effort = existing.effort;
    if (transcriptModel !== undefined) {
      const resolved = splitAgyModelEffort(transcriptModel);
      model = resolved.model;
      effort = resolved.effort;
    } else if (!model) {
      const inherited = resolveSubagentModelEffort({ parentSettings: s.state.parentSettings });
      if (inherited.model !== null) model = inherited.model;
      if (inherited.effort !== null) effort = inherited.effort;
    }
    const nextSpawn: SpawnRecord = {
      ...existing,
      status: targetStatus,
      stretches: liveSubagentStretches(existing.stretches, targetStatus, subagent, nowMs),
      ...(existing.title === 'Sub-agent' && subagent.role ? { title: subagent.role } : {}),
      ...(existing.subtitle === null && subagent.typeName ? { subtitle: subagent.typeName } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
    };
    if (spawnChanged(existing, nextSpawn)) {
      subagentSpawns.set(anchor.parentToolUseId, nextSpawn);
      spawnsDirty = true;
      s.outputs.push({ _tag: 'SpawnUpserted', spawn: nextSpawn });
    }
  }
  if (spawnsDirty) s.set({ subagentSpawns });
  const before = s.backgroundCount();
  s.set({
    unfinishedSubagents: new Set(
      subagents.flatMap((subagent) =>
        subagent.status === 'running' ? [subagent.conversationId] : [],
      ),
    ),
  });
  s.recountSubagents();
  s.reportBackground();
  if (s.backgroundCount() > 0) s.cancelGrace();
  else if (before > 0) s.evaluate(true);
};

const subagentSteps = (
  s: Step,
  event: Extract<AgyBrainEvent, { _tag: 'SubagentSteps' }>,
  nowMs: number,
) => {
  const { subagent } = event;
  const parentToolUseId =
    s.state.anchors.get(subagent.conversationId) ??
    subagentAnchor(subagent, s.state.rootSessionId).parentToolUseId;
  const known = event.rebased ? undefined : s.state.childSteps.get(subagent.conversationId);
  const [next, entries] = childStepsToEntries(known ?? initialChildSteps, event.steps, {
    conversationId: subagent.conversationId,
    parentToolUseId,
  });
  s.set({ childSteps: new Map(s.state.childSteps).set(subagent.conversationId, next) });
  for (const entry of entries) s.emit(entry);
  const transcriptModel = latestTranscriptModel(event.steps);
  if (transcriptModel !== null) {
    const subagentModels = new Map(s.state.subagentModels);
    subagentModels.set(subagent.conversationId, transcriptModel);
    s.set({ subagentModels });
    const existing = s.state.subagentSpawns.get(parentToolUseId);
    if (existing !== undefined) {
      const resolved = splitAgyModelEffort(transcriptModel);
      const updated: SpawnRecord = {
        ...existing,
        model: resolved.model,
        effort: resolved.effort,
      };
      if (spawnChanged(existing, updated)) {
        s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(parentToolUseId, updated) });
        s.outputs.push({ _tag: 'SpawnUpserted', spawn: updated });
      }
    }
  }
  // A dormant subagent that writes a newer step is running after all: it holds the worker from now on.
  const dormantAt = s.state.dormantSubagents.get(subagent.conversationId);
  if (
    dormantAt !== undefined &&
    (event.rebased || event.steps.some((item) => (item.stepIndex ?? -1) > dormantAt))
  ) {
    const dormantSubagents = new Map(s.state.dormantSubagents);
    dormantSubagents.delete(subagent.conversationId);
    s.set({ dormantSubagents });
    const existing = s.state.subagentSpawns.get(parentToolUseId);
    if (existing !== undefined && existing.status === 'stopped' && subagent.status === 'running') {
      const wokeAt =
        event.steps.find((item) => event.rebased || (item.stepIndex ?? -1) > dormantAt)
          ?.createdAt ?? nowMs;
      const native = subagent.stretches;
      const revived: SpawnRecord = {
        ...existing,
        status: 'running',
        stretches:
          native.length > existing.stretches.length
            ? native
            : resumeWork(existing.stretches, wokeAt),
      };
      s.set({ subagentSpawns: new Map(s.state.subagentSpawns).set(parentToolUseId, revived) });
      s.outputs.push({ _tag: 'SpawnUpserted', spawn: revived });
    }
    s.recountSubagents();
    s.reportBackground();
    if (s.backgroundCount() > 0) s.cancelGrace();
  }
};

const backgroundTasksStarted = (
  s: Step,
  tasks: readonly AgyStartedBackgroundTask[],
  nowMs: number,
) => {
  const open = new Set(s.state.open);
  const backgroundCalls = new Map(s.state.backgroundCalls);
  const backgroundTaskIds = new Map(s.state.backgroundTaskIds);
  const boundCallIds = new Set(backgroundTaskIds.values());
  let changed = false;
  let promotedAny = false;

  const findCandidate = (task: AgyStartedBackgroundTask): AcpToolCallFields | null => {
    const candidates: AcpToolCallFields[] = [];
    for (const id of backgroundCalls.keys()) {
      if (!boundCallIds.has(id) && !s.state.done.has(id)) {
        const call = s.state.calls.get(id);
        if (call !== undefined && isBackgroundable(call)) candidates.push(call);
      }
    }
    for (const id of open) {
      if (!boundCallIds.has(id) && !s.state.done.has(id) && !backgroundCalls.has(id)) {
        const call = s.state.calls.get(id);
        if (call !== undefined && isBackgroundable(call) && !isTerminalStatus(call.status)) {
          candidates.push(call);
        }
      }
    }
    return matchBackgroundTaskCall(task, candidates);
  };

  for (const task of tasks) {
    if (backgroundTaskIds.has(task.taskId)) continue;
    const call = findCandidate(task);
    if (call === null) continue;
    const id = call.toolCallId;
    backgroundTaskIds.set(task.taskId, id);
    boundCallIds.add(id);
    changed = true;
    const wasOpen = open.delete(id);
    const existingStartedAt = backgroundCalls.get(id);
    const startedAt = existingStartedAt ?? s.state.shown.get(id) ?? task.createdAt ?? nowMs;
    if (existingStartedAt === undefined) {
      backgroundCalls.set(id, startedAt);
      promotedAny = true;
    }
    if (wasOpen || existingStartedAt === undefined || task.outputTail !== '') {
      const spawn = backgroundCallSpawn(
        call,
        'running',
        beginWork(startedAt),
        task.outputTail !== '' ? task.outputTail : undefined,
      );
      if (spawn !== null) s.outputs.push({ _tag: 'SpawnUpserted', spawn });
    }
  }

  if (!changed) return;
  s.set({ open, backgroundCalls, backgroundTaskIds });
  if (promotedAny) s.reportBackground();
};

const backgroundTasksCompleted = (
  s: Step,
  tasks: readonly AgyCompletedBackgroundTask[],
  nowMs: number,
) => {
  const backgroundCalls = new Map(s.state.backgroundCalls);
  const backgroundTaskIds = new Map(s.state.backgroundTaskIds);
  const calls = new Map(s.state.calls);
  const done = new Set(s.state.done);
  let settledAny = false;
  for (const task of tasks) {
    const id = backgroundTaskIds.get(task.taskId);
    if (id === undefined) continue;
    backgroundTaskIds.delete(task.taskId);
    const startedAt = backgroundCalls.get(id);
    const wasBackground = backgroundCalls.delete(id);
    const call = calls.get(id);
    calls.delete(id);
    done.add(id);
    if (call !== undefined && startedAt !== undefined) {
      const spawn = backgroundCallSpawn(
        call,
        task.status,
        endWork(beginWork(startedAt), task.finishedAt ?? nowMs),
        task.output,
      );
      if (spawn !== null) s.outputs.push({ _tag: 'SpawnUpserted', spawn });
    }
    if (wasBackground) settledAny = true;
  }
  if (!settledAny) return;
  s.set({ backgroundCalls, backgroundTaskIds, calls, done });
  s.reportBackground();
  s.evaluate(true);
};

const backgroundTasksStopped = (s: Step, cancelledAt: number | null) => {
  if (s.state.backgroundCalls.size === 0) return;
  const calls = new Map(s.state.calls);
  const done = new Set(s.state.done);
  for (const [id, startedAt] of s.state.backgroundCalls) {
    const call = calls.get(id);
    calls.delete(id);
    done.add(id);
    if (call !== undefined) {
      const spawn = backgroundCallSpawn(
        call,
        'stopped',
        endWork(beginWork(startedAt), cancelledAt),
      );
      if (spawn !== null) s.outputs.push({ _tag: 'SpawnUpserted', spawn });
    }
  }
  s.set({ backgroundCalls: new Map(), backgroundTaskIds: new Map(), calls, done });
  s.reportBackground();
  s.evaluate(true);
};

const silence = (s: Step, activity: boolean) => {
  const wanted =
    s.state.backgroundCalls.size > 0 && s.state.activeSubagents === 0 && s.state.inFlight === 0;
  if (!wanted) {
    if (s.state.activeSilence !== 0) {
      s.set({ activeSilence: 0 });
      s.outputs.push({ _tag: 'CancelSilence' });
    }
    return;
  }
  if (s.state.activeSilence !== 0 && !activity) return;
  const next = s.state.lastSilence + 1;
  s.set({ activeSilence: next, lastSilence: next });
  s.outputs.push({ _tag: 'StartSilence', silence: next, delayMs: s.state.timing.commandSilenceMs });
};

const swarmSnapshotChanged = (s: Step, observation: AgySwarmObservation | null) => {
  if (observation === null) {
    s.set({
      swarmObservation: null,
      swarmMemberIds: new Set(),
    });
    publishSwarmSummary(s, null);
    return;
  }
  s.set({
    swarmObservation: observation,
    swarmMemberIds: observation.memberConversationIds,
  });
  publishSwarmSummary(s, observation);

  if (!s.state.wakeReply) {
    if (
      observation.coordinatorTurnEnded &&
      observation.coordinatorLatestStepIndex > s.state.lastCoordinatorEndStep
    ) {
      s.set({ lastCoordinatorEndStep: observation.coordinatorLatestStepIndex });
    }
    return;
  }

  if (s.state.inFlight === 0) {
    if (observation.coordinatorState === 'working') {
      s.cancelWakeGrace();
      return;
    }
    const sawNewStep = observation.coordinatorLatestStepIndex > s.state.lastCoordinatorEndStep;
    const cancelledDuringWake =
      observation.latestForceCancelMs !== null &&
      s.state.wakeReplyStartedAtMs !== null &&
      observation.latestForceCancelMs >= s.state.wakeReplyStartedAtMs;
    if (sawNewStep || cancelledDuringWake) {
      s.set({
        lastCoordinatorEndStep: Math.max(
          s.state.lastCoordinatorEndStep,
          observation.coordinatorLatestStepIndex,
        ),
      });
      endWakeReply(s);
    } else if (s.state.activeWakeGrace === 0) {
      s.startWakeGrace(s.state.timing.wakeGraceMs);
    }
  }
};

const swarmMemberSteps = (s: Step, event: Extract<AgyBrainEvent, { _tag: 'SwarmMemberSteps' }>) => {
  const known = event.rebased ? undefined : s.state.swarmChildSteps.get(event.conversationId);
  const [next, entries] = childStepsToEntries(known ?? initialChildSteps, event.steps, {
    conversationId: event.conversationId,
    parentToolUseId: event.conversationId,
    swarmMember: true,
  });
  s.set({ swarmChildSteps: new Map(s.state.swarmChildSteps).set(event.conversationId, next) });
  for (const entry of entries) s.emit(entry, { countForSettle: false });
};

/**
 * One input: the next state and its outputs, in order. Entries first within each change; `Settled` only from a
 * grace that elapsed with nothing pending.
 */
export function step(
  state: TurnState,
  input: TurnInput,
  nowMs = Date.now(),
): readonly [TurnState, readonly TurnOutput[]] {
  const s = new Step(state);
  const wasSettled = state.settled;
  let activity = false;
  switch (input._tag) {
    case 'Update':
      activity = true;
      updateStep(s, input.update, nowMs);
      break;
    case 'PromptSent':
      promptSent(s, input.id, input.parentStep);
      break;
    case 'PromptAnswered':
      promptAnswered(s, input.stopReason, nowMs);
      break;
    case 'UpstreamChecked':
      upstreamChecked(s, input);
      break;
    case 'Brain':
      if (input.sessionId !== undefined && input.sessionId !== s.state.rootSessionId) {
        break;
      }
      activity = true;
      if (input.event._tag === 'Subagents') {
        subagentsChanged(s, input.event.subagents, nowMs);
      } else if (input.event._tag === 'BackgroundTasksStarted') {
        backgroundTasksStarted(s, input.event.tasks, nowMs);
      } else if (input.event._tag === 'BackgroundTasksCompleted') {
        backgroundTasksCompleted(s, input.event.tasks, nowMs);
      } else if (input.event._tag === 'BackgroundTasksStopped') {
        backgroundTasksStopped(s, input.event.cancelledAt);
      } else if (input.event._tag === 'SwarmSnapshot') {
        swarmSnapshotChanged(s, input.event.observation);
      } else if (input.event._tag === 'SwarmMessages') {
        if (input.event.messages.length > 0) {
          s.outputs.push({ _tag: 'SwarmMessages', messages: input.event.messages });
        }
      } else if (input.event._tag === 'SwarmMemberSteps') {
        swarmMemberSteps(s, input.event);
      } else {
        subagentSteps(s, input.event, nowMs);
      }
      break;
    case 'WakeGraceElapsed':
      if (input.wakeGrace === 0 || input.wakeGrace !== s.state.activeWakeGrace) break;
      s.set({ activeWakeGrace: 0 });
      if (
        s.state.wakeReply &&
        s.state.inFlight === 0 &&
        s.state.swarmObservation?.coordinatorState === 'waiting'
      ) {
        endWakeReply(s);
      }
      break;
    case 'GraceElapsed':
      if (input.grace === 0 || input.grace !== s.state.activeGrace) break;
      s.set({ activeGrace: 0 });
      const unseen = input.unfinishedSubagents.filter(
        (id) => !s.state.unfinishedSubagents.has(id) && !s.state.swarmMemberIds.has(id),
      );
      if (unseen.length > 0) {
        // Subagents the watcher has not reported yet: they hold the worker until it reports them finished.
        s.set({ unfinishedSubagents: new Set([...s.state.unfinishedSubagents, ...unseen]) });
        s.recountSubagents();
        s.reportBackground();
      }
      // A wake left pending from before this connection is not one agy will act on for it, until it clears.
      if (!input.wakePending) s.set({ staleWake: false });
      if (!s.state.resultSeen || s.busy()) break;
      if (input.wakePending && !s.state.staleWake) {
        // agy will wake the agent: wait for its reply, looking again after a grace.
        s.startGrace(s.state.timing.graceMs);
        break;
      }
      s.set({ resultSeen: false, settled: true });
      s.outputs.push({ _tag: 'Settled' });
      break;
    case 'SilenceElapsed': {
      if (input.silence === 0 || input.silence !== s.state.activeSilence) break;
      s.set({ activeSilence: 0 });
      const dropped = s.state.backgroundCalls.size;
      if (dropped === 0 || s.state.activeSubagents > 0 || s.state.inFlight > 0) break;
      const calls = new Map(s.state.calls);
      for (const [id, startedAt] of s.state.backgroundCalls) {
        const call = calls.get(id);
        calls.delete(id);
        if (call === undefined) continue;
        // Isagi gave up waiting; nothing says when, or whether, it ended.
        const stopped = backgroundCallSpawn(
          call,
          'stopped',
          cutOffWork(beginWork(startedAt), null),
        );
        if (stopped !== null) s.outputs.push({ _tag: 'SpawnUpserted', spawn: stopped });
      }
      s.set({ backgroundCalls: new Map(), backgroundTaskIds: new Map(), calls });
      s.emit({
        _tag: 'status',
        parentToolUseId: null,
        text: `Stopped waiting for ${dropped === 1 ? 'a background command' : `${dropped} background commands`}: agy reported nothing for ${Math.round(s.state.timing.commandSilenceMs / 60_000)} minutes.`,
      });
      s.reportBackground();
      s.set({ resultSeen: true });
      s.evaluate(false);
      break;
    }
  }
  // Entries after a settle (a subagent's late steps): settle again once nothing else is pending.
  if (wasSettled && s.entries > 0 && !s.state.wakeReply) {
    s.set({ settled: false, resultSeen: true });
    s.evaluate(false);
  }
  silence(s, activity);
  return [s.state, s.outputs];
}
