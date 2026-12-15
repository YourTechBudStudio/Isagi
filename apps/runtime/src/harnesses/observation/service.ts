/**
 * `AgentObservations` (program design §8): per-session observation built on demand from the runtime-written records
 * and each harness's identity tracker, reduced by the shared reducer and combined into one cached view. It reads no
 * native record itself: each harness's drivers and tracker do, behind `roster.ts` and `contract.ts`.
 *
 * Live refresh re-observes only stale incarnations; `refresh` re-reads everything and fails on any unreadable
 * source. Publication: a turn edge per new start or end (none for `ambiguous`), and `agent_session_changed` whenever
 * the view's marker string changes.
 */
import { Cause, Clock, Context, Data, Effect, Fiber, Layer, Semaphore, Stream } from 'effect';

import { describeOperationalCause } from '../../platform/diagnostics/index.js';
import { InternalEvents, type InternalEvent } from '../../platform/events/index.js';
import { runPeriodically } from '../../platform/fibers/index.js';
import type { DatabaseError } from '../../platform/persistence/index.js';
import { PtyService, type ProgramStatusSnapshot } from '../../pty-processes/index.js';
import {
  conversationUnavailable,
  noCapture,
  type ConversationTurn,
  type ConversationUnavailable,
  type Degraded,
  type GroupedReport,
  type GroupedSdkLine,
  type Harness,
  type IdentityRead,
  type IdentityTracker,
  type IncarnationObserver,
  type LiveState,
  type Observation,
  type ObservationResult,
  type ObservedSession,
  type Observe,
  type RecordedReport,
  type RecordedSdkLine,
  type ResumePlan,
  type TurnRef,
} from '../contract.js';
import { ptyIncarnation, sdkIncarnation, type Incarnation } from '../incarnation.js';
import { AgentSessionArtifacts, type MarkerRead, type SessionFolder } from '../ledger.js';
import {
  HarnessObservationTargets,
  type HarnessObservationTarget,
} from '../observation-targets.js';
import { implementation } from '../roster.js';
import type { ConversationMessage } from '../types.js';
import { liveStateFromObservations } from './program-status.js';
import { programStatusTail, readAllSdkLines, sdkEventsTail, type RuntimeTail } from './records.js';
import { compareTimes, reduceIncarnation, type IncarnationState } from './reduce.js';
import { decideResumePlan } from './resume.js';
import { AgentConversationResetError, recordSdkConversationReset } from './sdk-recorder.js';
import {
  combineView,
  resumeHintOf,
  viewMarker,
  type AgentObservationView,
  type ObservedTurn,
} from './view.js';

export class AgentObservationRefreshError extends Data.TaggedError('AgentObservationRefreshError')<{
  readonly agentSessionId: number;
  /** Every source or operation that could not be read in this pass: file paths, or `inventory_refresh`. */
  readonly unreadable: readonly string[];
  readonly message: string;
}> {}

/** What admission needs from one receiving terminal (program design §8.1, §13.2). */
export interface TerminalAdmission {
  /** The PTY's capture position, or null when it has no capture or is no longer live. */
  readonly snapshot: ProgramStatusSnapshot | null;
  readonly live: LiveState;
}

/** How often live sessions are refreshed when no trigger arrives. */
const pollInterval = '500 millis';

/**
 * Module-internal: one poll pass and one session's live refresh, built beside the service so tests can drive a pass
 * instead of waiting for the interval. Only `testing.ts` provides it.
 */
export class AgentObservationsInternals extends Context.Service<
  AgentObservationsInternals,
  {
    readonly pollOnce: Effect.Effect<void, DatabaseError>;
    readonly pollSession: (agentSessionId: number) => Effect.Effect<void>;
    /** How many times each incarnation of a session was re-observed, for tests of refresh cost. */
    readonly observeRuns: (agentSessionId: number) => Readonly<Record<string, number>>;
  }
>()('isagi/runtime/harnesses/AgentObservationsInternals') {}

interface IncarnationEntry {
  observer: IncarnationObserver | null;
  wake: Fiber.Fiber<void, never> | null;
  woke: boolean;
  result: ObservationResult;
  state: IncarnationState;
  unreadable: readonly string[];
  pendingLoss: number;
  /** Losses seen as events but not yet written as gap lines. */
  inMemoryGaps: { readonly at: string; readonly lost: number }[];
  /** `inMemoryGaps` changed since the cached state was computed: the loss must be applied at once. */
  gapsChanged: boolean;
  /** How many of this incarnation's filed lines the cached state was computed from; -1 before the first. */
  observedLines: number;
  /**
   * The liveness the cached result and state were computed for. Admission observes as live and refresh as its target
   * says, so the cache keys on this, not on `live`.
   */
  observedLive: boolean;
  /** Whether the last refresh found this the live incarnation: drives wake-watching. Set only by refresh. */
  live: boolean;
  /** How many times `observe` ran: the cost a live refresh is meant to keep proportionate. */
  observeRuns: number;
}

interface SessionEntry {
  readonly id: number;
  session: ObservedSession;
  harness: Harness | null;
  readonly folder: SessionFolder;
  tails: { programStatus: RuntimeTail<GroupedReport>; sdk: RuntimeTail<GroupedSdkLine> };
  reports: Map<Incarnation, RecordedReport[]>;
  sdkLines: Map<Incarnation, RecordedSdkLine[]>;
  allSdk: GroupedSdkLine[];
  runtimeUnreadable: { programStatus: string | null; sdk: string | null };
  tailDegraded: Degraded[];
  /** A runtime file was rotated or truncated: the next pass rebuilds and publishes as a baseline. */
  rebased: boolean;
  identity: IdentityTracker | null;
  identityUnreadable: readonly string[];
  identityRead: IdentityRead;
  incarnations: Map<Incarnation, IncarnationEntry>;
  target: HarnessObservationTarget;
  marker: MarkerRead;
  view: AgentObservationView;
  published: { edges: Set<string>; marker: string };
  initialized: boolean;
  logged: Set<string>;
}

const emptyIdentity: IdentityRead = {
  latest: null,
  current: false,
  resetSinceLatest: false,
  unreadable: [],
  lost: false,
  conversationAt: () => null,
  conversationSince: null,
};

const emptyState: IncarnationState = {
  activity: 'idle',
  attention: 'idle',
  blockedKind: null,
  turns: [],
  gaps: [],
  synced: true,
  readyAt: null,
};

/** A view for a session with no entry: it was deleted, or its harness has no implementation (program design §8.1). */
function minimalView(input: {
  readonly marker: MarkerRead;
  readonly displayName: string;
  readonly identity: IdentityRead;
  readonly unavailable: boolean;
}): AgentObservationView {
  return {
    marker: input.marker,
    live: false,
    observed: false,
    attention: 'idle',
    activity: 'idle',
    blockedKind: null,
    ready: false,
    turns: [],
    gaps: [],
    conversationHasTurn: false,
    // An unavailable harness keeps `resume`: the launch gate refuses it with `harness_unavailable` (A §13.1).
    resumeHint:
      input.unavailable && input.marker.status === 'valid'
        ? { _tag: 'resume' }
        : resumeHintOf(input.marker, input.identity),
    description: { displayName: input.displayName, nativeSessionId: null },
    unreadable: [],
    degraded: [],
  };
}

function isLiveExecution(target: HarnessObservationTarget): Incarnation | null {
  const active = target.activeExecution;
  if (active === null) return null;
  if (active.kind === 'pty')
    return active.status === 'starting' || active.status === 'running' ? active.incarnation : null;
  return active.live ? active.incarnation : null;
}

function edgeKeys(turn: ObservedTurn) {
  return {
    start: `${turn.incarnation}|${turn.startedAt}||open`,
    end:
      turn.end === null
        ? null
        : `${turn.incarnation}|${turn.startedAt}|${turn.end.at}|${turn.end.outcome}`,
  };
}

function edgeEvents(agentSessionId: number, turn: ObservedTurn, published: ReadonlySet<string>) {
  const keys = edgeKeys(turn);
  const events: { readonly key: string; readonly event: InternalEvent | null }[] = [];
  if (!published.has(keys.start)) {
    events.push({
      key: keys.start,
      event: {
        type: 'turn_started',
        agentSessionId,
        seq: turn.ref.seq,
        recordedAt: turn.startedAt,
      },
    });
  }
  const end = turn.end;
  if (end !== null && keys.end !== null && !published.has(keys.end)) {
    events.push({
      key: keys.end,
      event:
        end.outcome === 'ended'
          ? { type: 'turn_ended', agentSessionId, seq: turn.ref.seq, recordedAt: end.at }
          : end.outcome === 'failed'
            ? {
                type: 'turn_failed',
                agentSessionId,
                seq: turn.ref.seq,
                recordedAt: end.at,
                reason: end.reason,
              }
            : // `ambiguous` publishes nothing: no wait can trust it.
              null,
    });
  }
  return events;
}

/**
 * Builds the service and its internals. `periodicPoll` is false only for tests that must prove a refresh came from a
 * trigger (an event or a `wake`) and not from the 500 ms poll.
 */
export const makeAgentObservationsContextWith = (options: { readonly periodicPoll: boolean }) =>
  Effect.gen(function* () {
    const targets = yield* HarnessObservationTargets;
    const artifacts = yield* AgentSessionArtifacts;
    const events = yield* InternalEvents;
    const pty = yield* PtyService;
    const scope = yield* Effect.scope;
    const entries = new Map<number, SessionEntry>();
    const semaphores = new Map<number, Semaphore.Semaphore>();
    const ownerByPty = new Map<number, number>();

    const semaphoreFor = (id: number) =>
      Effect.suspend(() => {
        const existing = semaphores.get(id);
        if (existing) return Effect.succeed(existing);
        return Effect.map(Semaphore.make(1), (semaphore) => {
          const raced = semaphores.get(id);
          if (raced) return raced;
          semaphores.set(id, semaphore);
          return semaphore;
        });
      });

    const withSession = <A, E, R>(id: number, effect: Effect.Effect<A, E, R>) =>
      Effect.flatMap(semaphoreFor(id), (semaphore) => semaphore.withPermits(1)(effect));

    /** Logs once per key until it recovers. */
    const logOnce = (entry: SessionEntry, key: string, message: string, fields: object) =>
      entry.logged.has(key)
        ? Effect.void
        : Effect.sync(() => entry.logged.add(key)).pipe(
            Effect.andThen(
              Effect.logWarning(message).pipe(
                Effect.annotateLogs({ agentSessionId: entry.id, ...fields }),
              ),
            ),
          );

    const recovered = (entry: SessionEntry, key: string) => {
      entry.logged.delete(key);
    };

    const trackTarget = (target: HarnessObservationTarget) => {
      const active = target.activeExecution;
      if (active?.kind === 'pty') ownerByPty.set(active.ptyProcessId, target.agentSessionId);
    };

    const newEntry = (target: HarnessObservationTarget, marker: MarkerRead): SessionEntry => {
      const folder = artifacts.paths({ agentSessionId: target.agentSessionId });
      const harness = implementation(target.harness);
      const session = { id: target.agentSessionId, harness: target.harness, cwd: target.cwd };
      const view = minimalView({
        marker,
        displayName: harness?.displayName ?? target.harness,
        identity: emptyIdentity,
        unavailable: harness === null,
      });
      return {
        id: target.agentSessionId,
        session,
        harness,
        folder,
        tails: {
          programStatus: programStatusTail(folder.programStatusPath),
          sdk: sdkEventsTail(folder.sdkEventsPath),
        },
        reports: new Map(),
        sdkLines: new Map(),
        allSdk: [],
        runtimeUnreadable: { programStatus: null, sdk: null },
        tailDegraded: [],
        rebased: false,
        identity: harness === null ? null : harness.identity(session, folder),
        identityUnreadable: [],
        identityRead: emptyIdentity,
        incarnations: new Map(),
        target,
        marker,
        view,
        published: { edges: new Set(), marker: viewMarker(view) },
        initialized: false,
        logged: new Set(),
      };
    };

    const resetRecords = (entry: SessionEntry) => {
      entry.tails = {
        programStatus: programStatusTail(entry.folder.programStatusPath),
        sdk: sdkEventsTail(entry.folder.sdkEventsPath),
      };
      entry.reports = new Map();
      entry.sdkLines = new Map();
      entry.allSdk = [];
      entry.tailDegraded = [];
      for (const incarnation of entry.incarnations.values()) incarnation.observedLines = -1;
    };

    const incarnationFor = (entry: SessionEntry, incarnation: Incarnation): IncarnationEntry => {
      const existing = entry.incarnations.get(incarnation);
      if (existing) return existing;
      const created: IncarnationEntry = {
        observer: null,
        wake: null,
        woke: false,
        result: { observations: [], degraded: [] },
        state: emptyState,
        unreadable: [],
        pendingLoss: 0,
        inMemoryGaps: [],
        gapsChanged: false,
        observedLines: -1,
        observedLive: false,
        live: false,
        observeRuns: 0,
      };
      entry.incarnations.set(incarnation, created);
      return created;
    };

    /** A durable gap line covers the run of losses that ended with it: their in-memory gaps go. */
    const coverInMemoryGaps = (incarnation: IncarnationEntry, at: string) => {
      incarnation.inMemoryGaps = incarnation.inMemoryGaps.filter(
        (gap) => compareTimes(gap.at, at) < 0,
      );
    };

    /** Files newly tailed program-status lines into the entry; enough to make their incarnation stale. */
    const advanceProgramStatus = (entry: SessionEntry, minBytes?: number): Effect.Effect<void> =>
      Effect.gen(function* () {
        const read = yield* entry.tails.programStatus.read(minBytes);
        if (read.rebased) {
          entry.rebased = true;
          resetRecords(entry);
          return yield* advanceProgramStatus(entry, minBytes);
        }
        entry.runtimeUnreadable.programStatus = read.unreadable;
        entry.tailDegraded.push(...read.degraded);
        for (const line of read.appended) {
          const lines = entry.reports.get(line.incarnation) ?? [];
          lines.push({ receivedAt: line.receivedAt, line: line.line });
          entry.reports.set(line.incarnation, lines);
          const incarnation = incarnationFor(entry, line.incarnation);
          if (line.line._tag === 'Gap') coverInMemoryGaps(incarnation, line.receivedAt);
        }
      });

    const advanceSdk = (entry: SessionEntry): Effect.Effect<void> =>
      Effect.gen(function* () {
        const read = yield* entry.tails.sdk.read();
        if (read.rebased) {
          entry.rebased = true;
          resetRecords(entry);
          yield* advanceProgramStatus(entry);
          return yield* advanceSdk(entry);
        }
        entry.runtimeUnreadable.sdk = read.unreadable;
        entry.tailDegraded.push(...read.degraded);
        for (const line of read.appended) {
          entry.allSdk.push(line);
          const lines = entry.sdkLines.get(line.incarnation) ?? [];
          lines.push({ receivedAt: line.receivedAt, line: line.line });
          entry.sdkLines.set(line.incarnation, lines);
          const incarnation = incarnationFor(entry, line.incarnation);
          if (line.line._tag === 'Gap') coverInMemoryGaps(incarnation, line.receivedAt);
        }
      });

    const filedLines = (entry: SessionEntry, incarnation: Incarnation) =>
      (entry.reports.get(incarnation)?.length ?? 0) +
      (entry.sdkLines.get(incarnation)?.length ?? 0);

    const startWake = (entry: SessionEntry, state: IncarnationEntry) =>
      Effect.gen(function* () {
        const wake = state.observer?.wake;
        if (wake === undefined || state.wake !== null) return;
        // Each wake's pass is forked, not run inline: a pass that finds the incarnation no longer live stops this very
        // fiber, and would otherwise cut itself short before it publishes.
        state.wake = yield* Stream.runForEach(wake, () =>
          Effect.sync(() => {
            state.woke = true;
          }).pipe(Effect.andThen(Effect.forkIn(pollSession(entry.id), scope))),
        ).pipe(Effect.forkIn(scope));
      });

    const stopWake = (state: IncarnationEntry) =>
      Effect.suspend(() => {
        const fiber = state.wake;
        state.wake = null;
        return fiber === null ? Effect.void : Fiber.interrupt(fiber);
      });

    const dropEntry = (id: number) =>
      Effect.suspend(() => {
        const entry = entries.get(id);
        entries.delete(id);
        if (entry === undefined) return Effect.void;
        return Effect.forEach(entry.incarnations.values(), stopWake, { discard: true });
      });

    const absentView = (id: number, harnessName: string | null) =>
      Effect.map(artifacts.readMarker(id), (marker) =>
        minimalView({
          marker,
          displayName: harnessName ?? '',
          identity: emptyIdentity,
          unavailable: false,
        }),
      );

    /**
     * The one way an incarnation is observed, shared by refresh and admission: polls its observer's native sources
     * when anything could have changed, re-runs `observe` and the reducer when something did, and caches the result
     * on `state`. `poll` is stateful (`changed` reports what changed since the previous poll), so every caller must
     * keep what it observed here; publishing stays with refresh, which rebuilds the view from the cached state.
     * `snapshot` is the live capture of a live terminal incarnation, else null. Returns the incarnation's degradations.
     */
    const observeIncarnation = (
      entry: SessionEntry,
      incarnation: Incarnation,
      state: IncarnationEntry,
      driver: { readonly observe: Observe },
      input: {
        readonly mode: 'live' | 'fresh';
        readonly baseline: boolean;
        readonly live: boolean;
        readonly snapshot: ProgramStatusSnapshot | null;
      },
    ): Effect.Effect<readonly Degraded[]> =>
      Effect.gen(function* () {
        const { mode, baseline, live, snapshot } = input;
        const currentMillis = yield* Clock.currentTimeMillis;
        const pendingLoss = snapshot !== null ? snapshot.pendingLoss : 0;
        const filed = filedLines(entry, incarnation);
        const due =
          state.result.recheckAt !== undefined &&
          currentMillis >= Date.parse(state.result.recheckAt);
        const mustPoll =
          mode === 'fresh' ||
          baseline ||
          live ||
          state.observedLive !== live ||
          filed !== state.observedLines ||
          state.woke ||
          state.gapsChanged ||
          due;
        if (!mustPoll) return state.result.degraded;
        state.observer ??= driver.observe(entry.session, incarnation, entry.folder);
        const poll = yield* state.observer.poll;
        const stale =
          mode === 'fresh' ||
          baseline ||
          filed !== state.observedLines ||
          poll.changed ||
          JSON.stringify(poll.unreadable) !== JSON.stringify(state.unreadable) ||
          pendingLoss !== state.pendingLoss ||
          state.observedLive !== live ||
          due ||
          state.woke ||
          state.gapsChanged;
        state.unreadable = poll.unreadable;
        state.woke = false;
        if (stale) {
          state.observeRuns += 1;
          state.result = poll.observe({
            programStatus: entry.reports.get(incarnation) ?? [],
            sdk: entry.sdkLines.get(incarnation) ?? [],
            live,
            capture:
              snapshot !== null
                ? { pendingLoss: snapshot.pendingLoss, capturedAt: snapshot.at }
                : noCapture,
            folder: entry.folder,
          });
          const gaps: Observation[] = state.inMemoryGaps.map((gap) => ({
            _tag: 'Gap',
            at: gap.at,
            lost: gap.lost,
          }));
          state.state = reduceIncarnation([...state.result.observations, ...gaps], live);
          state.observedLines = filed;
          state.observedLive = live;
          state.gapsChanged = false;
          state.pendingLoss = pendingLoss;
        }
        return state.result.degraded;
      });

    /**
     * One session's pass (program design §8.4). Runs under the session's semaphore, and reads its target there: a
     * target read before the lock may be older than a pass that ran meanwhile, and applying it would undo that pass.
     */
    const refreshLocked = (
      id: number,
      mode: 'live' | 'fresh',
    ): Effect.Effect<AgentObservationView, AgentObservationRefreshError> =>
      Effect.gen(function* () {
        let entry = entries.get(id);
        const listed = yield* targets.list({ mode: 'one', id }).pipe(Effect.result);
        if (listed._tag === 'Failure') {
          if (mode === 'fresh') {
            return yield* new AgentObservationRefreshError({
              agentSessionId: id,
              unreadable: ['inventory_refresh'],
              message: `Agent session ${id} observation could not be refreshed: its session record could not be read.`,
            });
          }
          yield* Effect.logWarning('Agent observation target could not be read').pipe(
            Effect.annotateLogs({ agentSessionId: id, cause: String(listed.failure) }),
          );
          if (entry !== undefined) return entry.view;
          return yield* absentView(id, null);
        }
        const target = listed.success[0];
        if (target === undefined) {
          yield* dropEntry(id);
          return yield* absentView(id, null);
        }
        trackTarget(target);

        const targetChanged =
          entry !== undefined && JSON.stringify(entry.target) !== JSON.stringify(target);
        if (entry === undefined) {
          entry = newEntry(target, yield* artifacts.readMarker(id));
          entries.set(id, entry);
        } else {
          entry.target = target;
          entry.session = { id, harness: target.harness, cwd: target.cwd };
        }
        if (mode === 'fresh' || targetChanged) entry.marker = yield* artifacts.readMarker(id);

        const harness = entry.harness;
        if (harness === null) {
          entry.view = minimalView({
            marker: entry.marker,
            displayName: target.harness,
            identity: emptyIdentity,
            unavailable: true,
          });
          entry.initialized = true;
          return entry.view;
        }

        const liveIncarnation = isLiveExecution(target);
        const active = target.activeExecution;
        const snapshot =
          active?.kind === 'pty' && liveIncarnation !== null
            ? yield* pty.programStatusSnapshot({ ptyProcessId: active.ptyProcessId })
            : null;
        yield* advanceProgramStatus(entry, snapshot?.durableBytes);
        yield* advanceSdk(entry);
        const baseline = !entry.initialized || entry.rebased;

        if (liveIncarnation !== null) incarnationFor(entry, liveIncarnation);
        const degraded: Degraded[] = [...entry.tailDegraded];

        for (const [incarnation, state] of entry.incarnations) {
          const live = incarnation === liveIncarnation;
          const sdk = incarnation.startsWith('sdk:');
          const driver = sdk ? harness.drivers.sdk : harness.drivers.terminal;
          if (driver === undefined) {
            degraded.push({
              code: 'unrecognised_record',
              source: entry.folder.sdkEventsPath,
              detail: `${incarnation} recorded for a harness with no SDK driver`,
            });
            continue;
          }
          degraded.push(
            ...(yield* observeIncarnation(entry, incarnation, state, driver, {
              mode,
              baseline,
              live,
              snapshot: live ? snapshot : null,
            })),
          );
          state.live = live;
          if (live) yield* startWake(entry, state);
          else yield* stopWake(state);
        }

        if (entry.identity !== null) {
          const polled = yield* entry.identity.poll;
          entry.identityUnreadable = polled.unreadable;
          const sdkUnreadable = entry.runtimeUnreadable.sdk !== null;
          entry.identityRead = entry.identity.read({
            legacySeed:
              entry.marker.status === 'valid' && entry.marker.version === 1
                ? entry.marker.legacySeed
                : null,
            sdk: sdkUnreadable ? 'unreadable' : entry.allSdk,
          });
        }

        const unreadable = [
          ...(entry.runtimeUnreadable.programStatus === null
            ? []
            : [entry.runtimeUnreadable.programStatus]),
          ...(entry.runtimeUnreadable.sdk === null ? [] : [entry.runtimeUnreadable.sdk]),
          ...[...entry.incarnations.values()].flatMap((state) => state.unreadable),
          ...entry.identityUnreadable,
        ];
        const uniqueUnreadable = [...new Set(unreadable)].sort();
        for (const path of uniqueUnreadable) {
          yield* logOnce(entry, `unreadable:${path}`, 'Agent observation source is unreadable', {
            path,
          });
        }
        for (const key of [...entry.logged]) {
          if (key.startsWith('unreadable:') && !uniqueUnreadable.includes(key.slice(11)))
            recovered(entry, key);
        }
        for (const item of degraded) {
          yield* logOnce(
            entry,
            `degraded:${item.code}:${item.source}`,
            'Agent observation evidence degraded',
            { code: item.code, source: item.source, detail: item.detail ?? null },
          );
        }

        const view = combineView({
          agentSessionId: id,
          marker: entry.marker,
          incarnations: [...entry.incarnations]
            .filter(([incarnation]) =>
              incarnation.startsWith('sdk:') ? harness.drivers.sdk !== undefined : true,
            )
            .map(([incarnation, state]) => ({ incarnation, state: state.state, live: state.live })),
          identity: entry.identityRead,
          describe: harness.describe,
          unreadable: uniqueUnreadable,
          degraded,
        });
        entry.view = view;
        yield* publish(entry, view, baseline);
        entry.initialized = true;
        entry.rebased = false;

        if (mode === 'fresh' && uniqueUnreadable.length > 0) {
          return yield* new AgentObservationRefreshError({
            agentSessionId: id,
            unreadable: uniqueUnreadable,
            message: `Agent session ${id} observation has unreadable sources: ${uniqueUnreadable.join(', ')}.`,
          });
        }
        return view;
      });

    /**
     * Turn edges and `agent_session_changed`. A baseline marks every recovered edge published, except a newly
     * detected `session_died`, which a waiting workflow must still hear about.
     */
    const publish = (entry: SessionEntry, view: AgentObservationView, baseline: boolean) =>
      Effect.gen(function* () {
        for (const turn of view.turns) {
          for (const { key, event } of edgeEvents(entry.id, turn, entry.published.edges)) {
            entry.published.edges.add(key);
            if (event === null) continue;
            const newDeath = event.type === 'turn_failed' && event.reason === 'session_died';
            if (baseline && !newDeath) continue;
            yield* events.publish(event);
          }
        }
        const marker = viewMarker(view);
        const changed = marker !== entry.published.marker;
        entry.published.marker = marker;
        if (changed && entry.initialized) {
          yield* events.publish({ type: 'agent_session_changed', agentSessionId: entry.id });
        }
      });

    const refreshSession = (id: number, mode: 'live' | 'fresh') =>
      withSession(id, refreshLocked(id, mode));

    /** A live pass that never fails: a failure is logged, an interruption still ends it. */
    const pollSession = (id: number): Effect.Effect<void> =>
      refreshSession(id, 'live').pipe(
        Effect.asVoid,
        Effect.catch((error) =>
          Effect.logWarning('Agent observation refresh failed', error).pipe(
            Effect.annotateLogs({ agentSessionId: id }),
          ),
        ),
        Effect.catchDefect((defect) =>
          Effect.logWarning('Agent observation refresh failed', Cause.die(defect)).pipe(
            Effect.annotateLogs({ agentSessionId: id }),
          ),
        ),
      );

    const pollOnce = Effect.gen(function* () {
      // The list only chooses which sessions to refresh; each pass re-reads its own target under its lock.
      // Also sweep cached entries whose view still reports `live: true` so a missed exit event flips `live`
      // to `false` on the next pass (re-observing the exited incarnation once via `observedLive !== live`).
      const live = yield* targets.list({ mode: 'live' });
      const ids = new Set<number>(live.map((target) => target.agentSessionId));
      for (const [id, entry] of entries) {
        if (entry.view.live) ids.add(id);
      }
      yield* Effect.forEach([...ids], pollSession, {
        concurrency: 4,
        discard: true,
      });
    });

    const addInMemoryGap = (id: number, incarnation: Incarnation, at: string) =>
      withSession(
        id,
        Effect.sync(() => {
          const entry = entries.get(id);
          if (entry === undefined) return;
          const state = incarnationFor(entry, incarnation);
          state.inMemoryGaps.push({ at, lost: 1 });
          state.gapsChanged = true;
        }),
      );

    const triggers = yield* events.subscribe([
      'pty_program_status_recorded',
      'pty_program_status_capture_failed',
      'agent_session_sdk_event_recorded',
      'agent_session_sdk_capture_failed',
      'pty_process_started',
      'pty_process_exited',
      'pty_process_failed',
      'pty_process_killed',
      'agent_session_execution_changed',
      'durable_session_deleted',
    ]);
    yield* triggers.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          switch (event.type) {
            case 'agent_session_execution_changed':
            case 'agent_session_sdk_event_recorded':
              return yield* pollSession(event.agentSessionId);
            case 'durable_session_deleted':
              // The refresh finds no target and drops the entry, so `view` serves the absent view and memory stays
              // bounded by the sessions that exist.
              if (event.identity.kind !== 'agent_session') return;
              return yield* pollSession(event.identity.sessionId);
            case 'agent_session_sdk_capture_failed':
              yield* addInMemoryGap(
                event.agentSessionId,
                sdkIncarnation(event.sdkExecutionId),
                event.at,
              );
              return yield* pollSession(event.agentSessionId);
            case 'pty_program_status_capture_failed': {
              const owner = ownerByPty.get(event.ptyProcessId);
              if (owner === undefined) return;
              yield* addInMemoryGap(owner, ptyIncarnation(event.ptyProcessId), event.at);
              return yield* pollSession(owner);
            }
            case 'pty_program_status_recorded':
            case 'pty_process_started':
            case 'pty_process_exited':
            case 'pty_process_failed':
            case 'pty_process_killed': {
              const owner = ownerByPty.get(event.ptyProcessId);
              if (owner === undefined) return;
              return yield* pollSession(owner);
            }
            default:
              return;
          }
        }).pipe(
          // One failed event must not end the subscriber. An interruption-only cause still ends it.
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.failCause(cause)
              : Effect.logWarning('Agent observation event handling failed', cause),
          ),
        ),
      ),
      Effect.forkIn(scope),
    );

    // Subscribed before the inventory read, so no process transition falls between the two. The baseline runs inside
    // layer construction, as the observer it replaces did, so a later `view` miss is only a new or unknown session.
    const startup = yield* targets
      .list({ mode: 'all' })
      .pipe(
        Effect.catchTag('DatabaseError', (error) =>
          Effect.logWarning('Agent observation inventory could not be read', error).pipe(
            Effect.as<readonly HarnessObservationTarget[]>([]),
          ),
        ),
      );
    const startupArtifactIds = yield* artifacts.listAgentSessionIds.pipe(
      Effect.catchDefect((defect) =>
        Effect.logWarning('Harness artifact inventory could not be read', Cause.die(defect)).pipe(
          Effect.as<readonly number[]>([]),
        ),
      ),
    );
    const startupIds = new Set([
      ...startup.map((target) => target.agentSessionId),
      ...startupArtifactIds,
    ]);
    yield* Effect.forEach([...startupIds], (id) => pollSession(id), {
      concurrency: 4,
      discard: true,
    });
    if (options.periodicPoll)
      yield* runPeriodically('Agent observation poll', pollInterval, pollOnce);

    const view = (id: number): Effect.Effect<AgentObservationView> =>
      Effect.suspend(() => {
        const cached = entries.get(id);
        if (cached !== undefined) return Effect.succeed(cached.view);
        const fallback = (cause: Cause.Cause<unknown>) =>
          Effect.logWarning('Agent observation view could not be built', cause).pipe(
            Effect.annotateLogs({ agentSessionId: id }),
            Effect.andThen(absentView(id, null)),
          );
        return refreshSession(id, 'live').pipe(
          Effect.catch((error) => fallback(Cause.fail(error))),
          Effect.catchDefect((defect) => fallback(Cause.die(defect))),
        );
      });

    const refresh = Effect.fn('AgentObservations.refresh')(function* (id: number) {
      return yield* refreshSession(id, 'fresh');
    });

    const resumePlan = Effect.fn('AgentObservations.resumePlan')(function* (
      session: ObservedSession,
    ) {
      const harness = implementation(session.harness);
      if (harness === null) {
        return {
          _tag: 'Unknown',
          code: 'harness_metadata_invalid',
        } satisfies ResumePlan as ResumePlan;
      }
      const marker = yield* artifacts.readMarker(session.id);
      const folder = artifacts.paths({ agentSessionId: session.id });
      // `program-status.jsonl` is never read: no row of the decision uses it.
      const sdk = yield* readAllSdkLines(folder);
      const tracker = harness.identity(session, folder);
      yield* tracker.poll;
      const identity = tracker.read({
        legacySeed: marker.status === 'valid' && marker.version === 1 ? marker.legacySeed : null,
        sdk: sdk.unreadable.length > 0 ? 'unreadable' : sdk.lines,
      });
      return decideResumePlan({ marker, identity });
    });

    const terminalAdmission = Effect.fn('AgentObservations.terminalAdmission')(function* (
      session: ObservedSession,
      ptyProcessId: number,
    ) {
      if (!entries.has(session.id)) yield* view(session.id);
      return yield* withSession(
        session.id,
        Effect.gen(function* () {
          const snapshot = yield* pty.programStatusSnapshot({ ptyProcessId });
          const entry = entries.get(session.id);
          const terminal = entry?.harness?.drivers.terminal;
          if (entry === undefined || terminal === undefined) {
            return {
              snapshot,
              live: { ready: false, activity: 'unknown' },
            } satisfies TerminalAdmission;
          }
          ownerByPty.set(ptyProcessId, session.id);
          yield* advanceProgramStatus(entry, snapshot?.durableBytes);
          // Admission answers from the harness's observations (program design §3.2.8), through the same path as
          // refresh. It caches what it observed and publishes nothing: the next refresh rebuilds the view from that
          // cached state and publishes it. `state.live`, `initialized` and `rebased` stay refresh's to set.
          const incarnation = ptyIncarnation(ptyProcessId);
          const state = incarnationFor(entry, incarnation);
          yield* observeIncarnation(entry, incarnation, state, terminal, {
            mode: 'live',
            baseline: !entry.initialized || entry.rebased,
            live: true,
            snapshot,
          });
          const lines = entry.reports.get(incarnation) ?? [];
          const capture =
            snapshot === null
              ? noCapture
              : { pendingLoss: snapshot.pendingLoss, capturedAt: snapshot.at };
          return {
            snapshot,
            live: liveStateFromObservations(
              state.result.observations,
              capture,
              terminal.readiness(lines, capture),
            ),
          } satisfies TerminalAdmission;
        }),
      );
    });

    const readConversation = Effect.fn('AgentObservations.readConversation')(function* (
      session: ObservedSession,
      ref?: TurnRef,
    ) {
      const harness = implementation(session.harness);
      if (harness === null)
        return yield* Effect.fail(conversationUnavailable('harness_unavailable'));
      const current = yield* refresh(session.id).pipe(
        Effect.mapError(() => conversationUnavailable('observation_unavailable')),
      );
      const entry = entries.get(session.id);
      const identity = entry?.identityRead ?? emptyIdentity;
      const folder = artifacts.paths({ agentSessionId: session.id });
      if (ref === undefined) {
        return yield* harness.readConversation(session, folder, {
          latest: identity.latest?.native ?? null,
        });
      }
      const index = current.turns.findIndex((turn) => turn.ref.seq === ref.seq);
      const turn = current.turns[index];
      if (turn === undefined || turn.end === null || turn.end.outcome === 'ambiguous') {
        return yield* Effect.fail(conversationUnavailable('turn_not_ended'));
      }
      const previous = current.turns[index - 1];
      const next = current.turns[index + 1];
      const readyAt = entry?.incarnations.get(turn.incarnation)?.state.readyAt ?? null;
      const previousBound =
        previous === undefined ? null : (previous.end?.at ?? previous.startedAt);
      const conversationTurn: ConversationTurn = {
        incarnation: turn.incarnation,
        startedAt: turn.startedAt,
        endedAt: turn.end.at,
        notBefore: laterOf(previousBound, readyAt),
        notAfter: next?.startedAt ?? null,
        conversation: identity.conversationAt(turn.end.at),
      };
      return yield* harness.readConversation(session, folder, conversationTurn);
    });

    const recordConversationReset = Effect.fn('AgentObservations.recordConversationReset')(
      function* (input: {
        readonly agentSessionId: number;
        readonly sdkExecutionId: string | null;
      }) {
        const folder = yield* artifacts
          .prepareProcessArtifacts({ agentSessionId: input.agentSessionId })
          .pipe(
            Effect.mapError(
              (cause) =>
                new AgentConversationResetError({
                  agentSessionId: input.agentSessionId,
                  message: `Could not prepare artifacts for GUI conversation reset: ${describeOperationalCause(cause)}`,
                  cause,
                }),
            ),
          );
        yield* recordSdkConversationReset({
          agentSessionId: input.agentSessionId,
          sdkExecutionId: input.sdkExecutionId ?? 'gui-reset',
          recordPath: folder.sdkEventsPath,
          now: Effect.map(Clock.currentTimeMillis, (millis) => new Date(millis).toISOString()),
          publish: (event) => events.publish(event),
        });
      },
    );

    const service = AgentObservations.of({
      view,
      refresh,
      resumePlan,
      terminalAdmission,
      readConversation,
      recordConversationReset,
    });
    return Context.make(AgentObservations, service).pipe(
      Context.add(
        AgentObservationsInternals,
        AgentObservationsInternals.of({
          pollOnce,
          pollSession: (id) => pollSession(id),
          observeRuns: (id) =>
            Object.fromEntries(
              [...(entries.get(id)?.incarnations ?? [])].map(([incarnation, state]) => [
                incarnation,
                state.observeRuns,
              ]),
            ),
        }),
      ),
    );
  });

export const makeAgentObservationsContext = makeAgentObservationsContextWith({
  periodicPoll: true,
});

function laterOf(left: string | null, right: string | null): string | null {
  if (left === null) return right;
  if (right === null) return left;
  return compareTimes(left, right) >= 0 ? left : right;
}

export class AgentObservations extends Context.Service<
  AgentObservations,
  {
    /** Cached. On a miss, builds the session's entry first, so a view always exists for an existing session. */
    readonly view: (agentSessionId: number) => Effect.Effect<AgentObservationView>;
    /** A fresh pass over every source; fails when any of them could not be read. */
    readonly refresh: (
      agentSessionId: number,
    ) => Effect.Effect<AgentObservationView, AgentObservationRefreshError>;
    /** Read fresh at launch time from the marker, `sdk-events.jsonl` and the harness's identity sources. */
    readonly resumePlan: (session: ObservedSession) => Effect.Effect<ResumePlan>;
    /**
     * The receiving PTY's capture snapshot and live state, from that PTY's incarnation only. Each call files its new
     * lines, polls the harness observer's native sources and, when anything changed, re-observes and reduces the
     * incarnation as live, caching the result for the next refresh; it publishes nothing. Callers hold the agent lock,
     * and this takes the session semaphore after it. `admitPrompt` calls it every poll while it waits for readiness.
     */
    readonly terminalAdmission: (
      session: ObservedSession,
      ptyProcessId: number,
    ) => Effect.Effect<TerminalAdmission>;
    /** A turn's reply, or the latest conversation without `turn`. */
    readonly readConversation: (
      session: ObservedSession,
      turn?: TurnRef,
    ) => Effect.Effect<readonly ConversationMessage[], ConversationUnavailable>;
    /** Records an explicit GUI conversation reset (`/new`, `/clear`) in `sdk-events.jsonl`. */
    readonly recordConversationReset: (input: {
      readonly agentSessionId: number;
      readonly sdkExecutionId: string | null;
    }) => Effect.Effect<void, AgentConversationResetError>;
  }
>()('isagi/runtime/harnesses/AgentObservations') {
  static readonly layerNoDeps = Layer.effect(
    AgentObservations,
    Effect.map(makeAgentObservationsContext, Context.get(AgentObservations)),
  );
  static readonly layer = AgentObservations.layerNoDeps.pipe(
    Layer.provide([AgentSessionArtifacts.layer, InternalEvents.layer, PtyService.layer]),
  );
}
