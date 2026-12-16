import assert from 'node:assert/strict';
import { describe, test } from 'node:test';

import { createEffortCycler } from './useEffortCycling.js';

interface Deferred {
  readonly effort: string;
  readonly resolve: (ok: boolean) => void;
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

function makeFakeSender() {
  const sent: string[] = [];
  const pending: Deferred[] = [];
  const send = (effort: string): Promise<boolean> => {
    sent.push(effort);
    return new Promise<boolean>((resolve) => {
      pending.push({ effort, resolve });
    });
  };
  return { sent, pending, send };
}

describe('createEffortCycler', () => {
  const efforts = ['low', 'medium', 'high'] as const;

  test('two presses while the first PATCH is in flight step from pending intent in order', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts, effort: 'medium' });

    cycler.cycle(1);
    cycler.cycle(1);

    assert.deepEqual(fake.sent, ['high']);
    assert.equal(fake.pending.length, 1);

    cycler.sync({ efforts, effort: 'high' });
    fake.pending.shift()!.resolve(true);
    await flush();

    assert.deepEqual(fake.sent, ['high', 'low']);
    assert.equal(fake.pending.length, 1);

    cycler.sync({ efforts, effort: 'low' });
    fake.pending.shift()!.resolve(true);
    await flush();

    assert.equal(fake.pending.length, 0);
  });

  test('coalesces multiple intermediate presses while a PATCH is in flight', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts: ['low', 'medium', 'high', 'max'], effort: 'low' });

    // low -> medium (sent), then high, then max while medium is held
    cycler.cycle(1);
    cycler.cycle(1);
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['medium']);

    fake.pending.shift()!.resolve(true);
    await flush();

    // Skips intermediate 'high' and sends only the latest target 'max'.
    assert.deepEqual(fake.sent, ['medium', 'max']);
  });

  test('a failed PATCH clears the pending target so the next press steps from confirmed effort', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts, effort: 'medium' });

    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high']);

    fake.pending.shift()!.resolve(false);
    await flush();

    // Pending target cleared on refusal, so pressing Up again retries 'high' from 'medium'.
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high', 'high']);
  });

  test('reset during flight cancels queued drain work and lets a new cycle start immediately', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts, effort: 'medium' });

    cycler.cycle(1);
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high']);

    // Model or manual pick resets while 'high' is still in flight.
    cycler.reset();
    cycler.sync({ efforts: ['low', 'high'], effort: 'low' });

    // Resolving the stale 'high' PATCH must not drain the pre-reset queued 'low'.
    fake.pending.shift()!.resolve(true);
    await flush();
    assert.deepEqual(fake.sent, ['high']);

    // New press starts immediately from the new confirmed effort.
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high', 'high']);
  });

  test('when PATCH resolves before SettingsChanged, any subsequent SettingsChanged reconciles the base', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts, effort: 'medium' });

    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high']);

    // PATCH response arrives before SettingsChanged; pending stays 'high'.
    fake.pending.shift()!.resolve(true);
    await flush();

    // Runtime settles on 'low' (different from requested 'high'); base must reconcile to 'low'.
    cycler.sync({ efforts, effort: 'low' });
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high', 'medium']);
  });

  test('a late echo of the previous target during the next flight does not prematurely clear pending', async () => {
    const fake = makeFakeSender();
    const cycler = createEffortCycler(fake.send);
    cycler.sync({ efforts, effort: 'medium' });

    // Burst: medium -> high (in flight), then low queued.
    cycler.cycle(1);
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high']);

    // High response arrives before High's SettingsChanged echo; drain starts sending Low.
    fake.pending.shift()!.resolve(true);
    await flush();
    assert.deepEqual(fake.sent, ['high', 'low']);

    // High's late echo arrives during Low's flight, then Low's response arrives before Low's echo.
    cycler.sync({ efforts, effort: 'high' });
    fake.pending.shift()!.resolve(true);
    await flush();

    // Pending stays 'low' until Low's echo arrives, so a press steps from 'low' -> 'medium'.
    cycler.cycle(1);
    assert.deepEqual(fake.sent, ['high', 'low', 'medium']);
  });
});
