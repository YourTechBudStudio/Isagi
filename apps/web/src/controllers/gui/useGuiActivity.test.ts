import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import type { SpawnRecordWire } from '@isagi/shared/contracts';

import {
  isOverviewOpen,
  nextOverviewPreferenceOnSidebarOpen,
  nextOverviewPreferenceOnToggle,
  resolveSidebarTarget,
  type OverviewPreference,
} from './useGuiActivity.js';

const spawn = (overrides: Partial<SpawnRecordWire> = {}): SpawnRecordWire => ({
  id: 'sub-1',
  kind: 'subagent',
  title: 'Audit drivers',
  subtitle: 'Explore',
  status: 'running',
  parentToolUseId: null,
  startedAt: 0,
  endedAt: null,
  canReply: false,
  canStop: false,
  ...overrides,
});

describe('resolveSidebarTarget', () => {
  const spawns: readonly SpawnRecordWire[] = [
    spawn({ id: 'sub-1', kind: 'subagent', title: 'Researcher' }),
    spawn({ id: 'sh-1', kind: 'shell', title: 'Dev server', command: 'pnpm dev' }),
    spawn({ id: 'wf-1', kind: 'workflow', title: 'Verification' }),
  ];

  test('resolves subagent, shell, and workflow spawns into flat SidebarTarget variants', () => {
    const subagent = resolveSidebarTarget(spawns, 'sub-1');
    assert.deepEqual(subagent, { kind: 'subagent', spawn: spawns[0] });

    const shell = resolveSidebarTarget(spawns, 'sh-1');
    assert.deepEqual(shell, { kind: 'shell', spawn: spawns[1] });

    const workflow = resolveSidebarTarget(spawns, 'wf-1');
    assert.deepEqual(workflow, { kind: 'workflow', spawn: spawns[2] });
  });

  test('returns null when closed or when the active id is missing from spawns', () => {
    assert.equal(resolveSidebarTarget(spawns, null), null);
    assert.equal(resolveSidebarTarget(spawns, 'unknown-id'), null);
  });

  test('switches cleanly between spawn kinds and clears when spawns reset', () => {
    let activeId: string | null = 'sub-1';
    assert.equal(resolveSidebarTarget(spawns, activeId)?.kind, 'subagent');

    activeId = 'sh-1';
    assert.equal(resolveSidebarTarget(spawns, activeId)?.kind, 'shell');

    activeId = 'wf-1';
    assert.equal(resolveSidebarTarget(spawns, activeId)?.kind, 'workflow');

    // Resetting spawns (e.g. /new) resolves activeTarget to null even before activeId is cleared.
    assert.equal(resolveSidebarTarget([], activeId), null);

    activeId = null;
    assert.equal(resolveSidebarTarget(spawns, activeId), null);
  });
});

describe('Overview and sidebar interaction', () => {
  const spawns: readonly SpawnRecordWire[] = [
    spawn({ id: 'sub-1', kind: 'subagent' }),
    spawn({ id: 'sh-1', kind: 'shell' }),
  ];

  test('auto-opens Overview in wide panes when no target is active and hides it when a target opens', () => {
    let preference: OverviewPreference = 'auto';
    let activeId: string | null = null;

    const overviewOpen = (currentSpawns: readonly SpawnRecordWire[], overviewFits: boolean) =>
      isOverviewOpen(
        preference,
        overviewFits,
        resolveSidebarTarget(currentSpawns, activeId) !== null,
      );

    assert.equal(overviewOpen(spawns, true), true);
    assert.equal(overviewOpen(spawns, false), false);

    // Opening a spawn closes Overview in auto mode.
    activeId = 'sub-1';
    preference = nextOverviewPreferenceOnSidebarOpen(preference);
    assert.equal(overviewOpen(spawns, true), false);

    // Closing the sidebar restores Overview in wide panes.
    activeId = null;
    assert.equal(overviewOpen(spawns, true), true);
  });

  test('clearing spawns while a spawn was active restores auto-open Overview behavior', () => {
    const preference: OverviewPreference = 'auto';
    const staleActiveId = 'sub-1';

    // While the spawn exists, the sidebar is open so Overview stays hidden.
    assert.equal(
      isOverviewOpen(preference, true, resolveSidebarTarget(spawns, staleActiveId) !== null),
      false,
    );

    // Once spawns clears (e.g. /new), activeTarget becomes null so Overview opens again in auto mode.
    assert.equal(
      isOverviewOpen(preference, true, resolveSidebarTarget([], staleActiveId) !== null),
      true,
    );
  });

  test('manual Overview open collapses back to auto when a sidebar target opens', () => {
    let preference: OverviewPreference = 'auto';
    let activeId: string | null = 'sub-1';

    // Manually open Overview while the sidebar is open.
    preference = nextOverviewPreferenceOnToggle(true, true, true);
    assert.equal(preference, 'open');
    assert.equal(isOverviewOpen(preference, true, true), true);

    // Switching to another spawn resets the manual 'open' override back to 'auto'.
    activeId = 'sh-1';
    preference = nextOverviewPreferenceOnSidebarOpen(preference);
    assert.equal(preference, 'auto');
    assert.equal(
      isOverviewOpen(preference, true, resolveSidebarTarget(spawns, activeId) !== null),
      false,
    );
  });

  test('manual Overview close in wide panes persists across opening and closing the sidebar', () => {
    let preference: OverviewPreference = nextOverviewPreferenceOnToggle(false, true, false);
    assert.equal(preference, 'closed');
    assert.equal(isOverviewOpen(preference, true, false), false);

    preference = nextOverviewPreferenceOnSidebarOpen(preference);
    assert.equal(preference, 'closed');
    assert.equal(isOverviewOpen(preference, true, true), false);
    assert.equal(isOverviewOpen(preference, true, false), false);
  });
});
