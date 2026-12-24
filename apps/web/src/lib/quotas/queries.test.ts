import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { HarnessQuotaSnapshot, QuotaGroup } from '@isagi/shared/contracts';

import { formatQuotaAge, formatQuotaReset, quotasCopy } from '../../copy/quotas.js';
import { hottestGroup, quotaView, quotaViews, type QuotaReadingView } from './queries.js';

const FETCHED_AT = '2026-12-01T10:00:00.000Z';
const NOW = Date.parse(FETCHED_AT);

const group = (id: string, short: number, long: number): QuotaGroup => ({
  id,
  label: id,
  buckets: [
    {
      id: `${id}-5h`,
      label: '5-hour',
      window: '5h',
      windowMinutes: 300,
      usedPercent: short,
      resetsAt: null,
    },
    {
      id: `${id}-weekly`,
      label: 'Weekly',
      window: 'weekly',
      windowMinutes: 10_080,
      usedPercent: long,
      resetsAt: null,
    },
  ],
});

const snapshot = (overrides: Partial<HarnessQuotaSnapshot> = {}): HarnessQuotaSnapshot => ({
  harness: 'claude',
  status: 'ok',
  planLabel: 'Max',
  sourceLabel: 'Anthropic OAuth',
  groups: [group('main', 20, 40)],
  fetchedAt: FETCHED_AT,
  lastAttemptAt: FETCHED_AT,
  consecutiveFailures: 0,
  diagnostic: null,
  ...overrides,
});

const percents = (view: QuotaReadingView) =>
  view.pill.windows.map((window) => window.displayPercent);

describe('quotaView', () => {
  test('ok: the hottest group sets the numbers and the tone', () => {
    const view = quotaView(
      'claude',
      snapshot({ groups: [group('a', 10, 20), group('b', 30, 100)] }),
      false,
      NOW,
    );
    assert.equal(view.state, 'ok');
    assert.deepEqual(view.state === 'ok' && percents(view), [30, 100]);
    assert.equal(view.state === 'ok' && view.tone, 'danger');
  });

  test('stale: an earlier good read kept after failed probes', () => {
    assert.equal(
      quotaView('claude', snapshot({ consecutiveFailures: 2 }), false, NOW).state,
      'stale',
    );
  });

  test('loading before the first read and during a manual refresh', () => {
    assert.equal(quotaView('claude', undefined, false, NOW).state, 'loading');
    assert.equal(quotaView('claude', snapshot(), true, NOW).state, 'loading');
    assert.equal(
      quotaView('claude', snapshot({ status: 'error', groups: [] }), true, NOW).state,
      'loading',
    );
  });

  test('unavailable and error come from the status', () => {
    assert.equal(
      quotaView('claude', snapshot({ status: 'unavailable', groups: [] }), false, NOW).state,
      'unavailable',
    );
    assert.equal(
      quotaView('claude', snapshot({ status: 'error', groups: [] }), false, NOW).state,
      'error',
    );
  });
});

test('hottestGroup ranks by pace tone first, then percent used, keeping the first on a tie', () => {
  const empty: QuotaGroup = { id: 'e', label: 'e', buckets: [] };
  assert.equal(
    hottestGroup([empty, group('a', 50, 0), group('b', 50, 0)], FETCHED_AT, NOW)?.group.id,
    'a',
  );
  assert.equal(hottestGroup([empty], FETCHED_AT, NOW), null);

  // Group A has higher raw percent (80%, on pace → normal); Group B has lower percent (40%)
  // but 20% elapsed → projected 200% → caution, so Group B wins!
  const calmHigh: QuotaGroup = {
    id: 'calm_high',
    label: 'Calm High',
    buckets: [
      {
        id: 'calm-5h',
        label: '5-hour',
        window: '5h',
        windowMinutes: 300,
        usedPercent: 80,
        resetsAt: '2026-12-01T10:30:00.000Z', // 90% elapsed → projected 89% (normal)
      },
    ],
  };
  const hotLow: QuotaGroup = {
    id: 'hot_low',
    label: 'Hot Low',
    buckets: [
      {
        id: 'hot-5h',
        label: '5-hour',
        window: '5h',
        windowMinutes: 300,
        usedPercent: 40,
        resetsAt: '2026-12-01T14:00:00.000Z', // 20% elapsed → projected 200% (caution)
      },
    ],
  };
  const winner = hottestGroup([calmHigh, hotLow], FETCHED_AT, NOW);
  assert.equal(winner?.group.id, 'hot_low');
  assert.equal(winner?.tone, 'caution');
});

test('quotaViews: the runtime names the harnesses, in its order; nothing is named before a read', () => {
  assert.equal(quotaViews(undefined, new Set(), NOW), 'loading');
  const views = quotaViews(
    [snapshot({ harness: 'codex' }), snapshot({ harness: 'pi' })],
    new Set(['pi'] as const),
    NOW,
  );
  assert.ok(views !== 'loading');
  assert.deepEqual(
    views.map((view) => [view.harness, view.state]),
    [
      ['codex', 'ok'],
      ['pi', 'loading'],
    ],
  );
});

test('quota copy formats age and reset', () => {
  assert.equal(formatQuotaAge(30_000), '<1m');
  assert.equal(formatQuotaAge(14 * 60_000), '14m');
  assert.equal(formatQuotaAge(3 * 3_600_000), '3h');
  const now = Date.parse('2026-12-01T00:00:00.000Z');
  assert.equal(formatQuotaReset('2026-12-01T02:14:00.000Z', now), 'resets in 2h 14m');
  assert.equal(formatQuotaReset(null, now), null);
});

test('Antigravity: the pill names the pool and windows its numbers come from, and known pools get their names', () => {
  const antigravity = snapshot({
    harness: 'antigravity',
    groups: [
      { ...group('gemini', 1, 16), label: 'Gemini Models' },
      { ...group('claude_gpt', 0, 29), label: 'Claude and GPT models' },
    ],
  });
  const view = quotaView('antigravity', antigravity, false, NOW);
  assert.ok(view.state === 'ok');
  assert.equal(view.pill.group.id, 'claude_gpt');
  assert.deepEqual(percents(view), [0, 29]);
  assert.deepEqual(
    view.groups.map((item) => item.label),
    ['Gemini Models', 'Claude & GPT Models'],
  );
  assert.equal(
    quotasCopy.pillTitle('antigravity', view.pill.group.label, [
      { label: '5-hour', percent: 0 },
      { label: 'Weekly', percent: 29 },
    ]),
    'Antigravity account quotas · Claude & GPT Models · 5-hour 0% · Weekly 29%',
  );

  assert.equal(
    quotasCopy.groupLabel({ id: 'claude_gpt', label: 'Claude and GPT models' }),
    'Claude & GPT Models',
  );
  assert.equal(quotasCopy.groupLabel({ id: 'gemini', label: 'Gemini Models' }), 'Gemini Models');
  assert.equal(quotasCopy.groupLabel({ id: 'other', label: 'Other pool' }), 'Other pool');

  const single = quotaView('claude', snapshot(), false, NOW);
  assert.equal(single.state === 'ok' && single.pill.group.label, null);
});

test('a 30-day-only account shows its one window under its own name', () => {
  const monthlyOnly = snapshot({
    harness: 'codex',
    groups: [
      {
        id: 'default',
        label: 'Codex',
        buckets: [
          {
            id: 'monthly',
            label: '30-day',
            window: 'monthly',
            windowMinutes: 43_200,
            usedPercent: 42,
            resetsAt: '2026-05-15T00:00:00Z',
          },
        ],
      },
    ],
  });
  const view = quotaView('codex', monthlyOnly, false, NOW);
  assert.equal(view.state, 'ok');
  assert.ok(view.state === 'ok');
  assert.deepEqual(
    view.pill.windows.map((window) => [window.label, window.displayPercent, window.slots?.length]),
    [['30-day', 42, 30]],
  );
});
