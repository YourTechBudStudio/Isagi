import assert from 'node:assert/strict';
import test from 'node:test';

import { Layer } from 'effect';

import { withApiServer } from '../platform/http/testing.js';
import { registerHarnessesRoutes } from './api.js';
import { HarnessControlPlane } from './control-plane/service.js';
import { HarnessLaunchers } from './launchers.js';
import { AgentSessionArtifacts, sessionFolder } from './ledger.js';
import { AgentObservations } from './observation/service.js';

function harnessesRoutesLayer() {
  return Layer.mergeAll(
    Layer.mock(HarnessControlPlane)({}),
    Layer.mock(AgentObservations)({}),
    Layer.mock(HarnessLaunchers)({}),
    Layer.mock(AgentSessionArtifacts)({ paths: () => sessionFolder('/unused') }),
  );
}

test('removed PUT /api/v1/control-plane/harness-policy returns 404', async () => {
  const response = await withApiServer(
    harnessesRoutesLayer(),
    registerHarnessesRoutes,
    async (fastify) => {
      const result = await fastify.inject({
        method: 'PUT',
        url: '/api/v1/control-plane/harness-policy',
        payload: {},
      });
      return { status: result.statusCode };
    },
  );
  assert.equal(response.status, 404);
});
