import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { Cause, Effect, Exit, Layer } from 'effect';

import type { PatchConfigInput } from '@isagi/shared/contracts';

import { ControlPlaneNotReady, HarnessControlPlane } from '../harnesses/index.js';
import { InternalEvents } from '../platform/events/index.js';
import { withApiServer } from '../platform/http/testing.js';
import { DataDirectory } from '../platform/persistence/index.js';
import { makeTestDataDirectory } from '../platform/persistence/testing.js';
import { registerRuntimeConfigRoutes } from './api.js';
import {
  RuntimeConfig,
  RuntimeConfigConflict,
  runtimeConfigError,
  type RuntimeConfigError,
  RuntimeHarnessConfigInvalid,
} from './service.js';

const validPatchBody: PatchConfigInput = {
  expectedPolicyRevision: 'revision-1',
  appearance: { theme: 'dark' },
  harnesses: {
    claude: { enabled: true, installIsagiDocs: false, interface: 'gui' },
  },
};

function routesOver(input: {
  readonly patchConfig?: RuntimeConfig['Service']['patchConfig'];
  readonly ensureInventoryReady?: HarnessControlPlane['Service']['ensureInventoryReady'];
  readonly reconcileDocsForConfigChange?: HarnessControlPlane['Service']['reconcileDocsForConfigChange'];
}) {
  return Layer.mergeAll(
    InternalEvents.layer,
    Layer.mock(RuntimeConfig)({
      patchConfig: input.patchConfig ?? (() => Effect.die('patchConfig not expected')),
    }),
    Layer.mock(HarnessControlPlane)({
      ensureInventoryReady: input.ensureInventoryReady ?? Effect.void,
      reconcileDocsForConfigChange:
        input.reconcileDocsForConfigChange ??
        (() => Effect.die('reconcileDocsForConfigChange not expected')),
    }),
  );
}

async function patchConfigFailingWith(
  error:
    | RuntimeConfigConflict
    | RuntimeHarnessConfigInvalid
    | ControlPlaneNotReady
    | RuntimeConfigError,
) {
  const layer =
    error._tag === 'ControlPlaneNotReady'
      ? routesOver({ ensureInventoryReady: Effect.fail(error) })
      : routesOver({ patchConfig: () => Effect.fail(error) });
  return withApiServer(layer, registerRuntimeConfigRoutes, async (fastify) => {
    const response = await fastify.inject({
      method: 'PATCH',
      url: '/api/v1/config',
      payload: validPatchBody,
    });
    return { status: response.statusCode, body: response.json() as { error: unknown } };
  });
}

test('PATCH /api/v1/config maps conflict, invalid harnesses, not-ready, and config I/O errors', async () => {
  const conflict = await patchConfigFailingWith(
    new RuntimeConfigConflict({ expectedRevision: 'revision-1', actualRevision: 'revision-2' }),
  );
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.body.error, {
    code: 'harness_policy_conflict',
    status: 409,
    message: 'Harness policy changed before this mutation could be applied.',
    requestId: (conflict.body.error as { requestId: string }).requestId,
    data: { expectedPolicyRevision: 'revision-1', actualPolicyRevision: 'revision-2' },
  });

  const invalid = await patchConfigFailingWith(
    new RuntimeHarnessConfigInvalid({ diagnostic: 'harnesses.pi must be a string' }),
  );
  assert.equal(invalid.status, 409);
  assert.deepEqual(
    { ...(invalid.body.error as object), requestId: undefined },
    {
      code: 'harness_config_invalid',
      status: 409,
      message: 'Harness configuration is invalid and was left untouched.',
      requestId: undefined,
      data: { diagnostic: 'harnesses.pi must be a string' },
    },
  );

  const notReady = await patchConfigFailingWith(
    new ControlPlaneNotReady({ reason: 'inventory_unavailable' }),
  );
  assert.equal(notReady.status, 503);
  assert.deepEqual(
    { ...(notReady.body.error as object), requestId: undefined },
    {
      code: 'control_plane_not_ready',
      status: 503,
      message: 'The harness control plane is not ready to reconcile policy.',
      requestId: undefined,
      data: { reason: 'inventory_unavailable' },
    },
  );

  const unreadable = await patchConfigFailingWith(
    runtimeConfigError('/data/config.yaml', { reason: 'read_failed', errno: 'EACCES' }),
  );
  assert.equal(unreadable.status, 500);
  assert.deepEqual(
    { ...(unreadable.body.error as object), requestId: undefined },
    {
      code: 'api_unhandled_error',
      status: 500,
      message: 'config.yaml could not be read (EACCES): /data/config.yaml',
      requestId: undefined,
    },
  );
});

test('PATCH /api/v1/config rejects empty patches and terminal-only gui requests with 400 config_patch_invalid', async () => {
  const empty = await withApiServer(
    routesOver({}),
    registerRuntimeConfigRoutes,
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PATCH',
        url: '/api/v1/config',
        payload: {},
      });
      return { status: response.statusCode, body: response.json() as { error: { code: string } } };
    },
  );
  assert.equal(empty.status, 400);
  assert.equal(empty.body.error.code, 'config_patch_invalid');

  const unsupportedGui = await withApiServer(
    routesOver({}),
    (fastify, runtime) =>
      registerRuntimeConfigRoutes(fastify, runtime, {
        supportsSdk: (harness) => harness !== 'pi',
      }),
    async (fastify) => {
      const response = await fastify.inject({
        method: 'PATCH',
        url: '/api/v1/config',
        payload: { harnesses: { pi: { enabled: true, interface: 'gui' } } },
      });
      return {
        status: response.statusCode,
        body: response.json() as { error: { code: string; data?: unknown } },
      };
    },
  );
  assert.equal(unsupportedGui.status, 400);
  assert.equal(unsupportedGui.body.error.code, 'config_patch_invalid');
  assert.deepEqual(unsupportedGui.body.error.data, { harness: 'pi', interface: 'gui' });
});

test('a PATCH /api/v1/config failure reaches the client with its reason and location, never config text', async () => {
  const sentinel = 'sk-isagi-SENTINEL-api';
  const root = mkdtempSync(join(tmpdir(), 'isagi-config-api-secrets-'));
  try {
    writeFileSync(
      join(root, 'config.yaml'),
      `fluidcast:\n  speech:\n    apiKey: ${sentinel}\n  bad: [${sentinel}\n`,
      'utf8',
    );
    const exit = await Effect.runPromiseExit(
      RuntimeConfig.use((config) => config.get).pipe(
        Effect.provide(RuntimeConfig.layer),
        Effect.provideService(DataDirectory, makeTestDataDirectory(root)),
      ),
    );
    assert.ok(Exit.isFailure(exit));
    const error = Cause.findErrorOption(exit.cause);
    assert.ok(error._tag === 'Some');

    const response = await patchConfigFailingWith(error.value);
    const text = JSON.stringify(response.body);
    assert.equal(response.status, 500);
    assert.equal(text.includes(sentinel), false, `the API error leaked the sentinel: ${text}`);
    assert.match(text, /config\.yaml is not valid YAML \([A-Z_]+ at \d+:\d+\)/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
