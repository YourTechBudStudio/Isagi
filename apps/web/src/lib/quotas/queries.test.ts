import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { HarnessQuotaSnapshot, QuotaGroup } from '@isagi/shared/contracts';

import { formatQuotaAge, formatQuotaReset, quotasCopy } from '../../copy/quotas.js';
import { hottestGroup, quotaView, quotaViews } from './queries.js';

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

describe('quotaView', () => {
  test('ok: the hottest group sets the numbers and the tone', () => {
    const view = quotaView(
      'claude',
      snapshot({ groups: [group('a', 10, 20), group('b', 30, 100)] }),
      false,
      NOW,
    );
    assert.equal(view.state, 'ok');
    assert.equal(view.state === 'ok' && view.shortPercent, 30);
    assert.equal(view.state === 'ok' && view.longPercent, 100);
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
  assert.equal(formatQuotaReset('2026-12-01T02:14:00.000Z', now), 'resets 2h 14m');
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
  assert.equal(view.group.id, 'claude_gpt');
  assert.equal(view.grouped, true);
  assert.deepEqual([view.shortPercent, view.longPercent], [0, 29]);

  const title = quotasCopy.pillTitle('antigravity', {
    group: quotasCopy.groupLabel(view.group),
    shortPercent: view.shortPercent,
    longPercent: view.longPercent,
  });
  assert.match(title, /Claude & GPT Models/);
  assert.ok(title.indexOf('5-hour 0%') < title.indexOf('weekly 29%'), title);

  assert.equal(
    quotasCopy.groupLabel({ id: 'claude_gpt', label: 'Claude and GPT models' }),
    'Claude & GPT Models',
  );
  assert.equal(quotasCopy.groupLabel({ id: 'gemini', label: 'Gemini Models' }), 'Gemini Models');
  assert.equal(quotasCopy.groupLabel({ id: 'other', label: 'Other pool' }), 'Other pool');

  const single = quotaView('claude', snapshot(), false, NOW);
  assert.equal(single.state === 'ok' && single.grouped, false);
});

test('quotaView carries the fallback bucket label for a 30-day-only account instead of calling it 5-hour', () => {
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
  if (view.state === 'ok') {
    assert.equal(view.shortPercent, 42);
    assert.equal(view.shortLabel, '30-day');
    assert.equal(view.longPercent, null);
    const title = quotasCopy.pillTitle('codex', {
      group: view.grouped ? quotasCopy.groupLabel(view.group) : null,
      shortPercent: view.shortPercent,
      shortLabel: view.shortLabel,
      longPercent: view.longPercent,
    });
    assert.match(title, /30-day 42%/);
    assert.doesNotMatch(title, /5-hour/);
  }
});
