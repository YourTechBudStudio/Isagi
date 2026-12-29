import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Context, Effect, Layer } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import { LauncherToken } from '../../access/index.js';
import { CliEntry } from '../../cli-access/index.js';
import { FluidcastSessions } from '../../controllers/index.js';
import { HarnessObservationTargetsLayer } from '../../environment/index.js';
import { HarnessObservationTargets } from '../../harnesses/index.js';
import { isagiDocsContentSources } from '../../harnesses/testing.js';
import { DataDirectory, RuntimeDatabase } from '../../platform/persistence/index.js';
import { makeTestDataDirectory } from '../../platform/persistence/testing.js';
import { testUserShellLayer } from '../../platform/process/testing.js';
import { RuntimeConfig } from '../../runtime-config/index.js';
import { WorkflowEnvironmentDeletion, WorkflowProjectErasure } from '../../workflows/index.js';
import { StateFile } from '../../workspace/index.js';
import { ModulesLayer } from '../layer.js';

/** The shim's target; the shim is written but never run here. */
const testCliEntry = Layer.mergeAll(
  Layer.succeed(CliEntry, { path: '/opt/isagi/isagi.mjs' }),
  Layer.succeed(LauncherToken, { token: undefined }),
);

/**
 * The composition root's structural guarantees, over the real module graph: every service wires its own module
 * dependencies by reference, so a service several modules depend on is still one instance, and the scope tree
 * releases dependents before what they depend on.
 *
 * The database is counted where it is built. Agent observation is counted through its port: building it reads every
 * observation target exactly once (its startup inventory), and the environment's attention projection and the workflow
 * engine both depend on it, so a second observer would read them twice.
 */
test('the app layer builds the database and agent observation once and releases the platform last', async () => {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-composition-'));
  const released: string[] = [];
  let databaseBuilds = 0;
  let startupInventoryReads = 0;

  const dataDirectory = Layer.effect(
    DataDirectory,
    Effect.acquireRelease(
      Effect.sync(() => makeTestDataDirectory(dataRoot)),
      () => Effect.sync(() => released.push('data directory')),
    ),
  );
  const database = Layer.effect(
    RuntimeDatabase,
    Effect.gen(function* () {
      databaseBuilds += 1;
      yield* Effect.addFinalizer(() => Effect.sync(() => released.push('database')));
      return yield* RuntimeDatabase;
    }),
  ).pipe(Layer.provide(RuntimeDatabase.layer));
  // Never spawns the login shell: nothing in construction runs a user-shell command.
  const userShell = testUserShellLayer({ environment: { HOME: dataRoot, PATH: '/usr/bin:/bin' } });
  const platform = Layer.mergeAll(database, StateFile.layer, RuntimeConfig.layer, userShell).pipe(
    Layer.provideMerge(dataDirectory),
  );
  const observationTargets = Layer.effect(
    HarnessObservationTargets,
    Effect.gen(function* () {
      const targets = yield* HarnessObservationTargets;
      yield* Effect.addFinalizer(() => Effect.sync(() => released.push('observation targets')));
      return HarnessObservationTargets.of({
        list: (input) => {
          if (input.mode === 'all') startupInventoryReads += 1;
          return targets.list(input);
        },
      });
    }),
  ).pipe(Layer.provide(HarnessObservationTargetsLayer));
  const app = ModulesLayer.pipe(
    Layer.provide([WorkflowProjectErasure, WorkflowEnvironmentDeletion, observationTargets]),
    Layer.provideMerge(platform),
    Layer.provide(testCliEntry),
  );

  try {
    await Effect.runPromise(Effect.scoped(Layer.build(app)));

    assert.equal(databaseBuilds, 1);
    assert.equal(startupInventoryReads, 1);
    assert.deepEqual(
      released.filter((entry) =>
        ['observation targets', 'database', 'data directory'].includes(entry),
      ),
      ['observation targets', 'database', 'data directory'],
    );
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
});

/** Builds the real module graph over `configYaml`, returning what Fluidcast reports and every log line. */
async function buildWithConfig(
  configYaml: string | null,
  environment: Readonly<Record<string, string>> = {},
) {
  const dataRoot = mkdtempSync(join(tmpdir(), 'isagi-composition-fluidcast-'));
  if (configYaml !== null) writeFileSync(join(dataRoot, 'config.yaml'), configYaml, 'utf8');
  const capture = makeLogCapture();
  const userShell = testUserShellLayer({
    environment: { HOME: dataRoot, PATH: '/usr/bin:/bin', ...environment },
  });
  const platform = Layer.mergeAll(
    RuntimeDatabase.layer,
    StateFile.layer,
    RuntimeConfig.layer,
    userShell,
  ).pipe(Layer.provideMerge(Layer.succeed(DataDirectory, makeTestDataDirectory(dataRoot))));
  const app = ModulesLayer.pipe(
    Layer.provide([
      WorkflowProjectErasure,
      WorkflowEnvironmentDeletion,
      HarnessObservationTargetsLayer,
    ]),
    Layer.provideMerge(platform),
    Layer.provide(testCliEntry),
  );
  try {
    const availability = await Effect.runPromise(
      Effect.scoped(
        Effect.map(
          Layer.build(app),
          (context) => Context.get(context, FluidcastSessions).availability,
        ),
      ).pipe(Effect.provide(capture.layer)),
    );
    return { availability, logs: JSON.stringify(capture.lines) };
  } finally {
    rmSync(dataRoot, { recursive: true, force: true });
  }
}

const dummyKey = 'sk-composition-SENTINEL-41d2';

test('the app layer builds with Fluidcast disabled, ready or invalid', async () => {
  assert.equal((await buildWithConfig(null)).availability, 'disabled');

  const ready = await buildWithConfig(
    [
      'modelProviders:',
      '  openai:',
      '    type: openai',
      `    apiKey: ${dummyKey}`,
      'fluidcast:',
      '  enabled: true',
      '  languageModel:',
      '    provider: openai',
      '    model: gpt-test',
      '  speech:',
      '    provider: openai',
      '    model: tts-test',
      '    options:',
      '      voice: alloy',
      '',
    ].join('\n'),
  );
  assert.equal(ready.availability, 'ready');
  assert.equal(ready.logs.includes(dummyKey), false, 'a dummy key reached the logs');

  const invalid = await buildWithConfig(
    `fluidcast:\n  enabled: true\n  speech:\n    apiKey: ${dummyKey}\n`,
  );
  assert.equal(invalid.availability, 'invalid');
  assert.match(invalid.logs, /fluidcast config invalid/);
  assert.equal(invalid.logs.includes(dummyKey), false, 'a dummy key reached the logs');
});

// The config schema leaves a model's `options` open, so decoding an example does not prove it works.
test('every Fluidcast example in the isagi-docs skill makes voice mode ready', async () => {
  const guide = isagiDocsContentSources.get('config-fluidcast.md') ?? '';
  const examples = [...guide.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map((match) => match[1]!);
  assert.ok(examples.length > 0, 'expected YAML examples in the Fluidcast guide');
  for (const example of examples) {
    const { availability, logs } = await buildWithConfig(example, {
      ANTHROPIC_API_KEY: dummyKey,
      OPENAI_API_KEY: dummyKey,
    });
    assert.equal(availability, 'ready', `${example}\n${logs}`);
  }
});
