import { randomBytes, timingSafeEqual } from 'node:crypto';

import { Clock, Deferred, Duration, Effect, Fiber, type Scope } from 'effect';

import type {
  BrowserControlMode,
  BrowserControlState,
  BrowserStreamClientMessage,
} from '@isagi/shared/contracts';

import {
  BrowserRejected,
  type BrowserControlHeldByAgent,
  type BrowserDomainError,
} from '../errors.js';

export const HUMAN_IDLE_TIMEOUT_MS = 30 * 60 * 1_000;
export const AGENT_LEASE_MS = 10 * 60 * 1_000;
export const AGENT_DEPARTURE_WAIT_TIMEOUT_MS = 2_000;
export const POPUP_ADOPTION_WAIT_TIMEOUT_MS = 5_000;

const MODIFIER_KEYS = new Set(['Alt', 'AltGraph', 'CapsLock', 'Control', 'Fn', 'Meta', 'Shift']);

/**
 * Whether a key says the user is using the page. A modifier alone usually starts one of Isagi's or the system's own
 * shortcuts, and a key coming up may have gone down somewhere else, such as the palette's Enter.
 */
export const isDeliberateKey = (
  message: Extract<BrowserStreamClientMessage, { type: 'key' }>,
): boolean => message.action === 'down' && !MODIFIER_KEYS.has(message.key);

export type BrowserControlRequestDomainError = BrowserDomainError | BrowserControlHeldByAgent;

export type BrowserControlRequestFinalEvent =
  | {
      readonly type: 'granted' | 'denied' | 'timeout';
      readonly control: BrowserControlState;
    }
  | {
      readonly type: 'failed';
      readonly error: BrowserControlRequestDomainError;
    };

export type BrowserControlRequestDomainEvent =
  | {
      readonly type: 'pending';
      readonly requestId: string;
      readonly expiresAt: string;
      readonly control: BrowserControlState;
    }
  | BrowserControlRequestFinalEvent;

/** One accepted CDP upgrade. `connectionId` is internal: agents never see or send it. */
export interface ActiveAgentCdpHandle {
  readonly connectionId: string;
  /** Attached synchronously by the WS handler; `null` between admission and attach. */
  evict: ((closeCode: number, closeReason: string) => void) | null;
  /** First eviction wins; an eviction before attach is reported by `attachEvictor`. */
  evicted: { readonly code: number; readonly reason: string } | null;
}

export interface DepartingAgentCdp {
  readonly connectionId: string;
  /** `true` for release and lease expiry (pane becomes `unclaimed` after cleanup); `false` for a disconnect within the lease. */
  endsControl: boolean;
  /** Completed strictly AFTER upstream WS close + restore finishes. */
  readonly done: Deferred.Deferred<void>;
}

export interface PendingControlRequest {
  readonly requestId: string;
  readonly requestedAtMs: number;
  readonly expiresAtMs: number;
  timerFiber: Fiber.Fiber<void, never> | null;
  /** Completed with the final item; the request's stream waits on it. */
  readonly settled: Deferred.Deferred<BrowserControlRequestFinalEvent>;
}

export interface PaneControlRecord {
  readonly sessionId: number;
  /** 64-char hex (32 random bytes); minted lazily on first access, revoked on pane close or runtime restart. */
  readonly cdpToken: string;
  mode: BrowserControlMode;
  /** Internal sub-state when `mode === 'agent'`. Always `null` when `mode !== 'agent'`. */
  agentSubState: 'starting' | 'leased' | null;
  /** Effect `Clock` epoch ms when `human` mode expires to `unclaimed`; `null` when `mode !== 'human'`. */
  idleExpiresAtMs: number | null;
  /** Scope-owned single sleeping fiber for human idle expiry (reads `Clock.currentTimeMillis`; zero churn). */
  idleTimerFiber: Fiber.Fiber<void, never> | null;
  /** `Clock` epoch ms when the agent lease ends; updated in place by `renew()`. */
  leaseExpiresAtMs: number | null;
  /** Scope-owned single sleeping fiber for lease expiry, using the same loop as the idle timer. */
  leaseTimerFiber: Fiber.Fiber<void, never> | null;
  /** Current agent CDP slot; `null` whenever no agent socket is open, including within a lease. */
  activeAgentCdp: ActiveAgentCdpHandle | null;
  /** At most one idempotent departure per `connectionId` (reused if evicted/released twice). */
  departing: DepartingAgentCdp | null;
  /** At most one pending control request while `mode === 'human'`. */
  pendingRequest: PendingControlRequest | null;
}

export const UNCLAIMED_CONTROL_STATE: BrowserControlState = Object.freeze({
  mode: 'unclaimed',
  idleExpiresAt: null,
  leaseExpiresAt: null,
  pendingRequest: null,
});

export function projectControlRecord(record: PaneControlRecord | undefined): BrowserControlState {
  if (!record) return UNCLAIMED_CONTROL_STATE;
  return {
    mode: record.mode,
    idleExpiresAt:
      record.mode === 'human' && record.idleExpiresAtMs !== null
        ? new Date(record.idleExpiresAtMs).toISOString()
        : null,
    leaseExpiresAt:
      record.mode === 'agent' &&
      record.agentSubState === 'leased' &&
      record.leaseExpiresAtMs !== null
        ? new Date(record.leaseExpiresAtMs).toISOString()
        : null,
    pendingRequest:
      record.mode === 'human' && record.pendingRequest !== null
        ? {
            requestId: record.pendingRequest.requestId,
            requestedAt: new Date(record.pendingRequest.requestedAtMs).toISOString(),
            expiresAt: new Date(record.pendingRequest.expiresAtMs).toISOString(),
          }
        : null,
  };
}

export function constantTimeTokenEqual(expected: string, candidate: string): boolean {
  const expectedBuf = Buffer.from(expected, 'utf8');
  const candidateBuf = Buffer.from(candidate, 'utf8');
  if (expectedBuf.byteLength !== candidateBuf.byteLength) return false;
  return timingSafeEqual(expectedBuf, candidateBuf);
}

export interface PaneControlStore {
  readonly get: (sessionId: number) => PaneControlRecord | undefined;
  readonly getOrCreate: (sessionId: number) => PaneControlRecord;
  readonly getMode: (sessionId: number) => BrowserControlMode;
  readonly project: (sessionId: number) => BrowserControlState;
  readonly verifyToken: (sessionId: number, token: string) => boolean;
  readonly isActiveNonDeparting: (sessionId: number, connectionId: string) => boolean;
  readonly toHuman: (
    record: PaneControlRecord,
    onIdleExpire: (sessionId: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly toAgentStarting: (record: PaneControlRecord) => Effect.Effect<void>;
  readonly startAgentLease: (
    record: PaneControlRecord,
    onLeaseExpire: (sessionId: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly toUnclaimed: (record: PaneControlRecord) => Effect.Effect<void>;
  readonly startIdleTimer: (
    record: PaneControlRecord,
    onExpire: (sessionId: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly cancelIdleTimer: (record: PaneControlRecord) => Effect.Effect<void>;
  readonly startLeaseTimer: (
    record: PaneControlRecord,
    onExpire: (sessionId: number) => Effect.Effect<void>,
  ) => Effect.Effect<void>;
  readonly renewLease: (sessionId: number, connectionId: string) => Effect.Effect<void>;
  readonly cancelLeaseTimer: (record: PaneControlRecord) => Effect.Effect<void>;
  readonly cancelPendingRequestTimer: (pending: PendingControlRequest) => Effect.Effect<void>;
  readonly beginDepartureLocked: (
    record: PaneControlRecord,
    connectionId: string,
    endsControl: boolean,
  ) => DepartingAgentCdp;
  readonly stampAndPrepareEvict: (
    record: PaneControlRecord,
    code: number,
    reason: string,
    options?: {
      readonly startDepartureIfAttached?: boolean;
      readonly endsControl?: boolean;
    },
  ) => {
    readonly evictFn: (() => void) | null;
    readonly departing: DepartingAgentCdp | null;
  };
  readonly deleteRecord: (
    sessionId: number,
    closeCode: number,
    closeReason: string,
  ) => Effect.Effect<void>;
  readonly disposeAll: (closeCode: number, closeReason: string) => Effect.Effect<void>;
}

export interface PaneControlStoreOptions {
  readonly agentLeaseMs?: number | undefined;
}

export function createPaneControlStore(
  scope: Scope.Scope,
  storeOptions?: PaneControlStoreOptions,
): PaneControlStore {
  const agentLeaseMs = storeOptions?.agentLeaseMs ?? AGENT_LEASE_MS;
  const records = new Map<number, PaneControlRecord>();

  const get = (sessionId: number) => records.get(sessionId);

  const getOrCreate = (sessionId: number): PaneControlRecord => {
    const existing = records.get(sessionId);
    if (existing) return existing;
    const created: PaneControlRecord = {
      sessionId,
      cdpToken: randomBytes(32).toString('hex'),
      mode: 'unclaimed',
      agentSubState: null,
      idleExpiresAtMs: null,
      idleTimerFiber: null,
      leaseExpiresAtMs: null,
      leaseTimerFiber: null,
      activeAgentCdp: null,
      departing: null,
      pendingRequest: null,
    };
    records.set(sessionId, created);
    return created;
  };

  const getMode = (sessionId: number): BrowserControlMode =>
    records.get(sessionId)?.mode ?? 'unclaimed';

  const project = (sessionId: number): BrowserControlState =>
    projectControlRecord(records.get(sessionId));

  const verifyToken = (sessionId: number, token: string): boolean => {
    const record = getOrCreate(sessionId);
    return constantTimeTokenEqual(record.cdpToken, token);
  };

  const isActiveNonDeparting = (sessionId: number, connectionId: string): boolean => {
    const record = records.get(sessionId);
    if (!record || record.activeAgentCdp?.connectionId !== connectionId) return false;
    if (record.activeAgentCdp.evicted !== null) return false;
    if (record.departing?.connectionId === connectionId) return false;
    return true;
  };

  const cancelIdleTimer = (record: PaneControlRecord): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = record.idleTimerFiber;
      if (!fiber) return;
      record.idleTimerFiber = null;
      yield* Effect.ignore(Fiber.interrupt(fiber));
    });

  const startIdleTimer = (
    record: PaneControlRecord,
    onExpire: (sessionId: number) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelIdleTimer(record);
      const fiber = yield* Effect.gen(function* () {
        for (;;) {
          if (record.mode !== 'human' || record.idleExpiresAtMs === null) {
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const remaining = record.idleExpiresAtMs - now;
          if (remaining > 0) {
            yield* Effect.sleep(Duration.millis(remaining));
            continue;
          }
          record.idleTimerFiber = null;
          yield* onExpire(record.sessionId);
          return;
        }
      }).pipe(Effect.forkIn(scope));
      record.idleTimerFiber = fiber;
    });

  const cancelLeaseTimer = (record: PaneControlRecord): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = record.leaseTimerFiber;
      if (!fiber) return;
      record.leaseTimerFiber = null;
      yield* Effect.ignore(Fiber.interrupt(fiber));
    });

  const startLeaseTimer = (
    record: PaneControlRecord,
    onExpire: (sessionId: number) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelLeaseTimer(record);
      const fiber = yield* Effect.gen(function* () {
        for (;;) {
          if (
            record.mode !== 'agent' ||
            record.agentSubState !== 'leased' ||
            record.leaseExpiresAtMs === null
          ) {
            return;
          }
          const now = yield* Clock.currentTimeMillis;
          const remaining = record.leaseExpiresAtMs - now;
          if (remaining > 0) {
            yield* Effect.sleep(Duration.millis(remaining));
            continue;
          }
          record.leaseTimerFiber = null;
          yield* onExpire(record.sessionId);
          return;
        }
      }).pipe(Effect.forkIn(scope));
      record.leaseTimerFiber = fiber;
    });

  const cancelPendingRequestTimer = (pending: PendingControlRequest): Effect.Effect<void> =>
    Effect.gen(function* () {
      const fiber = pending.timerFiber;
      if (!fiber) return;
      pending.timerFiber = null;
      yield* Effect.ignore(Fiber.interrupt(fiber));
    });

  const toHuman = (
    record: PaneControlRecord,
    onIdleExpire: (sessionId: number) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelLeaseTimer(record);
      const now = yield* Clock.currentTimeMillis;
      record.mode = 'human';
      record.agentSubState = null;
      record.leaseExpiresAtMs = null;
      record.idleExpiresAtMs = now + HUMAN_IDLE_TIMEOUT_MS;
      yield* startIdleTimer(record, onIdleExpire);
    });

  const toAgentStarting = (record: PaneControlRecord): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelIdleTimer(record);
      yield* cancelLeaseTimer(record);
      record.mode = 'agent';
      record.agentSubState = 'starting';
      record.idleExpiresAtMs = null;
      record.leaseExpiresAtMs = null;
    });

  const startAgentLease = (
    record: PaneControlRecord,
    onLeaseExpire: (sessionId: number) => Effect.Effect<void>,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelIdleTimer(record);
      const now = yield* Clock.currentTimeMillis;
      record.mode = 'agent';
      record.agentSubState = 'leased';
      record.idleExpiresAtMs = null;
      record.leaseExpiresAtMs = now + agentLeaseMs;
      yield* startLeaseTimer(record, onLeaseExpire);
    });

  const renewLease = (sessionId: number, connectionId: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      if (!isActiveNonDeparting(sessionId, connectionId)) return;
      const record = records.get(sessionId);
      if (!record || record.mode !== 'agent' || record.agentSubState !== 'leased') return;
      const now = yield* Clock.currentTimeMillis;
      record.leaseExpiresAtMs = now + agentLeaseMs;
    });

  const toUnclaimed = (record: PaneControlRecord): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelIdleTimer(record);
      yield* cancelLeaseTimer(record);
      record.mode = 'unclaimed';
      record.agentSubState = null;
      record.idleExpiresAtMs = null;
      record.leaseExpiresAtMs = null;
    });

  const beginDepartureLocked = (
    record: PaneControlRecord,
    connectionId: string,
    endsControl: boolean,
  ): DepartingAgentCdp => {
    if (record.departing && record.departing.connectionId === connectionId) {
      if (endsControl) {
        record.departing.endsControl = true;
      }
      return record.departing;
    }
    const departing: DepartingAgentCdp = {
      connectionId,
      endsControl,
      done: Deferred.makeUnsafe<void>(),
    };
    record.departing = departing;
    return departing;
  };

  const stampAndPrepareEvict = (
    record: PaneControlRecord,
    code: number,
    reason: string,
    options?: {
      readonly startDepartureIfAttached?: boolean;
      readonly endsControl?: boolean;
    },
  ): { readonly evictFn: (() => void) | null; readonly departing: DepartingAgentCdp | null } => {
    const slot = record.activeAgentCdp;
    if (!slot) {
      return { evictFn: null, departing: record.departing };
    }
    if (slot.evicted === null) {
      slot.evicted = { code, reason };
    }
    const effectiveCode = slot.evicted.code;
    const effectiveReason = slot.evicted.reason;
    const evict = slot.evict;
    let departing: DepartingAgentCdp | null = record.departing;
    if (evict !== null && options?.startDepartureIfAttached) {
      departing = beginDepartureLocked(record, slot.connectionId, options.endsControl ?? false);
    }
    return {
      evictFn: evict ? () => evict(effectiveCode, effectiveReason) : null,
      departing,
    };
  };

  const cleanupRecord = (
    record: PaneControlRecord,
    closeCode: number,
    closeReason: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      yield* cancelIdleTimer(record);
      yield* cancelLeaseTimer(record);

      const pending = record.pendingRequest;
      record.pendingRequest = null;
      if (pending) {
        yield* cancelPendingRequestTimer(pending);
        yield* Deferred.succeed(pending.settled, {
          type: 'failed',
          error: new BrowserRejected({
            reason: 'target_not_found',
            message: `Browser session ${record.sessionId} was closed.`,
            browserSessionId: record.sessionId,
          }),
        });
      }

      const { evictFn } = stampAndPrepareEvict(record, closeCode, closeReason);
      record.activeAgentCdp = null;
      const departing = record.departing;
      record.departing = null;
      record.mode = 'unclaimed';
      record.agentSubState = null;
      record.idleExpiresAtMs = null;
      record.leaseExpiresAtMs = null;

      if (evictFn) evictFn();
      if (departing) {
        yield* Deferred.succeed(departing.done, undefined);
      }
    });

  const deleteRecord = (
    sessionId: number,
    closeCode: number,
    closeReason: string,
  ): Effect.Effect<void> =>
    Effect.gen(function* () {
      const record = records.get(sessionId);
      if (!record) return;
      records.delete(sessionId);
      yield* cleanupRecord(record, closeCode, closeReason);
    });

  const disposeAll = (closeCode: number, closeReason: string): Effect.Effect<void> =>
    Effect.gen(function* () {
      const snapshot = [...records.values()];
      records.clear();
      for (const record of snapshot) {
        yield* cleanupRecord(record, closeCode, closeReason);
      }
    });

  return {
    get,
    getOrCreate,
    getMode,
    project,
    verifyToken,
    isActiveNonDeparting,
    toHuman,
    toAgentStarting,
    startAgentLease,
    toUnclaimed,
    startIdleTimer,
    cancelIdleTimer,
    startLeaseTimer,
    renewLease,
    cancelLeaseTimer,
    cancelPendingRequestTimer,
    beginDepartureLocked,
    stampAndPrepareEvict,
    deleteRecord,
    disposeAll,
  };
}
