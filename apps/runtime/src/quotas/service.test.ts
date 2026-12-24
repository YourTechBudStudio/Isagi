import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Deferred, Effect, Fiber, Layer, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import type { AgentHarness, HarnessQuotaSnapshot } from '@isagi/shared/contracts';

import { HarnessLaunchers, QuotaUnavailable } from '../harnesses/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { UserShell } from '../platform/process/index.js';
import { RuntimeConfig } from '../runtime-config/index.js';
import { QUOTA_POLL_INTERVAL_MS, QUOTA_REFRESH_COOLDOWN_MS, QuotaService } from './service.js';

const flush = Effect.gen(function* () {
  for (let i = 0; i < 30; i++) yield* Effect.yieldNow;
});

function okSnapshot(
  harness: AgentHarness,
  usedPercent: number,
  fetchedAt: string,
): HarnessQuotaSnapshot {
  return {
    harness,
    status: 'ok',
    planLabel: 'Test Plan',
    sourceLabel: 'Test Source',
    groups: [
      {
        id: 'overall',
        label: 'All Models',
        buckets: [
          {
            id: '5h',
            label: '5-hour',
            window: '5h',
            windowMinutes: 300,
            usedPercent,
            resetsAt: '2026-12-14T00:00:00.000Z',
          },
        ],
      },
    ],
    fetchedAt,
    lastAttemptAt: fetchedAt,
    consecutiveFailures: 0,
    diagnostic: null,
  };
}

describe('QuotaService', () => {
  it('polls on 5-min cadence with UserShell launchEnv, enforces 30s cooldown, deduplicates single-flight, bypasses cooldown on rejected, reacts to harness_policy_changed, and retains stale data on failure', async () => {
    let claudeEnabled = true;
    let codexEnabled = false;
    const probeCounts: Record<string, number> = { claude: 0, codex: 0, antigravity: 0 };
    const capturedPaths: string[] = [];
    let claudeBehavior: 'ok' | 'fail' | 'gate' = 'ok';
    let claudeUsed = 25;
    let gateDeferred: Deferred.Deferred<void> | null = null;

    const fakeRuntimeConfig = Layer.succeed(RuntimeConfig, {
      get: Effect.sync(() => ({
        harnesses: {
          policy: {
            claude: {
              enabled: claudeEnabled,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            codex: {
              enabled: codexEnabled,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            antigravity: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            opencode: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            pi: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
          },
        },
      })),
    } as unknown as typeof RuntimeConfig.Service);

    const fakeUserShell = Layer.succeed(UserShell, {
      shellPath: '/bin/zsh',
      environment: {
        values: {
          PATH: '/opt/homebrew/bin:/usr/bin',
          HOME: '/Users/tester',
          CLAUDE_CONFIG_DIR: '/Users/tester/.claude-custom',
        },
      },
    } as unknown as typeof UserShell.Service);

    const fakeLaunchers = Layer.succeed(HarnessLaunchers, {
      readHarnessQuota: (harness: AgentHarness, env: NodeJS.ProcessEnv) =>
        Effect.gen(function* () {
          probeCounts[harness] = (probeCounts[harness] ?? 0) + 1;
          if (env.PATH) capturedPaths.push(env.PATH);
          if (harness === 'claude') {
            if (claudeBehavior === 'gate' && gateDeferred !== null) {
              yield* Deferred.await(gateDeferred);
            }
            if (claudeBehavior === 'fail') {
              return yield* new QuotaUnavailable({
                harness: 'claude',
                reason: 'probe_failed',
                diagnostic: 'temporary network error',
              });
            }
            return okSnapshot('claude', claudeUsed, '2026-12-13T19:00:00.000Z');
          }
          return okSnapshot(harness, 10, '2026-12-13T19:00:00.000Z');
        }),
    } as unknown as typeof HarnessLaunchers.Service);

    const eventsLayer = InternalEvents.layer;
    const testClockLayer = TestClock.layer();
    const serviceLayer = QuotaService.layerNoDeps.pipe(
      Layer.provide([fakeLaunchers, fakeRuntimeConfig, eventsLayer, fakeUserShell, testClockLayer]),
    );
    const fullLayer = Layer.mergeAll(serviceLayer, eventsLayer, testClockLayer);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const quotas = yield* QuotaService;
          const events = yield* InternalEvents;

          const changedEvents: Array<readonly AgentHarness[]> = [];
          const quotaEvents = yield* events.subscribe(['quotas_changed']);
          yield* quotaEvents.pipe(
            Stream.runForEach((ev) =>
              Effect.sync(() => {
                changedEvents.push(ev.harnesses);
              }),
            ),
            Effect.forkScoped,
          );

          // Initial startup probe runs with UserShell launchEnv and zero SDK panes open
          yield* flush;
          assert.equal(probeCounts.claude, 1);
          assert.equal(probeCounts.codex, 0);
          assert.ok(capturedPaths.some((p) => p.includes('/opt/homebrew/bin')));
          const initial = yield* quotas.getSnapshot;
          assert.equal(initial.harnesses.length, 1);
          assert.equal(initial.harnesses[0]?.groups[0]?.buckets[0]?.usedPercent, 25);

          // Manual refresh within 30s cooldown does NOT re-probe
          yield* TestClock.adjust('10 seconds');
          yield* flush;
          yield* quotas.refresh('claude');
          assert.equal(probeCounts.claude, 1);

          // Passive harness_quota_observed with rejected: true bypasses 30s cooldown!
          claudeUsed = 99;
          yield* events.publish({
            type: 'harness_quota_observed',
            harness: 'claude',
            rejected: true,
            resetsAt: 1_800_000_000,
          });
          yield* flush;
          assert.equal(probeCounts.claude, 2);
          assert.equal(
            (yield* quotas.getSnapshot).harnesses[0]?.groups[0]?.buckets[0]?.usedPercent,
            99,
          );

          // Single-flight deduplication across concurrent refreshes after cooldown
          yield* TestClock.adjust(`${QUOTA_REFRESH_COOLDOWN_MS} millis`);
          yield* flush;
          gateDeferred = yield* Deferred.make<void>();
          claudeBehavior = 'gate';
          claudeUsed = 40;
          const [f1, f2] = yield* Effect.all([
            Effect.forkScoped(quotas.refresh('claude')),
            Effect.forkScoped(quotas.refresh('claude')),
          ]);
          yield* flush;
          assert.equal(probeCounts.claude, 3);
          yield* Deferred.succeed(gateDeferred, undefined);
          yield* Effect.all([Fiber.await(f1), Fiber.await(f2)]);
          assert.equal(probeCounts.claude, 3);

          // Stale-on-failure retention: keeps status 'ok', previous groups/fetchedAt, increments consecutiveFailures
          claudeBehavior = 'fail';
          yield* TestClock.adjust(`${QUOTA_POLL_INTERVAL_MS} millis`);
          yield* flush;
          const stale = (yield* quotas.getSnapshot).harnesses[0]!;
          assert.equal(stale.status, 'ok');
          assert.equal(stale.groups[0]?.buckets[0]?.usedPercent, 40);
          assert.equal(stale.fetchedAt, '2026-12-13T19:00:00.000Z');
          assert.equal(stale.consecutiveFailures, 1);
          assert.equal(stale.diagnostic, 'temporary network error');

          // Recovery resets consecutiveFailures to 0
          claudeBehavior = 'ok';
          claudeUsed = 50;
          yield* TestClock.adjust(`${QUOTA_REFRESH_COOLDOWN_MS} millis`);
          yield* flush;
          yield* quotas.refresh('claude');
          const recovered = (yield* quotas.getSnapshot).harnesses[0]!;
          assert.equal(recovered.consecutiveFailures, 0);
          assert.equal(recovered.diagnostic, null);
          assert.equal(recovered.groups[0]?.buckets[0]?.usedPercent, 50);

          // harness_policy_changed removes disabled claude and probes newly enabled codex
          claudeEnabled = false;
          codexEnabled = true;
          yield* events.publish({ type: 'harness_policy_changed' });
          yield* flush;
          const afterPolicy = yield* quotas.getSnapshot;
          assert.deepEqual(
            afterPolicy.harnesses.map((h) => h.harness),
            ['codex'],
          );
          assert.equal(probeCounts.codex, 1);
          assert.ok(changedEvents.length > 0);
        }),
      ).pipe(Effect.provide(fullLayer)),
    );
  });

  it('completes single-flight waiters cleanly when a caller is interrupted mid-probe or when a probe defects, and drops snapshots for harnesses disabled mid-probe', async () => {
    let claudeEnabled = true;
    let mode: 'gate' | 'die' | 'ok' = 'gate';
    let gate = Deferred.makeUnsafe<void>();

    const fakeRuntimeConfig = Layer.succeed(RuntimeConfig, {
      get: Effect.sync(() => ({
        harnesses: {
          policy: {
            claude: {
              enabled: claudeEnabled,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            codex: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            antigravity: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            opencode: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
            pi: {
              enabled: false,
              interface: 'terminal',
              approvalMode: null,
              installIsagiDocs: false,
            },
          },
        },
      })),
    } as unknown as typeof RuntimeConfig.Service);

    const fakeUserShell = Layer.succeed(UserShell, {
      shellPath: '/bin/zsh',
      environment: { values: { PATH: '/usr/bin' } },
    } as unknown as typeof UserShell.Service);

    const fakeLaunchers = Layer.succeed(HarnessLaunchers, {
      readHarnessQuota: (harness: AgentHarness) =>
        Effect.gen(function* () {
          if (mode === 'gate') {
            yield* Deferred.await(gate);
            return okSnapshot(harness, 33, '2026-12-13T19:00:00.000Z');
          }
          if (mode === 'die') {
            return yield* Effect.die(new Error('unexpected probe defect'));
          }
          return okSnapshot(harness, 44, '2026-12-13T19:05:00.000Z');
        }),
    } as unknown as typeof HarnessLaunchers.Service);

    const eventsLayer = InternalEvents.layer;
    const testClockLayer = TestClock.layer();
    const serviceLayer = QuotaService.layerNoDeps.pipe(
      Layer.provide([fakeLaunchers, fakeRuntimeConfig, eventsLayer, fakeUserShell, testClockLayer]),
    );
    const fullLayer = Layer.mergeAll(serviceLayer, eventsLayer, testClockLayer);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const quotas = yield* QuotaService;
          const events = yield* InternalEvents;

          // Initial probe is gated; fork a caller and interrupt it mid-probe
          yield* flush;
          const caller1 = yield* Effect.forkScoped(quotas.refresh('claude'));
          const caller2 = yield* Effect.forkScoped(quotas.refresh('claude'));
          yield* flush;
          yield* Fiber.interrupt(caller1);
          // Release gate: caller2 must still receive the completed snapshot (never hang!)
          yield* Deferred.succeed(gate, undefined);
          const snap2 = yield* Fiber.await(caller2);
          assert.equal(snap2._tag, 'Success');
          assert.equal(snap2.value.harnesses[0]?.groups[0]?.buckets[0]?.usedPercent, 33);

          // Probe defect must resolve deferred with stale fallback rather than hanging
          mode = 'die';
          yield* TestClock.adjust(`${QUOTA_REFRESH_COOLDOWN_MS} millis`);
          yield* flush;
          const afterDefect = yield* quotas.refresh('claude');
          assert.equal(afterDefect.harnesses[0]?.status, 'ok');
          assert.equal(afterDefect.harnesses[0]?.consecutiveFailures, 1);

          // Harness disabled mid-probe must not re-add snapshot after probe finishes
          mode = 'gate';
          gate = Deferred.makeUnsafe<void>();
          yield* TestClock.adjust(`${QUOTA_REFRESH_COOLDOWN_MS} millis`);
          yield* flush;
          const pending = yield* Effect.forkScoped(quotas.refresh('claude'));
          yield* flush;
          claudeEnabled = false;
          yield* events.publish({ type: 'harness_policy_changed' });
          yield* flush;
          yield* Deferred.succeed(gate, undefined);
          yield* Fiber.await(pending);
          yield* flush;
          assert.deepEqual((yield* quotas.getSnapshot).harnesses, []);
        }),
      ).pipe(Effect.provide(fullLayer)),
    );
  });

  it('uses "OpenCode CLI" as sourceLabel when OpenCode quota probe reports unavailable', async () => {
    const fakeRuntimeConfig = Layer.succeed(RuntimeConfig, {
      get: Effect.sync(() => ({
        harnesses: {
          policy: {
            claude: { enabled: false, interface: 'terminal', options: {}, installIsagiDocs: false },
            codex: { enabled: false, interface: 'terminal', options: {}, installIsagiDocs: false },
            antigravity: {
              enabled: false,
              interface: 'terminal',
              options: {},
              installIsagiDocs: false,
            },
            opencode: {
              enabled: true,
              interface: 'terminal',
              options: {},
              installIsagiDocs: false,
            },
            pi: { enabled: false, interface: 'terminal', options: {}, installIsagiDocs: false },
          },
        },
      })),
    } as unknown as typeof RuntimeConfig.Service);

    const fakeUserShell = Layer.succeed(UserShell, {
      shellPath: '/bin/zsh',
      environment: { values: { PATH: '/usr/bin' } },
    } as unknown as typeof UserShell.Service);

    const fakeLaunchers = Layer.succeed(HarnessLaunchers, {
      readHarnessQuota: (harness: AgentHarness) =>
        Effect.fail(
          new QuotaUnavailable({
            harness,
            reason: 'executable_not_found',
            diagnostic: 'opencode not found',
          }),
        ),
    } as unknown as typeof HarnessLaunchers.Service);

    const eventsLayer = InternalEvents.layer;
    const testClockLayer = TestClock.layer();
    const serviceLayer = QuotaService.layerNoDeps.pipe(
      Layer.provide([fakeLaunchers, fakeRuntimeConfig, eventsLayer, fakeUserShell, testClockLayer]),
    );
    const fullLayer = Layer.mergeAll(serviceLayer, eventsLayer, testClockLayer);

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const quotas = yield* QuotaService;
          yield* flush;
          const snap = yield* quotas.getSnapshot;
          assert.equal(snap.harnesses.length, 1);
          assert.equal(snap.harnesses[0]?.harness, 'opencode');
          assert.equal(snap.harnesses[0]?.sourceLabel, 'OpenCode CLI');
          assert.equal(snap.harnesses[0]?.status, 'unavailable');
        }),
      ).pipe(Effect.provide(fullLayer)),
    );
  });
});
