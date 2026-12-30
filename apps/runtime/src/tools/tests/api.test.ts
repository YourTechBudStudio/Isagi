import assert from 'node:assert/strict';
import test from 'node:test';

import { Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';

import type { ToolState } from '@isagi/shared/contracts';

import { makeLogCapture } from '../../../test/test-support.js';
import { withApiServer } from '../../platform/http/testing.js';
import { registerToolsRoutes } from '../api.js';
import { ToolProvisioning, ToolProvisioningBusy, ToolUnavailable } from '../service.js';

function fakeProvisioning(
  overrides: Partial<ToolProvisioning['Service']>,
): ToolProvisioning['Service'] {
  return {
    start: Effect.void,
    state: Effect.succeed({
      codeServer: { status: 'checking', version: '4.135.0' },
      chromium: { status: 'checking', version: '159.0.8154.112' },
    }),
    retry: () => Effect.succeed({ status: 'checking', version: '4.135.0' }),
    requireReady: (toolId) => Effect.fail(new ToolUnavailable({ toolId, diagnostic: null })),
    ...overrides,
  };
}

function withToolsApi(
  service: ToolProvisioning['Service'],
  use: (fastify: FastifyInstance) => Promise<void>,
) {
  return withApiServer(Layer.succeed(ToolProvisioning, service), registerToolsRoutes, use);
}

test('the retry route returns the settled tool state directly', async () => {
  await withToolsApi(
    fakeProvisioning({ retry: () => Effect.succeed({ status: 'ready', version: '4.135.0' }) }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/tools/codeServer/retry',
      });
      const payload = response.json() as { data?: ToolState };

      assert.equal(response.statusCode, 200);
      assert.deepEqual(payload.data, { status: 'ready', version: '4.135.0' });
    },
  );
});

test('a second retry while the tool is busy maps to 400 tool_rejected', async () => {
  await withToolsApi(
    fakeProvisioning({
      retry: (toolId) => Effect.fail(new ToolProvisioningBusy({ toolId })),
    }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/tools/codeServer/retry',
      });
      const payload = response.json() as {
        error?: { code: string; data: Record<string, unknown> };
      };

      assert.equal(response.statusCode, 400);
      assert.equal(payload.error?.code, 'tool_rejected');
      assert.deepEqual(payload.error?.data, { reason: 'tool_provisioning_busy' });
    },
  );
});

test('an unknown toolId fails normal route-parameter validation', async () => {
  await withToolsApi(fakeProvisioning({}), async (fastify) => {
    const response = await fastify.inject({
      method: 'POST',
      url: '/api/v1/tools/unknownTool/retry',
    });
    const payload = response.json() as { error?: { code: string } };

    assert.equal(response.statusCode, 400);
    assert.equal(payload.error?.code, 'api_request_decoding_failed');
  });
});

test('an unexpected failure is reported as an unhandled API error', async () => {
  const logs = makeLogCapture();
  await withApiServer(
    Layer.mergeAll(
      Layer.succeed(
        ToolProvisioning,
        fakeProvisioning({ retry: () => Effect.fail(new Error('boom')) as never }),
      ),
      logs.layer,
    ),
    registerToolsRoutes,
    async (fastify) => {
      const response = await fastify.inject({
        method: 'POST',
        url: '/api/v1/tools/codeServer/retry',
      });
      const payload = response.json() as { error?: { code: string } };

      assert.equal(response.statusCode, 500);
      assert.equal(payload.error?.code, 'api_unhandled_error');
    },
  );
  assert.ok(logs.lines.some((line) => line.message === 'Unhandled API handler failure'));
});
