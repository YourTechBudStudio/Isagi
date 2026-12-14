import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { HarnessQuotaSnapshot, QuotaGroup } from '@isagi/shared/contracts';

import { formatQuotaAge, formatQuotaReset, quotasCopy } from '../../copy/quotas.js';
import { hottestGroup, quotaTone, quotaView, quotaViews } from './queries.js';

const group = (id: string, short: number, long: number): QuotaGroup => ({
  id,
  label: id,
  buckets: [
    { id: `${id}-5h`, label: '5h', window: '5h', usedPercent: short, resetsAt: null },
    { id: `${id}-7d`, label: '7d', window: '7d', usedPercent: long, resetsAt: null },
  ],
});

const snapshot = (overrides: Partial<HarnessQuotaSnapshot> = {}): HarnessQuotaSnapshot => ({
  harness: 'claude',
  status: 'ok',
  planLabel: 'Max',
  sourceLabel: 'Anthropic OAuth',
  groups: [group('main', 20, 40)],
  fetchedAt: '2026-12-01T00:00:00.000Z',
  lastAttemptAt: '2026-12-01T00:00:00.000Z',
  consecutiveFailures: 0,
  diagnostic: null,
  ...overrides,
});

describe('quotaView', () => {
  test('ok: the hottest group sets the numbers and the tone', () => {
    const view = quotaView(
      'claude',
      snapshot({ groups: [group('a', 10, 20), group('b', 30, 88)] }),
      false,
    );
    assert.equal(view.state, 'ok');
    assert.equal(view.state === 'ok' && view.shortPercent, 30);
    assert.equal(view.state === 'ok' && view.longPercent, 88);
    assert.equal(view.state === 'ok' && view.tone, 'danger');
  });

  test('stale: an earlier good read kept after failed probes', () => {
    assert.equal(quotaView('claude', snapshot({ consecutiveFailures: 2 }), false).state, 'stale');
  });

  test('loading before the first read and during a manual refresh', () => {
    assert.equal(quotaView('claude', undefined, false).state, 'loading');
    assert.equal(quotaView('claude', snapshot(), true).state, 'loading');
    assert.equal(
      quotaView('claude', snapshot({ status: 'error', groups: [] }), true).state,
      'loading',
    );
  });

  test('unavailable and error come from the status', () => {
    assert.equal(
      quotaView('claude', snapshot({ status: 'unavailable', groups: [] }), false).state,
      'unavailable',
    );
    assert.equal(
      quotaView('claude', snapshot({ status: 'error', groups: [] }), false).state,
      'error',
    );
  });
});

test('quotaTone thresholds', () => {
  assert.deepEqual([0, 59, 60, 84, 85, 100].map(quotaTone), [
    'normal',
    'normal',
    'caution',
    'caution',
    'danger',
    'danger',
  ]);
});

test('hottestGroup skips empty groups and keeps the first on a tie', () => {
  const empty: QuotaGroup = { id: 'e', label: 'e', buckets: [] };
  assert.equal(hottestGroup([empty, group('a', 50, 0), group('b', 50, 0)])?.group.id, 'a');
  assert.equal(hottestGroup([empty]), null);
});

test('quotaViews: the runtime names the harnesses, in its order; nothing is named before a read', () => {
  assert.equal(quotaViews(undefined, new Set()), 'loading');
  const views = quotaViews(
    [snapshot({ harness: 'codex' }), snapshot({ harness: 'pi' })],
    new Set(['pi'] as const),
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
  const view = quotaView('antigravity', antigravity, false);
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

  const single = quotaView('claude', snapshot(), false);
  assert.equal(single.state === 'ok' && single.grouped, false);
});
