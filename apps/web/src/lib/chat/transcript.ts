/**
 * The transcript the Chat UI draws, derived from the folded session: user bands, tool runs, replies,
 * notes and kept snapshots, in order. Pure, so the grouping rules are tested without a DOM.
 *
 * The pane's transcript is the main thread (`parentToolUseId === null`); a sub-agent's entries
 * belong to its spawn, which the sidebar draws with `threadItems` from the same history.
 */
import type {
  AttachmentRefWire,
  ChecklistStepStateWire,
  ChecklistStepWire,
  CompactionEntryWire,
  GuiModifier,
  LiveSdkEntryWire,
  LiveSdkTurnOutcomeWire,
  PromptDeliveryModeWire,
  ToolCategoryWire,
  ToolResultDetailWire,
} from '@isagi/shared/contracts';

import type { BackgroundActivityCounts } from '../../copy/index.js';
import { planDocumentHeading } from './plan-document.js';
import {
  mainStreamingText,
  type ChatSession,
  type ChatState,
  type StreamingToolCall,
  type TranscriptExtra,
} from './reducer.js';

/** The odometer's categories, always in workflow order. */
export const toolCategoryOrder: readonly ToolCategoryWire[] = ['explore', 'skill', 'write', 'cmd'];

/** The conveyor shows the newest three rows of a running group. */
export const conveyorRows = 3;

export interface ToolRowItem {
  readonly toolUseId: string;
  readonly name: string;
  readonly category: ToolCategoryWire;
  /** The classifier's one-line summary, else the raw input. */
  readonly summary: string;
  readonly input: string;
  readonly inputTruncated: boolean;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  /** The harness's own measurement, when it made one. */
  readonly durationMs: number | null;
  readonly status: 'streaming' | 'running' | 'ok' | 'error' | 'unfinished';
  readonly result: {
    readonly content: string;
    readonly truncated: boolean;
    readonly detail: ToolResultDetailWire | null;
  } | null;
  /** Output streamed so far while it runs. */
  readonly liveOutput: string | null;
}

export interface ToolRunGroupItem {
  readonly kind: 'tools';
  readonly key: string;
  readonly rows: readonly ToolRowItem[];
  readonly counts: Readonly<Record<ToolCategoryWire, number>>;
  /** The category of the newest actively executing row; `null` when nothing is executing. */
  readonly activeCategory: ToolCategoryWire | null;
  readonly settled: boolean;
  readonly errorCount: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
  /** The newest row still executing in this group, derived bottom-up from `rows`. */
  readonly runningRow: ToolRowItem | null;
  /** The newest row still streaming arguments in this group, derived bottom-up from `rows`. */
  readonly streamingRow: ToolRowItem | null;
}

export type TranscriptItem =
  | {
      readonly kind: 'user';
      readonly key: string;
      readonly promptId: string | null;
      readonly text: string;
      readonly skills: readonly string[];
      readonly attachments: readonly AttachmentRefWire[];
      readonly delivery: PromptDeliveryModeWire | null;
      readonly skippedPrompt: boolean;
      readonly createdAt: number | null;
    }
  | ToolRunGroupItem
  | {
      readonly kind: 'spawn';
      readonly key: string;
      readonly spawnId: string;
      readonly toolUseId: string;
    }
  /** Where the swarm's own row goes, in place of the call that started it. */
  | { readonly kind: 'swarm'; readonly key: string }
  | {
      readonly kind: 'reply';
      readonly key: string;
      readonly text: string;
      readonly streaming: boolean;
      readonly createdAt: number | null;
      /** Total elapsed duration for the turn when this is the final reply of a settled turn. */
      readonly turnDurationMs: number | null;
    }
  | {
      readonly kind: 'status';
      readonly key: string;
      readonly text: string;
      readonly createdAt: number | null;
    }
  | {
      readonly kind: 'compaction';
      readonly key: string;
      readonly entry: CompactionEntryWire;
    }
  | {
      readonly kind: 'checklist';
      readonly key: string;
      readonly steps: readonly ChecklistStepWire[];
      readonly createdAt: number | null;
    }
  /** A plan the agent wrote into its transcript (Codex's plan item), drawn as a folded card. */
  | {
      readonly kind: 'plan';
      readonly key: string;
      readonly title: string;
      /** The plan below its title heading. */
      readonly markdown: string;
      readonly createdAt: number | null;
    }
  | {
      readonly kind: 'turnEnd';
      readonly key: string;
      readonly outcome: Exclude<LiveSdkTurnOutcomeWire, 'success'>;
      readonly message: string | null;
      readonly resetsAt: number | null;
      readonly createdAt: number | null;
    }
  | { readonly kind: 'extra'; readonly key: string; readonly extra: TranscriptExtra };

const skillNames = (modifiers: readonly GuiModifier[] | undefined) =>
  (modifiers ?? []).map((modifier) =>
    modifier.name.startsWith('/') ? modifier.name : `/${modifier.name}`,
  );

interface OpenGroup {
  key: string;
  rows: ToolRowItem[];
}

function spawnByToolUseIdOf(spawns: ChatSession['spawns']): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  for (const spawn of spawns) {
    if (spawn.toolUseId !== undefined) map.set(spawn.toolUseId, spawn.id);
  }
  return map;
}

/**
 * Builds the main thread's transcript. `busy` decides whether the last tool group is still running;
 * any later entry (a reply, a prompt, a note) settles the group before it.
 */
export function transcriptItems(state: ChatState): readonly TranscriptItem[] {
  const session = state.session;
  if (session === null) return [];
  return buildItems({
    history: session.history,
    parent: null,
    extras: state.extras,
    streaming: mainStreamingText(state),
    streamingTools: state.streamingTools[''] ?? [],
    toolOutput: state.toolOutput,
    busy: session.busy,
    spawnByToolUseId: spawnByToolUseIdOf(session.spawns),
    swarmAnchor: session.swarm?.anchorToolUseId ?? null,
  });
}

/**
 * One agent's thread: a sub-agent's entries hang from the tool call that spawned it, a swarm
 * agent's from its conversation id. With its own streaming text; `running` stands in for `busy`, so its last tool group settles when it ends.
 */
export function threadItems(
  state: ChatState,
  parentToolUseId: string,
  running: boolean,
): readonly TranscriptItem[] {
  const session = state.session;
  if (session === null) return [];
  const streaming = state.streaming[parentToolUseId];
  return buildItems({
    history: session.history,
    parent: parentToolUseId,
    extras: [],
    streaming: streaming === undefined || streaming.length === 0 ? null : streaming,
    streamingTools: state.streamingTools[parentToolUseId] ?? [],
    toolOutput: state.toolOutput,
    busy: running,
    spawnByToolUseId: spawnByToolUseIdOf(session.spawns),
  });
}

/**
 * A standalone transcript read on demand (a dynamic-workflow agent): every entry is drawn, whatever
 * its parent, since the read is already scoped to that agent.
 */
export function entryItems(
  entries: readonly LiveSdkEntryWire[],
  running: boolean,
): readonly TranscriptItem[] {
  return buildItems({
    history: entries,
    parent: 'any',
    extras: [],
    streaming: null,
    streamingTools: [],
    toolOutput: {},
    busy: running,
  });
}

function isTurnStartPrompt(
  entry: LiveSdkEntryWire,
): entry is Extract<LiveSdkEntryWire, { readonly _tag: 'prompt' }> {
  return (
    entry._tag === 'prompt' &&
    !entry.isMeta &&
    (entry.delivery === undefined || entry.delivery === 'send')
  );
}

function buildItems({
  history,
  parent,
  extras,
  streaming,
  streamingTools,
  toolOutput,
  busy,
  spawnByToolUseId,
  swarmAnchor = null,
}: {
  readonly history: readonly LiveSdkEntryWire[];
  /** The thread drawn: the main thread (`null`), one parent tool use, or every entry. */
  readonly parent: string | null | 'any';
  readonly extras: ChatState['extras'];
  readonly streaming: string | null;
  readonly streamingTools: readonly StreamingToolCall[];
  readonly toolOutput: ChatState['toolOutput'];
  readonly busy: boolean;
  /** Explicit `toolUseId -> spawn.id` map for tool calls promoted dynamically (e.g. background shells). */
  readonly spawnByToolUseId?: ReadonlyMap<string, string> | undefined;
  /** The tool call the swarm row replaces; only the main thread has one. */
  readonly swarmAnchor?: string | null | undefined;
}): readonly TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const extrasByAnchor = new Map<number, TranscriptExtra[]>();
  for (const { anchor, extra } of extras) {
    const list = extrasByAnchor.get(anchor) ?? [];
    list.push(extra);
    extrasByAnchor.set(anchor, list);
  }
  const resultsById = new Map<string, Extract<LiveSdkEntryWire, { _tag: 'toolResult' }>>();
  let lastTurnBoundary = -1;
  history.forEach((entry, index) => {
    if (entry._tag === 'toolResult') resultsById.set(entry.toolUseId, entry);
    if (parent !== 'any' && entry.parentToolUseId !== parent) return;
    if ((entry._tag === 'prompt' && !entry.isMeta) || entry._tag === 'turnEnd') {
      lastTurnBoundary = index;
    }
  });

  const seenToolUseIds = new Set<string>();
  let replyOrdinal = 0;
  let group: OpenGroup | null = null;
  let turnStartedAt: number | null = null;
  let lastReplyIndex = -1;
  const finalizeTurnDuration = (endedAt: number | null) => {
    if (lastReplyIndex < 0 || turnStartedAt === null) return;
    const target = items[lastReplyIndex];
    if (target?.kind !== 'reply') return;
    const resolvedEnd = endedAt ?? target.createdAt;
    if (resolvedEnd === null || resolvedEnd < turnStartedAt) return;
    items[lastReplyIndex] = { ...target, turnDurationMs: resolvedEnd - turnStartedAt };
  };
  const closeGroup = (settled: boolean) => {
    if (group === null) return;
    items.push(groupItem(group, settled));
    group = null;
  };
  const pushExtras = (anchor: number) => {
    const anchored = extrasByAnchor.get(anchor);
    if (anchored === undefined) return;
    closeGroup(true);
    for (const extra of anchored) items.push({ kind: 'extra', key: extra.id, extra });
  };

  history.forEach((entry, index) => {
    pushExtras(index);
    if (parent !== 'any' && entry.parentToolUseId !== parent) return;
    const key = `h${index}`;
    switch (entry._tag) {
      case 'prompt':
        if (entry.isMeta) return;
        if (isTurnStartPrompt(entry)) {
          finalizeTurnDuration(null);
          turnStartedAt = entry.createdAt ?? null;
          lastReplyIndex = -1;
        }
        closeGroup(true);
        items.push({
          kind: 'user',
          key: entry.id ?? key,
          promptId: entry.id ?? null,
          text: entry.text,
          skills: skillNames(entry.modifiers),
          attachments: entry.attachments ?? [],
          delivery: entry.delivery ?? null,
          skippedPrompt: entry.skippedPrompt === true,
          createdAt: entry.createdAt ?? null,
        });
        return;
      case 'toolCall': {
        turnStartedAt ??= entry.startedAt ?? null;
        seenToolUseIds.add(entry.toolUseId);
        if (entry.toolUseId === swarmAnchor) {
          closeGroup(true);
          items.push({ kind: 'swarm', key });
          return;
        }
        const spawnId = entry.spawnId ?? spawnByToolUseId?.get(entry.toolUseId);
        if (spawnId !== undefined) {
          closeGroup(true);
          items.push({ kind: 'spawn', key, spawnId, toolUseId: entry.toolUseId });
          return;
        }
        const result = resultsById.get(entry.toolUseId);
        // Only an unanswered call in the active turn is still running; calls dropped in earlier or
        // settled turns will never receive a result.
        const stillRunning = result === undefined && busy && index > lastTurnBoundary;
        const row: ToolRowItem = {
          toolUseId: entry.toolUseId,
          name: entry.name,
          category: entry.category ?? 'explore',
          summary: entry.summary ?? entry.input,
          input: entry.input,
          inputTruncated: entry.truncated,
          startedAt: entry.startedAt ?? null,
          finishedAt: result?.finishedAt ?? null,
          durationMs: result?.durationMs ?? null,
          status:
            result === undefined
              ? stillRunning
                ? 'running'
                : 'unfinished'
              : result.isError
                ? 'error'
                : 'ok',
          result:
            result === undefined
              ? null
              : {
                  content: result.content,
                  truncated: result.truncated,
                  detail: result.detail ?? null,
                },
          liveOutput: stillRunning ? (toolOutput[entry.toolUseId] ?? null) : null,
        };
        group ??= { key: `tool-${entry.toolUseId}`, rows: [] };
        group.rows.push(row);
        return;
      }
      case 'toolResult':
      case 'thinking':
        if (entry._tag === 'thinking') turnStartedAt ??= entry.startedAt ?? null;
        // Results fold into their call's row; thinking is reported by the live status bar.
        return;
      case 'text':
        if (entry.text.trim().length === 0) return;
        turnStartedAt ??= entry.createdAt ?? null;
        closeGroup(true);
        items.push({
          kind: 'reply',
          key: `reply-${replyOrdinal++}`,
          text: entry.text,
          streaming: false,
          createdAt: entry.createdAt ?? null,
          turnDurationMs: null,
        });
        lastReplyIndex = items.length - 1;
        return;
      case 'checklist':
        // Main-thread checklists dock onto the composer (`activeChecklist`) instead of repeating
        // inline in the transcript; keep them out of the stream and don't split a tool run.
        if (parent === null) return;
        closeGroup(true);
        if (entry.steps.length > 0) {
          items.push({
            kind: 'checklist',
            key,
            steps: entry.steps,
            createdAt: entry.createdAt ?? null,
          });
        }
        return;
      case 'status': {
        closeGroup(true);
        // Codex records its plan as a status entry holding the whole markdown document.
        const plan = planDocumentHeading(entry.text);
        const createdAt = entry.createdAt ?? null;
        items.push(
          plan === null
            ? { kind: 'status', key, text: entry.text, createdAt }
            : { kind: 'plan', key, title: plan.title, markdown: plan.body, createdAt },
        );
        return;
      }
      case 'compaction': {
        closeGroup(true);
        items.push({
          kind: 'compaction',
          key: `compaction-${entry.id}`,
          entry,
        });
        return;
      }
      case 'turnEnd':
        finalizeTurnDuration(entry.createdAt ?? null);
        turnStartedAt = null;
        lastReplyIndex = -1;
        closeGroup(true);
        if (entry.outcome !== 'success') {
          items.push({
            kind: 'turnEnd',
            key,
            outcome: entry.outcome,
            message: entry.message ?? null,
            resetsAt: entry.resetsAt ?? null,
            createdAt: entry.createdAt ?? null,
          });
        }
        return;
    }
  });

  // Append any tool calls still streaming arguments into the open group (before finalizing).
  if (busy && streaming === null && streamingTools.length > 0) {
    for (const st of streamingTools) {
      if (seenToolUseIds.has(st.toolUseId)) continue;
      const row: ToolRowItem = {
        toolUseId: st.toolUseId,
        name: st.name,
        category: st.category,
        summary: st.summary,
        input: st.input,
        inputTruncated: false,
        startedAt: st.startedAt,
        finishedAt: null,
        durationMs: null,
        status: 'streaming',
        result: null,
        liveOutput: null,
      };
      group ??= { key: `tool-${st.toolUseId}`, rows: [] };
      group.rows.push(row);
    }
  }

  // The open group stays unfolded while the turn is busy, unless a reply has started streaming.
  closeGroup(!busy || streaming !== null);
  pushExtras(history.length);
  if (streaming !== null) {
    items.push({
      kind: 'reply',
      key: `reply-${replyOrdinal++}`,
      text: streaming,
      streaming: true,
      createdAt: null,
      turnDurationMs: null,
    });
  } else if (!busy) {
    finalizeTurnDuration(null);
  }
  // Extras anchored past the end (never, once clamped) still render rather than vanish.
  for (const [anchor, anchored] of extrasByAnchor) {
    if (anchor <= history.length) continue;
    for (const extra of anchored) items.push({ kind: 'extra', key: extra.id, extra });
  }
  return items;
}

function groupItem(group: OpenGroup, settledByContext: boolean): ToolRunGroupItem {
  const counts: Record<ToolCategoryWire, number> = { explore: 0, skill: 0, write: 0, cmd: 0 };
  let errorCount = 0;
  let startedAt: number | null = null;
  let finishedAt: number | null = null;
  let running: ToolRowItem | null = null;
  let streaming: ToolRowItem | null = null;
  for (const row of group.rows) {
    counts[row.category] += 1;
    if (row.status === 'error') errorCount += 1;
    if (row.status === 'running') running = row;
    if (row.status === 'streaming') streaming = row;
    // A call still streaming its arguments has not begun to run.
    if (row.status !== 'streaming' && row.startedAt !== null)
      startedAt = Math.min(startedAt ?? row.startedAt, row.startedAt);
    if (row.finishedAt !== null)
      finishedAt = Math.max(finishedAt ?? row.finishedAt, row.finishedAt);
  }
  const settled = settledByContext;
  return {
    kind: 'tools',
    key: group.key,
    rows: group.rows,
    counts,
    // Derived strictly bottom-up from individual tool call states: only an actively executing row
    // highlights its category (never a finished row or one that is still streaming arguments).
    activeCategory: running?.category ?? null,
    settled,
    errorCount,
    startedAt,
    finishedAt,
    runningRow: running,
    streamingRow: streaming,
  };
}

export type { BackgroundActivityCounts };

export type TranscriptActivity =
  | { readonly kind: 'thinking'; readonly since: number | null; readonly inferred: boolean }
  | {
      readonly kind: 'background';
      readonly title: string | null;
      readonly count: number;
      readonly byKind: BackgroundActivityCounts;
      readonly since: number | null;
    }
  | { readonly kind: 'tool'; readonly summary: string; readonly since: number | null };

function entryTimestamp(entry: LiveSdkEntryWire): number | null {
  switch (entry._tag) {
    case 'prompt':
    case 'text':
    case 'status':
    case 'checklist':
    case 'turnEnd':
      return entry.createdAt ?? null;
    case 'toolCall':
    case 'thinking':
      return entry.startedAt ?? null;
    case 'toolResult':
      return entry.finishedAt ?? null;
    case 'compaction':
      return entry.completedAt;
  }
}

function lastThreadEventAt(
  history: readonly LiveSdkEntryWire[],
  parentToolUseId: string | null,
): number | null {
  for (let i = history.length - 1; i >= 0; i -= 1) {
    const entry = history[i]!;
    if (entry.parentToolUseId !== parentToolUseId) continue;
    // Steered or queued follow-ups do not mark a new agent step; skip them so thinking elapsed time stays anchored.
    if (entry._tag === 'prompt' && entry.delivery !== undefined && entry.delivery !== 'send') {
      continue;
    }
    const at = entryTimestamp(entry);
    if (at !== null) return at;
    // Never leak a timestamp from an earlier turn if the current turn's boundary has no timestamp.
    if (entry._tag === 'prompt' || entry._tag === 'turnEnd') return null;
  }
  return null;
}

export type BackgroundActivity = Extract<TranscriptActivity, { readonly kind: 'background' }>;

function backgroundActivity(session: ChatSession): BackgroundActivity | null {
  const runningSpawns = session.spawns.filter((spawn) => spawn.status === 'running');
  let spawnShell = 0;
  let spawnSubagent = 0;
  let spawnWorkflow = 0;
  for (const spawn of runningSpawns) {
    if (spawn.kind === 'shell') spawnShell += 1;
    else if (spawn.kind === 'subagent') spawnSubagent += 1;
    else if (spawn.kind === 'workflow') spawnWorkflow += 1;
  }
  const reported = session.backgroundTasksByKind;
  const shell = Math.max(spawnShell, reported?.shell ?? 0);
  const subagent = Math.max(spawnSubagent, reported?.subagent ?? 0);
  const workflow = Math.max(spawnWorkflow, reported?.workflow ?? 0);
  const categorized = shell + subagent + workflow;
  const backgroundCount = Math.max(categorized, runningSpawns.length, session.backgroundTasks);
  if (backgroundCount === 0) return null;
  const other = Math.max(0, backgroundCount - categorized);
  const onlySpawn = backgroundCount === 1 && runningSpawns.length === 1 ? runningSpawns[0]! : null;
  const singleTitle =
    onlySpawn === null
      ? null
      : onlySpawn.kind === 'shell' && onlySpawn.subtitle
        ? onlySpawn.subtitle
        : onlySpawn.title;
  const since =
    onlySpawn !== null
      ? (onlySpawn.stretches.at(-1)?.startedAt ?? null)
      : backgroundCount === 1 && runningSpawns.length === 0
        ? session.backgroundTasksStartedAt
        : null;
  return {
    kind: 'background',
    title: singleTitle,
    count: backgroundCount,
    byKind: { shell, subagent, workflow, other },
    since,
  };
}

/**
 * Authoritative start timestamp for the active main-thread turn, derived strictly from runtime
 * history so refreshing mid-turn recomputes total elapsed time without resetting.
 */
export function activeTurnStartedAt(session: ChatSession): number | null {
  let earliestTurnEventAt: number | null = null;
  for (let i = session.history.length - 1; i >= 0; i -= 1) {
    const entry = session.history[i]!;
    if (entry.parentToolUseId !== null) continue;
    if (entry._tag === 'turnEnd') break;
    if (isTurnStartPrompt(entry)) {
      if (entry.createdAt !== undefined) return entry.createdAt;
      break;
    }
    const at = entryTimestamp(entry);
    if (at !== null) earliestTurnEventAt = at;
  }
  return (
    earliestTurnEventAt ??
    session.thinkingStartedAt ??
    session.backgroundTasksStartedAt ??
    session.spawns.find((spawn) => spawn.status === 'running')?.stretches.at(-1)?.startedAt ??
    null
  );
}

export type ComposerStatus =
  | { readonly kind: 'thinking'; readonly since: number | null }
  | { readonly kind: 'compacting'; readonly since: number | null }
  | { readonly kind: 'reply'; readonly since: number | null }
  | {
      readonly kind: 'tool';
      readonly toolUseId: string;
      readonly summary: string;
      readonly category: ToolCategoryWire;
      readonly since: number | null;
      readonly toolStartedAt: number | null;
    }
  | BackgroundActivity;

function findActiveTurnTool(
  items: readonly TranscriptItem[],
  includeActiveSurface: boolean,
): ToolRowItem | null {
  let lastUserIndex = -1;
  for (let i = items.length - 1; i >= 0; i -= 1) {
    if (items[i]?.kind === 'user') {
      lastUserIndex = i;
      break;
    }
  }
  const start = includeActiveSurface ? items.length - 1 : items.length - 2;
  for (let i = start; i > lastUserIndex; i -= 1) {
    const item = items[i];
    if (item?.kind !== 'tools') continue;
    const row = includeActiveSurface ? (item.runningRow ?? item.streamingRow) : item.runningRow;
    if (row !== null) return row;
  }
  return null;
}

type ResolvedActivity =
  | { readonly kind: 'thinking'; readonly since: number | null; readonly inferred: boolean }
  | { readonly kind: 'reply'; readonly since: number | null }
  | {
      readonly kind: 'tool';
      readonly toolUseId: string;
      readonly summary: string;
      readonly category: ToolCategoryWire;
      readonly since: number | null;
    }
  | BackgroundActivity;

/**
 * Single source of truth for what a busy thread is currently doing: explicit thinking, streaming
 * reply, active foreground tool, background work (main thread only), or inferred thinking gap.
 * Callers pick only whether inline active rows hide the indicator and which `since` anchor to use.
 */
function resolveThreadActivity({
  session,
  parentToolUseId,
  items,
  running,
  fallbackSince,
  includeActiveSurface,
}: {
  readonly session: ChatSession;
  readonly parentToolUseId: string | null;
  readonly items: readonly TranscriptItem[];
  readonly running: boolean;
  readonly fallbackSince: number | null;
  /** True for the docked composer bar (shows active tools & replies); false for inline ThinkingLine. */
  readonly includeActiveSurface: boolean;
}): ResolvedActivity | null {
  if (!running) return null;
  if (parentToolUseId === null && session.activeInteraction !== null) return null;

  const thinkingStartedAt =
    parentToolUseId === null
      ? session.thinkingStartedAt
      : (session.threadThinkingStartedAt[parentToolUseId] ?? null);
  if (thinkingStartedAt !== null) {
    return { kind: 'thinking', since: thinkingStartedAt, inferred: false };
  }

  const last = items.at(-1);
  if (last?.kind === 'reply' && last.streaming) {
    return includeActiveSurface ? { kind: 'reply', since: null } : null;
  }

  const activeTool = findActiveTurnTool(items, includeActiveSurface);
  if (activeTool !== null) {
    return {
      kind: 'tool',
      toolUseId: activeTool.toolUseId,
      summary: activeTool.summary,
      category: activeTool.category,
      since: activeTool.startedAt,
    };
  }

  if (parentToolUseId === null) {
    const bg = backgroundActivity(session);
    if (bg !== null) return bg;
  }

  if (
    !includeActiveSurface &&
    last?.kind === 'tools' &&
    (last.runningRow !== null || last.streamingRow !== null)
  ) {
    return null;
  }

  return {
    kind: 'thinking',
    since: lastThreadEventAt(session.history, parentToolUseId) ?? fallbackSince,
    inferred: true,
  };
}

/**
 * Unified live status for the bar above the main-pane composer: covers thinking, active tool
 * execution, streaming replies, and background jobs (`Waiting on …`) with total turn elapsed time.
 */
export function composerStatus(
  session: ChatSession,
  items: readonly TranscriptItem[],
): ComposerStatus | null {
  if (session.compactingStartedAt != null) {
    return { kind: 'compacting', since: session.compactingStartedAt };
  }
  const resolved = resolveThreadActivity({
    session,
    parentToolUseId: null,
    items,
    running: session.busy,
    fallbackSince: null,
    includeActiveSurface: true,
  });
  if (resolved === null) return null;
  const turnSince = activeTurnStartedAt(session);
  switch (resolved.kind) {
    case 'thinking':
      return { kind: 'thinking', since: turnSince };
    case 'reply':
      return { kind: 'reply', since: turnSince };
    case 'tool':
      return {
        kind: 'tool',
        toolUseId: resolved.toolUseId,
        summary: resolved.summary,
        category: resolved.category,
        since: turnSince,
        toolStartedAt: resolved.since,
      };
    case 'background':
      return { ...resolved, since: turnSince ?? resolved.since };
  }
}

/**
 * What the inline bottom status line of a busy sub-agent sidebar thread should report.
 */
export function threadActivity(
  session: ChatSession,
  parentToolUseId: string | null,
  items: readonly TranscriptItem[],
  running: boolean,
  fallbackSince: number | null = null,
): TranscriptActivity | null {
  const resolved = resolveThreadActivity({
    session,
    parentToolUseId,
    items,
    running,
    fallbackSince,
    includeActiveSurface: false,
  });
  if (resolved === null || resolved.kind === 'reply') return null;
  if (resolved.kind === 'tool') {
    return { kind: 'tool', summary: resolved.summary, since: resolved.since };
  }
  return resolved;
}

/** The categories a group's odometer shows: those with calls, in workflow order. */
export function presentCategories(group: ToolRunGroupItem): readonly ToolCategoryWire[] {
  return toolCategoryOrder.filter((category) => group.counts[category] > 0);
}

/** The newest rows a running group's conveyor shows. */
export function conveyorWindow(group: ToolRunGroupItem): readonly ToolRowItem[] {
  return group.rows.slice(Math.max(0, group.rows.length - conveyorRows));
}

/** `42s`, `9m 04s`, `3h 05m`. */
function formatSeconds(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const two = (value: number) => String(value).padStart(2, '0');
  return minutes < 60
    ? `${minutes}m ${two(seconds % 60)}s`
    : `${Math.floor(minutes / 60)}h ${two(minutes % 60)}m`;
}

/** `3.1s`, `42s`, `2m 05s`, `3h 05m`: how long a group or row ran. */
export function formatDuration(ms: number): string {
  return ms < 9_950 ? `${(ms / 1000).toFixed(1)}s` : formatSeconds(Math.round(ms / 1000));
}

/**
 * `42s`, `9m 04s`, `3h 05m`, for times recorded only to the second: tenths would claim precision they do not
 * have. `null` below one second, where the duration is left out.
 */
export function formatWholeSeconds(ms: number): string | null {
  const seconds = Math.floor(ms / 1000);
  return seconds < 1 ? null : formatSeconds(seconds);
}

export type StatusStepState = ChecklistStepStateWire;
export type StatusStep = ChecklistStepWire;

/** True when every step finished cleanly (at least one `done`, none `in_progress`, `pending`, or `failed`). */
export function isChecklistComplete(steps: readonly StatusStep[]): boolean {
  let hasDone = false;
  for (const step of steps) {
    if (step.state === 'done') {
      hasDone = true;
    } else if (step.state !== 'skipped') {
      return false;
    }
  }
  return hasDone;
}

/** Leading status glyph for a checklist summary (`TodoStrip` tag and inline `StepList` gutter dot). */
export function checklistGlyph(steps: readonly StatusStep[]): '!' | '✓' | '●' | '◦' {
  if (steps.some((step) => step.state === 'failed')) return '!';
  if (isChecklistComplete(steps)) return '✓';
  if (steps.some((step) => step.state === 'in_progress')) return '●';
  return '◦';
}

export interface DockedChecklist {
  /** Deterministic version key for this checklist snapshot in the session history. */
  readonly key: string;
  readonly steps: readonly StatusStep[];
}

function checklistFingerprint(steps: readonly StatusStep[]): string {
  return steps.map((step) => `${step.state}:${step.title}`).join('\u001f');
}

/**
 * The latest main-thread task checklist that is still relevant to dock above the composer.
 * Incomplete checklists carry forward across subsequent user prompts so the agent controls updates;
 * completed checklists clear once a new non-steer user prompt starts.
 */
export function activeChecklist(state: ChatState): DockedChecklist | null {
  const session = state.session;
  if (session === null) return null;
  let latest: DockedChecklist | null = null;
  for (let index = 0; index < session.history.length; index += 1) {
    const entry = session.history[index];
    if (entry === undefined || entry.parentToolUseId !== null) continue;
    if (entry._tag === 'prompt' && !entry.isMeta && entry.delivery !== 'steer') {
      if (latest !== null && isChecklistComplete(latest.steps)) {
        latest = null;
      }
      continue;
    }
    if (entry._tag === 'checklist' && entry.steps.length > 0) {
      latest = {
        key: `${index}:${checklistFingerprint(entry.steps)}`,
        steps: entry.steps,
      };
    }
  }
  return latest;
}

/**
 * The checklist to dock above the composer right now: hidden once a turn that completed all its
 * steps finishes, or when the user manually dismissed this checklist version.
 */
export function dockedChecklist(
  state: ChatState,
  dismissedKey: string | null = null,
): DockedChecklist | null {
  const entry = activeChecklist(state);
  if (entry === null) return null;
  const busy = state.session?.busy === true;
  if (!busy && isChecklistComplete(entry.steps)) return null;
  if (dismissedKey !== null && dismissedKey === entry.key) return null;
  return entry;
}

/**
 * Whether a live GUI chat pane should render its centered starter stage instead of a transcript.
 * Transient control errors (such as a failed settings change or interrupt) do not alter emptiness.
 */
export function isChatEmpty({
  session,
  transcriptLength,
  checklist,
  outboxLength,
}: {
  readonly session: ChatSession | null;
  readonly transcriptLength: number;
  readonly checklist: readonly StatusStep[] | null;
  readonly outboxLength: number;
}): boolean {
  return (
    session !== null &&
    transcriptLength === 0 &&
    checklist === null &&
    outboxLength === 0 &&
    session.thinkingStartedAt === null &&
    session.activeInteraction === null &&
    session.approvedPlan === null
  );
}
