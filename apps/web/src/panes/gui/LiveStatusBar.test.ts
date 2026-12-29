import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { ComposerStatus } from '../../lib/chat/transcript.js';
import {
  TOOL_MIN_HOLD_MS,
  TOOL_SHOW_DELAY_MS,
  VERB_ROTATE_MS,
  initialLiveStatusDisplay,
  reconcileLiveStatusDisplay,
  thinkingVerbIndex,
} from './live-status-model.js';

const thinking = (since: number | null = 1000): ComposerStatus => ({
  kind: 'thinking',
  since,
});

const tool = (
  toolUseId: string,
  summary: string,
  opts: { since?: number | null; toolStartedAt?: number | null } = {},
): ComposerStatus => ({
  kind: 'tool',
  toolUseId,
  summary,
  category: 'cmd',
  since: opts.since ?? 1000,
  toolStartedAt: opts.toolStartedAt ?? null,
});

describe('LiveStatusBar hysteresis', () => {
  test('fast tool completing before TOOL_SHOW_DELAY_MS never flashes in the status bar', () => {
    const t0 = 10_000;
    const s0 = initialLiveStatusDisplay(thinking(t0), t0);
    assert.equal(s0.shown?.kind, 'thinking');

    const fastTool = tool('t1', 'git status', { since: t0, toolStartedAt: t0 + 100 });
    const s1 = reconcileLiveStatusDisplay(s0, fastTool, t0 + 100);
    assert.equal(s1.shown?.kind, 'thinking');
    assert.equal(s1.nextCheckAt, t0 + 100 + TOOL_SHOW_DELAY_MS);

    // Finishes 150ms later: stays on thinking and clears the pending timer.
    const s2 = reconcileLiveStatusDisplay(s1, thinking(t0), t0 + 250);
    assert.equal(s2.shown?.kind, 'thinking');
    assert.equal(s2.pendingTool, null);
    assert.equal(s2.nextCheckAt, null);
  });

  test('tool running past TOOL_SHOW_DELAY_MS promotes, updates in place, and holds for TOOL_MIN_HOLD_MS', () => {
    const t0 = 10_000;
    const s0 = initialLiveStatusDisplay(thinking(t0), t0);
    const slowTool = tool('t1', 'pnpm test', { since: t0, toolStartedAt: t0 });

    const pending = reconcileLiveStatusDisplay(s0, slowTool, t0);
    assert.equal(pending.shown?.kind, 'thinking');

    // Promotes once local dwell reaches TOOL_SHOW_DELAY_MS.
    const promoteAt = t0 + TOOL_SHOW_DELAY_MS;
    const promoted = reconcileLiveStatusDisplay(pending, slowTool, promoteAt);
    assert.equal(promoted.shown?.kind, 'tool');
    assert.equal(promoted.shown.summary, 'pnpm test');
    assert.equal(promoted.toolShownAt, promoteAt);
    assert.equal(promoted.nextCheckAt, null);

    // Refined summary for the same tool updates in place without resetting toolShownAt.
    const refined = reconcileLiveStatusDisplay(
      promoted,
      tool('t1', 'pnpm test --filter web', { since: t0, toolStartedAt: t0 }),
      promoteAt + 80,
    );
    assert.equal(refined.shown?.kind, 'tool');
    assert.equal(refined.shown.summary, 'pnpm test --filter web');
    assert.equal(refined.toolShownAt, promoteAt);

    // Tool finishes 100ms after being shown: held until TOOL_MIN_HOLD_MS elapses.
    const holding = reconcileLiveStatusDisplay(refined, thinking(t0), promoteAt + 100);
    assert.equal(holding.shown?.kind, 'tool');
    assert.equal(holding.nextCheckAt, promoteAt + TOOL_MIN_HOLD_MS);

    // Once hold expires, reverts cleanly to thinking.
    const reverted = reconcileLiveStatusDisplay(
      holding,
      thinking(t0),
      promoteAt + TOOL_MIN_HOLD_MS,
    );
    assert.equal(reverted.shown?.kind, 'thinking');
    assert.equal(reverted.toolShownAt, null);
    assert.equal(reverted.nextCheckAt, null);
  });

  test('idle, reply, and background transitions apply immediately even during a tool hold', () => {
    const t0 = 10_000;
    const shownTool = reconcileLiveStatusDisplay(
      reconcileLiveStatusDisplay(initialLiveStatusDisplay(thinking(t0), t0), tool('t1', 'ls'), t0),
      tool('t1', 'ls'),
      t0 + TOOL_SHOW_DELAY_MS,
    );
    assert.equal(shownTool.shown?.kind, 'tool');

    const at = t0 + TOOL_SHOW_DELAY_MS + 50;
    const idle = reconcileLiveStatusDisplay(shownTool, null, at);
    assert.equal(idle.shown, null);
    assert.equal(idle.nextCheckAt, null);

    const reply = reconcileLiveStatusDisplay(shownTool, { kind: 'reply', since: t0 }, at);
    assert.equal(reply.shown?.kind, 'reply');
    assert.equal(reply.nextCheckAt, null);

    const bg = reconcileLiveStatusDisplay(
      shownTool,
      {
        kind: 'background',
        title: 'pnpm dev',
        count: 1,
        byKind: { shell: 1, subagent: 0, workflow: 0, other: 0 },
        since: t0,
      },
      at,
    );
    assert.equal(bg.shown?.kind, 'background');
    assert.equal(bg.nextCheckAt, null);
  });

  test('consecutive fast tool after a shown tool respects hold and entry delay', () => {
    const t0 = 10_000;
    const s0 = initialLiveStatusDisplay(thinking(t0), t0);
    const t1 = tool('t1', 'pnpm build', { since: t0 });
    const t2 = tool('t2', 'ls', { since: t0 });

    const shownT1 = reconcileLiveStatusDisplay(
      reconcileLiveStatusDisplay(s0, t1, t0),
      t1,
      t0 + TOOL_SHOW_DELAY_MS,
    );

    // t1 finishes after its hold already elapsed, and fast t2 starts immediately.
    const t2Start = t0 + TOOL_SHOW_DELAY_MS + TOOL_MIN_HOLD_MS + 100;
    const afterT2Start = reconcileLiveStatusDisplay(shownT1, t2, t2Start);
    assert.equal(afterT2Start.shown?.kind, 'thinking');
    assert.equal(afterT2Start.pendingTool?.toolUseId, 't2');
    assert.equal(afterT2Start.nextCheckAt, t2Start + TOOL_SHOW_DELAY_MS);
  });

  test('initial mount shows already-long-running tools immediately and delays brand-new tools', () => {
    const now = 50_000;
    const longRunning = initialLiveStatusDisplay(
      tool('t-old', 'pnpm build', { since: now - 40_000, toolStartedAt: now - 40_000 }),
      now,
    );
    assert.equal(longRunning.shown?.kind, 'tool');
    assert.equal(longRunning.nextCheckAt, null);

    const brandNew = initialLiveStatusDisplay(
      tool('t-new', 'ls', { since: now - 50, toolStartedAt: now - 50 }),
      now,
    );
    assert.equal(brandNew.shown?.kind, 'thinking');
    assert.equal(brandNew.nextCheckAt, now + TOOL_SHOW_DELAY_MS);
  });

  test('same logical status returns the previous state reference to avoid redundant renders', () => {
    const t0 = 10_000;
    const s0 = initialLiveStatusDisplay(thinking(t0), t0);
    const s1 = reconcileLiveStatusDisplay(s0, thinking(t0), t0 + 100);
    assert.equal(s1, s0);
  });
});

describe('thinkingVerbIndex', () => {
  test('holds the initial verb for the full VERB_ROTATE_MS before advancing', () => {
    const since = VERB_ROTATE_MS * 3 + VERB_ROTATE_MS - 100;
    const start = thinkingVerbIndex(since, 0, 0);
    const almostNext = thinkingVerbIndex(since, VERB_ROTATE_MS - 1, 0);
    const next = thinkingVerbIndex(since, VERB_ROTATE_MS, 0);

    assert.equal(almostNext, start);
    assert.notEqual(next, start);
  });

  test('applies compacting status immediately without tool hysteresis', () => {
    const initial = initialLiveStatusDisplay({ kind: 'thinking', since: 1000 }, 1000);
    const next = reconcileLiveStatusDisplay(initial, { kind: 'compacting', since: 2000 }, 2000);
    assert.deepEqual(next.shown, { kind: 'compacting', since: 2000 });
    assert.equal(next.nextCheckAt, null);
  });
});
