import assert from 'node:assert/strict';
import { describe, mock, test, type TestContext } from 'node:test';

import { flush } from '../../state/testing.js';
import { REJOIN_CLAIM_TIMEOUT_MS } from './rejoin.js';
import { startRejoiner } from './rejoiner.js';

const refused = new Error('held');
const gone = new Error('gone');

function rejoining(t: TestContext) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  const claims: PromiseWithResolvers<string>[] = [];
  const attached: string[] = [];
  const failures: unknown[] = [];
  const pane = { owned: true, trying: true };
  const rejoiner = startRejoiner({
    incarnation: 'pty:1',
    previous: null,
    owns: () => pane.owned,
    claim: () => {
      const claim = Promise.withResolvers<string>();
      claims.push(claim);
      return claim.promise;
    },
    attach: (url) => attached.push(url),
    onRefused: (error) => {
      failures.push(error);
      return { gone: error === gone };
    },
    onTrying: (trying) => (pane.trying = trying),
  });
  t.after(() => {
    rejoiner.stop();
    mock.timers.reset();
  });
  const pass = async (ms: number) => {
    mock.timers.tick(ms);
    await flush();
  };
  /** Refuses every claim until the rejoiner gives up. */
  const exhaust = async () => {
    for (let second = 0; second < 60 && pane.trying; second++) {
      claims.at(-1)?.reject(refused);
      await flush();
      await pass(1_000);
    }
    assert.equal(pane.trying, false);
  };
  return { rejoiner, claims, attached, failures, pane, pass, exhaust };
}

describe('rejoining a process', () => {
  test('claims at once, again after a refusal, and attaches once', async (t) => {
    const { claims, attached, pass } = rejoining(t);
    await pass(0);
    claims[0]!.reject(refused);
    await flush();
    await pass(299);
    assert.equal(claims.length, 1);
    await pass(1);
    claims[1]!.resolve('ws://two');
    await flush();
    assert.deepEqual(attached, ['ws://two']);
    await pass(60_000);
    assert.equal(claims.length, 2);
  });

  test('a claim nobody answers counts as failed, and its late answer is ignored', async (t) => {
    const { claims, attached, failures, pass } = rejoining(t);
    await pass(0);
    await pass(REJOIN_CLAIM_TIMEOUT_MS);
    assert.equal(failures.length, 1);
    claims[0]!.resolve('ws://late');
    await pass(300);
    assert.equal(claims.length, 2);
    assert.deepEqual(attached, []);
  });

  test('a wake during a claim never doubles it, and gives its failure a full new window', async (t) => {
    const { rejoiner, claims, pane, pass } = rejoining(t);
    await pass(0);
    // The phone sleeps on an unanswered claim and returns long after the window closed.
    mock.timers.setTime(120_000);
    rejoiner.wake();
    await flush();
    assert.equal(claims.length, 1);
    await pass(REJOIN_CLAIM_TIMEOUT_MS);
    await pass(0);
    assert.equal(claims.length, 2);
    assert.equal(pane.trying, true);
  });

  test('gives up after its window; a wake starts over', async (t) => {
    const { rejoiner, claims, pane, pass, exhaust } = rejoining(t);
    await pass(0);
    await exhaust();
    const made = claims.length;
    await pass(60_000);
    assert.equal(claims.length, made);
    rejoiner.wake();
    await pass(0);
    assert.equal(claims.length, made + 1);
    assert.equal(pane.trying, true);
  });

  test('a process that is gone ends it at once', async (t) => {
    const { claims, pane, pass } = rejoining(t);
    await pass(0);
    claims[0]!.reject(gone);
    await flush();
    assert.equal(pane.trying, false);
    await pass(60_000);
    assert.equal(claims.length, 1);
  });

  test('Reconnect pressed during a claim owns the pane, whatever the claim answers', async (t) => {
    for (const settle of ['resolve', 'reject'] as const) {
      await t.test(settle, async (inner) => {
        const { claims, attached, failures, pane, pass } = rejoining(inner);
        await pass(0);
        pane.owned = false;
        if (settle === 'resolve') claims[0]!.resolve('ws://one');
        else claims[0]!.reject(refused);
        await pass(60_000);
        assert.deepEqual(attached, []);
        assert.deepEqual(failures, []);
        assert.equal(claims.length, 1);
      });
    }
  });

  test('stopping ignores a claim in flight and any later wake', async (t) => {
    const { rejoiner, claims, attached, pass } = rejoining(t);
    await pass(0);
    rejoiner.stop();
    claims[0]!.resolve('ws://one');
    await flush();
    rejoiner.wake();
    await pass(60_000);
    assert.deepEqual(attached, []);
    assert.equal(claims.length, 1);
  });
});
