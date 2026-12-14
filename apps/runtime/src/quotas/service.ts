/**
 * Independent top-level global Account Quotas service (`program-design.md` §4.4).
 *
 * Serves both GUI and Native TUI regardless of open SDK panes. Uses strictly zero-token probes
 * via `HarnessLaunchers.readHarnessQuota` with the sanitized login-shell environment (`UserShell`
 * + `launchEnv`), single-flight deduplication (probes run in the service's own scope so caller
 * interruption never aborts or strands shared waiters), 5-min periodic polling, 30s cooldown
 * (bypassed on passive `rejected: true`), `harness_policy_changed` reactivity, and
 * stale-on-failure retention.
 */
import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Option, Stream } from 'effect';

import {
  agentHarnesses,
  type AgentHarness,
  type HarnessQuotaSnapshot,
  type QuotasSnapshotOutput,
} from '@isagi/shared/contracts';

import { HarnessLaunchers, hasQuotaReader } from '../harnesses/index.js';
import { describeOperationalCause } from '../platform/diagnostics/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { launchEnv, UserShell } from '../platform/process/index.js';
import { RuntimeConfig } from '../runtime-config/index.js';

export const QUOTA_POLL_INTERVAL_MS = 5 * 60 * 1000;
export const QUOTA_REFRESH_COOLDOWN_MS = 30 * 1000;
export const QUOTA_PROBE_TIMEOUT_MS = 15 * 1000;

function sourceLabelForHarness(harness: AgentHarness): string {
  switch (harness) {
    case 'claude':
      return 'Claude SDK';
    case 'codex':
      return 'Codex App Server';
    case 'antigravity':
      return 'Antigravity CLI';
    default:
      return harness;
  }
}

const make = Effect.gen(function* () {
  const layerScope = yield* Effect.scope;
  const launchers = yield* HarnessLaunchers;
  const runtimeConfig = yield* RuntimeConfig;
  const events = yield* InternalEvents;
  const userShell = yield* UserShell;
  const probeEnvironment = launchEnv(userShell.environment.values);

  const snapshots = new Map<AgentHarness, HarnessQuotaSnapshot>();
  const lastAttemptMsByHarness = new Map<AgentHarness, number>();
  const inFlight = new Map<AgentHarness, Deferred.Deferred<HarnessQuotaSnapshot | null>>();

  const enabledQuotaHarnesses = Effect.map(runtimeConfig.get, (config) =>
    agentHarnesses.filter((h) => config.harnesses.policy[h].enabled && hasQuotaReader(h)),
  );

  const currentSnapshot = Effect.map(enabledQuotaHarnesses, (enabled): QuotasSnapshotOutput => ({
    harnesses: enabled
      .map((h) => snapshots.get(h))
      .filter((s): s is HarnessQuotaSnapshot => s !== undefined),
  }));

  const buildFailureSnapshot = (
    harness: AgentHarness,
    previous: HarnessQuotaSnapshot | undefined,
    attemptIso: string,
    reason: string,
    diagnostic: string,
  ): HarnessQuotaSnapshot => {
    if (previous !== undefined && previous.status === 'ok' && previous.groups.length > 0) {
      return {
        ...previous,
        status: 'ok',
        lastAttemptAt: attemptIso,
        consecutiveFailures: previous.consecutiveFailures + 1,
        diagnostic,
      };
    }
    const status =
      reason === 'unsupported' || reason === 'executable_not_found' || reason === 'auth_required'
        ? ('unavailable' as const)
        : ('error' as const);
    return {
      harness,
      status,
      planLabel: previous?.planLabel ?? null,
      sourceLabel: previous?.sourceLabel ?? sourceLabelForHarness(harness),
      groups: [],
      fetchedAt: previous?.fetchedAt ?? attemptIso,
      lastAttemptAt: attemptIso,
      consecutiveFailures: (previous?.consecutiveFailures ?? 0) + 1,
      diagnostic,
    };
  };

  const probeOne = (
    harness: AgentHarness,
    options: { readonly bypassCooldown: boolean },
  ): Effect.Effect<HarnessQuotaSnapshot | null> =>
    Effect.gen(function* () {
      const enabled = yield* enabledQuotaHarnesses;
      if (!enabled.includes(harness)) return null;

      // Single-flight: join an already-running probe for this harness
      const running = inFlight.get(harness);
      if (running !== undefined) {
        return yield* Deferred.await(running);
      }

      const nowMs = yield* Clock.currentTimeMillis;
      const lastMs = lastAttemptMsByHarness.get(harness);
      if (
        !options.bypassCooldown &&
        lastMs !== undefined &&
        nowMs - lastMs < QUOTA_REFRESH_COOLDOWN_MS
      ) {
        return snapshots.get(harness) ?? null;
      }

      const deferred = yield* Deferred.make<HarnessQuotaSnapshot | null>();
      inFlight.set(harness, deferred);
      lastAttemptMsByHarness.set(harness, nowMs);

      // Run the probe inside `layerScope` (not the caller's fiber) so an HTTP client disconnect
      // can never abort a shared probe or leave other waiters hanging. `Effect.onExit` guarantees
      // `deferred` is always completed even on defect or service shutdown.
      const probeFiberEffect = launchers
        .readHarnessQuota(harness, probeEnvironment)
        .pipe(
          Effect.timeoutOption(`${QUOTA_PROBE_TIMEOUT_MS} millis`),
          Effect.result,
          Effect.flatMap((result) =>
            Effect.gen(function* () {
              const attemptIso = new Date(yield* Clock.currentTimeMillis).toISOString();
              const previous = snapshots.get(harness);
              let next: HarnessQuotaSnapshot;

              if (result._tag === 'Success' && Option.isSome(result.success)) {
                next = {
                  ...result.success.value,
                  lastAttemptAt: attemptIso,
                  consecutiveFailures: 0,
                };
              } else {
                const reason =
                  result._tag === 'Failure' ? result.failure.reason : ('timed_out' as const);
                const diagnostic =
                  result._tag === 'Failure'
                    ? result.failure.diagnostic
                    : `Quota probe timed out after ${QUOTA_PROBE_TIMEOUT_MS}ms.`;
                next = buildFailureSnapshot(harness, previous, attemptIso, reason, diagnostic);
              }

              // Re-check enabled policy so a harness disabled mid-probe is never re-added.
              const stillEnabled = yield* enabledQuotaHarnesses;
              if (!stillEnabled.includes(harness)) {
                return null;
              }

              snapshots.set(harness, next);
              yield* events.publish({ type: 'quotas_changed', harnesses: [harness] });
              return next;
            }),
          ),
          Effect.onExit((exit) =>
            Effect.gen(function* () {
              inFlight.delete(harness);
              if (Exit.isSuccess(exit)) {
                yield* Deferred.succeed(deferred, exit.value);
                return;
              }
              const attemptIso = new Date(yield* Clock.currentTimeMillis).toISOString();
              const diagnostic = describeOperationalCause(Cause.squash(exit.cause));
              const stillEnabled = yield* enabledQuotaHarnesses.pipe(
                Effect.catch(() => Effect.succeed([] as readonly AgentHarness[])),
              );
              if (!stillEnabled.includes(harness)) {
                yield* Deferred.succeed(deferred, null);
                return;
              }
              const fallback = buildFailureSnapshot(
                harness,
                snapshots.get(harness),
                attemptIso,
                'probe_failed',
                diagnostic,
              );
              snapshots.set(harness, fallback);
              yield* events
                .publish({ type: 'quotas_changed', harnesses: [harness] })
                .pipe(Effect.catch(() => Effect.void));
              yield* Deferred.succeed(deferred, fallback);
            }),
          ),
        );

      yield* Effect.forkIn(probeFiberEffect, layerScope);
      return yield* Deferred.await(deferred);
    });

  const refreshAll = (options: { readonly bypassCooldown: boolean }) =>
    Effect.gen(function* () {
      const enabled = yield* enabledQuotaHarnesses;
      yield* Effect.forEach(enabled, (h) => probeOne(h, options), {
        concurrency: 'unbounded',
        discard: true,
      });
      return yield* currentSnapshot;
    });

  const reconcilePolicy = Effect.gen(function* () {
    const enabled = yield* enabledQuotaHarnesses;
    const enabledSet = new Set(enabled);
    const removed: AgentHarness[] = [];
    for (const h of [...snapshots.keys()]) {
      if (!enabledSet.has(h)) {
        snapshots.delete(h);
        lastAttemptMsByHarness.delete(h);
        removed.push(h);
      }
    }
    if (removed.length > 0) {
      yield* events.publish({ type: 'quotas_changed', harnesses: removed });
    }
    const newlyEnabled = enabled.filter((h) => !snapshots.has(h));
    if (newlyEnabled.length > 0) {
      yield* Effect.forEach(newlyEnabled, (h) => probeOne(h, { bypassCooldown: true }), {
        concurrency: 'unbounded',
        discard: true,
      });
    }
  });

  // Subscribe eagerly in the layer's scope to passive SDK quota observations and harness policy changes
  const eventStream = yield* events.subscribe(['harness_quota_observed', 'harness_policy_changed']);
  yield* eventStream.pipe(
    Stream.runForEach((event) => {
      if (event.type === 'harness_quota_observed') {
        return probeOne(event.harness, { bypassCooldown: event.rejected }).pipe(
          Effect.asVoid,
          Effect.forkScoped,
          Effect.asVoid,
        );
      }
      return reconcilePolicy.pipe(Effect.forkScoped, Effect.asVoid);
    }),
    Effect.forkScoped,
  );

  // Periodic background poller (initial probe + 5-min cadence)
  yield* Effect.gen(function* () {
    yield* refreshAll({ bypassCooldown: true });
    while (true) {
      yield* Effect.sleep(`${QUOTA_POLL_INTERVAL_MS} millis`);
      yield* refreshAll({ bypassCooldown: false });
    }
  }).pipe(Effect.forkScoped);

  return QuotaService.of({
    getSnapshot: currentSnapshot,
    refresh: (harness) =>
      Effect.gen(function* () {
        if (harness !== undefined) {
          yield* probeOne(harness, { bypassCooldown: false });
          return yield* currentSnapshot;
        }
        return yield* refreshAll({ bypassCooldown: false });
      }),
  });
});

export class QuotaService extends Context.Service<
  QuotaService,
  {
    readonly getSnapshot: Effect.Effect<QuotasSnapshotOutput>;
    readonly refresh: (harness?: AgentHarness) => Effect.Effect<QuotasSnapshotOutput>;
  }
>()('isagi/runtime/quotas/QuotaService') {
  static readonly layerNoDeps = Layer.effect(QuotaService, make);
}
