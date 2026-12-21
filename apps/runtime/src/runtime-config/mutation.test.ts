import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Layer, Ref, Result, Stream } from 'effect';
import { TestClock } from 'effect/testing';

import { InternalEvents } from '../platform/events/index.js';
import { DataDirectory, type IsagiDataDirectory } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { disabledHarnessPolicy } from './policy.js';
import {
  RuntimeConfig,
  RuntimeConfigConflict,
  RuntimeConfigError,
  RuntimeHarnessConfigInvalid,
} from './service.js';
function paths(root: string): IsagiDataDirectory {
  return makeTestDataDirectory(root).paths;
}
function program(root: string) {
  return Effect.gen(function* () {
    return yield* RuntimeConfig;
  }).pipe(
    Effect.provide(RuntimeConfig.layer),
    Effect.provideService(DataDirectory, { paths: paths(root) }),
  );
}
test('policy mutation preserves comments and unrelated fields while updating live policy', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-mutation-'));
  try {
    writeFileSync(
      join(root, 'config.yaml'),
      `# keep this\nother: value\npty:\n  backend: node-pty\nterminal:\n  scrollbackLines: 12000\n  cache:\n    idleTtlMinutes: 45\n    maxHiddenSessions: 8\n    maxEstimatedBufferMiB: 256\nworkflows:\n  additionalDirectories:\n    - ${join(root, 'extra workflows')}\n`,
      'utf8',
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const before = yield* service.get;
          const next = {
            ...disabledHarnessPolicy,
            codex: { enabled: true, installIsagiDocs: true },
          };
          const { next: accepted, changedSections } = yield* service.patchConfig({
            expectedPolicyRevision: before.harnesses.revision,
            harnesses: next,
          });
          assert.deepEqual([...changedSections], ['harnesses']);
          assert.deepEqual(accepted.harnesses.policy.codex, next.codex);
          assert.deepEqual((yield* service.get).harnesses.policy.codex, next.codex);
          assert.deepEqual(accepted.workflows.additionalDirectories, [
            join(root, 'extra workflows'),
          ]);
          assert.deepEqual(accepted.terminal, {
            scrollbackLines: 12_000,
            cache: {
              idleTtlMinutes: 45,
              maxHiddenSessions: 8,
              maxEstimatedBufferMiB: 256,
            },
          });
        }),
      ),
    );
    const bytes = readFileSync(join(root, 'config.yaml'), 'utf8');
    assert.match(bytes, /# keep this/);
    assert.match(bytes, /other: value/);
    assert.match(bytes, /additionalDirectories/);
    assert.match(
      bytes,
      /terminal:\n  scrollbackLines: 12000\n  cache:\n    idleTtlMinutes: 45\n    maxHiddenSessions: 8\n    maxEstimatedBufferMiB: 256\n/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('policy mutation rejects malformed workflow config without writing or changing live state', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-invalid-workflows-'));
  const path = join(root, 'config.yaml');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const before = yield* service.get;
          const malformed = 'workflows:\n  additionalDirectories:\n    - relative/path\n';
          yield* Effect.sync(() => writeFileSync(path, malformed, 'utf8'));
          const result = yield* service
            .patchConfig({
              expectedPolicyRevision: before.harnesses.revision,
              harnesses: disabledHarnessPolicy,
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof RuntimeConfigError);
          assert.deepEqual(yield* service.get, before);
          assert.equal(readFileSync(path, 'utf8'), malformed);
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('policy mutation maps a malformed source-race reread to RuntimeConfigError', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-race-invalid-workflows-'));
  const path = join(root, 'config.yaml');
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const before = yield* service.get;
          const malformed = 'workflows:\n  additionalDirectories:\n    - relative/path\n';
          let changed = false;
          const racingHarnesses = new Proxy(disabledHarnessPolicy, {
            get(target, prop, receiver) {
              if (!changed && prop === 'antigravity') {
                changed = true;
                writeFileSync(path, malformed, 'utf8');
              }
              return Reflect.get(target, prop, receiver);
            },
          });

          const result = yield* service
            .patchConfig({
              expectedPolicyRevision: before.harnesses.revision,
              harnesses: racingHarnesses,
            })
            .pipe(Effect.result);

          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof RuntimeConfigError);
          assert.deepEqual(yield* service.get, before);
          assert.equal(readFileSync(path, 'utf8'), malformed);
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
test('policy mutation rejects a stale semantic revision without rewriting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-conflict-'));
  try {
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const result = yield* service
            .patchConfig({ expectedPolicyRevision: 'stale', harnesses: disabledHarnessPolicy })
            .pipe(Effect.result);
          assert.equal(Result.isFailure(result), true);
          if (Result.isFailure(result))
            assert.equal(result.failure instanceof RuntimeConfigConflict, true);
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('policy mutation succeeds and preserves an invalid fluidcast section', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-invalid-fluidcast-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(path, 'fluidcast:\n  enabled: true\n  speech: 42\n', 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const before = yield* service.get;
          assert.equal(before.fluidcast.status, 'invalid');
          const next = {
            ...disabledHarnessPolicy,
            claude: { enabled: true, installIsagiDocs: false },
          };
          const { next: accepted } = yield* service.patchConfig({
            expectedPolicyRevision: before.harnesses.revision,
            harnesses: next,
          });
          assert.deepEqual(accepted.harnesses.policy.claude, next.claude);
          assert.equal(accepted.fluidcast.status, 'invalid');
        }),
      ),
    );
    assert.match(readFileSync(path, 'utf8'), /fluidcast:\n  enabled: true\n  speech: 42\n/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('setYamlPath handles empty/null intermediates, migrates comments, and refuses non-map roots', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-yaml-ast-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(path, `# file header\nchat: # keep chat comment\nharnesses: ~\n`, 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const updated = yield* service.updateClientSettings({
            chat: { verbosity: 'high' },
            appearance: { theme: 'dark' },
          });
          assert.equal(updated.chat.verbosity, 'high');
          assert.equal(updated.appearance.theme, 'dark');

          const afterIface = yield* service.updateHarnessInterface({
            harness: 'claude',
            interface: 'gui',
          });
          assert.equal(afterIface.harnesses.interfaces.claude, 'gui');
          assert.equal(afterIface.harnesses.revision, updated.harnesses.revision);
        }),
      ),
    );
    const yamlText = readFileSync(path, 'utf8');
    assert.match(yamlText, /# file header/);
    assert.match(yamlText, /# keep chat comment/);
    assert.match(yamlText, /verbosity: high/);
    assert.match(yamlText, /theme: dark/);
    assert.match(yamlText, /interface: gui/);

    // Scalar root is refused with schema_invalid
    writeFileSync(path, 'just-a-scalar\n', 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const result = yield* service
            .updateClientSettings({ appearance: { theme: 'dark' } })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof RuntimeConfigError);
          assert.equal(result.failure.failure.reason, 'schema_invalid');
        }),
      ),
    );

    // Sequence root is refused with schema_invalid
    writeFileSync(path, '- one\n- two\n', 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const result = yield* service
            .updateHarnessInterface({ harness: 'claude', interface: 'gui' })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof RuntimeConfigError);
          assert.equal(result.failure.failure.reason, 'schema_invalid');
        }),
      ),
    );

    // harnesses.claude: null intermediate node is replaced cleanly
    writeFileSync(path, 'harnesses:\n  claude: null\n', 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const updated = yield* service.updateHarnessInterface({
            harness: 'claude',
            interface: 'gui',
          });
          assert.equal(updated.harnesses.interfaces.claude, 'gui');
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('non-fatal invalid interface and options fall back without disabling harnesses, and patchConfig preserves them', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-nonfatal-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(
      path,
      `harnesses:\n  claude:\n    enabled: true\n    installIsagiDocs: false\n    interface: bogus\n    options: not-a-map\n  codex:\n    enabled: true\n    interface: gui\n    options:\n      approvalMode: auto\n      bad_key: ignored\n  opencode:\n    enabled: true\n    options:\n      agent: build\n`,
      'utf8',
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const before = yield* service.get;
          assert.equal(before.harnesses.status, 'valid');
          assert.equal(before.harnesses.policy.claude.enabled, true);
          assert.equal(before.harnesses.interfaces.claude, 'terminal');
          assert.deepEqual(before.harnesses.options.claude, {});
          assert.equal(before.harnesses.interfaces.codex, 'gui');
          assert.deepEqual(before.harnesses.options.codex, { approvalMode: 'auto' });
          assert.deepEqual(before.harnesses.options.opencode, { agent: 'build' });

          const { next: accepted } = yield* service.patchConfig({
            expectedPolicyRevision: before.harnesses.revision,
            harnesses: {
              ...before.harnesses.policy,
              codex: { enabled: true, installIsagiDocs: true },
            },
          });
          assert.equal(accepted.harnesses.interfaces.codex, 'gui');
          assert.deepEqual(accepted.harnesses.options.codex, { approvalMode: 'auto' });
        }),
      ),
    );
    const yamlText = readFileSync(path, 'utf8');
    assert.match(yamlText, /interface: gui/);
    assert.match(yamlText, /approvalMode: auto/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('patchConfig writes theme, chat, and harnesses atomically, strips legacy onboardingComplete, normalizes disabled docs, and suppresses watcher echo', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-patch-atomic-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(
      path,
      `# top comment\nonboardingComplete: true\nharnesses:\n  claude:\n    enabled: true\n    installIsagiDocs: true\n    options:\n      approvalMode: ask\n`,
      'utf8',
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* InternalEvents;
          const service = yield* RuntimeConfig;
          const received = yield* Ref.make<number>(0);
          const stream = yield* events.subscribe([
            'client_settings_changed',
            'harness_policy_changed',
          ]);
          yield* stream.pipe(
            Stream.runForEach(() => Ref.update(received, (n) => n + 1)),
            Effect.forkScoped,
          );
          yield* Effect.sleep('50 millis');

          const before = yield* service.get;
          assert.equal(before.harnesses.onboardingComplete, false);

          const { prior, next, changedSections } = yield* service.patchConfig({
            expectedPolicyRevision: before.harnesses.revision,
            appearance: { theme: 'dark' },
            chat: { verbosity: 'high' },
            harnesses: {
              claude: { enabled: false, installIsagiDocs: true, interface: 'gui' },
              codex: { enabled: true, installIsagiDocs: true, interface: 'gui' },
            },
          });
          assert.equal(prior.appearance.theme, 'light');
          assert.equal(next.appearance.theme, 'dark');
          assert.equal(next.chat.verbosity, 'high');
          assert.equal(next.harnesses.onboardingComplete, true);
          assert.deepEqual(next.harnesses.policy.claude, {
            enabled: false,
            installIsagiDocs: false,
          });
          assert.deepEqual(next.harnesses.policy.codex, {
            enabled: true,
            installIsagiDocs: true,
          });
          assert.equal(next.harnesses.interfaces.codex, 'gui');
          assert.deepEqual(next.harnesses.options.claude, { approvalMode: 'ask' });
          assert.deepEqual([...changedSections].sort(), ['appearance', 'chat', 'harnesses']);

          // Wait past watcher debounce window: lastDigest suppresses watcher echo, so zero events fire
          yield* Effect.sleep('150 millis');
          assert.equal(yield* Ref.get(received), 0);
        }).pipe(
          Effect.provide(RuntimeConfig.layerNoDeps.pipe(Layer.provideMerge(InternalEvents.layer))),
          Effect.provideService(DataDirectory, { paths: paths(root) }),
        ),
      ),
    );
    const yamlText = readFileSync(path, 'utf8');
    assert.match(yamlText, /# top comment/);
    assert.equal(yamlText.includes('onboardingComplete'), false);
    assert.match(yamlText, /approvalMode: ask/);
    assert.match(yamlText, /theme: dark/);
    assert.match(yamlText, /verbosity: high/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('patchConfig rejects invalid harnesses config on disk with RuntimeHarnessConfigInvalid', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-patch-invalid-harnesses-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(path, 'harnesses:\n  claude:\n    enabled: "yes"\n', 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* program(root);
          const result = yield* service
            .patchConfig({
              harnesses: { claude: { enabled: true, interface: 'gui' } },
            })
            .pipe(Effect.result);
          assert.ok(Result.isFailure(result));
          assert.ok(result.failure instanceof RuntimeHarnessConfigInvalid);
        }),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('scoped file watcher reloads live-safe keys, ignores restart-only keys, and survives invalid YAML', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-watcher-'));
  const path = join(root, 'config.yaml');
  try {
    writeFileSync(
      path,
      `appearance:\n  theme: light\nchat:\n  verbosity: medium\nterminal:\n  scrollbackLines: 5000\nharnesses:\n  claude:\n    enabled: true\n    interface: terminal\n    options:\n      approvalMode: ask\n`,
      'utf8',
    );
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const service = yield* RuntimeConfig;
          const initial = yield* service.get;
          assert.equal(initial.appearance.theme, 'light');
          assert.equal(initial.terminal.scrollbackLines, 5000);

          // Allow macOS FSEvents watcher to arm before external write
          yield* Effect.sleep('50 millis');

          // External disk edit modifying live-safe keys + restart-only scrollbackLines
          writeFileSync(
            path,
            `appearance:\n  theme: dark\nchat:\n  verbosity: high\nterminal:\n  scrollbackLines: 99999\nharnesses:\n  claude:\n    enabled: true\n    interface: gui\n    options:\n      approvalMode: auto-edit\n`,
            'utf8',
          );

          // Wait up to 1s for watcher debounce + reload
          let reloaded = yield* service.get;
          for (let i = 0; i < 40 && reloaded.appearance.theme !== 'dark'; i++) {
            yield* Effect.sleep('25 millis');
            reloaded = yield* service.get;
          }
          assert.equal(reloaded.appearance.theme, 'dark');
          assert.equal(reloaded.chat.verbosity, 'high');
          assert.equal(reloaded.harnesses.interfaces.claude, 'gui');
          assert.deepEqual(reloaded.harnesses.options.claude, { approvalMode: 'auto-edit' });
          // Restart-only section must NOT be reloaded live
          assert.equal(reloaded.terminal.scrollbackLines, 5000);

          // Half-saved / invalid YAML must not crash or clobber state
          writeFileSync(path, 'appearance: [unclosed\n', 'utf8');
          yield* Effect.sleep('150 millis');
          const afterBroken = yield* service.get;
          assert.equal(afterBroken.appearance.theme, 'dark');
          assert.equal(afterBroken.chat.verbosity, 'high');
        }).pipe(
          Effect.provide(RuntimeConfig.layerNoDeps.pipe(Layer.provideMerge(InternalEvents.layer))),
          Effect.provideService(DataDirectory, { paths: paths(root) }),
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('file watcher reloads once, after the 50ms debounce window passes with no further edits', async () => {
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-debounce-'));
  const path = join(root, 'config.yaml');
  const configWith = (verbosity: 'medium' | 'high') =>
    `appearance:\n  theme: light\nchat:\n  verbosity: ${verbosity}\n`;
  // Watcher events arrive in real time; the debounce window runs on the TestClock.
  const settleWatcher = TestClock.withLive(Effect.sleep('150 millis'));
  try {
    writeFileSync(path, configWith('medium'), 'utf8');
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const events = yield* InternalEvents;
          const service = yield* RuntimeConfig;
          const seen = yield* Ref.make<readonly string[]>([]);
          const changes = yield* events.subscribe(['client_settings_changed']);
          yield* changes.pipe(
            Stream.runForEach((event) => Ref.update(seen, (all) => [...all, event.chatVerbosity])),
            Effect.forkScoped,
          );
          yield* settleWatcher;

          // An edit does not reload until the window has passed.
          writeFileSync(path, configWith('high'), 'utf8');
          yield* settleWatcher;
          yield* TestClock.adjust('49 millis');
          yield* settleWatcher;
          assert.equal((yield* service.get).chat.verbosity, 'medium');

          // A further edit restarts the window, so the first edit's deadline passes without a reload.
          writeFileSync(path, configWith('medium'), 'utf8');
          yield* settleWatcher;
          writeFileSync(path, configWith('high'), 'utf8');
          yield* settleWatcher;
          yield* TestClock.adjust('49 millis');
          yield* settleWatcher;
          assert.equal((yield* service.get).chat.verbosity, 'medium');
          assert.deepEqual(yield* Ref.get(seen), []);

          // Once the directory has been quiet for the whole window, one reload applies the latest file.
          yield* TestClock.adjust('1 millis');
          yield* settleWatcher;
          assert.equal((yield* service.get).chat.verbosity, 'high');
          assert.deepEqual(yield* Ref.get(seen), ['high']);
        }).pipe(
          Effect.provide(
            RuntimeConfig.layerNoDeps.pipe(
              Layer.provideMerge(Layer.mergeAll(InternalEvents.layer, TestClock.layer())),
            ),
          ),
          Effect.provideService(DataDirectory, { paths: paths(root) }),
        ),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
