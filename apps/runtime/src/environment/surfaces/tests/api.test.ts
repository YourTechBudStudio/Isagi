import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Layer, ManagedRuntime } from 'effect';
import Fastify from 'fastify';

import type {
  CreatePaneOutput,
  CreateSurfaceOutput,
  DeletePaneOutput,
  DeleteSurfaceOutput,
  RenameSurfaceOutput,
  SetSplitWeightsOutput,
  SurfaceDetail,
} from '@isagi/shared/contracts';

import { HarnessAdapterError, HarnessLaunchBlocked } from '../../../harnesses/index.js';
import { SurfaceError, SurfaceOrderError, SurfaceService } from '../../index.js';
import { registerSurfacesApi } from '../api.js';

test('surface rename route decodes params and body through the contract path', async () => {
  let input: { readonly surfaceId: number; readonly title: string } | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      renameSurface: (request) =>
        Effect.sync(() => {
          input = request;
          return { surfaceId: request.surfaceId, title: request.title.trim() };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/surfaces/42/title',
        payload: { title: '  Work  ' },
      });
      const payload = response.json() as { data?: RenameSurfaceOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, { surfaceId: 42, title: '  Work  ' });
      assert.deepEqual(payload.data, { surfaceId: 42, title: 'Work' });
    },
  );
});

test('surface focus-request route decodes the optional pane and maps a foreign pane', async () => {
  const inputs: unknown[] = [];
  await withSurfacesApi(
    fakeSurfaceService({
      requestFocus: (request) =>
        Effect.suspend(() => {
          inputs.push(request);
          return request.paneId === 99
            ? Effect.fail(
                new SurfaceError({
                  code: 'pane_not_found',
                  message: 'Pane 99 was not found for surface 42.',
                }),
              )
            : Effect.succeed({
                worktreeId: 3,
                surfaceId: request.surfaceId,
                paneId: request.paneId ?? null,
              });
        }),
    }),
    async (fastify) => {
      const surfaceOnly = await fastify.inject({
        method: 'POST',
        url: '/api/v1/surfaces/42/focus-requests',
        payload: {},
      });
      assert.equal(surfaceOnly.statusCode, 200);
      assert.deepEqual(surfaceOnly.json().data, {
        worktreeId: 3,
        surfaceId: 42,
        paneId: null,
      });

      const withPane = await fastify.inject({
        method: 'POST',
        url: '/api/v1/surfaces/42/focus-requests',
        payload: { paneId: 7 },
      });
      assert.equal(withPane.statusCode, 200);
      assert.deepEqual(withPane.json().data, {
        worktreeId: 3,
        surfaceId: 42,
        paneId: 7,
      });

      const foreign = await fastify.inject({
        method: 'POST',
        url: '/api/v1/surfaces/42/focus-requests',
        payload: { paneId: 99 },
      });
      assert.equal(foreign.statusCode, 400);
      assert.equal(foreign.json().error.code, 'surface_rejected');
      assert.equal(foreign.json().error.data.reason, 'pane_not_found');
      assert.deepEqual(inputs, [
        { surfaceId: 42, paneId: undefined },
        { surfaceId: 42, paneId: 7 },
        { surfaceId: 42, paneId: 99 },
      ]);
    },
  );
});

test('surface delete route returns contract delete output', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      deleteSurface: (surfaceId) =>
        Effect.succeed({
          deletedSurfaceId: surfaceId,
          deletedPaneIds: [7, 8],
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'DELETE',
        url: '/api/v1/surfaces/42',
      });
      const payload = response.json() as { data?: DeleteSurfaceOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(payload.data, {
        deletedSurfaceId: 42,
        deletedPaneIds: [7, 8],
      });
    },
  );
});

test('surface pane delete route decodes both route params', async () => {
  let input: { readonly surfaceId: number; readonly paneId: number } | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      deleteSurfacePane: (request) =>
        Effect.sync(() => {
          input = request;
          return { deletedPaneIds: [request.paneId] };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'DELETE',
        url: '/api/v1/surfaces/42/panes/7',
      });
      const payload = response.json() as { data?: DeletePaneOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, { surfaceId: 42, paneId: 7 });
      assert.deepEqual(payload.data, { deletedPaneIds: [7] });
    },
  );
});

test('surface start-pane route decodes the new pane and maps a non-empty surface', async () => {
  let input: Parameters<SurfaceService['Service']['startPane']>[0] | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      startPane: (request) =>
        Effect.suspend(() => {
          input = request;
          return request.start.newPane.kind === 'terminal_session'
            ? Effect.fail(
                new SurfaceError({
                  code: 'surface_not_empty',
                  message: 'Surface 42 already has panes.',
                  surfaceId: request.surfaceId,
                }),
              )
            : Effect.succeed({
                worktreeId: 1,
                surfaceId: request.surfaceId,
                paneId: 9,
                title: 'Pi',
                agentSessionId: 51,
                terminalSessionId: null,
              });
        }),
    }),
    async (fastify) => {
      const started = await fastify.inject({
        method: 'POST',
        url: '/api/v1/surfaces/42/panes',
        payload: { newPane: { kind: 'agent_session', harness: 'pi' } },
      });
      assert.equal(started.statusCode, 200);
      assert.deepEqual(input, {
        surfaceId: 42,
        start: { newPane: { kind: 'agent_session', harness: 'pi' } },
      });
      assert.deepEqual((started.json() as { data?: unknown }).data, {
        worktreeId: 1,
        surfaceId: 42,
        paneId: 9,
        title: 'Pi',
        agentSessionId: 51,
        terminalSessionId: null,
      });

      const refused = await fastify.inject({
        method: 'POST',
        url: '/api/v1/surfaces/42/panes',
        payload: { newPane: { kind: 'terminal_session' } },
      });
      const error = refused.json() as {
        error?: { code?: string; data?: { reason?: string; surfaceId?: number } };
      };
      assert.equal(refused.statusCode, 400);
      assert.equal(error.error?.code, 'surface_rejected');
      assert.deepEqual(error.error?.data, { reason: 'surface_not_empty', surfaceId: 42 });
    },
  );
});

test('a pane-session route answers a blocked harness launch with session_launch_rejected', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      createSurface: () =>
        Effect.fail(
          new HarnessLaunchBlocked({
            harness: 'codex',
            reason: 'harness_probe_failed',
            diagnostic: 'probe timed out',
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/surfaces',
        payload: { initialPane: { kind: 'agent_session', harness: 'codex' } },
      });
      const payload = response.json() as {
        error?: { code?: string; message?: string; data?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'session_launch_rejected');
      assert.equal(
        payload.error?.message,
        'Harness process creation is blocked: harness_probe_failed.',
      );
      assert.deepEqual(payload.error?.data, {
        reason: 'harness_probe_failed',
        diagnostic: 'probe timed out',
      });
    },
  );
});

test('a pane-session route maps HarnessAdapterError invalid_launch_options to HTTP 400 and keeps other adapter errors as 500', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      createSurface: (request) =>
        request.initialPane?.kind === 'agent_session' && request.initialPane.model === 'bad'
          ? Effect.fail(
              new HarnessAdapterError(
                'invalid_launch_options',
                'OpenCode model "bad" must be "provider/model".',
              ),
            )
          : Effect.fail(new HarnessAdapterError('unsupported_harness', 'Unsupported harness.')),
    }),
    async (fastify) => {
      const invalid = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/surfaces',
        payload: {
          initialPane: { kind: 'agent_session', harness: 'opencode', model: 'bad' },
        },
      });
      const invalidPayload = invalid.json() as {
        error?: { code?: string; message?: string; data?: unknown };
      };
      assert.equal(invalid.statusCode, 400);
      assert.equal(invalidPayload.error?.code, 'session_launch_rejected');
      assert.deepEqual(invalidPayload.error?.data, {
        reason: 'invalid_launch_options',
        diagnostic: 'OpenCode model "bad" must be "provider/model".',
      });

      const defect = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/surfaces',
        payload: {
          initialPane: { kind: 'agent_session', harness: 'opencode' },
        },
      });
      assert.equal(defect.statusCode, 500);
      assert.equal(
        (defect.json() as { error?: { code?: string } }).error?.code,
        'api_unhandled_error',
      );
    },
  );
});

test('surface creation route decodes initial pane and optional title through the contract path', async () => {
  let input: Parameters<SurfaceService['Service']['createSurface']>[0] | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      createSurface: (request) =>
        Effect.sync(() => {
          input = request;
          return request.initialPane
            ? {
                worktreeId: request.worktreeId,
                surfaceId: 42,
                paneId: 7,
                title: request.title ?? 'OpenCode',
                agentSessionId: 11,
                terminalSessionId: null,
              }
            : {
                worktreeId: request.worktreeId,
                surfaceId: 43,
                paneId: null,
                title: request.title ?? 'Surface',
                agentSessionId: null,
                terminalSessionId: null,
              };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/surfaces',
        payload: {
          initialPane: {
            kind: 'agent_session',
            harness: 'opencode',
            model: 'anthropic/claude-sonnet-4-5',
            effort: 'high',
          },
          title: 'Review',
        },
      });
      const payload = response.json() as { data?: CreateSurfaceOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, {
        worktreeId: 10,
        initialPane: {
          kind: 'agent_session',
          harness: 'opencode',
          model: 'anthropic/claude-sonnet-4-5',
          effort: 'high',
        },
        title: 'Review',
      });
      assert.deepEqual(payload.data, {
        worktreeId: 10,
        surfaceId: 42,
        paneId: 7,
        title: 'Review',
        agentSessionId: 11,
        terminalSessionId: null,
      });

      const emptyResponse = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/surfaces',
        payload: { title: 'Scratch' },
      });
      assert.equal(emptyResponse.statusCode, 200);
      assert.deepEqual((emptyResponse.json() as { data?: CreateSurfaceOutput }).data, {
        worktreeId: 10,
        surfaceId: 43,
        paneId: null,
        title: 'Scratch',
        agentSessionId: null,
        terminalSessionId: null,
      });
    },
  );
});

test('split pane route decodes the source pane and new pane spec through the contract path', async () => {
  let input: Parameters<SurfaceService['Service']['splitPane']>[0] | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      splitPane: (request) =>
        Effect.sync(() => {
          input = request;
          return {
            worktreeId: request.worktreeId,
            surfaceId: 42,
            paneId: 8,
            title: 'Terminal 2',
            agentSessionId: null,
            terminalSessionId: 15,
          };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/worktrees/10/pane-splits',
        payload: {
          paneId: 7,
          direction: 'right',
          newPane: { kind: 'terminal_session' },
        },
      });
      const payload = response.json() as { data?: CreatePaneOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, {
        worktreeId: 10,
        split: {
          paneId: 7,
          direction: 'right',
          newPane: { kind: 'terminal_session' },
        },
      });
      assert.deepEqual(payload.data, {
        worktreeId: 10,
        surfaceId: 42,
        paneId: 8,
        title: 'Terminal 2',
        agentSessionId: null,
        terminalSessionId: 15,
      });
    },
  );
});

test('set split weights route decodes body and params through the contract path', async () => {
  let input: Parameters<SurfaceService['Service']['setSplitWeights']>[0] | null = null;
  await withSurfacesApi(
    fakeSurfaceService({
      setSplitWeights: (request) =>
        Effect.sync(() => {
          input = request;
          return {
            surfaceId: request.surfaceId,
            layout: {
              kind: 'split',
              nodeId: request.weights.nodeId,
              axis: 'row',
              sizing: 'manual',
              children: [
                { kind: 'leaf', nodeId: 'pane-7', paneId: 7, collapsed: false },
                { kind: 'leaf', nodeId: 'pane-8', paneId: 8, collapsed: false },
              ],
              weights: request.weights.weights,
            },
          };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/surfaces/42/layout/weights',
        payload: { nodeId: 'split-8', weights: [0.25, 0.75] },
      });
      const payload = response.json() as { data?: SetSplitWeightsOutput };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, {
        surfaceId: 42,
        weights: { nodeId: 'split-8', weights: [0.25, 0.75] },
      });
      assert.deepEqual(payload.data?.layout, {
        kind: 'split',
        nodeId: 'split-8',
        axis: 'row',
        sizing: 'manual',
        children: [
          { kind: 'leaf', nodeId: 'pane-7', paneId: 7, collapsed: false },
          { kind: 'leaf', nodeId: 'pane-8', paneId: 8, collapsed: false },
        ],
        weights: [0.25, 0.75],
      });
    },
  );
});

test('surface API maps invalid title failures to surface_rejected contract errors', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      renameSurface: (request) =>
        Effect.fail(
          new SurfaceError({
            code: 'invalid_surface_title',
            message: 'Surface title must be between 1 and 80 characters.',
            surfaceId: request.surfaceId,
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/surfaces/42/title',
        payload: { title: '   ' },
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown; readonly requestId?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'surface_rejected');
      assert.equal(typeof payload.error?.requestId, 'string');
      assert.deepEqual(payload.error?.data, {
        reason: 'invalid_surface_title',
        surfaceId: 42,
      });
    },
  );
});

test('surface API maps stale layout nodes to surface_rejected contract errors', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      setSplitWeights: (request) =>
        Effect.fail(
          new SurfaceError({
            code: 'layout_node_stale',
            message: `Layout node ${request.weights.nodeId} is stale.`,
            surfaceId: request.surfaceId,
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/surfaces/42/layout/weights',
        payload: { nodeId: 'split-8', weights: [0.25, 0.75] },
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown; readonly requestId?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'surface_rejected');
      assert.equal(typeof payload.error?.requestId, 'string');
      assert.deepEqual(payload.error?.data, {
        reason: 'layout_node_stale',
        surfaceId: 42,
      });
    },
  );
});

test('surface API maps pane failures to surface_rejected contract errors', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      deleteSurfacePane: (request) =>
        Effect.fail(
          new SurfaceError({
            code: 'pane_not_found',
            message: `Pane ${request.paneId} was not found for surface ${request.surfaceId}.`,
            surfaceId: request.surfaceId,
            paneId: request.paneId,
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'DELETE',
        url: '/api/v1/surfaces/42/panes/7',
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown; readonly requestId?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'surface_rejected');
      assert.equal(typeof payload.error?.requestId, 'string');
      assert.deepEqual(payload.error?.data, {
        reason: 'pane_not_found',
        surfaceId: 42,
        paneId: 7,
      });
    },
  );
});

test('surface order route decodes the parent worktree, the surface, and a null anchor', async () => {
  let input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly beforeSurfaceId: number | null;
  } | null = null;

  await withSurfacesApi(
    fakeSurfaceService({
      moveSurfaceOrder: (request) =>
        Effect.sync(() => {
          input = request;
          return { worktreeId: request.worktreeId, surfaceId: request.surfaceId };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/worktrees/10/surfaces/42/order',
        payload: { beforeSurfaceId: null },
      });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, { worktreeId: 10, surfaceId: 42, beforeSurfaceId: null });
      assert.deepEqual(response.json().data, { worktreeId: 10, surfaceId: 42 });
    },
  );
});

test('surface order route carries an explicit anchor through to the service', async () => {
  let input: {
    readonly worktreeId: number;
    readonly surfaceId: number;
    readonly beforeSurfaceId: number | null;
  } | null = null;

  await withSurfacesApi(
    fakeSurfaceService({
      moveSurfaceOrder: (request) =>
        Effect.sync(() => {
          input = request;
          return { worktreeId: request.worktreeId, surfaceId: request.surfaceId };
        }),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/worktrees/10/surfaces/42/order',
        payload: { beforeSurfaceId: 43 },
      });

      assert.equal(response.statusCode, 200);
      assert.deepEqual(input, { worktreeId: 10, surfaceId: 42, beforeSurfaceId: 43 });
    },
  );
});

test('surface order route rejects a body that omits the anchor field', async () => {
  await withSurfacesApi(fakeSurfaceService(), async (fastify) => {
    const response = await fastify.inject({
      method: 'PUT',
      url: '/api/v1/worktrees/10/surfaces/42/order',
      payload: {},
    });
    const payload = response.json() as { error?: { readonly code?: string } };

    assert.equal(response.statusCode, 400);
    assert.equal(payload.error?.code, 'api_request_decoding_failed');
  });
});

test('surface order route reports a cross-worktree surface rather than adopting it', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      moveSurfaceOrder: (request) =>
        Effect.fail(
          new SurfaceOrderError({
            reason: 'surface_worktree_mismatch',
            message: 'That surface belongs to a different worktree.',
            worktreeId: request.worktreeId,
            surfaceId: request.surfaceId,
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/worktrees/10/surfaces/42/order',
        payload: { beforeSurfaceId: null },
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown; readonly requestId?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'surface_order_rejected');
      assert.equal(typeof payload.error?.requestId, 'string');
      assert.deepEqual(payload.error?.data, {
        reason: 'surface_worktree_mismatch',
        worktreeId: 10,
        surfaceId: 42,
      });
    },
  );
});

test('surface order route reports a cross-worktree anchor with the anchor identifier', async () => {
  await withSurfacesApi(
    fakeSurfaceService({
      moveSurfaceOrder: (request) =>
        Effect.fail(
          new SurfaceOrderError({
            reason: 'before_surface_worktree_mismatch',
            message: 'The insertion anchor belongs to a different worktree.',
            worktreeId: request.worktreeId,
            surfaceId: request.surfaceId,
            ...(request.beforeSurfaceId === null
              ? {}
              : { beforeSurfaceId: request.beforeSurfaceId }),
          }),
        ),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/worktrees/10/surfaces/42/order',
        payload: { beforeSurfaceId: 77 },
      });
      const payload = response.json() as {
        error?: { readonly code?: string; readonly data?: unknown };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'surface_order_rejected');
      assert.deepEqual(payload.error?.data, {
        reason: 'before_surface_worktree_mismatch',
        worktreeId: 10,
        surfaceId: 42,
        beforeSurfaceId: 77,
      });
    },
  );
});

async function withSurfacesApi<A>(
  service: SurfaceService['Service'],
  run: (fastify: Fastify.FastifyInstance) => Promise<A>,
) {
  const fastify = Fastify({ logger: false });
  const runtime = ManagedRuntime.make(Layer.succeed(SurfaceService, service));
  try {
    registerSurfacesApi(fastify, runtime as never);
    await fastify.ready();
    return await run(fastify);
  } finally {
    await fastify.close();
    await runtime.dispose();
  }
}

function fakeSurfaceService(
  overrides: Partial<SurfaceService['Service']> = {},
): SurfaceService['Service'] {
  return {
    findSurface: () => Effect.die('findSurface is not used by surfaces API tests'),
    listWorkspaceSurfaceMetadata: Effect.die('surface metadata is not used by surfaces API tests'),
    listEnvironmentFocusStates: Effect.die('environment focus is not used by surfaces API tests'),
    listDurableSessions: Effect.die('durable sessions are not used by surfaces API tests'),
    restorePaneBoundSessions: Effect.die('session restore is not used by surfaces API tests'),
    getSurfaceDetail: () => Effect.succeed(surfaceDetail),
    openEditor: () => Effect.die('openEditor is not used by surfaces API tests'),
    openBrowser: () => Effect.die('openBrowser is not used by surfaces API tests'),
    openBrowserForUrl: () => Effect.die('openBrowserForUrl is not used by surfaces API tests'),
    promoteBrowserArtifact: () =>
      Effect.die('promoteBrowserArtifact is not used by surfaces API tests'),
    openBrowserPopup: () => Effect.die('openBrowserPopup is not used by surfaces API tests'),
    listBrowsers: () => Effect.die('listBrowsers is not used by surfaces API tests'),
    getBrowserInfo: () => Effect.die('getBrowserInfo is not used by surfaces API tests'),
    closeBrowser: () => Effect.die('closeBrowser is not used by surfaces API tests'),
    closeBrowserPopupSession: () =>
      Effect.die('closeBrowserPopupSession is not used by surfaces API tests'),
    renameSurface: (input) => Effect.succeed({ surfaceId: input.surfaceId, title: input.title }),
    deleteSurface: (surfaceId) =>
      Effect.succeed({
        deletedSurfaceId: surfaceId,
        deletedPaneIds: [],
      }),
    deleteSurfacePane: (input) => Effect.succeed({ deletedPaneIds: [input.paneId] }),
    createSurface: (input) =>
      Effect.succeed(
        input.initialPane
          ? {
              worktreeId: input.worktreeId,
              surfaceId: 42,
              paneId: 7,
              title:
                input.title ??
                (input.initialPane.kind === 'agent_session' &&
                input.initialPane.harness === 'opencode'
                  ? 'OpenCode'
                  : 'Terminal'),
              agentSessionId: input.initialPane.kind === 'agent_session' ? 11 : null,
              terminalSessionId: input.initialPane.kind === 'terminal_session' ? 12 : null,
            }
          : {
              worktreeId: input.worktreeId,
              surfaceId: 42,
              paneId: null,
              title: input.title ?? 'Surface',
              agentSessionId: null,
              terminalSessionId: null,
            },
      ),
    splitPane: (input) =>
      Effect.succeed({
        worktreeId: input.worktreeId,
        surfaceId: 42,
        paneId: 8,
        title: input.split.newPane.kind === 'agent_session' ? 'Pi 2' : 'Terminal 2',
        agentSessionId: input.split.newPane.kind === 'agent_session' ? 21 : null,
        terminalSessionId: input.split.newPane.kind === 'terminal_session' ? 22 : null,
      }),
    startPane: (input) =>
      Effect.succeed({
        worktreeId: 1,
        surfaceId: input.surfaceId,
        paneId: 9,
        title: input.start.newPane.kind === 'agent_session' ? 'Claude' : 'Terminal',
        agentSessionId: input.start.newPane.kind === 'agent_session' ? 31 : null,
        terminalSessionId: input.start.newPane.kind === 'terminal_session' ? 32 : null,
      }),
    setSplitWeights: (input) =>
      Effect.succeed({
        surfaceId: input.surfaceId,
        layout: {
          kind: 'split',
          nodeId: input.weights.nodeId,
          axis: 'row',
          sizing: 'manual',
          children: [
            { kind: 'leaf', nodeId: 'pane-7', paneId: 7, collapsed: false },
            { kind: 'leaf', nodeId: 'pane-8', paneId: 8, collapsed: false },
          ],
          weights: input.weights.weights,
        },
      }),
    createPaneSession: (input) =>
      Effect.succeed({
        worktreeId: input.worktreeId,
        surfaceId: 42,
        paneId: input.create.paneId,
        attachToken: 'test-attach-token',
        session:
          input.create.kind === 'terminal_session'
            ? { kind: 'terminal_session', terminalSessionId: 1 }
            : { kind: 'agent_session', agentSessionId: 1 },
      }),
    claimPaneSession: (input) =>
      Effect.succeed({
        worktreeId: input.worktreeId,
        surfaceId: 42,
        paneId: input.claim.paneId,
        attachToken: 'test-attach-token',
        session:
          input.claim.action === 'claim_terminal_session'
            ? { kind: 'terminal_session', terminalSessionId: input.claim.terminalSessionId }
            : { kind: 'agent_session', agentSessionId: input.claim.agentSessionId },
      }),
    createSinglePaneSurface: () =>
      Effect.die('createSinglePaneSurface is not used by surface API tests'),
    createEmptySurface: () => Effect.die('createEmptySurface is not used by surface API tests'),
    setWorktreeEnvironmentFocus: (input) =>
      Effect.succeed({
        worktreeId: input.worktreeId,
        activeSurfaceId: input.focus.activeSurfaceId,
        activePaneId: input.focus.activePaneId,
      }),
    requestFocus: (input) =>
      Effect.succeed({
        worktreeId: 3,
        surfaceId: input.surfaceId,
        paneId: input.paneId ?? null,
      }),
    moveSurfaceOrder: (input) =>
      Effect.succeed({ worktreeId: input.worktreeId, surfaceId: input.surfaceId }),
    ...overrides,
  };
}

const surfaceDetail = {
  id: 42,
  worktreeId: 10,
  title: 'Terminal',
  layout: {
    kind: 'leaf',
    nodeId: 'pane-7',
    paneId: 7,
    collapsed: false,
  },
  activePaneId: 7,
  panes: [
    {
      id: 7,
      surfaceId: 42,
      title: 'Terminal',
      sortOrder: 0,
      session: null,
    },
  ],
} satisfies SurfaceDetail;
