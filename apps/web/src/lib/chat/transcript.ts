/**
 * The transcript the Chat UI draws, derived from the folded session: user bands, tool runs, replies,
 * notes and local cards, in order. Pure, so the grouping rules are tested without a DOM.
 *
 * The pane's transcript is the main thread (`parentToolUseId === null`); a sub-agent's entries
 * belong to its spawn, which the sidebar draws with `threadItems` from the same history.
 */
import type {
  AttachmentRefWire,
  GuiModifier,
  LiveSdkEntryWire,
  LiveSdkTurnOutcomeWire,
  PromptDeliveryModeWire,
  ToolCategoryWire,
  ToolResultDetailWire,
} from '@isagi/shared/contracts';

import { planDocumentHeading } from './plan-document.js';
import { mainStreamingText, type ChatState, type TranscriptExtra } from './reducer.js';

/** The odometer's categories, always in workflow order. */
export const toolCategoryOrder: readonly ToolCategoryWire[] = ['explore', 'write', 'cmd'];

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
  readonly status: 'running' | 'ok' | 'error';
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
  /** The category of the newest running row; `null` once the group settled. */
  readonly activeCategory: ToolCategoryWire | null;
  readonly settled: boolean;
  readonly errorCount: number;
  readonly startedAt: number | null;
  readonly finishedAt: number | null;
}

export type TranscriptItem =
  | {
      readonly kind: 'user';
      readonly key: string;
      readonly text: string;
      readonly skills: readonly string[];
      readonly attachments: readonly AttachmentRefWire[];
      readonly delivery: PromptDeliveryModeWire | null;
      readonly skippedPrompt: boolean;
    }
  | ToolRunGroupItem
  | {
      readonly kind: 'spawn';
      readonly key: string;
      readonly spawnId: string;
      readonly toolUseId: string;
    }
  | {
      readonly kind: 'reply';
      readonly key: string;
      readonly text: string;
      readonly streaming: boolean;
    }
  | { readonly kind: 'status'; readonly key: string; readonly text: string }
  /** A plan the agent wrote into its transcript (Codex's plan item), drawn as a folded card. */
  | {
      readonly kind: 'plan';
      readonly key: string;
      readonly title: string;
      /** The plan below its title heading. */
      readonly markdown: string;
    }
  | {
      readonly kind: 'turnEnd';
      readonly key: string;
      readonly outcome: Exclude<LiveSdkTurnOutcomeWire, 'success'>;
      readonly message: string | null;
      readonly resetsAt: number | null;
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
    toolOutput: state.toolOutput,
    busy: session.busy,
  });
}

/**
 * A sub-agent's thread: the entries whose parent is the tool call that spawned it, with its own
 * streaming text. `running` stands in for `busy`, so its last tool group settles when it ends.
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
    toolOutput: state.toolOutput,
    busy: running,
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
    toolOutput: {},
    busy: running,
  });
}

function buildItems({
  history,
  parent,
  extras,
  streaming,
  toolOutput,
  busy,
}: {
  readonly history: readonly LiveSdkEntryWire[];
  /** The thread drawn: the main thread (`null`), one parent tool use, or every entry. */
  readonly parent: string | null | 'any';
  readonly extras: ChatState['extras'];
  readonly streaming: string | null;
  readonly toolOutput: ChatState['toolOutput'];
  readonly busy: boolean;
}): readonly TranscriptItem[] {
  const items: TranscriptItem[] = [];
  const extrasByAnchor = new Map<number, TranscriptExtra[]>();
  for (const { anchor, extra } of extras) {
    const list = extrasByAnchor.get(anchor) ?? [];
    list.push(extra);
    extrasByAnchor.set(anchor, list);
  }
  const resultsById = new Map<string, Extract<LiveSdkEntryWire, { _tag: 'toolResult' }>>();
  for (const entry of history) {
    if (entry._tag === 'toolResult') resultsById.set(entry.toolUseId, entry);
  }

  let group: OpenGroup | null = null;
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
        closeGroup(true);
        items.push({
          kind: 'user',
          key: entry.id ?? key,
          text: entry.text,
          skills: skillNames(entry.modifiers),
          attachments: entry.attachments ?? [],
          delivery: entry.delivery ?? null,
          skippedPrompt: entry.skippedPrompt === true,
        });
        return;
      case 'toolCall': {
        if (entry.spawnId !== undefined) {
          closeGroup(true);
          items.push({ kind: 'spawn', key, spawnId: entry.spawnId, toolUseId: entry.toolUseId });
          return;
        }
        const result = resultsById.get(entry.toolUseId);
        const row: ToolRowItem = {
          toolUseId: entry.toolUseId,
          name: entry.name,
          category: entry.category ?? 'explore',
          summary: entry.summary ?? entry.input,
          input: entry.input,
          inputTruncated: entry.truncated,
          startedAt: entry.startedAt ?? null,
          finishedAt: result?.finishedAt ?? null,
          status: result === undefined ? 'running' : result.isError ? 'error' : 'ok',
          result:
            result === undefined
              ? null
              : {
                  content: result.content,
                  truncated: result.truncated,
                  detail: result.detail ?? null,
                },
          liveOutput: result === undefined ? (toolOutput[entry.toolUseId] ?? null) : null,
        };
        group ??= { key, rows: [] };
        group.rows.push(row);
        return;
      }
      case 'toolResult':
      case 'thinking':
        // Results fold into their call's row; thinking shows only as the live `Thinking…` line.
        return;
      case 'text':
        if (entry.text.trim().length === 0) return;
        closeGroup(true);
        items.push({ kind: 'reply', key, text: entry.text, streaming: false });
        return;
      case 'status': {
        closeGroup(true);
        // Codex records its plan as a status entry holding the whole markdown document.
        const plan = planDocumentHeading(entry.text);
        items.push(
          plan === null
            ? { kind: 'status', key, text: entry.text }
            : { kind: 'plan', key, title: plan.title, markdown: plan.body },
        );
        return;
      }
      case 'turnEnd':
        closeGroup(true);
        if (entry.outcome !== 'success') {
          items.push({
            kind: 'turnEnd',
            key,
            outcome: entry.outcome,
            message: entry.message ?? null,
            resetsAt: entry.resetsAt ?? null,
          });
        }
        return;
    }
  });

  // The open group is still running while the turn is, unless a reply has started streaming.
  closeGroup(!busy || streaming !== null);
  pushExtras(history.length);
  if (streaming !== null) {
    items.push({ kind: 'reply', key: 'streaming', text: streaming, streaming: true });
  }
  // Extras anchored past the end (never, once clamped) still render rather than vanish.
  for (const [anchor, anchored] of extrasByAnchor) {
    if (anchor <= history.length) continue;
    for (const extra of anchored) items.push({ kind: 'extra', key: extra.id, extra });
  }
  return items;
}

function groupItem(group: OpenGroup, settledByContext: boolean): ToolRunGroupItem {
  const counts: Record<ToolCategoryWire, number> = { explore: 0, write: 0, cmd: 0 };
  let errorCount = 0;
  let startedAt: number | null = null;
  let finishedAt: number | null = null;
  let running: ToolRowItem | null = null;
  for (const row of group.rows) {
    counts[row.category] += 1;
    if (row.status === 'error') errorCount += 1;
    if (row.status === 'running') running = row;
    if (row.startedAt !== null) startedAt = Math.min(startedAt ?? row.startedAt, row.startedAt);
    if (row.finishedAt !== null)
      finishedAt = Math.max(finishedAt ?? row.finishedAt, row.finishedAt);
  }
  const settled = settledByContext;
  const newest = group.rows.at(-1) ?? null;
  return {
    kind: 'tools',
    key: group.key,
    rows: group.rows,
    counts,
    activeCategory: settled ? null : ((running ?? newest)?.category ?? null),
    settled,
    errorCount,
    startedAt,
    finishedAt,
  };
}

/** The categories a group's odometer shows: those with calls, in workflow order. */
export function presentCategories(group: ToolRunGroupItem): readonly ToolCategoryWire[] {
  return toolCategoryOrder.filter((category) => group.counts[category] > 0);
}

/** The newest rows a running group's conveyor shows. */
export function conveyorWindow(group: ToolRunGroupItem): readonly ToolRowItem[] {
  return group.rows.slice(Math.max(0, group.rows.length - conveyorRows));
}

/** `3.1s`, `42s`, `2m 05s`: how long a group or row ran. */
export function formatDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1)}s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const minutes = Math.floor(ms / 60_000);
  const seconds = Math.round((ms % 60_000) / 1000);
  return `${minutes}m ${String(seconds).padStart(2, '0')}s`;
}
