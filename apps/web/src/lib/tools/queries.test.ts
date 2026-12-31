import assert from 'node:assert/strict';
import { test } from 'node:test';

import { Effect } from 'effect';

import type { ControlPlaneSnapshot, ToolId, ToolState } from '@isagi/shared/contracts';
import { RuntimeTransportError } from '@isagi/shared/runtime-client';

import { controlPlaneQuery } from '../control-plane/queries.js';
import { controllable, flush, makeTestRegistry } from '../state/testing.js';
import { makeRetryToolProvisioningAtom } from './queries.js';

const refused = () => new RuntimeTransportError({ endpointId: 'tools.retry', cause: 'down' });
const snapshot = {} as unknown as ControlPlaneSnapshot;

test('a tool provisioning retry re-reads the control plane on both outcomes and passes toolId', async (t) => {
  const retries = controllable<ToolState, RuntimeTransportError>();
  const retriedIds: ToolId[] = [];
  let reads = 0;
  const registry = makeTestRegistry({
    api: {
      retryToolProvisioning: (toolId) =>
        Effect.suspend(() => {
          retriedIds.push(toolId);
          return retries.effect;
        }),
      getControlPlane: () => Effect.sync(() => (reads++, snapshot)),
    },
  });
  t.after(() => registry.dispose());
  const unmountControlPlane = registry.mount(controlPlaneQuery);
  await flush();
  assert.equal(reads, 1);

  const retry = makeRetryToolProvisioningAtom('codeServer');
  const unmountRetry = registry.mount(retry);
  registry.set(retry, undefined);
  await flush();
  retries.last().reject(refused());
  await flush();
  assert.equal(reads, 2, 'a refused retry (e.g. tool_provisioning_busy) still re-reads');
  assert.equal(registry.get(retry)._tag, 'Failure');

  registry.set(retry, undefined);
  await flush();
  retries.last().resolve({ status: 'ready', version: '4.135.0' });
  await flush();
  assert.equal(reads, 3);
  assert.equal(registry.get(retry)._tag, 'Success');
  assert.deepEqual(retriedIds, ['codeServer', 'codeServer']);
  unmountRetry();
  unmountControlPlane();
});
