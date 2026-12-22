/**
 * Shared helpers over recorded Fluidcast `WorkerEvent`s (program design §9.4): Isagi's own SDK wrapper format, one for
 * every SDK driver. The package exports `WorkerEvent` as a type only, so events are decoded structurally by `_tag`.
 */
import { Effect } from 'effect';

import type {
  BlockedKind,
  Degraded,
  GroupedSdkLine,
  IncarnationObserver,
  IncarnationSources,
  Observation,
  ObservationResult,
  RecordedSdkLine,
} from '../contract.js';
import type { Incarnation } from '../incarnation.js';
import { nativeRef, type NativeRef } from '../native-ref.js';
import { compareTimes } from './reduce.js';

export const sdkEventsSource = 'sdk-events.jsonl';

type DecodedEvent =
  | { readonly _tag: 'TurnStart' }
  | { readonly _tag: 'TurnEnd'; readonly outcome: string }
  | { readonly _tag: 'CompactionState'; readonly compacting: boolean }
  | { readonly _tag: 'Settled' }
  | { readonly _tag: 'SessionStarted'; readonly sessionId: string }
  | { readonly _tag: 'SessionResumed'; readonly sessionId: string }
  | { readonly _tag: 'ConversationReset' }
  | { readonly _tag: 'InteractionRequested'; readonly blockedKind: BlockedKind }
  | { readonly _tag: 'InteractionResolved' }
  | { readonly _tag: 'Ignored' }
  | { readonly _tag: 'Unrecognised' };

function decode(event: unknown): DecodedEvent {
  if (event === null || typeof event !== 'object') return { _tag: 'Unrecognised' };
  const value = event as Record<string, unknown>;
  switch (value._tag) {
    case 'Consumed':
      return { _tag: 'TurnStart' };
    case 'Entry': {
      const entry = value.entry;
      if (entry === null || typeof entry !== 'object') return { _tag: 'Unrecognised' };
      const fields = entry as Record<string, unknown>;
      // Child entries (a subagent's) are not the main agent's turn.
      if (fields.parentToolUseId !== null) return { _tag: 'Ignored' };
      if (fields._tag === 'status') return { _tag: 'Ignored' };
      return fields._tag === 'turnEnd'
        ? { _tag: 'TurnEnd', outcome: typeof fields.outcome === 'string' ? fields.outcome : '' }
        : { _tag: 'TurnStart' };
    }
    case 'CompactionState':
      return typeof value.compacting === 'boolean'
        ? { _tag: 'CompactionState', compacting: value.compacting }
        : { _tag: 'Unrecognised' };
    case 'Settled':
      return { _tag: 'Settled' };
    case 'BackgroundTasks':
      return { _tag: 'Ignored' };
    case 'SessionStarted':
      return typeof value.sessionId === 'string' && value.sessionId
        ? { _tag: 'SessionStarted', sessionId: value.sessionId }
        : { _tag: 'Unrecognised' };
    case 'SessionResumed':
      return typeof value.sessionId === 'string' && value.sessionId
        ? { _tag: 'SessionResumed', sessionId: value.sessionId }
        : { _tag: 'Unrecognised' };
    case 'ConversationReset':
      return { _tag: 'ConversationReset' };
    case 'InteractionRequested': {
      const kind =
        typeof value.kind === 'string'
          ? value.kind
          : value.interaction &&
              typeof value.interaction === 'object' &&
              typeof (value.interaction as { readonly kind?: unknown }).kind === 'string'
            ? (value.interaction as { readonly kind: string }).kind
            : null;
      if (kind === 'approval') return { _tag: 'InteractionRequested', blockedKind: 'permission' };
      if (kind === 'question' || kind === 'plan') {
        return { _tag: 'InteractionRequested', blockedKind: 'question' };
      }
      return { _tag: 'Unrecognised' };
    }
    case 'InteractionResolved':
      return { _tag: 'InteractionResolved' };
    default:
      return { _tag: 'Unrecognised' };
  }
}

/** The SDK turn rows of A §7, for one incarnation's lines. */
export function sdkObservations(lines: readonly RecordedSdkLine[]): {
  readonly observations: readonly Observation[];
  readonly degraded: readonly Degraded[];
} {
  const observations: Observation[] = [];
  const degraded: Degraded[] = [];
  let open = false;
  let compactSpan = false;
  let turnEnd: string | null = null;
  for (const { receivedAt: at, line } of lines) {
    if (line._tag === 'Gap') {
      open = false;
      compactSpan = false;
      turnEnd = null;
      observations.push({ _tag: 'Gap', at, lost: line.lost });
      continue;
    }
    const event = decode(line.event);
    switch (event._tag) {
      case 'TurnStart':
      case 'TurnEnd':
        if (compactSpan) break;
        if (!open) {
          open = true;
          observations.push({ _tag: 'Activity', at, state: 'working', turnStart: 'eligible' });
        }
        if (event._tag === 'TurnEnd') turnEnd = event.outcome;
        break;
      case 'CompactionState':
        if (event.compacting && !open && !compactSpan) {
          compactSpan = true;
          observations.push({ _tag: 'Activity', at, state: 'working', turnStart: 'ineligible' });
        }
        break;
      case 'Settled':
        if (compactSpan) {
          compactSpan = false;
          observations.push({ _tag: 'Activity', at, state: 'idle' });
        } else if (open) {
          // A period with no `turnEnd` completes successfully, as Fluidcast decides.
          const failed = turnEnd !== null && turnEnd !== 'success';
          observations.push({ _tag: 'Activity', at, state: failed ? 'error' : 'done' });
        } else {
          observations.push({ _tag: 'Activity', at, state: 'idle' });
        }
        open = false;
        turnEnd = null;
        break;
      case 'InteractionRequested':
        observations.push({ _tag: 'Blocked', at, kind: event.blockedKind });
        break;
      case 'InteractionResolved':
        if (open) {
          observations.push({ _tag: 'Activity', at, state: 'working', turnStart: 'ineligible' });
        }
        break;
      case 'SessionStarted':
      case 'SessionResumed':
      case 'ConversationReset':
      case 'Ignored':
        break;
      case 'Unrecognised':
        degraded.push({
          code: 'unrecognised_record',
          source: sdkEventsSource,
          detail: `unrecognised worker event at ${at}`,
        });
        break;
    }
  }
  return { observations, degraded };
}

export interface SdkIdentityEvidence {
  readonly timeline: readonly { readonly native: NativeRef; readonly at: string }[];
  /** Times of explicit GUI conversation resets (`/new`, `/clear`). */
  readonly resets: readonly string[];
  readonly current: boolean;
  readonly lost: boolean;
  readonly unreadable: readonly string[];
}

/**
 * A §9.1's SDK identity rule, applied only here: a `SessionStarted` counts as identity only when its incarnation also
 * has a turn start. A gap in the incarnation carrying the latest counted ID, or in a later incarnation that reported
 * an ID, means records that could change the answer were lost—unless a later `ConversationReset` superseded it.
 */
export function sdkIdentityEvidence(
  lines: readonly GroupedSdkLine[] | 'unreadable',
): SdkIdentityEvidence {
  if (lines === 'unreadable') {
    return {
      timeline: [],
      resets: [],
      current: false,
      lost: false,
      unreadable: [sdkEventsSource],
    };
  }
  const byIncarnation = new Map<
    Incarnation,
    {
      turnStart: boolean;
      gap: boolean;
      started: { readonly sessionId: string; readonly at: string }[];
      resumed: { readonly sessionId: string; readonly at: string }[];
    }
  >();
  const resets: string[] = [];
  for (const { incarnation, receivedAt, line } of lines) {
    let facts = byIncarnation.get(incarnation);
    if (!facts) {
      facts = { turnStart: false, gap: false, started: [], resumed: [] };
      byIncarnation.set(incarnation, facts);
    }
    if (line._tag === 'Gap') {
      facts.gap = true;
      continue;
    }
    const event = decode(line.event);
    if (event._tag === 'TurnStart' || event._tag === 'TurnEnd') facts.turnStart = true;
    if (event._tag === 'SessionStarted') {
      facts.started.push({ sessionId: event.sessionId, at: receivedAt });
    }
    if (event._tag === 'SessionResumed') {
      facts.resumed.push({ sessionId: event.sessionId, at: receivedAt });
    }
    if (event._tag === 'ConversationReset') {
      resets.push(receivedAt);
    }
  }
  const timeline: { native: NativeRef; at: string; incarnation: Incarnation }[] = [];
  for (const [incarnation, facts] of byIncarnation) {
    for (const resumed of facts.resumed) {
      timeline.push({ native: nativeRef(resumed.sessionId), at: resumed.at, incarnation });
    }
    if (!facts.turnStart) continue;
    for (const started of facts.started) {
      timeline.push({ native: nativeRef(started.sessionId), at: started.at, incarnation });
    }
  }
  timeline.sort((left, right) => compareTimes(left.at, right.at));
  resets.sort(compareTimes);
  const latest = timeline.at(-1);
  const latestReset = resets.at(-1) ?? null;
  const afterReset = (at: string) => latestReset === null || compareTimes(at, latestReset) >= 0;
  let lost = false;
  for (const [incarnation, facts] of byIncarnation) {
    if (!facts.gap) continue;
    if (latest?.incarnation === incarnation && afterReset(latest.at)) lost = true;
    const allIds = [...facts.started, ...facts.resumed];
    if (
      allIds.some(
        (entry) => (!latest || compareTimes(entry.at, latest.at) >= 0) && afterReset(entry.at),
      )
    ) {
      lost = true;
    }
  }
  return {
    timeline: timeline.map(({ native, at }) => ({ native, at })),
    resets,
    current: !lost,
    lost,
    unreadable: [],
  };
}

/** The SDK observer every SDK driver uses: recorded worker events only, no native source. */
export const sdkObserver = (): IncarnationObserver => ({
  poll: Effect.succeed({
    changed: false,
    unreadable: [],
    observe: (sources: IncarnationSources): ObservationResult => sdkObservations(sources.sdk),
  }),
});
