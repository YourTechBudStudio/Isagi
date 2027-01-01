// The runtime-events connection as a resource atom: one socket at a time, backoff reconnects,
// the open-time handshake order, and teardown on unmount.
import assert from 'node:assert/strict';
import { mock, test, type TestContext } from 'node:test';

import { Effect } from 'effect';

import type { RuntimeEvent } from '@isagi/shared/contracts';
import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { connectionLostAtom, pageReturnAtom } from '../../state/connection.js';
import { revalidationSignalAtom } from '../../state/policy.js';
import { appRuntime } from '../../state/runtime.js';
import { flush, makeTestRegistry } from '../../state/testing.js';
import { attentionSourcesAtom } from '../attention.js';
import { connectRuntimeEvents, type RuntimeEventsSocket } from '../runtime-events.js';
import { terminalFactsAtom } from '../terminal-presentation/facts.js';
import { runtimeConnectionPhaseAtom } from '../workflow/live.js';

type Listener = (event: { readonly data: unknown }) => void;

class FakeSocket implements RuntimeEventsSocket {
  readyState = 0;
  closed = false;
  readonly sent: unknown[] = [];
  private readonly listeners = new Map<string, Listener[]>();

  constructor(
    readonly url: string,
    private readonly log: string[],
  ) {}

  addEventListener(type: string, listener: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }
  send(data: string) {
    const message = JSON.parse(data) as { readonly type: string };
    this.sent.push(message);
    this.log.push(`send:${message.type}`);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.readyState = 3;
    this.emit('close');
  }
  open() {
    this.readyState = 1;
    this.emit('open');
  }
  message(data: unknown) {
    this.emit('message', { data });
  }
  private emit(type: string, event: { readonly data: unknown } = { data: undefined }) {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function connectionSession(
  t: TestContext,
  options: { readonly urlFails?: () => boolean; readonly probeFails?: boolean } = {},
) {
  mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000 });
  t.after(() => mock.timers.reset());
  const log: string[] = [];
  const sockets: FakeSocket[] = [];
  const registry = makeTestRegistry({
    api: {
      resolveRuntimeEventsWebSocketUrl: () =>
        Effect.suspend(() =>
          options.urlFails?.()
            ? (Effect.fail(new Error('runtime url unavailable')) as never)
            : Effect.succeed('ws://runtime.test/events'),
        ),
      // The auth probe after each close. Its result is ignored; the transport's 401 tap is what
      // signs the page out, so here it only has to be counted and to fail harmlessly.
      fetchAuthSession: () =>
        Effect.suspend(() => {
          log.push('probe');
          return options.probeFails
            ? Effect.fail(
                new RuntimeApiError({
                  endpointId: 'auth.session',
                  apiError: {
                    code: 'auth_required',
                    status: 401,
                    message: 'Sign in to use this runtime.',
                    requestId: 'req-probe',
                  },
                }),
              )
            : Effect.succeed({ credential: 'cookie' as const });
        }),
    },
  });
  t.after(() => registry.dispose());
  registry.get(terminalFactsAtom).subscribe((fact) => log.push(`fact:${fact.type}`));
  // The workflow layer's view of the connection: the phase it records for each (dis)connect.
  t.after(registry.subscribe(runtimeConnectionPhaseAtom, (phase) => log.push(`signal:${phase}`)));
  const connection = appRuntime.atom(
    connectRuntimeEvents((url) => {
      const socket = new FakeSocket(url, log);
      sockets.push(socket);
      return socket;
    }),
  );
  return { registry, connection, log, sockets };
}

const tick = async (ms: number) => {
  await flush();
  mock.timers.tick(ms);
  await flush();
};

test('socket: open, messages, close, 500 ms then 1 s backoff, reset by an open, unmount closes', async (t) => {
  const { registry, connection, sockets, log } = connectionSession(t);
  const unmount = registry.mount(connection);
  await flush();
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]?.url, 'ws://runtime.test/events');

  sockets[0]!.open();
  await flush();
  sockets[0]!.message(JSON.stringify(attentionSnapshot()));
  await flush();
  assert.equal(Object.keys(registry.get(attentionSourcesAtom)).length, 1, 'events are applied');

  sockets[0]!.close();
  await flush();
  assert.deepEqual(log.slice(-2), ['signal:disconnected', 'probe']);
  await tick(499);
  assert.equal(sockets.length, 1);
  await tick(1);
  assert.equal(sockets.length, 2, 'reconnect after 500 ms');

  sockets[1]!.close();
  await tick(999);
  assert.equal(sockets.length, 2);
  await tick(1);
  assert.equal(sockets.length, 3, 'then after 1 s');

  sockets[2]!.open();
  await flush();
  sockets[2]!.close();
  await tick(500);
  assert.equal(sockets.length, 4, 'a successful open resets the backoff');

  unmount();
  await flush();
  assert.equal(sockets[3]!.closed, true, 'unmount closes the live socket');
  await tick(20_000);
  assert.equal(sockets.length, 4, 'and nothing reconnects after it');
});

test('socket: each close runs one auth probe before the backoff, and a refused probe keeps the loop going', async (t) => {
  const { registry, connection, sockets, log } = connectionSession(t, { probeFails: true });
  t.after(registry.mount(connection));
  await flush();
  assert.equal(log.filter((entry) => entry === 'probe').length, 0, 'no probe before a close');

  sockets[0]!.close();
  await flush();
  assert.equal(log.filter((entry) => entry === 'probe').length, 1, 'one probe after the close');
  assert.deepEqual(log.slice(-2), ['signal:disconnected', 'probe'], 'probe follows the disconnect');
  await tick(500);
  assert.equal(sockets.length, 2, 'the refused probe does not end the loop');

  sockets[1]!.close();
  await tick(1_000);
  assert.equal(log.filter((entry) => entry === 'probe').length, 2, 'one probe per close');
  assert.equal(sockets.length, 3);
});

test('socket: on open, the coordinator is told first, then attention, workflow, and the run snapshot', async (t) => {
  const { registry, connection, sockets, log } = connectionSession(t);
  t.after(registry.mount(connection));
  await flush();
  log.length = 0;

  sockets[0]!.open();
  await flush();

  assert.deepEqual(log, [
    'fact:runtime_connected',
    'send:attention_snapshot_requested',
    'signal:connected',
    'send:workflow_run_snapshot_requested',
  ]);
});

test('socket: an undecodable message is logged and the connection keeps going', async (t) => {
  const { registry, connection, sockets, log } = connectionSession(t);
  t.after(registry.mount(connection));
  await flush();
  sockets[0]!.open();
  await flush();
  log.length = 0;

  sockets[0]!.message('{not json');
  sockets[0]!.message(JSON.stringify({ type: 'nobody_knows_this', payload: {} }));
  sockets[0]!.message(JSON.stringify(attentionSnapshot()));
  await flush();

  assert.equal(sockets[0]!.closed, false);
  assert.deepEqual(log, ['fact:runtime_event'], 'only the valid event was applied');
  assert.equal(Object.keys(registry.get(attentionSourcesAtom)).length, 1);
});

test('socket: a throw while applying one event loses that event only; the socket and loop keep going', async (t) => {
  // Effect's default logger writes to `console.log`.
  const logged = t.mock.method(console, 'log', () => {});
  const { registry, connection, sockets } = connectionSession(t);
  t.after(registry.mount(connection));
  // Not a terminal-facts listener: the facts channel isolates its listeners, so this reaches the
  // connection loop the way any other synchronous throw while applying an event (a store
  // listener, an observed read rebuilt by an invalidation) would.
  let throwOnce = true;
  t.after(
    registry.subscribe(attentionSourcesAtom, () => {
      if (!throwOnce) return;
      throwOnce = false;
      throw new Error('attention listener bug');
    }),
  );
  await flush();
  sockets[0]!.open();
  await flush();

  sockets[0]!.message(JSON.stringify(attentionSnapshot()));
  await flush();
  assert.equal(throwOnce, false, 'the listener threw while the event was applied');
  assert.equal(sockets[0]!.closed, false, 'the socket stays open');
  assert.equal(registry.get(connection)._tag, 'Initial', 'the connection loop is still running');

  sockets[0]!.message(JSON.stringify(attentionSnapshot(2)));
  await flush();
  assert.equal(Object.keys(registry.get(attentionSourcesAtom)).length, 2, 'the next event applies');

  sockets[0]!.close();
  await tick(500);
  assert.equal(sockets.length, 2, 'and a close still reconnects');
  assert.ok(
    logged.mock.calls.some((call) =>
      call.arguments.some((argument) =>
        String(argument).includes('[workspace] runtime event handling failed'),
      ),
    ),
    'the failure was logged',
  );
});

test('socket: a runtime URL that cannot be resolved goes to the same backoff', async (t) => {
  let failing = true;
  const { registry, connection, sockets } = connectionSession(t, { urlFails: () => failing });
  t.after(registry.mount(connection));
  await flush();
  assert.equal(sockets.length, 0);

  failing = false;
  await tick(499);
  assert.equal(sockets.length, 0);
  await tick(1);
  assert.equal(sockets.length, 1, 'retried after 500 ms');
});

test('socket: a socket error closes it and reconnects', async (t) => {
  const { registry, connection, sockets } = connectionSession(t);
  t.after(registry.mount(connection));
  await flush();
  sockets[0]!.open();
  await flush();

  (sockets[0] as unknown as { emit: (type: string) => void }).emit('error');
  await tick(500);

  assert.equal(sockets[0]!.closed, true);
  assert.equal(sockets.length, 2);
});

test('socket: the page returning or the network coming back cuts a waiting reconnect short', async (t) => {
  const { registry, connection, sockets } = connectionSession(t);
  t.after(registry.mount(connection));
  await flush();
  for (let attempt = 0; attempt < 4; attempt++) {
    sockets.at(-1)!.close();
    await tick(500 * 2 ** attempt);
  }
  assert.equal(sockets.length, 5);
  sockets[4]!.close();
  await tick(100);
  assert.equal(sockets.length, 5, 'the next attempt is 8 s away');

  registry.update(revalidationSignalAtom, (n) => n + 1);
  await flush();
  assert.equal(sockets.length, 6, 'woken at once');
  sockets[5]!.close();
  await tick(500);
  assert.equal(sockets.length, 7, 'and the backoff starts over');
});

const returnCase = async (t: TestContext) => {
  const session = connectionSession(t);
  const lost: number[] = [];
  session.registry.get(connectionLostAtom).subscribe((loss) => lost.push(loss.openedBefore));
  t.after(session.registry.mount(session.connection));
  await flush();
  session.sockets[0]!.open();
  await flush();
  session.sockets[0]!.sent.length = 0;
  return { ...session, lost };
};

test('return: a socket that answers vouches for every connection', async (t) => {
  const { registry, sockets, lost } = await returnCase(t);
  await tick(60_000);
  registry.set(pageReturnAtom, { leftAt: 1_500, returnedAt: 61_000 });
  await flush();
  assert.deepEqual(sockets[0]!.sent, [{ type: 'attention_snapshot_requested' }]);
  await tick(2_000);
  sockets[0]!.message(JSON.stringify(attentionSnapshot()));
  await tick(10_000);
  assert.deepEqual(lost, []);
  assert.equal(sockets.length, 1);
  assert.equal(sockets[0]!.closed, false);
});

test('return: a socket that does not answer is closed, and everything opened before is lost', async (t) => {
  const { registry, sockets, lost } = await returnCase(t);
  // A dead connection never confirms its close.
  sockets[0]!.close = () => {
    sockets[0]!.closed = true;
  };
  await tick(60_000);
  registry.set(pageReturnAtom, { leftAt: 1_500, returnedAt: 61_000 });
  await tick(2_999);
  assert.deepEqual(lost, []);
  await tick(1);
  assert.deepEqual(lost, [61_000]);
  assert.equal(sockets[0]!.closed, true);
  await tick(500);
  assert.equal(sockets.length, 2, 'the events connection is replaced');
});

/** The events socket closes at 6 s, in an absence that began at 2 s, and is replaced at 6.5 s. */
const replacedCase = async (t: TestContext) => {
  const session = await returnCase(t);
  await tick(5_000);
  session.sockets[0]!.close();
  await tick(500);
  assert.equal(session.sockets.length, 2);
  // A dead connection never confirms its close.
  session.sockets[1]!.close = () => {
    session.sockets[1]!.closed = true;
  };
  return session;
};

test('return: a replaced socket that answers is kept, and vouches only for what came after it', async (t) => {
  const { registry, sockets, lost } = await replacedCase(t);
  sockets[1]!.open();
  await tick(23_500);
  sockets[1]!.sent.length = 0;
  registry.set(pageReturnAtom, { leftAt: 2_000, returnedAt: 30_000 });
  await flush();
  assert.deepEqual(lost, [6_500], 'older connections are lost at once, newer ones left alone');
  assert.deepEqual(sockets[1]!.sent, [{ type: 'attention_snapshot_requested' }]);
  sockets[1]!.message(JSON.stringify(attentionSnapshot()));
  await tick(10_000);
  assert.deepEqual(lost, [6_500]);
  assert.equal(sockets[1]!.closed, false);
  assert.equal(sockets.length, 2);
});

test('return: a replaced socket that is silent is replaced again, and everything is lost', async (t) => {
  const { registry, sockets, lost } = await replacedCase(t);
  sockets[1]!.open();
  await tick(23_500);
  registry.set(pageReturnAtom, { leftAt: 2_000, returnedAt: 30_000 });
  await tick(3_000);
  assert.deepEqual(lost, [6_500, 30_000]);
  assert.equal(sockets[1]!.closed, true);
  await tick(500);
  assert.equal(sockets.length, 3);
});

test('return: a socket stuck connecting is replaced; one that opens in time is kept', async (t) => {
  const { registry, sockets, lost } = await replacedCase(t);
  await tick(23_500);
  registry.set(pageReturnAtom, { leftAt: 2_000, returnedAt: 30_000 });
  await tick(3_000);
  assert.equal(sockets[1]!.closed, true);
  assert.deepEqual(lost, [6_500, 30_000]);
  // It never opened, so the backoff has doubled once.
  await tick(1_000);
  assert.equal(sockets.length, 3);

  registry.set(pageReturnAtom, { leftAt: 35_000, returnedAt: 50_000 });
  await tick(1_000);
  sockets[2]!.open();
  await flush();
  sockets[2]!.message(JSON.stringify(attentionSnapshot()));
  await tick(5_000);
  assert.equal(sockets[2]!.closed, false);
  assert.deepEqual(lost, [6_500, 30_000]);
});

function attentionSnapshot(sourceCount = 1): RuntimeEvent {
  return {
    id: 'evt_attention',
    type: 'attention_snapshot',
    occurredAt: '2026-06-12T00:00:00.000Z',
    payload: {
      sources: Array.from({ length: sourceCount }, (_, index) => ({
        worktreeId: 2,
        surfaceId: 3,
        paneId: 4 + index,
        source: { kind: 'agent_session' as const, id: 1 + index },
        attention: 'working' as const,
      })),
    },
  };
}
