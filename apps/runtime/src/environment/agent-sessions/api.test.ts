import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Layer } from 'effect';

import { makeLogCapture } from '../../../test/test-support.js';
import {
  FluidcastSessionUnreadable,
  FluidcastStartFailed,
  FluidcastUnavailable,
  type FluidcastSessionId,
} from '../../controllers/fluidcast/index.js';
import {
  conversationUnavailable,
  HarnessAdapterError,
  HarnessLaunchBlocked,
  PromptInputError,
} from '../../harnesses/index.js';
import { withApiServer } from '../../platform/http/testing.js';
import { DatabaseError } from '../../platform/persistence/index.js';
import { registerAgentSessionsApi } from './api.js';
import { AgentSessionAttentionProjection } from './attention.js';
import { AgentInputWriteError, PromptAdmissionError } from './prompt-admission.js';
import {
  AgentSessionError,
  AgentSessionService,
  AgentTerminalStopFailed,
  type InterruptAgentSessionError,
  type ReadAgentConversationError,
  type SendAgentPromptError,
  type SetInteractionModeError,
} from './service.js';

function projection(workingAgentCount: Effect.Effect<number, DatabaseError>) {
  return Layer.mergeAll(
    Layer.mock(AgentSessionAttentionProjection)({
      terminalSessionAttention: () => assert.fail('terminalSessionAttention is not used'),
      workingAgentCount,
    }),
    Layer.mock(AgentSessionService)({}),
  );
}

function switching(
  setInteractionMode: AgentSessionService['Service']['setInteractionMode'],
  calls: unknown[] = [],
) {
  return Layer.mergeAll(
    Layer.mock(AgentSessionAttentionProjection)({
      terminalSessionAttention: () => assert.fail('terminalSessionAttention is not used'),
    }),
    Layer.mock(AgentSessionService)({
      setInteractionMode: (input) => {
        calls.push(input);
        return setInteractionMode(input);
      },
    }),
  );
}

const from = { generation: 3, fluidcastSessionId: null, processIncarnation: 'pty:42' };

function putMode(
  fastify: Parameters<Parameters<typeof withApiServer>[2]>[0],
  mode: string,
  agentSessionId: number | string = 7,
  origin: unknown = from,
) {
  return fastify.inject({
    method: 'PUT',
    url: `/api/v1/agent-sessions/${agentSessionId}/interaction-mode`,
    payload: { mode, from: origin },
  });
}

test('set interaction mode passes the agent and mode through and returns the controller', () => {
  const calls: unknown[] = [];
  return withApiServer(
    switching(
      () =>
        Effect.succeed({
          mode: 'fluidcast',
          generation: 4,
          fluidcastSessionId: 'fc-1' as FluidcastSessionId,
          executionId: 'sdk-1',
        }),
      calls,
    ),
    registerAgentSessionsApi,
    async (fastify) => {
      const response = await putMode(fastify, 'fluidcast');
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().data, {
        mode: 'fluidcast',
        generation: 4,
        fluidcastSessionId: 'fc-1',
        executionId: 'sdk-1',
      });
      assert.deepEqual(calls, [
        { agentSessionId: 7, mode: 'fluidcast', from, persistDefault: undefined },
      ]);

      const terminal = await putMode(fastify, 'terminal');
      assert.equal(terminal.statusCode, 200);
    },
  );
});

test('set interaction mode rejects an unknown mode before reaching the service', () => {
  const calls: unknown[] = [];
  return withApiServer(
    switching(() => assert.fail('the service is not reached'), calls),
    registerAgentSessionsApi,
    async (fastify) => {
      const response = await putMode(fastify, 'voice');
      assert.equal(response.statusCode, 400);
      assert.deepEqual(calls, []);
    },
  );
});

test('set interaction mode rejects a missing or malformed origin before reaching the service', () => {
  const calls: unknown[] = [];
  return withApiServer(
    switching(() => assert.fail('the service is not reached'), calls),
    registerAgentSessionsApi,
    async (fastify) => {
      const omitted = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/agent-sessions/7/interaction-mode',
        payload: { mode: 'fluidcast' },
      });
      assert.equal(omitted.statusCode, 400);
      for (const origin of [
        null,
        { generation: -1, fluidcastSessionId: null, processIncarnation: null },
        { generation: 1, fluidcastSessionId: null },
      ]) {
        const response = await putMode(fastify, 'fluidcast', 7, origin);
        assert.equal(response.statusCode, 400, JSON.stringify(origin));
      }
      assert.deepEqual(calls, []);
    },
  );
});

const mappings: ReadonlyArray<{
  readonly name: string;
  readonly failure: SetInteractionModeError;
  readonly status: number;
  readonly code: string;
  readonly data?: unknown;
  readonly message?: string;
}> = [
  {
    name: 'an unknown agent',
    failure: new AgentSessionError('session_not_found', 'Agent session 7 was not found.'),
    status: 404,
    code: 'agent_session_not_found',
  },
  {
    name: 'an agent no pane holds',
    failure: new AgentSessionError('session_not_placed', 'Agent session 7 is not placed.'),
    status: 404,
    code: 'agent_session_not_found',
  },
  {
    name: 'an agent being deleted',
    failure: new AgentSessionError('session_deleting', 'Agent session 7 is being deleted.'),
    status: 409,
    code: 'agent_session_deleting',
  },
  {
    name: 'missing harness metadata',
    failure: new AgentSessionError('harness_metadata_missing', 'missing'),
    status: 409,
    code: 'agent_session_metadata_unusable',
    data: { reason: 'harness_metadata_missing' },
  },
  {
    name: 'invalid harness metadata',
    failure: new AgentSessionError('harness_metadata_invalid', 'invalid'),
    status: 409,
    code: 'agent_session_metadata_unusable',
    data: { reason: 'harness_metadata_invalid' },
  },
  {
    name: 'a blocked launch',
    failure: new HarnessLaunchBlocked({
      harness: 'claude',
      reason: 'harness_disabled',
      diagnostic: null,
    }),
    status: 400,
    code: 'session_launch_rejected',
    data: { reason: 'harness_disabled' },
  },
  {
    name: 'Fluidcast disabled',
    failure: new FluidcastUnavailable({ reason: 'disabled' }),
    status: 409,
    code: 'fluidcast_unavailable',
    data: { reason: 'disabled' },
  },
  {
    name: 'invalid Fluidcast config',
    failure: new FluidcastUnavailable({ reason: 'invalid_config' }),
    status: 409,
    code: 'fluidcast_unavailable',
    data: { reason: 'invalid_config' },
  },
  {
    name: 'a harness with no SDK worker',
    failure: new FluidcastUnavailable({ reason: 'harness_unsupported' }),
    status: 409,
    code: 'fluidcast_unavailable',
    data: { reason: 'harness_unsupported' },
  },
  {
    name: 'an unreadable native session',
    failure: new FluidcastSessionUnreadable({ reason: 'SessionUnreadable' }),
    status: 422,
    code: 'fluidcast_session_unreadable',
    data: { reason: 'SessionUnreadable' },
  },
  {
    name: 'a missing native session',
    failure: new FluidcastSessionUnreadable({ reason: 'SessionNotFound' }),
    status: 422,
    code: 'fluidcast_session_unreadable',
    data: { reason: 'SessionNotFound' },
  },
  {
    name: 'a failed start',
    failure: new FluidcastStartFailed({ reason: 'session_build_failed' }),
    status: 500,
    code: 'fluidcast_start_failed',
    data: { reason: 'session_build_failed' },
  },
  {
    name: 'a database failure',
    failure: new DatabaseError({
      operation: 'find_agent_session',
      cause: new Error('secret database path /private/runtime.sqlite'),
    }),
    status: 500,
    code: 'runtime_database_failed',
  },
  {
    name: 'a harness adapter failure during GUI start',
    failure: new HarnessAdapterError('unsupported_harness', 'Unsupported harness.'),
    status: 500,
    code: 'gui_session_start_failed',
  },
  {
    name: 'a harness without GUI support',
    failure: new AgentSessionError('gui_unavailable', 'GUI unavailable'),
    status: 409,
    code: 'gui_unavailable',
    data: { reason: 'harness_unsupported' },
  },
  {
    name: 'an attach-only agent code',
    failure: new AgentSessionError('active_process_missing', 'no process'),
    status: 500,
    code: 'api_unhandled_error',
  },
  {
    // Switches never pass through the terminal-mode gate, so this is a defect.
    name: 'the terminal-mode gate',
    failure: new AgentSessionError('not_in_terminal_mode', 'not terminal'),
    status: 500,
    code: 'api_unhandled_error',
  },
  {
    name: 'a stale origin',
    failure: new AgentSessionError(
      'interaction_changed',
      'Agent session 7 changed controllers after this request was made.',
    ),
    status: 409,
    code: 'agent_interaction_changed',
    message: 'Agent session 7 changed controllers after this request was made.',
  },
  {
    name: 'a terminal stop that reported an error',
    failure: new AgentTerminalStopFailed({
      agentSessionId: 7,
      ptyProcessId: 42,
      diagnostic: 'PTY kill error (ptyProcess=42): Error',
    }),
    status: 500,
    code: 'agent_terminal_stop_failed',
    message:
      "The agent's terminal could not be stopped: PTY kill error (ptyProcess=42): Error.",
  },
];

for (const mapping of mappings) {
  test(`set interaction mode answers ${mapping.name} with ${mapping.code}`, () =>
    withApiServer(
      Layer.mergeAll(
        switching(() => Effect.fail(mapping.failure)),
        makeLogCapture().layer,
      ),
      registerAgentSessionsApi,
      async (fastify) => {
        const response = await putMode(fastify, 'fluidcast');
        const error = response.json().error;
        assert.equal(response.statusCode, mapping.status);
        assert.equal(error.code, mapping.code);
        if (mapping.data !== undefined) assert.deepEqual(error.data, mapping.data);
        if (mapping.message !== undefined) assert.equal(error.message, mapping.message);
        assert.equal(JSON.stringify(error).includes('/private/runtime.sqlite'), false);
      },
    ));
}

test('agent session activity returns the schema-backed working count', () =>
  withApiServer(projection(Effect.succeed(2)), registerAgentSessionsApi, async (fastify) => {
    const response = await fastify.inject({
      method: 'GET',
      url: '/api/v1/agent-sessions/activity',
    });
    const payload = response.json();
    assert.equal(response.statusCode, 200);
    assert.deepEqual(payload.data, { workingAgentCount: 2 });
    assert.equal(typeof payload.meta.requestId, 'string');
  }));

test('agent session activity maps projection failures without leaking their cause', () => {
  const logs = makeLogCapture();
  return withApiServer(
    Layer.mergeAll(
      projection(
        Effect.fail(
          new DatabaseError({
            operation: 'working_agent_count',
            cause: new Error('secret database path /private/runtime.sqlite'),
          }),
        ),
      ),
      logs.layer,
    ),
    registerAgentSessionsApi,
    async (fastify) => {
      const response = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/activity',
      });
      const payload = response.json();
      assert.equal(response.statusCode, 500);
      assert.equal(payload.error.code, 'agent_session_activity_unavailable');
      assert.equal(payload.error.message, 'Agent session activity could not be read.');
      assert.equal(JSON.stringify(payload).includes('/private/runtime.sqlite'), false);

      const failures = logs.lines.filter(
        (line) => line.message === 'Agent session activity read failed',
      );
      assert.equal(failures.length, 1);
      assert.equal(failures[0]?.level, 'Error');
      assert.equal(failures[0]?.annotations.endpointId, 'agent-sessions.activity');
      assert.match(String(failures[0]?.annotations.cause), /working_agent_count/);
      assert.equal(JSON.stringify(failures).includes('/private/runtime.sqlite'), false);
    },
  );
});

function agentsLayer(overrides: Partial<AgentSessionService['Service']>) {
  return Layer.mergeAll(
    Layer.mock(AgentSessionAttentionProjection)({
      terminalSessionAttention: () => assert.fail('terminalSessionAttention is not used'),
      workingAgentCount: Effect.succeed(3),
    }),
    Layer.mock(AgentSessionService)(overrides),
  );
}

const sampleStatus = {
  agentSessionId: 7,
  harness: 'claude' as const,
  harnessSessionId: 'native-7',
  cwd: '/repo',
  mode: 'terminal' as const,
  worktreeId: 2,
  surfaceId: 5,
  paneId: 9,
  live: true,
  activity: 'idle' as const,
  attention: 'idle' as const,
  blockedKind: null,
  turns: [],
  latestTurn: { status: 'none' as const },
};

test('GET /agent-sessions/activity, /agent-sessions/7, and /agent-sessions/nope coexist cleanly', () => {
  const statusCalls: unknown[] = [];
  return withApiServer(
    agentsLayer({
      getStatus: (input) => {
        statusCalls.push(input);
        return Effect.succeed(sampleStatus);
      },
    }),
    registerAgentSessionsApi,
    async (fastify) => {
      const activity = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/activity',
      });
      assert.equal(activity.statusCode, 200);
      assert.deepEqual(activity.json().data, { workingAgentCount: 3 });

      const status = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/7?since=2026-12-06T00:00:00.000Z',
      });
      assert.equal(status.statusCode, 200);
      assert.deepEqual(status.json().data, sampleStatus);
      assert.deepEqual(statusCalls, [{ agentSessionId: 7, since: '2026-12-06T00:00:00.000Z' }]);

      const invalidId = await fastify.inject({ method: 'GET', url: '/api/v1/agent-sessions/nope' });
      assert.equal(invalidId.statusCode, 400);
    },
  );
});

test('GET /agent-sessions decodes its filters and wraps the summaries', () => {
  const queries: unknown[] = [];
  const { turns: _turns, latestTurn: _latestTurn, ...summary } = sampleStatus;
  return withApiServer(
    agentsLayer({
      list: (query) => {
        queries.push(query);
        return Effect.succeed([summary]);
      },
    }),
    registerAgentSessionsApi,
    async (fastify) => {
      const all = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions',
      });
      assert.equal(all.statusCode, 200);
      assert.deepEqual(all.json().data, { agentSessions: [summary] });

      const filtered = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions?worktreeId=2&surfaceId=5&attention=waiting',
      });
      assert.equal(filtered.statusCode, 200);

      const invalid = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions?attention=sleeping',
      });
      assert.equal(invalid.statusCode, 400);
      assert.deepEqual(queries, [{}, { worktreeId: 2, surfaceId: 5, attention: 'waiting' }]);
    },
  );
});

test('GET /agent-sessions/:agentSessionId maps 404, 500 db, and dies on unreachable AgentSessionError codes', async () => {
  for (const [failure, status, code] of [
    [
      new AgentSessionError('session_not_found', 'Agent session 7 was not found.'),
      404,
      'agent_session_not_found',
    ],
    [new AgentSessionError('not_in_terminal_mode', 'unreachable'), 500, 'api_unhandled_error'],
    [
      new DatabaseError({ operation: 'find', cause: new Error('/private/secret.db') }),
      500,
      'runtime_database_failed',
    ],
  ] as const) {
    await withApiServer(
      Layer.mergeAll(
        agentsLayer({ getStatus: () => Effect.fail(failure) }),
        makeLogCapture().layer,
      ),
      registerAgentSessionsApi,
      async (fastify) => {
        const response = await fastify.inject({ method: 'GET', url: '/api/v1/agent-sessions/7' });
        assert.equal(response.statusCode, status);
        assert.equal(response.json().error.code, code);
        assert.equal(JSON.stringify(response.json()).includes('/private/secret.db'), false);
      },
    );
  }
});

test('POST /agent-sessions/:agentSessionId/prompts passes payload through and maps every declared error', async () => {
  const calls: unknown[] = [];
  await withApiServer(
    agentsLayer({
      sendPrompt: (input) => {
        calls.push(input);
        return Effect.succeed({
          agentSessionId: input.agentSessionId,
          sentAt: '2026-12-06T00:00:00.000Z',
        });
      },
    }),
    registerAgentSessionsApi,
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/agent-sessions/7/prompts',
        payload: {
          prompt: 'hello',
          modifiers: [{ kind: 'skill', name: 'review' }],
          readyTimeoutMs: 5_000,
        },
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().data, {
        agentSessionId: 7,
        sentAt: '2026-12-06T00:00:00.000Z',
      });
      assert.deepEqual(calls, [
        {
          agentSessionId: 7,
          prompt: 'hello',
          modifiers: [{ kind: 'skill', name: 'review' }],
          readyTimeoutMs: 5_000,
        },
      ]);
    },
  );

  const sendMappings: ReadonlyArray<{
    readonly failure: SendAgentPromptError;
    readonly status: number;
    readonly code: string;
    readonly data?: unknown;
  }> = [
    {
      failure: new PromptInputError({
        reason: 'invalid_modifier',
        message: 'bad modifier',
        modifierIndex: 0,
        modifierKind: 'command',
        modifierName: 'plan',
      }),
      status: 400,
      code: 'invalid_prompt_input',
      data: {
        reason: 'invalid_modifier',
        modifierIndex: 0,
        modifierKind: 'command',
        modifierName: 'plan',
      },
    },
    {
      failure: new AgentSessionError('session_not_found', 'missing'),
      status: 404,
      code: 'agent_session_not_found',
    },
    {
      failure: new AgentSessionError('agent_in_voice_mode', 'fluidcast', {
        voiceMode: 'fluidcast',
      }),
      status: 409,
      code: 'agent_in_voice_mode',
      data: { agentSessionId: 7, mode: 'fluidcast' },
    },
    {
      failure: new AgentSessionError('interaction_changed', 'changed'),
      status: 409,
      code: 'agent_interaction_changed',
    },
    {
      failure: new AgentSessionError('active_process_missing', 'missing pty'),
      status: 409,
      code: 'agent_not_running',
      data: { reason: 'active_process_missing' },
    },
    {
      failure: new AgentSessionError('active_process_not_running', 'dead pty'),
      status: 409,
      code: 'agent_not_running',
      data: { reason: 'active_process_not_running' },
    },
    {
      failure: new PromptAdmissionError({
        agentSessionId: 7,
        code: 'agent_not_ready',
        reason: 'readiness_timeout',
        message: 'not ready',
      }),
      status: 409,
      code: 'agent_not_ready',
      data: { reason: 'readiness_timeout' },
    },
    {
      failure: new PromptAdmissionError({
        agentSessionId: 7,
        code: 'agent_busy',
        reason: 'blocked',
        message: 'blocked',
      }),
      status: 409,
      code: 'agent_busy',
      data: { reason: 'blocked' },
    },
    {
      failure: new AgentInputWriteError({
        agentSessionId: 7,
        ptyProcessId: 42,
        diagnostic: 'secret /private/pty/path',
      }),
      status: 500,
      code: 'agent_input_write_failed',
    },
    {
      failure: new AgentSessionError('session_deleting', 'unreachable'),
      status: 500,
      code: 'api_unhandled_error',
    },
    {
      failure: new DatabaseError({ operation: 'find', cause: new Error('/private/db.sqlite') }),
      status: 500,
      code: 'runtime_database_failed',
    },
  ];

  for (const mapping of sendMappings) {
    await withApiServer(
      Layer.mergeAll(
        agentsLayer({ sendPrompt: () => Effect.fail(mapping.failure) }),
        makeLogCapture().layer,
      ),
      registerAgentSessionsApi,
      async (fastify) => {
        const response = await fastify.inject({
          method: 'POST',
          url: '/api/v1/agent-sessions/7/prompts',
          payload: { prompt: 'hello' },
        });
        const error = response.json().error;
        assert.equal(response.statusCode, mapping.status, mapping.code);
        assert.equal(error.code, mapping.code);
        if (mapping.data !== undefined) assert.deepEqual(error.data, mapping.data);
        assert.equal(JSON.stringify(error).includes('/private/'), false);
      },
    );
  }
});

test('GET /agent-sessions/:agentSessionId/conversation validates query and maps errors', async () => {
  await withApiServer(
    agentsLayer({
      readConversation: ({ agentSessionId, query }) =>
        Effect.succeed(
          query.scope === 'all'
            ? {
                agentSessionId,
                scope: 'all' as const,
                messages: [{ role: 'assistant' as const, text: 'hi' }],
              }
            : { agentSessionId, scope: 'latest' as const, reply: 'hi', turn: null },
        ),
    }),
    registerAgentSessionsApi,
    async (fastify) => {
      const latest = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/7/conversation?scope=latest',
      });
      assert.equal(latest.statusCode, 200);
      assert.deepEqual(latest.json().data, {
        agentSessionId: 7,
        scope: 'latest',
        reply: 'hi',
        turn: null,
      });

      const all = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/7/conversation?scope=all',
      });
      assert.equal(all.statusCode, 200);

      const rejected = await fastify.inject({
        method: 'GET',
        url: '/api/v1/agent-sessions/7/conversation?scope=all&since=2026-12-06T00:00:00.000Z',
      });
      assert.equal(rejected.statusCode, 400);
    },
  );

  const convMappings: ReadonlyArray<{
    readonly failure: ReadAgentConversationError;
    readonly status: number;
    readonly code: string;
    readonly data?: unknown;
  }> = [
    {
      failure: new AgentSessionError('session_not_found', 'missing'),
      status: 404,
      code: 'agent_session_not_found',
    },
    {
      failure: conversationUnavailable('turn_not_ended'),
      status: 409,
      code: 'conversation_unavailable',
      data: { reason: 'turn_not_ended' },
    },
    {
      failure: conversationUnavailable('reply_not_found'),
      status: 409,
      code: 'conversation_unavailable',
      data: { reason: 'reply_not_found' },
    },
    {
      failure: new AgentSessionError('active_process_missing', 'unreachable'),
      status: 500,
      code: 'api_unhandled_error',
    },
  ];

  for (const mapping of convMappings) {
    await withApiServer(
      Layer.mergeAll(
        agentsLayer({ readConversation: () => Effect.fail(mapping.failure) }),
        makeLogCapture().layer,
      ),
      registerAgentSessionsApi,
      async (fastify) => {
        const response = await fastify.inject({
          method: 'GET',
          url: '/api/v1/agent-sessions/7/conversation?scope=latest',
        });
        assert.equal(response.statusCode, mapping.status);
        assert.equal(response.json().error.code, mapping.code);
        if (mapping.data !== undefined) assert.deepEqual(response.json().error.data, mapping.data);
      },
    );
  }
});

test('POST /agent-sessions/:agentSessionId/interrupt returns interrupted: true and maps errors', async () => {
  await withApiServer(
    agentsLayer({
      interrupt: (agentSessionId) => Effect.succeed({ agentSessionId, interrupted: true as const }),
    }),
    registerAgentSessionsApi,
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/agent-sessions/7/interrupt',
      });
      assert.equal(response.statusCode, 200);
      assert.deepEqual(response.json().data, { agentSessionId: 7, interrupted: true });
    },
  );

  const interruptMappings: ReadonlyArray<{
    readonly failure: InterruptAgentSessionError;
    readonly status: number;
    readonly code: string;
    readonly data?: unknown;
  }> = [
    {
      failure: new AgentSessionError('session_not_found', 'missing'),
      status: 404,
      code: 'agent_session_not_found',
    },
    {
      failure: new AgentSessionError('agent_in_voice_mode', 'fluidcast', {
        voiceMode: 'fluidcast',
      }),
      status: 409,
      code: 'agent_in_voice_mode',
      data: { agentSessionId: 7, mode: 'fluidcast' },
    },
    {
      failure: new AgentSessionError('interaction_changed', 'changed'),
      status: 409,
      code: 'agent_interaction_changed',
    },
    {
      failure: new AgentSessionError('active_process_not_running', 'exited'),
      status: 409,
      code: 'agent_not_running',
      data: { reason: 'active_process_not_running' },
    },
    {
      failure: new PromptAdmissionError({
        agentSessionId: 7,
        code: 'agent_not_ready',
        reason: 'harness_unavailable',
        message: 'unavailable',
      }),
      status: 409,
      code: 'agent_not_ready',
      data: { reason: 'harness_unavailable' },
    },
    {
      failure: new PromptAdmissionError({
        agentSessionId: 7,
        code: 'agent_busy',
        reason: 'working',
        message: 'unreachable on interrupt',
      }),
      status: 500,
      code: 'api_unhandled_error',
    },
    {
      failure: new AgentInputWriteError({
        agentSessionId: 7,
        ptyProcessId: null,
        diagnostic: 'write failed',
      }),
      status: 500,
      code: 'agent_input_write_failed',
    },
  ];

  for (const mapping of interruptMappings) {
    await withApiServer(
      Layer.mergeAll(
        agentsLayer({ interrupt: () => Effect.fail(mapping.failure) }),
        makeLogCapture().layer,
      ),
      registerAgentSessionsApi,
      async (fastify) => {
        const response = await fastify.inject({
          method: 'POST',
          url: '/api/v1/agent-sessions/7/interrupt',
        });
        assert.equal(response.statusCode, mapping.status);
        assert.equal(response.json().error.code, mapping.code);
        if (mapping.data !== undefined) assert.deepEqual(response.json().error.data, mapping.data);
      },
    );
  }
});
