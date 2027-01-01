import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import type { TerminalAttachmentSnapshot } from './controller.js';
import {
  beginRejoinRun,
  lostIncarnation,
  nextRejoinDelay,
  REJOIN_WINDOW_MS,
  type RejoinRun,
} from './rejoin.js';

const sealed = (
  overrides: Partial<
    Pick<TerminalAttachmentSnapshot, 'phase' | 'sealReason' | 'notice' | 'processIncarnation'>
  > = {},
) => ({
  phase: 'sealed' as const,
  sealReason: 'disconnected' as const,
  notice: null,
  processIncarnation: 'pty:1',
  ...overrides,
});

describe('which ended terminals rejoin by themselves', () => {
  it('goes back to the process whose connection dropped or failed', () => {
    assert.equal(lostIncarnation(sealed(), 'pty:1', null), 'pty:1');
    assert.equal(
      lostIncarnation(
        sealed({ sealReason: 'errored', notice: { kind: 'transport' } }),
        'pty:1',
        null,
      ),
      'pty:1',
    );
  });

  it('leaves every other end to its prompt', () => {
    for (const sealReason of ['moved', 'superseded', 'exited'] as const)
      assert.equal(lostIncarnation(sealed({ sealReason }), 'pty:1', null), null, sealReason);
    assert.equal(
      lostIncarnation(
        sealed({
          sealReason: 'errored',
          notice: { kind: 'protocol', code: 'attach_failed' } as never,
        }),
        'pty:1',
        null,
      ),
      null,
      'a protocol error is the runtime speaking, not silence',
    );
    assert.equal(lostIncarnation(sealed(), null, null), null, 'the process is gone');
    assert.equal(lostIncarnation(sealed(), 'pty:2', null), null, 'the process was replaced');
    assert.equal(
      lostIncarnation(sealed({ processIncarnation: null }), 'pty:1', null),
      null,
      'a claim that never streamed has nothing to go back to',
    );
    assert.equal(
      lostIncarnation(sealed({ phase: 'attached', sealReason: null }), 'pty:1', null),
      null,
    );
  });

  it('remembers the process when a rejoin loses its socket before naming one', () => {
    const run = beginRejoinRun(null, 'pty:1', 0);
    assert.equal(lostIncarnation(sealed({ processIncarnation: null }), 'pty:1', run), 'pty:1');
    assert.equal(lostIncarnation(sealed({ processIncarnation: null }), 'pty:2', run), null);
  });
});

describe('the rejoin schedule', () => {
  const claimTimes = (run: RejoinRun) => {
    const times: number[] = [];
    let now = run.startedAt;
    for (;;) {
      const delay = nextRejoinDelay(run, now);
      if (delay === null) return times;
      now += delay;
      times.push(now - run.startedAt);
      run.attempts += 1;
    }
  };

  it('claims at once, again almost at once, and outlasts the release of a vanished client', () => {
    const times = claimTimes(beginRejoinRun(null, 'pty:1', 1_000));
    assert.deepEqual(times.slice(0, 2), [0, 300]);
    const last = times.at(-1)!;
    assert.ok(last > 20_000 && last <= REJOIN_WINDOW_MS, `last claim at ${last}`);
  });

  it('starts nothing once the window has passed, however few claims were made', () => {
    const run = beginRejoinRun(null, 'pty:1', 0);
    run.attempts = 1;
    assert.equal(nextRejoinDelay(run, REJOIN_WINDOW_MS), null);
  });

  it('continues the run when the connection flaps, and starts over once it held', () => {
    const run = beginRejoinRun(null, 'pty:1', 0);
    run.attempts = 3;
    assert.equal(beginRejoinRun(run, 'pty:1', 5_000), run, 'never got back');
    run.rejoinedAt = 6_000;
    assert.equal(beginRejoinRun(run, 'pty:1', 7_000), run, 'dropped again at once');
    assert.equal(beginRejoinRun(run, 'pty:1', 60_000).attempts, 0);
    assert.equal(beginRejoinRun(run, 'pty:2', 7_000).attempts, 0, 'another process');
  });
});
