import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Effect, Exit, Stream } from 'effect';

import type { ModelCapability, SessionSettings } from '../../drivers/sdk/contract.js';
import { OpenCodeStandaloneApiError } from '../standalone-api.js';
import { OpenCodeHttpError, OpenCodeTransportError, type OpenCodeClient } from './client.js';
import {
  fetchPaginatedOpenCodeMessages,
  hydrateOpenCodeSession,
  projectOpenCodeMessagesToEntries,
} from './hydrate.js';
import { readOpenCodeNativeLastUsed, resolveOpenCodeStartupSettings } from './last-used.js';
import { listOpenCodeResumableSessionsWith } from './resumable-sessions.js';
import { executeOpenCodeRewind, previewOpenCodeRewind } from './rewind.js';
import { createInitialOpenCodeTurnState } from './turn.js';

function stubClient(overrides: Partial<OpenCodeClient> = {}): OpenCodeClient {
  const unimpl = () =>
    Effect.fail(
      new OpenCodeHttpError({ status: 500, method: 'GET', path: '/', tag: null, message: 'stub' }),
    );
  return {
    getModels: () => Effect.succeed([]),
    getDefaultModel: () => Effect.succeed(null),
    getProviders: () => Effect.succeed([]),
    getAgents: () => Effect.succeed([]),
    getSkills: () => Effect.succeed([]),
    createSession: unimpl,
    getSession: unimpl,
    listChildSessions: () => Effect.succeed([]),
    listMessages: () => Effect.succeed({ data: [], nextCursor: null, previousCursor: null }),
    prompt: unimpl,
    interrupt: () => Effect.void,
    compact: () => Effect.void,
    setAgent: () => Effect.void,
    setModel: () => Effect.void,
    listPermissions: () => Effect.succeed([]),
    replyPermission: () => Effect.void,
    listForms: () => Effect.succeed([]),
    replyForm: () => Effect.void,
    cancelForm: () => Effect.void,
    getContextUsage: () => Effect.succeed(null),
    listJobs: () => Effect.succeed([]),
    cancelJob: () => Effect.void,
    getDiff: () => Effect.succeed([]),
    stageRevert: unimpl,
    commitRevert: () => Effect.void,
    clearRevert: () => Effect.void,
    streamEvents: () => Stream.empty,
    ...overrides,
  };
}

test('fetchPaginatedOpenCodeMessages stops on empty page and reverses once into log order', async () => {
  const calls: Array<{ cursor: string | undefined; limit: number }> = [];
  const client = stubClient({
    listMessages: (_id, opts) => {
      calls.push({ cursor: opts.cursor, limit: opts.limit });
      if (opts.cursor === undefined) {
        return Effect.succeed({
          data: [
            { id: 'msg_3', type: 'user', text: 'third' },
            { id: 'msg_2', type: 'user', text: 'second' },
          ],
          nextCursor: 'cur_2',
          previousCursor: null,
        });
      }
      if (opts.cursor === 'cur_2') {
        return Effect.succeed({
          data: [{ id: 'msg_1', type: 'user', text: 'first' }],
          nextCursor: 'cur_empty',
          previousCursor: null,
        });
      }
      return Effect.succeed({ data: [], nextCursor: null, previousCursor: null });
    },
  });

  const msgs = await Effect.runPromise(fetchPaginatedOpenCodeMessages(client, 'ses_1', 2000));
  assert.deepEqual(
    msgs.map((m) => m['id']),
    ['msg_1', 'msg_2', 'msg_3'],
  );
  assert.equal(calls.length, 3);
  assert.equal(calls[0]?.cursor, undefined);
  assert.equal(calls[1]?.cursor, 'cur_2');
});

test('projectOpenCodeMessagesToEntries derives per-type ordinals and gates mid-step parts in reconnect mode', () => {
  const messages = [
    { id: 'msg_u1', type: 'user', text: 'Hello' },
    {
      id: 'msg_a1',
      type: 'assistant',
      time: { created: 100, completed: 200 },
      content: [
        { type: 'reasoning', text: 'think 0' },
        { type: 'text', text: 'part 0' },
        {
          type: 'tool',
          id: 'call_1',
          name: 'shell',
          state: {
            status: 'completed',
            input: { command: 'ls' },
            content: [{ type: 'text', text: 'ok' }],
            metadata: { exit: 0 },
          },
        },
        { type: 'text', text: 'part 1' },
      ],
    },
    {
      id: 'msg_a2',
      type: 'assistant',
      time: { created: 300 }, // still running (no completed)
      content: [
        { type: 'text', text: 'partial' },
        {
          type: 'tool',
          id: 'call_2',
          name: 'shell',
          state: { status: 'running', input: { command: 'sleep 1' } },
        },
      ],
    },
    {
      id: 'msg_syn',
      type: 'synthetic',
      text: 'bg output line',
      metadata: { source: 'shell', shellID: 'sh_1' },
    },
  ];

  const resumeProj = projectOpenCodeMessagesToEntries(messages, 'resume');
  assert.deepEqual(
    resumeProj.entries.map((e) => e.key),
    [
      'prompt:msg_u1',
      'reasoning:msg_a1:0',
      'text:msg_a1:0',
      'toolCall:call_1',
      'toolResult:call_1',
      'text:msg_a1:1',
      'text:msg_a2:0',
      'toolCall:call_2',
    ],
  );
  assert.equal(resumeProj.shellOutputs.get('sh_1'), 'bg output line');

  // Reconnect mode skips uncompleted assistant text/reasoning and running tool results
  const reconnectProj = projectOpenCodeMessagesToEntries(messages, 'reconnect');
  assert.equal(
    reconnectProj.entries.some((e) => e.key === 'text:msg_a2:0'),
    false,
  );
  assert.equal(
    reconnectProj.entries.some((e) => e.key === 'toolResult:call_2'),
    false,
  );
});

test('hydrateOpenCodeSession normalizes stored @isagi-<n> alias (including Session.Info.model === null fallback) and marks restored spawns stopped', async () => {
  const setModelCalls: Array<{ sessionId: string; model: unknown }> = [];
  const client = stubClient({
    getSession: () =>
      Effect.succeed({
        id: 'ses_1',
        parentID: null,
        title: 'Test',
        agent: 'build',
        model: null, // fallback to latest assistant message
        directory: '/work',
        created: 100,
        updated: 200,
        busy: 150,
        idle: 200,
        archived: null,
      }),
    listMessages: (sid) => {
      if (sid === 'ses_child') {
        return Effect.succeed({ data: [], nextCursor: null, previousCursor: null });
      }
      return Effect.succeed({
        data: [
          {
            id: 'msg_a1',
            type: 'assistant',
            model: { providerID: 'mock', id: 'm1@isagi-7', variant: 'high' },
            time: { created: 100, completed: 150 },
            content: [{ type: 'text', text: 'hi' }],
          },
        ],
        nextCursor: null,
        previousCursor: null,
      });
    },
    listChildSessions: () =>
      Effect.succeed([
        {
          id: 'ses_child',
          parentID: 'ses_1',
          title: 'Child',
          agent: 'explore',
          model: null,
          directory: '/work',
          created: 100,
          updated: 150,
          busy: 110,
          idle: null,
          archived: null,
        },
      ]),
    listJobs: () => Effect.succeed([]), // no live job -> restored child must be stopped, never running
    setModel: (sessionId, model) =>
      Effect.sync(() => {
        setModelCalls.push({ sessionId, model });
      }),
  });

  const hydrated = await Effect.runPromise(
    hydrateOpenCodeSession(client, 'ses_1', { mode: 'resume', normalizeAlias: true }),
  );
  assert.deepEqual(setModelCalls, [
    { sessionId: 'ses_1', model: { providerID: 'mock', id: 'm1', variant: 'high' } },
  ]);
  assert.equal(hydrated.spawns.length, 1);
  assert.equal(hydrated.spawns[0]?.status, 'stopped');
  assert.equal(hydrated.spawns[0]?.canStop, false);
});

test('listOpenCodeResumableSessionsWith filters never-ran sessions, supports targetId 404 -> [], and maps failures to store_unreadable', async () => {
  const listFn = listOpenCodeResumableSessionsWith((opts) => {
    if (opts.path.startsWith('/api/session/ses_missing')) {
      return Effect.fail(
        new OpenCodeStandaloneApiError({
          reason: 'probe_failed',
          diagnostic: 'HTTP 404 Not Found',
        }),
      );
    }
    return Effect.succeed({
      data: [
        {
          id: 'ses_ran',
          parentID: null,
          title: 'Ran session',
          directory: '/work',
          time: { created: 1000, updated: 2000, busy: 1500, idle: 2000 },
        },
        {
          id: 'ses_empty',
          parentID: null,
          title: null,
          directory: '/work',
          time: { created: 3000, updated: 3000 }, // no busy -> dropped
        },
      ],
    });
  });

  const list = await Effect.runPromise(listFn({ cwd: '/work', environment: {} }));
  assert.equal(list.length, 1);
  assert.equal(list[0]?.id, 'ses_ran');
  assert.equal(list[0]?.title, 'Ran session');
  assert.equal(list[0]?.activeExternally, false);

  const missing = await Effect.runPromise(
    listFn({ cwd: '/work', environment: {}, targetId: 'ses_missing' }),
  );
  assert.deepEqual(missing, []);

  const failing = listOpenCodeResumableSessionsWith(() =>
    Effect.fail(new OpenCodeStandaloneApiError({ reason: 'parse_failed', diagnostic: 'bad json' })),
  );
  const exit = await Effect.runPromiseExit(failing({ cwd: '/work', environment: {} }));
  assert.ok(Exit.isFailure(exit));
  const err = exit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
    readonly reason: string;
  };
  assert.equal(err.reason, 'store_unreadable');
});

test('previewOpenCodeRewind & executeOpenCodeRewind handle diff, stage/commit, rollback on commit error, and surviving-child filter', async () => {
  const settings: SessionSettings = {
    model: 'mock/m1',
    effort: null,
    options: { agent: 'build' },
    effectiveOptions: { agent: 'build' },
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  };
  const turnState = createInitialOpenCodeTurnState({ rootSessionId: 'ses_1', settings });

  let cleared = false;
  let commitShouldFail = false;

  const client = stubClient({
    getDiff: () => Effect.succeed([{ path: 'a.txt', additions: 3, deletions: 1 }]),
    stageRevert: (_id, input) => Effect.succeed({ messageID: input.messageID, files: ['a.txt'] }),
    commitRevert: () =>
      commitShouldFail
        ? Effect.fail(
            new OpenCodeHttpError({
              status: 500,
              method: 'POST',
              path: '/commit',
              tag: null,
              message: 'boom',
            }),
          )
        : Effect.void,
    clearRevert: () =>
      Effect.sync(() => {
        cleared = true;
      }),
    getSession: () =>
      Effect.succeed({
        id: 'ses_1',
        parentID: null,
        title: 'Test',
        agent: 'build',
        model: null,
        directory: '/work',
        created: 100,
        updated: 200,
        busy: 150,
        idle: 200,
        archived: null,
      }),
    listMessages: () =>
      Effect.succeed({
        data: [
          {
            id: 'msg_1',
            type: 'user',
            text: 'turn 1',
          },
        ],
        nextCursor: null,
        previousCursor: null,
      }),
    listChildSessions: () =>
      Effect.succeed([
        {
          id: 'ses_reverted_child',
          parentID: 'ses_1',
          title: 'Reverted',
          agent: 'explore',
          model: null,
          directory: '/work',
          created: 100,
          updated: 150,
          busy: 110,
          idle: 150,
          archived: null,
        },
      ]),
  });

  const preview = await Effect.runPromise(
    previewOpenCodeRewind(
      {
        client,
        rootSessionId: 'ses_1',
        getTurnState: () => turnState,
        turnOpeningUserMessageIds: ['msg_1', 'msg_2'],
        allUserMessageIds: ['msg_1', 'msg_2'],
      },
      'msg_2',
    ),
  );
  assert.deepEqual(preview, {
    canRewind: true,
    filesStatus: 'checked',
    files: { count: 1, insertions: 3, deletions: 1 },
  });

  // Successful rewind filters out reverted child and keeps same sessionId
  const rewound = await Effect.runPromise(
    executeOpenCodeRewind({
      client,
      rootSessionId: 'ses_1',
      getTurnState: () => turnState,
      turnOpeningUserMessageIds: ['msg_1', 'msg_2'],
      allUserMessageIds: ['msg_1', 'msg_2'],
      targetPromptId: 'msg_2',
      revertFiles: true,
      onRewindStarted: () => Effect.void,
      onRewindFinished: () => Effect.void,
    }),
  );
  assert.equal(rewound.sessionId, 'ses_1');
  assert.equal(rewound.filesReverted, 1);
  assert.equal(rewound.spawns.length, 0);

  // Commit HTTP failure rolls back via DELETE /revert
  commitShouldFail = true;
  const failExit = await Effect.runPromiseExit(
    executeOpenCodeRewind({
      client,
      rootSessionId: 'ses_1',
      getTurnState: () => turnState,
      turnOpeningUserMessageIds: ['msg_1', 'msg_2'],
      allUserMessageIds: ['msg_1', 'msg_2'],
      targetPromptId: 'msg_2',
      revertFiles: true,
      onRewindStarted: () => Effect.void,
      onRewindFinished: () => Effect.void,
    }),
  );
  assert.ok(Exit.isFailure(failExit));
  assert.equal(cleared, true);
});

test('readOpenCodeNativeLastUsed strips @isagi-<n> aliases and resolveOpenCodeStartupSettings picks newest candidate', () => {
  const dir = mkdtempSync(join(tmpdir(), 'isagi-opencode-state-'));
  try {
    writeFileSync(
      join(dir, 'model.json'),
      JSON.stringify({
        recent: [
          { providerID: 'mock', modelID: 'missing' },
          { providerID: 'mock', modelID: 'b@isagi-4' },
        ],
        variant: {
          'mock/b@isagi-4': 'high',
        },
      }),
    );

    const native = readOpenCodeNativeLastUsed({ environment: {}, stateDir: dir });
    assert.deepEqual(native.recentModels, [
      { providerID: 'mock', modelID: 'missing' },
      { providerID: 'mock', modelID: 'b' },
    ]);
    assert.equal(native.variants?.['mock/b'], 'high');

    const models: readonly ModelCapability[] = [
      {
        id: 'mock/a',
        displayName: 'A',
        description: '',
        supportedEfforts: ['low'],
        defaultEffort: null,
        supportsImages: false,
      },
      {
        id: 'mock/b',
        displayName: 'B',
        description: '',
        supportedEfforts: ['low', 'high'],
        defaultEffort: null,
        supportsImages: false,
      },
    ];

    // Native newer than Isagi
    const nativeWins = resolveOpenCodeStartupSettings({
      isagiLastUsed: { model: { value: 'mock/a', updatedAtMs: 100 } },
      native: { ...native, updatedAtMs: 200 },
      models,
      defaultModel: 'mock/a',
    });
    assert.deepEqual(nativeWins, { model: 'mock/b', effort: 'high' });

    // Isagi newer than native
    const isagiWins = resolveOpenCodeStartupSettings({
      isagiLastUsed: {
        model: { value: 'mock/a', updatedAtMs: 300 },
        effort: { value: 'low', updatedAtMs: 300 },
      },
      native: { ...native, updatedAtMs: 200 },
      models,
      defaultModel: 'mock/a',
    });
    assert.deepEqual(isagiWins, { model: 'mock/a', effort: 'low' });

    // Fixed model wins over both
    const fixedWins = resolveOpenCodeStartupSettings({
      isagiLastUsed: { model: { value: 'mock/a', updatedAtMs: 300 } },
      native: { ...native, updatedAtMs: 400 },
      models,
      fixedModel: 'mock/a',
      fixedEffort: 'low',
    });
    assert.deepEqual(fixedWins, { model: 'mock/a', effort: 'low' });

    // Malformed model.json surfaces readError without throwing
    writeFileSync(join(dir, 'model.json'), '{not-json');
    const malformed = readOpenCodeNativeLastUsed({ environment: {}, stateDir: dir });
    assert.ok(typeof malformed.readError === 'string' && malformed.readError.length > 0);
    assert.equal(malformed.recentModels, undefined);

    // Missing model.json returns {} with no readError
    const missingDir = mkdtempSync(join(tmpdir(), 'isagi-opencode-empty-'));
    try {
      const missing = readOpenCodeNativeLastUsed({ environment: {}, stateDir: missingDir });
      assert.deepEqual(missing, {});
    } finally {
      rmSync(missingDir, { recursive: true, force: true });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('executeOpenCodeRewind always releases rewindLatch on hydration failure and rolls back stage transport errors', async () => {
  const settings: SessionSettings = {
    model: 'mock/m1',
    effort: null,
    options: { agent: 'build' },
    effectiveOptions: { agent: 'build' },
    pendingOptions: {},
    plan: false,
    pendingPlan: null,
  };
  const turnState = createInitialOpenCodeTurnState({ rootSessionId: 'ses_1', settings });

  // Hydration failure after commit still calls onRewindFinished
  let started = 0;
  let finished = 0;
  const failHydrateClient = stubClient({
    stageRevert: (_id, input) => Effect.succeed({ messageID: input.messageID, files: [] }),
    commitRevert: () => Effect.void,
    getSession: () =>
      Effect.fail(
        new OpenCodeHttpError({
          status: 500,
          method: 'GET',
          path: '/session',
          tag: null,
          message: 'down',
        }),
      ),
  });
  const hydrateFailExit = await Effect.runPromiseExit(
    executeOpenCodeRewind({
      client: failHydrateClient,
      rootSessionId: 'ses_1',
      getTurnState: () => turnState,
      turnOpeningUserMessageIds: ['msg_1'],
      allUserMessageIds: ['msg_1'],
      targetPromptId: 'msg_1',
      revertFiles: false,
      onRewindStarted: () =>
        Effect.sync(() => {
          started += 1;
        }),
      onRewindFinished: () =>
        Effect.sync(() => {
          finished += 1;
        }),
    }),
  );
  assert.ok(Exit.isFailure(hydrateFailExit));
  assert.equal(started, 1);
  assert.equal(finished, 1);

  // Transport error during stage attempts clearRevert and returns OpenCodeRewindOutcomeUnknown
  let rolledBack = false;
  let finished2 = 0;
  const stageTransportClient = stubClient({
    stageRevert: () =>
      Effect.fail(
        new OpenCodeTransportError({ method: 'POST', path: '/revert/stage', message: 'reset' }),
      ),
    clearRevert: () =>
      Effect.sync(() => {
        rolledBack = true;
      }),
  });
  const transportExit = await Effect.runPromiseExit(
    executeOpenCodeRewind({
      client: stageTransportClient,
      rootSessionId: 'ses_1',
      getTurnState: () => turnState,
      turnOpeningUserMessageIds: ['msg_1'],
      allUserMessageIds: ['msg_1'],
      targetPromptId: 'msg_1',
      revertFiles: true,
      onRewindStarted: () => Effect.void,
      onRewindFinished: () =>
        Effect.sync(() => {
          finished2 += 1;
        }),
    }),
  );
  assert.ok(Exit.isFailure(transportExit));
  const transportErr = transportExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
    readonly reason: string;
  };
  assert.equal(transportErr.reason, 'OpenCodeRewindOutcomeUnknown');
  assert.equal(rolledBack, true);
  assert.equal(finished2, 1);

  // Stage 409 -> busy, Stage 404 -> invalid_target
  const busyClient = stubClient({
    stageRevert: () =>
      Effect.fail(
        new OpenCodeHttpError({
          status: 409,
          method: 'POST',
          path: '/stage',
          tag: null,
          message: 'busy',
        }),
      ),
  });
  const busyExit = await Effect.runPromiseExit(
    executeOpenCodeRewind({
      client: busyClient,
      rootSessionId: 'ses_1',
      getTurnState: () => turnState,
      turnOpeningUserMessageIds: ['msg_1'],
      allUserMessageIds: ['msg_1'],
      targetPromptId: 'msg_1',
      revertFiles: false,
      onRewindStarted: () => Effect.void,
      onRewindFinished: () => Effect.void,
    }),
  );
  assert.ok(Exit.isFailure(busyExit));
  const busyErr = busyExit.cause.reasons.find((r) => r._tag === 'Fail')?.error as {
    readonly reason: string;
  };
  assert.equal(busyErr.reason, 'busy');

  // Failed alias normalization on Resume sets aliasNormalizationFailed and preserves stored alias
  const failAliasClient = stubClient({
    getSession: () =>
      Effect.succeed({
        id: 'ses_alias',
        parentID: null,
        title: 'Alias',
        agent: 'build',
        model: { providerID: 'mock', id: 'm1@isagi-5', variant: 'high' },
        directory: '/work',
        created: 100,
        updated: 200,
        busy: 150,
        idle: 200,
        archived: null,
      }),
    setModel: () =>
      Effect.fail(
        new OpenCodeHttpError({
          status: 500,
          method: 'POST',
          path: '/model',
          tag: null,
          message: 'err',
        }),
      ),
  });
  const hydratedAlias = await Effect.runPromise(
    hydrateOpenCodeSession(failAliasClient, 'ses_alias', { mode: 'resume', normalizeAlias: true }),
  );
  assert.equal(hydratedAlias.aliasNormalizationFailed, true);
  assert.equal(hydratedAlias.normalizedModel?.id, 'm1@isagi-5');
});

test('a stored child session is timed by what the server recorded, one stretch per known run', async () => {
  const session = (id: string, times: Readonly<Record<string, number | null>>) => ({
    id,
    parentID: id === 'ses_1' ? null : 'ses_1',
    title: id,
    agent: 'explore',
    model: null,
    directory: '/work',
    created: 1_000,
    updated: 9_000,
    busy: 1_000,
    idle: 9_000,
    archived: null,
    ...times,
  });
  const childStretches = async (
    times: Readonly<Record<string, number | null>>,
    prompts: number,
  ) => {
    const client = stubClient({
      getSession: () => Effect.succeed(session('ses_1', {})),
      listChildSessions: () => Effect.succeed([session('ses_child', times)]),
      listMessages: (id) =>
        Effect.succeed({
          data:
            id === 'ses_child'
              ? Array.from({ length: prompts }, (_, at) => ({
                  id: `m${at}`,
                  type: 'user',
                  text: 'go',
                }))
              : [],
          nextCursor: null,
          previousCursor: null,
        }),
    });
    const { spawns } = await Effect.runPromise(
      hydrateOpenCodeSession(client, 'ses_1', { mode: 'resume' }),
    );
    return spawns[0]?.stretches;
  };
  assert.deepEqual(await childStretches({ busy: 1_100, idle: 61_000 }, 1), [
    { state: 'ended', startedAt: 1_000, endedAt: 61_000 },
  ]);
  // Only its newest run is dated; the first is known to have begun.
  assert.deepEqual(await childStretches({ busy: 500_000, idle: 510_000 }, 2), [
    { state: 'endUnknown', startedAt: 1_000, lastSeenAt: null },
    { state: 'ended', startedAt: 500_000, endedAt: 510_000 },
  ]);
  // Cut off while busy: at work at least until its last recorded change.
  assert.deepEqual(await childStretches({ busy: 1_100, idle: null, updated: 41_000 }, 1), [
    { state: 'endUnknown', startedAt: 1_000, lastSeenAt: 41_000 },
  ]);
});
