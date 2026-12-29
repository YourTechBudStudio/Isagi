import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { initialSweepTracker, nextSweep, type SweepSample } from './live-sweep.js';

const sample = (overrides: Partial<SweepSample> = {}): SweepSample => ({
  sessionId: 1,
  loaded: true,
  busy: false,
  waiting: false,
  count: 0,
  ...overrides,
});

describe('nextSweep', () => {
  test('historical tool calls on mount or first snapshot set baseline without firing', () => {
    const mounted = initialSweepTracker(sample({ count: 5 }));
    assert.equal(mounted.sweep, 0);
    assert.equal(mounted.baseline, 5);

    const unloaded = initialSweepTracker(sample({ loaded: false, count: 0 }));
    assert.equal(unloaded.baseline, null);
    assert.equal(unloaded.sweep, 0);
    const hydrated = nextSweep(unloaded, sample({ loaded: true, busy: true, count: 4 }));
    assert.equal(hydrated.baseline, 4);
    assert.equal(hydrated.sweep, 0);
  });

  test('fires only when a new tool call starts live while busy and not waiting', () => {
    let state = initialSweepTracker(sample({ busy: true, count: 2 }));
    state = nextSweep(state, sample({ busy: true, count: 3 }));
    assert.equal(state.sweep, 1);
    assert.equal(state.baseline, 3);

    state = nextSweep(state, sample({ busy: true, count: 4 }));
    assert.equal(state.sweep, 2);
  });

  test('going idle or waiting resets sweep and returning to busy does not replay', () => {
    let state = initialSweepTracker(sample({ busy: true, count: 1 }));
    state = nextSweep(state, sample({ busy: true, count: 2 }));
    assert.equal(state.sweep, 1);

    // Waiting on approval cuts off the sweep; approving without a new tool call does not replay.
    state = nextSweep(state, sample({ busy: true, waiting: true, count: 2 }));
    assert.equal(state.sweep, 0);
    state = nextSweep(state, sample({ busy: true, waiting: false, count: 2 }));
    assert.equal(state.sweep, 0);

    // Another tool call fires again, then turn settles and next prompt starts: no replay.
    state = nextSweep(state, sample({ busy: true, count: 3 }));
    assert.equal(state.sweep, 1);
    state = nextSweep(state, sample({ busy: false, count: 3 }));
    assert.equal(state.sweep, 0);
    state = nextSweep(state, sample({ busy: true, count: 3 }));
    assert.equal(state.sweep, 0);
  });

  test('switching sessions or reconnecting while idle updates baseline without firing', () => {
    let state = initialSweepTracker(sample({ sessionId: 1, busy: true, count: 1 }));
    state = nextSweep(state, sample({ sessionId: 1, busy: true, count: 2 }));
    assert.equal(state.sweep, 1);

    // Switching to another session with existing tool calls does not fire.
    state = nextSweep(state, sample({ sessionId: 2, busy: true, count: 9 }));
    assert.equal(state.sweep, 0);
    assert.equal(state.baseline, 9);

    // A count jump while idle (e.g. reconnect snapshot) updates baseline without firing.
    state = nextSweep(state, sample({ sessionId: 2, busy: false, count: 12 }));
    assert.equal(state.sweep, 0);
    assert.equal(state.baseline, 12);
  });
});
