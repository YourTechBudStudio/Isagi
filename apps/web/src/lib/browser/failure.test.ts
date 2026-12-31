import assert from 'node:assert/strict';
import { test } from 'node:test';

import { RuntimeApiError } from '@isagi/shared/runtime-client';

import { browserRequestFailure } from './failure.js';

const refused = (apiError: Record<string, unknown>) =>
  new RuntimeApiError({
    endpointId: 'browser.createEphemeral',
    apiError: apiError as unknown as ConstructorParameters<typeof RuntimeApiError>[0]['apiError'],
  });

test('a browser that could not start keeps what is needed to fix it', () => {
  const setup = {
    reason: 'missing_libraries',
    missingLibraries: ['libnss3.so'],
    diagnostic: 'cannot open shared object file',
  };
  assert.deepEqual(
    browserRequestFailure(refused({ code: 'browser_host_setup_required', data: setup })),
    { code: 'browser_host_setup_required', ...setup },
  );
  const launch = { reason: 'chromium_crashed', diagnostic: 'exit 133' };
  assert.deepEqual(
    browserRequestFailure(refused({ code: 'browser_launch_failed', data: launch })),
    { code: 'browser_launch_failed', missingLibraries: [], ...launch },
  );
  assert.deepEqual(
    browserRequestFailure(
      refused({ code: 'browser_rejected', data: { reason: 'browser_unavailable' } }),
    ),
    {
      code: 'browser_unavailable',
      reason: 'browser_unavailable',
      missingLibraries: [],
      diagnostic: null,
    },
  );
});

test('a refused address or a lost connection is not a browser failure', () => {
  assert.equal(
    browserRequestFailure(
      refused({ code: 'browser_rejected', data: { reason: 'file_not_found' } }),
    ),
    null,
  );
  assert.equal(browserRequestFailure(new Error('offline')), null);
});
