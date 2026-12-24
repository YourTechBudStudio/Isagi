import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { renderToStaticMarkup } from 'react-dom/server';

import type {
  CompactionEntryWire,
  HarnessQuotaSnapshot,
  QuotaBucket,
  SessionContextUsageWire,
} from '@isagi/shared/contracts';

import { formatQuotaMoment } from '../../copy/quotas.js';
import type { CompactionRun } from '../../lib/chat/compaction-run.js';
import { compactionAnnouncement } from '../../lib/chat/compaction.js';
import { usageSnapshot } from '../../lib/chat/snapshots.js';
import { quotaView } from '../../lib/quotas/queries.js';
import { CommandPeek, type PeekContent, type PeekUsage } from './CommandPeek.js';
import { CompactionSeam } from './CompactionSeam.js';
import { SnapshotCard } from './SnapshotCard.js';

const NOW = Date.parse('2026-12-01T10:00:00.000Z');
const HOUR = 3_600_000;

const context: SessionContextUsageWire = {
  usedTokens: 184_000,
  estimated: false,
  maxTokens: 200_000,
  percentage: 92,
  groups: {
    estimated: true,
    items: [
      { kind: 'fixed', tokens: 41_000 },
      { kind: 'conversation', tokens: 143_000 },
    ],
  },
  autoCompactAtTokens: 170_000,
  mayCompactSooner: false,
  inputTokens: null,
  cachedTokens: null,
  outputTokens: null,
};
const run = (extra: object): CompactionRun =>
  ({
    phase: 'running',
    startedAt: Date.now(),
    trigger: 'manual',
    instructions: null,
    before: { tokens: 184_000, estimated: false, groups: null },
    ...extra,
  }) as CompactionRun;
const entry = (extra: Partial<CompactionEntryWire> = {}): CompactionEntryWire => ({
  _tag: 'compaction',
  parentToolUseId: null,
  id: 'c1',
  trigger: 'manual',
  before: { tokens: 184_000, estimated: false, groups: null },
  after: { tokens: 47_000, estimated: true, groups: null },
  durationMs: 38_000,
  instructions: null,
  completedAt: NOW,
  ...extra,
});

const render = (
  content: PeekContent,
  options: { readonly context?: SessionContextUsageWire | null; readonly covered?: boolean } = {},
) =>
  renderToStaticMarkup(
    <CommandPeek
      content={content}
      covered={options.covered ?? false}
      harness="pi"
      harnessName="Some Harness"
      context={options.context === undefined ? context : options.context}
      onKeep={() => undefined}
    />,
  );
const tiles = (html: string, kind: string) =>
  html.split(`class="ctx-tile" data-kind="${kind}"`).length - 1;
const compactNow = { starting: false, onCompact: () => undefined };

describe('/context', () => {
  test('says what is used, splits it by group and leads with Compact now once 80% is used', () => {
    const html = render({ kind: 'context', compact: compactNow });
    assert.match(html, /184k <span>\(92%\) used<\/span>/);
    assert.match(html, /200k window/);
    assert.match(html, /Fixed context<span>≈41k<\/span><span>21%<\/span>/);
    assert.match(html, /class="peek-lead"[^>]*>Compact now/);
    assert.match(html, /class="ctx-tray-mark" title="Auto-compact starts at 85%"/);
    assert.equal(tiles(html, 'fixed') + tiles(html, 'conversation'), 92);
  });

  test('Compact now is quiet with room left or no reading, and absent when it cannot run', () => {
    const roomy = { ...context, usedTokens: 42_000, percentage: 21 };
    const quiet = /class="peek-quiet"[^>]*>Compact now/;
    assert.match(render({ kind: 'context', compact: compactNow }, { context: roomy }), quiet);
    const unknown = render({ kind: 'context', compact: compactNow }, { context: null });
    assert.match(unknown, quiet);
    assert.match(unknown, /Context size isn(?:&#x27;|')t available/);
    assert.doesNotMatch(unknown, /Keep in chat/);
    assert.doesNotMatch(render({ kind: 'context', compact: null }), /Compact now/);
  });

  test('covered, it stays mounted but inert', () => {
    const html = render({ kind: 'context', compact: null }, { covered: true });
    assert.match(html, /class="peek" data-covered="true" inert=""/);
  });
});

describe('/compact', () => {
  test('running: the old size, what happens, and the Esc hint only when it is true', () => {
    const content = { kind: 'compact', run: run({}), entry: null } as const;
    const html = render({ ...content, escInterrupts: true });
    assert.match(html, /184k/);
    assert.match(html, /Compacting the conversation/);
    assert.match(html, /esc to interrupt/);
    assert.doesNotMatch(render({ ...content, escInterrupts: false }), /esc to interrupt/);
  });

  test('from an unknown size: an outlined tray and no number', () => {
    const html = render(
      { kind: 'compact', run: run({ before: null }), entry: null, escInterrupts: true },
      { context: null },
    );
    assert.equal(tiles(html, 'unknown'), 100);
    assert.doesNotMatch(html, /peek-big/);
  });

  test('with no window size, the tray says only the tokens it knows', () => {
    const html = render(
      { kind: 'compact', run: run({}), entry: null, escInterrupts: true },
      { context: null },
    );
    assert.match(html, /aria-label="Context window: 184k tokens used"/);
    assert.doesNotMatch(html, /one tile per percent/);
  });

  test('done: what came back; done with no new size: says when it comes', () => {
    const finished = run({ phase: 'finished', entryId: 'c1' });
    const done = render({ kind: 'compact', run: finished, entry: entry(), escInterrupts: false });
    assert.match(done, /≈137k back/);
    assert.match(done, /done in 38s/);
    assert.equal(tiles(done, 'used'), 24);
    const later = render({
      kind: 'compact',
      run: finished,
      entry: entry({ after: null }),
      escInterrupts: false,
    });
    assert.match(later, /Some Harness reports the new size with your next message\./);
    assert.match(later, /before compacting/);
    assert.equal(tiles(later, 'unknown'), 92);
  });

  test('a screen reader hears the start and the result', () => {
    assert.equal(compactionAnnouncement(null, null), '');
    assert.equal(compactionAnnouncement(run({}), null), 'Compacting the conversation.');
    assert.equal(
      compactionAnnouncement(run({ phase: 'finished', entryId: 'c1' }), entry()),
      'Compacted 184k → ≈47k.',
    );
  });
});

describe('seam', () => {
  const seam = (extra: Partial<CompactionEntryWire>, hidden = false, live = true) =>
    renderToStaticMarkup(
      <CompactionSeam entry={entry(extra)} windowTokens={200_000} live={live} hidden={hidden} />,
    );

  test('opens only with both sizes', () => {
    assert.match(seam({}), /<button[^>]*aria-expanded="false"/);
    assert.doesNotMatch(seam({ after: null }), /<button/);
    assert.doesNotMatch(seam({ before: null }), /<button/);
  });

  test('keeps its place while the panel shows the result; only a live one rises', () => {
    assert.match(seam({}, true), /class="seam-wrap" data-hidden="true"/);
    assert.match(seam({}), /class="seam-wrap" data-live="true"/);
    assert.match(seam({}, false, false), /class="seam-wrap"><button/);
  });
});

describe('/usage', () => {
  const bucket = (
    window: QuotaBucket['window'],
    minutes: number | null,
    usedPercent: number,
    hoursLeft: number,
  ): QuotaBucket => ({
    id: window,
    label: window,
    window,
    windowMinutes: minutes,
    usedPercent,
    resetsAt: new Date(NOW + hoursLeft * HOUR).toISOString(),
  });
  const reading = (
    groups: readonly (readonly QuotaBucket[])[],
    extra: Partial<HarnessQuotaSnapshot> = {},
  ) => {
    const at = new Date(NOW).toISOString();
    const view = quotaView(
      'codex',
      {
        harness: 'codex',
        status: 'ok',
        planLabel: 'Pro',
        sourceLabel: 'test',
        groups: groups.map((buckets, index) => ({
          id: `g${index}`,
          label: `Pool ${index}`,
          buckets,
        })),
        fetchedAt: at,
        lastAttemptAt: at,
        consecutiveFailures: 0,
        diagnostic: null,
        ...extra,
      },
      false,
      NOW,
    );
    assert.ok(view.state === 'ok' || view.state === 'stale');
    return view;
  };
  const usage = (input: PeekUsage) =>
    render({ kind: 'usage', usage: input, onRefresh: () => undefined });
  const windowsIn = (html: string) => html.split('class="quota-window"').length - 1;
  const pair = [bucket('5h', 300, 62, 1.8), bucket('weekly', 10_080, 81, 42.47)];

  test('lays out the windows that arrive: one, two, or four in two pools', () => {
    const one = usage({
      kind: 'quota',
      view: reading([[bucket('monthly', 43_200, 37, 370)]]),
      now: NOW,
    });
    assert.equal(windowsIn(one), 1);
    assert.match(one, /data-single="true"/);
    assert.equal(one.split('class="quota-slot"').length - 1, 30);
    assert.match(one, /Pro plan/);

    const two = usage({ kind: 'quota', view: reading([pair]), now: NOW });
    assert.equal(windowsIn(two), 2);
    assert.doesNotMatch(two, /Pool 0/);

    const four = usage({ kind: 'quota', view: reading([pair, pair]), now: NOW });
    assert.equal(windowsIn(four), 4);
    assert.match(four, /Pool 1 · weekly/);
  });

  test('stale: the age and a refresh, no prediction', () => {
    const view = reading([pair], {
      consecutiveFailures: 4,
      fetchedAt: new Date(NOW - 3 * HOUR).toISOString(),
    });
    const html = usage({ kind: 'quota', view, now: NOW });
    assert.match(html, /Last read 3h ago\. The last 4 probes failed\./);
    assert.match(html, /Refresh/);
    assert.doesNotMatch(html, /quota-sentence/);
  });

  test('no reader: the session, with its cost called an estimate', () => {
    const html = usage({
      kind: 'session',
      costUsd: 1.84,
      tokens: { input: 40_000, cached: 372_000, output: 18_000 },
      cacheHitRate: 0.91,
    });
    assert.match(html, /\$1\.84 this session/);
    assert.match(html, /412k tokens in · 18k out · 91% cached/);
    assert.match(html, /Some Harness doesn&#x27;t report plan limits\. The cost is an estimate/);
    const bare = usage({ kind: 'session', costUsd: null, tokens: null, cacheHitRate: null });
    assert.match(bare, /No usage reported yet\./);
    assert.doesNotMatch(bare, /estimate/);
  });

  test('a kept reading holds its own numbers, tone and sentence', () => {
    const kept = usageSnapshot(reading([pair]), NOW);
    assert.ok(kept !== null && kept.kind === 'usage');
    assert.match(kept.headline, /^weekly runs out around /);
    assert.equal(kept.detail, '/usage · 5h 62% · weekly 81%');
    assert.deepEqual(
      kept.windows.map((window) => [window.displayPercent, window.tone]),
      [
        [62, 'normal'],
        [81, 'caution'],
      ],
    );
    // It is data all the way down: nothing in it can read a clock or a store later.
    assert.deepEqual(JSON.parse(JSON.stringify(kept)), kept);
    const html = renderToStaticMarkup(<SnapshotCard snapshot={kept} reveal={false} />);
    assert.match(html, /as of /);
    assert.equal(html.split('quota-tape is-mini').length - 1, 2);
  });

  test('a kept reading is dated by its probe, not by the click', () => {
    const keptFrom = (hoursAgo: number, at = NOW) => {
      const snapshot = usageSnapshot(
        reading([pair], {
          fetchedAt: new Date(NOW - hoursAgo * HOUR).toISOString(),
          consecutiveFailures: 2,
        }),
        at,
      );
      assert.ok(snapshot !== null && snapshot.kind === 'usage');
      return snapshot;
    };
    const old = keptFrom(30);
    assert.equal(old.at, NOW);
    assert.equal(old.stale, true);
    assert.equal(old.asOf, formatQuotaMoment(NOW - 30 * HOUR, NOW));
    assert.match(old.asOf, /^\w{3} \d\d:\d\d$/);
    const html = renderToStaticMarkup(<SnapshotCard snapshot={old} reveal={false} />);
    assert.ok(html.includes(`as of ${old.asOf}`));
    assert.match(html, /quota-dimmed/);
  });

  test('a kept headline names its window when there are several', () => {
    const headline = (buckets: readonly QuotaBucket[]) =>
      usageSnapshot(reading([buckets]), NOW)?.headline ?? '';
    const usedUp = bucket('5h', 300, 100, 1.8);
    assert.match(headline([usedUp, bucket('weekly', 10_080, 10, 100)]), /^5h: Used up\. Back /);
    assert.match(headline([usedUp]), /^Used up\. Back /);
  });

  test('finished compaction panel agrees with seam when sizes round to the same label (13,200 -> ≈12,800)', () => {
    const sameLabel = entry({
      id: 'cmp-same-label',
      before: { tokens: 13_200, estimated: false, groups: null },
      after: { tokens: 12_800, estimated: true, groups: null },
      durationMs: 2_000,
      completedAt: NOW,
    });
    const html = render({
      kind: 'compact',
      run: run({
        phase: 'finished',
        entryId: sameLabel.id,
        before: sameLabel.before,
      }),
      entry: sameLabel,
      escInterrupts: false,
    });
    assert.match(html, /no smaller/i);
    assert.doesNotMatch(html, /back/i);
  });
});
