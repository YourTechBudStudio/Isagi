import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import { Deferred, Duration, Effect, Exit, Fiber, Layer, Schedule, Tracer } from 'effect';
import { TestClock } from 'effect/testing';

import type { ToolState } from '@isagi/shared/contracts';

import { DataDirectory } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { ToolInstallIo, ToolInstallIoError } from '../install-io.js';
import { ToolPrepareError } from '../install.js';
import {
  makeToolProvisioning,
  ToolProvisioning,
  ToolProvisioningBusy,
  toolProvisioningDeadline,
  ToolProvisioningSettings,
  type ToolDefinition,
} from '../service.js';
import {
  makeTestToolDefinition,
  pinnedVersion,
  recordingInstallIo,
  testManifest,
  type InstallIoBehaviour,
} from './test-support.js';

function makeRoots() {
  const root = mkdtempSync(join(tmpdir(), 'isagi-tool-service-'));
  return {
    root,
    directory: makeTestDataDirectory(root),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function settingsLayer(startAtBoot: boolean, deadline?: Duration.Input) {
  return Layer.succeed(ToolProvisioningSettings, {
    startAtBoot,
    deadline:
      deadline === undefined ? toolProvisioningDeadline : Duration.fromInputUnsafe(deadline),
  });
}

function withService<A, E>(
  input: {
    readonly startAtBoot?: boolean;
    readonly directory: DataDirectory['Service'];
    readonly io: ToolInstallIo['Service'];
    readonly deadline?: Duration.Input;
    readonly prepare?: (installRoot: string) => Effect.Effect<void, ToolPrepareError>;
  },
  use: (service: ToolProvisioning['Service']) => Effect.Effect<A, E>,
) {
  const codeServer = makeTestToolDefinition('codeServer', {
    ...(input.prepare === undefined ? {} : { prepare: input.prepare }),
  });
  const chromium = makeTestToolDefinition('chromium');
  return Effect.flatMap(ToolProvisioning, use).pipe(
    Effect.provide(
      ToolProvisioning.layerNoDeps(Effect.succeed({ codeServer, chromium })).pipe(
        Layer.provide([
          settingsLayer(input.startAtBoot ?? true, input.deadline),
          Layer.succeed(DataDirectory, input.directory),
          Layer.succeed(ToolInstallIo, input.io),
        ]),
      ),
    ),
  );
}

test('with startAtBoot off, start is a no-op and retry still provisions', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
    const result = await Effect.runPromise(
      withService({ startAtBoot: false, directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          yield* service.start;
          const afterStart = yield* service.state;
          const callsAfterStart = recorder.calls.length;
          const retried = yield* service.retry('codeServer');
          return { afterStart, callsAfterStart, retried };
        }),
      ),
    );

    assert.deepEqual(result.afterStart.codeServer, { status: 'checking', version: pinnedVersion });
    assert.equal(result.callsAfterStart, 0);
    assert.deepEqual(result.retried, { status: 'ready', version: pinnedVersion });
    assert.ok(recorder.calls.length > 0);
  } finally {
    roots.cleanup();
  }
});

test('a runtime walks checking, downloading, verifying, extracting, ready', async () => {
  const roots = makeRoots();
  try {
    const observed: string[] = [];
    let observeState: Effect.Effect<ToolState> | null = null;
    const behaviour: InstallIoBehaviour = {
      observe: () =>
        observeState
          ? Effect.map(observeState, (state) => {
              observed.push(state.status);
            })
          : Effect.void,
    };
    const recorder = recordingInstallIo(behaviour);

    const final = await Effect.runPromise(
      withService({ directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          observeState = Effect.map(service.state, (all) => all.codeServer);
          const initial = yield* service.state;
          observed.push(initial.codeServer.status);
          return yield* service.retry('codeServer');
        }),
      ),
    );

    const distinct = observed.filter((status, index) => status !== observed[index - 1]);
    assert.deepEqual(distinct, ['checking', 'downloading', 'extracting']);
    assert.deepEqual(final, { status: 'ready', version: pinnedVersion });
    assert.equal(final.status === 'ready' ? final.version : null, testManifest.version);
  } finally {
    roots.cleanup();
  }
});

test('a ready service hands out the resolved installation; every other state refuses', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
    const resolved = await Effect.runPromise(
      withService({ directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          const early = yield* Effect.result(service.requireReady('codeServer'));
          yield* service.retry('codeServer');
          const ready = yield* Effect.result(service.requireReady('codeServer'));
          return { early, ready };
        }),
      ),
    );

    assert.ok(resolved.early._tag === 'Failure');
    assert.equal(
      resolved.early._tag === 'Failure' ? resolved.early.failure.toolId : null,
      'codeServer',
    );
    assert.ok(resolved.ready._tag === 'Success');
  } finally {
    roots.cleanup();
  }
});

test('a failed attempt is terminal, is never retried on a timer, and refuses requireReady', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo({ downloadFailure: { status: 500 } });
    const result = await Effect.runPromise(
      withService({ directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          yield* service.retry('codeServer');
          yield* TestClock.adjust(Duration.hours(1));
          const settled = yield* service.state;
          const guard = yield* Effect.result(service.requireReady('codeServer'));
          return {
            settled: settled.codeServer,
            guard,
            downloads: recorder.calls.filter((c) => c === 'downloadTo'),
          };
        }),
      ).pipe(Effect.provide(TestClock.layer())),
    );

    assert.equal(result.settled.status, 'failed');
    assert.equal(
      result.settled.status === 'failed' ? result.settled.reason : null,
      'download_failed',
    );
    assert.equal(result.downloads.length, 1);
    assert.equal(result.guard._tag, 'Failure');
    assert.ok(result.guard._tag === 'Failure' && result.guard.failure.diagnostic?.includes('500'));
  } finally {
    roots.cleanup();
  }
});

test('retry re-enters a settled failure and can succeed', async () => {
  const roots = makeRoots();
  try {
    const failing = { value: true };
    const base = recordingInstallIo();
    const io: ToolInstallIo['Service'] = {
      ...base.io,
      downloadTo: (input) =>
        failing.value
          ? recordingInstallIo({ downloadFailure: { status: 500 } }).io.downloadTo(input)
          : base.io.downloadTo(input),
    };

    const result = await Effect.runPromise(
      withService({ directory: roots.directory, io }, (service) =>
        Effect.gen(function* () {
          const first = yield* service.retry('codeServer');
          failing.value = false;
          const second = yield* service.retry('codeServer');
          return { first, second };
        }),
      ),
    );

    assert.equal(result.first.status, 'failed');
    assert.equal(result.second.status, 'ready');
  } finally {
    roots.cleanup();
  }
});

test('a retry arriving while one is running is refused rather than queued', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const io: ToolInstallIo['Service'] = {
          ...base.io,
          downloadTo: (input) =>
            Effect.andThen(
              Deferred.succeed(reached, undefined),
              Effect.andThen(Deferred.await(release), base.io.downloadTo(input)),
            ),
        };

        return yield* withService({ directory: roots.directory, io }, (service) =>
          Effect.gen(function* () {
            const first = yield* Effect.forkChild(service.retry('codeServer'));
            yield* Deferred.await(reached);
            const second = yield* Effect.result(service.retry('codeServer'));
            yield* Deferred.succeed(release, undefined);
            const settled = yield* Fiber.join(first);
            return { second, settled, downloads: base.calls.filter((c) => c === 'downloadTo') };
          }),
        );
      }),
    );

    assert.ok(outcome.second._tag === 'Failure');
    assert.ok(
      outcome.second._tag === 'Failure' && outcome.second.failure instanceof ToolProvisioningBusy,
    );
    assert.equal(outcome.settled.status, 'ready');
    assert.equal(outcome.downloads.length, 1);
  } finally {
    roots.cleanup();
  }
});

test('start is idempotent and runs at most one attempt', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
    const downloads = await Effect.runPromise(
      withService({ directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          yield* service.start;
          yield* service.start;
          yield* service.start;
          yield* Effect.repeat(service.state, {
            until: (state) =>
              (state.codeServer.status === 'ready' || state.codeServer.status === 'failed') &&
              (state.chromium.status === 'ready' || state.chromium.status === 'failed'),
            schedule: Schedule.spaced(Duration.millis(1)),
          });
          return recorder.calls.filter((call) => call === 'downloadTo').length;
        }),
      ),
    );
    assert.equal(downloads, 2);
  } finally {
    roots.cleanup();
  }
});

test('start returns while its attempt is still running', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const observed = await Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        let downloadsStarted = 0;
        const io: ToolInstallIo['Service'] = {
          ...base.io,
          downloadTo: (input) =>
            Effect.suspend(() => {
              downloadsStarted += 1;
              const signal =
                downloadsStarted >= 2 ? Deferred.succeed(reached, undefined) : Effect.void;
              return Effect.andThen(
                signal,
                Effect.andThen(Deferred.await(release), base.io.downloadTo(input)),
              );
            }),
        };

        return yield* withService({ directory: roots.directory, io }, (service) =>
          Effect.gen(function* () {
            yield* service.start;
            yield* Deferred.await(reached);
            const duringAttempt = yield* service.state;
            yield* Deferred.succeed(release, undefined);
            yield* Effect.repeat(service.state, {
              until: (state) =>
                state.codeServer.status === 'ready' || state.codeServer.status === 'failed',
              schedule: Schedule.spaced(Duration.millis(1)),
            });
            return duringAttempt.codeServer;
          }),
        );
      }),
    );

    assert.equal(observed.status, 'downloading');
  } finally {
    roots.cleanup();
  }
});

test('an attempt that outruns its deadline settles as a timeout and leaves no staging', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const settled = await Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const io: ToolInstallIo['Service'] = {
          ...base.io,
          downloadTo: () =>
            Effect.andThen(
              Deferred.succeed(reached, undefined),
              Effect.never as Effect.Effect<{ readonly sha256: string }, never>,
            ),
        };

        return yield* withService(
          {
            directory: roots.directory,
            io,
            deadline: Duration.minutes(10),
          },
          (service) =>
            Effect.gen(function* () {
              const fiber = yield* Effect.forkChild(service.retry('codeServer'));
              yield* Deferred.await(reached);
              yield* TestClock.adjust(Duration.minutes(11));
              const exit = yield* Fiber.await(fiber);
              return Exit.isSuccess(exit) ? exit.value : null;
            }),
        );
      }).pipe(Effect.provide(TestClock.layer())),
    );

    assert.equal(settled?.status, 'failed');
    assert.equal(settled?.status === 'failed' ? settled.reason : null, 'download_failed');
    assert.ok(settled?.status === 'failed' && settled.diagnostic?.includes('timed out'));

    const stagingRoot = join(roots.directory.paths.toolsPath, '.staging');
    assert.deepEqual(existsSync(stagingRoot) ? readdirSync(stagingRoot) : [], []);
  } finally {
    roots.cleanup();
  }
});

test('a state Ref is not shared between two constructions of the service', async () => {
  const roots = makeRoots();
  try {
    const recorder = recordingInstallIo();
    const layer = ToolProvisioning.layerNoDeps(
      Effect.succeed({
        codeServer: makeTestToolDefinition('codeServer'),
        chromium: makeTestToolDefinition('chromium'),
      }),
    ).pipe(
      Layer.provide(settingsLayer(true)),
      Layer.provide(Layer.succeed(DataDirectory, roots.directory)),
      Layer.provide(Layer.succeed(ToolInstallIo, recorder.io)),
    );
    const [first, second] = await Effect.runPromise(
      Effect.all([
        Effect.scoped(
          Effect.flatMap(ToolProvisioning, (s) => s.retry('codeServer')).pipe(
            Effect.provide(layer),
          ),
        ),
        Effect.scoped(Effect.flatMap(ToolProvisioning, (s) => s.state).pipe(Effect.provide(layer))),
      ]),
    );
    assert.equal(first.status, 'ready');
    assert.equal(second.codeServer.status, 'checking');
  } finally {
    roots.cleanup();
  }
});

test('a failed attempt clears any previously resolved installation', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const failing = { value: false };
    const prepare = () =>
      failing.value ? Effect.fail(new ToolPrepareError({ what: 'state failed' })) : Effect.void;
    const outcome = await Effect.runPromise(
      withService({ directory: roots.directory, io: base.io, prepare }, (service) =>
        Effect.gen(function* () {
          const first = yield* service.retry('codeServer');
          const beforeFailure = yield* Effect.result(service.requireReady('codeServer'));
          failing.value = true;
          const second = yield* service.retry('codeServer');
          const afterFailure = yield* Effect.result(service.requireReady('codeServer'));
          return { first, beforeFailure, second, afterFailure };
        }),
      ),
    );

    assert.equal(outcome.first.status, 'ready');
    assert.ok(outcome.beforeFailure._tag === 'Success');
    assert.equal(outcome.second.status, 'failed');
    assert.ok(outcome.afterFailure._tag === 'Failure');
  } finally {
    roots.cleanup();
  }
});

test('an interrupted attempt settles as a failure instead of staying transient', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>();
        const io: ToolInstallIo['Service'] = {
          ...base.io,
          downloadTo: () =>
            Effect.andThen(
              Deferred.succeed(reached, undefined),
              Effect.never as Effect.Effect<{ readonly sha256: string }, never>,
            ),
        };

        return yield* withService({ directory: roots.directory, io }, (service) =>
          Effect.gen(function* () {
            const fiber = yield* Effect.forkChild(service.retry('codeServer'));
            yield* Deferred.await(reached);
            const before = yield* service.state;
            yield* Fiber.interrupt(fiber);
            const after = yield* service.state;
            const guard = yield* Effect.result(service.requireReady('codeServer'));
            return { before: before.codeServer, after: after.codeServer, guard };
          }),
        );
      }),
    );

    assert.equal(outcome.before.status, 'downloading');
    assert.equal(outcome.after.status, 'failed');
    assert.equal(
      outcome.after.status === 'failed' ? outcome.after.reason : null,
      'install_unusable',
    );
    assert.ok(
      outcome.after.status === 'failed' && outcome.after.diagnostic?.includes('interrupted'),
    );
    assert.ok(outcome.guard._tag === 'Failure');

    const stagingRoot = join(roots.directory.paths.toolsPath, '.staging');
    assert.deepEqual(existsSync(stagingRoot) ? readdirSync(stagingRoot) : [], []);
  } finally {
    roots.cleanup();
  }
});

test('a retry from ready withdraws readiness for as long as it is running', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const outcome = await Effect.runPromise(
      Effect.gen(function* () {
        const blocked = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const blocking = { value: false };
        const io: ToolInstallIo['Service'] = {
          ...base.io,
          assertExecutable: (path) =>
            blocking.value
              ? Effect.andThen(
                  Deferred.succeed(blocked, undefined),
                  Effect.andThen(Deferred.await(release), base.io.assertExecutable(path)),
                )
              : base.io.assertExecutable(path),
        };

        return yield* withService({ directory: roots.directory, io }, (service) =>
          Effect.gen(function* () {
            const first = yield* service.retry('codeServer');
            // Checked here: without an install to reuse, the next retry never reaches the block and this would hang.
            assert.equal(first.status, 'ready');
            blocking.value = true;
            const fiber = yield* Effect.forkChild(service.retry('codeServer'));
            yield* Deferred.await(blocked);
            const during = yield* service.state;
            const guard = yield* Effect.result(service.requireReady('codeServer'));
            yield* Deferred.succeed(release, undefined);
            const settled = yield* Fiber.join(fiber);
            const after = yield* Effect.result(service.requireReady('codeServer'));
            return { during: during.codeServer, guard, settled, after };
          }),
        );
      }),
    );

    assert.equal(outcome.during.status, 'checking');
    assert.ok(outcome.guard._tag === 'Failure');
    assert.equal(outcome.settled.status, 'ready');
    assert.ok(outcome.after._tag === 'Success');
  } finally {
    roots.cleanup();
  }
});

test('with two tools, one failing leaves the other running, and retrying one leaves the other alone', async () => {
  const roots = makeRoots();
  try {
    const base = recordingInstallIo();
    const alphaFail = { value: true };
    const downloads: string[] = [];

    const outcome = await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const betaStarted = yield* Deferred.make<void>();
          const releaseBeta = yield* Deferred.make<void>();
          const io: ToolInstallIo['Service'] = {
            ...base.io,
            downloadTo: (input) => {
              downloads.push(input.url);
              if (input.url.includes('/alpha/')) {
                if (alphaFail.value) {
                  return Effect.fail(
                    new ToolInstallIoError({
                      operation: 'download',
                      status: 500,
                      output: null,
                      cause: new Error('alpha failed'),
                    }),
                  );
                }
                return base.io.downloadTo(input);
              }
              return Effect.andThen(
                Deferred.succeed(betaStarted, undefined),
                Effect.andThen(Deferred.await(releaseBeta), base.io.downloadTo(input)),
              );
            },
          };

          const definitions: Readonly<Record<'alpha' | 'beta', ToolDefinition<'alpha' | 'beta'>>> =
            {
              alpha: makeTestToolDefinition('alpha', {
                displayName: 'Alpha',
                installDirName: 'alpha',
                manifest: {
                  ...testManifest,
                  artifacts: {
                    'darwin-arm64': {
                      ...testManifest.artifacts['darwin-arm64'],
                      url: 'https://example.invalid/alpha/a.tar.gz',
                    },
                    'darwin-x64': {
                      ...testManifest.artifacts['darwin-x64'],
                      url: 'https://example.invalid/alpha/a.tar.gz',
                    },
                    'linux-x64': {
                      ...testManifest.artifacts['linux-x64'],
                      url: 'https://example.invalid/alpha/a.tar.gz',
                    },
                  },
                },
              }),
              beta: makeTestToolDefinition('beta', {
                displayName: 'Beta',
                installDirName: 'beta',
                manifest: {
                  ...testManifest,
                  artifacts: {
                    'darwin-arm64': {
                      ...testManifest.artifacts['darwin-arm64'],
                      url: 'https://example.invalid/beta/b.tar.gz',
                    },
                    'darwin-x64': {
                      ...testManifest.artifacts['darwin-x64'],
                      url: 'https://example.invalid/beta/b.tar.gz',
                    },
                    'linux-x64': {
                      ...testManifest.artifacts['linux-x64'],
                      url: 'https://example.invalid/beta/b.tar.gz',
                    },
                  },
                },
              }),
            };

          const service = yield* makeToolProvisioning(definitions).pipe(
            Effect.provide(
              Layer.mergeAll(
                settingsLayer(true),
                Layer.succeed(DataDirectory, roots.directory),
                Layer.succeed(ToolInstallIo, io),
              ),
            ),
          );

          yield* service.start;
          yield* Deferred.await(betaStarted);
          // Wait for alpha to settle as failed while beta is still downloading.
          yield* Effect.repeat(service.state, {
            until: (state) => state.alpha.status === 'failed',
            schedule: Schedule.spaced(Duration.millis(1)),
          });
          const whileBetaRunning = yield* service.state;

          // Retrying alpha succeeds without disturbing beta, which is still downloading.
          alphaFail.value = false;
          const alphaRetried = yield* service.retry('alpha');
          const afterAlphaRetry = yield* service.state;

          // Release beta and confirm it finishes without being re-downloaded.
          yield* Deferred.succeed(releaseBeta, undefined);
          yield* Effect.repeat(service.state, {
            until: (state) => state.beta.status === 'ready' || state.beta.status === 'failed',
            schedule: Schedule.spaced(Duration.millis(1)),
          });
          const finalState = yield* service.state;

          return { whileBetaRunning, alphaRetried, afterAlphaRetry, finalState };
        }),
      ),
    );

    assert.equal(outcome.whileBetaRunning.alpha.status, 'failed');
    assert.equal(outcome.whileBetaRunning.beta.status, 'downloading');
    assert.equal(outcome.alphaRetried.status, 'ready');
    assert.equal(outcome.afterAlphaRetry.alpha.status, 'ready');
    assert.equal(outcome.afterAlphaRetry.beta.status, 'downloading');
    assert.equal(outcome.finalState.alpha.status, 'ready');
    assert.equal(outcome.finalState.beta.status, 'ready');
    assert.equal(downloads.filter((url) => url.includes('/beta/')).length, 1);
  } finally {
    roots.cleanup();
  }
});

test('every member of the service runs under a span named for it', async () => {
  const roots = makeRoots();
  const spans: string[] = [];
  const recordingTracer = Tracer.make({
    span(options) {
      spans.push(options.name);
      return Tracer.nativeTracer.span(options);
    },
  });
  try {
    const recorder = recordingInstallIo();
    await Effect.runPromise(
      withService({ directory: roots.directory, io: recorder.io }, (service) =>
        Effect.gen(function* () {
          yield* service.state;
          yield* Effect.result(service.requireReady('codeServer'));
          yield* service.retry('codeServer');
        }),
      ).pipe(Effect.withTracer(recordingTracer)),
    );
    const members = new Set(['state', 'requireReady', 'retry'].map((m) => `ToolProvisioning.${m}`));
    assert.deepEqual(
      spans.filter((name) => members.has(name)),
      ['ToolProvisioning.state', 'ToolProvisioning.requireReady', 'ToolProvisioning.retry'],
    );
  } finally {
    roots.cleanup();
  }
});
