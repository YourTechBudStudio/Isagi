import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';

import { Deferred, Effect, Queue, Stream } from 'effect';

import { sdkObservations } from '../../observation/sdk-events.js';
import { sanitizeEventForRecording } from '../../observation/sdk-recorder.js';
import type {
  CompactionEntry,
  DriverCapabilities,
  LiveSdkEntry,
  LiveSdkSourceEvent,
  SessionSettings,
} from './contract.js';
import { makeLiveSdkSession } from './live-session.js';
import {
  appendTranscriptMark,
  compactionAnchorKey,
  compactionMarkOf,
  readTranscriptMarks,
  restoreTranscriptMarks,
  rewriteTranscriptMarksAfterRewind,
} from './transcript-markers.js';

const baseCompaction = (overrides: Partial<CompactionEntry> = {}): CompactionEntry => ({
  _tag: 'compaction',
  parentToolUseId: null,
  id: 'cmp-1',
  trigger: null,
  before: null,
  after: null,
  durationMs: null,
  instructions: null,
  completedAt: null,
  ...overrides,
});

const emptySettings: SessionSettings = {
  model: null,
  effort: null,
  options: {},
  effectiveOptions: {},
  pendingOptions: {},
  plan: false,
  pendingPlan: null,
};

const emptyCapabilities: DriverCapabilities = {
  harness: 'claude',
  protocolLabel: 'claude',
  models: [],
  optionGroups: [],
  plan: { supported: false, applies: 'now' },
  rewind: { conversation: false, files: false },
  compact: { supported: true, supportsInstructions: true },
  supportsSteer: false,
  supportsInterrupt: true,
  supportsImages: false,
  updatedAt: new Date(0).toISOString(),
};

describe('compaction saved facts in transcript-markers', () => {
  test('merges saved facts (harness wins, saved fills gaps, exact beats estimate, later supersedes, unknown ignored)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-cmp-marks-'));
    const path = join(dir, 'transcript-markers.jsonl');
    try {
      // Old schema v1 line (promptTag) must still load alongside new compaction lines
      writeFileSync(
        path,
        `${JSON.stringify({
          schemaVersion: 1,
          nativeSessionId: 'sess-1',
          after: { at: 'prompt', text: 'first prompt' },
          mark: { kind: 'promptTag', delivery: 'queue', skippedPrompt: false },
        })}\n`,
        'utf8',
      );

      // Earlier compaction mark
      appendTranscriptMark(path, {
        schemaVersion: 1,
        nativeSessionId: 'sess-1',
        after: compactionAnchorKey('cmp-1'),
        mark: compactionMarkOf(
          baseCompaction({
            id: 'cmp-1',
            trigger: 'manual',
            before: { tokens: 50_000, estimated: false, groups: null },
            after: { tokens: 18_000, estimated: true, groups: null },
            durationMs: 2_400,
            instructions: 'keep codewords',
            completedAt: 1000,
          }),
        ),
      });

      // Later mark for same id supersedes earlier mark (exact after size)
      appendTranscriptMark(path, {
        schemaVersion: 1,
        nativeSessionId: 'sess-1',
        after: compactionAnchorKey('cmp-1'),
        mark: compactionMarkOf(
          baseCompaction({
            id: 'cmp-1',
            trigger: 'manual',
            before: { tokens: 50_000, estimated: false, groups: null },
            after: { tokens: 16_500, estimated: false, groups: null },
            durationMs: 2_400,
            instructions: 'keep codewords',
            completedAt: 1000,
          }),
        ),
      });

      // Unknown id mark must never create an entry
      appendTranscriptMark(path, {
        schemaVersion: 1,
        nativeSessionId: 'sess-1',
        after: compactionAnchorKey('cmp-unknown'),
        mark: compactionMarkOf(baseCompaction({ id: 'cmp-unknown', trigger: 'auto' })),
      });

      const history: LiveSdkEntry[] = [
        { _tag: 'prompt', parentToolUseId: null, text: 'first prompt', isMeta: false },
        baseCompaction({
          id: 'cmp-1',
          // Harness has trigger='auto' (harness wins!), before=52k (harness wins!), after=estimated 19k (saved exact 16.5k beats estimate!)
          trigger: 'auto',
          before: { tokens: 52_000, estimated: false, groups: null },
          after: { tokens: 19_000, estimated: true, groups: null },
          durationMs: null,
          instructions: null,
          completedAt: null,
        }),
      ];

      const lines = readTranscriptMarks(path, 'sess-1');
      const restored = restoreTranscriptMarks(history, lines);

      // No TranscriptMarker created for compaction marks
      assert.deepEqual(restored.markers, []);
      assert.equal(restored.history.length, 2);

      // Old promptTag still restored
      assert.equal(
        restored.history[0]?._tag === 'prompt' ? restored.history[0].delivery : null,
        'queue',
      );

      // Compaction merged correctly
      const cmp = restored.history[1];
      assert.equal(cmp?._tag, 'compaction');
      if (cmp?._tag === 'compaction') {
        assert.equal(cmp.trigger, 'auto'); // harness wins
        assert.deepEqual(cmp.before, { tokens: 52_000, estimated: false, groups: null }); // harness wins
        assert.deepEqual(cmp.after, { tokens: 16_500, estimated: false, groups: null }); // saved exact beats harness estimate
        assert.equal(cmp.durationMs, 2_400); // saved fills gap
        assert.equal(cmp.instructions, 'keep codewords'); // saved fills gap
        assert.equal(cmp.completedAt, 1000); // saved fills gap
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('rewriteTranscriptMarksAfterRewind handles rewind, fork remap, and clear', () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-cmp-rewind-'));
    const path = join(dir, 'transcript-markers.jsonl');
    try {
      appendTranscriptMark(path, {
        schemaVersion: 1,
        nativeSessionId: 'sess-a',
        after: compactionAnchorKey('cmp-1'),
        mark: compactionMarkOf(baseCompaction({ id: 'cmp-1', trigger: 'manual' })),
      });
      appendTranscriptMark(path, {
        schemaVersion: 1,
        nativeSessionId: 'sess-a',
        after: compactionAnchorKey('cmp-2'),
        mark: compactionMarkOf(baseCompaction({ id: 'cmp-2', trigger: 'auto' })),
      });

      // Rewind keeping cmp-1 and dropping cmp-2
      rewriteTranscriptMarksAfterRewind(path, 'sess-a', [baseCompaction({ id: 'cmp-1' })], false);
      const afterRewind = readTranscriptMarks(path, 'sess-a');
      assert.equal(afterRewind.length, 1);
      const keptMark = afterRewind[0]?.mark;
      assert.equal(keptMark?.kind === 'compaction' ? keptMark.compactionId : null, 'cmp-1');

      // Fork to new session id remaps surviving mark
      rewriteTranscriptMarksAfterRewind(
        path,
        'sess-a',
        [baseCompaction({ id: 'cmp-1' })],
        false,
        'sess-b',
      );
      assert.equal(readTranscriptMarks(path, 'sess-a').length, 0);
      assert.equal(readTranscriptMarks(path, 'sess-b').length, 1);

      // Clear drops all marks for the session
      rewriteTranscriptMarksAfterRewind(path, 'sess-b', [], true);
      assert.equal(readTranscriptMarks(path, 'sess-b').length, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('LiveSdkSession persists compaction marks on live Entry and CompactionUpdated and ignores unknown ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'isagi-cmp-live-'));
    const path = join(dir, 'transcript-markers.jsonl');
    try {
      await Effect.runPromise(
        Effect.scoped(
          Effect.gen(function* () {
            const eventQueue = yield* Queue.unbounded<LiveSdkSourceEvent>();
            const connected = yield* Deferred.make<void>();
            const session = yield* makeLiveSdkSession({
              executionId: 'exec-1',
              harness: 'claude',
              transcriptMarksPath: path,
              source: {
                initialSessionId: 'sess-live',
                initialHistory: [],
                initialSpawns: [],
                handshake: Effect.succeed({
                  capabilities: emptyCapabilities,
                  settings: emptySettings,
                  context: null,
                }),
                skillRefresh: 'push',
                discoverSkills: Effect.succeed([]),
                connect: () =>
                  Stream.fromEffect(Deferred.succeed(connected, undefined)).pipe(
                    Stream.flatMap(() => Stream.fromQueue(eventQueue)),
                  ),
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
              },
            });

            yield* Deferred.await(connected);
            const initialEntry = baseCompaction({
              id: 'cmp-live-1',
              trigger: 'manual',
              before: { tokens: 30_000, estimated: false, groups: null },
              after: null,
              completedAt: 2000,
            });
            yield* Queue.offer(eventQueue, { _tag: 'Entry', entry: initialEntry });
            yield* Queue.offer(eventQueue, {
              _tag: 'CompactionUpdated',
              compaction: baseCompaction({ id: 'unknown-id' }),
            });
            const updatedEntry = {
              ...initialEntry,
              after: { tokens: 12_000, estimated: false, groups: null },
            };
            yield* Queue.offer(eventQueue, {
              _tag: 'CompactionUpdated',
              compaction: updatedEntry,
            });
            yield* Queue.offer(eventQueue, { _tag: 'Settled' });

            // Wait briefly for the event consumer fiber to fold the queue.
            for (let i = 0; i < 30; i += 1) {
              const snap = yield* session.snapshot;
              if (!snap.busy && snap.history.length === 1) {
                const entry = snap.history[0];
                if (entry?._tag === 'compaction' && entry.after?.tokens === 12_000) break;
              }
              yield* Effect.sleep('10 millis');
            }

            const snap = yield* session.snapshot;
            assert.equal(snap.history.length, 1);
            assert.equal(snap.markers.length, 0);
            const lines = readFileSync(path, 'utf8').trim().split('\n');
            assert.equal(lines.length, 2);
            const restored = restoreTranscriptMarks(
              [baseCompaction({ id: 'cmp-live-1' })],
              readTranscriptMarks(path, 'sess-live'),
            );
            const restoredEntry = restored.history[0];
            assert.equal(restoredEntry?._tag, 'compaction');
            if (restoredEntry?._tag === 'compaction') {
              assert.deepEqual(restoredEntry.after, {
                tokens: 12_000,
                estimated: false,
                groups: null,
              });
            }
          }),
        ),
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sdk-recorder -> sdk-events real path for compaction', () => {
  test('compaction entry records as status and opens no turn; CompactionUpdated records nothing', () => {
    const compactionEvent = {
      _tag: 'Entry' as const,
      entry: baseCompaction({ id: 'cmp-rec-1', trigger: 'manual' }),
    };
    const recordedCompaction = sanitizeEventForRecording(compactionEvent);
    assert.deepEqual(recordedCompaction, {
      _tag: 'Entry',
      entry: { _tag: 'status', parentToolUseId: null, text: 'Conversation compacted.' },
    });

    assert.equal(
      sanitizeEventForRecording({
        _tag: 'CompactionUpdated',
        compaction: baseCompaction({ id: 'cmp-rec-1' }),
      }),
      null,
    );

    const obs = sdkObservations([
      {
        receivedAt: '2026-12-23T07:00:01.000Z',
        line: {
          _tag: 'Event',
          event: sanitizeEventForRecording({ _tag: 'CompactionState', compacting: true }),
        },
      },
      {
        receivedAt: '2026-12-23T07:00:02.000Z',
        line: {
          _tag: 'Event',
          event: sanitizeEventForRecording({ _tag: 'CompactionState', compacting: false }),
        },
      },
      {
        receivedAt: '2026-12-23T07:00:03.000Z',
        line: { _tag: 'Event', event: recordedCompaction },
      },
      {
        receivedAt: '2026-12-23T07:00:04.000Z',
        line: { _tag: 'Event', event: sanitizeEventForRecording({ _tag: 'Settled' }) },
      },
    ]);
    assert.deepEqual(obs.degraded, []);
    assert.deepEqual(obs.observations, [
      {
        _tag: 'Activity',
        at: '2026-12-23T07:00:01.000Z',
        state: 'working',
        turnStart: 'ineligible',
      },
      { _tag: 'Activity', at: '2026-12-23T07:00:04.000Z', state: 'idle' },
    ]);
  });
});
