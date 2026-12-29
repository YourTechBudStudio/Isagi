import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import type { ToolFault } from '@yourtechbudstudio/fluidcast-harness';
import { Cause, Effect, Fiber, Queue, Stream } from 'effect';

import type { ArtifactDescriptorWire } from '@isagi/shared/contracts';

import type {
  DriverCapabilities,
  LiveSdkObservation,
  LiveSdkSessionSource,
  LiveSdkSourceEvent,
  RewindSourceResult,
  SessionSettings,
} from './contract.js';
import { makeLiveSdkSession } from './live-session.js';
import { readOpenedArtifacts, upsertOpenedArtifact } from './opened-artifacts.js';

const baseCaps: DriverCapabilities = {
  harness: 'claude',
  protocolLabel: 'Test SDK',
  models: [],
  optionGroups: [],
  plan: { supported: true, applies: 'now' },
  rewind: { conversation: true, files: false },
  supportsSteer: false,
  supportsInterrupt: true,
  supportsImages: false,
  updatedAt: new Date(0).toISOString(),
};

const baseSettings: SessionSettings = {
  model: null,
  effort: null,
  options: {},
  effectiveOptions: {},
  pendingOptions: {},
  plan: false,
  pendingPlan: null,
};

const firstArtifact: ArtifactDescriptorWire = {
  key: '/repo/docs/a.md',
  source: 'file',
  format: 'markdown',
  name: 'a.md',
  displayPath: 'docs/a.md',
  location: '/repo/docs/a.md',
};

const secondArtifact: ArtifactDescriptorWire = {
  key: 'https://example.com/report.html',
  source: 'url',
  format: 'html',
  name: 'report.html',
  displayPath: 'example.com/report.html',
  location: 'https://example.com/report.html',
};

function makeTestSource(input: {
  readonly initialSessionId: string | null;
  readonly eventQueue: Queue.Queue<LiveSdkSourceEvent, ToolFault | Cause.Done>;
  readonly onRewind?: () => RewindSourceResult;
}): LiveSdkSessionSource {
  return {
    initialSessionId: input.initialSessionId,
    initialHistory: [],
    initialSpawns: [],
    handshake: Effect.succeed({ capabilities: baseCaps, settings: baseSettings, context: null }),
    skillRefresh: 'pull',
    discoverSkills: Effect.succeed([]),
    connect: () => Stream.fromQueue(input.eventQueue),
    interrupt: Effect.void,
    ready: Effect.void,
    respondToPrompt: () => Effect.void,
    revisePlan: () => Effect.succeed('opened_turn'),
    cancelActivePrompt: () => Effect.void,
    setModel: () => Effect.void,
    setEffort: () => Effect.void,
    setOption: () => Effect.void,
    setPlan: () => Effect.void,
    messageSubagent: () => Effect.void,
    stopSpawn: () => Effect.void,
    stopSwarm: Effect.void,
    readWorkflowAgentTranscript: () => Effect.succeed([]),
    ...(input.onRewind
      ? {
          previewRewind: () =>
            Effect.succeed({
              canRewind: true,
              filesStatus: 'unsupported' as const,
              files: null,
            }),
          rewind: () => Effect.sync(() => input.onRewind!()),
        }
      : {}),
  };
}

test('opened-artifacts store deduplicates in place, ignores client openedAt, isolates by sessionId, and degrades on corrupt/invalid JSON', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-sdk-opened-artifacts-'));
  const path = join(dir, 'opened-artifacts.json');
  try {
    const noop = await Effect.runPromise(
      upsertOpenedArtifact({
        path,
        sessionId: null,
        current: [],
        artifact: firstArtifact,
        now: 1_000,
      }),
    );
    assert.deepEqual(noop, []);
    assert.equal(existsSync(path), false);

    const afterFirst = await Effect.runPromise(
      upsertOpenedArtifact({
        path,
        sessionId: 'native-1',
        current: [],
        artifact: { ...firstArtifact, openedAt: 123 },
        now: 2_000,
      }),
    );
    assert.equal(afterFirst.length, 1);
    assert.equal(afterFirst[0]?.openedAt, 2_000);

    const afterSecond = await Effect.runPromise(
      upsertOpenedArtifact({
        path,
        sessionId: 'native-1',
        current: afterFirst,
        artifact: secondArtifact,
        now: 3_000,
      }),
    );
    assert.equal(afterSecond.length, 2);

    const afterReopen = await Effect.runPromise(
      upsertOpenedArtifact({
        path,
        sessionId: 'native-1',
        current: afterSecond,
        artifact: { ...firstArtifact, displayPath: 'docs/a-updated.md', openedAt: 9_999 },
        now: 4_000,
      }),
    );
    assert.equal(afterReopen.length, 2);
    assert.equal(afterReopen[0]?.key, firstArtifact.key);
    assert.equal(afterReopen[0]?.displayPath, 'docs/a-updated.md');
    assert.equal(afterReopen[0]?.openedAt, 2_000);
    assert.equal(afterReopen[1]?.key, secondArtifact.key);

    assert.equal((await Effect.runPromise(readOpenedArtifacts(path, 'native-1'))).length, 2);
    assert.deepEqual(await Effect.runPromise(readOpenedArtifacts(path, 'native-2')), []);

    writeFileSync(path, '{not-valid-json', 'utf8');
    assert.deepEqual(await Effect.runPromise(readOpenedArtifacts(path, 'native-1')), []);

    writeFileSync(path, JSON.stringify({ schemaVersion: 99, byNativeSessionId: {} }), 'utf8');
    assert.deepEqual(await Effect.runPromise(readOpenedArtifacts(path, 'native-1')), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('LiveSdkSession owns openedArtifacts across no-session, open, /new SessionStarted, /resume, and rewind (fresh + fork)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-live-opened-artifacts-'));
  const openedArtifactsPath = join(dir, 'opened-artifacts.json');
  try {
    // 1. Fresh session with no native session ID yet: openArtifact is a no-op and writes nothing.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-fresh',
            harness: 'claude',
            source: makeTestSource({ initialSessionId: null, eventQueue: queue }),
            openedArtifactsPath,
          });
          assert.deepEqual((yield* session.snapshot).openedArtifacts, []);
          const res = yield* session.openArtifact(firstArtifact);
          assert.deepEqual(res, []);
          assert.equal(existsSync(openedArtifactsPath), false);
        }),
      ),
    );

    // 2. Session with native-1 records artifacts, then switches on /new (SessionStarted native-2).
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-live',
            harness: 'claude',
            source: makeTestSource({ initialSessionId: 'native-1', eventQueue: queue }),
            openedArtifactsPath,
          });

          const observed: LiveSdkObservation[] = [];
          const collector = yield* session.observe.pipe(
            Stream.runForEach((frame) =>
              Effect.sync(() => {
                observed.push(frame);
              }),
            ),
            Effect.forkScoped,
          );

          // Trigger connection by sending or yielding once, then record artifact.
          yield* Effect.yieldNow;
          const afterOpen = yield* session.openArtifact(firstArtifact);
          assert.equal(afterOpen.length, 1);
          assert.equal((yield* session.snapshot).openedArtifacts?.length, 1);

          // Simulate /new (native session changes to native-2).
          yield* session.send({
            id: 'p-1',
            prompt: 'hello',
            modifiers: [],
            delivery: 'send',
          });
          yield* Queue.offer(queue, { _tag: 'SessionStarted', sessionId: 'native-2' });
          yield* Effect.sleep('20 millis');

          assert.deepEqual((yield* session.snapshot).openedArtifacts, []);
          assert(
            observed.some(
              (frame) => frame._tag === 'OpenedArtifactsChanged' && frame.artifacts.length === 0,
            ),
          );

          // Record secondArtifact under native-2, then verify /resume restores native-1.
          yield* session.openArtifact(secondArtifact);
          assert.equal((yield* session.snapshot).openedArtifacts?.[0]?.key, secondArtifact.key);

          yield* Fiber.interrupt(collector);
        }),
      ),
    );

    // 3. /resume into native-1 restores its saved list from disk into the initial snapshot.
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<LiveSdkSourceEvent, ToolFault | Cause.Done>();
          let rewindResult: RewindSourceResult = {
            sessionId: 'native-2',
            history: [],
            spawns: [],
            filesReverted: 0,
          };
          const session = yield* makeLiveSdkSession({
            executionId: 'exec-resumed',
            harness: 'claude',
            source: makeTestSource({
              initialSessionId: 'native-1',
              eventQueue: queue,
              onRewind: () => rewindResult,
            }),
            openedArtifactsPath,
          });

          const resumedSnap = yield* session.snapshot;
          assert.equal(resumedSnap.openedArtifacts?.length, 1);
          assert.equal(resumedSnap.openedArtifacts?.[0]?.key, firstArtifact.key);

          // Wait for initial handshake fiber so rewind capability is loaded.
          yield* Effect.sleep('20 millis');

          // 4. Fork-based rewind switching to native-2 loads native-2's saved artifacts.
          yield* session.rewind({ targetPromptId: 'p-1', revertFiles: false });
          const forkedSnap = yield* session.snapshot;
          assert.equal(forkedSnap.openedArtifacts?.length, 1);
          assert.equal(forkedSnap.openedArtifacts?.[0]?.key, secondArtifact.key);

          // 5. Rewind to fresh conversation (sessionId === null) clears openedArtifacts.
          rewindResult = { sessionId: null, history: [], spawns: [], filesReverted: 0 };
          yield* session.rewind({ targetPromptId: 'p-1', revertFiles: false });
          const freshSnap = yield* session.snapshot;
          assert.deepEqual(freshSnap.openedArtifacts, []);
        }),
      ),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
