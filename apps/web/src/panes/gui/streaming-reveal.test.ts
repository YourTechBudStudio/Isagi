import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { easeExpoOut } from '../../lib/motion.js';
import {
  advanceReveal,
  BASE_STAGGER_MS,
  buildRevealFrame,
  initialRevealState,
  LINE_REVEAL_MS,
  MAX_FINAL_CASCADE_LINES,
  MAX_LAG_LINES,
  mergeLineBands,
  MIN_BUFFER_LINES,
  MIN_STAGGER_MS,
  nextRevealWakeMs,
  resolveCachedBlockRects,
  STALL_FLUSH_MS,
  staggerForBacklog,
  type BlockMeasurementCache,
} from './streaming-reveal.js';

describe('streaming-reveal', () => {
  test('easeExpoOut starts fast, lands softly at 1, and never overshoots', () => {
    assert.equal(easeExpoOut(0), 0);
    assert.equal(easeExpoOut(1), 1);
    const quarter = easeExpoOut(0.25);
    const half = easeExpoOut(0.5);
    const threeQuarters = easeExpoOut(0.75);
    assert.ok(quarter > 0.5, `expected fast start at t=0.25, got ${quarter}`);
    assert.ok(half > quarter && half < 1);
    assert.ok(threeQuarters > half && threeQuarters <= 1);
  });

  test('mergeLineBands merges same-line inline spans and tiles bands without vertical gaps', () => {
    const bands = mergeLineBands(
      [
        { top: 2, bottom: 20 },
        { top: 3, bottom: 19 },
        { top: 24, bottom: 42 },
        { top: 52, bottom: 70 },
      ],
      74,
    );
    assert.equal(bands.length, 3);
    assert.equal(bands[0]!.top, 0);
    assert.equal(bands[0]!.bottom, bands[1]!.top);
    assert.equal(bands[1]!.bottom, bands[2]!.top);
    assert.equal(bands[2]!.bottom, 74);
  });

  test('holds back while streaming until at least MIN_BUFFER_LINES are buffered ahead', () => {
    let state = initialRevealState(0);
    // Fewer than MIN_BUFFER_LINES buffered while streaming and recently grown: holds at 0 started.
    state = advanceReveal(state, { totalLines: MIN_BUFFER_LINES - 1, streaming: true, now: 100 });
    assert.equal(state.lineStarts.length, 0);

    // Once MIN_BUFFER_LINES are buffered, line 0 starts immediately, and line 1 holds (below buffer).
    state = advanceReveal(state, { totalLines: MIN_BUFFER_LINES, streaming: true, now: 120 });
    assert.deepEqual(state.lineStarts, [120]);

    state = advanceReveal(state, {
      totalLines: MIN_BUFFER_LINES,
      streaming: true,
      now: 120 + BASE_STAGGER_MS,
    });
    assert.deepEqual(state.lineStarts, [120]);

    // When another line arrives, line 1 has MIN_BUFFER_LINES buffered ahead and starts on stagger.
    state = advanceReveal(state, {
      totalLines: MIN_BUFFER_LINES + 1,
      streaming: true,
      now: 120 + BASE_STAGGER_MS,
    });
    assert.deepEqual(state.lineStarts, [120, 120 + BASE_STAGGER_MS]);
  });

  test('flushes buffered lines after STALL_FLUSH_MS or immediately upon finalization', () => {
    const base = initialRevealState(100);
    const stalled = advanceReveal(base, {
      totalLines: 2,
      streaming: true,
      now: 100 + STALL_FLUSH_MS,
    });
    assert.deepEqual(stalled.lineStarts, [100 + STALL_FLUSH_MS]);

    // Finalizing releases remaining lines on the steady stagger cadence without waiting for buffer.
    const finalizedStart = advanceReveal(initialRevealState(0), {
      totalLines: 2,
      streaming: false,
      now: 50,
    });
    assert.deepEqual(finalizedStart.lineStarts, [50]);

    const finalizedNext = advanceReveal(finalizedStart, {
      totalLines: 2,
      streaming: false,
      now: 50 + BASE_STAGGER_MS,
    });
    assert.deepEqual(finalizedNext.lineStarts, [50, 50 + BASE_STAGGER_MS]);
  });

  test('starts a newly released line at now after a long buffer pause instead of snapping it in from a past timestamp', () => {
    let state = initialRevealState(0);
    state = advanceReveal(state, { totalLines: MIN_BUFFER_LINES, streaming: true, now: 100 });
    assert.deepEqual(state.lineStarts, [100]);

    // Stream pauses for 1.5s, then 2 more lines arrive. Line 1 must start at `now` (1600), not
    // `100 + BASE_STAGGER_MS` (which would already be finished and pop in without animation).
    state = advanceReveal(state, { totalLines: MIN_BUFFER_LINES + 2, streaming: true, now: 1600 });
    assert.deepEqual(state.lineStarts, [100, 1600]);

    const frame = buildRevealFrame(
      Array.from({ length: MIN_BUFFER_LINES + 2 }, (_, index) => ({
        top: index * 22,
        bottom: (index + 1) * 22,
      })),
      state.lineStarts,
      1600,
    );
    assert.equal(frame.done, false);
    // Line 1 is at 0% progress (mask-position X = 100.00%, fully transparent), ready to sweep left-to-right.
    assert.match(frame.maskPosition, /100\.00% 22px$/);
  });

  test('caps lag on large replies and merges collapsed lines into one GPU mask band', () => {
    const lines = Array.from({ length: 300 }, (_, index) => ({
      top: index * 22,
      bottom: (index + 1) * 22,
    }));

    // While streaming, excess past MAX_LAG_LINES collapses into a single batch start at `now`.
    const streamingState = advanceReveal(initialRevealState(0), {
      totalLines: 300,
      streaming: true,
      now: 100,
    });
    assert.equal(streamingState.lineStarts.length, 300 - MAX_LAG_LINES);
    const streamingFrame = buildRevealFrame(lines, streamingState.lineStarts, 200);
    assert.equal(streamingFrame.maskImage.match(/linear-gradient\(90deg,/g)?.length, 1);

    // Once finalized, excess past MAX_FINAL_CASCADE_LINES collapses into one sweep so drain is bounded.
    const finalizedState = advanceReveal(initialRevealState(0), {
      totalLines: 300,
      streaming: false,
      now: 100,
    });
    assert.equal(finalizedState.lineStarts.length, 300 - MAX_FINAL_CASCADE_LINES);
    const finalizedFrame = buildRevealFrame(lines, finalizedState.lineStarts, 200);
    assert.equal(finalizedFrame.maskImage.match(/linear-gradient\(90deg,/g)?.length, 1);
  });

  test('nextRevealWakeMs pauses when idle and schedules exact wake delays for stall or stagger', () => {
    const idle = { lineStarts: [0], lastGrowthAt: 0 };
    assert.equal(
      nextRevealWakeMs(idle, { totalLines: 1, streaming: true, now: LINE_REVEAL_MS }),
      null,
    );

    // Actively sweeping line keeps rAF running (0ms).
    assert.equal(nextRevealWakeMs(idle, { totalLines: 1, streaming: true, now: 100 }), 0);

    // Waiting for stall flush schedules exact remaining delay instead of spinning 60fps.
    const holding = initialRevealState(200);
    assert.equal(
      nextRevealWakeMs(holding, { totalLines: 2, streaming: true, now: 300 }),
      STALL_FLUSH_MS - 100,
    );
  });

  test('cascades multiple lines simultaneously while each line sweeps across', () => {
    const lines = Array.from({ length: 8 }, (_, index) => ({
      top: index * 22,
      bottom: (index + 1) * 22,
    }));
    let state = initialRevealState(0);
    for (let step = 0; step < 3; step += 1) {
      state = advanceReveal(state, {
        totalLines: lines.length,
        streaming: true,
        now: step * BASE_STAGGER_MS,
      });
    }
    assert.equal(state.lineStarts.length, 3);
    const frame = buildRevealFrame(lines, state.lineStarts, BASE_STAGGER_MS * 2 + 40);
    assert.equal(frame.done, false);
    // All 3 lines are actively sweeping together (3 horizontal feathered gradients).
    assert.equal(frame.maskImage.match(/linear-gradient\(90deg,/g)?.length, 3);
  });

  test('staggerForBacklog keeps calm cadence for normal prose and speeds up smoothly for deep backlogs', () => {
    assert.equal(staggerForBacklog(3), BASE_STAGGER_MS);
    assert.equal(staggerForBacklog(8), BASE_STAGGER_MS);
    assert.ok(staggerForBacklog(16) < BASE_STAGGER_MS && staggerForBacklog(16) > MIN_STAGGER_MS);
    assert.equal(staggerForBacklog(30), MIN_STAGGER_MS);
  });

  test('resolveCachedBlockRects reuses unchanged earlier blocks and invalidates from the first moved or resized block onward', () => {
    const cache: BlockMeasurementCache = { width: -1, height: -1, entries: [] };
    const measured: number[] = [];
    const makeBlock = (index: number, source: string, offsetTop: number, offsetHeight: number) => ({
      source,
      offsetTop,
      offsetHeight,
      measure: () => {
        measured.push(index);
        return [{ top: offsetTop, bottom: offsetTop + offsetHeight }];
      },
    });

    // Initial measurement visits all 3 blocks.
    resolveCachedBlockRects(
      [makeBlock(0, 'a', 0, 20), makeBlock(1, 'b', 30, 20), makeBlock(2, 'c', 60, 20)],
      { width: 600, height: 80 },
      cache,
    );
    assert.deepEqual(measured, [0, 1, 2]);

    // Streaming into only the last block reuses blocks 0 and 1 without re-measuring them.
    measured.length = 0;
    resolveCachedBlockRects(
      [makeBlock(0, 'a', 0, 20), makeBlock(1, 'b', 30, 20), makeBlock(2, 'c more', 60, 40)],
      { width: 600, height: 100 },
      cache,
    );
    assert.deepEqual(measured, [2]);

    // If block 1 grows in place (same width & source, e.g. webfont swap) and pushes block 2 down,
    // block 0 stays cached while blocks 1 and 2 are both re-measured with fresh offsets.
    measured.length = 0;
    const shifted = resolveCachedBlockRects(
      [makeBlock(0, 'a', 0, 20), makeBlock(1, 'b', 30, 50), makeBlock(2, 'c more', 90, 40)],
      { width: 600, height: 130 },
      cache,
    );
    assert.deepEqual(measured, [1, 2]);
    assert.deepEqual(shifted, [
      { top: 0, bottom: 20 },
      { top: 30, bottom: 80 },
      { top: 90, bottom: 130 },
    ]);

    // Container width change invalidates the entire cache.
    measured.length = 0;
    resolveCachedBlockRects(
      [makeBlock(0, 'a', 0, 20), makeBlock(1, 'b', 30, 50), makeBlock(2, 'c more', 90, 40)],
      { width: 480, height: 130 },
      cache,
    );
    assert.deepEqual(measured, [0, 1, 2]);
  });

  test('buildRevealFrame produces one solid layer for finished lines plus per-line sweeping masks', () => {
    const lines = [
      { top: 0, bottom: 22 },
      { top: 22, bottom: 44 },
      { top: 44, bottom: 66 },
    ];
    const hidden = buildRevealFrame(lines, [], 0);
    assert.equal(hidden.hidden, true);
    assert.equal(hidden.revealedHeight, 0);

    // Line 0 finished (started at 0, now = LINE_REVEAL_MS); line 1 mid-sweep (started at BASE_STAGGER_MS).
    const mid = buildRevealFrame(lines, [0, BASE_STAGGER_MS], LINE_REVEAL_MS);
    assert.equal(mid.done, false);
    assert.equal(mid.hidden, false);
    assert.equal(mid.revealedHeight, 44);
    assert.match(mid.maskImage, /^linear-gradient\(#000, #000\), linear-gradient\(90deg,/);
    assert.match(mid.maskPosition, /^0px 0px, \d+\.\d{2}% 22px$/);
    assert.equal(mid.maskSize, '100% 22px, 230% 22px');

    // All three lines finished.
    const done = buildRevealFrame(
      lines,
      [0, BASE_STAGGER_MS, BASE_STAGGER_MS * 2],
      BASE_STAGGER_MS * 2 + LINE_REVEAL_MS,
    );
    assert.equal(done.done, true);
    assert.equal(done.maskImage, '');
  });
});
