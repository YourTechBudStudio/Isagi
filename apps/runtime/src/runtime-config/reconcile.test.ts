import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Deferred, Effect, Fiber, Layer, Ref, Result, Stream } from 'effect';

import type { DocsReconciliationResult } from '@isagi/shared/contracts';

import { ControlPlaneNotReady, HarnessControlPlane } from '../harnesses/index.js';
import { InternalEvents, type InternalEvent } from '../platform/events/index.js';
import { DataDirectory } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { applyConfigPatch, ConfigPatchInvalid } from './reconcile.js';
import { RuntimeConfig } from './service.js';

function fakeReconciliation(policyRevision: string): DocsReconciliationResult {
  return {
    outcome: 'succeeded',
    policyRevision,
    inventoryGeneration: 1,
    fingerprint: 'fp-1',
    results: [],
  };
}

test('applyConfigPatch rejects empty payloads and terminal-only gui requests before touching disk', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-reconcile-invalid-'));
  const path = join(root, 'config.yaml');
  const initial = 'pty:\n  backend: node-pty\n';
  writeFileSync(path, initial, 'utf8');
  let readinessChecked = false;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const emptyResult = yield* applyConfigPatch({}).pipe(Effect.result);
          assert.ok(Result.isFailure(emptyResult));
          assert.ok(emptyResult.failure instanceof ConfigPatchInvalid);

          const guiResult = yield* applyConfigPatch(
            { harnesses: { pi: { enabled: true, interface: 'gui' } } },
            { supportsSdk: (harness) => harness !== 'pi' },
          ).pipe(Effect.result);
          assert.ok(Result.isFailure(guiResult));
          assert.ok(guiResult.failure instanceof ConfigPatchInvalid);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              RuntimeConfig.layer,
              InternalEvents.layer,
              Layer.mock(HarnessControlPlane)({
                ensureInventoryReady: Effect.sync(() => {
                  readinessChecked = true;
                }),
              }),
            ),
          ),
          Effect.provideService(DataDirectory, makeTestDataDirectory(root)),
        ),
      ),
    );
    assert.equal(readinessChecked, false);
    assert.equal(readFileSync(path, 'utf8'), initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyConfigPatch enforces HostInventory readiness before touching disk when harnesses is patched', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-reconcile-not-ready-'));
  const path = join(root, 'config.yaml');
  const initial = 'pty:\n  backend: node-pty\n';
  writeFileSync(path, initial, 'utf8');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const result = yield* applyConfigPatch({
            appearance: { theme: 'dark' },
            harnesses: { claude: { enabled: true, interface: 'gui' } },
          }).pipe(Effect.result);
          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof ControlPlaneNotReady);
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              RuntimeConfig.layer,
              InternalEvents.layer,
              Layer.mock(HarnessControlPlane)({
                ensureInventoryReady: Effect.fail(
                  new ControlPlaneNotReady({ reason: 'inventory_unavailable' }),
                ),
              }),
            ),
          ),
          Effect.provideService(DataDirectory, makeTestDataDirectory(root)),
        ),
      ),
    );
    assert.equal(readFileSync(path, 'utf8'), initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyConfigPatch runs docs reconciliation only when harnesses is patched and publishes delta events strictly on changed fields', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-reconcile-delta-'));
  const path = join(root, 'config.yaml');
  writeFileSync(path, 'pty:\n  backend: node-pty\n', 'utf8');
  let docsReconcileCalls = 0;
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* InternalEvents;
          const seen = yield* Ref.make<readonly InternalEvent[]>([]);
          const stream = yield* events.subscribe([
            'client_settings_changed',
            'harness_policy_changed',
          ]);
          yield* stream.pipe(
            Stream.runForEach((event) => Ref.update(seen, (all) => [...all, event])),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          // 1. Appearance-only patch: omits docs reconciliation, emits only client_settings_changed
          const themeOutput = yield* applyConfigPatch({ appearance: { theme: 'dark' } });
          assert.equal(themeOutput.reconciliation, undefined);
          assert.equal(docsReconcileCalls, 0);
          yield* Effect.yieldNow;
          const afterTheme = yield* Ref.get(seen);
          assert.equal(afterTheme.length, 1);
          assert.deepEqual(afterTheme[0], {
            type: 'client_settings_changed',
            theme: 'dark',
            chatVerbosity: 'medium',
          });

          // 2. Re-applying same theme: emits zero events
          yield* applyConfigPatch({ appearance: { theme: 'dark' } });
          yield* Effect.yieldNow;
          assert.equal((yield* Ref.get(seen)).length, 1);

          // 3. Harnesses patch: runs docs reconciliation and emits only harness_policy_changed
          const harnessOutput = yield* applyConfigPatch({
            harnesses: {
              claude: { enabled: true, installIsagiDocs: true, interface: 'gui' },
            },
          });
          assert.equal(docsReconcileCalls, 1);
          assert.equal(harnessOutput.disposition, 'applied');
          assert.equal(harnessOutput.reconciliation?.outcome, 'succeeded');
          yield* Effect.yieldNow;
          const afterHarness = yield* Ref.get(seen);
          assert.equal(afterHarness.length, 2);
          assert.deepEqual(afterHarness[1], { type: 'harness_policy_changed' });
        }).pipe(
          Effect.provide(
            RuntimeConfig.layerNoDeps.pipe(
              Layer.provideMerge(InternalEvents.layer),
              Layer.merge(
                Layer.mock(HarnessControlPlane)({
                  ensureInventoryReady: Effect.void,
                  reconcileDocsForConfigChange: (revision) =>
                    Effect.sync(() => {
                      docsReconcileCalls += 1;
                      return {
                        reconciledPolicyRevision: revision,
                        inventoryGeneration: 1,
                        disposition: 'applied' as const,
                        reconciliation: fakeReconciliation(revision),
                      };
                    }),
                }),
              ),
            ),
          ),
          Effect.provideService(DataDirectory, makeTestDataDirectory(root)),
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('applyConfigPatch completes post-commit events and docs reconciliation even if the caller fiber is interrupted after commit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-reconcile-interrupt-'));
  const path = join(root, 'config.yaml');
  writeFileSync(path, 'pty:\n  backend: node-pty\n', 'utf8');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* InternalEvents;
          const seen = yield* Ref.make<readonly InternalEvent[]>([]);
          const stream = yield* events.subscribe([
            'client_settings_changed',
            'harness_policy_changed',
          ]);
          yield* stream.pipe(
            Stream.runForEach((event) => Ref.update(seen, (all) => [...all, event])),
            Effect.forkScoped,
          );
          yield* Effect.yieldNow;

          const reconcileStarted = yield* Deferred.make<void>();
          const releaseReconcile = yield* Deferred.make<void>();
          const reconcileFinished = yield* Ref.make(false);

          const fiber = yield* applyConfigPatch({
            appearance: { theme: 'dark' },
            harnesses: { claude: { enabled: true, installIsagiDocs: true, interface: 'gui' } },
          }).pipe(
            Effect.provide(
              Layer.mock(HarnessControlPlane)({
                ensureInventoryReady: Effect.void,
                reconcileDocsForConfigChange: (revision) =>
                  Effect.gen(function* () {
                    yield* Deferred.succeed(reconcileStarted, undefined);
                    yield* Deferred.await(releaseReconcile);
                    yield* Ref.set(reconcileFinished, true);
                    return {
                      reconciledPolicyRevision: revision,
                      inventoryGeneration: 1,
                      disposition: 'applied' as const,
                      reconciliation: fakeReconciliation(revision),
                    };
                  }),
              }),
            ),
            Effect.forkChild,
          );

          // Wait until patchConfig has committed and docs reconciliation has started, then interrupt.
          yield* Deferred.await(reconcileStarted);
          const interruptFiber = yield* Effect.forkChild(Fiber.interrupt(fiber));
          yield* Effect.yieldNow;
          yield* Deferred.succeed(releaseReconcile, undefined);
          yield* Fiber.join(interruptFiber);
          yield* Effect.yieldNow;

          assert.equal(yield* Ref.get(reconcileFinished), true);
          const received = yield* Ref.get(seen);
          assert.equal(
            received.some((e) => e.type === 'harness_policy_changed'),
            true,
          );
          assert.equal(
            received.some((e) => e.type === 'client_settings_changed' && e.theme === 'dark'),
            true,
          );
        }).pipe(
          Effect.provide(RuntimeConfig.layerNoDeps.pipe(Layer.provideMerge(InternalEvents.layer))),
          Effect.provideService(DataDirectory, makeTestDataDirectory(root)),
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
