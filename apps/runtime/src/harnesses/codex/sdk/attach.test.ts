import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { Effect, Logger, References } from 'effect';

import { WorkerSetupError } from '../../drivers/sdk/index.js';
import { attachWith } from './attach.js';
import {
  agentMessage,
  fakeServer,
  main,
  reasoning,
  spawn,
  subagentStarted,
  userMessage,
} from './frames-testing.js';
import { emptyCodexSubagentHydration } from './transcript.js';

const run = <A, E>(effect: Effect.Effect<A, E, never>) => Effect.runPromise(effect);

/** A stored-thread server: each thread's turns (as item lists), paged one turn at a time. */
const storedServer = (
  turns: Readonly<Record<string, ReadonlyArray<ReadonlyArray<unknown>>>>,
  extra: (
    method: string,
    params: Readonly<Record<string, unknown>>,
  ) => { result: unknown } | { error: unknown } | undefined = () => undefined,
) =>
  fakeServer(({ method, params }) => {
    const request = params as Readonly<Record<string, unknown>>;
    const answer = extra(method, request);
    if (answer !== undefined) return answer;
    switch (method) {
      case 'initialize':
        return { result: {} };
      case 'thread/read':
        return {
          result: {
            thread: {
              id: request['threadId'],
              cwd: '/recorded',
              model: 'invented-model',
              reasoningEffort: 'high',
            },
          },
        };
      case 'thread/turns/list': {
        const all = turns[request['threadId'] as string];
        if (all === undefined) return { error: { code: -32600, message: 'thread not loaded' } };
        const at = request['cursor'] === undefined ? 0 : Number(request['cursor']);
        return {
          result: {
            data: all
              .slice(at, at + 1)
              .map((items) => ({ id: `turn-${at}`, items, status: 'completed' })),
            nextCursor: at + 1 < all.length ? String(at + 1) : null,
          },
        };
      }
      default:
        return undefined;
    }
  });

describe('attachWith', () => {
  it('reads the recorded directory and every page of history, with subagents nested', () =>
    run(
      Effect.gen(function* () {
        const server = yield* storedServer({
          [main]: [
            [userMessage(null, 'Start.'), spawn('call-a', ['thread-a'])],
            [agentMessage('Done.'), subagentStarted('call-b', 'thread-b')],
          ],
          'thread-a': [[userMessage(null, 'Explore.'), agentMessage('Found.', 'item-a')]],
          'thread-b': [[agentMessage('pong', 'item-b')]],
        });
        const attached = yield* attachWith(server.open)(main);
        assert.equal(attached.cwd, '/recorded');
        assert.equal(attached.effort, 'high');
        assert.deepEqual(
          attached.history.map((entry) => [entry._tag, entry.parentToolUseId]),
          [
            ['prompt', null],
            ['toolCall', null],
            ['text', 'call-a'],
            ['toolResult', null],
            ['text', null],
            ['toolCall', null],
            ['text', 'call-b'],
            ['toolResult', null],
          ],
        );
        assert.deepEqual(
          attached.spawns.map((s) => s.id),
          ['codex:thread-main:turn-0:0', 'codex:thread-main:turn-1:0'],
        );
        assert.equal(attached.hydration.spawnedBy.get('thread-a'), 'call-a');
        assert.equal(attached.hydration.spawnedBy.get('thread-b'), 'call-b');
        assert.equal(
          attached.hydration.spawnByChildThread.get('thread-a')?.id,
          'codex:thread-main:turn-0:0',
        );
        assert.equal(
          attached.hydration.spawnByChildThread.get('thread-b')?.id,
          'codex:thread-main:turn-1:0',
        );
        assert.deepEqual(server.requests('thread/turns/list')[0]?.['params'], {
          threadId: main,
          itemsView: 'full',
          sortDirection: 'asc',
        });
        assert.equal(server.state.released, 1);
      }),
    ));

  it('reads a thread with no turns as empty history', () =>
    run(
      Effect.gen(function* () {
        const server = yield* storedServer({}, (method) =>
          method === 'thread/turns/list'
            ? { error: { code: -32601, message: 'list_turns is not supported yet' } }
            : undefined,
        );
        assert.deepEqual(yield* attachWith(server.open)(main), {
          cwd: '/recorded',
          model: 'invented-model',
          effort: 'high',
          history: [],
          spawns: [],
          hydration: emptyCodexSubagentHydration(),
        });
      }),
    ));

  it('fails with SessionUnreadable on any other failure', () =>
    run(
      Effect.gen(function* () {
        const unknown = yield* storedServer({}, (method) =>
          method === 'thread/read'
            ? { error: { code: -32600, message: 'thread not loaded: x' } }
            : undefined,
        );
        assert.deepEqual(
          yield* Effect.flip(attachWith(unknown.open)('x')),
          new WorkerSetupError({ sessionId: 'x', reason: 'SessionUnreadable' }),
        );
        assert.equal(unknown.state.released, 1);
        const malformed = yield* storedServer({}, (method) =>
          method === 'thread/read' ? { result: { thread: {} } } : undefined,
        );
        assert.deepEqual(
          yield* Effect.flip(attachWith(malformed.open)(main)),
          new WorkerSetupError({ sessionId: main, reason: 'SessionUnreadable' }),
        );
      }),
    ));
});

describe('reasoning in stored history', () => {
  it('becomes one thinking marker per stretch, leaving the last answer readable', () =>
    run(
      Effect.gen(function* () {
        const server = yield* storedServer({
          [main]: [
            [userMessage(null, 'Why?'), reasoning('r1'), reasoning('r2'), agentMessage('Because.')],
          ],
        });
        const attached = yield* attachWith(server.open)(main);
        assert.deepEqual(
          attached.history.map((entry) => entry._tag),
          ['prompt', 'thinking', 'text'],
        );
      }),
    ));
});

/** Runs `effect` and returns the annotations of each warning it logged. */
const warnings = <A, E>(effect: Effect.Effect<A, E>) => {
  const logged: Array<Readonly<Record<string, unknown>>> = [];
  const capture = Logger.make((options) => {
    if (options.logLevel === 'Warn') {
      logged.push(options.fiber.getRef(References.CurrentLogAnnotations));
    }
  });
  return effect.pipe(
    Effect.exit,
    Effect.provide(Logger.layer([capture])),
    Effect.map(() => logged),
  );
};

describe('a stored-thread read failure', () => {
  it("logs Codex's code and message for a refused request, with the thread ID", () =>
    run(
      Effect.gen(function* () {
        const server = yield* storedServer({}, (method) =>
          method === 'thread/read'
            ? { error: { code: -32600, message: 'thread not loaded: x' } }
            : undefined,
        );
        assert.deepEqual(yield* warnings(attachWith(server.open)('x')), [
          {
            threadId: 'x',
            error: 'RpcFailure',
            method: 'thread/read',
            code: -32600,
            message: 'thread not loaded: x',
          },
        ]);
      }),
    ));

  it('logs only the tag of a decode failure, whose message could echo the payload', () =>
    run(
      Effect.gen(function* () {
        const server = yield* storedServer({}, (method) =>
          method === 'thread/read' ? { result: { thread: { secret: 'content' } } } : undefined,
        );
        const [warning, ...rest] = yield* warnings(attachWith(server.open)(main));
        assert.deepEqual(rest, []);
        assert.deepEqual(Object.keys(warning ?? {}).sort(), ['error', 'threadId']);
        assert.equal(warning?.['threadId'], main);
        assert.notEqual(warning?.['error'], 'RpcFailure');
      }),
    ));
});
